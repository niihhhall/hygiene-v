import { describe, expect, it } from "vitest";
import {
  asciiNamePart,
  reconstructEmails,
  type ReconstructionInput,
} from "../../src/agents/email-reconstruction.agent";

const base: ReconstructionInput = {
  firstName: "Jane",
  lastName: "Doe",
  emailRaw: "j****@acme.com",
  emailMasked: true,
  emailDomain: "acme.com",
  emailFirstInitial: "j",
  companyDomain: "acme.com",
};

const emails = (input: Partial<ReconstructionInput>) =>
  reconstructEmails({ ...base, ...input }).candidates.map((c) => c.candidateEmail);

describe("asciiNamePart", () => {
  it.each([
    ["José", "jose"],
    ["O'Neil", "oneil"],
    ["Smith-Jones", "smithjones"],
    ["  Ann  ", "ann"],
    ["Zoë", "zoe"],
    ["123", null],
    [null, null],
  ])("%j → %j", (input, expected) => {
    expect(asciiNamePart(input)).toBe(expected);
  });
});

describe("reconstructEmails — patterns", () => {
  it("generates every first-initial pattern, most likely first, with pattern and source", () => {
    const { candidates } = reconstructEmails({ ...base, emailFirstInitial: null });
    expect(candidates.map((c) => [c.pattern, c.candidateEmail, c.confidenceScore])).toEqual([
      ["first", "jane@acme.com", 80],
      ["first.last", "jane.doe@acme.com", 70],
      ["flast", "jdoe@acme.com", 65],
      ["firstlast", "janedoe@acme.com", 50],
      ["first_last", "jane_doe@acme.com", 30],
      ["last", "doe@acme.com", 25],
      ["lastfirst", "doejane@acme.com", 20],
    ]);
    expect(candidates.every((c) => c.source === "pattern" && !c.isRoleAddress)).toBe(true);
  });

  it("keeps only candidates starting with the masked first initial", () => {
    expect(emails({})).toEqual([
      "jane@acme.com",
      "jane.doe@acme.com",
      "jdoe@acme.com",
      "janedoe@acme.com",
      "jane_doe@acme.com",
    ]);
  });

  it("keeps last-name patterns when the masked initial is the last name's initial", () => {
    expect(emails({ firstName: "Dan", lastName: "Reed", emailFirstInitial: "r" })).toEqual([
      "reed@acme.com",
      "reeddan@acme.com",
    ]);
  });

  it("removes duplicate addresses produced by different patterns", () => {
    const out = emails({ firstName: "Lee", lastName: "Lee", emailFirstInitial: "l" });
    expect(new Set(out).size).toBe(out.length);
    expect(out).toContain("lee@acme.com");
  });

  it("strips diacritics and punctuation from names", () => {
    expect(emails({ firstName: "José", lastName: "O'Neil" })).toContain("jose.oneil@acme.com");
  });
});

describe("reconstructEmails — domains", () => {
  it("uses the masked email's domain first and the company domain second with lower confidence", () => {
    const { candidates } = reconstructEmails({ ...base, companyDomain: "acmecfo.com" });
    const primary = candidates.find((c) => c.candidateEmail === "jane@acme.com");
    const secondary = candidates.find((c) => c.candidateEmail === "jane@acmecfo.com");
    expect(primary?.confidenceScore).toBe(80);
    expect(secondary?.confidenceScore).toBe(48);
    expect(candidates.indexOf(primary!)).toBeLessThan(candidates.indexOf(secondary!));
  });

  it("falls back to the company domain at full confidence when there is no email domain", () => {
    const { candidates } = reconstructEmails({
      ...base,
      emailRaw: null,
      emailDomain: null,
      emailFirstInitial: null,
      companyDomain: "acmecfo.com",
    });
    expect(candidates[0]).toMatchObject({
      candidateEmail: "jane@acmecfo.com",
      confidenceScore: 80,
    });
  });

  it("returns nothing with a warning when there is no domain at all", () => {
    expect(reconstructEmails({ ...base, emailDomain: null, companyDomain: null })).toEqual({
      candidates: [],
      warnings: ["no email or company domain"],
    });
  });
});

describe("reconstructEmails — edge cases", () => {
  it("uses a supplied full email as the single candidate", () => {
    expect(
      reconstructEmails({ ...base, emailRaw: "Jane.Doe@Acme.com", emailMasked: false }).candidates,
    ).toEqual([
      {
        candidateEmail: "jane.doe@acme.com",
        pattern: null,
        source: "manual",
        confidenceScore: 90,
        isRoleAddress: false,
      },
    ]);
  });

  it("flags a supplied role address so it can never be promoted", () => {
    const out = reconstructEmails({ ...base, emailRaw: "info@acme.com", emailMasked: false });
    expect(out.candidates[0]?.isRoleAddress).toBe(true);
    expect(out.warnings[0]).toMatch(/role address/);
  });

  it("generates only first@ when there is no last name", () => {
    const out = reconstructEmails({ ...base, lastName: null });
    expect(out.candidates.map((c) => c.candidateEmail)).toEqual(["jane@acme.com"]);
    expect(out.warnings).toEqual(["no last name, so only the first-name pattern can be generated"]);
  });

  it("returns nothing without a usable first name", () => {
    expect(reconstructEmails({ ...base, firstName: "  " }).candidates).toEqual([]);
  });

  it("explains when the masked initial matches neither name", () => {
    const out = reconstructEmails({ ...base, emailFirstInitial: "x" });
    expect(out.candidates).toEqual([]);
    expect(out.warnings).toContain(
      'masked initial "x" matches neither the first nor the last name',
    );
  });
});
