import { describe, expect, it, vi } from "vitest";
import type { LiRequestStatus } from "@hygiene/shared";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { zonedParts } from "../../src/lib/timezone";
import {
  inlineOutreachSteps,
  MAX_PLAN_ROUNDS,
  postAlertTest,
  planOutreachDay,
  resetLeftovers,
  runOutreachDay,
  sendOneConnection,
} from "../../src/pipeline/linkedin-outreach";
import { buildOutreachServices } from "../../src/pipeline/outreach-services";
import { dryRunFixtures } from "../../src/services/fixtures";
import { profileHash } from "../../src/services/heyreach.service";
import type { FixtureResponder, FixtureResponse } from "../../src/services/provider-client";
import { planMessage } from "../../src/agents/linkedin-outreach.agent";
import { FakeClock } from "../helpers/fake-clock";
import { normalizedLead } from "../helpers/fixtures";

const NY = "America/New_York";
/** Thursday 2026-10-29 08:59 New York (EDT, UTC-4). */
const THU_0859 = Date.UTC(2026, 9, 29, 12, 59);
/** Monday 2026-11-02 08:59 New York (EST, UTC-5, after daylight time ends). */
const MON_0859 = Date.UTC(2026, 10, 2, 13, 59);
const MIN = 60_000;

type Override = (payload: unknown) => FixtureResponse | undefined;

/** Counts calls per endpoint, records the clock at each call and lets tests override answers. */
class CountingFixtures implements FixtureResponder {
  readonly calls: { provider: string; endpoint: string; payload: unknown; at: number }[] = [];
  readonly overrides = new Map<string, Override>();
  constructor(private readonly clock: FakeClock) {}
  respond(provider: string, endpoint: string, payload: unknown) {
    this.calls.push({ provider, endpoint, payload, at: this.clock.now() });
    return (
      this.overrides.get(`${provider} ${endpoint}`)?.(payload) ??
      dryRunFixtures.respond(provider, endpoint, payload)
    );
  }
  override(provider: string, endpoint: string, fn: Override) {
    this.overrides.set(`${provider} ${endpoint}`, fn);
  }
  of(endpoint: string) {
    return this.calls.filter((c) => c.endpoint === endpoint);
  }
}

const ok = (body: unknown): FixtureResponse => ({ status: 200, body });
const leadIdOf = (payload: unknown) => (payload as { leadId?: string }).leadId ?? "";

/** Seeded random in [0, 1) (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function setup(
  opts: {
    leads?: number;
    start?: number;
    env?: Record<string, string>;
    seed?: number;
    plain?: boolean;
  } = {},
) {
  const clock = new FakeClock(opts.start ?? THU_0859);
  const repo = new MemoryRepository(() => new Date(clock.now()));
  const fixtures = new CountingFixtures(clock);
  if (opts.plain !== false) {
    // Default for most tests: nobody connected yet, every add succeeds.
    fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ok({ isConnection: false }));
    fixtures.override("heyreach", "/campaign/AddLeadsToCampaignV2", () =>
      ok({ addedLeadsCount: 1, updatedLeadsCount: 0, failedLeadsCount: 0 }),
    );
  }
  const fetchSpy = vi.fn<typeof fetch>(() => {
    throw new Error("network must not be used in dry run");
  });
  const s = buildOutreachServices(parseEnv(opts.env ?? {}), repo, noopLogger, {
    clock,
    fixtures,
    fetch: fetchSpy,
    random: seeded(opts.seed ?? 7),
  });
  for (let i = 1; i <= (opts.leads ?? 3); i++) await addLead(repo, i);
  return { clock, repo, fixtures, s, fetchSpy, steps: inlineOutreachSteps(clock) };
}

async function addLead(
  repo: MemoryRepository,
  n: number,
  patch: {
    nextAction?: string;
    linkedinStatus?: string;
    linkedinUrl?: string | null;
    /** false leaves the lead unsynced to Airtable (no record id). */
    inAirtable?: boolean;
  } = {},
) {
  const id = `T-${String(n).padStart(2, "0")}`;
  const { lead } = await repo.upsertLead(
    normalizedLead({
      lead_id: id,
      full_name: `Test Lead ${String(n)}`,
      first_name: "Test",
      last_name: `Lead${String(n)}`,
      company_name: `Example Firm ${String(n)}`,
      company_domain: "example.com",
      company_website: "https://example.com",
      linkedin_url: `https://www.linkedin.com/in/fixture-lead-${String(n)}`,
      email_raw: "t****@example.com",
      email_domain: "example.com",
    }),
  );
  return repo.updateLead(lead.id, {
    nextAction: patch.nextAction ?? "ready_for_phase_2",
    linkedinStatus: patch.linkedinStatus ?? "linkedin_live",
    ...(patch.linkedinUrl === undefined ? {} : { linkedinUrl: patch.linkedinUrl }),
    ...(patch.inAirtable === false
      ? {}
      : { airtableSyncStatus: "synced", airtableRecordId: `rec_${id}` }),
  });
}

async function statusOf(repo: MemoryRepository, leadId: string) {
  const lead = await repo.getLeadByLeadId(leadId);
  return lead ? repo.getOutreach(lead.id, "dry_run") : null;
}

/** Slack posts the fixture answered, as stored payloads. */
const slackPosts = (fixtures: CountingFixtures) =>
  fixtures.of("/incoming-webhook").map((c) => c.payload as { kind: string; leadId: string | null });

const airtableWrites = (fixtures: CountingFixtures) =>
  fixtures
    .of("/v0/{base}/{table}/outreach")
    .flatMap((c) => (c.payload as { rows: { leadId: string; status: LiRequestStatus }[] }).rows);

describe("runOutreachDay pacing", () => {
  it("adds exactly 20 of 25 leads inside 09:00 to 13:00 New York with random gaps of 3+ minutes", async () => {
    const { s, fixtures, steps, fetchSpy } = await setup({ leads: 25 });
    const summary = await runOutreachDay(s, steps);
    const adds = fixtures.of("/campaign/AddLeadsToCampaignV2");
    expect(adds).toHaveLength(20);
    expect(summary).toMatchObject({ date: "2026-10-29", planned: 20, sent: 20, stoppedBy: null });
    for (const a of adds) {
      const local = zonedParts(a.at, NY);
      expect(local.date).toBe("2026-10-29");
      expect(local.minutes).toBeGreaterThanOrEqual(9 * 60);
      expect(local.minutes).toBeLessThan(13 * 60);
    }
    const gaps = adds.slice(1).map((a, i) => a.at - (adds[i]?.at ?? 0));
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(3 * MIN);
    expect(new Set(gaps).size).toBeGreaterThan(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refills a slot whose lead is already connected, so the day still reaches its limit", async () => {
    const { s, steps, fixtures } = await setup({ leads: 4, env: { LINKEDIN_DAILY_LIMIT: "2" } });
    const t01 = await profileHash("https://www.linkedin.com/in/fixture-lead-1");
    fixtures.override("heyreach", "/MyNetwork/IsConnection", (p) =>
      ok({ isConnection: JSON.stringify(p).includes(t01) }),
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary).toMatchObject({ planned: 3, sent: 2, alreadyConnected: 1, stoppedBy: null });
    expect(summary.results.map((r) => r.leadId)).toEqual(["T-01", "T-02", "T-03"]);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(2);
  });

  it("never refills with a lead already tried today, and keeps the 3 minute gap", async () => {
    const { s, steps, fixtures } = await setup({ leads: 3, env: { LINKEDIN_DAILY_LIMIT: "1" } });
    // T-01's Airtable record cannot be read: it goes back to not_sent and stays eligible.
    fixtures.override("airtable", "/v0/{base}/{table}/lookup", (p) =>
      JSON.stringify(p).includes("T-01") ? { status: 503, body: {} } : undefined,
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.results.map((r) => r.leadId)).toEqual(["T-01", "T-02"]);
    expect(summary.sent).toBe(1);
    const lookups = fixtures.of("/v0/{base}/{table}/lookup").map((c) => c.at);
    expect(lookups).toHaveLength(2);
    expect((lookups[1] ?? 0) - (lookups[0] ?? 0)).toBeGreaterThanOrEqual(3 * MIN);
  });

  it("says why nothing is planned when the day is already over", async () => {
    // 13:30 New York: after the window.
    const { s, steps, fixtures } = await setup({ leads: 1, start: Date.UTC(2026, 9, 29, 17, 30) });
    await runOutreachDay(s, steps);
    const plan = fixtures.of("/incoming-webhook")[0]?.payload as { kind: string } | undefined;
    expect(plan?.kind).toBe("plan");
    expect(planMessage("2026-10-29", 0, null, "outside_window", true)).toContain(
      "outside today's send window",
    );
  });

  it("stops refilling after MAX_PLAN_ROUNDS plans", async () => {
    const { s, steps, fixtures } = await setup({ leads: 10, env: { LINKEDIN_DAILY_LIMIT: "1" } });
    fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ok({ isConnection: true }));
    const summary = await runOutreachDay(s, steps);
    expect(summary.planned).toBe(MAX_PLAN_ROUNDS);
    expect(summary.sent).toBe(0);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(0);
  });

  it("posts a plan line and one line per request sent", async () => {
    const { s, steps, fixtures } = await setup({ leads: 2 });
    await runOutreachDay(s, steps);
    expect(slackPosts(fixtures).map((p) => [p.kind, p.leadId])).toEqual([
      ["plan", null],
      ["sent", "T-01"],
      ["sent", "T-02"],
    ]);
  });

  it("posts a stop line when HeyReach reports an account warning", async () => {
    const { s, steps, fixtures } = await setup({ leads: 2 });
    fixtures.override("heyreach", "/li_account/GetAll", () =>
      ok({
        items: [{ id: 1001, isActive: true, authIsValid: true, connectionRequestCooldown: true }],
      }),
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.stoppedBy).toBe("account_warning");
    expect(summary.results[0]?.detail).toMatch(/cooldown/);
    expect(slackPosts(fixtures).map((p) => p.kind)).toEqual(["plan", "stopped"]);
  });

  it("sends when the sender is in no running campaign (isActive false, campaign Finished)", async () => {
    const { s, steps, fixtures } = await setup({ leads: 2 });
    fixtures.override("heyreach", "/li_account/GetAll", () =>
      ok({
        items: [{ id: 1001, isActive: false, authIsValid: true, connectionRequestCooldown: false }],
      }),
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.stoppedBy).toBeNull();
    expect(summary.sent).toBe(2);
  });
  it("stops with the real reason when the LinkedIn login is lost", async () => {
    const { s, steps, fixtures } = await setup({ leads: 2 });
    fixtures.override("heyreach", "/li_account/GetAll", () =>
      ok({
        items: [
          { id: 1001, isActive: false, authIsValid: false, connectionRequestCooldown: false },
        ],
      }),
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.stoppedBy).toBe("account_warning");
    expect(summary.results[0]?.detail).toMatch(/disconnected/);
    expect(summary.sent).toBe(0);
  });
  it("alert test posts one [TEST] sample of every alert, with synthetic text only", async () => {
    const { s, fixtures } = await setup({ leads: 0 });
    const res = await postAlertTest(s.slack, s.ctx);
    expect(res).toEqual({ posted: 7, delivered: 7 });
    const texts = fixtures.of("/incoming-webhook").map((c) => (c.payload as { kind: string }).kind);
    expect(texts).toEqual(Array.from({ length: 7 }, () => "test"));
  });

  it("posts a failure line with the reason when HeyReach adds nobody", async () => {
    const { s, steps, fixtures } = await setup({ leads: 1 });
    fixtures.override("heyreach", "/campaign/AddLeadsToCampaignV2", () =>
      ok({ addedLeadsCount: 0, updatedLeadsCount: 0, failedLeadsCount: 1 }),
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.failed).toBe(1);
    expect(slackPosts(fixtures).map((p) => [p.kind, p.leadId])).toContainEqual(["failed", "T-01"]);
  });

  it("sends on Saturday when LINKEDIN_SEND_WEEKENDS is on", async () => {
    // 08:59 New York on Saturday 2026-10-31.
    const { s, fixtures, steps } = await setup({
      leads: 3,
      start: Date.UTC(2026, 9, 31, 12, 59),
      env: { LINKEDIN_SEND_WEEKENDS: "true" },
    });
    const summary = await runOutreachDay(s, steps);
    expect(summary).toMatchObject({ date: "2026-10-31", sent: 3, stoppedBy: null });
    const adds = fixtures.of("/campaign/AddLeadsToCampaignV2");
    expect(adds).toHaveLength(3);
    for (const a of adds) {
      const local = zonedParts(a.at, NY);
      expect(local.weekday).toBe(6);
      expect(local.minutes).toBeGreaterThanOrEqual(9 * 60);
      expect(local.minutes).toBeLessThan(13 * 60);
    }
  });

  it("gives different send times for different random seeds", async () => {
    const a = await setup({ leads: 5, seed: 1 });
    const b = await setup({ leads: 5, seed: 2 });
    const timesA = (await planOutreachDay(a.s)).slots.map((x) => x.at);
    const timesB = (await planOutreachDay(b.s)).slots.map((x) => x.at);
    expect(timesA).toHaveLength(5);
    expect(timesA).not.toEqual(timesB);
  });

  /** 12:58 New York on the test Thursday: still inside the window, after every planned send. */
  const THU_1258 = Date.UTC(2026, 9, 29, 16, 58);

  it("adds nothing on a second run the same day", async () => {
    const { s, fixtures, steps, clock } = await setup({ leads: 25 });
    await runOutreachDay(s, steps);
    expect(clock.now()).toBeLessThan(THU_1258);
    clock.advance(THU_1258 - clock.now());
    const second = await runOutreachDay(s, steps);
    expect(second).toMatchObject({ planned: 0, stoppedBy: "daily_limit" });
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(20);
  });

  it("follows a lower LINKEDIN_DAILY_LIMIT", async () => {
    const { s, fixtures, steps, clock } = await setup({
      leads: 3,
      env: { LINKEDIN_DAILY_LIMIT: "2" },
    });
    expect((await runOutreachDay(s, steps)).sent).toBe(2);
    clock.advance(THU_1258 - clock.now());
    expect((await runOutreachDay(s, steps)).stoppedBy).toBe("daily_limit");
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(2);
  });

  it("plans every live lead whatever next_action says, never non-live or URL-less ones", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 1 });
    await addLead(repo, 2, { nextAction: "exclude" });
    await addLead(repo, 3, { nextAction: "manual_review" });
    await addLead(repo, 4, { linkedinStatus: "linkedin_unknown" });
    await addLead(repo, 5, { linkedinUrl: null });
    await addLead(repo, 6, { inAirtable: false });
    const summary = await runOutreachDay(s, steps);
    expect(summary.planned).toBe(3);
    expect(summary.results.map((r) => r.leadId)).toEqual(["T-01", "T-02", "T-03"]);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(3);
    expect(await statusOf(repo, "T-04")).toBeNull();
    // A lead not yet in Airtable gets no outreach row, no Airtable write and no hold.
    expect(await statusOf(repo, "T-06")).toBeNull();
    expect(airtableWrites(fixtures).map((w) => w.leadId)).not.toContain("T-06");
  });

  it("writes scheduled then sent to Airtable and records the send time", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 1 });
    await runOutreachDay(s, steps);
    expect(airtableWrites(fixtures)).toEqual([
      { leadId: "T-01", status: "scheduled" },
      { leadId: "T-01", status: "sent" },
    ]);
    const row = await statusOf(repo, "T-01");
    expect(row).toMatchObject({ status: "sent", airtableSyncStatus: "synced" });
    expect(row?.requestSentAt).not.toBeNull();
    expect(row?.addAttemptedAt).not.toBeNull();
  });
});

describe("owner switch and requests already sent", () => {
  it("holds a queued lead whose Airtable status changed, and a later sync does not lift it", async () => {
    const { s, repo, steps, fixtures, clock } = await setup({ leads: 3 });
    fixtures.override("airtable", "/v0/{base}/{table}/lookup", (payload) =>
      leadIdOf(payload) === "T-02"
        ? ok({ records: [{ fields: { lead_id: "T-02", linkedin_status: "linkedin_unknown" } }] })
        : undefined,
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.held).toBe(1);
    const t02 = await profileHash("https://www.linkedin.com/in/fixture-lead-2");
    const forT02 = (c: { payload: unknown }) => JSON.stringify(c.payload).includes(t02);
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(2);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(2);
    expect(fixtures.of("/MyNetwork/IsConnection").some(forT02)).toBe(false);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2").some(forT02)).toBe(false);
    expect(await statusOf(repo, "T-02")).toMatchObject({
      status: "skipped_owner_hold",
      hold: true,
    });
    expect(airtableWrites(fixtures)).toContainEqual({
      leadId: "T-02",
      status: "skipped_owner_hold",
    });

    // The hygiene sync writes linkedin_live back (Neon and Airtable); the hold stays.
    const lead = await repo.getLeadByLeadId("T-02");
    if (lead) await repo.updateLead(lead.id, { linkedinStatus: "linkedin_live" });
    fixtures.overrides.delete("airtable /v0/{base}/{table}/lookup");
    await addLead(repo, 4);
    clock.advance(MON_0859 - clock.now());
    const next = await runOutreachDay(s, steps);
    expect(next.results.map((r) => r.leadId)).toEqual(["T-04"]);
    expect(await statusOf(repo, "T-02")).toMatchObject({
      status: "skipped_owner_hold",
      hold: true,
    });
  });

  it("does not send to a lead already connected", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 1 });
    fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ok({ isConnection: true }));
    const summary = await runOutreachDay(s, steps);
    expect(summary.alreadyConnected).toBe(1);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(0);
    expect(await statusOf(repo, "T-01")).toMatchObject({ status: "already_connected" });
  });

  it("makes no HeyReach lead call when the owner marked sent_manually in Airtable", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 1 });
    fixtures.override("airtable", "/v0/{base}/{table}/lookup", () =>
      ok({
        records: [
          {
            fields: {
              lead_id: "T-01",
              linkedin_status: "linkedin_live",
              li_request_status: "sent_manually",
            },
          },
        ],
      }),
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.sentManually).toBe(1);
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(0);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(0);
    expect(await statusOf(repo, "T-01")).toMatchObject({ status: "sent_manually", hold: false });
  });

  it("maps an updated-only add to sent_manually, but to sent when we had already attempted it", async () => {
    const { s, repo, fixtures, clock } = await setup({ leads: 2 });
    fixtures.override("heyreach", "/campaign/AddLeadsToCampaignV2", () =>
      ok({ addedLeadsCount: 0, updatedLeadsCount: 1, failedLeadsCount: 0 }),
    );
    const plan = await planOutreachDay(s);
    expect(plan.slots).toHaveLength(2);
    const second = await repo.getLeadByLeadId("T-02");
    if (second)
      await repo.upsertOutreach(second.id, "dry_run", {
        addAttemptedAt: new Date(THU_0859 - 60 * MIN),
      });
    // Wake inside the window, then send both.
    clock.advance(2 * MIN);
    expect((await sendOneConnection(s, "T-01")).status).toBe("sent_manually");
    expect((await sendOneConnection(s, "T-02")).status).toBe("sent");
    // The retried add went out at the first attempt, so that is the send time.
    const retried = await statusOf(repo, "T-02");
    expect(retried?.requestSentAt?.getTime()).toBe(THU_0859 - 60 * MIN);
    expect(retried?.pendingSince?.getTime()).toBe(THU_0859 - 60 * MIN);
  });

  it("does not fail a lead on an unreadable add answer; the retry reconciles it", async () => {
    const { s, repo, fixtures, clock } = await setup({ leads: 1 });
    fixtures.override("heyreach", "/campaign/AddLeadsToCampaignV2", () => ok({}));
    await planOutreachDay(s);
    clock.advance(2 * MIN);
    const attemptAt = clock.now();
    expect((await sendOneConnection(s, "T-01")).status).not.toBe("failed");
    const row = await statusOf(repo, "T-01");
    expect(row).toMatchObject({ status: "not_sent" });
    expect(row?.addAttemptedAt?.getTime()).toBe(attemptAt);
    // HeyReach had queued it: the re-add reports the lead as updated, so it is sent.
    fixtures.override("heyreach", "/campaign/AddLeadsToCampaignV2", () =>
      ok({ addedLeadsCount: 0, updatedLeadsCount: 1, failedLeadsCount: 0 }),
    );
    clock.advance(24 * 60 * MIN);
    await planOutreachDay(s);
    clock.advance(2 * MIN);
    expect((await sendOneConnection(s, "T-01")).status).toBe("sent");
    expect((await statusOf(repo, "T-01"))?.requestSentAt?.getTime()).toBe(attemptAt);
  });

  it("records the current time when a retry on a later day newly adds the lead", async () => {
    const { s, repo, clock } = await setup({ leads: 1 });
    await planOutreachDay(s);
    const lead = await repo.getLeadByLeadId("T-01");
    // An add attempted three days earlier that HeyReach never took in.
    if (lead)
      await repo.upsertOutreach(lead.id, "dry_run", {
        addAttemptedAt: new Date(THU_0859 - 3 * 24 * 60 * MIN),
      });
    clock.advance(2 * MIN);
    expect((await sendOneConnection(s, "T-01")).status).toBe("sent");
    const row = await statusOf(repo, "T-01");
    expect(row?.requestSentAt?.getTime()).toBe(clock.now());
    expect(row?.pendingSince?.getTime()).toBe(clock.now());
  });

  it("takes over an owner mark on an earlier day's scheduled row instead of resetting it", async () => {
    const { s, repo, fixtures, clock } = await setup({ leads: 2 });
    await planOutreachDay(s);
    // The owner marks T-01 by hand before the next plan resets the leftover rows.
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () =>
      ok({ records: [{ fields: { lead_id: "T-01" } }] }),
    );
    clock.advance(MON_0859 - clock.now());
    const plan = await planOutreachDay(s);
    expect(plan.slots.map((x) => x.leadId)).toEqual(["T-02"]);
    expect(await statusOf(repo, "T-01")).toMatchObject({ status: "sent_manually" });
    expect(airtableWrites(fixtures).filter((w) => w.leadId === "T-01")).toEqual([
      { leadId: "T-01", status: "scheduled" },
      { leadId: "T-01", status: "sent_manually" },
    ]);
  });

  it("leaves leftover scheduled rows alone when the owner's marks cannot be read", async () => {
    const { s, repo, fixtures } = await setup({ leads: 1 });
    await planOutreachDay(s);
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () => ({
      status: 503,
      body: {},
    }));
    expect(await resetLeftovers(s)).toBe(0);
    expect(await statusOf(repo, "T-01")).toMatchObject({ status: "scheduled" });
    expect(airtableWrites(fixtures).map((w) => w.status)).toEqual(["scheduled"]);
  });

  it("takes over an owner sent_manually mark before planning, so it is never overwritten", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 2 });
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () =>
      ok({ records: [{ fields: { lead_id: "T-01" } }] }),
    );
    const summary = await runOutreachDay(s, steps);
    expect(summary.results.map((r) => r.leadId)).toEqual(["T-02"]);
    expect(await statusOf(repo, "T-01")).toMatchObject({ status: "sent_manually", hold: false });
    expect(airtableWrites(fixtures).filter((w) => w.leadId === "T-01")).toEqual([
      { leadId: "T-01", status: "sent_manually" },
    ]);
    const t01 = JSON.stringify((await repo.getLeadByLeadId("T-01"))?.linkedinUrl ?? "");
    expect(
      fixtures
        .of("/campaign/AddLeadsToCampaignV2")
        .some((c) => JSON.stringify(c.payload).includes(t01)),
    ).toBe(false);
  });

  it("keeps an owner sent_manually mark set during planning and sends that lead nothing", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 2 });
    // The mark is not in the list read at the start of planning, but the owner guard right
    // before the `scheduled` write sees it.
    fixtures.override("airtable", "/v0/{base}/{table}/owner-guard", () =>
      ok({ records: [{ id: "rec_T-01", fields: { li_request_status: "sent_manually" } }] }),
    );
    const plan = await planOutreachDay(s);
    expect(plan.slots.map((x) => x.leadId)).toEqual(["T-02"]);
    expect(airtableWrites(fixtures)).toEqual([{ leadId: "T-02", status: "scheduled" }]);
    expect(await statusOf(repo, "T-01")).toMatchObject({
      status: "sent_manually",
      airtableSyncStatus: "synced",
      planDay: null,
    });
    fixtures.overrides.delete("airtable /v0/{base}/{table}/owner-guard");
    const summary = await runOutreachDay(s, steps);
    expect(summary.results.map((r) => r.leadId)).toEqual(["T-02"]);
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(1);
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(1);
  });

  it("writes nothing for a batch when the owner guard cannot be read", async () => {
    const { s, repo, fixtures } = await setup({ leads: 2 });
    fixtures.override("airtable", "/v0/{base}/{table}/owner-guard", () => ({
      status: 503,
      body: {},
    }));
    await planOutreachDay(s);
    expect(airtableWrites(fixtures)).toEqual([]);
    expect(await statusOf(repo, "T-01")).toMatchObject({
      status: "scheduled",
      airtableSyncStatus: "failed",
    });
  });

  it("plans nothing when the owner's sent_manually marks cannot be read", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 2 });
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () => ({
      status: 503,
      body: {},
    }));
    const summary = await runOutreachDay(s, steps);
    expect(summary).toMatchObject({ planned: 0, sent: 0, stoppedBy: "airtable_unavailable" });
    expect(airtableWrites(fixtures)).toEqual([]);
    expect(await statusOf(repo, "T-01")).toBeNull();
  });

  it("puts the lead back without a hold when the Airtable read fails", async () => {
    const { s, repo, fixtures, steps } = await setup({ leads: 1 });
    fixtures.override("airtable", "/v0/{base}/{table}/lookup", () => ({
      status: 503,
      body: { error: "down" },
    }));
    const summary = await runOutreachDay(s, steps);
    expect(summary.results[0]).toMatchObject({ status: "not_sent" });
    expect(summary.stoppedBy).toBeNull();
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(0);
    expect(await statusOf(repo, "T-01")).toMatchObject({ status: "not_sent", hold: false });
  });

  it("fails a lead HeyReach rejects and keeps going", async () => {
    const { s, repo, fixtures, steps } = await setup({ leads: 2 });
    fixtures.override("heyreach", "/campaign/AddLeadsToCampaignV2", () => ({
      status: 400,
      body: { errorMessage: "Invalid profile url" },
    }));
    const summary = await runOutreachDay(s, steps);
    expect(summary).toMatchObject({ failed: 2, stoppedBy: null });
    expect(await statusOf(repo, "T-01")).toMatchObject({
      status: "failed",
      detail: "Invalid profile url",
    });
  });
});

describe("hard stops send nothing", () => {
  const cases: {
    name: string;
    want: string;
    env?: Record<string, string>;
    start?: number;
    tweak?: (f: CountingFixtures) => void;
  }[] = [
    { name: "env pause", want: "paused", env: { LINKEDIN_OUTREACH_PAUSED: "true" } },
    { name: "trial ended", want: "trial_ended", env: { HEYREACH_TRIAL_ENDS_ON: "2026-10-28" } },
    {
      name: "campaign paused in HeyReach",
      want: "campaign_not_running",
      tweak: (f) => {
        f.override("heyreach", "/campaign/GetById", () =>
          ok({ status: "PAUSED", campaignAccountIds: [1001] }),
        );
      },
    },
    {
      name: "two senders on the campaign",
      want: "account_warning",
      tweak: (f) => {
        f.override("heyreach", "/campaign/GetById", () =>
          ok({ status: "IN_PROGRESS", campaignAccountIds: [1001, 1002] }),
        );
      },
    },
    {
      name: "sender in connection cooldown",
      want: "account_warning",
      tweak: (f) => {
        f.override("heyreach", "/li_account/GetAll", () =>
          ok({ items: [{ id: 1001, authIsValid: true, connectionRequestCooldown: "true" }] }),
        );
      },
    },
    {
      name: "HeyReach 401",
      want: "heyreach_auth",
      tweak: (f) => {
        f.override("heyreach", "/campaign/GetById", () => ({ status: 401, body: {} }));
      },
    },
    {
      name: "campaign lookup rejected",
      want: "campaign_not_running",
      tweak: (f) => {
        f.override("heyreach", "/campaign/GetById", () => ({
          status: 404,
          body: { errorMessage: "not found" },
        }));
      },
    },
    { name: "weekend", want: "outside_window", start: Date.UTC(2026, 9, 31, 12, 59) },
    { name: "after 13:00", want: "outside_window", start: Date.UTC(2026, 9, 29, 17, 30) },
  ];

  for (const c of cases)
    it(`stops on ${c.name}`, async () => {
      const { s, repo, fixtures, steps } = await setup({
        leads: 3,
        ...(c.env ? { env: c.env } : {}),
        ...(c.start === undefined ? {} : { start: c.start }),
      });
      c.tweak?.(fixtures);
      const summary = await runOutreachDay(s, steps);
      expect(summary.stoppedBy).toBe(c.want);
      expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(0);
      expect(summary.sent).toBe(0);
      for (const id of ["T-01", "T-02", "T-03"]) {
        const row = await statusOf(repo, id);
        expect(row === null || row.status === "not_sent").toBe(true);
      }
    });

  it("stops all sending after a 401 until fixed", async () => {
    const { s, fixtures, steps, clock, repo } = await setup({ leads: 2 });
    fixtures.override("heyreach", "/campaign/GetById", () => ({ status: 401, body: {} }));
    await runOutreachDay(s, steps);
    expect((await repo.getProviderHealth("heyreach:dry_run"))?.state).toBe("exhausted");
    fixtures.overrides.delete("heyreach /campaign/GetById");
    clock.advance(MON_0859 - clock.now());
    const next = await runOutreachDay(s, steps);
    expect(next.stoppedBy).toBe("heyreach_auth");
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(0);
  });

  it("puts the lead back and stops the day on a 429, and sends again the next weekday", async () => {
    const { s, repo, fixtures, steps, clock } = await setup({ leads: 3 });
    fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ({ status: 429, body: {} }));
    const summary = await runOutreachDay(s, steps);
    expect(summary.stoppedBy).toBe("heyreach_unavailable");
    expect(summary.results).toHaveLength(1);
    expect(summary.reset).toBe(2);
    for (const id of ["T-01", "T-02", "T-03"])
      expect(await statusOf(repo, id)).toMatchObject({ status: "not_sent", hold: false });
    const health = await repo.getProviderHealth("heyreach:dry_run");
    expect(health?.state).toBe("cooling_down");
    // End of the day in New York (EDT): 2026-10-30 04:00Z.
    expect(health?.cooldownUntil?.toISOString()).toBe("2026-10-30T04:00:00.000Z");

    fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ok({ isConnection: false }));
    clock.advance(MON_0859 - clock.now());
    const next = await runOutreachDay(s, steps);
    expect(next).toMatchObject({ sent: 3, stoppedBy: null });
  });

  it("puts leftover scheduled rows from an earlier day back to not_sent", async () => {
    const { s, repo, clock } = await setup({ leads: 2 });
    await planOutreachDay(s);
    expect((await statusOf(repo, "T-01"))?.status).toBe("scheduled");
    clock.advance(MON_0859 - clock.now());
    const plan = await planOutreachDay(s);
    expect(plan.slots).toHaveLength(2);
    expect((await statusOf(repo, "T-01"))?.planDay).toBe("2026-11-02");
  });

  it("a retried plan step sends the rows an earlier failed attempt scheduled for today", async () => {
    const { s, repo, steps, fixtures } = await setup({ leads: 2 });
    // An earlier attempt of plan-day scheduled both rows, then failed before returning.
    await planOutreachDay(s);
    expect((await statusOf(repo, "T-01"))?.status).toBe("scheduled");
    const summary = await runOutreachDay(s, steps);
    expect(summary).toMatchObject({ planned: 2, sent: 2, reset: 0, stoppedBy: null });
    expect(fixtures.of("/campaign/AddLeadsToCampaignV2")).toHaveLength(2);
  });

  it("skips a slot whose lead's LinkedIn is no longer live", async () => {
    const { s, repo, fixtures, clock } = await setup({ leads: 1 });
    await planOutreachDay(s);
    const lead = await repo.getLeadByLeadId("T-01");
    if (lead) await repo.updateLead(lead.id, { linkedinStatus: "linkedin_unknown" });
    clock.advance(30 * MIN);
    expect(await sendOneConnection(s, "T-01")).toMatchObject({
      status: "not_sent",
      detail: "no longer eligible",
    });
    expect(fixtures.of("/campaign/GetById")).toHaveLength(0);
    expect(await sendOneConnection(s, "T-404")).toMatchObject({ status: "not_sent" });
  });
});

describe("dry run isolation", () => {
  it("never calls fetch and stores every HeyReach row as heyreach:dry_run", async () => {
    const { s, repo, steps, fetchSpy } = await setup({ leads: 4, plain: false });
    const insert = vi.spyOn(repo, "insertProviderResponse");
    await runOutreachDay(s, steps);
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = insert.mock.calls.map((c) => c[0]);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.provider.endsWith(":dry_run")).toBe(true);
    expect(rows.filter((r) => r.provider === "heyreach")).toHaveLength(0);
    expect(rows.some((r) => r.provider === "heyreach:dry_run")).toBe(true);
    const stored = JSON.stringify(rows.map((r) => r.requestPayload));
    expect(stored).not.toContain("Test Lead");
    expect(stored).not.toContain("fixture-lead-");
  });

  it("uses placeholder credentials and no rate limiter outside live", () => {
    const s = buildOutreachServices(parseEnv({}), new MemoryRepository(), noopLogger);
    expect(s).toMatchObject({ mode: "dry_run", live: false });
    expect(s.heyreach).toEqual({ apiKey: "dry-run-placeholder", campaignId: "2002" });
    expect(s.ctx.fixtures).toBeDefined();
    expect(s.ctx.limiterFor?.("heyreach")).toBeUndefined();
    expect(s.slack?.webhookUrl).toContain("invalid");
  });

  it("uses real config and a HeyReach rate limiter only when both modes are live", () => {
    const base = {
      RUN_MODE: "live",
      API_TOKEN: "t",
      DATABASE_URL: "postgres://x",
      INNGEST_EVENT_KEY: "e",
      INNGEST_SIGNING_KEY: "s",
      BRIGHTDATA_API_TOKEN: "bd",
      BRIGHTDATA_DATASET_ID: "gd_1",
      KICKBOX_API_KEY: "k",
      AIRTABLE_API_TOKEN: "a",
      AIRTABLE_BASE_ID: "app1",
    };
    const hygieneOnly = buildOutreachServices(parseEnv(base), new MemoryRepository(), noopLogger);
    expect(hygieneOnly).toMatchObject({ mode: "dry_run", live: false });
    expect(hygieneOnly.ctx.mode).toBe("dry_run");

    const s = buildOutreachServices(
      parseEnv({
        ...base,
        LINKEDIN_OUTREACH_MODE: "live",
        HEYREACH_API_KEY: "hr",
        HEYREACH_CAMPAIGN_ID: "2002",
        HEYREACH_WEBHOOK_SECRET: "w",
      }),
      new MemoryRepository(),
      noopLogger,
    );
    expect(s).toMatchObject({ mode: "live", live: true, slack: null });
    expect(s.ctx.mode).toBe("live");
    expect(s.ctx.fixtures).toBeUndefined();
    expect(s.heyreach).toEqual({ apiKey: "hr", campaignId: "2002" });
    const limiter = s.ctx.limiterFor?.("heyreach");
    expect(limiter).toBeDefined();
    expect(s.ctx.limiterFor?.("heyreach")).toBe(limiter);
    expect(s.ctx.limiterFor?.("airtable")).toBeUndefined();
  });
});
