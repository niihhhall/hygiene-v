import { beforeEach, describe, expect, it } from "vitest";
import { planNewRow, planOwnerEdit } from "../../src/agents/airtable-import.agent";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { runAirtableImport } from "../../src/pipeline/airtable-import";
import { inlineSteps } from "../../src/pipeline/lead-hygiene";
import { buildServices, type ReviewSink } from "../../src/pipeline/services";
import {
  ownerChangedFormula,
  type OwnerChangedRow,
} from "../../src/services/airtable-import.service";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { FixtureResponder } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";
import { normalizedLead } from "../helpers/fixtures";

const cfg = { apiToken: "t", baseId: "appTest", table: "Leads" };
const URL1 = "https://www.linkedin.com/in/fixture-owner-1";

const row = (over: {
  recordId?: string;
  leadId?: string | null;
  fields?: Partial<OwnerChangedRow["fields"]>;
}): OwnerChangedRow => ({
  recordId: over.recordId ?? "rec1",
  leadId: over.leadId === undefined ? "L-1" : over.leadId,
  fields: {
    full_name: null,
    job_title: null,
    company_name: null,
    company_domain: null,
    linkedin_url: null,
    linkedin_status: null,
    ...over.fields,
  },
});

const leadView = {
  fullName: "Jane Doe",
  jobTitle: "Owner",
  companyName: "Acme",
  companyDomain: "acme.com",
  linkedinUrl: null as string | null,
  linkedinStatus: "linkedin_not_found",
};

describe("planOwnerEdit", () => {
  it("copies the owner's values and never clears with an empty cell", () => {
    const p = planOwnerEdit(leadView, row({ fields: { company_name: "Acme Ledger CPA" } }));
    expect(p.patch).toEqual({ companyName: "Acme Ledger CPA" });
    expect(p.changes).toEqual([
      { field: "company_name", oldValue: "Acme", newValue: "Acme Ledger CPA" },
    ]);
  });

  it("a new link alone means check again (A)", () => {
    const p = planOwnerEdit(leadView, row({ fields: { linkedin_url: `${URL1}/` } }));
    expect(p.patch).toMatchObject({
      linkedinUrl: URL1,
      linkedinStatus: "present_needs_existence_check",
    });
  });

  it("a new link with linkedin_live is trusted (B)", () => {
    const p = planOwnerEdit(
      leadView,
      row({ fields: { linkedin_url: URL1, linkedin_status: "linkedin_live" } }),
    );
    expect(p.patch).toMatchObject({ linkedinUrl: URL1, linkedinStatus: "linkedin_live" });
  });

  it("keeps the old value for a link that is not a profile, and says so", () => {
    const p = planOwnerEdit(leadView, row({ fields: { linkedin_url: "https://example.com/x" } }));
    expect(p.patch).toEqual({});
    expect(p.invalid).toEqual([{ field: "linkedin_url", value: "https://example.com/x" }]);
  });

  it("sees nothing to do when Airtable already matches Neon", () => {
    const p = planOwnerEdit(
      leadView,
      row({ fields: { full_name: "Jane Doe", company_name: "Acme" } }),
    );
    expect(p.changes).toEqual([]);
  });
});

describe("planNewRow", () => {
  it("creates a lead with an Airtable lead id, unchecked when it has a link", () => {
    const p = planNewRow(
      row({
        leadId: null,
        recordId: "recNew",
        fields: { full_name: "New Person", company_name: "Firm", linkedin_url: URL1 },
      }),
    );
    expect(p).toMatchObject({
      kind: "create",
      missing: [],
      lead: {
        lead_id: "AT-recNew",
        full_name: "New Person",
        linkedin_status: "present_needs_existence_check",
      },
    });
  });

  it("asks for details when a row has neither a name nor a link", () => {
    expect(planNewRow(row({ leadId: null, fields: { company_name: "Firm" } }))).toEqual({
      kind: "needs_details",
      missing: ["full_name", "linkedin_url"],
    });
  });
});

describe("ownerChangedFormula", () => {
  it("only picks rows changed a minute after our own write, or rows we never wrote", () => {
    expect(ownerChangedFormula()).toBe(
      "OR({last_synced_at} = BLANK(), IS_AFTER(LAST_MODIFIED_TIME({full_name},{job_title},{company_name},{company_domain},{linkedin_url},{linkedin_status}), DATEADD({last_synced_at}, 60, 'seconds')))",
    );
  });
});

describe("runAirtableImport", () => {
  let repo: MemoryRepository;
  let clock: FakeClock;
  let synced: string[];
  let patched: unknown[];
  let slack: string[];
  const review: ReviewSink = {
    syncLead: (leadId) => {
      synced.push(leadId);
      return Promise.resolve({ status: "synced", recordId: "rec" });
    },
  };
  const airtable = (records: unknown[]): FixtureResponder => ({
    respond(provider, endpoint, payload) {
      if (provider === "airtable" && endpoint === "/v0/{base}/{table}/owner-changes")
        return { status: 200, body: { records } };
      if (provider === "airtable" && endpoint === "/v0/{base}/{table}/set-lead-id") {
        patched.push(payload);
        return { status: 200, body: { records: [] } };
      }
      return dryRunFixtures.respond(provider, endpoint, payload);
    },
  });
  const run = (records: unknown[]) =>
    runAirtableImport(
      buildServices(parseEnv({ RUN_MODE: "test" }), repo, noopLogger, {
        clock,
        fixtures: airtable(records),
        review,
      }),
      cfg,
      inlineSteps,
      (text) => {
        slack.push(text);
        return Promise.resolve(true);
      },
    );

  beforeEach(async () => {
    clock = new FakeClock(Date.UTC(2026, 9, 31, 10));
    repo = new MemoryRepository(() => new Date(clock.now()));
    synced = [];
    patched = [];
    slack = [];
    await repo.upsertLead(
      normalizedLead({
        lead_id: "L-1",
        full_name: "Jane Doe",
        company_name: "Acme",
        linkedin_url: null,
      }),
    );
  });

  it("copies an owner edit into Neon, logs it, syncs the row back and posts one line", async () => {
    const summary = await run([
      {
        id: "rec1",
        fields: { lead_id: "L-1", linkedin_url: URL1, linkedin_status: "linkedin_live" },
      },
    ]);
    const lead = await repo.getLeadByLeadId("L-1");
    expect(lead).toMatchObject({ linkedinUrl: URL1, linkedinStatus: "linkedin_live" });
    expect(summary.counts.updated).toBe(1);
    expect((await repo.listAirtableChanges(10)).map((c) => c.field).sort()).toEqual([
      "linkedin_status",
      "linkedin_url",
    ]);
    expect(synced).toEqual(["L-1"]);
    expect(slack).toEqual(["[DRY RUN] From Airtable: 1 leads updated."]);
  });

  it("does nothing and posts nothing when no row changed", async () => {
    const summary = await run([]);
    expect(summary.rows).toBe(0);
    expect(synced).toEqual([]);
    expect(slack).toEqual([]);
  });

  it("refreshes a row that matches Neon without logging a change", async () => {
    await run([{ id: "rec1", fields: { lead_id: "L-1", full_name: "Jane Doe" } }]);
    expect(await repo.listAirtableChanges(10)).toEqual([]);
    expect(synced).toEqual(["L-1"]);
    expect(slack).toEqual([]);
  });

  it("creates a lead from a new Airtable row and writes our lead id into that row", async () => {
    const summary = await run([
      {
        id: "recNew",
        fields: { full_name: "New Person", company_name: "Firm", linkedin_url: URL1 },
      },
    ]);
    expect(summary.counts.created).toBe(1);
    expect(await repo.getLeadByLeadId("AT-recNew")).toMatchObject({
      linkedinUrl: URL1,
      linkedinStatus: "present_needs_existence_check",
      airtableRecordId: "recNew",
    });
    expect(patched).toEqual([{ recordId: "recNew", leadId: "AT-recNew" }]);
    expect(synced).toEqual(["AT-recNew"]);
  });

  it("refuses a duplicate new row and notes it only once", async () => {
    const dup = [{ id: "recDup", fields: { full_name: "jane doe", company_name: "ACME" } }];
    const first = await run(dup);
    expect(first.counts.duplicates).toBe(1);
    expect(await repo.getLeadByLeadId("AT-recDup")).toBeNull();
    const second = await run(dup);
    expect(second.counts.duplicates).toBe(0);
    expect(
      (await repo.listAirtableChanges(10)).filter((c) => c.action === "duplicate"),
    ).toHaveLength(1);
  });
});
