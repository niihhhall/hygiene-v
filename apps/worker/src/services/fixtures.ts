/**
 * Deterministic dry-run fixtures (MARKEYE-66). Answers every provider endpoint in that
 * provider's NATIVE response format, so dry runs exercise the real adapters and mappings.
 *
 * Same input → same answer, always (FNV-1a hash of the request). Outcomes are spread so a
 * 10-lead dry run hits every code path: live/unknown/not-found LinkedIn, catch-all domains,
 * zero / one / several safe candidates, unknowns.
 *
 * Every body carries `_fixture: true` so stored rows can never be mistaken for real data.
 * These are NOT predictions of real results.
 */
import type { FixtureResponder, FixtureResponse } from "./provider-client";

/** 32-bit FNV-1a → [0, 100). */
export function bucket(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % 100;
}

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);
const field = (payload: unknown, key: string): string => {
  const v =
    payload !== null && typeof payload === "object"
      ? (payload as Record<string, unknown>)[key]
      : undefined;
  return typeof v === "string" ? v : "";
};

type Verdict = "deliverable" | "undeliverable" | "risky" | "unknown" | "catch_all";

/** ~25% of domains are catch-all; otherwise ~20% of addresses deliverable, 5% unknown, 3% risky. */
export function fixtureVerdict(email: string): Verdict {
  if (bucket(`domain:${domainOf(email)}`) < 25) return "catch_all";
  const b = bucket(`email:${email}`);
  if (b < 20) return "deliverable";
  if (b < 25) return "unknown";
  if (b < 28) return "risky";
  return "undeliverable";
}

function verifierBody(provider: string, email: string): unknown {
  const v = fixtureVerdict(email);
  const catchAll = v === "catch_all";
  const base = { _fixture: true, email };
  switch (provider) {
    case "bouncer":
      return {
        ...base,
        status: catchAll ? "deliverable" : v,
        domain: { acceptAll: catchAll ? "yes" : "no" },
      };
    case "emailable":
      return { ...base, state: catchAll ? "deliverable" : v, accept_all: catchAll };
    case "kickbox":
      return { ...base, success: true, result: catchAll ? "deliverable" : v, accept_all: catchAll };
    case "zerobounce":
      return {
        ...base,
        status: catchAll
          ? "catch-all"
          : v === "deliverable"
            ? "valid"
            : v === "undeliverable"
              ? "invalid"
              : v === "risky"
                ? "do_not_mail"
                : "unknown",
      };
    default:
      return base;
  }
}

function linkedinBody(url: string): unknown {
  const slug = url.replace(/^.*\/in\//, "").replace(/\/.*$/, "");
  const b = bucket(`linkedin:${url}`);
  if (b < 8)
    return [
      {
        _fixture: true,
        input_url: url,
        error: "Fixture: crawl failed",
        error_code: "crawl_failed",
      },
    ];
  if (b < 12)
    return [
      {
        _fixture: true,
        input_url: url,
        error: "Fixture: page does not exist",
        error_code: "dead_page",
      },
    ];
  // The only error Bright Data sent live (MARKEYE-74): a profile hidden from logged-out views.
  if (b < 14)
    return [
      {
        _fixture: true,
        input_url: url,
        error: "The profile is hidden or private.",
        error_code: "dead_page",
      },
    ];
  if (b < 15) return [];
  const name = slug
    .split("-")
    .filter((w) => /^[a-z]+$/i.test(w))
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
  return [
    {
      _fixture: true,
      id: slug,
      linkedin_id: slug,
      name: name || "Fixture Person",
      position: "Owner (fixture)",
      city: "United States (fixture)",
      url,
      current_company: { name: "Fixture Company" },
      about: "Fixture profile generated for dry run.",
    },
  ];
}

/** Google results in Bright Data's `brd_json=1` shape: none for ~30% of queries, else one profile. */
function serpBody(query: string): unknown {
  const b = bucket(`serp:${query}`);
  if (b < 30) return { _fixture: true, organic: [] };
  return {
    _fixture: true,
    organic: [
      {
        link: `https://www.linkedin.com/in/fixture-person-${String(b)}`,
        title: "Fixture Person - Owner - Fixture Company | LinkedIn",
        description: "Fixture result generated for dry run.",
      },
    ],
  };
}

/** Prospeo by LinkedIn URL: no match for ~60%, else a verified address on a fixture domain. */
function prospeoBody(payload: unknown): FixtureResponse {
  const data = (payload as { data?: unknown } | null)?.data;
  const url = field(data, "linkedin_url");
  if (bucket(`prospeo:${url}`) < 60)
    return { status: 400, body: { _fixture: true, error: true, error_code: "NO_MATCH" } };
  return {
    status: 200,
    body: {
      _fixture: true,
      error: false,
      person: { email: { status: "VERIFIED", revealed: true, email: "person@fixture.invalid" } },
    },
  };
}

/** Hunter by name and domain: nothing for ~60%, else first@domain with a score. */
function hunterBody(payload: unknown): unknown {
  const domain = field(payload, "domain");
  const first = field(payload, "first_name").toLowerCase();
  const b = bucket(`hunter:${first}@${domain}`);
  if (b < 60 || !first || !domain) return { _fixture: true, data: { email: null, score: null } };
  return {
    _fixture: true,
    data: {
      email: `${first}@${domain}`,
      score: b,
      accept_all: false,
      verification: { status: "valid" },
    },
  };
}

/** Fake HeyReach sender account id used by every fixture (never a real id). */
export const FIXTURE_HEYREACH_ACCOUNT_ID = 1001;

/**
 * HeyReach in its native shape (ADR 0004): a running campaign with one healthy sender,
 * IsConnection true for about 10% of profiles before a send and 40% at a scout check, adds
 * that succeed except about 5% already in the campaign, and no campaign leads yet.
 */
function heyreachBody(endpoint: string, payload: unknown): FixtureResponse {
  const hash = field(payload, "profileHash");
  switch (endpoint) {
    case "/campaign/GetById":
      return {
        status: 200,
        body: {
          _fixture: true,
          id: Number(field(payload, "campaignId")) || 2002,
          name: "Fixture campaign",
          status: "IN_PROGRESS",
          campaignAccountIds: [FIXTURE_HEYREACH_ACCOUNT_ID],
        },
      };
    case "/li_account/GetAll":
      return {
        status: 200,
        body: {
          _fixture: true,
          totalCount: 1,
          items: [
            {
              id: FIXTURE_HEYREACH_ACCOUNT_ID,
              authIsValid: true,
              connectionRequestCooldown: false,
              isActive: true,
            },
          ],
        },
      };
    case "/MyNetwork/IsConnection": {
      const purpose = field(payload, "purpose");
      const share = purpose === "scout" ? 40 : 10;
      return {
        status: 200,
        body: { _fixture: true, isConnection: bucket(`heyreach:${hash}:${purpose}`) < share },
      };
    }
    case "/campaign/AddLeadsToCampaignV2": {
      const updatedOnly = bucket(`heyreach-add:${hash}`) < 5;
      return {
        status: 200,
        body: {
          _fixture: true,
          addedLeadsCount: updatedOnly ? 0 : 1,
          updatedLeadsCount: updatedOnly ? 1 : 0,
          failedLeadsCount: 0,
        },
      };
    }
    case "/campaign/GetLeadsFromCampaign":
      return { status: 200, body: { _fixture: true, totalCount: 0, items: [] } };
    default:
      return {
        status: 404,
        body: { _fixture: true, error: `no fixture for heyreach ${endpoint}` },
      };
  }
}

/** Airtable outreach endpoints (ADR 0004): every looked-up lead is still `linkedin_live`. */
function airtableOutreachBody(endpoint: string, payload: unknown): FixtureResponse | null {
  if (endpoint === "/v0/{base}/{table}/lookup")
    return {
      status: 200,
      body: {
        _fixture: true,
        records: [
          {
            id: "recFixture",
            fields: { lead_id: field(payload, "leadId"), linkedin_status: "linkedin_live" },
          },
        ],
      },
    };
  if (
    endpoint === "/v0/{base}/{table}/sent-manually" ||
    endpoint === "/v0/{base}/{table}/owner-guard" ||
    endpoint === "/v0/{base}/{table}/outreach"
  )
    return { status: 200, body: { _fixture: true, records: [] } };
  return null;
}

export const dryRunFixtures: FixtureResponder = {
  respond(provider, endpoint, payload): FixtureResponse {
    if (provider === "heyreach") return heyreachBody(endpoint, payload);
    if (provider === "slack") return { status: 200, body: { _fixture: true, text: "ok" } };
    if (provider === "airtable") {
      const outreach = airtableOutreachBody(endpoint, payload);
      if (outreach) return outreach;
    }
    if (provider === "prospeo") return prospeoBody(payload);
    if (provider === "brightdata_unlocker")
      return {
        status: 200,
        body: { _fixture: true, text: "<html><body>Fixture page.</body></html>" },
      };
    if (provider === "hunter") return { status: 200, body: hunterBody(payload) };
    if (provider === "brightdata_serp" && endpoint === "/request")
      return { status: 200, body: serpBody(field(payload, "query")) };
    if (provider === "brightdata" && endpoint === "/datasets/v3/scrape")
      return { status: 200, body: linkedinBody(field(payload, "url")) };
    if (["bouncer", "emailable", "kickbox", "zerobounce"].includes(provider))
      return { status: 200, body: verifierBody(provider, field(payload, "email")) };
    if (provider === "parallel" && endpoint === "/v1/tasks/runs") {
      return {
        status: 200,
        body: {
          _fixture: true,
          run_id: `trun_fixture_${bucket(JSON.stringify(payload))}`,
          status: "queued",
        },
      };
    }
    if (provider === "parallel")
      return {
        status: 200,
        body: { _fixture: true, output: { type: "json", content: { emails: [] }, basis: [] } },
      };
    if (provider === "airtable") return { status: 200, body: { _fixture: true, records: [] } };
    return {
      status: 404,
      body: { _fixture: true, error: `no fixture for ${provider} ${endpoint}` },
    };
  },
};
