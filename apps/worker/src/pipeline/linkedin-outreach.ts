/**
 * LinkedIn outreach send path (ADR 0004, MARKEYE-148). Runtime agnostic: the Worker runs it
 * through Inngest steps, the dry-run script and tests run it inline.
 *
 * One day run: plan up to the daily limit at random times inside the send window, then for
 * each slot sleep until its time and send one plain connection request (HeyReach add). A
 * stop result ends the day; leads still `scheduled` at the end go back to `not_sent`.
 *
 * Provider errors never throw out of a send (they become statuses and stops). Database
 * errors throw, so Inngest retries the step. Step outputs are small JSON values.
 */
import type { LiRequestStatus } from "@hygiene/shared";
import {
  accountWarning,
  dayStopReason,
  isEligibleForOutreach,
  mapAddLeadsResult,
  ownerSwitchDecision,
  planSendTimes,
  type OutreachStopReason,
  type OwnerFields,
} from "../agents/linkedin-outreach.agent";
import type { OutreachPatch } from "../db/repository";
import type { LeadRow, LinkedinOutreachRow } from "../db/schema";
import { HttpError, TimeoutError } from "../lib/errors";
import { isWeekday, windowFor, zonedToUtc } from "../lib/timezone";
import type { Clock } from "../lib/utils";
import { readOwnerFields, writeOutreachFields } from "../services/airtable-outreach.service";
import {
  addLeadToCampaign,
  classifyHeyReachError,
  getCampaign,
  isConnection,
  listAccounts,
  type AddLeadCounts,
  type HeyReachAccount,
  type HeyReachCampaign,
  type HeyReachLead,
} from "../services/heyreach.service";
import { storedProviderName, type CallContext } from "../services/provider-client";
import type { OutreachServices } from "./outreach-services";

/** Durable step tools: Inngest `step.run` and `step.sleepUntil`, or inline equivalents. */
export interface OutreachSteps {
  run<T>(id: string, fn: () => Promise<T>): Promise<T>;
  /** Waits until the ISO time `at`. */
  sleepUntil(id: string, at: string): Promise<void>;
}

/** Runs steps at once and sleeps on the given clock (CLI and tests). */
export function inlineOutreachSteps(clock: Clock): OutreachSteps {
  return {
    run: (_id, fn) => fn(),
    sleepUntil: async (_id, at) => {
      const ms = Date.parse(at) - clock.now();
      if (ms > 0) await clock.sleep(ms);
    },
  };
}

export interface PlannedSlot {
  /** External lead id. */
  leadId: string;
  /** Send time, ISO. */
  at: string;
}

export interface OutreachDayPlan {
  /** Day in the send zone, YYYY-MM-DD. */
  date: string;
  slots: PlannedSlot[];
  stop?: OutreachStopReason;
}

export interface SendResult {
  leadId: string;
  status: LiRequestStatus;
  stop?: OutreachStopReason;
  detail?: string;
}

export interface OutreachDaySummary {
  date: string;
  planned: number;
  sent: number;
  alreadyConnected: number;
  sentManually: number;
  held: number;
  failed: number;
  /** Leads put back to `not_sent` at the end of the day. */
  reset: number;
  stoppedBy: OutreachStopReason | null;
  results: SendResult[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Campaign states that accept a new lead (a finished campaign is resumed by the add). */
const RUNNING_CAMPAIGN = new Set(["IN_PROGRESS", "FINISHED"]);
const MAX_SCHEDULED_ROWS = 1000;

interface Day {
  date: string;
  startMs: number;
  endMs: number;
  dayStartMs: number;
  dayEndMs: number;
}

function nextDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

function dayOf(s: OutreachServices, nowMs: number): Day {
  const w = windowFor(nowMs, s.window, s.zone);
  return {
    ...w,
    dayStartMs: zonedToUtc(w.date, 0, s.zone),
    dayEndMs: zonedToUtc(nextDate(w.date), 0, s.zone),
  };
}

/** provider_health row for HeyReach in this mode (`heyreach:dry_run` outside live). */
export function heyreachHealthName(s: OutreachServices): string {
  return storedProviderName("heyreach", s.ctx.mode);
}

async function stopFor(s: OutreachServices, day: Day, nowMs: number, inWindow: boolean) {
  const sentToday = await s.repo.countOutreachSentSince(s.mode, new Date(day.dayStartMs));
  const health = await s.repo.getProviderHealth(heyreachHealthName(s));
  const stop = dayStopReason({
    paused: s.paused,
    trialEndsOn: s.trialEndsOn,
    today: day.date,
    health,
    nowMs,
    inWindow,
    sentToday,
    limit: s.dailyLimit,
  });
  return { stop, sentToday };
}

interface AirtableRow {
  lead: LeadRow;
  row: LinkedinOutreachRow;
}

/** Writes the outreach fields and records the sync outcome on each outreach row. */
async function syncAirtable(s: OutreachServices, rows: readonly AirtableRow[]): Promise<void> {
  if (!rows.length) return;
  const results = await writeOutreachFields(
    s.airtable,
    rows.map(({ lead, row }) => ({
      leadId: lead.leadId,
      status: row.status as LiRequestStatus,
      sentAt: row.requestSentAt,
      acceptedAt: row.acceptedAt,
    })),
    s.ctx,
  );
  for (const r of results) {
    const match = rows.find((x) => x.lead.leadId === r.leadId);
    if (match) await s.repo.upsertOutreach(match.lead.id, s.mode, { airtableSyncStatus: r.status });
  }
}

/** Puts `scheduled` rows back to `not_sent` and tells Airtable. Returns how many changed. */
async function resetScheduled(
  s: OutreachServices,
  rows: readonly LinkedinOutreachRow[],
): Promise<number> {
  const changed: AirtableRow[] = [];
  for (const r of rows) {
    const row = await s.repo.transitionOutreach(r.leadId, s.mode, ["scheduled"], {
      status: "not_sent",
      planDay: null,
      plannedFor: null,
    });
    const lead = row ? await s.repo.getLeadById(r.leadId) : null;
    if (row && lead) changed.push({ lead, row });
  }
  await syncAirtable(s, changed);
  return changed.length;
}

/**
 * Plans today's sends: hard stops first, then up to `limit - sent today - scheduled today`
 * eligible leads at random times inside the window, marked `scheduled` in Neon and Airtable.
 * Leftover `scheduled` rows from an earlier day go back to `not_sent`.
 */
export async function planOutreachDay(s: OutreachServices): Promise<OutreachDayPlan> {
  const now = s.clock.now();
  const day = dayOf(s, now);
  const inWindow = isWeekday(now, s.zone) && now < day.endMs;
  const { stop, sentToday } = await stopFor(s, day, now, inWindow);

  const scheduled = await s.repo.listOutreachByStatus(s.mode, ["scheduled"], MAX_SCHEDULED_ROWS);
  const stale = scheduled.filter((r) => r.planDay !== day.date);
  await resetScheduled(s, stale);
  if (stop) return { date: day.date, slots: [], stop };

  const room = s.dailyLimit - sentToday - (scheduled.length - stale.length);
  if (room <= 0) return { date: day.date, slots: [], stop: "daily_limit" };

  const leads = await s.repo.listOutreachEligibleLeads(s.mode, room);
  const times = planSendTimes({
    startMs: day.startMs,
    endMs: day.endMs,
    nowMs: now,
    count: leads.length,
    random: s.random,
  });
  const slots: PlannedSlot[] = [];
  const marked: AirtableRow[] = [];
  for (const [i, at] of times.entries()) {
    const lead = leads[i];
    if (!lead) break;
    const row = await s.repo.upsertOutreach(lead.id, s.mode, {
      status: "scheduled",
      planDay: day.date,
      plannedFor: new Date(at),
    });
    slots.push({ leadId: lead.leadId, at: new Date(at).toISOString() });
    marked.push({ lead, row });
  }
  await syncAirtable(s, marked);
  return { date: day.date, slots };
}

function result(
  leadId: string,
  status: LiRequestStatus,
  stop?: OutreachStopReason,
  detail?: string,
): SendResult {
  return {
    leadId,
    status,
    ...(stop === undefined ? {} : { stop }),
    ...(detail === undefined ? {} : { detail }),
  };
}

/** Records a final status for this lead in Neon and Airtable. */
async function finish(
  s: OutreachServices,
  lead: LeadRow,
  patch: OutreachPatch & { status: LiRequestStatus },
) {
  const row = await s.repo.upsertOutreach(lead.id, s.mode, patch);
  await syncAirtable(s, [{ lead, row }]);
  return result(lead.leadId, patch.status, undefined, patch.detail ?? undefined);
}

/** Puts this lead back to `not_sent` (no hold), optionally stopping the day. */
async function backToNotSent(
  s: OutreachServices,
  lead: LeadRow,
  stop?: OutreachStopReason,
  detail?: string,
): Promise<SendResult> {
  const row = await s.repo.transitionOutreach(lead.id, s.mode, ["scheduled"], {
    status: "not_sent",
    planDay: null,
    plannedFor: null,
    ...(detail === undefined ? {} : { detail }),
  });
  if (row) await syncAirtable(s, [{ lead, row }]);
  return result(lead.leadId, "not_sent", stop, detail);
}

/** Stops HeyReach work until the end of today in the send zone. */
async function stopDay(s: OutreachServices, day: Day, reason: string): Promise<void> {
  await s.repo.setProviderHealth(heyreachHealthName(s), {
    state: "cooling_down",
    cooldownUntil: new Date(day.dayEndMs),
    lastError: reason,
  });
}

/**
 * Turns a failed HeyReach call into a status: auth stops all sending, unavailable stops the
 * day, a rejection fails this lead (lead calls) or stops the day (campaign checks). Errors
 * that are not provider errors are rethrown.
 */
async function providerFailure(
  s: OutreachServices,
  lead: LeadRow,
  day: Day,
  error: unknown,
  leadCall: boolean,
): Promise<SendResult> {
  const c = classifyHeyReachError(error);
  if (!c) throw error;
  if (c.kind === "auth") {
    await s.repo.setProviderHealth(heyreachHealthName(s), {
      state: "exhausted",
      lastError: `HeyReach ${c.message}`,
    });
    return backToNotSent(s, lead, "heyreach_auth", c.message);
  }
  if (c.kind === "unavailable") {
    await stopDay(s, day, `HeyReach ${c.message}`);
    return backToNotSent(s, lead, "heyreach_unavailable", c.message);
  }
  if (leadCall) return finish(s, lead, { status: "failed", detail: c.message });
  return backToNotSent(s, lead, "campaign_not_running", c.message);
}

const isProviderError = (e: unknown) =>
  e instanceof HttpError || e instanceof TimeoutError || e instanceof TypeError;

function heyreachLead(lead: LeadRow, profileUrl: string): HeyReachLead {
  return {
    firstName: lead.firstName ?? "",
    lastName: lead.lastName ?? "",
    profileUrl,
    companyName: lead.companyName ?? "",
    position: lead.jobTitle ?? "",
  };
}

/**
 * Sends one plain connection request, in this order: hard stops, lead still eligible in
 * Neon, campaign running with exactly one healthy sender, the owner's Airtable switch,
 * IsConnection, then the HeyReach add. Only acts on a `scheduled` row.
 */
export async function sendOneConnection(s: OutreachServices, leadId: string): Promise<SendResult> {
  const lead = await s.repo.getLeadByLeadId(leadId);
  if (!lead) return result(leadId, "not_sent", undefined, "lead not found");
  const row = await s.repo.getOutreach(lead.id, s.mode);
  if (row?.status !== "scheduled")
    return result(leadId, (row?.status ?? "not_sent") as LiRequestStatus);

  const ctx: CallContext = { ...s.ctx, leadId: lead.id, logger: s.logger.child({ leadId }) };
  const now = s.clock.now();
  const day = dayOf(s, now);
  const inWindow = isWeekday(now, s.zone) && now >= day.startMs && now < day.endMs;

  // (1) hard stops
  const { stop } = await stopFor(s, day, now, inWindow);
  if (stop) return backToNotSent(s, lead, stop);

  // (2) still eligible in Neon
  const profileUrl = lead.linkedinUrl?.trim() ?? "";
  if (!isEligibleForOutreach(lead, null) || row.hold || profileUrl === "")
    return backToNotSent(s, lead, undefined, "no longer eligible");

  // (3) campaign and sender health
  // Only the HeyReach calls sit inside try, so a database error is never taken for a
  // provider error.
  let campaign: HeyReachCampaign;
  try {
    campaign = await getCampaign(s.heyreach, ctx);
  } catch (error) {
    return await providerFailure(s, lead, day, error, false);
  }
  if (!RUNNING_CAMPAIGN.has(campaign.status))
    return backToNotSent(
      s,
      lead,
      "campaign_not_running",
      `campaign status ${campaign.status || "unknown"}`,
    );
  const [sender] = campaign.accountIds;
  if (campaign.accountIds.length !== 1 || sender === undefined)
    return backToNotSent(
      s,
      lead,
      "account_warning",
      `campaign has ${String(campaign.accountIds.length)} senders, expected 1`,
    );
  let accounts: HeyReachAccount[];
  try {
    accounts = await listAccounts(s.heyreach, ctx);
  } catch (error) {
    return await providerFailure(s, lead, day, error, false);
  }
  const account = accounts.find((a) => a.id === sender);
  if (!account || accountWarning(account)) {
    const reason = account ? "sender account warning" : "sender account not found";
    await stopDay(s, day, reason);
    return backToNotSent(s, lead, "account_warning", reason);
  }

  // (4) the owner's switch in Airtable, read right before the lead-specific calls
  let owner: OwnerFields | null;
  try {
    owner = await readOwnerFields(s.airtable, lead.leadId, ctx);
  } catch (error) {
    if (!isProviderError(error)) throw error;
    owner = null;
  }
  switch (ownerSwitchDecision(owner)) {
    case "hold":
      return finish(s, lead, {
        status: "skipped_owner_hold",
        hold: true,
        holdReason: `Airtable linkedin_status is ${owner?.linkedinStatus ?? "empty"}`,
      });
    case "sent_manually":
      return finish(s, lead, {
        status: "sent_manually",
        detail: "owner marked sent_manually in Airtable",
      });
    case "retry_later":
      return backToNotSent(s, lead, undefined, "Airtable read failed or record missing");
    case "proceed":
      break;
  }

  // (5) already connected: no request
  let connected: boolean;
  try {
    connected = await isConnection(s.heyreach, sender, profileUrl, "pre_send", ctx);
  } catch (error) {
    return await providerFailure(s, lead, day, error, true);
  }
  if (connected)
    return finish(s, lead, {
      status: "already_connected",
      lastCheckedAt: new Date(s.clock.now()),
    });

  // (6) mark the attempt, then add the lead (HeyReach sends the plain request)
  const attempted = row.addAttemptedAt !== null;
  if (!attempted)
    await s.repo.upsertOutreach(lead.id, s.mode, { addAttemptedAt: new Date(s.clock.now()) });
  let counts: AddLeadCounts;
  try {
    counts = await addLeadToCampaign(s.heyreach, sender, heyreachLead(lead, profileUrl), ctx);
  } catch (error) {
    return await providerFailure(s, lead, day, error, true);
  }

  // (7) persist
  switch (mapAddLeadsResult(counts, attempted)) {
    case "sent":
      return finish(s, lead, {
        status: "sent",
        requestSentAt: new Date(s.clock.now()),
        detail: null,
      });
    case "sent_manually":
      return finish(s, lead, {
        status: "sent_manually",
        detail: "lead was already in the HeyReach campaign",
      });
    case "failed":
      return finish(s, lead, {
        status: "failed",
        detail: `HeyReach added 0 leads (failed ${String(counts.failedLeadsCount)})`,
      });
  }
}

/** Every `scheduled` row back to `not_sent` (end of a day run). */
export async function resetLeftovers(s: OutreachServices): Promise<number> {
  return resetScheduled(
    s,
    await s.repo.listOutreachByStatus(s.mode, ["scheduled"], MAX_SCHEDULED_ROWS),
  );
}

/** One weekday run: plan, then sleep until each slot and send, stopping on a stop result. */
export async function runOutreachDay(
  s: OutreachServices,
  steps: OutreachSteps,
): Promise<OutreachDaySummary> {
  const plan = await steps.run("plan-day", () => planOutreachDay(s));
  const results: SendResult[] = [];
  let stoppedBy: OutreachStopReason | null = plan.stop ?? null;
  for (const slot of plan.slots) {
    if (stoppedBy) break;
    await steps.sleepUntil(`wait-${slot.leadId}`, slot.at);
    const r = await steps.run(`send-${slot.leadId}`, () => sendOneConnection(s, slot.leadId));
    results.push(r);
    if (r.stop) stoppedBy = r.stop;
  }
  const reset = await steps.run("reset-leftovers", () => resetLeftovers(s));
  const count = (status: LiRequestStatus) => results.filter((r) => r.status === status).length;
  return {
    date: plan.date,
    planned: plan.slots.length,
    sent: count("sent"),
    alreadyConnected: count("already_connected"),
    sentManually: count("sent_manually"),
    held: count("skipped_owner_hold"),
    failed: count("failed"),
    reset,
    stoppedBy,
    results,
  };
}
