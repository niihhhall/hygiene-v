import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { noopLogger } from "../../src/lib/logger";
import {
  REVIEWER_OWNED_FIELDS,
  SYSTEM_OWNED_FIELDS,
  createAirtableSink,
  sweepAirtable,
  syncLeadsToAirtable,
  toAirtableFields,
  upsertAirtableBatch,
} from "../../src/services/airtable.service";
import { OUTREACH_OWNED_FIELDS } from "../../src/services/airtable-outreach.service";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";
import { normalizedLead } from "../helpers/fixtures";

const cfg = { apiToken: "test-only-fake-credential-123", baseId: "appBASE", table: "Leads" };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function setup(f: typeof fetch) {
  const repo = new MemoryRepository();
  const clock = new FakeClock(Date.UTC(2026, 9, 23, 12));
  const ctx: CallContext = {
    repo,
    logger: noopLogger,
    mode: "live",
    fetch: f,
    clock,
    retry: { maxAttempts: 2, random: () => 0 },
  };
  return { repo, clock, ctx };
}

describe("Airtable sync", () => {
  it("writes exactly the system-owned fields and never reviewer fields", async () => {
    const repo = new MemoryRepository();
    const { lead } = await repo.upsertLead(normalizedLead());
    const fields = toAirtableFields(lead, new Date("2026-10-23T12:00:00Z"));
    expect(Object.keys(fields).sort()).toEqual([...SYSTEM_OWNED_FIELDS].sort());
    for (const f of REVIEWER_OWNED_FIELDS) expect(fields).not.toHaveProperty(f);
    expect(fields).toMatchObject({
      lead_id: "L-1",
      last_synced_at: "2026-10-23T12:00:00.000Z",
      tier: null,
    });
  });

  it("never writes the outreach-owned fields, so the hygiene sync cannot overwrite them", async () => {
    const owned: readonly string[] = SYSTEM_OWNED_FIELDS;
    for (const f of OUTREACH_OWNED_FIELDS) expect(owned).not.toContain(f);
    const repo = new MemoryRepository();
    const { lead } = await repo.upsertLead(normalizedLead());
    const keys = Object.keys(toAirtableFields(lead, new Date("2026-10-29T12:00:00Z")));
    expect(keys.filter((k) => k.startsWith("li_"))).toEqual([]);
  });

  it("upserts on lead_id with the documented request shape", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(200, { records: [{ id: "recA", fields: { lead_id: "L-1" } }] })),
    );
    const { repo, ctx, clock } = setup(f);
    const { lead } = await repo.upsertLead(normalizedLead());
    const out = await upsertAirtableBatch(cfg, [lead], ctx, clock);
    expect(out).toEqual([{ leadId: "L-1", status: "synced", recordId: "recA" }]);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://api.airtable.com/v0/appBASE/Leads");
    expect(init?.method).toBe("PATCH");
    const body = JSON.parse(init?.body as string) as {
      performUpsert: unknown;
      records: { fields: Record<string, unknown> }[];
      typecast: boolean;
    };
    expect(body.performUpsert).toEqual({ fieldsToMergeOn: ["lead_id"] });
    expect(body.records[0]?.fields).not.toHaveProperty("reviewer_notes");
    expect((init?.headers as Record<string, string>)["authorization"]).toBe(
      `Bearer ${cfg.apiToken}`,
    );
  });

  it("does not store names or emails in the provider log", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { records: [] })));
    const { repo, ctx, clock } = setup(f);
    const insert = vi.spyOn(repo, "insertProviderResponse");
    const { lead } = await repo.upsertLead(normalizedLead());
    await upsertAirtableBatch(cfg, [lead], ctx, clock);
    const stored = JSON.stringify(insert.mock.calls.map((c) => c[0].requestPayload));
    expect(stored).not.toContain("Jane");
    expect(stored).toContain("L-1");
  });

  it("refuses batches over 10 records", async () => {
    const { repo, ctx } = setup(vi.fn<typeof fetch>());
    const leads = await Promise.all(
      Array.from({ length: 11 }, (_, i) =>
        repo.upsertLead(normalizedLead({ lead_id: `L-${i}` })).then((r) => r.lead),
      ),
    );
    await expect(upsertAirtableBatch(cfg, leads, ctx)).rejects.toThrow(RangeError);
  });

  it("retries 429 then reports failure without throwing", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(429, { error: "RATE_LIMIT" })));
    const { repo, ctx } = setup(f);
    const { lead } = await repo.upsertLead(normalizedLead());
    expect(await upsertAirtableBatch(cfg, [lead], ctx)).toEqual([
      { leadId: "L-1", status: "failed", recordId: null, error: "HTTP 429" },
    ]);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("sink returns synced/failed for the workflow", async () => {
    const ok = setup(
      vi.fn<typeof fetch>(() =>
        Promise.resolve(json(200, { records: [{ id: "recZ", fields: { lead_id: "L-1" } }] })),
      ),
    );
    await ok.repo.upsertLead(normalizedLead());
    expect(await createAirtableSink(cfg, ok.repo, ok.clock).syncLead("L-1", ok.ctx)).toEqual({
      status: "synced",
      recordId: "recZ",
    });
    const bad = setup(
      vi.fn<typeof fetch>(() => Promise.resolve(json(422, { error: "UNKNOWN_FIELD_NAME" }))),
    );
    await bad.repo.upsertLead(normalizedLead());
    expect(await createAirtableSink(cfg, bad.repo).syncLead("L-1", bad.ctx)).toEqual({
      status: "failed",
      error: "HTTP 422",
    });
  });

  it("sweep re-syncs failed and pending completed leads in batches", async () => {
    const f = vi.fn<typeof fetch>((_u, init) => {
      const body = JSON.parse(init?.body as string) as {
        records: { fields: { lead_id: string } }[];
      };
      return Promise.resolve(
        json(200, {
          records: body.records.map((r) => ({ id: `rec_${r.fields.lead_id}`, fields: r.fields })),
        }),
      );
    });
    const { repo, ctx, clock } = setup(f);
    for (let i = 0; i < 12; i++) {
      const { lead } = await repo.upsertLead(normalizedLead({ lead_id: `L-${i}` }));
      await repo.updateLead(lead.id, {
        hygieneStatus: i < 11 ? "complete" : "running",
        airtableSyncStatus: i % 2 ? "failed" : "pending",
      });
    }
    const out = await sweepAirtable(cfg, repo, ctx, { clock });
    expect(out).toEqual({ attempted: 11, synced: 11, failed: 0 });
    expect(f).toHaveBeenCalledTimes(2);
    expect(await repo.getLeadByLeadId("L-3")).toMatchObject({
      airtableSyncStatus: "synced",
      airtableRecordId: "rec_L-3",
    });
    expect((await repo.getLeadByLeadId("L-11"))?.airtableSyncStatus).toBe("failed");
  });

  it("syncs freshly imported leads regardless of hygiene status and records failures", async () => {
    let call = 0;
    const f = vi.fn<typeof fetch>((_u, init) => {
      call++;
      if (call > 2) return Promise.resolve(json(422, { error: "INVALID_VALUE" }));
      const body = JSON.parse(init?.body as string) as {
        records: { fields: { lead_id: string } }[];
      };
      return Promise.resolve(
        json(200, {
          records: body.records.map((r) => ({ id: `rec_${r.fields.lead_id}`, fields: r.fields })),
        }),
      );
    });
    const { repo, ctx, clock } = setup(f);
    const leads = [];
    for (let i = 0; i < 23; i++)
      leads.push((await repo.upsertLead(normalizedLead({ lead_id: `N-${i}` }))).lead);
    const out = await syncLeadsToAirtable(cfg, repo, leads, ctx, clock);
    expect(out).toEqual({ attempted: 23, synced: 20, failed: 3 });
    expect(await repo.getLeadByLeadId("N-0")).toMatchObject({
      hygieneStatus: "pending",
      airtableSyncStatus: "synced",
      airtableRecordId: "rec_N-0",
    });
    expect((await repo.getLeadByLeadId("N-22"))?.airtableSyncStatus).toBe("failed");
  });
});
