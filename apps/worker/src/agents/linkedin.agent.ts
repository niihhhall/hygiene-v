/**
 * LinkedIn validation agent (spec §6.2, MARKEYE-49).
 *
 * Conservative by design: `linkedin_not_found` only on an explicit not-found signal from
 * Bright Data. Rate limits, 999s, login walls, timeouts, empty results and provider errors
 * are `linkedin_unknown`. `linkedin_error` means OUR request/config is wrong (400/401/403/404).
 */
import type { LinkedInLookup, LinkedInProfile, LinkedInResultStatus } from "@hygiene/shared";
import type { BrightDataLookup, BrightDataProfileRecord } from "../services/brightdata.service";

/**
 * Error/warning codes treated as "this profile does not exist". Only these explicit codes,
 * never free-text guesses, produce not_found.
 *
 * Checked live (MARKEYE-74, answers from 2026-10-26 to 2026-11-11): the only error code seen
 * was `dead_page`, and all 15 times its text was "The profile is hidden or private." A hidden
 * profile exists, so that text makes it `linkedin_unknown` (see HIDDEN_PROFILE).
 */
export const NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  "dead_page",
  "not_found",
  "profile_not_found",
  "page_not_found",
]);

/** Bright Data's text for a profile that exists but cannot be read logged out. */
const HIDDEN_PROFILE = /\b(hidden|private)\b/i;
const BLOCKED_HINT = /\b(999|login|sign[- ]?in|authwall|captcha|blocked|rate.?limit|429)\b/i;

export interface LinkedInClassification extends LinkedInLookup {
  /** Short reason for unknown/error/not_found — stored in notes, no PII. */
  reason: string | null;
}

/** Half of an emoji (a lone UTF-16 surrogate) makes Postgres reject the whole JSON value. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Cuts text to n characters without splitting an emoji, and drops broken characters. */
export const clip = (s: string | null | undefined, n = 500): string | null =>
  s ? s.slice(0, n).replace(LONE_SURROGATE, "") : null;

export function extractProfile(r: BrightDataProfileRecord): LinkedInProfile {
  const signals: LinkedInProfile["intentSignals"] = [];
  if (r.about) signals.push({ type: "about", text: clip(r.about) ?? "" });
  for (const a of (r.activity ?? []).slice(0, 5))
    if (a.title) signals.push({ type: "activity", text: clip(a.title, 200) ?? "" });
  for (const p of (r.posts ?? []).slice(0, 5))
    if (p.title) signals.push({ type: "post", text: clip(p.title, 200) ?? "" });
  const firstJob = r.experience?.[0];
  return {
    fullName: r.name ?? null,
    currentTitle: r.position ?? firstJob?.title ?? null,
    currentCompany: r.current_company?.name ?? r.current_company_name ?? firstJob?.company ?? null,
    location: r.city ?? r.location ?? r.country_code ?? null,
    profileUrl: r.url ?? r.input_url ?? null,
    publicIdentifier: r.linkedin_id ?? r.id ?? null,
    intentSignals: signals,
  };
}

export function classifyLinkedIn(lookup: BrightDataLookup): LinkedInClassification {
  const make = (
    status: LinkedInResultStatus,
    reason: string | null,
    profile: LinkedInProfile | null = null,
    requestId: string | null = null,
  ): LinkedInClassification => ({
    status,
    reason,
    profile,
    providerRequestId: requestId,
    raw: lookup.raw,
  });

  if (lookup.kind === "pending")
    return make("linkedin_unknown", "bright data snapshot still running", null, lookup.snapshotId);

  if (lookup.kind === "failed") {
    const ourFault = lookup.status !== null && [400, 401, 403, 404].includes(lookup.status);
    return ourFault
      ? make("linkedin_error", `bright data rejected the request (HTTP ${lookup.status})`)
      : make(
          "linkedin_unknown",
          `bright data unavailable (${lookup.status === null ? "network/timeout" : `HTTP ${lookup.status}`})`,
        );
  }

  const record = lookup.records[0];
  if (!record)
    return make("linkedin_unknown", "bright data returned no record", null, lookup.snapshotId);

  const code = (record.error_code ?? record.warning_code ?? "").toLowerCase();
  if (HIDDEN_PROFILE.test(record.error ?? ""))
    return make("linkedin_unknown", "profile is hidden or private", null, lookup.snapshotId);
  if (code && NOT_FOUND_CODES.has(code))
    return make("linkedin_not_found", `bright data: ${code}`, null, lookup.snapshotId);

  const hasIdentity = Boolean(record.name ?? record.linkedin_id ?? record.id);
  if (record.error ?? record.error_code) {
    const text = `${record.error_code ?? ""} ${record.error ?? ""}`;
    return make(
      "linkedin_unknown",
      BLOCKED_HINT.test(text)
        ? "blocked or rate limited"
        : `bright data error: ${code || "unspecified"}`,
      null,
      lookup.snapshotId,
    );
  }
  if (!hasIdentity)
    return make("linkedin_unknown", "record has no profile identity", null, lookup.snapshotId);

  return make("linkedin_live", null, extractProfile(record), lookup.snapshotId);
}
