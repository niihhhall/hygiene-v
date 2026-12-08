/**
 * Email verifier adapters (ADR 0001, MARKEYE-52). One generic adapter + one small spec per
 * provider that maps the native response onto safe | risky | invalid | catch_all | unknown.
 *
 * Response fields below were taken from each provider's public API docs on 2026-10-23
 * (links per spec) and checked against live answers (MARKEYE-74, 2026-10-27 to 2026-11-11):
 * Emailable 63, Bouncer 58, Kickbox 15. ZeroBounce was never called (its firewall blocks the
 * owner's machine), so its spec is from the docs only. No checker ran out of credits, so the
 * out-of-credit answers below are from the docs, not seen live.
 */
import type {
  VerificationVerdict,
  VerifierName,
  VerifierOutcome,
  UnavailableReason,
} from "@hygiene/shared";
import { HttpError, TimeoutError } from "../lib/errors";
import { callProvider, type CallContext } from "./provider-client";

/** Results stay valid long enough for a whole campaign; reruns never re-pay. */
export const VERIFICATION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface EmailVerifier {
  readonly name: VerifierName;
  verify(email: string, ctx: CallContext, options?: { force?: boolean }): Promise<VerifierOutcome>;
}

type Mapped =
  | { kind: "verdict"; status: VerificationVerdict }
  | { kind: "unavailable"; reason: UnavailableReason; detail: string };

export interface VerifierSpec {
  name: VerifierName;
  endpoint: string;
  url(email: string, apiKey: string): string;
  headers?(apiKey: string): Record<string, string>;
  /** Native 2xx body → shared verdict, or `unavailable` for provider-side "try again". */
  map(body: unknown): Mapped;
  /** Credits charged for a 2xx body. Conservative (assume charged) unless docs say otherwise. */
  credits(body: unknown): number;
  /** Provider-specific HTTP status meanings (e.g. 402 = out of credits). */
  httpReason?(status: number, body: unknown): UnavailableReason | undefined;
}

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const verdict = (status: VerificationVerdict): Mapped => ({ kind: "verdict", status });
const unavailable = (reason: UnavailableReason, detail: string): Mapped => ({
  kind: "unavailable",
  reason,
  detail,
});

function defaultHttpReason(status: number): UnavailableReason {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "out_of_credits";
  if (status === 429) return "rate_limited";
  return "server_error";
}

export function createVerifier(spec: VerifierSpec, apiKey: string): EmailVerifier {
  return {
    name: spec.name,
    async verify(email, ctx, options = {}) {
      const address = email.trim().toLowerCase();
      try {
        const res = await callProvider(ctx, {
          provider: spec.name,
          endpoint: spec.endpoint,
          method: "GET",
          url: spec.url(address, apiKey),
          ...(spec.headers ? { headers: spec.headers(apiKey) } : {}),
          payload: { email: address },
          cacheTtlMs: VERIFICATION_CACHE_TTL_MS,
          force: options.force ?? false,
          timeoutMs: 35_000,
          creditsFor: (body) => spec.credits(body),
          // Only final verdicts are cached; "unknown" and provider "try again" are re-asked later.
          isCacheable: (body) => {
            const m = spec.map(body);
            return m.kind === "verdict" && m.status !== "unknown";
          },
        });
        const mapped = spec.map(res.body);
        if (mapped.kind === "unavailable")
          return {
            kind: "unavailable",
            provider: spec.name,
            reason: mapped.reason,
            detail: mapped.detail,
            raw: res.body,
          };
        return {
          kind: "verdict",
          provider: spec.name,
          status: mapped.status,
          creditsUsed: res.fromCache ? 0 : spec.credits(res.body),
          raw: res.body,
        };
      } catch (error) {
        if (error instanceof HttpError) {
          const reason =
            spec.httpReason?.(error.status, error.body) ?? defaultHttpReason(error.status);
          return {
            kind: "unavailable",
            provider: spec.name,
            reason,
            detail: `HTTP ${error.status}`,
            raw: error.body,
          };
        }
        if (error instanceof TimeoutError)
          return {
            kind: "unavailable",
            provider: spec.name,
            reason: "timeout",
            detail: error.message,
          };
        if (error instanceof TypeError)
          return {
            kind: "unavailable",
            provider: spec.name,
            reason: "server_error",
            detail: `network: ${error.message}`,
          };
        throw error;
      }
    },
  };
}

// ---------------------------------------------------------------------------------------
// Bouncer — https://docs.usebouncer.com/api-reference/real-time/verify-email
// GET /v1.1/email/verify?email=&timeout=, header x-api-key.
// status: deliverable | risky | undeliverable | unknown; domain.acceptAll: "yes" | "no" | "unknown".
// Confirmed live: HTTP 200 with status deliverable | undeliverable, reason accepted_email |
// rejected_email, domain {acceptAll, free, disposable}, account {role}. Out of credits is
// assumed to be HTTP 402 (docs); not seen live.
export const bouncerSpec: VerifierSpec = {
  name: "bouncer",
  endpoint: "/v1.1/email/verify",
  url: (email) =>
    `https://api.usebouncer.com/v1.1/email/verify?email=${encodeURIComponent(email)}&timeout=30`,
  headers: (key) => ({ "x-api-key": key }),
  map(body) {
    const b = obj(body);
    const status = str(b["status"]);
    const acceptAll = str(obj(b["domain"])["acceptAll"]) === "yes";
    switch (status) {
      case "deliverable":
        return verdict(acceptAll ? "catch_all" : "safe");
      case "risky":
        return verdict(acceptAll ? "catch_all" : "risky");
      case "undeliverable":
        return verdict("invalid");
      case "unknown":
        return verdict("unknown");
      default:
        return unavailable("server_error", `unexpected bouncer status ${String(status)}`);
    }
  },
  credits: () => 1,
};

// ---------------------------------------------------------------------------------------
// Emailable — https://emailable.com/docs/api/emails/ and /docs/api/status-codes/
// GET /v1/verify?email=&api_key=&accept_all=true (accept-all detection is OFF by default).
// state: deliverable | undeliverable | risky | unknown; accept_all: boolean | null.
// HTTP 249 = "taking longer, send again" (no state in body); 402 = not enough credits; 401/403 = auth.
// Confirmed live 2026-10-27: deliverable + accept_all false (reason accepted_email, score 100) and
// risky + accept_all true (reason low_deliverability) both arrive with HTTP 200 in this shape.
// Also seen live: undeliverable (reason rejected_email), and state unknown with reason
// unexpected_error (Emailable could not finish the check; mapped to unknown).
export const emailableSpec: VerifierSpec = {
  name: "emailable",
  endpoint: "/v1/verify",
  url: (email, key) =>
    `https://api.emailable.com/v1/verify?email=${encodeURIComponent(email)}&accept_all=true&timeout=10&api_key=${encodeURIComponent(key)}`,
  map(body) {
    const b = obj(body);
    const state = str(b["state"]);
    const acceptAll = b["accept_all"] === true;
    switch (state) {
      case "deliverable":
        return verdict(acceptAll ? "catch_all" : "safe");
      case "risky":
        return verdict(acceptAll ? "catch_all" : "risky");
      case "undeliverable":
        return verdict("invalid");
      case "unknown":
        return verdict("unknown");
      default:
        // 249 "try again" bodies carry only a message.
        return unavailable("timeout", str(b["message"]) ?? "emailable returned no state");
    }
  },
  // A 249 "try again" response is not a verification; the docs say retries within 5 min are free.
  credits: (body) => (str(obj(body)["state"]) ? 1 : 0),
};

// ---------------------------------------------------------------------------------------
// Kickbox — https://docs.kickbox.com/docs/single-verification-api
// GET /v2/verify?email=&apikey=&timeout=(ms). result: deliverable | undeliverable | risky | unknown;
// accept_all: boolean; success: boolean; message.
// Confirmed live: HTTP 200 with success true, result deliverable | risky, reason accepted_email |
// low_deliverability, accept_all, sendex (1, or about 0.71 to 0.75 on catch-all). Network
// errors ("fetch failed") happen now and then and are retried. Insufficient balance is assumed
// to be 402/403 mentioning "balance" (docs); not seen live.
export const kickboxSpec: VerifierSpec = {
  name: "kickbox",
  endpoint: "/v2/verify",
  url: (email, key) =>
    `https://api.kickbox.com/v2/verify?email=${encodeURIComponent(email)}&timeout=30000&apikey=${encodeURIComponent(key)}`,
  map(body) {
    const b = obj(body);
    if (b["success"] === false) {
      const msg = str(b["message"]) ?? "kickbox success=false";
      return unavailable(/balance|credit/i.test(msg) ? "out_of_credits" : "server_error", msg);
    }
    const acceptAll = b["accept_all"] === true;
    switch (str(b["result"])) {
      case "deliverable":
        return verdict(acceptAll ? "catch_all" : "safe");
      case "risky":
        return verdict(acceptAll ? "catch_all" : "risky");
      case "undeliverable":
        return verdict("invalid");
      case "unknown":
        return verdict("unknown");
      default:
        return unavailable("server_error", `unexpected kickbox result ${String(b["result"])}`);
    }
  },
  credits: () => 1,
  httpReason: (status, body) => {
    const msg = str(obj(body)["message"]) ?? "";
    if ((status === 402 || status === 403) && /balance|credit/i.test(msg)) return "out_of_credits";
    return undefined;
  },
};

// ---------------------------------------------------------------------------------------
// ZeroBounce — https://www.zerobounce.net/docs/email-validation-api-quickstart/v2-validate-emails
// GET /v2/validate?api_key=&email=&ip_address=. status: valid | invalid | catch-all | unknown |
// spamtrap | abuse | do_not_mail. Never charges for unknown (documented).
// Errors arrive as HTTP 200 with {"error":"Invalid API Key or your account ran out of credits"}.
export const zerobounceSpec: VerifierSpec = {
  name: "zerobounce",
  endpoint: "/v2/validate",
  url: (email, key) =>
    `https://api.zerobounce.net/v2/validate?api_key=${encodeURIComponent(key)}&email=${encodeURIComponent(email)}&ip_address=`,
  map(body) {
    const b = obj(body);
    const error = str(b["error"]);
    if (error) return unavailable(/credit/i.test(error) ? "out_of_credits" : "auth", error);
    switch (str(b["status"])) {
      case "valid":
        return verdict("safe");
      case "invalid":
        return verdict("invalid");
      case "catch-all":
        return verdict("catch_all");
      case "unknown":
        return verdict("unknown");
      // Never promote these: traps, complainers, role/disposable/suppressed addresses.
      case "spamtrap":
      case "abuse":
      case "do_not_mail":
        return verdict("risky");
      default:
        return unavailable("server_error", `unexpected zerobounce status ${String(b["status"])}`);
    }
  },
  credits: (body) => {
    const status = str(obj(body)["status"]);
    return status && status !== "unknown" ? 1 : 0;
  },
};

export const VERIFIER_SPECS: Readonly<Record<VerifierName, VerifierSpec>> = {
  bouncer: bouncerSpec,
  emailable: emailableSpec,
  kickbox: kickboxSpec,
  zerobounce: zerobounceSpec,
};
