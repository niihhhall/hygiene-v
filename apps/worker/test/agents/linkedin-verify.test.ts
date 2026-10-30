import { describe, expect, it } from "vitest";
import type { LinkedInProfile } from "@hygiene/shared";
import {
  decideVerification,
  matchProfile,
  verifySummaryMessage,
} from "../../src/agents/linkedin-verify.agent";

const lead = { fullName: "Robert Example", companyName: "Example Ledger CPA", companyDomain: null };
const profile = (over: Partial<LinkedInProfile> = {}): LinkedInProfile => ({
  fullName: "Bob Example",
  currentTitle: "Founder",
  currentCompany: "Example Ledger CPA",
  location: null,
  profileUrl: null,
  publicIdentifier: null,
  intentSignals: [],
  ...over,
});

describe("matchProfile", () => {
  it("matches a nickname and the firm in the current job", () => {
    expect(matchProfile(lead, profile())).toBe("match");
  });

  it("counts the firm named in the About text", () => {
    const p = profile({
      currentCompany: "Another Employer",
      intentSignals: [{ type: "about", text: "Founder of Example Ledger CPA since 2015." }],
    });
    expect(matchProfile(lead, p)).toBe("match");
  });

  it("flags a different person or a different firm", () => {
    expect(matchProfile(lead, profile({ fullName: "Someone Else" }))).toBe("name_mismatch");
    expect(matchProfile(lead, profile({ currentCompany: "Unrelated Bakery" }))).toBe(
      "company_mismatch",
    );
  });
});

describe("decideVerification", () => {
  it("makes a matching live profile linkedin_live", () => {
    expect(decideVerification("linkedin_live", "match", false)).toMatchObject({
      outcome: "live",
      status: "linkedin_live",
    });
  });

  it("sends a live profile that does not match to review, never to the queue", () => {
    expect(decideVerification("linkedin_live", "company_mismatch", false)).toMatchObject({
      outcome: "review",
      status: "linkedin_unknown",
    });
  });

  it("stores not found as it is", () => {
    expect(decideVerification("linkedin_not_found", null, false).status).toBe("linkedin_not_found");
  });

  it("retries an unreadable profile once, then sends it to review", () => {
    expect(decideVerification("linkedin_unknown", null, false)).toMatchObject({
      outcome: "retry",
      status: null,
    });
    expect(decideVerification("linkedin_unknown", null, true)).toMatchObject({
      outcome: "review",
      status: "linkedin_unknown",
    });
  });
});

describe("verifySummaryMessage", () => {
  it("names the leads to review", () => {
    const text = verifySummaryMessage(
      "2026-10-31",
      { checked: 3, live: 1, review: 1, notFound: 1, retry: 0 },
      ["Test Lead 2"],
      true,
    );
    expect(text).toBe(
      "LinkedIn check 2026-10-31: 3 checked, 1 live, 1 for your review, 1 not found. Review in Airtable: Test Lead 2.",
    );
  });

  it("says when nothing is left to check", () => {
    expect(
      verifySummaryMessage(
        "2026-10-31",
        { checked: 0, live: 0, review: 0, notFound: 0, retry: 0 },
        [],
        false,
      ),
    ).toBe("[DRY RUN] LinkedIn check 2026-10-31: no unchecked leads left.");
  });
});
