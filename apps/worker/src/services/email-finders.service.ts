/**
 * Email finder adapters: Prospeo and Hunter (MARKEYE-102). The last step for a lead whose
 * email the guesses, the checkers and Parallel could not settle. Both look the person up in
 * their own database; neither result is trusted on its own (see agents/email-finder.agent.ts).
 *
 * Prospeo: POST https://api.prospeo.io/enrich-person, header X-KEY, body
 *   {only_verified_email: true, data: {linkedin_url}}. Answer: {error, person: {email:
 *   {status, revealed, email}}}. Checked against the docs on 2026-10-27.
 * Hunter: GET https://api.hunter.io/v2/email-finder?domain&first_name&last_name&api_key.
 *   Answer: {data: {email, score, accept_all, verification: {status}}}. Checked against the
 *   docs on 2026-10-27.
 *
 * Confirmed live (MARKEYE-74): Prospeo answers no match with HTTP 400 {error: true,
 * error_code: "NO_MATCH"} and too many requests with HTTP 429 {error: true, error_code:
 * "Rate limit exceeded"}; a hit is HTTP 200 {error: false, person: {email: {email, status:
 * "VERIFIED", revealed}}}. Hunter answers nothing found with HTTP 200 and data.email null
 * (3 of 18 lookups). Prospeo's "no credits" answer was never seen. Parsing stays lenient; the
 * raw body is stored in provider_responses.
 */
import { z } from "zod";
import { HttpError, TimeoutError } from "../lib/errors";
import { callProvider, type CallContext } from "./provider-client";

export const FINDER_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 30_000;

export type FinderProvider = "prospeo" | "hunter";
/** Where a found address came from: a finder, or the published search. */
export type AddressSource = FinderProvider | "website" | "public_web";

export interface FinderPerson {
  firstName: string | null;
  lastName: string | null;
  domain: string | null;
  linkedinUrl: string | null;
}

export type FinderLookup =
  | {
      kind: "found";
      provider: AddressSource;
      email: string;
      /** The provider checked the address itself and reports it deliverable. */
      verified: boolean;
      /** 0 to 100 where the provider gives one. */
      score: number | null;
      /** The provider says the domain accepts every address. */
      acceptAll: boolean | null;
      fromCache: boolean;
      /** Public web pages the provider saw the address on (Hunter), else null. */
      publicSources: number | null;
    }
  | { kind: "not_found"; provider: FinderProvider; reason: string }
  /** No answer about the person (auth, credits, network): try the next finder. */
  | { kind: "failed"; provider: FinderProvider; reason: string };

const EMAIL = z.email();

const ProspeoSchema = z
  .object({
    error: z.boolean().nullish(),
    error_code: z.string().nullish(),
    person: z
      .object({
        email: z
          .object({
            status: z.string().nullish(),
            revealed: z.boolean().nullish(),
            email: z.string().nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

/** Error codes that mean "this person has no usable email", not "Prospeo is unavailable". */
const PROSPEO_NOT_FOUND = new Set(["NO_MATCH", "NO_RESULT", "NOT_FOUND", "EMAIL_NOT_FOUND"]);

export function parseProspeo(body: unknown, fromCache: boolean): FinderLookup {
  const p = ProspeoSchema.safeParse(body);
  if (!p.success) return { kind: "failed", provider: "prospeo", reason: "unexpected response" };
  if (p.data.error) {
    const code = p.data.error_code ?? "error";
    return PROSPEO_NOT_FOUND.has(code)
      ? { kind: "not_found", provider: "prospeo", reason: code }
      : { kind: "failed", provider: "prospeo", reason: code };
  }
  const e = p.data.person?.email;
  const email = e?.email?.trim().toLowerCase() ?? "";
  // A masked value ("jane.*****@acme.com") is not an address we can use.
  if (!e?.revealed || !EMAIL.safeParse(email).success)
    return { kind: "not_found", provider: "prospeo", reason: "no revealed email" };
  return {
    kind: "found",
    provider: "prospeo",
    email,
    verified: (e.status ?? "").toUpperCase() === "VERIFIED",
    score: null,
    acceptAll: null,
    fromCache,
    publicSources: null,
  };
}

export async function prospeoFindEmail(
  person: FinderPerson,
  cfg: { apiKey: string },
  ctx: CallContext,
): Promise<FinderLookup> {
  if (!person.linkedinUrl)
    return { kind: "not_found", provider: "prospeo", reason: "no LinkedIn URL" };
  const body = { only_verified_email: true, data: { linkedin_url: person.linkedinUrl } };
  try {
    const res = await callProvider(ctx, {
      provider: "prospeo",
      endpoint: "/enrich-person",
      method: "POST",
      url: "https://api.prospeo.io/enrich-person",
      headers: { "X-KEY": cfg.apiKey },
      body,
      payload: body,
      cacheTtlMs: FINDER_CACHE_TTL_MS,
      timeoutMs: TIMEOUT_MS,
      // Prospeo charges nothing for a repeat enrichment it marks free_enrichment.
      creditsFor: (b) =>
        parseProspeo(b, false).kind === "found" &&
        (b as { free_enrichment?: unknown } | null)?.free_enrichment !== true
          ? 1
          : 0,
    });
    return parseProspeo(res.body, res.fromCache);
  } catch (error) {
    if (error instanceof HttpError) {
      const parsed = parseProspeo(error.body, false);
      if (parsed.kind === "not_found") return parsed;
      return {
        kind: "failed",
        provider: "prospeo",
        reason:
          parsed.kind === "failed"
            ? `HTTP ${String(error.status)} ${parsed.reason}`
            : `HTTP ${String(error.status)}`,
      };
    }
    if (error instanceof TimeoutError || error instanceof TypeError)
      return { kind: "failed", provider: "prospeo", reason: error.message };
    throw error;
  }
}

const HunterSchema = z
  .object({
    data: z
      .object({
        email: z.string().nullish(),
        score: z.number().nullish(),
        accept_all: z.boolean().nullish(),
        sources: z.array(z.unknown()).nullish(),
        verification: z.object({ status: z.string().nullish() }).loose().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

export function parseHunter(body: unknown, fromCache: boolean): FinderLookup {
  const h = HunterSchema.safeParse(body);
  if (!h.success) return { kind: "failed", provider: "hunter", reason: "unexpected response" };
  const email = h.data.data?.email?.trim().toLowerCase() ?? "";
  if (!EMAIL.safeParse(email).success)
    return { kind: "not_found", provider: "hunter", reason: "no email" };
  return {
    kind: "found",
    provider: "hunter",
    email,
    verified: h.data.data?.verification?.status === "valid",
    score: h.data.data?.score ?? null,
    acceptAll: h.data.data?.accept_all ?? null,
    fromCache,
    publicSources: h.data.data?.sources?.length ?? 0,
  };
}

export async function hunterFindEmail(
  person: FinderPerson,
  cfg: { apiKey: string },
  ctx: CallContext,
): Promise<FinderLookup> {
  if (!person.domain || !person.firstName || !person.lastName)
    return { kind: "not_found", provider: "hunter", reason: "needs domain, first and last name" };
  const query = { domain: person.domain, first_name: person.firstName, last_name: person.lastName };
  const params = new URLSearchParams({ ...query, api_key: cfg.apiKey });
  try {
    const res = await callProvider(ctx, {
      provider: "hunter",
      endpoint: "/v2/email-finder",
      method: "GET",
      url: `https://api.hunter.io/v2/email-finder?${params.toString()}`,
      payload: query,
      cacheTtlMs: FINDER_CACHE_TTL_MS,
      timeoutMs: TIMEOUT_MS,
      creditsFor: (b) => (parseHunter(b, false).kind === "found" ? 1 : 0),
    });
    return parseHunter(res.body, res.fromCache);
  } catch (error) {
    if (error instanceof HttpError) {
      // 451 claimed_email: the person asked not to be processed. Treat as no email.
      if (error.status === 404 || error.status === 451 || error.status === 400)
        return { kind: "not_found", provider: "hunter", reason: `HTTP ${String(error.status)}` };
      return { kind: "failed", provider: "hunter", reason: `HTTP ${String(error.status)}` };
    }
    if (error instanceof TimeoutError || error instanceof TypeError)
      return { kind: "failed", provider: "hunter", reason: error.message };
    throw error;
  }
}
