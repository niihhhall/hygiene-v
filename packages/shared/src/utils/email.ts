import { ROLE_LOCAL_PARTS } from "../constants";

/** `x****@domain.com` — exactly one visible character followed by one or more stars. */
const MASKED_LOCAL = /^[a-z0-9]\*+$/i;

export interface ParsedEmail {
  local: string;
  domain: string;
}

/** Splits on the last `@` and lowercases. Returns null if either side is empty. */
export function parseEmail(value: string): ParsedEmail | null {
  const v = value.trim().toLowerCase();
  const at = v.lastIndexOf("@");
  if (at <= 0 || at === v.length - 1) return null;
  const local = v.slice(0, at);
  const domain = v.slice(at + 1);
  if (/\s/.test(local) || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return null;
  return { local, domain };
}

export function isMaskedLocalPart(local: string): boolean {
  return MASKED_LOCAL.test(local);
}

/** True for generic role inboxes (info@, hello@, …) that must never be promoted. */
export function isRoleAddress(email: string): boolean {
  const parsed = parseEmail(email);
  if (!parsed) return false;
  const base = parsed.local.split("+")[0] ?? parsed.local;
  return ROLE_LOCAL_PARTS.has(base);
}

/** For logs only: `jane.doe@acme.com` → `j***@acme.com`. Never log full addresses. */
export function maskEmailForLog(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}
