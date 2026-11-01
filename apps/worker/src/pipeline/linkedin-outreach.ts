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
import { LI_REQUEST_STATUSES, type LiRequestStatus } from "@hygiene/shared";
import {
  acceptanceMessage,
  accountProblem,
  dayStopReason,
  DEFAULT_MIN_GAP_MS,
  failedMessage,
  isEligibleForOutreach,
  isPendingExpired,
  isRoutineStop,
  mapAddLeadsResult,
  mapCampaignLead,
  ownerSwitchDecision,
  planMessage,
  planSendTimes,
  sentMessage,
  stopMessage,
  summaryMessage,
  trackingStoppedMessage,
  type OutreachStopReason,
  type OwnerFields,
  type TrackingStopReason,
} from "../agents/linkedin-outreach.agent";
import { normalizeLinkedInUrl } from "../agents/normalizer.agent";
import type { OutreachPatch } from "../db/repository";
import type { LeadRow, LinkedinOutreachRow } from "../db/schema";
import { HttpError, ResponseShapeError, TimeoutError } from "../lib/errors";
import { reportWarning } from "../lib/sentry";
import { isSendDay, windowFor, zonedParts, zonedToUtc } from "../lib/timezone";
import type { Clock } from "../lib/utils";
import {
  OWNER_REPLACEABLE,
  listOwnerSentManually,
  readOwnerFields,
  writeOutreachFields,
} from "../services/airtable-outreach.service";
import {
  addLeadToCampaign,
  classifyHeyReachError,
  getCampaign,
  getCampaignLeads,
  HEYREACH_EVENT_ACCEPTED,
  HEYREACH_EVENT_SENT,
  isConnection,
  listAccounts,
  type AddLeadCounts,
  type HeyReachAccount,
  type HeyReachCampaign,
  type HeyReachCampaignLeadsPage,
  type HeyReachLead,
} from "../services/heyreach.service";
import { storedProviderName, type CallContext } from "../services/provider-client";
import { postSlack, type SlackConfig, type SlackResult } from "../services/slack.service";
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

/**
 * Writes the outreach fields and records the sync outcome on each outreach row. A row the
 * owner marked `sent_manually` in Airtable since the marks were last read is not written
 * (owner guard); it is taken over in Neon instead. Returns the lead ids taken over.
 */
async function syncAirtable(
  s: OutreachServices,
  rows: readonly AirtableRow[],
): Promise<Set<string>> {
  const takenOver = new Set<string>();
  if (!rows.length) return takenOver;
  const results = await writeOutreachFields(
    s.airtable,
    rows.map(({ lead, row }) => ({
      leadId: lead.leadId,
      recordId: lead.airtableRecordId,
      status: row.status as LiRequestStatus,
      sentAt: row.requestSentAt,
      acceptedAt: row.acceptedAt,
    })),
    s.ctx,
  );
  for (const r of results) {
    const match = rows.find((x) => x.lead.leadId === r.leadId);
    if (!match) continue;
    if (r.status !== "owner_marked") {
      await s.repo.upsertOutreach(match.lead.id, s.mode, { airtableSyncStatus: r.status });
      continue;
    }
    const row = await s.repo.transitionOutreach(match.lead.id, s.mode, OWNER_REPLACEABLE, {
      status: "sent_manually",
      pendingSince: new Date(s.clock.now()),
      detail: "owner marked sent_manually in Airtable",
      planDay: null,
      plannedFor: null,
      airtableSyncStatus: "synced",
    });
    if (row) takenOver.add(r.leadId);
    // The row moved on meanwhile: the retry sweep writes its new status after reading marks.
    else await s.repo.upsertOutreach(match.lead.id, s.mode, { airtableSyncStatus: "failed" });
  }
  return takenOver;
}

/**
 * Rows handled per step (MARKEYE-154). On the Workers free plan one request may make 50
 * outside calls, and each Inngest step is one request. Five rows cost about 15 calls
 * (one bulk read, one write per row, the Airtable guard and write, one log row per call).
 */
export const ROWS_PER_STEP = 5;
/** Owner marks and scout updates per step: about 21 calls for 8 rows. */
export const MARKS_PER_STEP = 8;
/** Most owner-mark steps in a row (320 marks); past that the marks count as unread. */
export const MAX_MARK_STEPS = 40;

/** Puts `scheduled` rows back to `not_sent` and tells Airtable. Returns how many changed. */
async function resetScheduledIds(
  s: OutreachServices,
  leadUuids: readonly string[],
): Promise<number> {
  if (!leadUuids.length) return 0;
  const found = await s.repo.listLeadsWithOutreach(s.mode, { leadUuids });
  const changed: AirtableRow[] = [];
  for (const { lead, outreach } of found) {
    if (outreach?.status !== "scheduled") continue;
    const row = await s.repo.transitionOutreach(lead.id, s.mode, ["scheduled"], {
      status: "not_sent",
      planDay: null,
      plannedFor: null,
    });
    if (row) changed.push({ lead, row });
  }
  await syncAirtable(s, changed);
  return changed.length;
}

/** Lead uuids of `scheduled` rows: all of them, or only those from an earlier day. */
async function listScheduledIds(s: OutreachServices, staleOnly: boolean): Promise<string[]> {
  const today = dayOf(s, s.clock.now()).date;
  const rows = await s.repo.listOutreachByStatus(s.mode, ["scheduled"], MAX_SCHEDULED_ROWS);
  return rows.filter((r) => !staleOnly || r.planDay !== today).map((r) => r.leadId);
}

/** Resets the given rows in steps of ROWS_PER_STEP. */
async function resetInSteps(
  s: OutreachServices,
  steps: OutreachSteps,
  prefix: string,
  leadUuids: readonly string[],
): Promise<number> {
  let n = 0;
  for (let i = 0; i < leadUuids.length; i += ROWS_PER_STEP) {
    const chunk = leadUuids.slice(i, i + ROWS_PER_STEP);
    n += await steps.run(`${prefix}-${String(i / ROWS_PER_STEP)}`, () =>
      resetScheduledIds(s, chunk),
    );
  }
  return n;
}

/**
 * Plans today's sends: the owner's `sent_manually` marks are taken over from Airtable first
 * (so writing `scheduled` or `not_sent` never overwrites one; if they cannot be read,
 * nothing is reset or planned), then hard stops, then up to `limit - sent today` leads at random times inside the
 * window, marked `scheduled` in Neon and Airtable. Rows already scheduled for today come
 * from an earlier attempt of this step that failed before returning (no slot of it ran),
 * so they are planned again first instead of being dropped. Leftover `scheduled` rows from
 * an earlier day go back to `not_sent`.
 */
export interface PlanOptions {
  /** External lead ids already tried in this day run: a refill never picks them again. */
  exclude?: readonly string[];
  /** No slot before this instant (a refill keeps the minimum gap after the last send). */
  notBeforeMs?: number;
}

/**
 * Chooses today's slots without writing: hard stops, room under the daily limit, today's
 * carried `scheduled` rows first, then eligible leads, at random times in the window.
 * `marksRead` false (owner marks unreadable) plans nothing.
 */
async function choosePlan(
  s: OutreachServices,
  opts: PlanOptions,
  marksRead: boolean,
): Promise<OutreachDayPlan> {
  const now = s.clock.now();
  const skip = new Set(opts.exclude ?? []);
  const day = dayOf(s, now);
  const inWindow = isSendDay(now, s.zone, s.sendWeekends) && now < day.endMs;
  const { stop, sentToday } = await stopFor(s, day, now, inWindow);
  if (stop) return { date: day.date, slots: [], stop };

  const room = s.dailyLimit - sentToday;
  if (room <= 0) return { date: day.date, slots: [], stop: "daily_limit" };

  if (!marksRead) return { date: day.date, slots: [], stop: "airtable_unavailable" };

  // Read after the owner marks: they may have moved some of today's rows.
  const carriedIds = (await s.repo.listOutreachByStatus(s.mode, ["scheduled"], MAX_SCHEDULED_ROWS))
    .filter((r) => r.planDay === day.date)
    .slice(0, room)
    .map((r) => r.leadId);
  const carried = carriedIds.length
    ? await s.repo.listLeadsWithOutreach(s.mode, { leadUuids: carriedIds })
    : [];
  const byUuid = new Map(carried.map((c) => [c.lead.id, c.lead]));
  const leads = carriedIds.flatMap((id) => {
    const lead = byUuid.get(id);
    return lead ? [lead] : [];
  });
  if (leads.length < room) {
    const want = room - leads.length;
    const more = await s.repo.listOutreachEligibleLeads(s.mode, want + skip.size);
    leads.push(...more.filter((l) => !skip.has(l.leadId)).slice(0, want));
  }
  const times = planSendTimes({
    startMs: day.startMs,
    endMs: day.endMs,
    nowMs: Math.max(now, opts.notBeforeMs ?? 0),
    count: leads.length,
    random: s.random,
  });
  const slots: PlannedSlot[] = [];
  for (const [i, at] of times.entries()) {
    const lead = leads[i];
    if (!lead) break;
    slots.push({ leadId: lead.leadId, at: new Date(at).toISOString() });
  }
  return { date: day.date, slots };
}

/** Rows a plan may mark `scheduled`: a rerun never overwrites a newer status. */
const PLANNABLE: readonly string[] = ["not_sent", "scheduled"];

/**
 * Marks the slots `scheduled` in Neon and Airtable. Returns the external lead ids that get
 * no slot: the owner marked them by hand meanwhile, or their row moved on.
 */
async function markScheduled(
  s: OutreachServices,
  date: string,
  slots: readonly PlannedSlot[],
): Promise<string[]> {
  if (!slots.length) return [];
  const found = await s.repo.listLeadsWithOutreach(s.mode, {
    leadIds: slots.map((x) => x.leadId),
  });
  const byId = new Map(found.map((f) => [f.lead.leadId, f]));
  const dropped: string[] = [];
  const marked: AirtableRow[] = [];
  for (const slot of slots) {
    const f = byId.get(slot.leadId);
    if (!f) continue;
    if (f.outreach && !PLANNABLE.includes(f.outreach.status)) {
      dropped.push(slot.leadId);
      continue;
    }
    const row = await s.repo.upsertOutreach(f.lead.id, s.mode, {
      status: "scheduled",
      planDay: date,
      plannedFor: new Date(slot.at),
    });
    marked.push({ lead: f.lead, row });
  }
  // A lead the owner marked by hand while this plan ran keeps its mark and gets no slot.
  return [...dropped, ...(await syncAirtable(s, marked))];
}

export async function planOutreachDay(
  s: OutreachServices,
  opts: PlanOptions = {},
): Promise<OutreachDayPlan> {
  // Owner marks first: a reset writes `not_sent` to Airtable, which must never replace one.
  const marks = await importOwnerMarks(s);
  if (marks !== null) await resetScheduledIds(s, await listScheduledIds(s, true));
  const plan = await choosePlan(s, opts, marks !== null);
  const dropped = new Set(await markScheduled(s, plan.date, plan.slots));
  return { ...plan, slots: plan.slots.filter((x) => !dropped.has(x.leadId)) };
}

/** Takes over owner marks in steps of MARKS_PER_STEP; null when they could not all be read. */
async function importOwnerMarksInSteps(
  s: OutreachServices,
  steps: OutreachSteps,
  tag: string,
): Promise<number | null> {
  let total = 0;
  for (let i = 0; i < MAX_MARK_STEPS; i++) {
    const r = await steps.run(`owner-marks${tag}-${String(i)}`, () =>
      importOwnerMarks(s, MARKS_PER_STEP),
    );
    if (r === null) return null;
    total += r.changed;
    if (r.remaining === 0) return total;
  }
  return null;
}

/**
 * `planOutreachDay` as small steps: owner marks, stale resets (first plan only), the plan
 * itself (no writes; options built inside the step so a replay makes the same plan), then
 * the `scheduled` marks in chunks.
 */
async function planInSteps(
  s: OutreachServices,
  steps: OutreachSteps,
  tag: string,
  options: () => PlanOptions,
  resetStale: boolean,
): Promise<OutreachDayPlan> {
  const marks = await importOwnerMarksInSteps(s, steps, tag);
  if (marks !== null && resetStale) {
    const stale = await steps.run(`list-stale${tag}`, () => listScheduledIds(s, true));
    await resetInSteps(s, steps, `reset-stale${tag}`, stale);
  }
  const plan = await steps.run(`plan-day${tag}`, () => choosePlan(s, options(), marks !== null));
  const dropped = new Set<string>();
  for (let i = 0; i < plan.slots.length; i += ROWS_PER_STEP) {
    const chunk = plan.slots.slice(i, i + ROWS_PER_STEP);
    const ids = await steps.run(`mark${tag}-${String(i / ROWS_PER_STEP)}`, () =>
      markScheduled(s, plan.date, chunk),
    );
    for (const id of ids) dropped.add(id);
  }
  return { ...plan, slots: plan.slots.filter((x) => !dropped.has(x.leadId)) };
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
  e instanceof HttpError ||
  e instanceof TimeoutError ||
  e instanceof TypeError ||
  e instanceof ResponseShapeError;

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
  const inWindow = isSendDay(now, s.zone, s.sendWeekends) && now >= day.startMs && now < day.endMs;

  // (1) hard stops
  const { stop } = await stopFor(s, day, now, inWindow);
  if (stop) return backToNotSent(s, lead, stop);

  // (2) still eligible in Neon
  const profileUrl = lead.linkedinUrl?.trim() ?? "";
  if (!isEligibleForOutreach(lead, null) || row.hold || profileUrl === "")
    return backToNotSent(s, lead, undefined, "no longer eligible");
  // HeyReach answers "added 0, failed 0" for a lead without a last name (MARKEYE-173). Not
  // planned again until the name is fixed (the eligible query needs a last name).
  if ((lead.lastName?.trim() ?? "") === "")
    return backToNotSent(s, lead, undefined, "last name missing");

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
  const problem = account ? accountProblem(account) : "sender account not found in HeyReach";
  if (problem !== null) {
    const reason = problem;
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
        pendingSince: new Date(s.clock.now()),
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
  const nowAt = new Date(s.clock.now());
  const attemptAt = row.addAttemptedAt ?? nowAt;
  if (!attempted) await s.repo.upsertOutreach(lead.id, s.mode, { addAttemptedAt: attemptAt });
  let counts: AddLeadCounts;
  try {
    counts = await addLeadToCampaign(s.heyreach, sender, heyreachLead(lead, profileUrl), ctx);
  } catch (error) {
    return await providerFailure(s, lead, day, error, true);
  }

  // (7) persist
  switch (mapAddLeadsResult(counts, attempted)) {
    case "sent": {
      // Newly added now: the request goes out from this add. Updated only on a retry: an
      // earlier attempt added it, so that attempt's time is the send time.
      const sentAt = counts.addedLeadsCount >= 1 ? nowAt : attemptAt;
      return finish(s, lead, {
        status: "sent",
        requestSentAt: sentAt,
        pendingSince: sentAt,
        detail: null,
      });
    }
    case "sent_manually":
      return finish(s, lead, {
        status: "sent_manually",
        pendingSince: new Date(s.clock.now()),
        detail: "lead was already in the HeyReach campaign",
      });
    case "failed":
      return finish(s, lead, {
        status: "failed",
        detail:
          counts.failedLeadsCount === 0
            ? "HeyReach skipped the lead without a reason (added 0, failed 0)"
            : `HeyReach added 0 leads (failed ${String(counts.failedLeadsCount)})`,
      });
  }
}

/**
 * Every `scheduled` row back to `not_sent` (end of a day run). Owner marks are taken over
 * first; if Airtable cannot be read the rows stay `scheduled` (never sent: no slot points
 * at them) and the next plan resets them after reading the marks.
 */
export async function resetLeftovers(s: OutreachServices): Promise<number> {
  if ((await importOwnerMarks(s)) === null) return 0;
  return resetScheduledIds(s, await listScheduledIds(s, false));
}

/** Planning rounds per day: the first plan plus refills for skipped slots. */
export const MAX_PLAN_ROUNDS = 4;

/** Local HH:MM of an ISO time in the send zone, for Slack. */
function localTime(s: OutreachServices, iso: string): string {
  const m = zonedParts(Date.parse(iso), s.zone).minutes;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)} ${s.zone}`;
}

/** Posts one alert line; never throws (postSlack swallows delivery errors). */
async function notify(
  s: OutreachServices,
  kind: "plan" | "sent" | "failed" | "stopped",
  text: string,
  leadId: string | null,
): Promise<boolean> {
  return (await postSlack(s.slack, text, s.ctx, { kind, leadId })).delivered;
}

/** Slack and Sentry for one send result: sent, failed, or a non-routine stop. */
async function alertSendResult(s: OutreachServices, r: SendResult): Promise<boolean> {
  if (r.stop && !isRoutineStop(r.stop)) {
    reportWarning(`LinkedIn sending stopped: ${r.stop}`, {
      outreach_stop: r.stop,
      run_mode: s.mode,
      lead_id: r.leadId,
    });
    return notify(s, "stopped", stopMessage(r.stop, r.detail ?? null, s.live), r.leadId);
  }
  if (r.status !== "sent" && r.status !== "failed") return false;
  // The name is only for the alert: a database error must never stop the day here.
  const lead = await s.repo.getLeadByLeadId(r.leadId).catch(() => null);
  const view = { fullName: lead?.fullName ?? null, companyName: lead?.companyName ?? null };
  if (r.status === "sent") return notify(s, "sent", sentMessage(view, s.live), r.leadId);
  // No provider detail in Sentry: HeyReach messages can name the profile.
  reportWarning("LinkedIn request failed", { run_mode: s.mode, lead_id: r.leadId });
  return notify(s, "failed", failedMessage(view, r.detail ?? null, s.live), r.leadId);
}

/**
 * One send day: plan, then sleep until each slot and send, stopping on a stop result. A slot
 * that did not end in a request (already invited, already connected, held, failed, put back)
 * leaves room under the daily limit, so the day plans again for the rest of the window, up to
 * MAX_PLAN_ROUNDS plans. Each plan, send and stop posts one Slack line.
 */
export async function runOutreachDay(
  s: OutreachServices,
  steps: OutreachSteps,
): Promise<OutreachDaySummary> {
  const first = await planInSteps(s, steps, "", () => ({}), true);
  await steps.run("notify-plan", () =>
    notify(
      s,
      "plan",
      planMessage(
        first.date,
        first.slots.length,
        first.slots[0] ? localTime(s, first.slots[0].at) : null,
        first.stop ?? null,
        s.live,
      ),
      null,
    ),
  );
  const results: SendResult[] = [];
  let stoppedBy: OutreachStopReason | null = first.stop ?? null;
  let planned = 0;
  let plan = first;
  for (let round = 1; ; round++) {
    planned += plan.slots.length;
    const tag = round === 1 ? "" : `-r${String(round)}`;
    let shortfall = false;
    for (const slot of plan.slots) {
      if (stoppedBy) break;
      await steps.sleepUntil(`wait-${slot.leadId}${tag}`, slot.at);
      const r = await steps.run(`send-${slot.leadId}${tag}`, () =>
        sendOneConnection(s, slot.leadId),
      );
      results.push(r);
      await steps.run(`notify-${slot.leadId}${tag}`, () => alertSendResult(s, r));
      if (r.stop) stoppedBy = r.stop;
      else if (r.status !== "sent") shortfall = true;
    }
    if (stoppedBy || !shortfall || round >= MAX_PLAN_ROUNDS) break;
    const tried = results.map((r) => r.leadId);
    const nextRound = String(round + 1);
    // The gap counts from now, which is after the last real attempt even when a sleep
    // resumed late; computed inside the step so a replay makes the same plan.
    const next = await planInSteps(
      s,
      steps,
      `-r${nextRound}`,
      () => ({ exclude: tried, notBeforeMs: s.clock.now() + DEFAULT_MIN_GAP_MS }),
      false,
    );
    if (next.stop) {
      const stop = next.stop;
      stoppedBy = stop;
      if (!isRoutineStop(stop)) {
        reportWarning(`LinkedIn sending stopped: ${stop}`, {
          outreach_stop: stop,
          run_mode: s.mode,
        });
        await steps.run(`notify-stop-r${nextRound}`, () =>
          notify(s, "stopped", stopMessage(stop, null, s.live), null),
        );
      }
      break;
    }
    if (!next.slots.length) break;
    plan = next;
  }
  if (first.stop && !isRoutineStop(first.stop))
    reportWarning(`LinkedIn sending stopped: ${first.stop}`, {
      outreach_stop: first.stop,
      run_mode: s.mode,
    });
  // Leftovers: owner marks first, so a reset never replaces one; unread marks reset nothing.
  let reset = 0;
  if ((await importOwnerMarksInSteps(s, steps, "-final")) !== null) {
    const left = await steps.run("list-leftovers", () => listScheduledIds(s, false));
    reset = await resetInSteps(s, steps, "reset-leftovers", left);
  }
  const count = (status: LiRequestStatus) => results.filter((r) => r.status === status).length;
  return {
    date: first.date,
    planned,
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

// ============================================================================ scout (MARKEYE-149)

/** Statuses a lead can be accepted from. */
const ACCEPTABLE: readonly LiRequestStatus[] = ["sent", "sent_manually", "pending_expired"];
/** Statuses the scout asks IsConnection about. */
const PENDING: readonly LiRequestStatus[] = ["sent", "sent_manually"];
/** Statuses an owner `sent_manually` mark in Airtable replaces. */
const OWNER_MARKABLE = OWNER_REPLACEABLE;
export const CAMPAIGN_PAGE_SIZE = 100;
export const CAMPAIGN_MAX_PAGES = 5;
/** Most pending rows checked with IsConnection per scout run. */
export const SCOUT_MAX_ROWS = 500;
/** IsConnection checks per step, so one step stays short. */
export const SCOUT_CHUNK = 6;
/** provider_health lastError prefix once the "tracking stopped" Slack note was claimed. */
export const TRACKING_STOPPED_MARKER = "tracking stopped, owner notified";

export interface ScoutSummary {
  /** Set when the trial ended or HeyReach refused the key: nothing was checked. */
  stoppedBy: TrackingStopReason | null;
  /** Owner `sent_manually` marks taken over from Airtable. */
  imported: number;
  /** Rows whose failed Airtable write was retried. */
  airtableRetried: number;
  /** IsConnection checks made. */
  checked: number;
  accepted: number;
  alreadyConnected: number;
  sentManually: number;
  failed: number;
  expired: number;
  /** Slack acceptance alerts delivered. */
  alerts: number;
  /** HeyReach reported the sender account under review; sending stops for today. */
  accountWarning: boolean;
  /** Status counts and the message, when the summary was posted. */
  counts: Partial<Record<LiRequestStatus, number>> | null;
  summaryText: string | null;
}

interface ScoutStepResult {
  /** Lead uuids this step moved to accepted (each gets one alert). */
  accepted: string[];
  checked: number;
  alreadyConnected: number;
  sentManually: number;
  failed: number;
  expired: number;
  accountWarning: boolean;
  authFailed: boolean;
  unavailable: boolean;
}

const emptyStep = (): ScoutStepResult => ({
  accepted: [],
  checked: 0,
  alreadyConnected: 0,
  sentManually: 0,
  failed: 0,
  expired: 0,
  accountWarning: false,
  authFailed: false,
  unavailable: false,
});

const leadCtx = (s: OutreachServices, lead: LeadRow): CallContext => ({
  ...s.ctx,
  leadId: lead.id,
  logger: s.logger.child({ leadId: lead.leadId }),
});

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Moves a lead to `accepted` if its status allows it; null when another caller already did. */
function claimAcceptance(
  s: OutreachServices,
  leadUuid: string,
  at: Date,
): Promise<LinkedinOutreachRow | null> {
  return s.repo.transitionOutreach(leadUuid, s.mode, ACCEPTABLE, {
    status: "accepted",
    acceptedAt: at,
    lastCheckedAt: new Date(s.clock.now()),
  });
}

/**
 * Moves a lead to `accepted` once (from sent, sent_manually or pending_expired) and writes
 * Airtable. The update is one atomic conditional write, so only one caller gets the row
 * back: webhook, campaign read and IsConnection never alert twice. The caller posts the
 * Slack alert in its own step with `alertAcceptance`.
 */
export async function acceptLead(
  s: OutreachServices,
  leadUuid: string,
  at: Date,
): Promise<LinkedinOutreachRow | null> {
  const row = await claimAcceptance(s, leadUuid, at);
  if (!row) return null;
  const lead = await s.repo.getLeadById(leadUuid);
  if (lead) await syncAirtable(s, [{ lead, row }]);
  return row;
}

/**
 * Posts the one Slack alert for an accepted lead. `alerted_at` is claimed first in one
 * atomic conditional update, so whoever calls this (webhook, scout, or the scout's sweep of
 * accepted rows never alerted) only one caller posts.
 */
export async function alertAcceptance(s: OutreachServices, leadUuid: string): Promise<SlackResult> {
  const lead = await s.repo.getLeadById(leadUuid);
  if (!lead) return { delivered: false, reason: "lead not found" };
  const claimed = await s.repo.claimOutreachAlert(leadUuid, s.mode, new Date(s.clock.now()));
  if (!claimed) return { delivered: false, reason: "nothing to alert" };
  const res = await postSlack(s.slack, acceptanceMessage(lead, s.live), leadCtx(s, lead), {
    kind: "acceptance",
    leadId: lead.leadId,
  });
  // A failed post gives the claim back, so the scout's sweep of unalerted acceptances posts
  // it later. Without a webhook URL the log line is the alert, so the claim stays.
  if (!res.delivered && res.reason !== "not_configured")
    await s.repo.upsertOutreach(leadUuid, s.mode, { alertedAt: null });
  return res;
}

/** Accepted rows that never got their alert (a step failed between accept and alert). */
async function unalertedAcceptances(s: OutreachServices): Promise<string[]> {
  return (
    await s.repo.listOutreachByStatus(s.mode, ["accepted"], SCOUT_MAX_ROWS, { unalerted: true })
  ).map((r) => r.leadId);
}

async function alertAll(
  s: OutreachServices,
  steps: OutreachSteps,
  leadUuids: readonly string[],
): Promise<number> {
  let delivered = 0;
  for (const uuid of new Set(leadUuids)) {
    const r = await steps.run(`alert-${uuid}`, () => alertAcceptance(s, uuid));
    if (r.delivered) delivered++;
  }
  return delivered;
}

/** HeyReach refused the key during the scout: stop sending and tracking until fixed. */
async function markAuthFailed(s: OutreachServices, message: string): Promise<void> {
  await s.repo.setProviderHealth(heyreachHealthName(s), {
    state: "exhausted",
    lastError: `HeyReach ${message}`,
  });
}

/**
 * Whether tracking has stopped for good (trial over by date, or HeyReach refused the key).
 * The first time, it claims the Slack note by writing the marker into provider_health, so
 * the note is posted once.
 */
async function trackingStop(
  s: OutreachServices,
): Promise<{ stop: TrackingStopReason | null; notify: boolean }> {
  const today = zonedParts(s.clock.now(), s.zone).date;
  const name = heyreachHealthName(s);
  const health = await s.repo.getProviderHealth(name);
  let stop: TrackingStopReason | null = null;
  if (s.trialEndsOn !== undefined && today > s.trialEndsOn) stop = "trial_ended";
  else if (health?.state === "exhausted" || health?.state === "misconfigured")
    stop = "heyreach_auth";
  if (!stop) return { stop: null, notify: false };
  if (health?.lastError?.startsWith(TRACKING_STOPPED_MARKER)) return { stop, notify: false };
  await s.repo.setProviderHealth(name, {
    state: "exhausted",
    lastError: `${TRACKING_STOPPED_MARKER}: ${stop}`,
  });
  return { stop, notify: true };
}

async function notifyTrackingStopped(s: OutreachServices, reason: TrackingStopReason) {
  const res = await postSlack(s.slack, trackingStoppedMessage(reason, s.live), s.ctx, {
    kind: "tracking_stopped",
    leadId: null,
  });
  // A failed post gives the claim back (the marker is dropped, the stop stays), so a later
  // scout posts the note. Without a webhook URL the log line is the note.
  if (!res.delivered && res.reason !== "not_configured")
    await s.repo.setProviderHealth(heyreachHealthName(s), {
      state: "exhausted",
      lastError: `HeyReach tracking stopped: ${reason}`,
    });
  return res;
}

/**
 * Takes over leads the owner marked `sent_manually` in Airtable (requests sent by hand).
 * Returns how many rows changed, or null when Airtable could not be read.
 */
async function importOwnerMarks(
  s: OutreachServices,
  max = Number.POSITIVE_INFINITY,
): Promise<{ changed: number; remaining: number } | null> {
  let ids: string[];
  try {
    ids = await listOwnerSentManually(s.airtable, s.ctx);
  } catch (error) {
    if (!isProviderError(error)) throw error;
    s.logger.warn("reading owner sent_manually marks failed", { error: errorText(error) });
    return null;
  }
  if (!ids.length) return { changed: 0, remaining: 0 };
  // One query for all marks; only leads whose row a mark still replaces need a write.
  const todo = (await s.repo.listLeadsWithOutreach(s.mode, { leadIds: ids })).filter(
    ({ outreach }) =>
      outreach === null || OWNER_MARKABLE.includes(outreach.status as LiRequestStatus),
  );
  const changed: AirtableRow[] = [];
  const patch = {
    status: "sent_manually" as const,
    pendingSince: new Date(s.clock.now()),
    detail: "owner marked sent_manually in Airtable",
  };
  for (const { lead, outreach } of todo.slice(0, max)) {
    const row = outreach
      ? await s.repo.transitionOutreach(lead.id, s.mode, OWNER_MARKABLE, {
          ...patch,
          planDay: null,
          plannedFor: null,
        })
      : await s.repo.upsertOutreach(lead.id, s.mode, patch);
    if (row) changed.push({ lead, row });
  }
  await syncAirtable(s, changed);
  return { changed: changed.length, remaining: Math.max(0, todo.length - max) };
}

/** Turns a failed HeyReach scout call into flags; non-provider errors are rethrown. */
async function scoutFailure(
  s: OutreachServices,
  out: ScoutStepResult,
  error: unknown,
  what: string,
): Promise<void> {
  const c = classifyHeyReachError(error);
  if (!c) throw error;
  if (c.kind === "auth") {
    await markAuthFailed(s, c.message);
    out.authFailed = true;
  } else if (c.kind === "unavailable") out.unavailable = true;
  s.logger.warn(`scout: ${what} failed`, { kind: c.kind, error: c.message });
}

/** One campaign lead whose HeyReach state may change our row (compact, a step output). */
interface CampaignAction {
  url: string;
  kind: "accepted" | "already_connected" | "sent_manually" | "failed";
  detail: string;
}

/** Statuses each campaign action moves a row from. */
const ACTION_FROM: Record<CampaignAction["kind"], readonly LiRequestStatus[]> = {
  accepted: ACCEPTABLE,
  already_connected: PENDING,
  sent_manually: ["sent"],
  failed: ["sent"],
};

interface CampaignPage {
  actions: CampaignAction[];
  more: boolean;
  accountWarning: boolean;
  authFailed: boolean;
  unavailable: boolean;
}

/** Reads one page of the campaign's leads (no writes besides the call log). */
async function readCampaignPage(s: OutreachServices, page: number): Promise<CampaignPage> {
  const out = emptyStep();
  let result: HeyReachCampaignLeadsPage;
  try {
    result = await getCampaignLeads(
      s.heyreach,
      page * CAMPAIGN_PAGE_SIZE,
      CAMPAIGN_PAGE_SIZE,
      s.ctx,
    );
  } catch (error) {
    await scoutFailure(s, out, error, "campaign lead read");
    const { authFailed, unavailable } = out;
    return { actions: [], more: false, accountWarning: false, authFailed, unavailable };
  }
  const actions: CampaignAction[] = [];
  let accountWarning = false;
  for (const item of result.items) {
    const kind = mapCampaignLead(item);
    if (kind === "account_warning") accountWarning = true;
    if (kind === "account_warning" || kind === "sent" || kind === "none") continue;
    const url = normalizeLinkedInUrl(item.profileUrl)?.url;
    if (!url) continue;
    const detail = [item.errorCode, item.leadCampaignStatusMessage]
      .filter((x): x is string => typeof x === "string" && x.trim() !== "")
      .join(": ")
      .slice(0, 500);
    actions.push({ url, kind, detail });
  }
  const seen = (page + 1) * CAMPAIGN_PAGE_SIZE;
  // Paging uses the raw page size: a dropped malformed item must not end the scan early.
  const more = result.pageSize >= CAMPAIGN_PAGE_SIZE && seen < result.totalCount;
  return { actions, more, accountWarning, authFailed: false, unavailable: false };
}

/** The oldest lead per LinkedIn URL, with its outreach row, in one query. */
async function leadsByUrl(s: OutreachServices, urls: readonly string[]) {
  const found = urls.length
    ? await s.repo.listLeadsWithOutreach(s.mode, { linkedinUrls: [...new Set(urls)] })
    : [];
  const byUrl = new Map<string, (typeof found)[number]>();
  // Sorted oldest first, like findLeadByLinkedinUrl.
  for (const f of found)
    if (f.lead.linkedinUrl && !byUrl.has(f.lead.linkedinUrl)) byUrl.set(f.lead.linkedinUrl, f);
  return byUrl;
}

/** Only the actions that would change a row now (one per URL), so later steps stay short. */
async function dueCampaignActions(
  s: OutreachServices,
  actions: readonly CampaignAction[],
): Promise<CampaignAction[]> {
  const byUrl = await leadsByUrl(
    s,
    actions.map((a) => a.url),
  );
  const seen = new Set<string>();
  return actions.filter((a) => {
    if (seen.has(a.url)) return false;
    seen.add(a.url);
    const status = byUrl.get(a.url)?.outreach?.status as LiRequestStatus | undefined;
    return status !== undefined && ACTION_FROM[a.kind].includes(status);
  });
}

/** Applies one chunk of campaign actions and writes Airtable for the changed rows. */
async function applyCampaignActions(
  s: OutreachServices,
  actions: readonly CampaignAction[],
): Promise<ScoutStepResult> {
  const out = emptyStep();
  const byUrl = await leadsByUrl(
    s,
    actions.map((a) => a.url),
  );
  const changed: AirtableRow[] = [];
  for (const a of actions) {
    const lead = byUrl.get(a.url)?.lead;
    if (!lead) continue;
    const now = new Date(s.clock.now());
    let row: LinkedinOutreachRow | null = null;
    switch (a.kind) {
      case "accepted":
        row = await claimAcceptance(s, lead.id, now);
        if (row) out.accepted.push(lead.id);
        break;
      case "already_connected":
        row = await s.repo.transitionOutreach(lead.id, s.mode, PENDING, {
          status: "already_connected",
          lastCheckedAt: now,
          detail: a.detail || null,
        });
        if (row) out.alreadyConnected++;
        break;
      case "sent_manually":
        row = await s.repo.transitionOutreach(lead.id, s.mode, ["sent"], {
          status: "sent_manually",
          detail: a.detail || "HeyReach reports an earlier invitation",
        });
        if (row) out.sentManually++;
        break;
      case "failed":
        row = await s.repo.transitionOutreach(lead.id, s.mode, ["sent"], {
          status: "failed",
          detail: a.detail || "HeyReach could not send the request",
        });
        if (row) out.failed++;
        break;
    }
    if (row) changed.push({ lead, row });
  }
  await syncAirtable(s, changed);
  return out;
}

/**
 * Reads the campaign's leads (pages of 100, at most 5 pages, one step each), keeps the
 * actions that change a row, and applies them in chunks of MARKS_PER_STEP.
 */
async function scanCampaignInSteps(
  s: OutreachServices,
  steps: OutreachSteps,
): Promise<ScoutStepResult[]> {
  const head = emptyStep();
  const actions: CampaignAction[] = [];
  for (let page = 0; page < CAMPAIGN_MAX_PAGES; page++) {
    const r = await steps.run(`campaign-page-${String(page)}`, () => readCampaignPage(s, page));
    actions.push(...r.actions);
    head.accountWarning ||= r.accountWarning;
    head.authFailed ||= r.authFailed;
    head.unavailable ||= r.unavailable;
    if (!r.more) break;
  }
  // A refused key is the stronger stop: a day cooldown must not replace it.
  if (head.accountWarning && !head.authFailed)
    await steps.run("campaign-account-warning", () =>
      stopDay(s, dayOf(s, s.clock.now()), "HeyReach AccountUnderReview"),
    );
  const results = [head];
  const due = actions.length
    ? await steps.run("campaign-due", () => dueCampaignActions(s, actions))
    : [];
  for (let i = 0; i < due.length; i += MARKS_PER_STEP) {
    const chunk = due.slice(i, i + MARKS_PER_STEP);
    results.push(
      await steps.run(`campaign-apply-${String(i / MARKS_PER_STEP)}`, () =>
        applyCampaignActions(s, chunk),
      ),
    );
  }
  return results;
}

/** The campaign's one sender, or null (with flags) when it cannot be used. */
async function scoutSender(
  s: OutreachServices,
): Promise<{ sender: number | null; out: ScoutStepResult }> {
  const out = emptyStep();
  let campaign: HeyReachCampaign;
  try {
    campaign = await getCampaign(s.heyreach, s.ctx);
  } catch (error) {
    await scoutFailure(s, out, error, "campaign lookup");
    return { sender: null, out };
  }
  const [sender] = campaign.accountIds;
  if (campaign.accountIds.length !== 1 || sender === undefined) {
    s.logger.warn("scout: campaign needs exactly one sender", {
      senders: campaign.accountIds.length,
    });
    return { sender: null, out };
  }
  return { sender, out };
}

/**
 * IsConnection for one chunk of pending rows: connected means accepted; otherwise a request
 * older than 21 days becomes `pending_expired`; otherwise only `last_checked_at` changes.
 */
async function checkConnections(
  s: OutreachServices,
  sender: number,
  leadUuids: readonly string[],
): Promise<ScoutStepResult> {
  const out = emptyStep();
  const changed: AirtableRow[] = [];
  const found = leadUuids.length ? await s.repo.listLeadsWithOutreach(s.mode, { leadUuids }) : [];
  for (const { lead, outreach: row } of found) {
    const uuid = lead.id;
    if (!row || !PENDING.includes(row.status as LiRequestStatus)) continue;
    const url = lead.linkedinUrl?.trim() ?? "";
    if (url === "") continue;
    let connected: boolean;
    try {
      connected = await isConnection(s.heyreach, sender, url, "scout", leadCtx(s, lead));
    } catch (error) {
      await scoutFailure(s, out, error, "connection check");
      if (out.authFailed || out.unavailable) break;
      continue;
    }
    out.checked++;
    const now = new Date(s.clock.now());
    if (connected) {
      const won = await claimAcceptance(s, uuid, now);
      if (won) {
        out.accepted.push(uuid);
        changed.push({ lead, row: won });
      }
      continue;
    }
    if (isPendingExpired(row, now.getTime())) {
      const expired = await s.repo.transitionOutreach(uuid, s.mode, PENDING, {
        status: "pending_expired",
        lastCheckedAt: now,
      });
      if (expired) {
        out.expired++;
        changed.push({ lead, row: expired });
      }
      continue;
    }
    await s.repo.upsertOutreach(uuid, s.mode, { lastCheckedAt: now });
  }
  await syncAirtable(s, changed);
  return out;
}

/**
 * Writes Airtable again for outreach rows whose last write failed. Run only after the
 * owner's marks were read, so a retried `not_sent` or `scheduled` never replaces one.
 * Returns how many rows were retried.
 */
async function retryFailedAirtable(
  s: OutreachServices,
  leadUuids: readonly string[],
): Promise<number> {
  if (!leadUuids.length) return 0;
  const todo: AirtableRow[] = [];
  for (const { lead, outreach } of await s.repo.listLeadsWithOutreach(s.mode, { leadUuids }))
    if (outreach?.airtableSyncStatus === "failed") todo.push({ lead, row: outreach });
  await syncAirtable(s, todo);
  return todo.length;
}

/** Lead uuids of rows whose last Airtable write failed. */
async function listFailedAirtable(s: OutreachServices): Promise<string[]> {
  // Filtered in the query, so failed rows past the oldest SCOUT_MAX_ROWS are still found.
  const rows = await s.repo.listOutreachByStatus(s.mode, LI_REQUEST_STATUSES, SCOUT_MAX_ROWS, {
    airtableSyncStatus: "failed",
  });
  return rows.map((r) => r.leadId);
}

async function postSummary(s: OutreachServices) {
  const counts = await s.repo.outreachStatusCounts(s.mode);
  const text = summaryMessage(counts, s.live);
  const res = await postSlack(s.slack, text, s.ctx, { kind: "summary", leadId: null });
  return { counts, text, delivered: res.delivered };
}

/**
 * The twice-daily scout: stop for good after the trial (one Slack note), take over owner
 * `sent_manually` marks, read the campaign's leads, ask IsConnection for the remaining sent
 * and sent_manually rows, expire requests after 21 days, write Airtable for changed rows,
 * post one Slack alert per new acceptance, and the daily summary when asked.
 */
export async function runScout(
  s: OutreachServices,
  steps: OutreachSteps,
  opts: { summary: boolean },
): Promise<ScoutSummary> {
  const out: ScoutSummary = {
    stoppedBy: null,
    imported: 0,
    airtableRetried: 0,
    checked: 0,
    accepted: 0,
    alreadyConnected: 0,
    sentManually: 0,
    failed: 0,
    expired: 0,
    alerts: 0,
    accountWarning: false,
    counts: null,
    summaryText: null,
  };

  const check = await steps.run("tracking-check", () => trackingStop(s));
  if (check.stop) {
    const reason = check.stop;
    if (check.notify)
      await steps.run("tracking-stopped-note", () => notifyTrackingStopped(s, reason));
    return { ...out, stoppedBy: reason };
  }

  const imported = await importOwnerMarksInSteps(s, steps, "");
  out.imported = imported ?? 0;

  const results: ScoutStepResult[] = await scanCampaignInSteps(s, steps);
  if (!results.some((r) => r.authFailed)) {
    const who = await steps.run("scout-sender", () => scoutSender(s));
    results.push(who.out);
    const sender = who.sender;
    const ids =
      sender === null
        ? []
        : await steps.run("list-pending", async () =>
            (await s.repo.listOutreachByStatus(s.mode, PENDING, SCOUT_MAX_ROWS)).map(
              (r) => r.leadId,
            ),
          );
    for (let i = 0; sender !== null && i < ids.length; i += SCOUT_CHUNK) {
      const chunk = ids.slice(i, i + SCOUT_CHUNK);
      const r = await steps.run(`check-connections-${String(i / SCOUT_CHUNK)}`, () =>
        checkConnections(s, sender, chunk),
      );
      results.push(r);
      if (r.authFailed || r.unavailable) break;
    }
  }

  for (const r of results) {
    out.checked += r.checked;
    out.accepted += r.accepted.length;
    out.alreadyConnected += r.alreadyConnected;
    out.sentManually += r.sentManually;
    out.failed += r.failed;
    out.expired += r.expired;
    out.accountWarning ||= r.accountWarning;
  }
  const missed = await steps.run("list-unalerted", () => unalertedAcceptances(s));
  out.alerts = await alertAll(s, steps, [...results.flatMap((r) => r.accepted), ...missed]);
  if (imported !== null) {
    const failed = await steps.run("airtable-retry-list", () => listFailedAirtable(s));
    for (let i = 0; i < failed.length; i += MARKS_PER_STEP) {
      const chunk = failed.slice(i, i + MARKS_PER_STEP);
      out.airtableRetried += await steps.run(`airtable-retry-${String(i / MARKS_PER_STEP)}`, () =>
        retryFailedAirtable(s, chunk),
      );
    }
  }

  if (results.some((r) => r.authFailed)) {
    const after = await steps.run("tracking-check-after", () => trackingStop(s));
    const reason = after.stop;
    if (reason && after.notify)
      await steps.run("tracking-stopped-note", () => notifyTrackingStopped(s, reason));
    return { ...out, stoppedBy: reason };
  }

  if (opts.summary) {
    const summary = await steps.run("summary", () => postSummary(s));
    out.counts = summary.counts;
    out.summaryText = summary.text;
  }
  return out;
}

export interface HeyReachEventInput {
  eventType: string;
  profileUrl: string;
  /** ISO time from the webhook, or null when it had none. */
  occurredAt: string | null;
}

export type HeyReachEventOutcome =
  "accepted" | "duplicate" | "sent_refined" | "ignored" | "unknown_lead";

export interface HeyReachEventResult {
  outcome: HeyReachEventOutcome;
  /** Internal lead uuid, when the profile matched a lead. */
  leadUuid: string | null;
  alerted: boolean;
}

function eventTime(s: OutreachServices, occurredAt: string | null): Date {
  const ms = occurredAt === null ? Number.NaN : Date.parse(occurredAt);
  const now = s.clock.now();
  return Number.isFinite(ms) && ms <= now ? new Date(ms) : new Date(now);
}

async function applyHeyReachEvent(
  s: OutreachServices,
  input: HeyReachEventInput,
): Promise<{ outcome: HeyReachEventOutcome; leadUuid: string | null }> {
  const url = normalizeLinkedInUrl(input.profileUrl)?.url;
  const lead = url ? await s.repo.findLeadByLinkedinUrl(url) : null;
  if (!lead) return { outcome: "unknown_lead", leadUuid: null };
  if (input.eventType === HEYREACH_EVENT_ACCEPTED) {
    const row = await acceptLead(s, lead.id, eventTime(s, input.occurredAt));
    return { outcome: row ? "accepted" : "duplicate", leadUuid: lead.id };
  }
  if (input.eventType === HEYREACH_EVENT_SENT && input.occurredAt !== null) {
    const sentAt = eventTime(s, input.occurredAt);
    const row = await s.repo.transitionOutreach(lead.id, s.mode, ["sent"], {
      requestSentAt: sentAt,
      pendingSince: sentAt,
    });
    if (row) await syncAirtable(s, [{ lead, row }]);
    return { outcome: row ? "sent_refined" : "ignored", leadUuid: lead.id };
  }
  return { outcome: "ignored", leadUuid: lead.id };
}

/**
 * One HeyReach webhook event: CONNECTION_REQUEST_ACCEPTED accepts the lead (once) and posts
 * its alert in a separate step; CONNECTION_REQUEST_SENT refines `request_sent_at` of a sent
 * row. Unknown profiles and other events change nothing.
 */
export async function handleHeyReachEvent(
  s: OutreachServices,
  steps: OutreachSteps,
  input: HeyReachEventInput,
): Promise<HeyReachEventResult> {
  const applied = await steps.run("apply-event", () => applyHeyReachEvent(s, input));
  const uuid = applied.leadUuid;
  // A duplicate may be the retry of an accept whose alert never went out; the alert claim
  // keeps it to one post.
  const mayAlert = applied.outcome === "accepted" || applied.outcome === "duplicate";
  if (!mayAlert || uuid === null) return { ...applied, alerted: false };
  const alert = await steps.run(`alert-${uuid}`, () => alertAcceptance(s, uuid));
  return { ...applied, alerted: alert.delivered };
}

// ============================================================================ alert test (MARKEYE-151)

/** Synthetic lead for the `[TEST]` samples: never a real person. */
const TEST_LEAD = { fullName: "Test Lead", companyName: "Example Firm" };

/**
 * Posts one `[TEST]` sample of every outreach Slack alert to the real channel. Uses the
 * configured webhook even in dry run, because the owner asked for it; text is synthetic.
 */
export async function postAlertTest(
  slack: SlackConfig | null,
  ctx: CallContext,
): Promise<{ posted: number; delivered: number }> {
  const t = (text: string) => `[TEST] ${text}`;
  const samples: [Parameters<typeof postSlack>[3]["kind"], string][] = [
    ["test", t(planMessage("2026-01-01", 20, "09:12 America/New_York", null, true))],
    ["test", t(sentMessage(TEST_LEAD, true))],
    ["test", t(failedMessage(TEST_LEAD, "HeyReach added 0 leads (failed 1)", true))],
    ["test", t(stopMessage("account_warning", "sender account warning", true))],
    ["test", t(stopMessage("heyreach_unavailable", "HeyReach HTTP 503", true))],
    ["test", t(acceptanceMessage({ ...TEST_LEAD, linkedinUrl: null }, true))],
    ["test", t(summaryMessage({ sent: 18, accepted: 3, failed: 1, sent_manually: 1 }, true))],
  ];
  let delivered = 0;
  for (const [kind, text] of samples)
    if ((await postSlack(slack, text, ctx, { kind, leadId: null })).delivered) delivered++;
  return { posted: samples.length, delivered };
}
