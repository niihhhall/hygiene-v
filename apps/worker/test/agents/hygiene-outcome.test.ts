import { describe, expect, it } from "vitest";
import { decideNextAction, type HygieneOutcomeInput } from "../../src/agents/hygiene-outcome.agent";
import { scoreLead } from "../../src/agents/lead-scoring.agent";

const base: HygieneOutcomeInput = {
  campaignStatus: "no_reply",
  linkedinStatus: "linkedin_live",
  emailStatus: "verified",
  candidateStatuses: ["safe", "invalid"],
};
const decide = (over: Partial<HygieneOutcomeInput>) =>
  decideNextAction({ ...base, ...over }).nextAction;

describe("decideNextAction (spec §6.5)", () => {
  it("ready_for_phase_2 needs a verified email AND a live LinkedIn", () => {
    expect(decide({})).toBe("ready_for_phase_2");
    expect(decide({ linkedinStatus: "missing" })).toBe("manual_review");
    expect(decide({ linkedinStatus: "linkedin_error" })).toBe("manual_review");
  });

  it("excludes not_interested before anything else", () => {
    expect(decide({ campaignStatus: "not_interested" })).toBe("exclude");
    expect(
      decide({ campaignStatus: "not_interested", emailStatus: "multiple_valid_manual_review" }),
    ).toBe("exclude");
  });

  it.each<[Partial<HygieneOutcomeInput>, string]>([
    [{ emailStatus: "multiple_valid_manual_review" }, "more than one verified address"],
    [{ emailStatus: "catch_all_manual_review" }, "catch-all domain; address cannot be confirmed"],
    [{ campaignStatus: "email_changed" }, "prior campaign reported the email changed"],
    [{ linkedinStatus: "linkedin_not_found" }, "LinkedIn profile not found"],
  ])("sends %j to manual_review", (over, rule) => {
    expect(decideNextAction({ ...base, ...over })).toEqual({ nextAction: "manual_review", rule });
  });

  it("no_valid_email only when every check was conclusive", () => {
    expect(
      decide({ emailStatus: "no_valid_email", candidateStatuses: ["invalid", "invalid"] }),
    ).toBe("no_valid_email");
    expect(decide({ emailStatus: "no_valid_email", candidateStatuses: [] })).toBe("no_valid_email");
    expect(
      decide({ emailStatus: "no_valid_email", candidateStatuses: ["invalid", "unknown"] }),
    ).toBe("needs_enrichment");
    expect(decide({ emailStatus: "no_valid_email", candidateStatuses: ["risky"] })).toBe(
      "needs_enrichment",
    );
  });

  it("needs_enrichment for deferred verification or unknown LinkedIn", () => {
    expect(decide({ emailStatus: "verification_deferred" })).toBe("needs_enrichment");
    expect(decide({ linkedinStatus: "linkedin_unknown" })).toBe("needs_enrichment");
  });

  it("puts a not_found LinkedIn ahead of an invalid email (a human should look)", () => {
    expect(
      decide({
        linkedinStatus: "linkedin_not_found",
        emailStatus: "no_valid_email",
        candidateStatuses: ["invalid"],
      }),
    ).toBe("manual_review");
  });
});

describe("lead scoring placeholder", () => {
  it("produces no score in Phase 1", () => {
    expect(scoreLead()).toEqual({
      fitScore: null,
      intentScore: null,
      totalScore: null,
      tier: null,
    });
  });
});
