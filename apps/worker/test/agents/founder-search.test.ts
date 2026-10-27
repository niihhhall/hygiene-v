import { describe, expect, it } from "vitest";
import {
  alternateFirstName,
  buildFounderQueries,
  companyMatch,
  decide,
  hasFounderRole,
  nameScore,
  parseLinkedInTitle,
  rankFounderResults,
  searchableCompany,
  type FounderSearchLead,
} from "../../src/agents/founder-search.agent";

const lead: FounderSearchLead = {
  fullName: "Jane Doe",
  firstName: "Jane",
  lastName: "Doe",
  companyName: "Acme CFO Partners, LLC",
  companyDomain: "acmecfo.com",
  linkedinUrl: "https://www.linkedin.com/in/janedoe",
};

const profile = (slug: string, title: string, description = "") => ({
  link: `https://www.linkedin.com/in/${slug}`,
  title,
  description,
});

describe("buildFounderQueries", () => {
  it("builds the name, company and web queries without legal suffixes or role words on LinkedIn", () => {
    expect(buildFounderQueries(lead)).toEqual([
      {
        kind: "name_company_profile",
        query: 'site:linkedin.com/in "jane doe" "Acme CFO Partners"',
      },
      { kind: "company_profiles", query: 'site:linkedin.com/in "Acme CFO Partners"' },
      {
        kind: "company_founder_web",
        query: '"Acme CFO Partners" (founder OR owner OR CEO) -site:linkedin.com',
      },
    ]);
  });

  it("skips the name query without a full name and every query without a company", () => {
    expect(buildFounderQueries({ ...lead, lastName: null }).map((q) => q.kind)).toEqual([
      "company_profiles",
      "company_founder_web",
    ]);
    expect(buildFounderQueries({ ...lead, companyName: " " })).toEqual([]);
  });

  it("removes quotes so a company name cannot break the query", () => {
    expect(searchableCompany('The "Best" Books Inc.')).toBe("The Best Books");
  });
});

describe("matching", () => {
  it("scores name overlap without credentials", () => {
    expect(nameScore("Jane Doe, CPA", "Jane Doe")).toBe(1);
    expect(nameScore("Jane Doe", "Jane Ann Doe")).toBeCloseTo(2 / 3);
    expect(nameScore("Jane Doe", "Jane A. Doe")).toBe(1);
    expect(nameScore("Jane Doe", null)).toBe(0);
    expect(nameScore("Bob Rossi", "Robert Rossi")).toBe(1);
  });

  it("searches both forms of a nickname", () => {
    expect(alternateFirstName("Bob")).toBe("robert");
    expect(alternateFirstName("robert")).toBe("bob");
    expect(alternateFirstName("jane")).toBeNull();
    expect(
      buildFounderQueries({ ...lead, fullName: "Bill Roe", firstName: "Bill", lastName: "Roe" })[0],
    ).toEqual({
      kind: "name_company_profile",
      query: 'site:linkedin.com/in ("bill roe" OR "william roe") "Acme CFO Partners"',
    });
  });

  it("matches a company by a distinctive word or the domain root, not by industry words", () => {
    expect(companyMatch(lead.companyName, lead.companyDomain, "Owner at ACME Partners")).toBe(true);
    expect(companyMatch(lead.companyName, lead.companyDomain, "acmecfo.com")).toBe(true);
    expect(companyMatch(lead.companyName, null, "CFO Partners of Ohio")).toBe(false);
    expect(companyMatch("CPA Services", null, "Partner at CPA Services")).toBe(true);
    // Most distinctive words must be present: "Blue Oak" is not "Blue Ridge".
    expect(companyMatch("Blue Oak Group", null, "Blue Ridge Group, LLC")).toBe(false);
    expect(companyMatch("Blue Oak Group", null, "CEO, Blue Oak Group, Inc.")).toBe(true);
  });

  it("finds founder role words, including co-founder spelled with a hyphen", () => {
    expect(hasFounderRole("Co-Founder & CFO")).toBe(true);
    expect(hasFounderRole("Managing Partner")).toBe(true);
    expect(hasFounderRole("Senior Analyst")).toBe(false);
  });

  it("splits a LinkedIn title into name and headline", () => {
    expect(parseLinkedInTitle("Bob Smith - Owner - Smith CPA | LinkedIn")).toEqual({
      name: "Bob Smith",
      rest: "Owner - Smith CPA",
    });
    expect(parseLinkedInTitle(null)).toEqual({ name: null, rest: "" });
  });

  it("accepts only with a company match and S >= 0.75", () => {
    expect(decide(1, 1, 1)).toEqual({ score: 1, decision: "accept" });
    expect(decide(1, 1, 0)).toEqual({ score: 0.8, decision: "accept" });
    expect(decide(0, 1, 1)).toEqual({ score: 0.55, decision: "review" });
    expect(decide(1, 0, 1)).toEqual({ score: 0.65, decision: "reject" });
  });
});

describe("rankFounderResults", () => {
  it("confirms the current link and lists other founders at the company for review", () => {
    const out = rankFounderResults(lead, [
      {
        kind: "name_company_profile",
        results: [profile("janedoe", "Jane Doe - Founder - Acme CFO Partners | LinkedIn")],
      },
      {
        kind: "company_profiles",
        results: [
          profile("janedoe", "Jane Doe - Founder - Acme CFO Partners | LinkedIn"),
          profile("john-roe", "John Roe - Co-Founder - Acme CFO | LinkedIn"),
          profile("ann-lee", "Ann Lee - Analyst | LinkedIn", "Works at Acme CFO Partners"),
        ],
      },
    ]);
    expect(out.verdict).toBe("current_link_confirmed");
    expect(out.candidates.map((c) => [c.url, c.decision, c.foundBy])).toEqual([
      [
        "https://www.linkedin.com/in/janedoe",
        "accept",
        ["name_company_profile", "company_profiles"],
      ],
      ["https://www.linkedin.com/in/john-roe", "review", ["company_profiles"]],
    ]);
  });

  it("does not count a surname that equals the company word as a company match", () => {
    const baker = {
      ...lead,
      fullName: "Sam Baker",
      companyName: "Baker Tax",
      companyDomain: "bakertax.example",
    };
    const out = rankFounderResults(baker, [
      {
        kind: "company_profiles",
        results: [profile("kate-baker", "Kate Baker - Teacher - Lincoln High | LinkedIn")],
      },
    ]);
    expect(out).toEqual({ verdict: "not_found", candidates: [], webSources: [] });
    // The snippet repeating the name is not company evidence either.
    const echoed = rankFounderResults(baker, [
      {
        kind: "company_profiles",
        results: [profile("sam-baker-1", "Sam Baker | LinkedIn", "Sam Baker on LinkedIn")],
      },
    ]);
    expect(echoed.verdict).toBe("not_found");
  });

  it("keeps a review over a later higher-scoring reject for the same profile", () => {
    const out = rankFounderResults(lead, [
      {
        kind: "company_profiles",
        results: [profile("x-y", "Xavier Young - Owner - Acme | LinkedIn")],
      },
      {
        kind: "name_company_profile",
        results: [profile("x-y", "Jane Doe - Teacher - Lincoln High | LinkedIn")],
      },
    ]);
    expect(out.candidates.map((c) => c.decision)).toEqual(["review"]);
  });

  it("suggests a different accepted profile and keeps company web pages as sources", () => {
    const out = rankFounderResults(lead, [
      {
        kind: "company_profiles",
        results: [profile("jane-doe-cpa", "Jane Doe, CPA - Owner - Acme CFO Partners | LinkedIn")],
      },
      {
        kind: "company_founder_web",
        results: [
          {
            link: "https://acmecfo.com/team",
            title: "Our team | Acme CFO Partners",
            description: null,
          },
          { link: "https://other.example/x", title: "Unrelated", description: null },
          {
            link: "https://www.linkedin.com/company/acme",
            title: "Acme CFO Partners",
            description: null,
          },
          {
            link: "https://www.google.com/goto?url=abc",
            title: "Jane Doe - Acme CFO Partners",
            description: null,
            source: "LinkedIn · Jane Doe",
          },
          {
            link: "https://www.google.com/goto?url=def",
            title: "Acme CFO Partners blog",
            description: null,
          },
        ],
      },
    ]);
    expect(out.verdict).toBe("new_profile_suggested");
    expect(out.webSources.map((w) => w.link)).toEqual(["https://acmecfo.com/team"]);
  });

  it("returns needs_review when only unsure results remain", () => {
    const out = rankFounderResults(lead, [
      {
        kind: "company_profiles",
        results: [profile("x-y", "Xavier Young - Owner - Acme | LinkedIn")],
      },
    ]);
    expect(out.verdict).toBe("needs_review");
  });
});
