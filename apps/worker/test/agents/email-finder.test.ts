import { describe, expect, it } from "vitest";
import {
  finderCandidateDrafts,
  rejectFinderEmail,
  resolveWithFinders,
} from "../../src/agents/email-finder.agent";
import type { FinderLookup } from "../../src/services/email-finders.service";

const lead = {
  emailDomain: "acme.example",
  companyDomain: "acme.example",
  emailMasked: true,
  emailFirstInitial: "j",
};
const found = (
  email: string,
  provider: "prospeo" | "hunter" = "prospeo",
  verified = true,
): FinderLookup => ({
  kind: "found",
  provider,
  email,
  verified,
  score: provider === "hunter" ? 92 : null,
  acceptAll: null,
  fromCache: false,
  publicSources: null,
});
const cand = (candidateEmail: string, verificationStatus: string) => ({
  candidateEmail,
  verificationStatus,
  isRoleAddress: false,
});

describe("rejectFinderEmail", () => {
  it("accepts only the lead's domain, the masked initial and a personal address", () => {
    expect(rejectFinderEmail("jane@acme.example", lead)).toBeNull();
    expect(rejectFinderEmail("jane@other.example", lead)).toBe("different domain");
    expect(rejectFinderEmail("bob@acme.example", lead)).toBe(
      "does not start with the masked first initial",
    );
    expect(rejectFinderEmail("info@acme.example", { ...lead, emailFirstInitial: "i" })).toBe(
      "role address",
    );
    expect(rejectFinderEmail("nope", lead)).toBe("not an email address");
  });
});

describe("resolveWithFinders", () => {
  it("breaks a tie between safe addresses when a finder names one of them", () => {
    const out = resolveWithFinders(
      lead,
      "multiple_valid_manual_review",
      [cand("jane@acme.example", "safe"), cand("jdoe@acme.example", "safe")],
      [found("jdoe@acme.example"), found("jdoe@acme.example", "hunter")],
    );
    expect(out).toEqual({
      action: "tie_break",
      email: "jdoe@acme.example",
      providers: ["prospeo", "hunter"],
    });
  });

  it("settles nothing when finders name different safe addresses or none of them", () => {
    const safe = [cand("jane@acme.example", "safe"), cand("jdoe@acme.example", "safe")];
    expect(
      resolveWithFinders(lead, "multiple_valid_manual_review", safe, [
        found("jane@acme.example"),
        found("jdoe@acme.example", "hunter"),
      ]).action,
    ).toBe("none");
    expect(
      resolveWithFinders(lead, "multiple_valid_manual_review", safe, [found("j.doe@acme.example")])
        .action,
    ).toBe("none");
  });

  it("only suggests on a catch-all domain, preferring the address both finders agree on", () => {
    const out = resolveWithFinders(
      lead,
      "catch_all_manual_review",
      [],
      [
        found("jane@acme.example", "prospeo", false),
        found("jdoe@acme.example", "prospeo"),
        found("jdoe@acme.example", "hunter"),
      ],
    );
    expect(out).toMatchObject({ action: "suggest", email: "jdoe@acme.example" });
    expect(out.action === "suggest" && out.note).toContain("not promoted");
  });

  it("adds new addresses for no_valid_email but never one a checker already rejected", () => {
    const rejected = [cand("jane@acme.example", "invalid")];
    expect(
      resolveWithFinders(lead, "no_valid_email", rejected, [found("jane@acme.example")]).action,
    ).toBe("none");
    const out = resolveWithFinders(lead, "no_valid_email", rejected, [
      found("j.doe@acme.example"),
      found("j.doe@acme.example", "hunter"),
    ]);
    expect(out.action === "add_candidates" && out.found.map((f) => f.email)).toEqual([
      "j.doe@acme.example",
    ]);
  });

  it("explains why finder results were not usable", () => {
    expect(
      resolveWithFinders(
        lead,
        "no_valid_email",
        [],
        [
          found("jane@other.example"),
          { kind: "not_found", provider: "hunter", reason: "no email" },
        ],
      ),
    ).toEqual({
      action: "none",
      note: "email finders gave no usable address (prospeo: different domain)",
    });
    expect(resolveWithFinders(lead, "no_valid_email", [], [])).toEqual({
      action: "none",
      note: "email finders found no address",
    });
  });
});

describe("finderCandidateDrafts", () => {
  it("makes pending candidates with the finder as source", () => {
    expect(finderCandidateDrafts([found("jane@acme.example") as never])).toEqual([
      {
        candidateEmail: "jane@acme.example",
        pattern: null,
        source: "prospeo",
        confidenceScore: 80,
        isRoleAddress: false,
      },
    ]);
  });
});
