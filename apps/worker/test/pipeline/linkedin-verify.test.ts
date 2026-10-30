import { beforeEach, describe, expect, it } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { inlineSteps } from "../../src/pipeline/lead-hygiene";
import { runLinkedInVerifyDay, verifyOneLinkedIn } from "../../src/pipeline/linkedin-verify";
import { buildServices, type ReviewSink } from "../../src/pipeline/services";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { FixtureResponder, FixtureResponse } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";
import { normalizedLead } from "../helpers/fixtures";

const url = (n: number) => `https://www.linkedin.com/in/fixture-lead-${String(n)}`;

/** Bright Data answers per profile link; everything else from the dry-run fixtures. */
function brightData(answers: Record<number, FixtureResponse>): FixtureResponder {
  return {
    respond(provider, endpoint, payload) {
      if (provider === "brightdata" && endpoint === "/datasets/v3/scrape") {
        const asked = JSON.stringify(payload);
        for (const [n, res] of Object.entries(answers))
          if (asked.includes(`fixture-lead-${n}"`)) return res;
      }
      return dryRunFixtures.respond(provider, endpoint, payload);
    },
  };
}

const live = (name: string, company: string): FixtureResponse => ({
  status: 200,
  body: [{ id: "x", name, position: "Founder", current_company: { name: company }, url: "u" }],
});
const notFound: FixtureResponse = { status: 200, body: [{ error_code: "dead_page" }] };
const unavailable: FixtureResponse = { status: 503, body: {} };

describe("runLinkedInVerifyDay", () => {
  let repo: MemoryRepository;
  let clock: FakeClock;
  let synced: string[];
  let slack: string[];
  const review: ReviewSink = {
    syncLead: (leadId) => {
      synced.push(leadId);
      return Promise.resolve({ status: "synced", recordId: `rec_${leadId}` });
    },
  };
  const services = (fixtures: FixtureResponder) =>
    buildServices(parseEnv({ RUN_MODE: "test" }), repo, noopLogger, {
      clock,
      fixtures,
      review,
    });
  const run = (fixtures: FixtureResponder, limit = 20) =>
    runLinkedInVerifyDay(services(fixtures), inlineSteps, {
      limit,
      date: "2026-10-31",
      notify: (text) => {
        slack.push(text);
        return Promise.resolve(true);
      },
    });

  beforeEach(async () => {
    clock = new FakeClock(Date.UTC(2026, 9, 31, 11));
    repo = new MemoryRepository(() => new Date(clock.now()));
    synced = [];
    slack = [];
    for (let n = 1; n <= 4; n++) {
      await repo.upsertLead(
        normalizedLead({
          lead_id: `T-0${String(n)}`,
          full_name: `Test Lead${String(n)}`,
          first_name: "Test",
          last_name: `Lead${String(n)}`,
          company_name: `Example Firm ${String(n)}`,
          company_domain: `examplefirm${String(n)}.com`,
          linkedin_url: url(n),
          linkedin_status: "present_needs_existence_check",
        }),
      );
      clock.advance(1000);
    }
  });

  const status = async (id: string) => (await repo.getLeadByLeadId(id))?.linkedinStatus;

  it("checks the oldest unchecked leads, stores each outcome, syncs Airtable and posts one line", async () => {
    const summary = await run(
      brightData({
        1: live("Test Lead1", "Example Firm 1"),
        2: live("Test Lead2", "Unrelated Bakery"),
        3: notFound,
        4: live("Test Lead4", "Example Firm 4"),
      }),
      3,
    );
    expect(summary.results.map((r) => [r.leadId, r.outcome])).toEqual([
      ["T-01", "live"],
      ["T-02", "review"],
      ["T-03", "not_found"],
    ]);
    expect(await status("T-01")).toBe("linkedin_live");
    expect(await status("T-02")).toBe("linkedin_unknown");
    expect((await repo.getLeadByLeadId("T-02"))?.nextAction).toBe("manual_review");
    expect(await status("T-03")).toBe("linkedin_not_found");
    // Over the daily limit: left for tomorrow.
    expect(await status("T-04")).toBe("present_needs_existence_check");
    expect(synced).toEqual(["T-01", "T-02", "T-03"]);
    expect((await repo.getLeadByLeadId("T-01"))?.airtableSyncStatus).toBe("synced");
    expect(slack).toEqual([
      "[DRY RUN] LinkedIn check 2026-10-31: 3 checked, 1 live, 1 for your review, 1 not found. Review in Airtable: Test Lead2.",
    ]);
  });

  it("retries an unreadable profile the next day, then sends it to review", async () => {
    const fx = brightData({ 1: unavailable, 2: unavailable, 3: unavailable, 4: unavailable });
    const first = await run(fx, 1);
    expect(first.results[0]).toMatchObject({ leadId: "T-01", outcome: "retry" });
    expect(await status("T-01")).toBe("present_needs_existence_check");
    expect(synced).toEqual([]);

    clock.advance(24 * 60 * 60 * 1000);
    const second = await run(fx, 1);
    expect(second.results[0]).toMatchObject({ leadId: "T-01", outcome: "review" });
    expect(await status("T-01")).toBe("linkedin_unknown");
  });

  it("does not apply an answer when the owner changed the link while Bright Data worked", async () => {
    const lead = await repo.getLeadByLeadId("T-01");
    const moving: FixtureResponder = {
      respond(provider, endpoint, payload) {
        if (provider === "brightdata" && endpoint === "/datasets/v3/scrape" && lead)
          void repo.updateLead(lead.id, { linkedinUrl: "https://www.linkedin.com/in/fixture-new" });
        return brightData({ 1: live("Test Lead1", "Example Firm 1") }).respond(
          provider,
          endpoint,
          payload,
        );
      },
    };
    const summary = await run(moving, 1);
    expect(summary.results[0]).toMatchObject({ leadId: "T-01", outcome: "retry" });
    expect(await status("T-01")).toBe("present_needs_existence_check");
  });

  it("never overwrites a row the owner just edited in Airtable; the lead waits, unsent", async () => {
    const lead = await repo.getLeadByLeadId("T-01");
    if (lead) await repo.updateLead(lead.id, { airtableRecordId: "recT01" });
    const fx = brightData({ 1: live("Test Lead1", "Example Firm 1") });
    const withEdit: FixtureResponder = {
      respond(provider, endpoint, payload) {
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/{record}")
          return {
            status: 200,
            body: { id: "recT01", fields: { company_name: "Fixed Firm Name" } },
          };
        return fx.respond(provider, endpoint, payload);
      },
    };
    const summary = await runLinkedInVerifyDay(services(withEdit), inlineSteps, {
      limit: 1,
      date: "2026-10-31",
      notify: () => Promise.resolve(true),
      airtable: { apiToken: "t", baseId: "appTest", table: "Leads" },
    });
    expect(summary.results[0]).toMatchObject({ outcome: "live", airtable: "skipped" });
    expect(synced).toEqual([]);
    expect((await repo.getLeadByLeadId("T-01"))?.airtableSyncStatus).toBe("owner_edit");
  });

  it("retries a failed Airtable write on the next run even though Airtable still says unchecked", async () => {
    const lead = await repo.getLeadByLeadId("T-01");
    if (lead) await repo.updateLead(lead.id, { airtableRecordId: "recT01" });
    let down = true;
    const fx = brightData({ 1: live("Test Lead1", "Example Firm 1") });
    const stillUnchecked: FixtureResponder = {
      respond(provider, endpoint, payload) {
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/{record}")
          return {
            status: 200,
            body: { id: "recT01", fields: { linkedin_status: "present_needs_existence_check" } },
          };
        // Nobody changed the status by hand: it is our own write not done yet.
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/status-owner-check")
          return { status: 200, body: { records: [] } };
        return fx.respond(provider, endpoint, payload);
      },
    };
    const flakySink: ReviewSink = {
      syncLead: (leadId) => {
        if (down) return Promise.reject(new Error("airtable down"));
        synced.push(leadId);
        return Promise.resolve({ status: "synced", recordId: "recT01" });
      },
    };
    const s = buildServices(parseEnv({ RUN_MODE: "test" }), repo, noopLogger, {
      clock,
      fixtures: stillUnchecked,
      review: flakySink,
    });
    const opts = {
      limit: 1,
      date: "2026-10-31",
      notify: () => Promise.resolve(true),
      airtable: { apiToken: "t", baseId: "appTest", table: "Leads" },
    };
    await runLinkedInVerifyDay(s, inlineSteps, opts);
    expect((await repo.getLeadByLeadId("T-01"))?.airtableSyncStatus).toBe("failed");
    down = false;
    // The second run also checks the next lead (T-02); T-01's failed write is retried too.
    await runLinkedInVerifyDay(s, inlineSteps, opts);
    expect(synced).toContain("T-01");
    expect((await repo.getLeadByLeadId("T-01"))?.airtableSyncStatus).toBe("synced");
  });

  it("keeps the owner's own 'check again' in Airtable and does not overwrite it", async () => {
    const lead = await repo.getLeadByLeadId("T-01");
    if (lead) await repo.updateLead(lead.id, { airtableRecordId: "recT01" });
    const fx = brightData({ 1: live("Test Lead1", "Example Firm 1") });
    const ownerAsked: FixtureResponder = {
      respond(provider, endpoint, payload) {
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/{record}")
          return {
            status: 200,
            body: { id: "recT01", fields: { linkedin_status: "present_needs_existence_check" } },
          };
        if (provider === "airtable" && endpoint === "/v0/{base}/{table}/status-owner-check")
          return { status: 200, body: { records: [{ id: "recT01", fields: {} }] } };
        return fx.respond(provider, endpoint, payload);
      },
    };
    const summary = await runLinkedInVerifyDay(services(ownerAsked), inlineSteps, {
      limit: 1,
      date: "2026-10-31",
      notify: () => Promise.resolve(true),
      airtable: { apiToken: "t", baseId: "appTest", table: "Leads" },
    });
    expect(summary.results[0]).toMatchObject({ airtable: "skipped" });
    expect(synced).toEqual([]);
  });

  it("skips a lead the owner settled after the run picked it", async () => {
    const s = services(brightData({ 1: live("Test Lead1", "Example Firm 1") }));
    const lead = await repo.getLeadByLeadId("T-01");
    if (lead) await repo.updateLead(lead.id, { linkedinStatus: "linkedin_live" });
    const r = await verifyOneLinkedIn(s, lead?.id ?? "");
    expect(r).toMatchObject({ outcome: "retry", status: null });
    expect(await status("T-01")).toBe("linkedin_live");
  });

  it("stores a profile of another person as unknown, never as live", async () => {
    await run(brightData({ 1: live("Someone Else", "Unrelated Bakery") }), 1);
    const lead = await repo.getLeadByLeadId("T-01");
    expect((await repo.latestLinkedInResult(lead?.id ?? ""))?.status).toBe("linkedin_unknown");
  });

  it("marks a lead whose Airtable write failed so it is not sent before it syncs", async () => {
    const failing: ReviewSink = {
      syncLead: () => Promise.reject(new Error("airtable down")),
    };
    const s = buildServices(parseEnv({ RUN_MODE: "test" }), repo, noopLogger, {
      clock,
      fixtures: brightData({ 1: live("Test Lead1", "Example Firm 1") }),
      review: failing,
    });
    const summary = await runLinkedInVerifyDay(s, inlineSteps, {
      limit: 1,
      date: "2026-10-31",
      notify: () => Promise.resolve(false),
    });
    expect(summary.airtable).toEqual({ synced: 0, failed: 1 });
    expect((await repo.getLeadByLeadId("T-01"))?.airtableSyncStatus).toBe("failed");
  });

  it("says so when no unchecked leads are left", async () => {
    for (let n = 1; n <= 4; n++) {
      const lead = await repo.getLeadByLeadId(`T-0${String(n)}`);
      if (lead) await repo.updateLead(lead.id, { linkedinStatus: "linkedin_live" });
    }
    const summary = await run(brightData({}));
    expect(summary.counts.checked).toBe(0);
    expect(slack).toEqual(["[DRY RUN] LinkedIn check 2026-10-31: no unchecked leads left."]);
  });
});
