import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { ResponseShapeError } from "../../src/lib/errors";
import { noopLogger } from "../../src/lib/logger";
import {
  OUTREACH_OWNED_FIELDS,
  SENT_MANUALLY_MAX_PAGES,
  formulaString,
  listOwnerSentManually,
  readOwnerFields,
  writeOutreachFields,
} from "../../src/services/airtable-outreach.service";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const cfg = { apiToken: "test-only-fake-credential-789", baseId: "appBASE", table: "Leads" };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function live(f: typeof fetch) {
  const repo = new MemoryRepository();
  const ctx: CallContext = {
    repo,
    logger: noopLogger,
    mode: "live",
    fetch: f,
    clock: new FakeClock(Date.UTC(2026, 9, 29, 14)),
    retry: { maxAttempts: 2, random: () => 0 },
  };
  return { repo, ctx };
}

const urlOf = (f: ReturnType<typeof vi.fn<typeof fetch>>, i = 0) => {
  const u = f.mock.calls[i]?.[0];
  return new URL(typeof u === "string" ? u : "https://invalid.example");
};

describe("readOwnerFields", () => {
  it("looks up one lead by lead_id with only the two owner fields", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json(200, {
          records: [
            {
              id: "rec1",
              fields: { lead_id: "L-1", linkedin_status: "linkedin_live", li_request_status: "" },
            },
          ],
        }),
      ),
    );
    const { ctx } = live(f);
    expect(await readOwnerFields(cfg, "L-1", ctx)).toEqual({
      found: true,
      linkedinStatus: "linkedin_live",
      liRequestStatus: null,
    });
    const url = urlOf(f);
    expect(url.pathname).toBe("/v0/appBASE/Leads");
    expect(url.searchParams.get("filterByFormula")).toBe('{lead_id}="L-1"');
    expect(url.searchParams.getAll("fields[]")).toEqual(["linkedin_status", "li_request_status"]);
    expect(url.searchParams.get("maxRecords")).toBe("1");
  });

  it("escapes quotes and backslashes in the lead id", async () => {
    expect(formulaString('a"b\\c')).toBe('"a\\"b\\\\c"');
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { records: [] })));
    const { ctx } = live(f);
    expect(await readOwnerFields(cfg, 'L-"1', ctx)).toEqual({
      found: false,
      linkedinStatus: null,
      liRequestStatus: null,
    });
    expect(urlOf(f).searchParams.get("filterByFormula")).toBe('{lead_id}="L-\\"1"');
  });

  it("throws when Airtable fails, so the caller retries later", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(503, { error: "down" })));
    const { ctx } = live(f);
    await expect(readOwnerFields(cfg, "L-1", ctx)).rejects.toThrow();
  });

  it("answers from the fixture in dry run without fetch", async () => {
    const f = vi.fn<typeof fetch>();
    const ctx: CallContext = {
      repo: new MemoryRepository(),
      logger: noopLogger,
      mode: "dry_run",
      fetch: f,
      fixtures: dryRunFixtures,
    };
    expect(await readOwnerFields(cfg, "DRY-1", ctx)).toEqual({
      found: true,
      linkedinStatus: "linkedin_live",
      liRequestStatus: null,
    });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("writeOutreachFields", () => {
  it("updates only the three outreach fields on existing records by id, in tens", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { records: [] })));
    const { ctx, repo } = live(f);
    const insert = vi.spyOn(repo, "insertProviderResponse");
    const rows = Array.from({ length: 12 }, (_, i) => ({
      leadId: `L-${String(i)}`,
      recordId: `rec${String(i)}`,
      status: "sent" as const,
      sentAt: new Date("2026-10-29T14:00:00Z"),
      acceptedAt: i === 0 ? new Date("2026-10-30T14:00:00Z") : null,
    }));
    const out = await writeOutreachFields(cfg, rows, ctx);
    expect(out).toHaveLength(12);
    expect(out.every((r) => r.status === "synced")).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
    const init = f.mock.calls[0]?.[1];
    expect(init?.method).toBe("PATCH");
    const body = JSON.parse(init?.body as string) as {
      performUpsert?: unknown;
      typecast: boolean;
      records: { id: string; fields: Record<string, unknown> }[];
    };
    // No upsert: a missing record must never be created as a stub.
    expect(body.performUpsert).toBeUndefined();
    expect(body.typecast).toBe(true);
    expect(body.records).toHaveLength(10);
    for (const r of body.records)
      expect(Object.keys(r.fields).sort()).toEqual([...OUTREACH_OWNED_FIELDS].sort());
    expect(body.records[0]?.id).toBe("rec0");
    expect(body.records[0]?.fields).toEqual({
      li_request_status: "sent",
      li_request_sent_at: "2026-10-29T14:00:00.000Z",
      li_accepted_at: "2026-10-30T14:00:00.000Z",
    });
    expect(body.records[1]?.fields["li_accepted_at"]).toBeNull();
    const stored = insert.mock.calls[0]?.[0].requestPayload as { rows: unknown[] };
    expect(stored.rows[0]).toEqual({ leadId: "L-0", status: "sent" });
  });

  it("returns failed rows instead of throwing", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(422, { error: "UNKNOWN_FIELD_NAME" })),
    );
    const { ctx } = live(f);
    expect(
      await writeOutreachFields(
        cfg,
        [{ leadId: "L-1", recordId: "rec1", status: "sent", sentAt: null, acceptedAt: null }],
        ctx,
      ),
    ).toEqual([{ leadId: "L-1", status: "failed", error: "HTTP 422" }]);
  });

  it("leaves a record the owner marked sent_manually alone and writes the rest", async () => {
    const f = vi.fn<typeof fetch>((input) => {
      const url = new URL(typeof input === "string" ? input : "https://invalid.example");
      return Promise.resolve(
        url.searchParams.has("filterByFormula")
          ? json(200, {
              records: [{ id: "rec1", fields: { li_request_status: "sent_manually" } }],
            })
          : json(200, { records: [] }),
      );
    });
    const { ctx } = live(f);
    const row = { sentAt: null, acceptedAt: null };
    const out = await writeOutreachFields(
      cfg,
      [
        { ...row, leadId: "L-1", recordId: "rec1", status: "scheduled" },
        { ...row, leadId: "L-2", recordId: "rec2", status: "not_sent" },
        { ...row, leadId: "L-3", recordId: "rec3", status: "sent" },
      ],
      ctx,
    );
    expect(out).toEqual([
      { leadId: "L-1", status: "owner_marked" },
      { leadId: "L-2", status: "synced" },
      { leadId: "L-3", status: "synced" },
    ]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(urlOf(f, 0).searchParams.get("filterByFormula")).toBe(
      'AND(OR(RECORD_ID()="rec1",RECORD_ID()="rec2"),{li_request_status}="sent_manually")',
    );
    const body = JSON.parse(f.mock.calls[1]?.[1]?.body as string) as {
      records: { id: string }[];
    };
    expect(body.records.map((r) => r.id)).toEqual(["rec2", "rec3"]);
  });

  it("writes nothing for the batch when the owner guard read fails or is unreadable", async () => {
    for (const answer of [
      json(503, { error: "down" }),
      json(200, { records: "nope" }),
      json(200, {}),
      json(200, { records: [{ fields: { li_request_status: "sent_manually" } }] }),
    ]) {
      const f = vi.fn<typeof fetch>(() => Promise.resolve(answer.clone()));
      const { ctx } = live(f);
      const out = await writeOutreachFields(
        cfg,
        [{ leadId: "L-1", recordId: "rec1", status: "not_sent", sentAt: null, acceptedAt: null }],
        ctx,
      );
      expect(out).toMatchObject([{ leadId: "L-1", status: "failed" }]);
      expect(out[0]?.error).toMatch(/^owner guard: /);
      expect(f.mock.calls.every((c) => c[1]?.method !== "PATCH")).toBe(true);
    }
  });

  it("skips a lead with no Airtable record id without calling Airtable", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { records: [] })));
    const { ctx } = live(f);
    expect(
      await writeOutreachFields(
        cfg,
        [{ leadId: "L-1", recordId: null, status: "scheduled", sentAt: null, acceptedAt: null }],
        ctx,
      ),
    ).toEqual([{ leadId: "L-1", status: "failed", error: "no Airtable record id" }]);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("listOwnerSentManually", () => {
  it("pages through records marked sent_manually by the owner", async () => {
    const pages = [
      { records: [{ fields: { lead_id: "L-1" } }, { fields: {} }], offset: "next" },
      { records: [{ fields: { lead_id: "L-2" } }] },
    ];
    let i = 0;
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, pages[i++])));
    const { ctx } = live(f);
    expect(await listOwnerSentManually(cfg, ctx)).toEqual(["L-1", "L-2"]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(urlOf(f, 0).searchParams.get("filterByFormula")).toBe(
      '{li_request_status}="sent_manually"',
    );
    expect(urlOf(f, 0).searchParams.getAll("fields[]")).toEqual(["lead_id"]);
    expect(urlOf(f, 1).searchParams.get("offset")).toBe("next");
  });

  it("throws instead of returning a partial list past the page cap", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(200, { records: [{ fields: { lead_id: "L-1" } }], offset: "more" })),
    );
    const { ctx } = live(f);
    await expect(listOwnerSentManually(cfg, ctx)).rejects.toBeInstanceOf(ResponseShapeError);
    expect(f).toHaveBeenCalledTimes(SENT_MANUALLY_MAX_PAGES);
  });

  it("throws on an unreadable page or one without records", async () => {
    for (const body of [{ records: "nope" }, {}]) {
      const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, body)));
      const { ctx } = live(f);
      await expect(listOwnerSentManually(cfg, ctx)).rejects.toBeInstanceOf(ResponseShapeError);
    }
  });
});
