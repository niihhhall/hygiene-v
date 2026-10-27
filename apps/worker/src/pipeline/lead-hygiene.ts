/**
 * leadHygieneWorkflow core (spec §5.2, MARKEYE-58). Runtime-agnostic: each stage runs through
 * a `StepRunner` — Inngest's `step.run` in the Worker (memoized, retried per step), or a
 * plain executor in the CLI. Step results are small JSON values (Inngest serializes them);
 * full state is always re-read from the repository.
 *
 * Safe to rerun for the same lead: upserts, final verdicts are never re-bought, provider
 * responses are cached by request hash, and the LinkedIn result is reused inside its TTL.
 */
import type {
  AgentName,
  EmailStatus,
  LinkedInStatus,
  NextAction,
  VerificationStatus,
  VerifyMode,
} from "@hygiene/shared";
import { reconstructEmails } from "../agents/email-reconstruction.agent";
import {
  isPromotable,
  verifyLeadEmails,
  type VerificationSummary,
} from "../agents/email-verification.agent";
import { decideNextAction } from "../agents/hygiene-outcome.agent";
import { classifyLinkedIn } from "../agents/linkedin.agent";
import { normalizeLinkedInUrl, stripNameSuffixes } from "../agents/normalizer.agent";
import { NotFoundError } from "../db/repository";
import type { LeadRow } from "../db/schema";
import { lookupLinkedInProfile } from "../services/brightdata.service";
import { researchEmail } from "../services/parallel.service";
import { FINDER_STATUSES } from "../agents/email-finder.agent";
import { runEmailFinders } from "./email-finders";
import type { CallContext } from "../services/provider-client";
import type { HygieneServices } from "./services";

export interface StepRunner {
  run<T>(id: string, fn: () => Promise<T>): Promise<T>;
}

/** Runs steps immediately (CLI / tests). */
export const inlineSteps: StepRunner = { run: (_id, fn) => fn() };

export interface HygieneRunOptions {
  runKey: string;
  force?: boolean;
  verifyMode?: VerifyMode;
}

export interface HygieneRunResult {
  leadId: string;
  linkedinStatus: LinkedInStatus;
  emailStatus: EmailStatus;
  verifiedEmail: string | null;
  nextAction: NextAction;
  rule: string;
  candidates: { email: string; status: VerificationStatus; provider: string | null }[];
  creditsUsed: number;
  skippedVerification: string | null;
  airtable: string;
}

/** Campaign statuses whose outcome is fixed: verifying them would only spend credits. */
const NO_VERIFY: Record<string, string> = {
  not_interested: "prior reply: not interested — verification skipped to save credits",
  email_changed: "prior campaign reported the email changed — verification skipped; manual review",
};

const NOTE_SEPARATOR = "; ";
const splitNotes = (n: string | null) => (n ? n.split(NOTE_SEPARATOR).filter(Boolean) : []);
/** Once a lead is verified, an earlier "choose one manually" note no longer applies. */
export function dropStaleReviewNotes(notes: string | null): string | null {
  const kept = splitNotes(notes).filter((n) => !n.includes("choose one manually"));
  return kept.length ? kept.join(NOTE_SEPARATOR) : null;
}

/** Appends each note once. The separator inside a note is escaped so notes stay atomic. */
export function mergeNotes(existing: string | null, add: readonly string[]): string | null {
  const all = [...splitNotes(existing)];
  for (const raw of add) {
    const n = raw.replaceAll(NOTE_SEPARATOR, ", ");
    if (!all.includes(n)) all.push(n);
  }
  return all.length ? all.join(NOTE_SEPARATOR) : null;
}

async function withAgentRun<T>(
  s: HygieneServices,
  lead: LeadRow,
  agentName: AgentName,
  runKey: string,
  input: unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const run = await s.repo.startAgentRun({
    leadId: lead.id,
    agentName,
    runKey,
    mode: s.mode,
    input,
  });
  try {
    const out = await fn();
    await s.repo.finishAgentRun(run.id, { status: "succeeded", output: out });
    return out;
  } catch (error) {
    await s.repo.finishAgentRun(run.id, {
      status: "failed",
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
    throw error;
  }
}

async function requireLead(s: HygieneServices, leadId: string): Promise<LeadRow> {
  const lead = await s.repo.getLeadByLeadId(leadId);
  if (!lead) throw new NotFoundError("lead", leadId);
  return lead;
}

export async function runLeadHygiene(
  s: HygieneServices,
  leadId: string,
  steps: StepRunner,
  options: HygieneRunOptions,
): Promise<HygieneRunResult> {
  const { runKey } = options;
  const force = options.force ?? false;
  const verifyMode = options.verifyMode ?? s.verifyMode;
  const leadCtx = (lead: LeadRow): CallContext => ({
    ...s.ctx,
    leadId: lead.id,
    logger: s.logger.child({ leadId: lead.leadId, runKey }),
  });

  // 1. normalize — re-check stored identity fields; mark the run as started.
  await steps.run("normalize", async () => {
    const lead = await requireLead(s, leadId);
    const li = normalizeLinkedInUrl(lead.linkedinUrl);
    await s.repo.updateLead(lead.id, {
      hygieneStatus: "running",
      lastHygieneRunAt: new Date(s.clock.now()),
      ...(li?.url !== lead.linkedinUrl ? { linkedinUrl: li?.url ?? null } : {}),
      ...(!li && lead.linkedinStatus === "present_needs_existence_check"
        ? { linkedinStatus: "missing" }
        : {}),
    });
    return { ok: true };
  });

  // 2–3. LinkedIn validate + enrich.
  const linkedin = await steps.run("linkedin-enrich", async () => {
    const lead = await requireLead(s, leadId);
    if (!lead.linkedinUrl) return { status: "missing" as LinkedInStatus, reused: false };
    const latest = await s.repo.latestLinkedInResult(lead.id);
    const fresh =
      latest &&
      latest.status !== "linkedin_error" &&
      latest.status !== "linkedin_unknown" &&
      s.clock.now() - latest.checkedAt.getTime() < s.linkedinTtlMs;
    if (fresh && !force) {
      if (lead.linkedinStatus !== latest.status)
        await s.repo.updateLead(lead.id, { linkedinStatus: latest.status });
      return { status: latest.status as LinkedInStatus, reused: true };
    }
    const bd = s.brightdata;
    if (!bd) {
      await s.repo.updateLead(lead.id, {
        linkedinStatus: "linkedin_error",
        notes: mergeNotes(lead.notes, ["Bright Data not configured"]),
      });
      return { status: "linkedin_error" as LinkedInStatus, reused: false };
    }
    const url = lead.linkedinUrl;
    return withAgentRun(s, lead, "linkedin", runKey, { url }, async () => {
      const lookup = await lookupLinkedInProfile(url, bd, leadCtx(lead), { force });
      const c = classifyLinkedIn(lookup);
      await s.repo.insertLinkedInResult({
        leadId: lead.id,
        provider: s.mode === "live" ? "brightdata" : "brightdata:dry_run",
        status: c.status,
        profileFullName: c.profile?.fullName ?? null,
        profileTitle: c.profile?.currentTitle ?? null,
        profileCompany: c.profile?.currentCompany ?? null,
        profileLocation: c.profile?.location ?? null,
        publicIdentifier: c.profile?.publicIdentifier ?? null,
        intentSignals: c.profile?.intentSignals ?? null,
        providerRequestId: c.providerRequestId,
        rawResponse: c.raw ?? null,
        checkedAt: new Date(s.clock.now()),
      });
      await s.repo.updateLead(lead.id, {
        linkedinStatus: c.status,
        ...(c.reason ? { notes: mergeNotes(lead.notes, [`linkedin: ${c.reason}`]) } : {}),
      });
      return { status: c.status, reused: false };
    });
  });

  // Leads whose outcome is already decided are not worth credits.
  const lead0 = await requireLead(s, leadId);
  let skipReason = lead0.campaignStatus ? (NO_VERIFY[lead0.campaignStatus] ?? null) : null;
  // "Email changed" means the old address is gone. A new address typed in by the owner is
  // exactly what should be checked, so verify it (no new guesses); the lead still goes to
  // manual review through the outcome rules.
  let manualOnly = false;
  if (lead0.campaignStatus === "email_changed") {
    const typed = (await s.repo.listCandidates(lead0.id)).some((c) => c.source === "manual");
    if (typed) {
      skipReason = null;
      manualOnly = true;
    }
  }

  // 4. Reconstruct candidates.
  await steps.run("email-reconstruct", async () => {
    const lead = await requireLead(s, leadId);
    if (skipReason || manualOnly) return { candidates: 0, skipped: true };
    return withAgentRun(
      s,
      lead,
      "email_reconstruction",
      runKey,
      { masked: lead.emailMasked, domain: lead.emailDomain },
      async () => {
        // 9 CSV leads have a glued single-word name ("Alexscante"). If LinkedIn returned a
        // two-part name, use it for pattern generation (the CSV fields are left untouched).
        let firstName = lead.firstName;
        let lastName = lead.lastName;
        const extraNotes: string[] = [];
        if (!lastName) {
          const li = await s.repo.latestLinkedInResult(lead.id);
          const words =
            li?.status === "linkedin_live"
              ? // Credentials are dropped first: "Jane Doe, CPA" must give last name "Doe".
                stripNameSuffixes(li.profileFullName ?? "")
                  .trim()
                  .split(/\s+/)
                  .filter(Boolean)
              : [];
          if (words.length >= 2) {
            firstName = words[0] ?? firstName;
            lastName = words.at(-1) ?? null;
            extraNotes.push("name for email patterns taken from LinkedIn profile");
          }
        }
        const r = reconstructEmails({
          firstName,
          lastName,
          emailRaw: lead.emailRaw,
          emailMasked: lead.emailMasked,
          emailDomain: lead.emailDomain,
          emailFirstInitial: lead.emailFirstInitial,
          companyDomain: lead.companyDomain,
        });
        await s.repo.upsertCandidates(lead.id, r.candidates);
        const warnings = extraNotes.length ? [...extraNotes, ...r.warnings] : r.warnings;
        if (warnings.length)
          await s.repo.updateLead(lead.id, { notes: mergeNotes(lead.notes, warnings) });
        return { candidates: r.candidates.length, warnings };
      },
    );
  });

  // 5. Verify candidates (+ optional Parallel fallback).
  const verification = await steps.run(
    "email-verify",
    async (): Promise<Omit<VerificationSummary, "statuses"> | null> => {
      const lead = await requireLead(s, leadId);
      if (skipReason) return null;
      return withAgentRun(
        s,
        lead,
        "email_verification",
        runKey,
        { mode: verifyMode, force },
        async () => {
          const deps = { repo: s.repo, chain: s.chain, ctx: leadCtx(lead), clock: s.clock };
          // email_changed with an owner-typed address: check only that address, find nothing new.
          let summary = await verifyLeadEmails(lead, deps, {
            mode: verifyMode,
            force,
            ...(manualOnly ? { sources: ["manual"] } : {}),
          });
          const parallel = s.parallel;
          if (
            !manualOnly &&
            parallel &&
            summary.emailStatus === "no_valid_email" &&
            lead.fullName &&
            s.parallelAllowance.take()
          ) {
            const research = await researchEmail(
              {
                fullName: lead.fullName,
                companyName: lead.companyName,
                companyDomain: lead.companyDomain,
                linkedinUrl: lead.linkedinUrl,
                emailDomain: lead.emailDomain,
                emailFirstInitial: lead.emailFirstInitial,
              },
              parallel,
              deps.ctx,
            );
            if (research.kind === "candidates" && research.candidates.length) {
              await s.repo.upsertCandidates(lead.id, research.candidates);
              const again = await verifyLeadEmails(lead, deps, { mode: "exhaustive" });
              summary = {
                ...again,
                creditsUsed: summary.creditsUsed + again.creditsUsed,
                notes: [...summary.notes, "parallel research added candidates", ...again.notes],
              };
            }
          }
          // Last step: email finder databases (Prospeo, then Hunter).
          if (
            !manualOnly &&
            (s.finders || s.published) &&
            FINDER_STATUSES.has(summary.emailStatus)
          ) {
            summary = await runEmailFinders(s, lead, summary, deps);
          }
          const { statuses: _statuses, ...rest } = summary;
          return rest;
        },
      );
    },
  );

  // 6. Hygiene outcome. 7. Persist.
  const outcome = await steps.run("persist", async () => {
    const lead = await requireLead(s, leadId);
    const candidates = await s.repo.listCandidates(lead.id);
    const emailStatus: EmailStatus = verification?.emailStatus ?? (lead.emailStatus as EmailStatus);
    const decision = decideNextAction({
      campaignStatus: lead.campaignStatus,
      linkedinStatus: lead.linkedinStatus as LinkedInStatus,
      emailStatus,
      candidateStatuses: candidates.map((c) => c.verificationStatus as VerificationStatus),
    });
    // A catch-all address is selected only after confirmCatchAll found strong evidence.
    const selected =
      candidates.find(
        (c) =>
          c.isSelected &&
          (!manualOnly || c.source === "manual") &&
          (isPromotable(c, lead) ||
            (emailStatus === "verified" && c.verificationStatus === "catch_all")),
      ) ?? null;
    await withAgentRun(
      s,
      lead,
      "hygiene_outcome",
      runKey,
      { emailStatus, linkedinStatus: lead.linkedinStatus },
      () => Promise.resolve(decision),
    );
    await s.repo.updateLead(lead.id, {
      emailStatus,
      verifiedEmail: selected?.candidateEmail ?? null,
      nextAction: decision.nextAction,
      hygieneStatus: "complete",
      notes: mergeNotes(
        emailStatus === "verified" ? dropStaleReviewNotes(lead.notes) : lead.notes,
        [...(verification?.notes ?? []), ...(skipReason ? [skipReason] : [])],
      ),
      airtableSyncStatus: s.review ? "pending" : "skipped",
    });
    return decision;
  });

  // 8. Airtable — never fails the workflow.
  const airtable = await steps.run("airtable-sync", async () => {
    const review = s.review;
    if (!review) return "skipped";
    const lead = await requireLead(s, leadId);
    try {
      const r = await withAgentRun(s, lead, "airtable_sync", runKey, {}, () =>
        review.syncLead(lead.leadId, leadCtx(lead)),
      );
      await s.repo.updateLead(lead.id, {
        airtableSyncStatus: r.status,
        ...(r.status === "synced"
          ? {
              lastSyncedAt: new Date(s.clock.now()),
              airtableRecordId: r.recordId ?? lead.airtableRecordId,
            }
          : {}),
      });
      return r.status;
    } catch (error) {
      s.logger.warn("airtable sync failed; will retry in sweep", { leadId: lead.leadId, error });
      await s.repo.updateLead(lead.id, { airtableSyncStatus: "failed" });
      return "failed";
    }
  });

  const final = await requireLead(s, leadId);
  const candidates = await s.repo.listCandidates(final.id);
  return {
    leadId,
    linkedinStatus: linkedin.status,
    emailStatus: final.emailStatus as EmailStatus,
    verifiedEmail: final.verifiedEmail,
    nextAction: outcome.nextAction,
    rule: outcome.rule,
    candidates: candidates.map((c) => ({
      email: c.candidateEmail,
      status: c.verificationStatus as VerificationStatus,
      provider: c.verificationProvider,
    })),
    creditsUsed: verification?.creditsUsed ?? 0,
    skippedVerification: skipReason,
    airtable,
  };
}
