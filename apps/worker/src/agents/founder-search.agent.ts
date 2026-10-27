/**
 * Founder search: Google queries and result scoring (MARKEYE-102). Pure logic, no I/O.
 *
 * The owner's method: search Google for the company, open the LinkedIn result, check that
 * name and company match. Tested by hand on 6 leads (2026-10-27); this module holds the
 * improved format from that test:
 *
 * - `company_profiles`      site:linkedin.com/in "{company}"
 * - `name_company_profile`  site:linkedin.com/in "{first} {last}" "{company}"
 * - `company_founder_web`   "{company}" (founder OR owner OR CEO) -site:linkedin.com
 *
 * The domain is not searched on LinkedIn: it almost never appears in LinkedIn titles
 * (0 results in every test). Role words are used only in the score, not in the query.
 *
 * Score per LinkedIn result: S = 0.45 N + 0.35 C + 0.20 T
 *   N = name word overlap with the CSV name (Jaccard, credentials removed)
 *   C = 1 if the company name or domain root appears outside the person's name
 *   T = 1 if the title or snippet has a founder role word
 * A result is `accept` only at S >= 0.75 with C = 1. Every result stays a suggestion that
 * Bright Data and a human still confirm; nothing here changes a lead.
 */
import { NICKNAME_PAIRS } from "../data/nicknames.generated";
import { normalizeLinkedInUrl, stripNameSuffixes } from "./normalizer.agent";

export const SCORE_WEIGHTS = { name: 0.45, company: 0.35, title: 0.2 } as const;
export const ACCEPT_SCORE = 0.75;
/** Name overlap at or above this counts as the same person for a `review` result. */
export const REVIEW_NAME_SCORE = 0.5;

export const FOUNDER_ROLE_WORDS = [
  "founder",
  "co-founder",
  "cofounder",
  "owner",
  "ceo",
  "chief executive",
  "president",
  "principal",
  "managing partner",
  "managing member",
  "managing director",
] as const;

export type FounderQueryKind = "company_profiles" | "name_company_profile" | "company_founder_web";

export interface FounderQuery {
  kind: FounderQueryKind;
  query: string;
}

export interface FounderSearchLead {
  fullName: string | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  companyDomain: string | null;
  linkedinUrl: string | null;
}

/** One organic Google result, as returned by the SERP service. */
export interface SearchResult {
  link: string;
  title: string | null;
  description: string | null;
  /** Site name Google shows ("LinkedIn"). Helps when `link` is a wrapped google.com/goto URL. */
  source?: string | null;
}

export type CandidateDecision = "accept" | "review" | "reject";

export interface FounderCandidate {
  url: string;
  name: string | null;
  /** Title and snippet text the score was computed from. */
  headline: string;
  n: number;
  c: 0 | 1;
  t: 0 | 1;
  score: number;
  decision: CandidateDecision;
  foundBy: FounderQueryKind[];
}

export type FounderVerdict =
  /** The best accepted result is the lead's current LinkedIn link. */
  | "current_link_confirmed"
  /** A different profile was accepted: a suggestion for the owner and Bright Data. */
  | "new_profile_suggested"
  /** Only results that need a human look (company matches, name or role unsure). */
  | "needs_review"
  | "not_found";

export interface FounderSearchOutcome {
  verdict: FounderVerdict;
  candidates: FounderCandidate[];
  /** Non-LinkedIn pages that mention the company (team pages, directories), for review. */
  webSources: SearchResult[];
}

/** Legal-entity endings dropped before quoting a company name in a search. */
const LEGAL_SUFFIX =
  /[\s,]+(?:llc|l\.l\.c\.|pllc|inc\.?|incorporated|ltd\.?|llp|lp|p\.?c\.?|corp\.?|corporation|co\.?)$/i;

/** Words too common in this list's company names to prove a company match on their own. */
const GENERIC_COMPANY_WORDS = new Set([
  "the",
  "and",
  "of",
  "llc",
  "pllc",
  "inc",
  "ltd",
  "llp",
  "pc",
  "co",
  "corp",
  "company",
  "group",
  "services",
  "service",
  "solutions",
  "partners",
  "associates",
  "consulting",
  "consultants",
  "advisors",
  "advisory",
  "accounting",
  "accountants",
  "bookkeeping",
  "tax",
  "taxes",
  "financial",
  "finance",
  "business",
  "cpa",
  "cpas",
  "cfo",
  "fractional",
  "firm",
  "management",
  "strategies",
]);

const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9 ]/g, " ");

const words = (s: string | null | undefined) =>
  fold(s ?? "")
    .split(/\s+/)
    .filter(Boolean);

/**
 * Common US nicknames → formal first name. A CSV "Bob" is often "Robert" on LinkedIn, so
 * names are compared and searched in both forms.
 */
export const NICKNAMES: Readonly<Record<string, string>> = {
  bob: "robert",
  rob: "robert",
  bobby: "robert",
  bill: "william",
  will: "william",
  billy: "william",
  jim: "james",
  jimmy: "james",
  mike: "michael",
  dave: "david",
  dan: "daniel",
  danny: "daniel",
  tom: "thomas",
  tony: "anthony",
  joe: "joseph",
  chris: "christopher",
  matt: "matthew",
  nick: "nicholas",
  steve: "steven",
  rick: "richard",
  rich: "richard",
  dick: "richard",
  ed: "edward",
  ted: "edward",
  greg: "gregory",
  jeff: "jeffrey",
  jon: "jonathan",
  ken: "kenneth",
  larry: "lawrence",
  pat: "patrick",
  pete: "peter",
  ron: "ronald",
  sam: "samuel",
  tim: "timothy",
  andy: "andrew",
  drew: "andrew",
  alex: "alexander",
  ben: "benjamin",
  doug: "douglas",
  liz: "elizabeth",
  beth: "elizabeth",
  kate: "katherine",
  kathy: "katherine",
  jen: "jennifer",
  jenny: "jennifer",
  sue: "susan",
  peggy: "margaret",
  maggie: "margaret",
  deb: "deborah",
  debbie: "deborah",
  cindy: "cynthia",
  barb: "barbara",
};

/** Every name linked to a name in the vendored nickname list (both directions). */
const NAME_LINKS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const m = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    const s = m.get(a) ?? new Set<string>();
    s.add(b);
    m.set(a, s);
  };
  for (const [formal, nick] of [
    ...NICKNAME_PAIRS,
    ...Object.entries(NICKNAMES).map(([n, f]) => [f, n] as const),
  ]) {
    link(formal, nick);
    link(nick, formal);
  }
  return m;
})();

/** A first name and all its nickname or formal forms ("robert" → robert, bob, rob, ...). */
export function firstNameForms(first: string): string[] {
  const f = first.toLowerCase();
  return [f, ...(NAME_LINKS.get(f) ?? [])];
}

/** True when two first names are the same person's forms ("bob" and "robert"). */
export function sameFirstName(a: string, b: string): boolean {
  return a === b || (NAME_LINKS.get(a)?.has(b) ?? false);
}

/** The usual other form of a first name for searching ("bob" → "robert"), if any. */
export function alternateFirstName(first: string): string | null {
  const w = first.toLowerCase();
  if (NICKNAMES[w]) return NICKNAMES[w];
  return Object.entries(NICKNAMES).find(([, formal]) => formal === w)?.[0] ?? null;
}

/** Name words with credentials removed ("Jane Doe, CPA" → jane, doe). */
export function nameTokens(name: string | null | undefined): string[] {
  return words(stripNameSuffixes(name ?? "")).filter((w) => w.length > 1);
}

/**
 * Share of name words both names have (Jaccard): "Jane Doe" vs "Jane Ann Doe" = 2/3.
 * Initials are ignored. Nickname forms count as the same word only for the first names
 * ("Bob" = "Robert", from about 2,800 vendored name pairs); other words must match exactly,
 * so "Jane Rich" is not "Jane Richard".
 */
export function nameScore(a: string | null | undefined, b: string | null | undefined): number {
  const x = [...new Set(nameTokens(a))];
  const y = [...new Set(nameTokens(b))];
  if (!x.length || !y.length) return 0;
  const used = new Set<number>();
  let both = 0;
  for (const [k, w] of x.entries()) {
    const i = y.findIndex(
      (v, j) => !used.has(j) && (v === w || (k === 0 && j === 0 && sameFirstName(w, v))),
    );
    if (i >= 0) {
      used.add(i);
      both++;
    }
  }
  return both / (x.length + y.length - both);
}

/** "Rossi CPA, LLC" → "Rossi CPA". Quotes are removed so the query stays valid. */
export function searchableCompany(company: string | null | undefined): string | null {
  let c = (company ?? "").replace(/["“”]/g, "").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3 && LEGAL_SUFFIX.test(c); i++) c = c.replace(LEGAL_SUFFIX, "").trim();
  c = c.replace(/[,\s]+$/, "");
  return c.length >= 2 ? c : null;
}

/** Company words that can identify the firm (generic industry words removed). */
export function companyTokens(company: string | null | undefined): string[] {
  return words(company).filter((w) => w.length > 2 && !GENERIC_COMPANY_WORDS.has(w));
}

/**
 * True if the text names the company: at least 2/3 of its distinctive words, the whole name
 * when every word is generic, or the domain root ("rossicpa" for rossicpa.com).
 */
export function companyMatch(
  company: string | null | undefined,
  domain: string | null | undefined,
  text: string,
): boolean {
  const folded = ` ${words(text).join(" ")} `;
  const distinct = [...new Set(companyTokens(company))];
  // Most distinctive words must be there: "Blue Oak Group" needs both "blue" and "oak",
  // so "Blue Ridge Group" does not match.
  const present = distinct.filter((w) => folded.includes(` ${w} `)).length;
  if (distinct.length && present >= Math.ceil((distinct.length * 2) / 3)) return true;
  const whole = words(searchableCompany(company)).join(" ");
  if (!distinct.length && whole.length > 2 && folded.includes(` ${whole} `)) return true;
  const root = fold((domain ?? "").split(".")[0] ?? "").replace(/\s/g, "");
  return root.length > 3 && folded.replace(/\s/g, "").includes(root);
}

export function hasFounderRole(text: string): boolean {
  const folded = ` ${words(text.replace(/-/g, "")).join(" ")} `;
  return FOUNDER_ROLE_WORDS.some((r) =>
    folded.includes(` ${words(r.replace(/-/g, "")).join(" ")} `),
  );
}

/** The Google queries for one lead, most precise first. Skips a query when its input is missing. */
export function buildFounderQueries(lead: FounderSearchLead): FounderQuery[] {
  const company = searchableCompany(lead.companyName);
  if (!company) return [];
  const first = nameTokens(lead.firstName)[0];
  const last = nameTokens(lead.lastName).at(-1);
  const queries: FounderQuery[] = [];
  if (first && last && first !== last) {
    const alt = alternateFirstName(first);
    const names = alt ? `("${first} ${last}" OR "${alt} ${last}")` : `"${first} ${last}"`;
    queries.push({
      kind: "name_company_profile",
      query: `site:linkedin.com/in ${names} "${company}"`,
    });
  }
  queries.push({ kind: "company_profiles", query: `site:linkedin.com/in "${company}"` });
  queries.push({
    kind: "company_founder_web",
    query: `"${company}" (founder OR owner OR CEO) -site:linkedin.com`,
  });
  return queries;
}

/**
 * Splits a LinkedIn result title into the person's name and the rest:
 * "Bob Rossi - Owner - Rossi CPA | LinkedIn" → "Bob Rossi", "Owner - Rossi CPA".
 */
export function parseLinkedInTitle(title: string | null | undefined): {
  name: string | null;
  rest: string;
} {
  const t = (title ?? "").replace(/\s*[|·]\s*LinkedIn\s*$/i, "").trim();
  const parts = t.split(/\s+[-–—|]\s+/);
  const name = parts[0]?.trim() ?? "";
  return { name: name || null, rest: parts.slice(1).join(" - ") };
}

export function decide(
  n: number,
  c: 0 | 1,
  t: 0 | 1,
): { score: number; decision: CandidateDecision } {
  const score =
    Math.round(
      (SCORE_WEIGHTS.name * n + SCORE_WEIGHTS.company * c + SCORE_WEIGHTS.title * t) * 100,
    ) / 100;
  if (c === 1 && score >= ACCEPT_SCORE) return { score, decision: "accept" };
  if (c === 1 && (n >= REVIEW_NAME_SCORE || t === 1)) return { score, decision: "review" };
  return { score, decision: "reject" };
}

export function scoreLinkedInResult(
  lead: FounderSearchLead,
  result: SearchResult,
  foundBy: FounderQueryKind,
): FounderCandidate | null {
  const profile = normalizeLinkedInUrl(result.link);
  if (!profile) return null;
  const { name, rest } = parseLinkedInTitle(result.title);
  // The company must appear outside the person's name, so "Jane Baker" does not match
  // "Baker CPA" just because the surname and the firm share a word. The snippet often
  // repeats the name, so the name's words are removed from it too.
  const nameWords = new Set(nameTokens(name));
  const description = words(result.description)
    .filter((w) => !nameWords.has(w))
    .join(" ");
  const headline = [rest, description].filter(Boolean).join(" ").trim();
  const n = nameScore(lead.fullName, name);
  const c = companyMatch(lead.companyName, lead.companyDomain, headline) ? 1 : 0;
  const t = hasFounderRole(headline) ? 1 : 0;
  return { url: profile.url, name, headline, n, c, t, ...decide(n, c, t), foundBy: [foundBy] };
}

const RANK: Record<CandidateDecision, number> = { accept: 0, review: 1, reject: 2 };

/** Merges the results of all queries for one lead into ranked candidates and a verdict. */
export function rankFounderResults(
  lead: FounderSearchLead,
  batches: readonly { kind: FounderQueryKind; results: readonly SearchResult[] }[],
  options: { maxCandidates?: number; maxWebSources?: number } = {},
): FounderSearchOutcome {
  const byUrl = new Map<string, FounderCandidate>();
  const webSources: SearchResult[] = [];
  for (const batch of batches) {
    for (const result of batch.results) {
      const scored = scoreLinkedInResult(lead, result, batch.kind);
      if (!scored) {
        const text = `${result.title ?? ""} ${result.description ?? ""}`;
        const isLinkedIn =
          /linkedin\.com/i.test(result.link) || /^linkedin\b/i.test(result.source ?? "");
        // Google sometimes wraps a result in a google.com/goto link that hides the real URL;
        // such a link cannot be opened or checked, so it is left out.
        const isWrapped = /^https?:\/\/(?:www\.)?google\.[a-z.]+\/goto\b/i.test(result.link);
        if (
          !isLinkedIn &&
          !isWrapped &&
          companyMatch(lead.companyName, lead.companyDomain, text) &&
          !webSources.some((w) => w.link === result.link)
        )
          webSources.push(result);
        continue;
      }
      const seen = byUrl.get(scored.url);
      // Keep the better decision first, then the higher score: a high-scoring reject must
      // not replace a review that has company evidence.
      const better =
        !seen ||
        RANK[scored.decision] < RANK[seen.decision] ||
        (RANK[scored.decision] === RANK[seen.decision] && scored.score > seen.score);
      if (better) {
        const foundBy = [...new Set([...(seen?.foundBy ?? []), batch.kind])];
        byUrl.set(scored.url, { ...scored, foundBy });
      } else if (!seen.foundBy.includes(batch.kind)) {
        seen.foundBy.push(batch.kind);
      }
    }
  }
  const candidates = [...byUrl.values()]
    .filter((c) => c.decision !== "reject")
    .sort((a, b) => RANK[a.decision] - RANK[b.decision] || b.score - a.score)
    .slice(0, options.maxCandidates ?? 5);

  const current = normalizeLinkedInUrl(lead.linkedinUrl)?.url ?? null;
  const best = candidates[0];
  const verdict: FounderVerdict =
    best?.decision === "accept"
      ? best.url === current
        ? "current_link_confirmed"
        : "new_profile_suggested"
      : best
        ? "needs_review"
        : "not_found";
  return { verdict, candidates, webSources: webSources.slice(0, options.maxWebSources ?? 3) };
}
