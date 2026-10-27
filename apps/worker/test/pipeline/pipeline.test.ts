import { CSV_COLUMNS } from "@hygiene/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { runCsvImport } from "../../src/pipeline/csv-import";
import { inlineSteps, runLeadHygiene, type StepRunner } from "../../src/pipeline/lead-hygiene";
import { buildServices, type HygieneServices, type ReviewSink } from "../../src/pipeline/services";
import type { FixtureResponder } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";
import { normalizedLead } from "../helpers/fixtures";

/** Scripted native responses: LinkedIn live; only jane.doe@acme.com deliverable. */
function scriptedFixtures(
  overrides: {
    linkedin?: unknown;
    safe?: string[];
    failVerifyOnce?: boolean;
    prospeoEmail?: string;
    hunterEmail?: string;
  } = {},
) {
  const safe = new Set(overrides.safe ?? ["jane.doe@acme.com"]);
  let failed = false;
  const respond = vi.fn<FixtureResponder["respond"]>((provider, endpoint, payload) => {
    const p = payload as Record<string, string>;
    if (provider === "brightdata")
      return {
        status: 200,
        body: overrides.linkedin ?? [{ id: "janedoe", name: "Jane Doe", url: p["url"] }],
      };
    if (provider === "prospeo")
      return overrides.prospeoEmail
        ? {
            status: 200,
            body: {
              error: false,
              person: {
                email: { status: "VERIFIED", revealed: true, email: overrides.prospeoEmail },
              },
            },
          }
        : { status: 400, body: { error: true, error_code: "NO_MATCH" } };
    if (provider === "hunter")
      return {
        status: 200,
        body: {
          data: {
            email: overrides.hunterEmail ?? null,
            score: 91,
            verification: { status: "valid" },
          },
        },
      };
    if (provider === "bouncer") {
      if (overrides.failVerifyOnce && !failed) {
        failed = true;
        throw new Error("transient blow-up");
      }
      const email = p["email"] ?? "";
      return {
        status: 200,
        body: {
          status: safe.has(email) ? "deliverable" : "undeliverable",
          domain: { acceptAll: "no" },
        },
      };
    }
    return { status: 404, body: {} };
  });
  return { respond };
}

/** Memoizes step results by id across attempts, like Inngest does on retry. */
function memoSteps(): StepRunner & { executed: string[] } {
  const memo = new Map<string, unknown>();
  const executed: string[] = [];
  return {
    executed,
    async run<T>(id: string, fn: () => Promise<T>): Promise<T> {
      if (memo.has(id)) return memo.get(id) as T;
      executed.push(id);
      const v = await fn();
      memo.set(id, v);
      return v;
    },
  };
}

describe("runLeadHygiene", () => {
  let repo: MemoryRepository;
  let clock: FakeClock;
  const services = (
    fixtures: FixtureResponder,
    review: ReviewSink | null = null,
    env: Record<string, string> = {},
  ): HygieneServices =>
    buildServices(
      parseEnv({ RUN_MODE: "test", VERIFIER_CHAIN: "bouncer", ...env }),
      repo,
      noopLogger,
      { clock, fixtures, review },
    );

  beforeEach(async () => {
    clock = new FakeClock(Date.UTC(2026, 9, 23));
    repo = new MemoryRepository(() => new Date(clock.now()));
    await repo.upsertLead(normalizedLead());
  });

  it("runs every stage and produces a ready_for_phase_2 lead", async () => {
    const fx = scriptedFixtures();
    const fetchSpy = vi.fn<typeof fetch>();
    const s = buildServices(
      parseEnv({ RUN_MODE: "test", VERIFIER_CHAIN: "bouncer" }),
      repo,
      noopLogger,
      { clock, fixtures: fx, fetch: fetchSpy },
    );
    const r = await runLeadHygiene(s, "L-1", inlineSteps, { runKey: "r1" });
    expect(r).toMatchObject({
      linkedinStatus: "linkedin_live",
      emailStatus: "verified",
      verifiedEmail: "jane.doe@acme.com",
      nextAction: "ready_for_phase_2",
      creditsUsed: 5,
    });
    expect(r.candidates).toHaveLength(5);
    expect(fetchSpy).not.toHaveBeenCalled();

    const lead = await repo.getLeadByLeadId("L-1");
    expect(lead).toMatchObject({
      hygieneStatus: "complete",
      nextAction: "ready_for_phase_2",
      verifiedEmail: "jane.doe@acme.com",
      airtableSyncStatus: "skipped",
    });
    expect(lead?.tier).toBeNull();
    const agents = (await repo.listAgentRuns(lead!.id))
      .map((a) => `${a.agentName}:${a.status}`)
      .sort();
    expect(agents).toEqual([
      "email_reconstruction:succeeded",
      "email_verification:succeeded",
      "hygiene_outcome:succeeded",
      "linkedin:succeeded",
    ]);
  });

  it("is idempotent: a rerun gives the same result without new provider calls or rows", async () => {
    const fx = scriptedFixtures();
    const s = services(fx);
    const first = await runLeadHygiene(s, "L-1", inlineSteps, { runKey: "r1" });
    const calls = fx.respond.mock.calls.length;
    const second = await runLeadHygiene(s, "L-1", inlineSteps, { runKey: "r2" });
    expect({ ...second, creditsUsed: 0 }).toEqual({ ...first, creditsUsed: 0 });
    expect(second.creditsUsed).toBe(0);
    expect(fx.respond.mock.calls.length).toBe(calls);
    expect(await repo.listCandidates((await repo.getLeadByLeadId("L-1"))!.id)).toHaveLength(5);
  });

  it("retries only the failed step and never repeats successful provider calls", async () => {
    const fx = scriptedFixtures({ failVerifyOnce: true });
    const s = services(fx);
    const steps = memoSteps();
    await expect(runLeadHygiene(s, "L-1", steps, { runKey: "r1" })).rejects.toThrow(
      "transient blow-up",
    );
    const linkedinCalls = fx.respond.mock.calls.filter((c) => c[0] === "brightdata").length;
    const r = await runLeadHygiene(s, "L-1", steps, { runKey: "r1" });
    expect(r.emailStatus).toBe("verified");
    expect(fx.respond.mock.calls.filter((c) => c[0] === "brightdata").length).toBe(linkedinCalls);
    expect(steps.executed.filter((id) => id === "linkedin-enrich")).toHaveLength(1);
    expect(steps.executed.filter((id) => id === "email-verify")).toHaveLength(2);
  });

  it("skips verification for not_interested leads and excludes them without spending credits", async () => {
    await repo.upsertLead(normalizedLead({ lead_id: "L-2", campaign_status: "not_interested" }));
    const fx = scriptedFixtures();
    const r = await runLeadHygiene(services(fx), "L-2", inlineSteps, { runKey: "r1" });
    expect(r).toMatchObject({ nextAction: "exclude", candidates: [], creditsUsed: 0 });
    expect(fx.respond.mock.calls.some((c) => c[0] === "bouncer")).toBe(false);
  });

  it("sends email_changed leads to manual review without verifying", async () => {
    await repo.upsertLead(normalizedLead({ lead_id: "L-3", campaign_status: "email_changed" }));
    const r = await runLeadHygiene(services(scriptedFixtures()), "L-3", inlineSteps, {
      runKey: "r1",
    });
    expect(r).toMatchObject({ nextAction: "manual_review", candidates: [] });
  });

  it("marks a lead without a LinkedIn URL as missing and never calls Bright Data", async () => {
    await repo.upsertLead(
      normalizedLead({ lead_id: "L-4", linkedin_url: null, linkedin_status: "missing" }),
    );
    const fx = scriptedFixtures();
    const r = await runLeadHygiene(services(fx), "L-4", inlineSteps, { runKey: "r1" });
    expect(r.linkedinStatus).toBe("missing");
    expect(r.nextAction).toBe("manual_review");
    expect(fx.respond.mock.calls.some((c) => c[0] === "brightdata")).toBe(false);
  });

  it("uses the LinkedIn name for patterns when the CSV has a single-word name", async () => {
    await repo.upsertLead(
      normalizedLead({
        lead_id: "L-5",
        full_name: "Janedoe",
        first_name: "Janedoe",
        last_name: null,
      }),
    );
    const r = await runLeadHygiene(services(scriptedFixtures()), "L-5", inlineSteps, {
      runKey: "r1",
    });
    expect(r.candidates.map((c) => c.email)).toContain("jane.doe@acme.com");
    expect((await repo.getLeadByLeadId("L-5"))?.notes).toContain(
      "name for email patterns taken from LinkedIn profile",
    );
  });

  it("drops a credential from the LinkedIn name before taking the last name", async () => {
    await repo.upsertLead(
      normalizedLead({
        lead_id: "L-5b",
        full_name: "Janedoe",
        first_name: "Janedoe",
        last_name: null,
      }),
    );
    const fx = scriptedFixtures({
      linkedin: [
        { id: "janedoe", name: "Jane Doe, CPA", url: "https://www.linkedin.com/in/janedoe" },
      ],
    });
    const r = await runLeadHygiene(services(fx), "L-5b", inlineSteps, { runKey: "r1" });
    const emails = r.candidates.map((c) => c.email);
    expect(emails).toContain("jane.doe@acme.com");
    expect(emails.some((e) => e.includes("cpa"))).toBe(false);
  });

  describe("email finders (last step)", () => {
    const finderEnv = {
      EMAIL_FINDERS_ENABLED: "true",
      PROSPEO_API_KEY: "test-only-fake-credential-123",
      HUNTER_API_KEY: "test-only-fake-credential-456",
      VERIFY_MODE: "exhaustive",
    };

    it("lets a finder pick one of several safe addresses", async () => {
      const fx = scriptedFixtures({
        safe: ["jane.doe@acme.com", "jdoe@acme.com"],
        prospeoEmail: "jdoe@acme.com",
      });
      const r = await runLeadHygiene(services(fx, null, finderEnv), "L-1", inlineSteps, {
        runKey: "r1",
      });
      expect(r).toMatchObject({ emailStatus: "verified", verifiedEmail: "jdoe@acme.com" });
      const notes = (await repo.getLeadByLeadId("L-1"))?.notes ?? "";
      expect(notes).toContain("prospeo named this one");
      expect(notes).not.toContain("choose one manually");
      // Prospeo answered, so Hunter was not asked.
      expect(fx.respond.mock.calls.some((c) => c[0] === "hunter")).toBe(false);
    });

    it("checks a finder address for a lead with no valid guess, falling back to Hunter", async () => {
      const fx = scriptedFixtures({
        safe: ["jd.private@acme.com"],
        hunterEmail: "jd.private@acme.com",
      });
      const r = await runLeadHygiene(services(fx, null, finderEnv), "L-1", inlineSteps, {
        runKey: "r1",
      });
      expect(r).toMatchObject({ emailStatus: "verified", verifiedEmail: "jd.private@acme.com" });
      const added = (await repo.listCandidates((await repo.getLeadByLeadId("L-1"))!.id)).find(
        (c) => c.candidateEmail === "jd.private@acme.com",
      );
      expect(added).toMatchObject({ source: "hunter", verificationStatus: "safe" });
    });

    it("stops asking finders once the lookup cap is used up", async () => {
      const fx = scriptedFixtures({ safe: [] });
      const s = services(fx, null, { ...finderEnv, EMAIL_FINDER_MAX_LOOKUPS: "1" });
      await runLeadHygiene(s, "L-1", inlineSteps, { runKey: "r1" });
      expect(
        fx.respond.mock.calls.filter((c) => c[0] === "prospeo" || c[0] === "hunter"),
      ).toHaveLength(1);
      expect((await repo.getLeadByLeadId("L-1"))?.notes).toContain("email finder cap reached");
    });
  });

  it("confirms a catch-all address only when Prospeo and Hunter name the same one", async () => {
    const fx = {
      respond: vi.fn<FixtureResponder["respond"]>((provider, _endpoint, payload) => {
        const p = payload as Record<string, string>;
        if (provider === "brightdata")
          return { status: 200, body: [{ id: "janedoe", name: "Jane Doe", url: p["url"] }] };
        if (provider === "bouncer")
          return { status: 200, body: { status: "deliverable", domain: { acceptAll: "yes" } } };
        if (provider === "prospeo")
          return {
            status: 200,
            body: {
              error: false,
              person: { email: { status: "VERIFIED", revealed: true, email: "jane.doe@acme.com" } },
            },
          };
        if (provider === "hunter")
          return {
            status: 200,
            body: { data: { email: "jane.doe@acme.com", score: 90, sources: [{ uri: "x" }] } },
          };
        return { status: 404, body: {} };
      }),
    };
    const env = {
      EMAIL_FINDERS_ENABLED: "true",
      PROSPEO_API_KEY: "test-only-fake-credential-123",
      HUNTER_API_KEY: "test-only-fake-credential-456",
      VERIFY_MODE: "exhaustive",
    };
    const r = await runLeadHygiene(services(fx, null, env), "L-1", inlineSteps, { runKey: "r1" });
    expect(r).toMatchObject({ emailStatus: "verified", verifiedEmail: "jane.doe@acme.com" });
    expect((await repo.getLeadByLeadId("L-1"))?.notes).toContain(
      "catch-all address confirmed: prospeo and hunter name the same address",
    );
  });

  it("verifies an owner-typed email for an email_changed lead without new guesses", async () => {
    await repo.upsertLead(normalizedLead({ lead_id: "L-9", campaign_status: "email_changed" }));
    const lead = (await repo.getLeadByLeadId("L-9"))!;
    await repo.upsertCandidates(lead.id, [
      {
        candidateEmail: "jane.doe@acme.com",
        pattern: null,
        source: "manual",
        confidenceScore: 90,
        isRoleAddress: false,
      },
    ]);
    const r = await runLeadHygiene(services(scriptedFixtures()), "L-9", inlineSteps, {
      runKey: "r1",
    });
    expect(r.candidates).toEqual([
      { email: "jane.doe@acme.com", status: "safe", provider: "bouncer" },
    ]);
    expect(r.nextAction).toBe("manual_review");
  });

  it("never selects an old guess when the owner-typed email of an email_changed lead fails", async () => {
    await repo.upsertLead(normalizedLead({ lead_id: "L-10", campaign_status: "email_changed" }));
    const lead = (await repo.getLeadByLeadId("L-10"))!;
    await repo.upsertCandidates(lead.id, [
      {
        candidateEmail: "jd.typed@acme.com",
        pattern: null,
        source: "manual",
        confidenceScore: 90,
        isRoleAddress: false,
      },
      {
        candidateEmail: "jane.doe@acme.com",
        pattern: "first.last",
        source: "pattern",
        confidenceScore: 60,
        isRoleAddress: false,
      },
    ]);
    const r = await runLeadHygiene(services(scriptedFixtures()), "L-10", inlineSteps, {
      runKey: "r1",
    });
    expect(r.verifiedEmail).toBeNull();
    const pattern = r.candidates.find((c) => c.email === "jane.doe@acme.com");
    expect(pattern?.status).toBe("pending");
  });

  it("treats an Airtable failure as non-fatal", async () => {
    const review: ReviewSink = { syncLead: () => Promise.reject(new Error("airtable down")) };
    const r = await runLeadHygiene(services(scriptedFixtures(), review), "L-1", inlineSteps, {
      runKey: "r1",
    });
    expect(r).toMatchObject({ nextAction: "ready_for_phase_2", airtable: "failed" });
    expect((await repo.getLeadByLeadId("L-1"))?.airtableSyncStatus).toBe("failed");
  });

  it("records a successful Airtable sync", async () => {
    const review: ReviewSink = {
      syncLead: () => Promise.resolve({ status: "synced", recordId: "rec123" }),
    };
    await runLeadHygiene(services(scriptedFixtures(), review), "L-1", inlineSteps, {
      runKey: "r1",
    });
    expect(await repo.getLeadByLeadId("L-1")).toMatchObject({
      airtableSyncStatus: "synced",
      airtableRecordId: "rec123",
    });
  });

  it("defers verification when the credit budget is exhausted", async () => {
    const r = await runLeadHygiene(
      services(scriptedFixtures(), null, { VERIFICATION_CREDIT_BUDGET: "2" }),
      "L-1",
      inlineSteps,
      { runKey: "r1" },
    );
    expect(r).toMatchObject({
      emailStatus: "verification_deferred",
      nextAction: "needs_enrichment",
      creditsUsed: 2,
    });
  });

  it("does not duplicate notes across reruns", async () => {
    await repo.upsertLead(normalizedLead({ lead_id: "L-6", last_name: null }));
    const s = services(scriptedFixtures({ linkedin: [] }));
    await runLeadHygiene(s, "L-6", inlineSteps, { runKey: "r1" });
    await runLeadHygiene(s, "L-6", inlineSteps, { runKey: "r2" });
    const notes = (await repo.getLeadByLeadId("L-6"))?.notes ?? "";
    expect(notes.split("; ").length).toBe(new Set(notes.split("; ")).size);
  });

  it("fails clearly for an unknown lead", async () => {
    await expect(
      runLeadHygiene(services(scriptedFixtures()), "nope", inlineSteps, { runKey: "r1" }),
    ).rejects.toThrow(/lead not found/);
  });
});

describe("runCsvImport", () => {
  const header = CSV_COLUMNS.join(",");
  const line = (v: Partial<Record<(typeof CSV_COLUMNS)[number], string>>) =>
    CSV_COLUMNS.map((c) => v[c] ?? "").join(",");
  const csv = [
    header,
    line({
      lead_id: "A",
      full_name: "Ann Lee",
      first_name: "Ann",
      last_name: "Lee",
      email_raw: "a****@a.com",
      linkedin_url: "https://www.linkedin.com/in/annlee",
    }),
    line({
      lead_id: "B",
      full_name: "Bo Kim",
      first_name: "Bo",
      last_name: "Kim",
      email_raw: "b****@b.com",
      linkedin_url: "https://www.linkedin.com/in/annlee",
    }),
    line({ lead_id: "", full_name: "No Id" }),
    line({
      lead_id: "C",
      full_name: "Cy Dee",
      first_name: "Cy",
      last_name: "Dee",
      email_raw: "c****@c.com",
      linkedin_url: "",
    }),
  ].join("\n");

  let repo: MemoryRepository;
  let s: HygieneServices;
  beforeEach(() => {
    repo = new MemoryRepository();
    s = buildServices(parseEnv({ RUN_MODE: "test" }), repo, noopLogger, {
      fixtures: scriptedFixtures(),
    });
  });

  it("validates, dedupes, upserts, triggers hygiene and returns the summary", async () => {
    const { row } = await repo.createImport({
      filename: "x.csv",
      csvText: csv,
      contentSha256: "h",
      options: {},
    });
    const trigger = vi.fn((ids: readonly string[]) => Promise.resolve(ids.length));
    const out = await runCsvImport(s, row.id, inlineSteps, trigger);
    expect(out.summary).toEqual({
      total_rows: 4,
      inserted: 2,
      updated: 0,
      duplicates: 1,
      invalid_rows: 1,
      triggered_workflows: 2,
    });
    expect(out.duplicates).toEqual([{ leadId: "B", duplicateOf: "A", matchedOn: "linkedin_url" }]);
    expect(trigger).toHaveBeenCalledWith(["A", "C"], row.id);
    expect(await repo.getImport(row.id)).toMatchObject({
      status: "complete",
      summary: out.summary,
    });
  });

  it("re-importing the same file updates instead of duplicating", async () => {
    const { row } = await repo.createImport({
      filename: "x.csv",
      csvText: csv,
      contentSha256: "h",
      options: {},
    });
    await runCsvImport(s, row.id, inlineSteps, () => Promise.resolve(0));
    const again = await runCsvImport(s, row.id, inlineSteps, () => Promise.resolve(0));
    expect(again.summary).toMatchObject({ inserted: 0, updated: 2 });
    expect((await repo.listLeads({ page: 1, page_size: 100, sort: "lead_id_asc" })).total).toBe(2);
  });

  it("honours limit and trigger_hygiene=false", async () => {
    const { row } = await repo.createImport({
      filename: "x.csv",
      csvText: csv,
      contentSha256: "h",
      options: {},
    });
    const trigger = vi.fn(() => Promise.resolve(99));
    const out = await runCsvImport(s, row.id, inlineSteps, trigger, {
      limit: 1,
      triggerHygiene: false,
    });
    expect(out.summary).toMatchObject({ total_rows: 1, inserted: 1, triggered_workflows: 0 });
    expect(trigger).not.toHaveBeenCalled();
  });

  it("marks the import failed on an unparseable file", async () => {
    const { row } = await repo.createImport({
      filename: "bad.csv",
      csvText: "lead_id,full_name\nA,B\n",
      contentSha256: "x",
      options: {},
    });
    await expect(runCsvImport(s, row.id, inlineSteps, () => Promise.resolve(0))).rejects.toThrow(
      /Missing required column/,
    );
    expect((await repo.getImport(row.id))?.status).toBe("failed");
  });
});
