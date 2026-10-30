/**
 * Daily LinkedIn check (MARKEYE-152). Runtime agnostic like the other pipeline cores: the
 * Worker runs it through Inngest steps, tests run it inline.
 *
 * Each day, before the send window, it takes the next unchecked leads (oldest first), opens
 * each profile with Bright Data (logged out, so the owner's account is never used), applies
 * the approved name and company match, stores the result, syncs the leads to Airtable (the
 * owner's switch is read there before a send) and posts one Slack summary.
 *
 * Only the LinkedIn part of hygiene runs here: no email guesses, no checker credits.
 */
import type { LinkedInStatus } from "@hygiene/shared";
import {
  decideVerification,
  matchProfile,
  verifySummaryMessage,
  type VerifyCounts,
  type VerifyOutcome,
} from "../agents/linkedin-verify.agent";
import { classifyLinkedIn } from "../agents/linkedin.agent";
import { normalizeLinkedInUrl } from "../agents/normalizer.agent";
import type { LeadRow } from "../db/schema";
import type { AirtableConfig } from "../services/airtable.service";
import {
  WATCHED_FIELDS,
  fetchWatchedFields,
  ownerChangedStatus,
  type WatchedField,
} from "../services/airtable-import.service";
import type { CallContext } from "../services/provider-client";
import { lookupLinkedInProfile } from "../services/brightdata.service";
import { mergeNotes, type StepRunner } from "./lead-hygiene";
import type { HygieneServices } from "./services";

/** An unreadable answer older than this no longer counts as the first failed try. */
export const RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface VerifyLeadResult {
  leadId: string;
  outcome: VerifyOutcome;
  status: LinkedInStatus | null;
  /** Airtable write right after the check, when the status changed. */
  airtable?: "synced" | "failed" | "skipped";
}

export interface VerifyDaySummary {
  date: string;
  counts: VerifyCounts;
  results: VerifyLeadResult[];
  airtable: { synced: number; failed: number };
  slackDelivered: boolean;
}

export interface VerifyDayOptions {
  /** Leads to check today. */
  limit: number;
  /** Today in the send zone, YYYY-MM-DD, for the Slack line. */
  date: string;
  /** Posts the summary; returns whether Slack took it. Never throws. */
  notify: (text: string) => Promise<boolean>;
  /** Airtable config, so a row the owner just edited is never overwritten. Null in tests. */
  airtable?: AirtableConfig | null;
}

/**
 * Bright Data progress polls per lead in the daily check (MARKEYE-154): about 100 s, and 2
 * calls each, so one check step stays under the Workers free-plan limit of 50 calls. A
 * profile still not ready counts as unreadable and is tried again the next day.
 */
export const VERIFY_MAX_POLLS = 10;
/** Airtable writes per recovery step: each reads the row first, about 11 calls. */
export const RECOVERY_PER_STEP = 3;

/** Checks one lead's profile and stores the outcome. Provider errors never throw. */
export async function verifyOneLinkedIn(
  s: HygieneServices,
  leadUuid: string,
  airtableCfg: AirtableConfig | null = null,
): Promise<VerifyLeadResult> {
  const { result, syncLeadId } = await checkOneLinkedIn(s, leadUuid);
  if (syncLeadId === null) return result;
  return { ...result, airtable: await syncOne(s, syncLeadId, airtableCfg) };
}

/**
 * The check without the Airtable write. `syncLeadId` is set when the lead changed and must
 * be written to Airtable (it stays `pending` until then, so it is never sent before).
 */
async function checkOneLinkedIn(
  s: HygieneServices,
  leadUuid: string,
): Promise<{ result: VerifyLeadResult; syncLeadId: string | null }> {
  const r = await checkLead(s, leadUuid);
  return "syncLeadId" in r ? r : { result: r, syncLeadId: null };
}

async function checkLead(
  s: HygieneServices,
  leadUuid: string,
): Promise<VerifyLeadResult | { result: VerifyLeadResult; syncLeadId: string }> {
  const lead = await s.repo.getLeadById(leadUuid);
  if (!lead) return { leadId: leadUuid, outcome: "retry", status: null };
  // Picked at the start of the run; the owner (or the import) may have settled it since.
  if (lead.linkedinStatus !== "present_needs_existence_check")
    return { leadId: lead.leadId, outcome: "retry", status: null };
  const url = normalizeLinkedInUrl(lead.linkedinUrl)?.url ?? null;
  if (!url) {
    await s.repo.updateLead(lead.id, { linkedinStatus: "missing" });
    return { leadId: lead.leadId, outcome: "not_found", status: "missing" };
  }
  if (!s.brightdata) return { leadId: lead.leadId, outcome: "retry", status: null };
  const bd = {
    ...s.brightdata,
    maxPolls: Math.min(s.brightdata.maxPolls ?? VERIFY_MAX_POLLS, VERIFY_MAX_POLLS),
  };

  // Only a recent unreadable answer counts as "failed before": an old success for an earlier
  // link (the owner may have changed it) must not skip the retry for the new one.
  const latest = await s.repo.latestLinkedInResult(lead.id);
  const failedBefore =
    latest !== null &&
    (latest.status === "linkedin_unknown" || latest.status === "linkedin_error") &&
    s.clock.now() - latest.checkedAt.getTime() < RETRY_WINDOW_MS;
  const ctx: CallContext = { ...s.ctx, leadId: lead.id };
  // Always a fresh read: a cached login wall or error must not decide a retry.
  const lookup = await lookupLinkedInProfile(url, bd, ctx, { force: true });
  const c = classifyLinkedIn(lookup);
  const match = c.profile ? matchProfile(lead, c.profile) : null;
  const d = decideVerification(c.status, match, failedBefore);
  // Everything the match rule reads: a change to any of them means the answer is stale.
  const expected = {
    linkedinUrl: lead.linkedinUrl,
    fullName: lead.fullName,
    companyName: lead.companyName,
    companyDomain: lead.companyDomain,
    linkedinStatus: lead.linkedinStatus,
  };
  const retry = { leadId: lead.leadId, outcome: "retry" as const, status: null };

  if (d.status === null) {
    // Unreadable for the first time: stored so tomorrow's try knows, nothing else changes.
    await storeResult(s, lead.id, c, c.status);
    // If the owner's new link arrived while we stored this, the result is about the old
    // profile: drop it, so it is never reused for the new link.
    const after = await s.repo.getLeadById(lead.id);
    if (after?.linkedinUrl !== lead.linkedinUrl) await s.repo.clearLinkedInResults(lead.id);
    return retry;
  }
  const notes = [d.note, c.reason ? `linkedin: ${c.reason}` : null].filter(
    (n): n is string => n !== null,
  );
  // One conditional write: if the owner changed the link, name, firm or status while Bright
  // Data worked, nothing is applied and nothing is stored (the answer is about the old
  // values, and a stored "live" could be reused later). The lead is checked again tomorrow.
  const updated = await s.repo.updateLeadIfUnchanged(lead.id, expected, {
    linkedinStatus: d.status,
    ...(url !== lead.linkedinUrl ? { linkedinUrl: url } : {}),
    ...(notes.length ? { notes: mergeNotes(lead.notes, notes) } : {}),
    ...(d.outcome === "review" ? { nextAction: "manual_review" } : {}),
    // Not sent before Airtable shows the new status; cleared by the sync right after.
    airtableSyncStatus: "pending",
  });
  if (!updated) return retry;
  // The stored result carries the match decision: a profile of another person is never
  // stored as live, so no later run can reuse it as a match.
  await storeResult(s, lead.id, c, d.status);
  // The owner's new link may have arrived between the guarded update and the insert: the
  // stored answer is then about the old profile, so it is dropped.
  const after = await s.repo.getLeadById(lead.id);
  if (after?.linkedinUrl !== updated.linkedinUrl) await s.repo.clearLinkedInResults(lead.id);
  return {
    result: { leadId: lead.leadId, outcome: d.outcome, status: d.status },
    syncLeadId: updated.leadId,
  };
}

/**
 * True when the owner changed a watched field of this lead in Airtable that Neon does not
 * know yet. Writing the row then would overwrite his edit; the Airtable import (every 30
 * minutes) copies it first and syncs the row itself. Empty cells never count, as in the import.
 */
async function hasOwnerEdit(
  s: HygieneServices,
  cfg: AirtableConfig,
  lead: LeadRow,
): Promise<boolean> {
  if (!lead.airtableRecordId) return false;
  const now = await fetchWatchedFields(cfg, lead.airtableRecordId, s.ctx);
  const neon: Record<WatchedField, string | null> = {
    full_name: lead.fullName,
    job_title: lead.jobTitle,
    company_name: lead.companyName,
    company_domain: lead.companyDomain,
    linkedin_url: lead.linkedinUrl,
    linkedin_status: lead.linkedinStatus,
  };
  for (const f of WATCHED_FIELDS) {
    // Links are compared in canonical form, as Neon stores them.
    const v = f === "linkedin_url" ? (normalizeLinkedInUrl(now[f])?.url ?? now[f]) : now[f];
    if (v === null || v === neon[f]) continue;
    if (f === "linkedin_status" && v === "present_needs_existence_check") {
      // "Unchecked" in Airtable is either our own write not done yet, or the owner asking
      // for a new check. Airtable's edit time tells them apart.
      if (await ownerChangedStatus(cfg, lead.airtableRecordId, s.ctx)) return true;
      continue;
    }
    return true;
  }
  return false;
}

async function storeResult(
  s: HygieneServices,
  leadUuid: string,
  c: ReturnType<typeof classifyLinkedIn>,
  status: LinkedInStatus,
): Promise<void> {
  await s.repo.insertLinkedInResult({
    leadId: leadUuid,
    provider: s.mode === "live" ? "brightdata" : "brightdata:dry_run",
    status: status === "missing" || status === "present_needs_existence_check" ? c.status : status,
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
}

/**
 * Writes one lead to Airtable right after its check; a failure is retried next run. With the
 * Airtable config, the row is read first and left alone when the owner edited it (the lead
 * stays `pending`, so it is not sent until the import has taken his edit).
 */
async function syncOne(
  s: HygieneServices,
  leadId: string,
  cfg: AirtableConfig | null = null,
): Promise<"synced" | "failed" | "skipped"> {
  const review = s.review;
  const lead = await s.repo.getLeadByLeadId(leadId);
  if (!review || !lead) return "skipped";
  try {
    if (cfg && (await hasOwnerEdit(s, cfg, lead))) {
      // Out of every sweep's retry set, so no batch write can overwrite his edit before the
      // import (every 30 minutes) has copied it. Only if nothing synced the row meanwhile:
      // a finished import must win, or the lead would stay blocked.
      const now = await s.repo.getLeadById(lead.id);
      if (now?.airtableSyncStatus === lead.airtableSyncStatus)
        await s.repo.updateLead(lead.id, { airtableSyncStatus: "owner_edit" });
      return "skipped";
    }
    const r = await review.syncLead(leadId, { ...s.ctx, leadId: lead.id });
    await s.repo.updateLead(lead.id, {
      airtableSyncStatus: r.status,
      ...(r.status === "synced"
        ? {
            lastSyncedAt: new Date(s.clock.now()),
            airtableRecordId: r.recordId ?? lead.airtableRecordId,
          }
        : {}),
    });
    return r.status === "synced" ? "synced" : "failed";
  } catch (error) {
    s.logger.warn("airtable sync failed after linkedin check", { leadId, error });
    // Not eligible for outreach until synced: the owner's switch is read in Airtable.
    await s.repo.updateLead(lead.id, { airtableSyncStatus: "failed" });
    return "failed";
  }
}

/**
 * One day: pick the next `limit` unchecked leads, check each in its own step (each written to
 * Airtable right after its check), retry earlier Airtable writes that failed, post the summary.
 */
export async function runLinkedInVerifyDay(
  s: HygieneServices,
  steps: StepRunner,
  opts: VerifyDayOptions,
): Promise<VerifyDaySummary> {
  const picked = await steps.run("pick-leads", async () =>
    (await s.repo.listLeadsForLinkedInCheck(opts.limit)).map((l) => ({
      id: l.id,
      leadId: l.leadId,
    })),
  );
  const results: VerifyLeadResult[] = [];
  const cfg = opts.airtable ?? null;
  // Check and Airtable write are separate steps (MARKEYE-154: at most 50 calls per step).
  // A write that never runs leaves the lead `pending`; the recovery below writes it.
  for (const p of picked) {
    const checked = await steps.run(`verify-${p.leadId}`, () => checkOneLinkedIn(s, p.id));
    const syncId = checked.syncLeadId;
    results.push(
      syncId === null
        ? checked.result
        : {
            ...checked.result,
            airtable: await steps.run(`sync-${p.leadId}`, () => syncOne(s, syncId, cfg)),
          },
    );
  }

  // Leads checked earlier whose Airtable write failed or never ran (a run stopped between the
  // check and its write): written now. The hygiene sweep only covers finished hygiene runs.
  const tried = new Set(results.map((r) => r.leadId));
  const due = await steps.run("airtable-recovery-list", async () =>
    [
      ...(await s.repo.listLeadsBySyncStatus("failed", 50)),
      ...(await s.repo.listLeadsBySyncStatus("pending", 50)),
    ]
      .filter(
        (l) =>
          !tried.has(l.leadId) &&
          // Finished hygiene runs belong to the Airtable sweep; a running one writes itself.
          l.hygieneStatus !== "complete" &&
          l.hygieneStatus !== "running" &&
          l.linkedinStatus !== "present_needs_existence_check",
      )
      .map((l) => l.leadId),
  );
  const recovered: ("synced" | "failed" | "skipped")[] = [];
  for (let i = 0; i < due.length; i += RECOVERY_PER_STEP) {
    const chunk = due.slice(i, i + RECOVERY_PER_STEP);
    recovered.push(
      ...(await steps.run(`airtable-recovery-${String(i / RECOVERY_PER_STEP)}`, async () => {
        const out: ("synced" | "failed" | "skipped")[] = [];
        for (const id of chunk) out.push(await syncOne(s, id, cfg));
        return out;
      })),
    );
  }
  const writes = [...results.map((r) => r.airtable), ...recovered];
  const airtable = {
    synced: writes.filter((w) => w === "synced").length,
    failed: writes.filter((w) => w === "failed").length,
  };

  const counts: VerifyCounts = {
    checked: results.length,
    live: results.filter((r) => r.outcome === "live").length,
    review: results.filter((r) => r.outcome === "review").length,
    notFound: results.filter((r) => r.outcome === "not_found").length,
    retry: results.filter((r) => r.outcome === "retry").length,
  };
  const slackDelivered = await steps.run("notify", async () => {
    const names: string[] = [];
    for (const r of results.filter((x) => x.outcome === "review")) {
      const lead = await s.repo.getLeadByLeadId(r.leadId).catch(() => null);
      names.push(lead?.fullName?.trim() ?? r.leadId);
    }
    return opts.notify(verifySummaryMessage(opts.date, counts, names, s.mode === "live"));
  });
  return { date: opts.date, counts, results, airtable, slackDelivered };
}
