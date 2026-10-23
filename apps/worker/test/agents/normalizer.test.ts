import { CsvLeadRowSchema, CSV_COLUMNS, type NormalizedLead } from "@hygiene/shared";
import { describe, expect, it } from "vitest";
import {
  deduplicate,
  normalizeCountry,
  normalizeDomain,
  normalizeLead,
  normalizeLinkedInUrl,
  normalizeName,
  stripNameSuffixes,
} from "../../src/agents/normalizer.agent";

function csvRow(over: Partial<Record<(typeof CSV_COLUMNS)[number], string>> = {}) {
  const base = Object.fromEntries(CSV_COLUMNS.map((c) => [c, ""]));
  return CsvLeadRowSchema.parse({
    ...base,
    lead_id: "L-1",
    full_name: "Jane Doe",
    first_name: "Jane",
    last_name: "Doe",
    email_raw: "j****@acme.com",
    linkedin_url: "https://www.linkedin.com/in/janedoe",
    company_domain: "acme.com",
    country: "US",
    ...over,
  });
}

describe("normalizeDomain", () => {
  it.each([
    ["https://www.Acme.com/about?x=1", "acme.com"],
    ["http://acme.com:8080/", "acme.com"],
    ["www.acme.co.uk/", "acme.co.uk"],
    ["ACME.COM.", "acme.com"],
    ["  sub.acme.io  ", "sub.acme.io"],
    ["jane@acme.com", "acme.com"],
    ["www2.acme.com", "acme.com"],
  ])("%j → %j", (input, expected) => {
    expect(normalizeDomain(input)).toBe(expected);
  });

  it.each(["", "   ", "not a domain", "localhost", "acme", "http://", "-acme.com"])(
    "rejects %j",
    (input) => {
      expect(normalizeDomain(input)).toBeNull();
    },
  );
});

describe("normalizeLinkedInUrl", () => {
  it.each([
    ["https://www.linkedin.com/in/janedoe", "janedoe"],
    ["http://linkedin.com/in/JaneDoe/", "janedoe"],
    ["linkedin.com/in/jane-doe-cpa-12345", "jane-doe-cpa-12345"],
    ["https://uk.linkedin.com/in/janedoe/details/experience/", "janedoe"],
    ["https://www.linkedin.com/in/janedoe?originalSubdomain=us", "janedoe"],
    ["https://m.linkedin.com/in/jane_doe#about", "jane_doe"],
  ])("%j → slug %j", (input, slug) => {
    expect(normalizeLinkedInUrl(input)).toEqual({
      url: `https://www.linkedin.com/in/${slug}`,
      slug,
    });
  });

  it("decodes and re-encodes non-ASCII slugs", () => {
    expect(normalizeLinkedInUrl("https://www.linkedin.com/in/jos%C3%A9-p%C3%A9rez")).toEqual({
      slug: "josé-pérez",
      url: "https://www.linkedin.com/in/jos%C3%A9-p%C3%A9rez",
    });
  });

  it("accepts emoji and symbols, which LinkedIn allows in custom URLs", () => {
    expect(normalizeLinkedInUrl("https://www.linkedin.com/in/jane-doe-💵⚖-cfo®-12ab")?.slug).toBe(
      "jane-doe-💵⚖-cfo®-12ab",
    );
  });

  it.each([
    "https://www.linkedin.com/company/acme",
    "https://www.linkedin.com/pub/jane-doe/1/2/3",
    "https://notlinkedin.com/in/janedoe",
    "https://www.linkedin.com/in/",
    "https://www.linkedin.com/in/ab",
    "https://www.linkedin.com/in/%E0%A4%A",
    "",
  ])("rejects %j", (input) => {
    expect(normalizeLinkedInUrl(input)).toBeNull();
  });
});

describe("names", () => {
  it.each([
    ["Jane Doe, CPA", "Jane Doe"],
    ["Jane Doe, CPA, MBA", "Jane Doe"],
    ["Jane Doe CPA", "Jane Doe"],
    ["John Smith Jr.", "John Smith"],
    ['"Jane"', "Jane"],
    ["CPA", "CPA"],
  ])("stripNameSuffixes(%j) → %j", (input, expected) => {
    expect(stripNameSuffixes(input)).toBe(expected);
  });

  it("derives first/middle/last from full_name when missing", () => {
    expect(
      normalizeName({
        full_name: "Mary Ann  Smith, CPA",
        first_name: null,
        middle_name: null,
        last_name: null,
      }),
    ).toEqual({
      full: "Mary Ann Smith",
      first: "Mary",
      middle: "Ann",
      last: "Smith",
    });
  });

  it("strips credentials from last_name and composes full_name", () => {
    expect(
      normalizeName({
        full_name: null,
        first_name: "Jane",
        middle_name: null,
        last_name: "Doe, CPA",
      }),
    ).toEqual({
      full: "Jane Doe",
      first: "Jane",
      middle: null,
      last: "Doe",
    });
  });
});

describe("normalizeCountry", () => {
  it.each([
    ["United States", "US"],
    ["U.S.A.", "US"],
    ["usa", "US"],
    ["United Kingdom", "GB"],
    ["Canada", "CA"],
  ])("%j → %j", (input, code) => {
    expect(normalizeCountry(input)).toEqual({ code, mapped: true });
  });

  it("keeps unmapped values uppercase and flags them", () => {
    expect(normalizeCountry("Atlantis")).toEqual({ code: "ATLANTIS", mapped: false });
  });
});

describe("normalizeLead", () => {
  it("normalizes a masked-email lead", () => {
    const out = normalizeLead(
      csvRow({
        email_raw: " J****@Acme.COM ",
        country: "United States",
        company_domain: "https://www.acme.com/",
      }),
    );
    expect(out).toMatchObject({
      email_raw: "j****@acme.com",
      email_masked: true,
      email_domain: "acme.com",
      email_local_masked: "j****",
      email_first_initial: "j",
      email_status: "masked_needs_verification",
      linkedin_status: "present_needs_existence_check",
      company_domain: "acme.com",
      country: "US",
      notes: null,
    });
  });

  it("marks a full email as full_needs_verification", () => {
    const out = normalizeLead(csvRow({ email_raw: "Jane.Doe@Acme.com" }));
    expect(out).toMatchObject({
      email_raw: "jane.doe@acme.com",
      email_masked: false,
      email_first_initial: "j",
      email_status: "full_needs_verification",
    });
  });

  it("marks a missing email and missing LinkedIn", () => {
    const out = normalizeLead(csvRow({ email_raw: "", linkedin_url: "" }));
    expect(out).toMatchObject({
      email_status: "missing",
      email_raw: null,
      linkedin_status: "missing",
      linkedin_url: null,
    });
  });

  it("nulls an invalid LinkedIn URL and explains why in notes", () => {
    const out = normalizeLead(csvRow({ linkedin_url: "https://www.linkedin.com/company/acme" }));
    expect(out.linkedin_url).toBeNull();
    expect(out.linkedin_status).toBe("missing");
    expect(out.notes).toContain("linkedin_url");
  });

  it("uses the email's own initial for masked emails whose initial matches the last name", () => {
    const out = normalizeLead(
      csvRow({
        first_name: "Dan",
        last_name: "Reed",
        full_name: "Dan Reed",
        email_raw: "r****@reedcpa.com",
      }),
    );
    expect(out.email_first_initial).toBe("r");
  });

  it("falls back to company_website when company_domain is missing", () => {
    expect(
      normalizeLead(csvRow({ company_domain: "", company_website: "https://www.acmecfo.com/team" }))
        .company_domain,
    ).toBe("acmecfo.com");
  });

  it("appends normalization notes to existing CSV notes", () => {
    const out = normalizeLead(csvRow({ notes: "imported from list A", country: "Atlantis" }));
    expect(out.notes).toBe('imported from list A; country "ATLANTIS" not mapped to an ISO code');
  });

  it("lowercases campaign_status", () => {
    expect(normalizeLead(csvRow({ campaign_status: "Hot_Lead" })).campaign_status).toBe("hot_lead");
  });

  it("is idempotent: normalizing normalized values changes nothing", () => {
    const once = normalizeLead(
      csvRow({
        company_domain: "https://www.acme.com",
        linkedin_url: "linkedin.com/in/JaneDoe/",
        email_raw: "J****@ACME.com",
      }),
    );
    const again = normalizeLead(
      csvRow({
        company_domain: once.company_domain ?? "",
        linkedin_url: once.linkedin_url ?? "",
        email_raw: once.email_raw ?? "",
        full_name: once.full_name ?? "",
        first_name: once.first_name ?? "",
        last_name: once.last_name ?? "",
      }),
    );
    expect(again).toEqual(once);
  });
});

describe("deduplicate", () => {
  const base = normalizeLead(csvRow());
  const lead = (over: Partial<NormalizedLead>): NormalizedLead => ({ ...base, ...over });

  it("keeps the first occurrence and reports later ones by the first matching key", () => {
    const a = lead({
      lead_id: "A",
      linkedin_url: "https://www.linkedin.com/in/a",
      email_domain: "a.com",
      full_name: "Ann One",
    });
    const sameId = lead({
      lead_id: "A",
      linkedin_url: "https://www.linkedin.com/in/other",
      email_domain: "x.com",
      full_name: "X",
    });
    const sameLinkedIn = lead({
      lead_id: "B",
      linkedin_url: "https://www.linkedin.com/in/a",
      email_domain: "b.com",
      full_name: "Bee",
    });
    const sameDomainName = lead({
      lead_id: "C",
      linkedin_url: null,
      email_domain: "a.com",
      full_name: "ann  ONE",
    });
    const distinct = lead({
      lead_id: "D",
      linkedin_url: "https://www.linkedin.com/in/d",
      email_domain: "d.com",
      full_name: "Dee",
    });

    const { unique, duplicates } = deduplicate([a, sameId, sameLinkedIn, sameDomainName, distinct]);
    expect(unique.map((u) => u.lead_id)).toEqual(["A", "D"]);
    expect(duplicates).toEqual([
      { leadId: "A", duplicateOf: "A", matchedOn: "lead_id" },
      { leadId: "B", duplicateOf: "A", matchedOn: "linkedin_url" },
      { leadId: "C", duplicateOf: "A", matchedOn: "email_domain_and_name" },
    ]);
  });

  it("does not match on null keys", () => {
    const x = lead({ lead_id: "X", linkedin_url: null, email_domain: null });
    const y = lead({ lead_id: "Y", linkedin_url: null, email_domain: null });
    expect(deduplicate([x, y]).unique).toHaveLength(2);
  });
});
