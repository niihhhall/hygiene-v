/**
 * Free-plan budget (MARKEYE-154): with 20 leads a day and many owner marks, no single step
 * may make more than STEP_CALL_BUDGET outside calls (database queries + provider fetches).
 */
import { describe, expect, it } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { runOutreachDay, runScout } from "../../src/pipeline/linkedin-outreach";
import { buildOutreachServices } from "../../src/pipeline/outreach-services";
import {
  meteredFixtures,
  meteredRepo,
  meteredSteps,
  overBudget,
  type CallMeter,
} from "../helpers/call-budget";
import { FakeClock } from "../helpers/fake-clock";
import { addLead, CountingFixtures, ok, seeded } from "../helpers/outreach";
import { normalizedLead } from "../helpers/fixtures";
import { runAirtableImport } from "../../src/pipeline/airtable-import";
import { runLinkedInVerifyDay, VERIFY_MAX_POLLS } from "../../src/pipeline/linkedin-verify";
import { buildServices, type ReviewSink } from "../../src/pipeline/services";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { FixtureResponder } from "../../src/services/provider-client";

const cfg = { apiToken: "t", baseId: "appTest", table: "Leads" };

/** The real review sink reads the lead and makes one Airtable call (fetch + log row). */
function meteredReview(meter: CallMeter): ReviewSink {
  return {
    syncLead: (leadId) => {
      meter.count += 3;
      return Promise.resolve({ status: "synced", recordId: `rec_${leadId}` });
    },
  };
}

const vlead = (n: number) =>
  normalizedLead({
    lead_id: `V-${String(n).padStart(2, "0")}`,
    full_name: `Test Lead${String(n)}`,
    first_name: "Test",
    last_name: `Lead${String(n)}`,
    company_name: `Example Firm ${String(n)}`,
    company_domain: `examplefirm${String(n)}.com`,
    linkedin_url: `https://www.linkedin.com/in/fixture-lead-${String(n)}`,
    linkedin_status: "present_needs_existence_check",
  });

/** Thursday 2026-10-29 08:59 New York. */
const THU_0859 = Date.UTC(2026, 9, 29, 12, 59);

async function setup(opts: { leads: number; ownerMarks: number; pendingSent?: number }) {
  const meter: CallMeter = { count: 0 };
  const clock = new FakeClock(THU_0859);
  const raw = new MemoryRepository(() => new Date(clock.now()));
  for (let i = 1; i <= opts.leads; i++) await addLead(raw, i);
  // Owner marks: the last `ownerMarks` leads were invited by hand.
  const marked = Array.from({ length: opts.ownerMarks }, (_, i) => opts.leads - i);
  const fixtures = new CountingFixtures(clock);
  fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ok({ isConnection: false }));
  fixtures.override("heyreach", "/campaign/AddLeadsToCampaignV2", () =>
    ok({ addedLeadsCount: 1, updatedLeadsCount: 0, failedLeadsCount: 0 }),
  );
  fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () =>
    ok({
      records: marked.map((n) => ({
        id: `rec_T-${String(n).padStart(2, "0")}`,
        fields: { lead_id: `T-${String(n).padStart(2, "0")}` },
      })),
    }),
  );
  const repo = meteredRepo(raw, meter);
  const s = buildOutreachServices(
    parseEnv({ LINKEDIN_DAILY_LIMIT: "20", LINKEDIN_SEND_WEEKENDS: "true" }),
    repo,
    noopLogger,
    {
      clock,
      fixtures: meteredFixtures(fixtures, meter),
      random: seeded(3),
    },
  );
  const steps = meteredSteps(meter, (at) => {
    const ms = Date.parse(at) - clock.now();
    if (ms > 0) clock.advance(ms);
  });
  return { s, steps, raw, clock, fixtures };
}

describe("free-plan call budget per step", () => {
  it("a 20-lead send day with 20 owner marks stays under budget in every step", async () => {
    const { s, steps } = await setup({ leads: 45, ownerMarks: 20 });
    const summary = await runOutreachDay(s, steps);
    expect(summary.sent).toBe(20);
    expect(overBudget(steps.perStep)).toEqual([]);
  });

  it("a scout run with 60 pending requests stays under budget in every step", async () => {
    const { s, steps, clock } = await setup({ leads: 80, ownerMarks: 20 });
    const day = 24 * 60 * 60 * 1000;
    for (let d = 0; d < 3; d++) {
      // Each run starts at 08:59 New York (Thursday, Friday, Saturday).
      clock.advance(THU_0859 + d * day - clock.now());
      await runOutreachDay(s, steps);
    }
    steps.perStep.clear();
    const summary = await runScout(s, steps, { summary: true });
    // 60 sent over three days (Saturday included) plus the 20 owner marks.
    expect(summary.checked).toBe(80);
    expect(overBudget(steps.perStep)).toEqual([]);
  });
});

describe("free-plan call budget: daily LinkedIn check and Airtable import", () => {
  it("a 20-lead check with slow Bright Data and 10 Airtable recoveries stays under budget", async () => {
    const meter: CallMeter = { count: 0 };
    const clock = new FakeClock(Date.UTC(2026, 9, 31, 11));
    const raw = new MemoryRepository(() => new Date(clock.now()));
    for (let n = 1; n <= 30; n++) {
      const { lead } = await raw.upsertLead(vlead(n));
      // Leads 21 to 30: checked earlier, their Airtable write failed.
      if (n > 20)
        await raw.updateLead(lead.id, {
          linkedinStatus: "linkedin_live",
          airtableSyncStatus: "failed",
          airtableRecordId: `rec${String(n)}`,
        });
      else await raw.updateLead(lead.id, { airtableRecordId: `rec${String(n)}` });
      clock.advance(1000);
    }
    // Worst case: every profile needs every poll, then the download.
    const fixtures: FixtureResponder = {
      respond(provider, endpoint, payload) {
        const p = payload as { url?: string; snapshotId?: string; poll?: number };
        if (provider === "brightdata" && endpoint === "/datasets/v3/scrape")
          return { status: 202, body: { snapshot_id: `snap-${p.url?.split("-").pop() ?? ""}` } };
        if (provider === "brightdata" && endpoint === "/datasets/v3/progress")
          return {
            status: 200,
            body: { status: p.poll === VERIFY_MAX_POLLS - 1 ? "ready" : "running" },
          };
        if (provider === "brightdata" && endpoint === "/datasets/v3/snapshot") {
          const n = p.snapshotId?.replace("snap-", "") ?? "";
          return {
            status: 200,
            body: [
              {
                id: "x",
                name: `Test Lead${n}`,
                position: "Founder",
                current_company: { name: `Example Firm ${n}` },
                url: "u",
              },
            ],
          };
        }
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/{record}")
          return { status: 200, body: { id: "rec", fields: {} } };
        return dryRunFixtures.respond(provider, endpoint, payload);
      },
    };
    const s = buildServices(parseEnv({ RUN_MODE: "test" }), meteredRepo(raw, meter), noopLogger, {
      clock,
      fixtures: meteredFixtures(fixtures, meter),
      review: meteredReview(meter),
    });
    const steps = meteredSteps(meter);
    const summary = await runLinkedInVerifyDay(s, steps, {
      limit: 20,
      date: "2026-10-31",
      notify: () => Promise.resolve(true),
      airtable: cfg,
    });
    expect(summary.counts.live).toBe(20);
    expect(summary.airtable.synced).toBe(30);
    expect(overBudget(steps.perStep)).toEqual([]);
  });

  it("an import of 20 owner edits and 5 new rows stays under budget", async () => {
    const meter: CallMeter = { count: 0 };
    const clock = new FakeClock(Date.UTC(2026, 9, 31, 10));
    const raw = new MemoryRepository(() => new Date(clock.now()));
    for (let n = 1; n <= 20; n++) await raw.upsertLead(vlead(n));
    const records = [
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `rec${String(i + 1)}`,
        fields: {
          lead_id: `V-${String(i + 1).padStart(2, "0")}`,
          job_title: "Managing Partner",
          linkedin_url: `https://www.linkedin.com/in/fixture-new-${String(i + 1)}`,
        },
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `recNew${String(i)}`,
        fields: { full_name: `New Person${String(i)}`, company_name: `New Firm ${String(i)}` },
      })),
    ];
    const fixtures: FixtureResponder = {
      respond(provider, endpoint, payload) {
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/owner-changes")
          return { status: 200, body: { records } };
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/set-lead-id")
          return { status: 200, body: { records: [] } };
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/{record}") {
          const id = (payload as { recordId?: string }).recordId;
          return {
            status: 200,
            body: { id, fields: records.find((r) => r.id === id)?.fields ?? {} },
          };
        }
        return dryRunFixtures.respond(provider, endpoint, payload);
      },
    };
    const s = buildServices(parseEnv({ RUN_MODE: "test" }), meteredRepo(raw, meter), noopLogger, {
      clock,
      fixtures: meteredFixtures(fixtures, meter),
      review: meteredReview(meter),
    });
    const steps = meteredSteps(meter);
    const summary = await runAirtableImport(s, cfg, steps, () => Promise.resolve(true));
    expect(summary.counts.updated).toBe(20);
    expect(summary.counts.created).toBe(5);
    expect(summary.synced).toHaveLength(25);
    expect(overBudget(steps.perStep)).toEqual([]);
  });
});
