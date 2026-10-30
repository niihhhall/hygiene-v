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
}

/** Checks one lead's profile and stores the outcome. Provider errors never throw. */
export async function verifyOneLinkedIn(
  s: HygieneServices,
  leadUuid: string,
): Promise<VerifyLeadResult> {
  const lead = await s.repo.getLeadById(leadUuid);
  if (!lead) return { leadId: leadUuid, outcome: "retry", status: null };
  const url = normalizeLinkedInUrl(lead.linkedinUrl)?.url ?? null;
  if (!url) {
    await s.repo.updateLead(lead.id, { linkedinStatus: "missing" });
    return { leadId: lead.leadId, outcome: "not_found", status: "missing" };
  }
  const bd = s.brightdata;
  if (!bd) return { leadId: lead.leadId, outcome: "retry", status: null };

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
  // The owner may have changed the link or name while Bright Data worked: then this answer
  // is about another profile, so it is stored for the record but not applied.
  const now = await s.repo.getLeadById(lead.id);
  const stale =
    !now ||
    normalizeLinkedInUrl(now.linkedinUrl)?.url !== url ||
    now.fullName !== lead.fullName ||
    now.companyName !== lead.companyName ||
    now.linkedinStatus !== "present_needs_existence_check";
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
  if (stale) return { leadId: lead.leadId, outcome: "retry", status: null };
  const match = c.profile ? matchProfile(lead, c.profile) : null;
  const d = decideVerification(c.status, match, failedBefore);
  if (d.status !== null) {
    const notes = [d.note, c.reason ? `linkedin: ${c.reason}` : null].filter(
      (n): n is string => n !== null,
    );
    await s.repo.updateLead(lead.id, {
      linkedinStatus: d.status,
      ...(url !== lead.linkedinUrl ? { linkedinUrl: url } : {}),
      ...(notes.length ? { notes: mergeNotes(lead.notes, notes) } : {}),
      ...(d.outcome === "review" ? { nextAction: "manual_review" } : {}),
    });
  }
  return { leadId: lead.leadId, outcome: d.outcome, status: d.status };
}

/** Writes the checked leads to Airtable and records each lead's sync status. */
async function syncChecked(
  s: HygieneServices,
  leadIds: readonly string[],
): Promise<{ synced: number; failed: number }> {
  const review = s.review;
  if (!review) return { synced: 0, failed: 0 };
  let synced = 0;
  let failed = 0;
  for (const leadId of leadIds) {
    const lead = await s.repo.getLeadByLeadId(leadId);
    if (!lead) continue;
    try {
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
      if (r.status === "synced") synced++;
      else failed++;
    } catch (error) {
      s.logger.warn("airtable sync failed after linkedin check", { leadId, error });
      // Not eligible for outreach until synced: the owner's switch is read in Airtable.
      await s.repo.updateLead(lead.id, { airtableSyncStatus: "failed" });
      failed++;
    }
  }
  return { synced, failed };
}

/**
 * One day: pick the next `limit` unchecked leads, check each in its own step, sync them to
 * Airtable, post the summary. Leads whose earlier Airtable write failed are retried first.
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
  for (const p of picked)
    results.push(await steps.run(`verify-${p.leadId}`, () => verifyOneLinkedIn(s, p.id)));

  const retrySync = await steps.run("pick-failed-syncs", async () =>
    (await s.repo.listLeadsBySyncStatus("failed", 50))
      .filter(
        (l) =>
          l.hygieneStatus !== "complete" && l.linkedinStatus !== "present_needs_existence_check",
      )
      .map((l) => l.leadId),
  );
  const changed = results.filter((r) => r.status !== null).map((r) => r.leadId);
  const airtable = await steps.run("airtable-sync", () =>
    syncChecked(s, [...new Set([...retrySync, ...changed])]),
  );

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
