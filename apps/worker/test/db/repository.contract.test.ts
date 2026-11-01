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

  describe("daily LinkedIn check and Airtable import (MARKEYE-152, 153)", () => {
    it("lists unchecked leads with a link, oldest first", async () => {
      await repo.upsertLead(normalizedLead({ lead_id: "C-2", linkedin_url: null }));
      await repo.upsertLead(
        normalizedLead({ lead_id: "C-1", linkedin_url: "https://www.linkedin.com/in/c-one" }),
      );
      const live = await repo.upsertLead(
        normalizedLead({ lead_id: "C-3", linkedin_url: "https://www.linkedin.com/in/c-three" }),
      );
      await repo.updateLead(live.lead.id, { linkedinStatus: "linkedin_live" });
      const out = await repo.listLeadsForLinkedInCheck(10);
      expect(out.map((l) => l.leadId)).toEqual(["C-1"]);
    });

    it("finds a duplicate by LinkedIn link or by name and company, ignoring case and spaces", async () => {
      const { lead } = await repo.upsertLead(
        normalizedLead({
          lead_id: "D-1",
          full_name: "Jane  Doe",
          company_name: "Acme Ledger",
          linkedin_url: "https://www.linkedin.com/in/jane-doe-fixture",
        }),
      );
      const byUrl = await repo.findDuplicateLead({
        linkedinUrl: "https://www.linkedin.com/in/jane-doe-fixture",
        fullName: null,
        companyName: null,
      });
      expect(byUrl?.id).toBe(lead.id);
      const byName = await repo.findDuplicateLead({
        linkedinUrl: null,
        fullName: "jane doe",
        companyName: " ACME ledger ",
      });
      expect(byName?.id).toBe(lead.id);
      expect(
        await repo.findDuplicateLead({
          linkedinUrl: null,
          fullName: "Jane Doe",
          companyName: null,
        }),
      ).toBeNull();
    });

    it("updates only while link, name, company and status are unchanged", async () => {
      const { lead } = await repo.upsertLead(
        normalizedLead({ lead_id: "U-1", linkedin_url: "https://www.linkedin.com/in/u-one" }),
      );
      const expected = {
        linkedinUrl: lead.linkedinUrl,
        fullName: lead.fullName,
        companyName: lead.companyName,
        companyDomain: lead.companyDomain,
        linkedinStatus: lead.linkedinStatus,
      };
      const won = await repo.updateLeadIfUnchanged(lead.id, expected, {
        linkedinStatus: "linkedin_live",
      });
      expect(won?.linkedinStatus).toBe("linkedin_live");
      // Status moved on, so the same expectation no longer matches.
      expect(
        await repo.updateLeadIfUnchanged(lead.id, expected, { linkedinStatus: "linkedin_unknown" }),
      ).toBeNull();
      expect((await repo.getLeadById(lead.id))?.linkedinStatus).toBe("linkedin_live");
    });

    it("appends to the Airtable change log and lists it newest first", async () => {
      const { lead } = await repo.upsertLead(normalizedLead({ lead_id: "G-1" }));
      await repo.insertAirtableChanges([
        {
          leadId: lead.id,
          airtableRecordId: "recA",
          action: "updated",
          field: "full_name",
          oldValue: "a",
          newValue: "b",
        },
      ]);
      await repo.insertAirtableChanges([
        {
          leadId: null,
          airtableRecordId: "recB",
          action: "needs_details",
          field: null,
          oldValue: null,
          newValue: "full_name",
        },
      ]);
      const log = await repo.listAirtableChanges(10);
      expect(log.map((c) => c.airtableRecordId).sort()).toEqual(["recA", "recB"]);
      expect(log.find((c) => c.airtableRecordId === "recA")).toMatchObject({
        leadId: lead.id,
        field: "full_name",
        oldValue: "a",
        newValue: "b",
      });
    });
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

  describe("linkedin outreach", () => {
    /** A lead that passed hygiene: ready for phase 2 with a live LinkedIn profile. */
    async function readyLead(id: string, over: Parameters<Repository["updateLead"]>[1] = {}) {
      const { lead } = await repo.upsertLead(
        normalizedLead({
          lead_id: id,
          full_name: "Test Lead",
          linkedin_url: `https://www.linkedin.com/in/fixture-lead-${id}`,
        }),
      );
      return repo.updateLead(lead.id, {
        nextAction: "ready_for_phase_2",
        linkedinStatus: "linkedin_live",
        airtableSyncStatus: "synced",
        airtableRecordId: `rec_${id}`,
        ...over,
      });
    }

    it("keeps one row per (lead, mode), with live and dry-run rows independent", async () => {
      const lead = await readyLead("O-1");
      const first = await repo.upsertOutreach(lead.id, "dry_run", {});
      expect(first).toMatchObject({
        leadId: lead.id,
        mode: "dry_run",
        status: "not_sent",
        hold: false,
        airtableSyncStatus: "pending",
        requestSentAt: null,
      });
      const plannedFor = new Date("2026-11-02T14:05:00Z");
      const again = await repo.upsertOutreach(lead.id, "dry_run", {
        status: "scheduled",
        planDay: "2026-11-02",
        plannedFor,
      });
      expect(again.id).toBe(first.id);
      expect(again).toMatchObject({ status: "scheduled", planDay: "2026-11-02", plannedFor });
      // An update that leaves a field out keeps it.
      expect(await repo.upsertOutreach(lead.id, "dry_run", { detail: "x" })).toMatchObject({
        status: "scheduled",
        plannedFor,
        detail: "x",
      });

      expect(await repo.getOutreach(lead.id, "live")).toBeNull();
      const live = await repo.upsertOutreach(lead.id, "live", { status: "sent" });
      expect(live.id).not.toBe(first.id);
      expect((await repo.getOutreach(lead.id, "dry_run"))?.status).toBe("scheduled");
      expect((await repo.getOutreach(lead.id, "live"))?.status).toBe("sent");
    });

    it("never lifts an owner hold", async () => {
      const lead = await readyLead("O-1");
      await repo.upsertOutreach(lead.id, "live", {
        status: "skipped_owner_hold",
        hold: true,
        holdReason: "linkedin_unknown",
      });
      const after = await repo.upsertOutreach(lead.id, "live", { status: "not_sent", hold: false });
      expect(after).toMatchObject({
        status: "not_sent",
        hold: true,
        holdReason: "linkedin_unknown",
      });
      const moved = await repo.transitionOutreach(lead.id, "live", ["not_sent"], {
        status: "scheduled",
        hold: false,
      });
      expect(moved?.hold).toBe(true);
      expect((await repo.getOutreach(lead.id, "live"))?.hold).toBe(true);
      // A hold given on the first insert is stored too.
      const other = await readyLead("O-2");
      expect((await repo.upsertOutreach(other.id, "live", { hold: true })).hold).toBe(true);
    });

    it("transitions only from allowed statuses and only once", async () => {
      const lead = await readyLead("O-1");
      expect(
        await repo.transitionOutreach(lead.id, "live", ["sent"], { status: "accepted" }),
      ).toBeNull();
      await repo.upsertOutreach(lead.id, "live", { status: "not_sent" });
      expect(
        await repo.transitionOutreach(lead.id, "live", ["sent", "sent_manually"], {
          status: "accepted",
        }),
      ).toBeNull();
      await repo.upsertOutreach(lead.id, "live", { status: "sent" });
      const acceptedAt = new Date("2026-11-03T10:00:00Z");
      const won = await repo.transitionOutreach(lead.id, "live", ["sent", "sent_manually"], {
        status: "accepted",
        acceptedAt,
      });
      expect(won).toMatchObject({ status: "accepted", acceptedAt });
      expect(
        await repo.transitionOutreach(lead.id, "live", ["sent", "sent_manually"], {
          status: "accepted",
          acceptedAt,
        }),
      ).toBeNull();
      expect(await repo.transitionOutreach(lead.id, "live", [], { status: "failed" })).toBeNull();
      expect(
        await repo.transitionOutreach(lead.id, "dry_run", ["accepted"], { status: "failed" }),
      ).toBeNull();
      expect((await repo.getOutreach(lead.id, "live"))?.status).toBe("accepted");
    });

    it("lists eligible leads: live (any next_action), URL, in Airtable, no row or not_sent without hold", async () => {
      const fresh = await readyLead("E-01");
      const notSent = await readyLead("E-02");
      await repo.upsertOutreach(notSent.id, "live", { status: "not_sent" });
      const held = await readyLead("E-03");
      await repo.upsertOutreach(held.id, "live", { status: "not_sent", hold: true });
      const scheduled = await readyLead("E-04");
      await repo.upsertOutreach(scheduled.id, "live", { status: "scheduled" });
      const sent = await readyLead("E-05");
      await repo.upsertOutreach(sent.id, "live", { status: "sent" });
      const accepted = await readyLead("E-06");
      await repo.upsertOutreach(accepted.id, "live", { status: "accepted" });
      // Every verified profile is eligible, whatever next_action says (MARKEYE-151).
      await readyLead("E-07", { nextAction: "manual_review" });
      await readyLead("E-08", { nextAction: "exclude" });
      await readyLead("E-09", { linkedinStatus: "linkedin_unknown" });
      await readyLead("E-10", { linkedinUrl: null });
      await readyLead("E-11", { linkedinUrl: "  " });
      // Not in Airtable yet: the owner's switch cannot be read there, so not planned.
      await readyLead("E-12", { airtableSyncStatus: "pending", airtableRecordId: null });
      await readyLead("E-13", { airtableSyncStatus: "failed" });
      await readyLead("E-14", { airtableRecordId: null });
      // No last name: HeyReach skips such a lead, so it is never planned (MARKEYE-173).
      await readyLead("E-15", { lastName: null });
      await readyLead("E-16", { lastName: " " });
      await readyLead("E-17", { lastName: "\t" });
      await readyLead("E-18", { lastName: "\n" });
      // A row in the other mode does not affect this mode.
      await repo.upsertOutreach(fresh.id, "dry_run", { status: "sent" });

      const live = await repo.listOutreachEligibleLeads("live", 50);
      expect(live.map((l) => l.leadId)).toEqual(["E-01", "E-02", "E-07", "E-08"]);
      expect(live[0]?.id).toBe(fresh.id);
      expect((await repo.listOutreachEligibleLeads("live", 1)).map((l) => l.leadId)).toEqual([
        "E-01",
      ]);
      const dry = (await repo.listOutreachEligibleLeads("dry_run", 50)).map((l) => l.leadId);
      expect(dry).toContain("E-03");
      expect(dry).not.toContain("E-01");
    });

    it("claims an acceptance alert once, and only for accepted rows", async () => {
      const lead = await readyLead("A-1");
      const at = new Date("2026-11-02T15:00:00Z");
      expect(await repo.claimOutreachAlert(lead.id, "live", at)).toBeNull();
      await repo.upsertOutreach(lead.id, "live", { status: "sent" });
      expect(await repo.claimOutreachAlert(lead.id, "live", at)).toBeNull();
      await repo.upsertOutreach(lead.id, "live", { status: "accepted" });
      expect(await repo.claimOutreachAlert(lead.id, "dry_run", at)).toBeNull();
      expect(await repo.claimOutreachAlert(lead.id, "live", at)).toMatchObject({ alertedAt: at });
      expect(await repo.claimOutreachAlert(lead.id, "live", new Date())).toBeNull();
      expect((await repo.getOutreach(lead.id, "live"))?.alertedAt).toEqual(at);
    });

    it("stores pending_since", async () => {
      const lead = await readyLead("P-1");
      const at = new Date("2026-11-02T15:00:00Z");
      expect((await repo.upsertOutreach(lead.id, "live", {})).pendingSince).toBeNull();
      expect(
        (await repo.upsertOutreach(lead.id, "live", { status: "sent_manually", pendingSince: at }))
          .pendingSince,
      ).toEqual(at);
    });

    it("lists rows by status, counts sends since a time and counts per status", async () => {
      const a = await readyLead("C-1");
      const b = await readyLead("C-2");
      const c = await readyLead("C-3");
      await repo.upsertOutreach(a.id, "live", {
        status: "sent",
        requestSentAt: new Date("2026-11-02T14:00:00Z"),
      });
      await repo.upsertOutreach(b.id, "live", {
        status: "sent_manually",
        requestSentAt: new Date("2026-10-30T14:00:00Z"),
      });
      await repo.upsertOutreach(c.id, "live", { status: "accepted" });
      await repo.upsertOutreach(c.id, "dry_run", {
        status: "sent",
        requestSentAt: new Date("2026-11-02T15:00:00Z"),
      });

      const open = await repo.listOutreachByStatus("live", ["sent", "sent_manually"], 10);
      expect(open.map((o) => o.leadId).sort()).toEqual([a.id, b.id].sort());
      expect(await repo.listOutreachByStatus("live", ["sent", "sent_manually"], 1)).toHaveLength(1);
      expect(await repo.listOutreachByStatus("live", [], 10)).toEqual([]);

      // Filters apply before the limit: the newest matching row is found with limit 1.
      await repo.upsertOutreach(b.id, "live", { airtableSyncStatus: "failed" });
      const failed = await repo.listOutreachByStatus("live", ["sent", "sent_manually"], 1, {
        airtableSyncStatus: "failed",
      });
      expect(failed.map((o) => o.leadId)).toEqual([b.id]);
      await repo.upsertOutreach(a.id, "live", { alertedAt: new Date("2026-11-02T16:00:00Z") });
      const unalerted = await repo.listOutreachByStatus("live", ["sent", "sent_manually"], 1, {
        unalerted: true,
      });
      expect(unalerted.map((o) => o.leadId)).toEqual([b.id]);

      const since = new Date("2026-11-02T00:00:00Z");
      expect(await repo.countOutreachSentSince("live", since)).toBe(1);
      expect(await repo.countOutreachSentSince("live", new Date("2026-10-01T00:00:00Z"))).toBe(2);
      expect(await repo.countOutreachSentSince("dry_run", since)).toBe(1);

      expect(await repo.outreachStatusCounts("live")).toEqual({
        sent: 1,
        sent_manually: 1,
        accepted: 1,
      });
      expect(await repo.outreachStatusCounts("dry_run")).toEqual({ sent: 1 });
    });

    it("finds a lead by its exact LinkedIn URL", async () => {
      const lead = await readyLead("U-1");
      expect(
        (await repo.findLeadByLinkedinUrl("https://www.linkedin.com/in/fixture-lead-U-1"))?.id,
      ).toBe(lead.id);
      expect(await repo.findLeadByLinkedinUrl("https://www.linkedin.com/in/nobody")).toBeNull();
    });

    it("lists leads with their outreach row for this mode in one call (MARKEYE-154)", async () => {
      const a = await readyLead("W-1");
      const b = await readyLead("W-2");
      await readyLead("W-3");
      await repo.upsertOutreach(a.id, "live", { status: "sent" });
      await repo.upsertOutreach(b.id, "dry_run", { status: "accepted" });

      const byIds = await repo.listLeadsWithOutreach("live", { leadIds: ["W-2", "W-1", "W-9"] });
      // Oldest first; unknown ids left out; the other mode's row is not joined.
      expect(byIds.map((x) => [x.lead.leadId, x.outreach?.status ?? null])).toEqual([
        ["W-1", "sent"],
        ["W-2", null],
      ]);
      const byUuids = await repo.listLeadsWithOutreach("dry_run", { leadUuids: [b.id] });
      expect(byUuids.map((x) => [x.lead.id, x.outreach?.status])).toEqual([[b.id, "accepted"]]);
      const byUrls = await repo.listLeadsWithOutreach("live", {
        linkedinUrls: ["https://www.linkedin.com/in/fixture-lead-W-3"],
      });
      expect(byUrls.map((x) => x.lead.leadId)).toEqual(["W-3"]);
      expect(await repo.listLeadsWithOutreach("live", { leadIds: [] })).toEqual([]);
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
