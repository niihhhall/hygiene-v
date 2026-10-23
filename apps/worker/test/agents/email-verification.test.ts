import type {
  CandidateDraft,
  VerificationVerdict,
  VerifierName,
  VerifierOutcome,
  UnavailableReason,
} from "@hygiene/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  LEARNED_ORDER_NOTE,
  isPromotable,
  learnedPatternOrder,
  verifyLeadEmails,
} from "../../src/agents/email-verification.agent";
import { MemoryRepository } from "../../src/db/memory-repository";
import type { LeadRow } from "../../src/db/schema";
import { noopLogger } from "../../src/lib/logger";
import type { EmailVerifier } from "../../src/services/email-verifiers.service";
import type { CallContext } from "../../src/services/provider-client";
import { VerificationChain, penaltyFor } from "../../src/services/verification-chain.service";
import { FakeClock } from "../helpers/fake-clock";
import { normalizedLead } from "../helpers/fixtures";

type Script = Record<string, VerificationVerdict | { unavailable: UnavailableReason }>;

/** Fake verifier answering from a script; records calls and charges 1 credit per verdict. */
class ScriptedVerifier implements EmailVerifier {
  readonly calls: string[] = [];
  constructor(
    readonly name: VerifierName,
    private readonly script: Script,
    private readonly repo: MemoryRepository,
    private readonly fallback: VerificationVerdict | { unavailable: UnavailableReason } = "invalid",
  ) {}
  async verify(email: string, ctx: CallContext): Promise<VerifierOutcome> {
    this.calls.push(email);
    const answer = this.script[email] ?? this.fallback;
    if (typeof answer === "object")
      return { kind: "unavailable", provider: this.name, reason: answer.unavailable };
    const provider = ctx.mode === "live" ? this.name : `${this.name}:dry_run`;
    await this.repo.insertProviderResponse({
      leadId: null,
      provider,
      endpoint: "/v",
      requestHash: email,
      requestPayload: {},
      responsePayload: { answer },
      statusCode: 200,
      success: true,
      creditsUsed: 1,
      durationMs: 1,
    });
    return {
      kind: "verdict",
      provider: this.name,
      status: answer,
      creditsUsed: 1,
      raw: { answer },
    };
  }
}

const draft = (
  email: string,
  pattern: CandidateDraft["pattern"],
  confidence: number,
  over: Partial<CandidateDraft> = {},
): CandidateDraft => ({
  candidateEmail: email,
  pattern,
  source: "pattern",
  confidenceScore: confidence,
  isRoleAddress: false,
  ...over,
});

const JANE = [
  draft("jane@acme.com", "first", 80),
  draft("jane.doe@acme.com", "first.last", 70),
  draft("jdoe@acme.com", "flast", 65),
  draft("janedoe@acme.com", "firstlast", 50),
  draft("jane_doe@acme.com", "first_last", 30),
];

describe("verifyLeadEmails", () => {
  let repo: MemoryRepository;
  let clock: FakeClock;
  let lead: LeadRow;
  const ctx = (): CallContext => ({ repo, logger: noopLogger, mode: "test", clock });
  const chainOf = (verifiers: EmailVerifier[], budget = 500) =>
    new VerificationChain(verifiers, repo, {
      creditBudget: budget,
      cooldownMinutes: 30,
      clock,
      logger: noopLogger,
    });

  beforeEach(async () => {
    clock = new FakeClock(Date.UTC(2026, 9, 23));
    repo = new MemoryRepository(() => new Date(clock.now()));
    lead = (await repo.upsertLead(normalizedLead())).lead;
  });

  async function run(
    verifiers: EmailVerifier[],
    drafts: CandidateDraft[],
    options: Parameters<typeof verifyLeadEmails>[2] = { mode: "exhaustive" },
    budget?: number,
  ) {
    await repo.upsertCandidates(lead.id, drafts);
    return verifyLeadEmails(
      lead,
      { repo, chain: chainOf(verifiers, budget), ctx: ctx(), clock },
      options,
    );
  }

  describe("promotion rule (exhaustive)", () => {
    it("promotes exactly one safe candidate and selects it", async () => {
      const v = new ScriptedVerifier("bouncer", { "jane.doe@acme.com": "safe" }, repo);
      const out = await run([v], JANE);
      expect(out).toMatchObject({
        emailStatus: "verified",
        verifiedEmail: "jane.doe@acme.com",
        checked: 5,
        creditsUsed: 5,
        notes: [],
      });
      expect(v.calls).toHaveLength(5);
      expect(
        (await repo.listCandidates(lead.id))
          .filter((c) => c.isSelected)
          .map((c) => c.candidateEmail),
      ).toEqual(["jane.doe@acme.com"]);
    });

    it("refuses to choose between multiple safe candidates", async () => {
      const v = new ScriptedVerifier(
        "bouncer",
        { "jane@acme.com": "safe", "jdoe@acme.com": "safe" },
        repo,
      );
      const out = await run([v], JANE);
      expect(out).toMatchObject({
        emailStatus: "multiple_valid_manual_review",
        verifiedEmail: null,
        selectedCandidateId: null,
      });
    });

    it("never promotes a role address, even when it is the only safe one", async () => {
      const v = new ScriptedVerifier("bouncer", { "info@acme.com": "safe" }, repo);
      const out = await run(
        [v],
        [draft("info@acme.com", null, 90, { source: "manual", isRoleAddress: true })],
      );
      expect(out.emailStatus).toBe("no_valid_email");
      expect(out.notes).toContain("only a generic role address verified; not promoted");
    });

    it("never promotes an address that contradicts the masked first initial", async () => {
      const v = new ScriptedVerifier("bouncer", { "bob@acme.com": "safe" }, repo);
      const out = await run([v], [draft("bob@acme.com", null, 90, { source: "manual" })]);
      expect(out.emailStatus).toBe("no_valid_email");
    });

    it("reports no_valid_email when everything is invalid, risky or unknown", async () => {
      const v = new ScriptedVerifier(
        "bouncer",
        { "jane@acme.com": "risky", "jdoe@acme.com": "unknown" },
        repo,
      );
      expect((await run([v], JANE)).emailStatus).toBe("no_valid_email");
    });

    it("reports no_valid_email with a note when there are no candidates", async () => {
      const out = await run([new ScriptedVerifier("bouncer", {}, repo)], []);
      expect(out).toMatchObject({
        emailStatus: "no_valid_email",
        notes: ["no email candidates to verify"],
      });
    });
  });

  describe("credit discipline", () => {
    it("short-circuits a catch-all domain after the first catch_all verdict", async () => {
      const v = new ScriptedVerifier("bouncer", { "jane@acme.com": "catch_all" }, repo);
      const out = await run([v], JANE);
      expect(v.calls).toEqual(["jane@acme.com"]);
      expect(out).toMatchObject({ emailStatus: "catch_all_manual_review", creditsUsed: 1 });
      expect(Object.values(out.statuses).every((s) => s === "catch_all")).toBe(true);
    });

    it("does not re-verify candidates that already have a final status", async () => {
      const v = new ScriptedVerifier("bouncer", { "jane.doe@acme.com": "safe" }, repo);
      await run([v], JANE);
      const again = await verifyLeadEmails(
        lead,
        { repo, chain: chainOf([v]), ctx: ctx(), clock },
        { mode: "exhaustive" },
      );
      expect(v.calls).toHaveLength(5);
      expect(again).toMatchObject({
        emailStatus: "verified",
        verifiedEmail: "jane.doe@acme.com",
        checked: 0,
        creditsUsed: 0,
      });
    });

    it("reuses another lead's verdict for the same address without spending credits", async () => {
      const v = new ScriptedVerifier("bouncer", { "shared@acme.com": "safe" }, repo);
      await run([v], [draft("shared@acme.com", null, 90, { source: "manual" })]);
      const other = (
        await repo.upsertLead(normalizedLead({ lead_id: "L-2", email_first_initial: "s" }))
      ).lead;
      await repo.upsertCandidates(other.id, [
        draft("shared@acme.com", null, 90, { source: "manual" }),
      ]);
      const out = await verifyLeadEmails(
        other,
        { repo, chain: chainOf([v]), ctx: ctx(), clock },
        { mode: "exhaustive" },
      );
      expect(v.calls).toEqual(["shared@acme.com"]);
      expect(out).toMatchObject({ emailStatus: "verified", creditsUsed: 0 });
    });

    it("stops at the budget and defers the lead, leaving the rest pending", async () => {
      const v = new ScriptedVerifier("bouncer", {}, repo);
      const out = await run([v], JANE, { mode: "exhaustive" }, 2);
      expect(v.calls).toHaveLength(2);
      expect(out).toMatchObject({
        emailStatus: "verification_deferred",
        deferredReason: "budget_exhausted",
      });
      expect(Object.values(out.statuses).filter((s) => s === "pending")).toHaveLength(3);
    });

    it("does not promote a lone safe address when an exhaustive run stopped early", async () => {
      const v = new ScriptedVerifier("bouncer", { "jane.doe@acme.com": "safe" }, repo);
      const out = await run([v], JANE, { mode: "exhaustive" }, 2);
      expect(out).toMatchObject({
        emailStatus: "verification_deferred",
        verifiedEmail: null,
        selectedCandidateId: null,
      });
    });

    it("force re-verifies everything", async () => {
      const v = new ScriptedVerifier("bouncer", {}, repo);
      await run([v], JANE);
      await verifyLeadEmails(
        lead,
        { repo, chain: chainOf([v]), ctx: ctx(), clock },
        { mode: "exhaustive", force: true },
      );
      expect(v.calls).toHaveLength(10);
    });
  });

  describe("learned_order", () => {
    it("tries the learned pattern first and stops at the first safe address", async () => {
      const v = new ScriptedVerifier("bouncer", { "jdoe@acme.com": "safe" }, repo);
      const out = await run([v], JANE, {
        mode: "learned_order",
        patternOrder: [
          "flast",
          "first",
          "first.last",
          "firstlast",
          "first_last",
          "last",
          "lastfirst",
        ],
      });
      expect(v.calls).toEqual(["jdoe@acme.com"]);
      expect(out).toMatchObject({
        emailStatus: "verified",
        verifiedEmail: "jdoe@acme.com",
        stoppedEarly: true,
        creditsUsed: 1,
      });
      expect(out.notes).toContain(LEARNED_ORDER_NOTE);
    });

    it("keeps going until it finds a safe address", async () => {
      const v = new ScriptedVerifier("bouncer", { "jane.doe@acme.com": "safe" }, repo);
      const out = await run([v], JANE, {
        mode: "learned_order",
        patternOrder: [
          "first",
          "first.last",
          "flast",
          "firstlast",
          "first_last",
          "last",
          "lastfirst",
        ],
      });
      expect(v.calls).toEqual(["jane@acme.com", "jane.doe@acme.com"]);
      expect(out.verifiedEmail).toBe("jane.doe@acme.com");
    });

    it("checks a supplied (manual) address before any pattern", async () => {
      const v = new ScriptedVerifier("bouncer", { "jane.d@acme.com": "safe" }, repo);
      const out = await run(
        [v],
        [...JANE, draft("jane.d@acme.com", null, 40, { source: "manual" })],
        { mode: "learned_order", patternOrder: ["first"] },
      );
      expect(v.calls[0]).toBe("jane.d@acme.com");
      expect(out.verifiedEmail).toBe("jane.d@acme.com");
    });
  });

  describe("failover", () => {
    it.each<UnavailableReason>([
      "rate_limited",
      "server_error",
      "timeout",
      "auth",
      "out_of_credits",
    ])("moves to the next verifier when the first is unavailable (%s)", async (reason) => {
      const first = new ScriptedVerifier("bouncer", {}, repo, { unavailable: reason });
      const second = new ScriptedVerifier("emailable", { "jane@acme.com": "safe" }, repo);
      const out = await run([first, second], [JANE[0]!]);
      expect(out).toMatchObject({ emailStatus: "verified", verifiedEmail: "jane@acme.com" });
      expect((await repo.listCandidates(lead.id))[0]?.verificationProvider).toBe("emailable");
    });

    it("never re-asks another provider after a verdict", async () => {
      const first = new ScriptedVerifier("bouncer", { "jane@acme.com": "invalid" }, repo);
      const second = new ScriptedVerifier("emailable", { "jane@acme.com": "safe" }, repo);
      await run([first, second], [JANE[0]!]);
      expect(second.calls).toEqual([]);
    });

    it("benches a provider after auth/credit/rate/server failures and skips it until the cooldown ends", async () => {
      const first = new ScriptedVerifier("bouncer", {}, repo, { unavailable: "out_of_credits" });
      const second = new ScriptedVerifier("emailable", {}, repo);
      await run([first, second], JANE);
      expect(first.calls).toHaveLength(1);
      expect(second.calls).toHaveLength(5);
      expect((await repo.getProviderHealth("bouncer:dry_run"))?.state).toBe("exhausted");
    });

    it("does not bench a provider for a single timeout", async () => {
      const first = new ScriptedVerifier("bouncer", {}, repo, { unavailable: "timeout" });
      const second = new ScriptedVerifier("emailable", {}, repo);
      await run([first, second], JANE.slice(0, 2));
      expect(first.calls).toHaveLength(2);
      expect(await repo.getProviderHealth("bouncer:dry_run")).toBeNull();
    });

    it("defers the lead when every verifier is unavailable, without inventing a verdict", async () => {
      const a = new ScriptedVerifier("bouncer", {}, repo, { unavailable: "server_error" });
      const b = new ScriptedVerifier("emailable", {}, repo, { unavailable: "auth" });
      const out = await run([a, b], JANE);
      expect(out).toMatchObject({
        emailStatus: "verification_deferred",
        deferredReason: "all_providers_unavailable",
        checked: 0,
      });
      expect(Object.values(out.statuses).every((s) => s === "pending")).toBe(true);
    });

    it("brings a benched provider back after the cooldown and marks it available", async () => {
      await repo.setProviderHealth("bouncer:dry_run", {
        state: "cooling_down",
        cooldownUntil: new Date(clock.now() + 60_000),
      });
      const v = new ScriptedVerifier("bouncer", {}, repo);
      const chain = chainOf([v]);
      expect((await chain.verify("a@acme.com", ctx())).kind).toBe("all_unavailable");
      clock.advance(61_000);
      expect((await chain.verify("a@acme.com", ctx())).kind).toBe("verdict");
      expect((await repo.getProviderHealth("bouncer:dry_run"))?.state).toBe("available");
    });
  });
});

describe("learnedPatternOrder", () => {
  it("falls back to the prior order without data", () => {
    expect(learnedPatternOrder([])).toEqual([
      "first",
      "first.last",
      "flast",
      "firstlast",
      "first_last",
      "last",
      "lastfirst",
    ]);
  });

  it("promotes the pattern that calibration found safe most often", () => {
    const order = learnedPatternOrder([
      { pattern: "flast", status: "safe", count: 6 },
      { pattern: "flast", status: "invalid", count: 1 },
      { pattern: "first", status: "invalid", count: 7 },
      { pattern: "first.last", status: "safe", count: 1 },
      { pattern: "first.last", status: "invalid", count: 6 },
    ]);
    expect(order[0]).toBe("flast");
    expect(order.indexOf("first")).toBeGreaterThan(order.indexOf("first.last"));
  });

  it("ignores unknown results", () => {
    expect(learnedPatternOrder([{ pattern: "last", status: "unknown", count: 50 }])[0]).toBe(
      "first",
    );
  });
});

describe("isPromotable", () => {
  const lead = { emailMasked: true, emailFirstInitial: "j" };
  it("requires safe, non-role and matching initial", () => {
    expect(
      isPromotable(
        { candidateEmail: "jane@a.com", verificationStatus: "safe", isRoleAddress: false },
        lead,
      ),
    ).toBe(true);
    expect(
      isPromotable(
        { candidateEmail: "jane@a.com", verificationStatus: "catch_all", isRoleAddress: false },
        lead,
      ),
    ).toBe(false);
    expect(
      isPromotable(
        { candidateEmail: "jane@a.com", verificationStatus: "safe", isRoleAddress: true },
        lead,
      ),
    ).toBe(false);
    expect(
      isPromotable(
        { candidateEmail: "bob@a.com", verificationStatus: "safe", isRoleAddress: false },
        lead,
      ),
    ).toBe(false);
    expect(
      isPromotable(
        { candidateEmail: "bob@a.com", verificationStatus: "safe", isRoleAddress: false },
        { emailMasked: false, emailFirstInitial: "j" },
      ),
    ).toBe(true);
  });
});

describe("penaltyFor", () => {
  it("benches by failure type", () => {
    expect(penaltyFor("auth", 1)).toMatchObject({ state: "misconfigured" });
    expect(penaltyFor("out_of_credits", 1)).toMatchObject({ state: "exhausted" });
    expect(penaltyFor("rate_limited", 5)).toEqual({ state: "cooling_down", ms: 5 });
    expect(penaltyFor("timeout", 5)).toBeNull();
  });
});
