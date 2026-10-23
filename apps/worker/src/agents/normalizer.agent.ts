/**
 * Normalizer agent (spec §6.1, MARKEYE-46). Pure: CsvLeadRow → NormalizedLead.
 * Never rejects a lead for a bad field — it nulls the field and explains why in `notes`.
 */
import {
  COUNTRY_ALIASES,
  countryKey,
  isMaskedLocalPart,
  NormalizedLeadSchema,
  parseEmail,
  type CsvLeadRow,
  type DedupeKeys,
  type EmailStatus,
  type NormalizedLead,
} from "@hygiene/shared";

/** Professional credentials and generational suffixes that are not part of a name. */
const NAME_SUFFIXES = new Set([
  "cpa",
  "cma",
  "cfa",
  "cfp",
  "cga",
  "cgma",
  "cia",
  "cisa",
  "cpa/cff",
  "cff",
  "abv",
  "ea",
  "mba",
  "macc",
  "mst",
  "msa",
  "ms",
  "ma",
  "bs",
  "ba",
  "phd",
  "jd",
  "llm",
  "esq",
  "pfs",
  "chfc",
  "clu",
  "rtrp",
  "afsp",
  "csm",
  "pmp",
  "jr",
  "sr",
  "ii",
  "iii",
  "iv",
]);

export function cleanText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const t = value.replace(/\s+/g, " ").trim();
  return t === "" ? null : t;
}

/** Removes trailing credentials (", CPA, MBA" or " CPA") and wrapping quotes/brackets. */
export function stripNameSuffixes(name: string): string {
  const isCredential = (w: string) => NAME_SUFFIXES.has(w.toLowerCase().replace(/\./g, ""));
  let parts = name.split(",").map((p) => p.trim());
  // Drop comma-separated tails made entirely of credentials: "Jane Doe, CPA, MBA".
  while (parts.length > 1 && (parts.at(-1) ?? "").split(/\s+/).every(isCredential)) {
    parts = parts.slice(0, -1);
  }
  let words = parts.join(" ").split(/\s+/);
  while (words.length > 1 && isCredential(words.at(-1) ?? "")) words = words.slice(0, -1);
  return words
    .join(" ")
    .replace(/^["'(]+|["')]+$/g, "")
    .trim();
}

export interface NameParts {
  full: string | null;
  first: string | null;
  middle: string | null;
  last: string | null;
}

/** Cleans name fields; derives missing first/last from full_name and vice versa. */
export function normalizeName(
  row: Pick<CsvLeadRow, "full_name" | "first_name" | "middle_name" | "last_name">,
): NameParts {
  const clean = (v: string | null) => {
    const c = cleanText(v);
    return c === null ? null : cleanText(stripNameSuffixes(c));
  };
  const full = clean(row.full_name);
  let first = clean(row.first_name);
  let middle = clean(row.middle_name);
  let last = clean(row.last_name);

  if (full && (!first || !last)) {
    const words = full.split(" ");
    if (words.length >= 2) {
      first ??= words[0] ?? null;
      last ??= words.at(-1) ?? null;
      if (!middle && words.length > 2) middle = words.slice(1, -1).join(" ");
    } else {
      first ??= words[0] ?? null;
    }
  }
  const composed = cleanText([first, middle, last].filter(Boolean).join(" "));
  return { full: full ?? composed, first, middle, last };
}

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** `https://www.Acme.com:443/about?x` → `acme.com`. Returns null if not a valid hostname. */
export function normalizeDomain(value: string | null | undefined): string | null {
  let v = cleanText(value)?.toLowerCase();
  if (!v) return null;
  if (v.includes("@") && !v.includes("/")) v = v.slice(v.lastIndexOf("@") + 1);
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  v = v.replace(/^[^/@]*@/, "");
  v = v.split(/[/?#]/)[0] ?? "";
  v = v
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "")
    .replace(/^www\d?\./, "");
  return HOSTNAME.test(v) ? v : null;
}

const LINKEDIN_PROFILE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/in\/([^/?#\s]+)/i;
/** LinkedIn custom URLs may contain any non-space characters, including emoji and ® (seen in real data). */
const SLUG = /^[^\s/?#\p{Cc}]{3,100}$/u;

/** Any linkedin.com/in/{slug} form → `https://www.linkedin.com/in/{slug}`; else null. */
export function normalizeLinkedInUrl(
  value: string | null | undefined,
): { url: string; slug: string } | null {
  const v = cleanText(value);
  if (!v) return null;
  const m = LINKEDIN_PROFILE.exec(v);
  if (!m?.[1]) return null;
  let slug: string;
  try {
    slug = decodeURIComponent(m[1]).toLowerCase();
  } catch {
    return null;
  }
  if (!SLUG.test(slug)) return null;
  return { url: `https://www.linkedin.com/in/${encodeURIComponent(slug)}`, slug };
}

export function normalizeCountry(value: string | null | undefined): {
  code: string | null;
  mapped: boolean;
} {
  const v = cleanText(value);
  if (!v) return { code: null, mapped: true };
  const code = COUNTRY_ALIASES[countryKey(v)];
  return code ? { code, mapped: true } : { code: v.toUpperCase(), mapped: false };
}

export interface NormalizedEmail {
  raw: string | null;
  masked: boolean;
  domain: string | null;
  localMasked: string | null;
  firstInitial: string | null;
  status: EmailStatus;
  problem: string | null;
}

export function normalizeEmail(
  row: Pick<CsvLeadRow, "email_raw" | "email_domain" | "email_first_initial">,
): NormalizedEmail {
  const raw = cleanText(row.email_raw)?.toLowerCase() ?? null;
  if (!raw)
    return {
      raw: null,
      masked: false,
      domain: null,
      localMasked: null,
      firstInitial: null,
      status: "missing",
      problem: null,
    };
  const parsed = parseEmail(raw);
  if (!parsed) {
    const fallbackDomain = normalizeDomain(row.email_domain);
    return {
      raw,
      masked: false,
      domain: fallbackDomain,
      localMasked: null,
      firstInitial: null,
      status: "missing",
      problem: `email_raw "${raw.slice(0, 1)}…" is not a valid email address`,
    };
  }
  const masked = isMaskedLocalPart(parsed.local);
  const csvInitial = cleanText(row.email_first_initial)?.toLowerCase().slice(0, 1) ?? null;
  const initial = parsed.local.slice(0, 1);
  return {
    raw,
    masked,
    domain: normalizeDomain(parsed.domain),
    localMasked: masked ? parsed.local : null,
    firstInitial: initial,
    status: masked ? "masked_needs_verification" : "full_needs_verification",
    problem:
      csvInitial && csvInitial !== initial
        ? `email_first_initial "${csvInitial}" disagrees with email "${initial}…"; using the email`
        : null,
  };
}

/** Normalizes one validated CSV row. Output is validated against NormalizedLeadSchema. */
export function normalizeLead(row: CsvLeadRow): NormalizedLead {
  const notes: string[] = [];
  const name = normalizeName(row);

  const linkedin = normalizeLinkedInUrl(row.linkedin_url);
  if (row.linkedin_url && !linkedin)
    notes.push("linkedin_url is not a linkedin.com/in/ profile URL");

  const email = normalizeEmail(row);
  if (email.problem) notes.push(email.problem);

  const companyDomain = normalizeDomain(row.company_domain) ?? normalizeDomain(row.company_website);
  if (row.company_domain && !normalizeDomain(row.company_domain))
    notes.push("company_domain is not a valid domain");

  const country = normalizeCountry(row.country);
  if (!country.mapped) notes.push(`country "${country.code ?? ""}" not mapped to an ISO code`);

  const existingNotes = cleanText(row.notes);
  const allNotes = [existingNotes, ...notes].filter(Boolean).join("; ");

  return NormalizedLeadSchema.parse({
    lead_id: row.lead_id.trim(),
    full_name: name.full,
    first_name: name.first,
    middle_name: name.middle,
    last_name: name.last,
    job_title: cleanText(row.job_title),
    company_name: cleanText(row.company_name),
    company_domain: companyDomain,
    company_website: cleanText(row.company_website),
    linkedin_url: linkedin?.url ?? null,
    linkedin_status: linkedin ? "present_needs_existence_check" : "missing",
    email_raw: email.raw,
    email_masked: email.masked,
    email_domain: email.domain,
    email_local_masked: email.localMasked,
    email_first_initial: email.firstInitial,
    email_status: email.status,
    country: country.code,
    campaign_status: cleanText(row.campaign_status)?.toLowerCase() ?? null,
    prior_emails_sent: row.prior_emails_sent,
    prior_replies: row.prior_replies,
    latest_sent_at: row.latest_sent_at,
    latest_reply_at: row.latest_reply_at,
    previous_context: cleanText(row.previous_context),
    notes: allNotes === "" ? null : allNotes,
  });
}

/** Keys used for deduplication, in priority order (spec §5.1). */
export function dedupeKeys(lead: NormalizedLead): DedupeKeys {
  const name = lead.full_name
    ?.toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    leadId: lead.lead_id,
    linkedinUrl: lead.linkedin_url,
    domainAndName: lead.email_domain && name ? `${lead.email_domain}|${name}` : null,
  };
}

export interface DuplicateInfo {
  leadId: string;
  duplicateOf: string;
  matchedOn: "lead_id" | "linkedin_url" | "email_domain_and_name";
}

/** First occurrence wins; later rows matching any key are reported as duplicates. */
export function deduplicate<T extends NormalizedLead>(
  items: readonly T[],
): { unique: T[]; duplicates: DuplicateInfo[] } {
  const seen = {
    lead_id: new Map<string, string>(),
    linkedin_url: new Map<string, string>(),
    email_domain_and_name: new Map<string, string>(),
  };
  const unique: T[] = [];
  const duplicates: DuplicateInfo[] = [];
  for (const item of items) {
    const keys = dedupeKeys(item);
    const checks: [DuplicateInfo["matchedOn"], string | null][] = [
      ["lead_id", keys.leadId],
      ["linkedin_url", keys.linkedinUrl],
      ["email_domain_and_name", keys.domainAndName],
    ];
    let hit: { kind: DuplicateInfo["matchedOn"]; original: string } | null = null;
    for (const [kind, key] of checks) {
      const original = key === null ? undefined : seen[kind].get(key);
      if (original !== undefined) {
        hit = { kind, original };
        break;
      }
    }
    if (hit) {
      duplicates.push({ leadId: item.lead_id, duplicateOf: hit.original, matchedOn: hit.kind });
      continue;
    }
    for (const [kind, key] of checks) if (key !== null) seen[kind].set(key, item.lead_id);
    unique.push(item);
  }
  return { unique, duplicates };
}
