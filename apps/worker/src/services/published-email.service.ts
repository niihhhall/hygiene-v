/**
 * Published-address search (MARKEYE-102), copied in idea from the owner's yc-outreach waterfall:
 * read the firm's own pages (home, then up to 3 about/team/contact links found on it) through
 * the Bright Data Web Unlocker zone, and search Google for "@domain" through the SERP zone.
 * Returns raw evidence; agents/published-email.agent.ts decides what it means.
 *
 * POST https://api.brightdata.com/request {zone, url, format:"raw"} returns the page HTML
 * (stored by callProvider as {text}). Pages are cached 30 days.
 * Confirmed live (MARKEYE-74, 27 page reads): a page arrives as HTTP 200 with the HTML; a site
 * that blocks answers HTTP 200 with an empty body (and an x-brd-error header); slow sites
 * time out. An empty page is treated as no page.
 */
import { findEmails } from "../agents/published-email.agent";
import { HttpError, TimeoutError } from "../lib/errors";
import { callProvider, type CallContext } from "./provider-client";
import { googleSearch, type SerpConfig } from "./serp.service";

export const PAGE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PAGE_TIMEOUT_MS = 60_000;
const MAX_EXTRA_PAGES = 3;
const LINK_HINT = /about|team|staff|people|leadership|contact|who-we-are|our-firm|meet/i;

export interface PublishedSearchConfig {
  apiToken: string;
  unlockerZone: string;
  serpZone: string | null;
}

export interface FoundAddress {
  email: string;
  url: string;
  /** True when the page is on the firm's own domain. */
  ownSite: boolean;
}

export interface PublishedSearchResult {
  addresses: FoundAddress[];
  pagesRead: number;
  notes: string[];
}

const pageText = (body: unknown): string => {
  if (typeof body === "string") return body;
  if (body && typeof body === "object" && "text" in body) {
    const t = body.text;
    return typeof t === "string" ? t : "";
  }
  return "";
};

async function fetchPage(
  url: string,
  cfg: PublishedSearchConfig,
  ctx: CallContext,
): Promise<string> {
  try {
    const res = await callProvider(ctx, {
      provider: "brightdata_unlocker",
      endpoint: "/request",
      method: "POST",
      url: "https://api.brightdata.com/request",
      headers: { authorization: `Bearer ${cfg.apiToken}` },
      body: { zone: cfg.unlockerZone, url, format: "raw" },
      payload: { zone: cfg.unlockerZone, url },
      cacheTtlMs: PAGE_CACHE_TTL_MS,
      timeoutMs: PAGE_TIMEOUT_MS,
      isCacheable: (b) => pageText(b).length > 200,
      creditsFor: (b) => (pageText(b).length > 0 ? 1 : 0),
    });
    return pageText(res.body);
  } catch (error) {
    if (error instanceof HttpError || error instanceof TimeoutError || error instanceof TypeError)
      return "";
    throw error;
  }
}

/** Same-site links on the home page that look like about, team or contact pages. */
export function teamLinks(html: string, domain: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/href="([^"#]+)"/gi)) {
    const href = m[1] ?? "";
    if (!LINK_HINT.test(href) || /\.(?:pdf|jpe?g|png|css|js)$/i.test(href)) continue;
    let u: URL;
    try {
      u = new URL(href, `https://${domain}/`);
    } catch {
      continue;
    }
    const host = u.hostname.replace(/^www\./, "");
    if (host !== domain && !host.endsWith(`.${domain}`)) continue;
    out.add(`${u.origin}${u.pathname}`.replace(/\/$/, ""));
    if (out.size >= MAX_EXTRA_PAGES) break;
  }
  return [...out];
}

export async function searchPublishedEmails(
  domain: string,
  person: { first: string | null; last: string | null },
  cfg: PublishedSearchConfig,
  ctx: CallContext,
): Promise<PublishedSearchResult> {
  const addresses: FoundAddress[] = [];
  const notes: string[] = [];
  const add = (emails: Iterable<string>, url: string, ownSite: boolean) => {
    for (const email of emails)
      if (!addresses.some((a) => a.email === email && a.ownSite === ownSite))
        addresses.push({ email, url, ownSite });
  };

  const home = `https://${domain}/`;
  const homeHtml = await fetchPage(home, cfg, ctx);
  let pagesRead = homeHtml ? 1 : 0;
  if (!homeHtml) notes.push("firm website could not be read");
  add(findEmails(homeHtml, domain), home, true);
  for (const url of teamLinks(homeHtml, domain)) {
    const html = await fetchPage(url, cfg, ctx);
    if (html) pagesRead++;
    add(findEmails(html, domain), url, true);
  }

  if (cfg.serpZone) {
    const serp: SerpConfig = { apiToken: cfg.apiToken, zone: cfg.serpZone };
    const name = person.first && person.last ? `"${person.first} ${person.last}" ` : "";
    const s = await googleSearch(`${name}"@${domain}"`, serp, ctx);
    if (s.kind === "results") {
      for (const r of s.results) {
        const host = (() => {
          try {
            return new URL(r.link).hostname.replace(/^www\./, "");
          } catch {
            return "";
          }
        })();
        const own = host === domain || host.endsWith(`.${domain}`);
        add(findEmails(`${r.title ?? ""} ${r.description ?? ""}`, domain), r.link, own);
      }
    } else notes.push(`Google search failed (${s.reason})`);
  }
  return { addresses, pagesRead, notes };
}
