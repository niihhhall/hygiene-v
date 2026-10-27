import { ListLeadsQuerySchema, type CandidateDraft } from "@hygiene/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import type { Repository } from "../../src/db/repository";
import { normalizedLead } from "../helpers/fixtures";
import { startNeon, testDatabaseUrl } from "../helpers/neon";
import { startPglite, type PgliteHarness } from "../helpers/pglite";

/**
 * One behavioral contract, two implementations. PGlite runs the real Drizzle migrations,
 * so this also proves the migration applies and the SQL (upserts, partial unique index,
 * aggregates) behaves as the in-memory twin assumes.
 */
interface Impl {
  start: () => Promise<void>;
  fresh: () => Promise<Repository>;
  stop: () => Promise<void>;
}

function memoryImpl(): Impl {
  return {
    start: () => Promise.resolve(),
    fresh: () => Promise.resolve(new MemoryRepository()),
    stop: () => Promise.resolve(),
  };
}

function pgliteImpl(): Impl {
  let h: PgliteHarness | undefined;
  return {
    start: async () => {
      h = await startPglite();
    },
    fresh: async () => {
      await h!.reset();
      return h!.repo;
    },
    stop: async () => {
      await h?.close();
    },
  };
}

function neonImpl(url: string): Impl {
  let h: Awaited<ReturnType<typeof startNeon>> | undefined;
  return {
    start: async () => {
      h = await startNeon(url);
    },
    fresh: async () => {
      await h!.reset();
      return h!.repo;
    },
    stop: async () => {
      await h?.close();
    },
  };
}

const implementations: [string, Impl][] = [
  ["MemoryRepository", memoryImpl()],
  ["DrizzleRepository (PGlite)", pgliteImpl()],
  // Opt-in: set TEST_DATABASE_URL to a disposable Neon branch (tables are truncated).
  ...(testDatabaseUrl
    ? [["DrizzleRepository (Neon)", neonImpl(testDatabaseUrl)] as [string, Impl]]
    : []),
];

const draft = (email: string, over: Partial<CandidateDraft> = {}): CandidateDraft => ({
  candidateEmail: email,
  pattern: "first",
  source: "pattern",
  confidenceScore: 50,
  isRoleAddress: false,
  ...over,
});

describe.each(implementations)("%s", (_name, impl) => {
  let repo: Repository;

  beforeAll(() => impl.start(), 30_000);
  afterAll(() => impl.stop());
  beforeEach(async () => {
    repo = await impl.fresh();
  });

  describe("leads", () => {
    it("inserts on first upsert and updates on the second", async () => {
      const first = await repo.upsertLead(normalizedLead());
      expect(first.inserted).toBe(true);
      expect(first.lead.leadId).toBe("L-1");
      expect(first.lead.hygieneStatus).toBe("pending");

      const second = await repo.upsertLead(normalizedLead({ job_title: "Managing Partner" }));
      expect(second.inserted).toBe(false);
      expect(second.lead.id).toBe(first.lead.id);
      expect(second.lead.jobTitle).toBe("Managing Partner");
    });

    it("re-import keeps hygiene results written by agents", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      await repo.updateLead(lead.id, {
        linkedinStatus: "linkedin_live",
        emailStatus: "verified",
        verifiedEmail: "jane@acme.com",
        nextAction: "ready_for_phase_2",
      });
      const { lead: again } = await repo.upsertLead(normalizedLead());
      expect(again).toMatchObject({
        linkedinStatus: "linkedin_live",
        emailStatus: "verified",
        verifiedEmail: "jane@acme.com",
        nextAction: "ready_for_phase_2",
      });
    });

    it("bulk upsert matches single upsert: insert, then update keeping agent results", async () => {
      const a = normalizedLead({ lead_id: "B-1" });
      const b = normalizedLead({ lead_id: "B-2", job_title: "Owner" });
      const first = await repo.upsertLeads([a, b]);
      expect(first.map((r) => [r.lead.leadId, r.inserted])).toEqual([
        ["B-1", true],
        ["B-2", true],
      ]);
      const firstB = first[1]!;
      await repo.updateLead(firstB.lead.id, { nextAction: "manual_review" });
      const second = await repo.upsertLeads([b, { ...a, job_title: "CFO" }]);
      expect(second.map((r) => [r.lead.leadId, r.inserted])).toEqual([
        ["B-2", false],
        ["B-1", false],
      ]);
      expect(second[0]!.lead).toMatchObject({ id: firstB.lead.id, nextAction: "manual_review" });
      expect(second[1]!.lead.jobTitle).toBe("CFO");
      expect(await repo.upsertLeads([])).toEqual([]);
      await expect(repo.upsertLeads([a, a])).rejects.toThrow(/duplicate lead_id/);
    });

    it("lists leads by external ids and records Airtable outcomes in bulk", async () => {
      const [x, y, z] = await repo.upsertLeads(
        ["S-1", "S-2", "S-3"].map((id) => normalizedLead({ lead_id: id })),
      );
      expect(
        (await repo.listLeadsByLeadIds(["S-2", "S-1", "nope"])).map((l) => l.leadId).sort(),
      ).toEqual(["S-1", "S-2"]);
      await repo.updateLead(z!.lead.id, { airtableRecordId: "recKEEP" });
      const at = new Date("2026-10-27T09:00:00Z");
      await repo.setAirtableSyncResults(
        [
          { id: x!.lead.id, status: "synced", recordId: "recX" },
          { id: y!.lead.id, status: "failed", recordId: null },
          { id: z!.lead.id, status: "synced", recordId: null },
        ],
        at,
      );
      expect(await repo.getLeadByLeadId("S-1")).toMatchObject({
        airtableSyncStatus: "synced",
        airtableRecordId: "recX",
        lastSyncedAt: at,
      });
      expect(await repo.getLeadByLeadId("S-2")).toMatchObject({
        airtableSyncStatus: "failed",
        lastSyncedAt: null,
      });
      expect((await repo.getLeadByLeadId("S-3"))?.airtableRecordId).toBe("recKEEP");
    });

    it("records more sync outcomes than fit in one statement", async () => {
      const many = await repo.upsertLeads(
        Array.from({ length: 1205 }, (_, i) => normalizedLead({ lead_id: `M-${i}` })),
      );
      await repo.setAirtableSyncResults(
        many.map((r, i) => ({
          id: r.lead.id,
          status: i % 2 ? "failed" : "synced",
          recordId: `rec${i}`,
        })),
        new Date("2026-10-27T09:00:00Z"),
      );
      expect(await repo.getLeadByLeadId("M-1204")).toMatchObject({
        airtableSyncStatus: "synced",
        airtableRecordId: "rec1204",
      });
      expect((await repo.getLeadByLeadId("M-1203"))?.airtableSyncStatus).toBe("failed");
    }, 60_000);

    it("finds by external and internal id", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      expect((await repo.getLeadByLeadId("L-1"))?.id).toBe(lead.id);
      expect((await repo.getLeadById(lead.id))?.leadId).toBe("L-1");
      expect(await repo.getLeadByLeadId("missing")).toBeNull();
    });

    it("updateLead clears with null, leaves other fields, and rejects unknown ids", async () => {
      const { lead } = await repo.upsertLead(normalizedLead({ notes: "x" }));
      const updated = await repo.updateLead(lead.id, { notes: null });
      expect(updated.notes).toBeNull();
      expect(updated.jobTitle).toBe("Founder");
      await expect(repo.updateLead(crypto.randomUUID(), { notes: "y" })).rejects.toThrow(
        /not found/,
      );
    });

    it("lists with filters and pagination", async () => {
      for (let i = 1; i <= 5; i++) {
        const { lead } = await repo.upsertLead(
          normalizedLead({ lead_id: `L-${i}`, linkedin_url: `https://www.linkedin.com/in/p${i}` }),
        );
        await repo.updateLead(lead.id, { nextAction: i <= 3 ? "manual_review" : "exclude" });
      }
      const q = ListLeadsQuerySchema.parse({
        next_action: "manual_review",
        page_size: 2,
        sort: "lead_id_asc",
      });
      const page1 = await repo.listLeads(q);
      expect(page1.total).toBe(3);
      expect(page1.rows.map((r) => r.leadId)).toEqual(["L-1", "L-2"]);
      const page2 = await repo.listLeads({ ...q, page: 2 });
      expect(page2.rows.map((r) => r.leadId)).toEqual(["L-3"]);
    });

    it("lists leads by Airtable sync status", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      await repo.upsertLead(normalizedLead({ lead_id: "L-2" }));
      await repo.updateLead(lead.id, { airtableSyncStatus: "failed" });
      expect((await repo.listLeadsBySyncStatus("failed", 10)).map((l) => l.leadId)).toEqual([
        "L-1",
      ]);
    });
  });

  describe("email candidates", () => {
    it("upserting the same candidates twice creates no duplicates and keeps verification state", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      const [c] = await repo.upsertCandidates(lead.id, [draft("Jane@Acme.com")]);
      await repo.updateCandidate(c!.id, {
        verificationStatus: "invalid",
        verificationProvider: "bouncer",
        checkedAt: new Date(),
      });
      const again = await repo.upsertCandidates(lead.id, [
        draft("jane@acme.com"),
        draft("jdoe@acme.com", { pattern: "flast", confidenceScore: 40 }),
      ]);
      expect(again.map((x) => [x.candidateEmail, x.verificationStatus])).toEqual([
        ["jane@acme.com", "invalid"],
        ["jdoe@acme.com", "pending"],
      ]);
    });

    it("selects at most one candidate and can clear the selection", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      const [a, b] = await repo.upsertCandidates(lead.id, [
        draft("a@acme.com", { confidenceScore: 60 }),
        draft("b@acme.com"),
      ]);
      await repo.selectCandidate(lead.id, a!.id);
      await repo.selectCandidate(lead.id, b!.id);
      const selected = (await repo.listCandidates(lead.id)).filter((c) => c.isSelected);
      expect(selected.map((c) => c.candidateEmail)).toEqual(["b@acme.com"]);
      await repo.selectCandidate(lead.id, null);
      expect((await repo.listCandidates(lead.id)).some((c) => c.isSelected)).toBe(false);
    });

    it("refuses to select a candidate from another lead", async () => {
      const { lead: l1 } = await repo.upsertLead(normalizedLead());
      const { lead: l2 } = await repo.upsertLead(normalizedLead({ lead_id: "L-2" }));
      const [c] = await repo.upsertCandidates(l2.id, [draft("x@acme.com")]);
      await expect(repo.selectCandidate(l1.id, c!.id)).rejects.toThrow(/not found/);
    });

    it("finds a final verification of the same address across leads, ignoring pending and unknown", async () => {
      const { lead: l1 } = await repo.upsertLead(normalizedLead());
      const { lead: l2 } = await repo.upsertLead(normalizedLead({ lead_id: "L-2" }));
      const [c1] = await repo.upsertCandidates(l1.id, [draft("shared@acme.com")]);
      await repo.upsertCandidates(l2.id, [draft("shared@acme.com")]);
      expect(await repo.findVerifiedCandidateByEmail("shared@acme.com")).toBeNull();
      await repo.updateCandidate(c1!.id, { verificationStatus: "unknown", checkedAt: new Date() });
      expect(await repo.findVerifiedCandidateByEmail("shared@acme.com")).toBeNull();
      await repo.updateCandidate(c1!.id, { verificationStatus: "safe", checkedAt: new Date() });
      expect((await repo.findVerifiedCandidateByEmail("SHARED@acme.com"))?.verificationStatus).toBe(
        "safe",
      );
    });

    it("aggregates pattern stats over checked pattern candidates only", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      const rows = await repo.upsertCandidates(lead.id, [
        draft("jane@acme.com", { pattern: "first" }),
        draft("jane.doe@acme.com", { pattern: "first.last" }),
        draft("jdoe@acme.com", { pattern: "flast" }),
        draft("p@acme.com", { pattern: null, source: "parallel" }),
      ]);
      const by = Object.fromEntries(rows.map((r) => [r.candidateEmail, r.id]));
      await repo.updateCandidate(by["jane@acme.com"]!, { verificationStatus: "safe" });
      await repo.updateCandidate(by["jane.doe@acme.com"]!, { verificationStatus: "invalid" });
      await repo.updateCandidate(by["p@acme.com"]!, { verificationStatus: "safe" });
      const stats = (await repo.patternStats()).sort((a, b) => a.pattern.localeCompare(b.pattern));
      expect(stats).toEqual([
        { pattern: "first", status: "safe", count: 1 },
        { pattern: "first.last", status: "invalid", count: 1 },
      ]);
    });
  });

  describe("linkedin results", () => {
    it("returns the latest result", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      await repo.insertLinkedInResult({
        leadId: lead.id,
        provider: "brightdata",
        status: "linkedin_unknown",
        checkedAt: new Date("2026-10-01"),
      });
      await repo.insertLinkedInResult({
        leadId: lead.id,
        provider: "brightdata",
        status: "linkedin_live",
        checkedAt: new Date("2026-10-02"),
      });
      expect((await repo.latestLinkedInResult(lead.id))?.status).toBe("linkedin_live");
    });
  });

  describe("agent runs (bulk)", () => {
    it("inserts finished runs in one call", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      await repo.insertFinishedAgentRuns([
        {
          leadId: lead.id,
          agentName: "normalizer",
          runKey: "import:1",
          mode: "test",
          input: { a: 1 },
          status: "succeeded",
          output: { ok: true },
        },
      ]);
      await repo.insertFinishedAgentRuns([]);
      // A retried import with the same run key replaces, not appends.
      await repo.insertFinishedAgentRuns([
        {
          leadId: lead.id,
          agentName: "normalizer",
          runKey: "import:1",
          mode: "test",
          input: { a: 1 },
          status: "succeeded",
          output: { ok: true },
        },
      ]);
      expect(await repo.listAgentRuns(lead.id)).toHaveLength(1);

      const [run] = await repo.listAgentRuns(lead.id);
      expect(run).toMatchObject({
        agentName: "normalizer",
        status: "succeeded",
        runKey: "import:1",
        output: { ok: true },
        error: null,
      });
      expect(run?.finishedAt).toBeInstanceOf(Date);
    });
  });

  describe("agent runs", () => {
    it("records start and finish", async () => {
      const { lead } = await repo.upsertLead(normalizedLead());
      const run = await repo.startAgentRun({
        leadId: lead.id,
        agentName: "normalizer",
        runKey: "r1",
        mode: "test",
        input: { a: 1 },
      });
      expect(run.status).toBe("running");
      const done = await repo.finishAgentRun(run.id, { status: "succeeded", output: { ok: true } });
      expect(done).toMatchObject({ status: "succeeded", output: { ok: true }, error: null });
      expect(done.finishedAt).toBeInstanceOf(Date);
      expect((await repo.listAgentRuns(lead.id)).map((r) => r.id)).toEqual([run.id]);
    });
  });

  describe("provider responses", () => {
    const base = {
      leadId: null,
      provider: "bouncer",
      endpoint: "/verify",
      requestHash: "h1",
      requestPayload: { email: "x" },
      responsePayload: { status: "deliverable" },
      statusCode: 200,
      durationMs: 12,
    };

    it("serves only successful cached responses newer than the cutoff", async () => {
      await repo.insertProviderResponse({ ...base, success: false, creditsUsed: 0 });
      expect(await repo.findCachedResponse("h1", new Date(0))).toBeNull();
      await repo.insertProviderResponse({ ...base, success: true, creditsUsed: 1 });
      expect((await repo.findCachedResponse("h1", new Date(0)))?.success).toBe(true);
      expect(await repo.findCachedResponse("h1", new Date(Date.now() + 60_000))).toBeNull();
    });

    it("sums credits per provider set", async () => {
      await repo.insertProviderResponse({ ...base, success: true, creditsUsed: 1 });
      await repo.insertProviderResponse({
        ...base,
        provider: "kickbox",
        success: true,
        creditsUsed: 2,
      });
      await repo.insertProviderResponse({
        ...base,
        provider: "brightdata",
        success: true,
        creditsUsed: 5,
      });
      expect(await repo.creditsUsed(["bouncer", "kickbox"])).toBe(3);
      expect(await repo.creditsUsed([])).toBe(0);
    });
  });

  describe("provider health", () => {
    it("upserts and keeps unspecified fields", async () => {
      const until = new Date("2030-01-01T00:00:00Z");
      await repo.setProviderHealth("bouncer", {
        state: "cooling_down",
        cooldownUntil: until,
        lastError: "429",
      });
      const row = await repo.setProviderHealth("bouncer", {
        state: "available",
        cooldownUntil: null,
      });
      expect(row).toMatchObject({
        provider: "bouncer",
        state: "available",
        cooldownUntil: null,
        lastError: "429",
      });
      expect((await repo.listProviderHealth()).map((r) => r.provider)).toEqual(["bouncer"]);
    });
  });

  describe("csv imports", () => {
    it("deduplicates identical uploads by content hash", async () => {
      const a = await repo.createImport({
        filename: "a.csv",
        csvText: "x",
        contentSha256: "abc",
        options: { limit: 10 },
      });
      const b = await repo.createImport({
        filename: "b.csv",
        csvText: "x",
        contentSha256: "abc",
        options: {},
      });
      expect(a.created).toBe(true);
      expect(b.created).toBe(false);
      expect(b.row.id).toBe(a.row.id);
      const done = await repo.updateImport(a.row.id, {
        status: "complete",
        summary: { total_rows: 1 },
      });
      expect(done).toMatchObject({ status: "complete", summary: { total_rows: 1 } });
      expect((await repo.getImport(a.row.id))?.status).toBe("complete");
    });
  });
});
