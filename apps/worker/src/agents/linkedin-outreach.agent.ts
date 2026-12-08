/**
 * LinkedIn outreach decisions (ADR 0004, MARKEYE-148). Pure rules, no I/O: which leads may
 * get a plain connection request, when today's requests go out, when the day must stop, and
 * how HeyReach answers map onto `li_request_status`. Randomness and time are injected.
 */
import { LI_REQUEST_STATUSES, type LiRequestStatus } from "@hygiene/shared";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MIN_GAP_MS = 3 * 60 * 1000;
export const PENDING_EXPIRY_DAYS = 21;

// ---------------------------------------------------------------------------- eligibility

export interface OutreachLeadView {
  linkedinStatus: string;
  linkedinUrl: string | null;
  airtableSyncStatus: string;
  airtableRecordId: string | null;
}

export interface OutreachRowView {
  status: string;
  hold: boolean;
}

/**
 * A lead may be planned when its LinkedIn profile is live, it has a URL, it is synced to
 * Airtable (where the owner's switch is read), and it has no outreach row yet or a
 * `not_sent` row without an owner hold. Email status, `next_action` and past email replies
 * do not matter (owner rule 2026-10-30, MARKEYE-151): every verified profile gets one request.
 */
export function isEligibleForOutreach(
  lead: OutreachLeadView,
  row: OutreachRowView | null,
): boolean {
  if (lead.linkedinStatus !== "linkedin_live") return false;
  if (lead.linkedinUrl === null || lead.linkedinUrl.trim() === "") return false;
  if (lead.airtableSyncStatus !== "synced" || lead.airtableRecordId === null) return false;
  if (row === null) return true;
  return row.status === "not_sent" && !row.hold;
}

// ---------------------------------------------------------------------------- pacing

export interface PlanSendTimesInput {
  startMs: number;
  endMs: number;
  nowMs: number;
  count: number;
  /** Returns a number in [0, 1), like Math.random. */
  random: () => number;
  minGapMs?: number;
}

/**
 * Random send times inside [max(start, now), end). The usable window is split into equal
 * slots and each time gets a random offset of at most (slot - minGap) inside its slot, so
 * consecutive times are always at least `minGapMs` apart. When the window is too short for
 * `count` slots of `minGapMs`, fewer times are returned.
 */
export function planSendTimes(input: PlanSendTimesInput): number[] {
  const { startMs, endMs, nowMs, random, minGapMs = DEFAULT_MIN_GAP_MS } = input;
  const from = Math.max(startMs, nowMs);
  const span = endMs - from;
  if (input.count <= 0 || span <= 0 || minGapMs <= 0) return [];
  const count = Math.min(Math.floor(input.count), Math.floor(span / minGapMs));
  if (count <= 0) return [];
  const slot = Math.floor(span / count);
  const jitter = slot - minGapMs;
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    const r = Math.min(Math.max(random(), 0), 0.999_999);
    times.push(from + i * slot + Math.floor(r * jitter));
  }
  return times;
}

// ---------------------------------------------------------------------------- hard stops

export type OutreachStopReason =
  | "paused"
  | "trial_ended"
  | "heyreach_auth"
  | "day_stopped"
  | "outside_window"
  | "daily_limit"
  | "campaign_not_running"
  | "account_warning"
  | "heyreach_unavailable"
  /** The owner's sent_manually marks could not be read, so nothing is planned today. */
  | "airtable_unavailable";

export interface ProviderHealthView {
  state: string;
  cooldownUntil: Date | null;
}

export interface DayStopInput {
  paused: boolean;
  /** Last trial day, YYYY-MM-DD, or undefined when unknown. */
  trialEndsOn: string | undefined;
  /** Today in the send zone, YYYY-MM-DD. */
  today: string;
  health: ProviderHealthView | null;
  nowMs: number;
  /** Inside the send window on a send day (weekdays, or every day with weekends on). */
  inWindow: boolean;
  sentToday: number;
  limit: number;
}

/** First hard stop that applies before any HeyReach call, or null to go ahead. */
export function dayStopReason(input: DayStopInput): OutreachStopReason | null {
  if (input.paused) return "paused";
  if (input.trialEndsOn !== undefined && input.today > input.trialEndsOn) return "trial_ended";
  const h = input.health;
  if (h?.state === "exhausted" || h?.state === "misconfigured") return "heyreach_auth";
  if (h?.state === "cooling_down" && h.cooldownUntil && h.cooldownUntil.getTime() > input.nowMs)
    return "day_stopped";
  if (!input.inWindow) return "outside_window";
  if (input.sentToday >= input.limit) return "daily_limit";
  return null;
}

// ---------------------------------------------------------------------------- owner switch

export interface OwnerFields {
  found: boolean;
  linkedinStatus: string | null;
  liRequestStatus: string | null;
}

export type OwnerSwitchDecision = "hold" | "sent_manually" | "proceed" | "retry_later";

/**
 * Reads the owner's Airtable switch right before a send. `null` means the read failed.
 * Not `linkedin_live` holds the lead for good; `sent_manually` means the owner already sent
 * a request by hand; a failed read or missing record retries later without a hold.
 */
export function ownerSwitchDecision(airtable: OwnerFields | null): OwnerSwitchDecision {
  if (!airtable?.found) return "retry_later";
  if (airtable.linkedinStatus !== "linkedin_live") return "hold";
  if (airtable.liRequestStatus === "sent_manually") return "sent_manually";
  return "proceed";
}

// ---------------------------------------------------------------------------- HeyReach answers

export interface AddLeadsCounts {
  addedLeadsCount: number;
  updatedLeadsCount: number;
  failedLeadsCount: number;
}

/**
 * Maps an AddLeadsToCampaignV2 answer for one lead. HeyReach never adds a lead twice, so
 * "updated only" means the lead was already in the campaign: added by the owner by hand,
 * unless this is our own retry of an add we already attempted.
 */
export function mapAddLeadsResult(
  body: AddLeadsCounts,
  addAttempted: boolean,
): "sent" | "sent_manually" | "failed" {
  if (body.addedLeadsCount >= 1) return "sent";
  if (body.updatedLeadsCount >= 1) return addAttempted ? "sent" : "sent_manually";
  return "failed";
}

export interface CampaignLeadView {
  leadCampaignStatus?: string | null | undefined;
  leadConnectionStatus?: string | null | undefined;
  errorCode?: string | null | undefined;
  leadCampaignStatusMessage?: string | null | undefined;
}

export type CampaignLeadOutcome =
  | "accepted"
  | "sent"
  | "already_connected"
  | "sent_manually"
  | "failed"
  | "account_warning"
  | "none";

const eq = (a: string | null | undefined, b: string) => (a ?? "").toLowerCase() === b.toLowerCase();

/**
 * Maps a GetLeadsFromCampaign item. Seen live (MARKEYE-74, 35 reads): leadCampaignStatus
 * Pending | InSequence | Finished, leadConnectionStatus None | ConnectionSent |
 * ConnectionAccepted, errorCode always null. The error codes below come from HeyReach's CLI
 * docs and were never seen live; a pending invitation sent by hand has no documented code, so
 * any error code or failure message mentioning an invitation or pending request counts as
 * `sent_manually`.
 */
export function mapCampaignLead(item: CampaignLeadView): CampaignLeadOutcome {
  if (eq(item.leadConnectionStatus, "ConnectionAccepted")) return "accepted";
  if (eq(item.errorCode, "AlreadyAConnection")) return "already_connected";
  if (eq(item.errorCode, "AccountUnderReview")) return "account_warning";
  if (eq(item.errorCode, "TryingToResendConnectionRequestTooSoon")) return "sent_manually";
  const failed = eq(item.leadCampaignStatus, "Failed");
  const hasError = (item.errorCode ?? "").trim() !== "";
  if (failed || hasError) {
    const text = `${item.errorCode ?? ""} ${item.leadCampaignStatusMessage ?? ""}`;
    if (/invit|pending/i.test(text)) return "sent_manually";
    return "failed";
  }
  if (eq(item.leadConnectionStatus, "ConnectionSent")) return "sent";
  return "none";
}

export interface AccountView {
  authIsValid: boolean;
  connectionRequestCooldown: boolean;
  isActive: boolean;
}

/**
 * Why the sender cannot send now, or null. Only a lost LinkedIn login or a connection
 * cooldown stops the day. `isActive` is ignored (MARKEYE-155): HeyReach sets it false when
 * the sender is in no running campaign, which is normal once the campaign is Finished, and
 * the next add starts the campaign again.
 */
export function accountProblem(account: AccountView): string | null {
  if (!account.authIsValid) return "LinkedIn account disconnected from HeyReach, reconnect it";
  if (account.connectionRequestCooldown) return "LinkedIn connection request cooldown";
  return null;
}

/** True when `accountProblem` finds a reason to stop. */
export function accountWarning(account: AccountView): boolean {
  return accountProblem(account) !== null;
}

export interface PendingRowView {
  status: string;
  requestSentAt: Date | null;
  pendingSince: Date | null;
  createdAt: Date;
}

/**
 * A request with no answer after `days` (HeyReach withdraws it after 21 days). `sent` rows
 * count from the request time; `sent_manually` rows have no known send time, so they count
 * from when the row became `sent_manually` (`pendingSince`). The row's creation time can be
 * much older (a lead planned weeks earlier), so it is only the fallback for rows written
 * before `pendingSince` existed.
 */
export function isPendingExpired(
  row: PendingRowView,
  nowMs: number,
  days = PENDING_EXPIRY_DAYS,
): boolean {
  let since: Date | null;
  if (row.status === "sent") since = row.requestSentAt;
  else if (row.status === "sent_manually") since = row.pendingSince ?? row.createdAt;
  else return false;
  if (since === null) return false;
  return nowMs - since.getTime() >= days * DAY_MS;
}

// ---------------------------------------------------------------------------- Slack text

const DRY_RUN_PREFIX = "[DRY RUN] ";
const prefix = (live: boolean) => (live ? "" : DRY_RUN_PREFIX);

export interface AcceptedLeadView {
  fullName: string | null;
  companyName: string | null;
  linkedinUrl: string | null;
}

export function acceptanceMessage(lead: AcceptedLeadView, live: boolean): string {
  const fullName = lead.fullName?.trim() ?? "";
  const companyName = lead.companyName?.trim() ?? "";
  const name = fullName === "" ? "A lead" : fullName;
  const company = companyName === "" ? "" : ` (${companyName})`;
  const url = lead.linkedinUrl ? ` ${lead.linkedinUrl}` : "";
  return `${prefix(live)}LinkedIn request accepted: ${name}${company}.${url}`;
}

const STATUS_LABELS: Record<LiRequestStatus, string> = {
  not_sent: "not sent",
  scheduled: "scheduled",
  sent: "sent",
  sent_manually: "sent by hand",
  already_connected: "already connected",
  accepted: "accepted",
  skipped_owner_hold: "held by owner",
  pending_expired: "expired",
  failed: "failed",
};

export type TrackingStopReason = "trial_ended" | "heyreach_auth";

/** One note when sending and tracking stop for good (trial over or HeyReach key refused). */
export function trackingStoppedMessage(reason: TrackingStopReason, live: boolean): string {
  const why =
    reason === "trial_ended"
      ? "the HeyReach trial has ended"
      : "HeyReach refused the API key (trial over or key revoked)";
  return `${prefix(live)}LinkedIn outreach stopped: ${why}. No more requests are sent and acceptances are no longer tracked.`;
}

/** Plain words for each stop, as the owner reads them in Slack. */
const STOP_LABELS: Record<OutreachStopReason, string> = {
  paused: "sending is paused (LINKEDIN_OUTREACH_PAUSED)",
  trial_ended: "the HeyReach trial has ended",
  heyreach_auth: "HeyReach refused the API key",
  day_stopped: "sending was stopped earlier today",
  outside_window: "outside today's send window",
  daily_limit: "today's limit is reached",
  campaign_not_running: "the HeyReach campaign is not running",
  account_warning: "HeyReach reports a problem with the LinkedIn sender account",
  heyreach_unavailable: "HeyReach is not answering",
  airtable_unavailable: "Airtable could not be read",
};

/** Stops that are a normal end of the day, not a problem. */
const ROUTINE_STOPS: ReadonlySet<OutreachStopReason> = new Set(["daily_limit", "outside_window"]);

export function isRoutineStop(reason: OutreachStopReason): boolean {
  return ROUTINE_STOPS.has(reason);
}

export interface LeadLabelView {
  fullName: string | null;
  companyName: string | null;
}

function leadLabel(lead: LeadLabelView): string {
  const fullName = lead.fullName?.trim() ?? "";
  const name = fullName === "" ? "A lead" : fullName;
  const company = lead.companyName?.trim() ?? "";
  return company === "" ? name : `${name} (${company})`;
}

/** Morning line: how many requests are planned today, or why none are. */
export function planMessage(
  date: string,
  planned: number,
  firstAt: string | null,
  stop: OutreachStopReason | null,
  live: boolean,
): string {
  // A routine stop with nothing planned still says why, never "no leads left".
  if (stop && (!isRoutineStop(stop) || planned === 0))
    return `${prefix(live)}LinkedIn outreach ${date}: nothing planned, ${STOP_LABELS[stop]}.`;
  if (planned === 0)
    return `${prefix(live)}LinkedIn outreach ${date}: no leads left to send. Account OK.`;
  const first = firstAt ? `, first at ${firstAt}` : "";
  return `${prefix(live)}LinkedIn outreach ${date}: ${String(planned)} requests planned${first}. Account OK.`;
}

export function sentMessage(lead: LeadLabelView, live: boolean): string {
  return `${prefix(live)}LinkedIn request sent: ${leadLabel(lead)}.`;
}

export function failedMessage(lead: LeadLabelView, detail: string | null, live: boolean): string {
  const why = detail?.trim() ? `: ${detail.trim()}` : "";
  return `${prefix(live)}LinkedIn request failed for ${leadLabel(lead)}${why}.`;
}

export function stopMessage(
  reason: OutreachStopReason,
  detail: string | null,
  live: boolean,
): string {
  const extra = detail?.trim() ? ` (${detail.trim()})` : "";
  return `${prefix(live)}LinkedIn sending stopped for today: ${STOP_LABELS[reason]}${extra}. Leads not sent go back in the queue.`;
}

export function summaryMessage(
  counts: Partial<Record<LiRequestStatus, number>>,
  live: boolean,
): string {
  const parts = LI_REQUEST_STATUSES.map((s) => `${STATUS_LABELS[s]} ${String(counts[s] ?? 0)}`);
  return `${prefix(live)}LinkedIn outreach summary: ${parts.join(", ")}.`;
}
