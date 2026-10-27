/**
 * Published-address rules (MARKEYE-102), copied from the owner's yc-outreach email waterfall
 * (src/outreach/domain/email.py, MIT, read 2026-10-27; that repo was not changed) and adapted
 * to hygiene-v. Pure logic, no I/O.
 *
 * Evidence, strongest first:
 * - published: the address appears on the firm's own website.
 * - public_web: the address appears on a third-party public page (directory, press, blog).
 * - finder: Prospeo or Hunter names the address.
 *
 * Catch-all rule (owner OK 2026-10-27): a catch-all address is promoted only when it is
 * published on the firm's own site, or when two independent sources name the same address
 * (a public page, Prospeo, Hunter with public sources). Otherwise it stays manual_review.
 */
import { firstNameForms } from "./founder-search.agent";

/** Local parts that belong to a role or a team, never to one person. */
export const GENERIC_LOCALS: ReadonlySet<string> = new Set([
  "hello", "hi", "hey", "info", "contact", "support", "help", "team", "founders", "founder",
  "sales", "press", "media", "careers", "jobs", "hr", "admin", "office", "privacy", "legal",
  "security", "billing", "accounts", "accounting", "noreply", "no-reply", "partners",
  "partnerships", "marketing", "ops", "general", "mail", "inquiries", "enquiries", "service",
  "tax", "taxes", "bookkeeping", "clients", "client", "cpa", "cfo",
]); // prettier-ignore

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** "ada [at] example [dot] com", "ada(at)example.com". */
const OBFUSCATED =
  /([A-Za-z0-9._%+-]+)\s*[[({]\s*at\s*[\])}]\s*([A-Za-z0-9-]+(?:(?:\.|\s*[[({]\s*dot\s*[\])}]\s*)[A-Za-z0-9-]+)+)/gi;
const DOT = /\s*(?:[[({]\s*dot\s*[\])}]|\.)\s*/gi;

const ascii = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Cloudflare hides addresses on many small firm sites as `data-cfemail="<hex>"` or
 * `/cdn-cgi/l/email-protection#<hex>`: the first byte is a key XORed with every other byte.
 */
export function decodeCloudflareEmails(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/(?:data-cfemail="|email-protection#)([0-9a-f]{4,})/gi)) {
    const hex = m[1] ?? "";
    const key = parseInt(hex.slice(0, 2), 16);
    let s = "";
    for (let i = 2; i + 1 < hex.length; i += 2)
      s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
    if (s.includes("@")) out.push(s);
  }
  return out;
}

/** Addresses on `domain` (or a subdomain) in page text, including simple [at]/[dot] forms. */
export function findEmails(text: string, domain: string): Set<string> {
  const d = domain.toLowerCase();
  const found = new Set<string>(decodeCloudflareEmails(text).map((e) => e.toLowerCase()));
  for (const m of text.matchAll(EMAIL)) found.add(m[0].toLowerCase().replace(/\.+$/, ""));
  for (const m of text.matchAll(OBFUSCATED)) {
    const host = (m[2] ?? "").replace(DOT, ".");
    found.add(`${m[1] ?? ""}@${host}`.toLowerCase());
  }
  return new Set(
    [...found].filter((e) => {
      const host = e.slice(e.lastIndexOf("@") + 1);
      return host === d || host.endsWith(`.${d}`);
    }),
  );
}

/** Lowercase ascii letters of a name word. */
const clean = (w: string | null | undefined) => ascii(w ?? "").replace(/[^a-z]/g, "");

/**
 * Which name pattern turns this person into `local`, or null. The first name may be any
 * nickname form ("bob" for Robert). Most specific patterns are tried first.
 */
export function patternOf(local: string, first: string | null, last: string | null): string | null {
  const l = clean(last);
  const f = clean(first);
  if (!f || !l) return null;
  const lp = local.toLowerCase();
  // Most specific first, as in yc-outreach; every nickname form of the first name is tried.
  const shapes: [string, (fn: string) => string][] = [
    ["first.last", (fn) => `${fn}.${l}`],
    ["first_last", (fn) => `${fn}_${l}`],
    ["first-last", (fn) => `${fn}-${l}`],
    ["firstlast", (fn) => `${fn}${l}`],
    ["lastfirst", (fn) => `${l}${fn}`],
    ["f.last", (fn) => `${fn[0] ?? ""}.${l}`],
    ["flast", (fn) => `${fn[0] ?? ""}${l}`],
    ["firstl", (fn) => `${fn}${l[0] ?? ""}`],
    ["first", (fn) => fn],
  ];
  const forms = firstNameForms(f);
  for (const [name, make] of shapes) if (forms.some((fn) => make(fn) === lp)) return name;
  return lp === l ? "last" : null;
}

/** The address in `emails` that clearly belongs to this person, or null. */
export function matchPublished(
  emails: Iterable<string>,
  first: string | null,
  last: string | null,
): string | null {
  for (const email of [...emails].sort()) {
    const local = email.slice(0, email.indexOf("@"));
    if (GENERIC_LOCALS.has(local)) continue;
    if (patternOf(local, first, last) !== null) return email;
  }
  return null;
}

export type EvidenceSource = "published" | "public_web" | "prospeo" | "hunter";

export interface EmailEvidence {
  email: string;
  source: EvidenceSource;
  /** Page where the address was seen, for the reviewer. */
  url: string | null;
}

/**
 * Decides whether a catch-all address may be promoted. Returns the address and the reason,
 * or null when the evidence is not strong enough.
 */
export function confirmCatchAll(
  evidence: readonly EmailEvidence[],
): { email: string; reason: string } | null {
  const own = evidence.find((e) => e.source === "published");
  if (own) return { email: own.email, reason: `published on the firm's site (${own.url ?? "-"})` };
  const byEmail = new Map<string, Set<EvidenceSource>>();
  for (const e of evidence) byEmail.set(e.email, (byEmail.get(e.email) ?? new Set()).add(e.source));
  const agreed = [...byEmail].filter(([, s]) => s.size >= 2).sort(([a], [b]) => a.localeCompare(b));
  if (agreed.length !== 1 || !agreed[0]) return null;
  const [email, sources] = agreed[0];
  return { email, reason: `${[...sources].join(" and ")} name the same address` };
}
