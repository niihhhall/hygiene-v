/**
 * Email verification agent (spec §6.4, MARKEYE-54 + MARKEYE-55).
 *
 * Verifies a lead's pending candidates through the failover chain, then applies the
 * promotion rule. Never sends anything; never treats an unverified candidate as verified.
 *
 * Modes:
 * - `exhaustive` (calibration): verify every candidate so the "exactly one safe" rule and the
 *   pattern report are based on complete data.
 * - `learned_order`: try patterns in the order calibration found most often `safe` and stop
 *   at the first eligible safe address (1–2 credits per lead instead of ~5).
 */
import {
  EMAIL_PATTERNS,
  type EmailPattern,
  type EmailStatus,
  type VerificationStatus,
  type VerifyMode,
} from "@hygiene/shared";
import type { PatternStat, Repository } from "../db/repository";
import type { EmailCandidateRow, LeadRow } from "../db/schema";
import { systemClock, type Clock } from "../lib/utils";
import type { CallContext } from "../services/provider-client";
import type { VerificationChain } from "../services/verification-chain.service";
import { PATTERN_PRIOR } from "./email-reconstruction.agent";

export const CATCH_ALL_INFERRED = "inferred:catch_all_domain";
export const CACHE_REUSED_PREFIX = "cache:";
export const LEARNED_ORDER_NOTE = "verified_by_learned_order";

export interface VerificationDeps {
  repo: Repository;
  chain: VerificationChain;
  ctx: CallContext;
  clock?: Clock;
}

export interface VerificationOptions {
  mode: VerifyMode;
  /** Pattern order for `learned_order`; defaults to the order learned from stored results. */
  patternOrder?: readonly EmailPattern[];
  force?: boolean;
  /** Only verify and select candidates from these sources (all when omitted). */
  sources?: readonly string[];
}

export interface VerificationSummary {
  emailStatus: EmailStatus;
  verifiedEmail: string | null;
  selectedCandidateId: string | null;
  checked: number;
  creditsUsed: number;
  deferredReason: "budget_exhausted" | "all_providers_unavailable" | null;
  stoppedEarly: boolean;
  notes: string[];
  statuses: Record<string, VerificationStatus>;
}

const FINAL: ReadonlySet<VerificationStatus> = new Set(["safe", "risky", "invalid", "catch_all"]);

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/** Is this candidate allowed to become verified_email? (spec §6.4) */
export function isPromotable(
  candidate: Pick<EmailCandidateRow, "candidateEmail" | "verificationStatus" | "isRoleAddress">,
  lead: Pick<LeadRow, "emailMasked" | "emailFirstInitial">,
): boolean {
  if (candidate.verificationStatus !== "safe" || candidate.isRoleAddress) return false;
  if (lead.emailMasked && lead.emailFirstInitial)
    return candidate.candidateEmail.startsWith(lead.emailFirstInitial);
  return true;
}

/**
 * Ranks patterns by observed safe-rate, smoothed toward the prior so one lucky result
 * doesn't dominate: (safe + k·prior) / (checked + k), k = 2. Ties keep the prior order.
 */
export function learnedPatternOrder(stats: readonly PatternStat[]): EmailPattern[] {
  const k = 2;
  const score = (p: EmailPattern) => {
    const rows = stats.filter(
      (s) => s.pattern === p && s.status !== "unknown" && s.status !== "pending",
    );
    const checked = rows.reduce((n, r) => n + r.count, 0);
    const safe = rows.filter((r) => r.status === "safe").reduce((n, r) => n + r.count, 0);
    return (safe + k * (PATTERN_PRIOR[p] / 100)) / (checked + k);
  };
  return [...EMAIL_PATTERNS].sort(
    (a, b) => score(b) - score(a) || PATTERN_PRIOR[b] - PATTERN_PRIOR[a],
  );
}

export function orderCandidates(
  candidates: readonly EmailCandidateRow[],
  mode: VerifyMode,
  patternOrder: readonly EmailPattern[],
): EmailCandidateRow[] {
  const byConfidence = (a: EmailCandidateRow, b: EmailCandidateRow) =>
    b.confidenceScore - a.confidenceScore || a.candidateEmail.localeCompare(b.candidateEmail);
  if (mode === "exhaustive") return [...candidates].sort(byConfidence);
  // learned_order: supplied/researched addresses first, then patterns by learned rank;
  // within a pattern the primary domain (higher confidence) comes first.
  const rank = (c: EmailCandidateRow) => {
    if (c.pattern === null) return -1;
    const i = patternOrder.indexOf(c.pattern as EmailPattern);
    return i === -1 ? patternOrder.length : i;
  };
  return [...candidates].sort((a, b) => rank(a) - rank(b) || byConfidence(a, b));
}

export async function verifyLeadEmails(
  lead: LeadRow,
  deps: VerificationDeps,
  options: VerificationOptions,
): Promise<VerificationSummary> {
  const clock = deps.clock ?? systemClock;
  const notes: string[] = [];
  let creditsUsed = 0;
  let checked = 0;
  let deferredReason: VerificationSummary["deferredReason"] = null;
  let stoppedEarly = false;

  const order =
    options.mode === "learned_order"
      ? (options.patternOrder ?? learnedPatternOrder(await deps.repo.patternStats()))
      : EMAIL_PATTERNS;
  const sources = options.sources;
  const candidates = orderCandidates(
    (await deps.repo.listCandidates(lead.id)).filter((c) => !sources || sources.includes(c.source)),
    options.mode,
    order,
  );
  const current = new Map(candidates.map((c) => [c.id, { ...c }]));
  const catchAllDomains = new Set(
    candidates
      .filter((c) => c.verificationStatus === "catch_all")
      .map((c) => domainOf(c.candidateEmail)),
  );

  const save = async (
    c: EmailCandidateRow,
    status: VerificationStatus,
    provider: string,
    raw: unknown,
  ) => {
    const row = await deps.repo.updateCandidate(c.id, {
      verificationStatus: status,
      verificationProvider: provider,
      providerResponse: raw ?? null,
      checkedAt: new Date(clock.now()),
    });
    current.set(c.id, row);
    if (status === "catch_all") catchAllDomains.add(domainOf(c.candidateEmail));
  };

  for (const c of candidates) {
    if (!options.force && FINAL.has(c.verificationStatus as VerificationStatus)) continue;

    if (
      options.mode === "learned_order" &&
      [...current.values()].some((x) => isPromotable(x, lead))
    ) {
      stoppedEarly = true;
      break;
    }

    // A catch-all domain accepts every address: further checks there spend credits for nothing.
    if (!options.force && catchAllDomains.has(domainOf(c.candidateEmail))) {
      await save(c, "catch_all", CATCH_ALL_INFERRED, null);
      continue;
    }

    if (!options.force) {
      const known = await deps.repo.findVerifiedCandidateByEmail(c.candidateEmail);
      if (known && known.id !== c.id) {
        await save(
          c,
          known.verificationStatus as VerificationStatus,
          `${CACHE_REUSED_PREFIX}${known.verificationProvider ?? "unknown"}`,
          known.providerResponse,
        );
        continue;
      }
    }

    const result = await deps.chain.verify(c.candidateEmail, deps.ctx, {
      force: options.force ?? false,
    });
    if (result.kind === "budget_exhausted") {
      deferredReason = "budget_exhausted";
      notes.push(`verification budget reached (${result.used}/${result.limit} credits)`);
      break;
    }
    if (result.kind === "all_unavailable") {
      // Keep the candidate `pending`: unavailability is not a verdict about the address.
      deferredReason = "all_providers_unavailable";
      notes.push(
        `no verifier available (${result.attempts.map((a) => `${a.provider}:${a.reason}`).join(", ") || "all benched"})`,
      );
      break;
    }
    checked++;
    creditsUsed += result.outcome.creditsUsed;
    await save(c, result.outcome.status, result.outcome.provider, result.outcome.raw);
  }

  // ---- promotion rule ----
  const all = [...current.values()];
  const promotable = all.filter((c) => isPromotable(c, lead));
  const pending = all.filter((c) => c.verificationStatus === "pending");
  let emailStatus: EmailStatus;
  let selected: EmailCandidateRow | null = null;

  // In exhaustive mode "exactly one safe" needs every candidate checked: a budget/provider
  // stop with candidates still pending means a second safe address could still exist.
  const incomplete = options.mode === "exhaustive" && deferredReason !== null && pending.length > 0;

  if (promotable.length === 1 && !incomplete) {
    selected = promotable[0] ?? null;
    emailStatus = "verified";
    if (stoppedEarly || (options.mode === "learned_order" && pending.length > 0))
      notes.push(LEARNED_ORDER_NOTE);
  } else if (promotable.length > 1) {
    emailStatus = "multiple_valid_manual_review";
    notes.push(`${promotable.length} addresses verified safe; choose one manually`);
  } else if (deferredReason || (pending.length > 0 && all.length > 0)) {
    emailStatus = "verification_deferred";
  } else if (all.some((c) => c.verificationStatus === "catch_all")) {
    emailStatus = "catch_all_manual_review";
  } else {
    emailStatus = "no_valid_email";
    if (all.some((c) => c.verificationStatus === "safe" && c.isRoleAddress))
      notes.push("only a generic role address verified; not promoted");
    if (all.length === 0) notes.push("no email candidates to verify");
  }

  await deps.repo.selectCandidate(lead.id, selected?.id ?? null);

  return {
    emailStatus,
    verifiedEmail: selected?.candidateEmail ?? null,
    selectedCandidateId: selected?.id ?? null,
    checked,
    creditsUsed,
    deferredReason,
    stoppedEarly,
    notes,
    statuses: Object.fromEntries(
      all.map((c) => [c.candidateEmail, c.verificationStatus as VerificationStatus]),
    ),
  };
}
