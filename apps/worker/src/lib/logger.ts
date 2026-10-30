import { maskEmailForLog } from "@hygiene/shared";

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export type LogSink = (line: string, level: LogLevel) => void;

/** Words that mark a key as holding a secret. */
const SECRET_WORDS = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "authorization",
  "cookie",
  "signature",
  "credential",
  "credentials",
  "apikey",
  /** Slack incoming webhook URLs are bearer secrets. */
  "webhook",
]);
/** `key` alone is too broad (runKey, idempotencyKey); only these qualifiers make it secret. */
const SECRET_KEY_QUALIFIERS = new Set([
  "api",
  "access",
  "private",
  "signing",
  "event",
  "secret",
  "auth",
]);

export function isSecretKey(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_\-\s.]+/)
    .filter(Boolean);
  if (words.some((w) => SECRET_WORDS.has(w))) return true;
  if (!words.includes("key")) return false;
  return words.length === 1 || words.some((w) => SECRET_KEY_QUALIFIERS.has(w));
}
/** Keys holding provider payloads or PII blobs — never logged (CONSTRAINTS.md). */
const OMITTED_KEYS = new Set([
  "raw",
  "raw_response",
  "rawResponse",
  "response_payload",
  "request_payload",
  "provider_response",
  "csv_text",
  "csvText",
  "body",
]);
const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/g;
const MAX_DEPTH = 6;

/** Returns a log-safe deep copy: secrets redacted, payloads omitted, emails masked. */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  return redactTo(value, MAX_DEPTH, depth, seen);
}

/**
 * Same scrubbing as `redact`, but deep enough for error-tracking events (Sentry nests stack
 * frames about 7 levels down; the log depth limit would truncate them).
 */
export function scrubForTelemetry(value: unknown): unknown {
  return redactTo(value, TELEMETRY_MAX_DEPTH, 0, new WeakSet<object>());
}

const TELEMETRY_MAX_DEPTH = 24;

function redactTo(value: unknown, maxDepth: number, depth: number, seen: WeakSet<object>): unknown {
  const next = (v: unknown) => redactTo(v, maxDepth, depth + 1, seen);
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= maxDepth) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      ...(value.stack ? { stack: redactString(value.stack) } : {}),
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(next);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (OMITTED_KEYS.has(k)) out[k] = "[omitted]";
    else if (isSecretKey(k)) out[k] = "[REDACTED]";
    else out[k] = next(v);
  }
  return out;
}

function redactString(s: string): string {
  return s.replace(BEARER, "Bearer [REDACTED]").replace(EMAIL_IN_TEXT, (m) => maskEmailForLog(m));
}

const consoleSink: LogSink = (line, level) => {
  // eslint-disable-next-line no-console -- the logger is the single sanctioned console writer
  (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
};

export interface LoggerOptions {
  level?: LogLevel;
  base?: LogFields;
  sink?: LogSink;
  now?: () => Date;
}

/** Structured JSON-lines logger. Every field passes through `redact`. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const { level = "info", base = {}, sink = consoleSink, now = () => new Date() } = options;
  const min = LEVEL_ORDER[level];

  const write = (lvl: LogLevel, msg: string, fields?: LogFields) => {
    if (LEVEL_ORDER[lvl] < min) return;
    const entry = {
      ts: now().toISOString(),
      level: lvl,
      msg: redactString(msg),
      ...(redact({ ...base, ...fields }) as LogFields),
    };
    sink(JSON.stringify(entry), lvl);
  };

  return {
    debug: (m, f) => {
      write("debug", m, f);
    },
    info: (m, f) => {
      write("info", m, f);
    },
    warn: (m, f) => {
      write("warn", m, f);
    },
    error: (m, f) => {
      write("error", m, f);
    },
    child: (fields) => createLogger({ level, base: { ...base, ...fields }, sink, now }),
  };
}

export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLogger,
};
