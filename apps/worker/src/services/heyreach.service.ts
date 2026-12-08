/**
 * HeyReach adapter for LinkedIn outreach (ADR 0004, MARKEYE-148). Plain connection requests
 * only: a lead is added to the owner's one-step campaign, and HeyReach sends the request
 * inside its schedule. No note, message or custom fields are ever sent.
 *
 * Endpoints (docs.heyreach.io, checked 2026-10-29): GET /campaign/GetById, POST
 * /li_account/GetAll, POST /MyNetwork/IsConnection, POST /campaign/AddLeadsToCampaignV2,
 * POST /campaign/GetLeadsFromCampaign. Header `X-API-KEY`.
 *
 * Every call goes through callProvider (logged, fixtures in dry run, never cached). Stored
 * payloads hold ids, a hash of the profile URL and the purpose, never names or keys.
 *
 * Confirmed live (MARKEYE-74, 2026-10-29 to 2026-11-11): every answer used real JSON numbers
 * and booleans. GetById {id, name, status, campaignAccountIds, progressStats, ...};
 * li_account/GetAll {items: [{id, isActive, authIsValid, connectionRequestCooldown,
 * accountLimits, ...}], totalCount}; IsConnection {isConnection}; AddLeadsToCampaignV2
 * {addedLeadsCount, updatedLeadsCount, failedLeadsCount}; GetLeadsFromCampaign {items, totalCount}.
 * Parsing stays lenient (strings are still coerced) because the docs type them as strings.
 */
import { z } from "zod";
import { normalizeLinkedInUrl } from "../agents/normalizer.agent";
import { HttpError, ResponseShapeError, TimeoutError } from "../lib/errors";
import { sha256Hex } from "../lib/utils";
import { callProvider, type CallContext } from "./provider-client";

export const HEYREACH_BASE_URL = "https://api.heyreach.io/api/public";

export interface HeyReachConfig {
  apiKey: string;
  /** Campaign id, digits only. */
  campaignId: string;
}

/** Why IsConnection is asked: right before a send, or by the scout looking for acceptances. */
export type IsConnectionPurpose = "pre_send" | "scout";

/** The only lead fields ever sent to HeyReach. */
export interface HeyReachLead {
  firstName: string;
  lastName: string;
  profileUrl: string;
  companyName: string;
  position: string;
}

const lenientNumber = z.coerce.number();
const lenientBoolean = z
  .union([z.boolean(), z.string(), z.number()])
  .transform((v) =>
    typeof v === "boolean"
      ? v
      : typeof v === "number"
        ? v !== 0
        : v.trim().toLowerCase() === "true",
  );

const CampaignSchema = z
  .object({
    id: lenientNumber.nullish(),
    status: z.string().nullish(),
    campaignAccountIds: z.array(lenientNumber).nullish(),
  })
  .loose();

const AccountSchema = z
  .object({
    id: lenientNumber,
    // Missing auth flag counts as invalid, so an unknown shape stops sending.
    authIsValid: lenientBoolean.nullish().transform((v) => v ?? false),
    connectionRequestCooldown: lenientBoolean.nullish().transform((v) => v ?? false),
    isActive: lenientBoolean.nullish().transform((v) => v ?? false),
  })
  .loose();

const AccountsPageSchema = z
  .object({ items: z.array(z.unknown()).nullish(), totalCount: lenientNumber.nullish() })
  .loose();

const IsConnectionSchema = z.object({ isConnection: lenientBoolean }).loose();

const AddLeadsSchema = z
  .object({
    // Completeness is checked in addLeadToCampaign; a missing count never means "0 added".
    addedLeadsCount: lenientNumber.nullish(),
    updatedLeadsCount: lenientNumber.nullish(),
    failedLeadsCount: lenientNumber.nullish(),
  })
  .loose();

const CampaignLeadSchema = z
  .object({
    profileUrl: z.string().nullish(),
    linkedInUserProfile: z.object({ profileUrl: z.string().nullish() }).loose().nullish(),
    leadCampaignStatus: z.string().nullish(),
    leadConnectionStatus: z.string().nullish(),
    errorCode: z.string().nullish(),
    leadCampaignStatusMessage: z.string().nullish(),
  })
  .loose();

const CampaignLeadsPageSchema = z
  .object({ items: z.array(z.unknown()).nullish(), totalCount: lenientNumber.nullish() })
  .loose();

export interface HeyReachCampaign {
  status: string;
  accountIds: number[];
}

export interface HeyReachAccount {
  id: number;
  authIsValid: boolean;
  connectionRequestCooldown: boolean;
  isActive: boolean;
}

export interface AddLeadCounts {
  addedLeadsCount: number;
  updatedLeadsCount: number;
  failedLeadsCount: number;
}

export interface HeyReachCampaignLead {
  profileUrl: string | null;
  leadCampaignStatus: string | null;
  leadConnectionStatus: string | null;
  errorCode: string | null;
  leadCampaignStatusMessage: string | null;
}

export interface HeyReachCampaignLeadsPage {
  /** Items that parsed; malformed ones are dropped. */
  items: HeyReachCampaignLead[];
  /** Items HeyReach returned on this page, malformed ones included (drives paging). */
  pageSize: number;
  totalCount: number;
}

/** A profile URL is personal data: only its hash is stored in provider_responses. */
export function profileHash(profileUrl: string): Promise<string> {
  return sha256Hex(`linkedin:${profileUrl.trim().toLowerCase()}`);
}

const headers = (cfg: HeyReachConfig) => ({ "X-API-KEY": cfg.apiKey });
const campaignNumber = (cfg: HeyReachConfig) => Number(cfg.campaignId);

/** Status and sender ids of the configured campaign. */
export async function getCampaign(
  cfg: HeyReachConfig,
  ctx: CallContext,
): Promise<HeyReachCampaign> {
  const q = new URLSearchParams({ campaignId: cfg.campaignId });
  const res = await callProvider(ctx, {
    provider: "heyreach",
    endpoint: "/campaign/GetById",
    method: "GET",
    url: `${HEYREACH_BASE_URL}/campaign/GetById?${q.toString()}`,
    headers: headers(cfg),
    payload: { campaignId: cfg.campaignId },
    cacheTtlMs: 0,
  });
  const parsed = CampaignSchema.safeParse(res.body);
  if (!parsed.success) return { status: "", accountIds: [] };
  return {
    status: (parsed.data.status ?? "").trim().toUpperCase(),
    accountIds: (parsed.data.campaignAccountIds ?? []).filter((n) => Number.isFinite(n)),
  };
}

/** Accounts per GetAll page (the documented maximum). */
export const ACCOUNTS_PAGE_SIZE = 100;
/** Most GetAll pages read, so a bad totalCount cannot loop for long. */
export const ACCOUNTS_MAX_PAGES = 10;

/**
 * LinkedIn sender accounts with their health flags, reading pages of 100 until a short
 * page, `totalCount`, or ACCOUNTS_MAX_PAGES. Unparseable items are skipped.
 */
export async function listAccounts(
  cfg: HeyReachConfig,
  ctx: CallContext,
): Promise<HeyReachAccount[]> {
  const accounts: HeyReachAccount[] = [];
  for (let p = 0; p < ACCOUNTS_MAX_PAGES; p++) {
    const body = { offset: p * ACCOUNTS_PAGE_SIZE, keyword: "", limit: ACCOUNTS_PAGE_SIZE };
    const res = await callProvider(ctx, {
      provider: "heyreach",
      endpoint: "/li_account/GetAll",
      method: "POST",
      url: `${HEYREACH_BASE_URL}/li_account/GetAll`,
      headers: headers(cfg),
      body,
      payload: body,
      cacheTtlMs: 0,
    });
    const page = AccountsPageSchema.safeParse(res.body);
    if (!page.success) break;
    const items = page.data.items ?? [];
    for (const item of items) {
      const a = AccountSchema.safeParse(item);
      if (a.success && Number.isFinite(a.data.id))
        accounts.push({
          id: a.data.id,
          authIsValid: a.data.authIsValid,
          connectionRequestCooldown: a.data.connectionRequestCooldown,
          isActive: a.data.isActive,
        });
    }
    const seen = (p + 1) * ACCOUNTS_PAGE_SIZE;
    const total = page.data.totalCount;
    if (
      items.length < ACCOUNTS_PAGE_SIZE ||
      (total !== null && total !== undefined && seen >= total)
    )
      break;
  }
  return accounts;
}

/** True when the sender and the profile are already connected on LinkedIn. */
export async function isConnection(
  cfg: HeyReachConfig,
  senderId: number,
  profileUrl: string,
  purpose: IsConnectionPurpose,
  ctx: CallContext,
): Promise<boolean> {
  // Only one of leadProfileUrl or leadLinkedInId may be sent (both is an error).
  const body = { senderAccountId: senderId, leadProfileUrl: profileUrl };
  const res = await callProvider(ctx, {
    provider: "heyreach",
    endpoint: "/MyNetwork/IsConnection",
    method: "POST",
    url: `${HEYREACH_BASE_URL}/MyNetwork/IsConnection`,
    headers: headers(cfg),
    body,
    payload: { senderAccountId: senderId, profileHash: await profileHash(profileUrl), purpose },
    cacheTtlMs: 0,
  });
  const parsed = IsConnectionSchema.safeParse(res.body);
  // An unreadable answer is not "not connected": throw so the caller defers the send or
  // the expiry instead of acting on a guess.
  if (!parsed.success) throw new ResponseShapeError("heyreach", "unreadable IsConnection answer");
  return parsed.data.isConnection;
}

/**
 * Adds one lead to the campaign; HeyReach then sends a plain connection request inside its
 * schedule. A finished campaign is resumed; a paused one never is (owner pause wins).
 */
export async function addLeadToCampaign(
  cfg: HeyReachConfig,
  senderId: number,
  lead: HeyReachLead,
  ctx: CallContext,
): Promise<AddLeadCounts> {
  const body = {
    campaignId: campaignNumber(cfg),
    accountLeadPairs: [
      {
        linkedInAccountId: senderId,
        lead: {
          firstName: lead.firstName,
          lastName: lead.lastName,
          profileUrl: lead.profileUrl,
          companyName: lead.companyName,
          position: lead.position,
        },
      },
    ],
    resumeFinishedCampaign: true,
    resumePausedCampaign: false,
  };
  const res = await callProvider(ctx, {
    provider: "heyreach",
    endpoint: "/campaign/AddLeadsToCampaignV2",
    method: "POST",
    url: `${HEYREACH_BASE_URL}/campaign/AddLeadsToCampaignV2`,
    headers: headers(cfg),
    body,
    payload: {
      campaignId: cfg.campaignId,
      senderAccountId: senderId,
      profileHash: await profileHash(lead.profileUrl),
    },
    cacheTtlMs: 0,
  });
  const parsed = AddLeadsSchema.safeParse(res.body);
  // An unreadable or partial answer is not "0 added": HeyReach may have queued the lead.
  // A positive added or updated count settles it. Anything else needs both counts stated
  // explicitly before the lead can be marked failed. Otherwise throw so the caller stops
  // the day and the next attempt reconciles it (a re-add then reports the lead as updated).
  if (!parsed.success) throw new ResponseShapeError("heyreach", "unreadable add-leads answer");
  const { addedLeadsCount: added, updatedLeadsCount: updated } = parsed.data;
  const settled = (added ?? 0) >= 1 || (updated ?? 0) >= 1 || (added != null && updated != null);
  if (!settled) throw new ResponseShapeError("heyreach", "partial add-leads answer");
  return {
    addedLeadsCount: added ?? 0,
    updatedLeadsCount: updated ?? 0,
    failedLeadsCount: parsed.data.failedLeadsCount ?? 0,
  };
}

/** One page of the campaign's leads with their connection and error state. */
export async function getCampaignLeads(
  cfg: HeyReachConfig,
  offset: number,
  limit: number,
  ctx: CallContext,
): Promise<HeyReachCampaignLeadsPage> {
  const body = { campaignId: campaignNumber(cfg), offset, limit };
  const res = await callProvider(ctx, {
    provider: "heyreach",
    endpoint: "/campaign/GetLeadsFromCampaign",
    method: "POST",
    url: `${HEYREACH_BASE_URL}/campaign/GetLeadsFromCampaign`,
    headers: headers(cfg),
    body,
    payload: { campaignId: cfg.campaignId, offset, limit },
    cacheTtlMs: 0,
  });
  const page = CampaignLeadsPageSchema.safeParse(res.body);
  // Fail closed like IsConnection: an empty page would end the scan without a word.
  if (!page.success) throw new ResponseShapeError("heyreach", "unreadable campaign leads page");
  const raw = page.data.items ?? [];
  const items = raw.flatMap((item) => {
    const l = CampaignLeadSchema.safeParse(item);
    if (!l.success) return [];
    return [
      {
        profileUrl: l.data.profileUrl ?? l.data.linkedInUserProfile?.profileUrl ?? null,
        leadCampaignStatus: l.data.leadCampaignStatus ?? null,
        leadConnectionStatus: l.data.leadConnectionStatus ?? null,
        errorCode: l.data.errorCode ?? null,
        leadCampaignStatusMessage: l.data.leadCampaignStatusMessage ?? null,
      },
    ];
  });
  return { items, pageSize: raw.length, totalCount: page.data.totalCount ?? raw.length };
}

/** Webhook event types the scout acts on (one webhook per type in HeyReach). */
export const HEYREACH_EVENT_SENT = "CONNECTION_REQUEST_SENT";
export const HEYREACH_EVENT_ACCEPTED = "CONNECTION_REQUEST_ACCEPTED";
export const HEYREACH_TRACKED_EVENTS = [HEYREACH_EVENT_SENT, HEYREACH_EVENT_ACCEPTED] as const;
export type HeyReachTrackedEvent = (typeof HEYREACH_TRACKED_EVENTS)[number];

export interface ParsedHeyReachWebhook {
  /** Upper-case event type, e.g. CONNECTION_REQUEST_ACCEPTED; "" when missing. */
  eventType: string;
  /** Normalized profile URL, or null when none was found. */
  profileUrl: string | null;
  /** ISO time of the event, or null when missing or unreadable. */
  occurredAt: string | null;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const firstString = (...values: unknown[]): string | null => {
  for (const v of values) if (typeof v === "string" && v.trim() !== "") return v.trim();
  return null;
};

/**
 * Reads a HeyReach webhook body. HeyReach does not document the body, and the Worker does
 * not store webhook bodies, so the event type, profile URL and time are looked up under
 * several likely names and the URL is normalized. The twice-daily scout reads the campaign
 * too, so an acceptance is found even if a webhook cannot be read. Null when the body is not
 * a JSON object.
 */
export function parseHeyReachWebhook(body: unknown): ParsedHeyReachWebhook | null {
  const b = asRecord(body);
  if (!b) return null;
  const lead = asRecord(b["lead"]);
  const profile = asRecord(b["linkedInUserProfile"]);
  const eventType = (firstString(b["eventType"], b["event_type"], b["type"]) ?? "").toUpperCase();
  const rawUrl = firstString(
    lead?.["profileUrl"],
    lead?.["profile_url"],
    lead?.["linkedin_url"],
    profile?.["profileUrl"],
    b["profileUrl"],
    b["linkedin_url"],
  );
  const rawTime = firstString(
    b["occurredAt"],
    b["occurred_at"],
    b["timestamp"],
    b["createdAt"],
    b["created_at"],
  );
  const ms = rawTime === null ? Number.NaN : Date.parse(rawTime);
  return {
    eventType,
    profileUrl: normalizeLinkedInUrl(rawUrl)?.url ?? null,
    occurredAt: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
  };
}

export type HeyReachErrorKind = "auth" | "unavailable" | "rejected";

export interface HeyReachError {
  kind: HeyReachErrorKind;
  status: number | null;
  message: string;
}

const ErrorBodySchema = z.object({ errorMessage: z.string().nullish() }).loose();

/**
 * Sorts a failed HeyReach call: 401/403 is an auth problem (trial over or key revoked);
 * 429, 5xx, timeouts and network errors mean HeyReach is unavailable; other 4xx answers are a
 * rejection of this request, with HeyReach's message. Anything else (for example a database
 * error) returns null so the caller rethrows it.
 */
export function classifyHeyReachError(error: unknown): HeyReachError | null {
  if (error instanceof HttpError) {
    if (error.status === 401 || error.status === 403)
      return { kind: "auth", status: error.status, message: `HTTP ${String(error.status)}` };
    if (error.status === 429 || error.status >= 500)
      return { kind: "unavailable", status: error.status, message: `HTTP ${String(error.status)}` };
    const body = ErrorBodySchema.safeParse(error.body);
    const detail = body.success ? (body.data.errorMessage ?? "").trim() : "";
    return {
      kind: "rejected",
      status: error.status,
      message: detail === "" ? `HTTP ${String(error.status)}` : detail.slice(0, 500),
    };
  }
  if (
    error instanceof TimeoutError ||
    error instanceof TypeError ||
    error instanceof ResponseShapeError
  )
    return { kind: "unavailable", status: null, message: error.message };
  return null;
}
