import { describe, expect, it, vi } from "vitest";
import type { LiRequestStatus } from "@hygiene/shared";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import {
  TRACKING_STOPPED_MARKER,
  handleHeyReachEvent,
  inlineOutreachSteps,
  runScout,
} from "../../src/pipeline/linkedin-outreach";
import { buildOutreachServices } from "../../src/pipeline/outreach-services";
import { profileHash } from "../../src/services/heyreach.service";
import { FakeClock } from "../helpers/fake-clock";
import {
  CountingFixtures,
  addLead,
  airtableWrites,
  fixtureUrl,
  ok,
  seeded,
  slackPosts,
} from "../helpers/outreach";

/** Thursday 2026-10-29 16:00 New York (EDT, UTC-4). */
const THU_1600 = Date.UTC(2026, 9, 29, 20, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function setup(opts: { env?: Record<string, string>; start?: number } = {}) {
  const clock = new FakeClock(opts.start ?? THU_1600);
  const repo = new MemoryRepository(() => new Date(clock.now()));
  const fixtures = new CountingFixtures(clock);
  // Default: nobody has connected yet.
  fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ok({ isConnection: false }));
  const fetchSpy = vi.fn<typeof fetch>(() => {
    throw new Error("network must not be used in dry run");
  });
  const s = buildOutreachServices(parseEnv(opts.env ?? {}), repo, noopLogger, {
    clock,
    fixtures,
    fetch: fetchSpy,
    random: seeded(3),
  });
  return { clock, repo, fixtures, s, fetchSpy, steps: inlineOutreachSteps(clock) };
}

/** Lead T-NN with an outreach row in `status` (sent rows get a send time). */
async function withRow(
  repo: MemoryRepository,
  n: number,
  status: LiRequestStatus = "sent",
  sentAt: number = THU_1600 - 2 * HOUR,
) {
  const lead = await addLead(repo, n);
  await repo.upsertOutreach(lead.id, "dry_run", {
    status,
    requestSentAt: status === "sent" ? new Date(sentAt) : null,
    pendingSince: status === "sent" || status === "sent_manually" ? new Date(sentAt) : null,
    // Seeded acceptances were already alerted; tests of the missed-alert sweep clear this.
    alertedAt: status === "accepted" ? new Date(sentAt) : null,
  });
  return lead;
}

async function rowOf(repo: MemoryRepository, n: number) {
  const lead = await repo.getLeadByLeadId(`T-${String(n).padStart(2, "0")}`);
  return lead ? repo.getOutreach(lead.id, "dry_run") : null;
}

/** IsConnection answers true for the given fixture leads. */
async function connected(fixtures: CountingFixtures, ...ns: number[]) {
  const hashes = new Set(await Promise.all(ns.map((n) => profileHash(fixtureUrl(n)))));
  fixtures.override("heyreach", "/MyNetwork/IsConnection", (payload) =>
    ok({ isConnection: hashes.has((payload as { profileHash: string }).profileHash) }),
  );
}

const accepted = { eventType: "CONNECTION_REQUEST_ACCEPTED", occurredAt: null };

describe("scout: twice-daily connection check", () => {
  it("marks a sent lead accepted, writes Airtable once and posts one Slack alert", async () => {
    const { s, repo, fixtures, steps, fetchSpy } = setup();
    await withRow(repo, 1);
    await withRow(repo, 2);
    await connected(fixtures, 1);
    const summary = await runScout(s, steps, { summary: false });
    expect(summary).toMatchObject({ checked: 2, accepted: 1, alerts: 1, stoppedBy: null });
    const row = await rowOf(repo, 1);
    expect(row).toMatchObject({ status: "accepted" });
    expect(row?.acceptedAt?.getTime()).toBe(THU_1600);
    expect(row?.alertedAt).not.toBeNull();
    expect(airtableWrites(fixtures)).toEqual([{ leadId: "T-01", status: "accepted" }]);
    expect(slackPosts(fixtures)).toEqual([{ kind: "acceptance", leadId: "T-01" }]);
    expect(await rowOf(repo, 2)).toMatchObject({ status: "sent" });
    expect((await rowOf(repo, 2))?.lastCheckedAt?.getTime()).toBe(THU_1600);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("tracks a sent_manually lead to accepted", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1, "sent_manually");
    await connected(fixtures, 1);
    expect((await runScout(s, steps, { summary: false })).accepted).toBe(1);
    expect(await rowOf(repo, 1)).toMatchObject({ status: "accepted" });
    expect(slackPosts(fixtures)).toHaveLength(1);
  });

  it("expires a request after 21 days without an answer, but not after 20", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1, "sent", THU_1600 - 21 * DAY - HOUR);
    await withRow(repo, 2, "sent", THU_1600 - 20 * DAY);
    const summary = await runScout(s, steps, { summary: false });
    expect(summary.expired).toBe(1);
    expect(await rowOf(repo, 1)).toMatchObject({ status: "pending_expired" });
    expect(await rowOf(repo, 2)).toMatchObject({ status: "sent" });
    expect(airtableWrites(fixtures)).toEqual([{ leadId: "T-01", status: "pending_expired" }]);
    expect(slackPosts(fixtures)).toHaveLength(0);
  });

  it("does not ask about leads that are not pending", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1, "not_sent");
    await withRow(repo, 2, "already_connected");
    await withRow(repo, 3, "failed");
    await runScout(s, steps, { summary: false });
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(0);
  });

  it("stops checking on a 429 and leaves the rows as they were", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    await withRow(repo, 2);
    fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ({ status: 429, body: {} }));
    const summary = await runScout(s, steps, { summary: false });
    expect(summary).toMatchObject({ checked: 0, stoppedBy: null });
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(1);
    expect(await rowOf(repo, 1)).toMatchObject({ status: "sent" });
  });

  it("keeps polling a lead marked sent_manually today even if its row is weeks old", async () => {
    const { s, repo, fixtures, steps, clock } = setup({ start: THU_1600 - 30 * DAY });
    // The row was created 30 days ago (planned, then put back) and never sent.
    await withRow(repo, 1, "not_sent");
    clock.advance(30 * DAY);
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () =>
      ok({ records: [{ fields: { lead_id: "T-01" } }] }),
    );
    const first = await runScout(s, steps, { summary: false });
    expect(first).toMatchObject({ imported: 1, expired: 0 });
    const row = await rowOf(repo, 1);
    expect(row).toMatchObject({ status: "sent_manually" });
    expect(row?.pendingSince?.getTime()).toBe(THU_1600);
    // A later acceptance is still found.
    fixtures.overrides.delete("airtable /v0/{base}/{table}/sent-manually");
    await connected(fixtures, 1);
    clock.advance(16 * HOUR);
    expect((await runScout(s, steps, { summary: false })).accepted).toBe(1);
  });

  it("checks all pending rows across chunks with one campaign lookup", async () => {
    const { s, repo, fixtures, steps } = setup();
    for (let n = 1; n <= 30; n++) await withRow(repo, n);
    const summary = await runScout(s, steps, { summary: false });
    expect(summary.checked).toBe(30);
    expect(fixtures.of("/campaign/GetById")).toHaveLength(1);
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(30);
  });
});

describe("scout: owner marks and campaign leads", () => {
  it("takes over leads the owner marked sent_manually in Airtable", async () => {
    const { s, repo, fixtures, steps } = setup();
    await addLead(repo, 1);
    await withRow(repo, 2, "not_sent");
    await withRow(repo, 3, "accepted");
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () =>
      ok({
        records: [
          { fields: { lead_id: "T-01" } },
          { fields: { lead_id: "T-02" } },
          { fields: { lead_id: "T-03" } },
          { fields: { lead_id: "T-99" } },
        ],
      }),
    );
    const summary = await runScout(s, steps, { summary: false });
    expect(summary.imported).toBe(2);
    expect(await rowOf(repo, 1)).toMatchObject({ status: "sent_manually", hold: false });
    expect(await rowOf(repo, 2)).toMatchObject({ status: "sent_manually" });
    expect(await rowOf(repo, 3)).toMatchObject({ status: "accepted" });
    // Imported rows are then checked for acceptance in the same run.
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(2);
  });

  it("keeps going when the owner marks cannot be read", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () => ({
      status: 503,
      body: {},
    }));
    expect(await runScout(s, steps, { summary: false })).toMatchObject({ imported: 0, checked: 1 });
  });

  const campaignItems = (...items: Record<string, unknown>[]) =>
    ok({ items, totalCount: items.length });

  it("applies campaign lead states: accepted, already connected, invited before, failed", async () => {
    const { s, repo, fixtures, steps } = setup();
    for (const n of [1, 2, 3, 4]) await withRow(repo, n);
    fixtures.override("heyreach", "/campaign/GetLeadsFromCampaign", () =>
      campaignItems(
        {
          profileUrl: "http://linkedin.com/in/fixture-lead-1/",
          leadConnectionStatus: "ConnectionAccepted",
        },
        {
          linkedInUserProfile: { profileUrl: fixtureUrl(2) },
          leadCampaignStatus: "Failed",
          errorCode: "AlreadyAConnection",
        },
        { profileUrl: fixtureUrl(3), errorCode: "TryingToResendConnectionRequestTooSoon" },
        {
          profileUrl: fixtureUrl(4),
          leadCampaignStatus: "Failed",
          errorCode: "FailedToSendConnection",
        },
        {
          profileUrl: "https://www.linkedin.com/in/someone-else",
          leadConnectionStatus: "ConnectionAccepted",
        },
      ),
    );
    const summary = await runScout(s, steps, { summary: false });
    expect(summary).toMatchObject({
      accepted: 1,
      alreadyConnected: 1,
      sentManually: 1,
      failed: 1,
      alerts: 1,
    });
    expect(await rowOf(repo, 1)).toMatchObject({ status: "accepted" });
    expect(await rowOf(repo, 2)).toMatchObject({ status: "already_connected" });
    expect(await rowOf(repo, 3)).toMatchObject({ status: "sent_manually" });
    expect(await rowOf(repo, 4)).toMatchObject({
      status: "failed",
      detail: "FailedToSendConnection",
    });
    expect(slackPosts(fixtures)).toEqual([{ kind: "acceptance", leadId: "T-01" }]);
    // T-03 is now sent_manually, so it is still checked with IsConnection.
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(1);
  });

  it("reads campaign leads in pages of 100, at most 5 pages", async () => {
    const { s, fixtures, steps } = setup();
    const full = Array.from({ length: 100 }, (_, i) => ({
      profileUrl: `https://www.linkedin.com/in/nobody-${String(i)}`,
    }));
    fixtures.override("heyreach", "/campaign/GetLeadsFromCampaign", () =>
      ok({ items: full, totalCount: 900 }),
    );
    await runScout(s, steps, { summary: false });
    const offsets = fixtures
      .of("/campaign/GetLeadsFromCampaign")
      .map((c) => (c.payload as { offset: number }).offset);
    expect(offsets).toEqual([0, 100, 200, 300, 400]);
  });

  it("stops today's sending when HeyReach reports the account under review", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    fixtures.override("heyreach", "/campaign/GetLeadsFromCampaign", () =>
      campaignItems({
        profileUrl: fixtureUrl(1),
        leadCampaignStatus: "Failed",
        errorCode: "AccountUnderReview",
      }),
    );
    const summary = await runScout(s, steps, { summary: false });
    expect(summary.accountWarning).toBe(true);
    const health = await repo.getProviderHealth("heyreach:dry_run");
    expect(health?.state).toBe("cooling_down");
    expect(health?.cooldownUntil?.toISOString()).toBe("2026-10-30T04:00:00.000Z");
    expect(await rowOf(repo, 1)).toMatchObject({ status: "sent" });
  });

  it("keeps the auth stop when a later campaign page is refused after an account warning", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    let page = 0;
    fixtures.override("heyreach", "/campaign/GetLeadsFromCampaign", () => {
      page++;
      if (page > 1) return { status: 401, body: {} };
      const items = Array.from({ length: 100 }, (_, i) => ({
        profileUrl:
          i === 0 ? fixtureUrl(1) : `https://www.linkedin.com/in/fixture-other-${String(i)}`,
        leadCampaignStatus: "Failed",
        errorCode: i === 0 ? "AccountUnderReview" : null,
      }));
      return ok({ items, totalCount: 300 });
    });
    const summary = await runScout(s, steps, { summary: false });
    expect(summary).toMatchObject({ accountWarning: true, stoppedBy: "heyreach_auth" });
    expect((await repo.getProviderHealth("heyreach:dry_run"))?.state).toBe("exhausted");
    expect(slackPosts(fixtures)).toEqual([{ kind: "tracking_stopped", leadId: null }]);
  });
});

describe("failed Airtable writes", () => {
  it("the scout writes Airtable again for a row whose last write failed", async () => {
    const { s, repo, fixtures, steps } = setup();
    const lead = await withRow(repo, 1, "sent");
    await repo.upsertOutreach(lead.id, "dry_run", { airtableSyncStatus: "failed" });
    await withRow(repo, 2, "sent");
    const summary = await runScout(s, steps, { summary: false });
    expect(summary.airtableRetried).toBe(1);
    expect(airtableWrites(fixtures)).toEqual([{ leadId: "T-01", status: "sent" }]);
    expect((await rowOf(repo, 1))?.airtableSyncStatus).toBe("synced");
    await runScout(s, steps, { summary: false });
    expect(airtableWrites(fixtures)).toHaveLength(1);
  });

  it("does not retry when the owner's marks cannot be read first", async () => {
    const { s, repo, fixtures, steps } = setup();
    const lead = await withRow(repo, 1, "not_sent");
    await repo.upsertOutreach(lead.id, "dry_run", { airtableSyncStatus: "failed" });
    fixtures.override("airtable", "/v0/{base}/{table}/sent-manually", () => ({
      status: 503,
      body: {},
    }));
    expect((await runScout(s, steps, { summary: false })).airtableRetried).toBe(0);
    expect(airtableWrites(fixtures)).toEqual([]);
  });
});

describe("missed acceptance alerts", () => {
  it("the scout posts the alert for an accepted lead that never got one, only once", async () => {
    const { s, repo, fixtures, steps } = setup();
    const lead = await withRow(repo, 1, "accepted");
    await repo.upsertOutreach(lead.id, "dry_run", { alertedAt: null });
    const first = await runScout(s, steps, { summary: false });
    expect(first.alerts).toBe(1);
    expect((await rowOf(repo, 1))?.alertedAt).not.toBeNull();
    await runScout(s, steps, { summary: false });
    expect(slackPosts(fixtures)).toEqual([{ kind: "acceptance", leadId: "T-01" }]);
  });

  it("gives the alert claim back when Slack fails, so the next scout posts it once", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    fixtures.override("slack", "/incoming-webhook", () => ({ status: 500, body: {} }));
    const event = { ...accepted, profileUrl: fixtureUrl(1) };
    expect(await handleHeyReachEvent(s, steps, event)).toMatchObject({
      outcome: "accepted",
      alerted: false,
    });
    expect((await rowOf(repo, 1))?.alertedAt).toBeNull();
    fixtures.overrides.delete("slack /incoming-webhook");
    expect((await runScout(s, steps, { summary: false })).alerts).toBe(1);
    await runScout(s, steps, { summary: false });
    // One failed post, then exactly one delivered post.
    expect(slackPosts(fixtures)).toHaveLength(2);
    expect((await rowOf(repo, 1))?.alertedAt).not.toBeNull();
  });

  it("a retried webhook posts the alert the first attempt never sent", async () => {
    const { s, repo, fixtures, steps } = setup();
    const lead = await withRow(repo, 1, "accepted");
    // First attempt accepted the row, then failed before its alert step.
    await repo.upsertOutreach(lead.id, "dry_run", { alertedAt: null });
    const event = { ...accepted, profileUrl: fixtureUrl(1) };
    expect(await handleHeyReachEvent(s, steps, event)).toMatchObject({
      outcome: "duplicate",
      alerted: true,
    });
    expect(await handleHeyReachEvent(s, steps, event)).toMatchObject({ alerted: false });
    await runScout(s, steps, { summary: false });
    expect(slackPosts(fixtures)).toHaveLength(1);
  });
});

describe("webhook acceptances", () => {
  it("accepts the lead, writes Airtable once and posts one Slack alert", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    const r = await handleHeyReachEvent(s, steps, {
      ...accepted,
      profileUrl: fixtureUrl(1),
      occurredAt: new Date(THU_1600 - HOUR).toISOString(),
    });
    expect(r).toMatchObject({ outcome: "accepted", alerted: true });
    const row = await rowOf(repo, 1);
    expect(row).toMatchObject({ status: "accepted" });
    expect(row?.acceptedAt?.getTime()).toBe(THU_1600 - HOUR);
    expect(airtableWrites(fixtures)).toEqual([{ leadId: "T-01", status: "accepted" }]);
    expect(slackPosts(fixtures)).toEqual([{ kind: "acceptance", leadId: "T-01" }]);
  });

  it("posts exactly one alert when the webhook repeats and the scout also sees the acceptance", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    await connected(fixtures, 1);
    fixtures.override("heyreach", "/campaign/GetLeadsFromCampaign", () =>
      ok({ items: [{ profileUrl: fixtureUrl(1), leadConnectionStatus: "ConnectionAccepted" }] }),
    );
    const event = { ...accepted, profileUrl: fixtureUrl(1) };
    const first = await handleHeyReachEvent(s, steps, event);
    const second = await handleHeyReachEvent(s, steps, event);
    const scout = await runScout(s, steps, { summary: false });
    expect(first.outcome).toBe("accepted");
    expect(second).toMatchObject({ outcome: "duplicate", alerted: false });
    expect(scout.accepted).toBe(0);
    expect(slackPosts(fixtures)).toHaveLength(1);
    expect(airtableWrites(fixtures).filter((w) => w.status === "accepted")).toHaveLength(1);
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(0);
  });

  it("accepts an expired request that is accepted late", async () => {
    const { s, repo, steps } = setup();
    await withRow(repo, 1, "pending_expired");
    const r = await handleHeyReachEvent(s, steps, { ...accepted, profileUrl: fixtureUrl(1) });
    expect(r.outcome).toBe("accepted");
  });

  it("refines the send time from CONNECTION_REQUEST_SENT", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    const at = new Date(THU_1600 - 90 * 60 * 1000).toISOString();
    const r = await handleHeyReachEvent(s, steps, {
      eventType: "CONNECTION_REQUEST_SENT",
      profileUrl: fixtureUrl(1),
      occurredAt: at,
    });
    expect(r).toMatchObject({ outcome: "sent_refined", alerted: false });
    expect((await rowOf(repo, 1))?.requestSentAt?.toISOString()).toBe(at);
    expect(airtableWrites(fixtures)).toEqual([{ leadId: "T-01", status: "sent" }]);
    expect(slackPosts(fixtures)).toHaveLength(0);
  });

  it("changes nothing for an unknown profile or a lead that is not pending", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 2, "not_sent");
    expect(
      await handleHeyReachEvent(s, steps, {
        ...accepted,
        profileUrl: "https://www.linkedin.com/in/someone-else",
      }),
    ).toMatchObject({ outcome: "unknown_lead", leadUuid: null });
    expect(
      (await handleHeyReachEvent(s, steps, { ...accepted, profileUrl: fixtureUrl(2) })).outcome,
    ).toBe("duplicate");
    expect(
      (
        await handleHeyReachEvent(s, steps, {
          eventType: "CONNECTION_REQUEST_SENT",
          profileUrl: fixtureUrl(2),
          occurredAt: null,
        })
      ).outcome,
    ).toBe("ignored");
    expect(await rowOf(repo, 2)).toMatchObject({ status: "not_sent" });
    expect(fixtures.calls).toHaveLength(0);
  });
});

describe("daily summary and trial end", () => {
  it("posts the summary with status counts and a [DRY RUN] prefix", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    await withRow(repo, 2, "accepted");
    await withRow(repo, 3, "accepted");
    const summary = await runScout(s, steps, { summary: true });
    expect(summary.counts).toEqual({ sent: 1, accepted: 2 });
    expect(summary.summaryText?.startsWith("[DRY RUN] ")).toBe(true);
    expect(summary.summaryText).toContain("accepted 2");
    expect(summary.summaryText).not.toMatch(/[\u2013\u2014]/);
    expect(slackPosts(fixtures)).toEqual([{ kind: "summary", leadId: null }]);
  });

  it("posts no summary on the morning run", async () => {
    const { s, fixtures, steps } = setup();
    expect((await runScout(s, steps, { summary: false })).summaryText).toBeNull();
    expect(slackPosts(fixtures)).toHaveLength(0);
  });

  it("after the trial ends: one note, no tracking calls, and no second note", async () => {
    const { s, repo, fixtures, steps, clock } = setup({
      env: { HEYREACH_TRIAL_ENDS_ON: "2026-10-28" },
    });
    await withRow(repo, 1);
    const first = await runScout(s, steps, { summary: true });
    expect(first.stoppedBy).toBe("trial_ended");
    clock.advance(8 * HOUR);
    const second = await runScout(s, steps, { summary: true });
    expect(second.stoppedBy).toBe("trial_ended");
    expect(slackPosts(fixtures)).toEqual([{ kind: "tracking_stopped", leadId: null }]);
    expect(fixtures.calls.filter((c) => c.provider === "heyreach")).toHaveLength(0);
    expect(fixtures.of("/v0/{base}/{table}/sent-manually")).toHaveLength(0);
    const health = await repo.getProviderHealth("heyreach:dry_run");
    expect(health?.state).toBe("exhausted");
    expect(health?.lastError?.startsWith(TRACKING_STOPPED_MARKER)).toBe(true);
  });

  it("posts the tracking-stopped note on a later run when the first post fails", async () => {
    const { s, repo, fixtures, steps, clock } = setup({
      env: { HEYREACH_TRIAL_ENDS_ON: "2026-10-28" },
    });
    await withRow(repo, 1);
    fixtures.override("slack", "/incoming-webhook", () => ({ status: 500, body: {} }));
    expect((await runScout(s, steps, { summary: true })).stoppedBy).toBe("trial_ended");
    const afterFail = await repo.getProviderHealth("heyreach:dry_run");
    expect(afterFail?.state).toBe("exhausted");
    expect(afterFail?.lastError?.startsWith(TRACKING_STOPPED_MARKER)).toBe(false);
    fixtures.override("slack", "/incoming-webhook", () => ({ status: 200, body: "ok" }));
    clock.advance(8 * HOUR);
    expect((await runScout(s, steps, { summary: true })).stoppedBy).toBe("trial_ended");
    clock.advance(8 * HOUR);
    await runScout(s, steps, { summary: true });
    // One failed post, one delivered retry, nothing on the third run.
    expect(slackPosts(fixtures)).toEqual([
      { kind: "tracking_stopped", leadId: null },
      { kind: "tracking_stopped", leadId: null },
    ]);
    const health = await repo.getProviderHealth("heyreach:dry_run");
    expect(health?.lastError?.startsWith(TRACKING_STOPPED_MARKER)).toBe(true);
    expect(fixtures.calls.filter((c) => c.provider === "heyreach")).toHaveLength(0);
  });

  it("stops tracking and posts one note when HeyReach refuses the key", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    fixtures.override("heyreach", "/MyNetwork/IsConnection", () => ({ status: 401, body: {} }));
    const first = await runScout(s, steps, { summary: true });
    expect(first).toMatchObject({ stoppedBy: "heyreach_auth", summaryText: null });
    expect((await repo.getProviderHealth("heyreach:dry_run"))?.state).toBe("exhausted");
    const second = await runScout(s, steps, { summary: true });
    expect(second.stoppedBy).toBe("heyreach_auth");
    expect(slackPosts(fixtures)).toEqual([{ kind: "tracking_stopped", leadId: null }]);
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(1);
  });

  it("stops tracking when the campaign lead read is refused", async () => {
    const { s, repo, fixtures, steps } = setup();
    await withRow(repo, 1);
    fixtures.override("heyreach", "/campaign/GetLeadsFromCampaign", () => ({
      status: 403,
      body: {},
    }));
    expect((await runScout(s, steps, { summary: false })).stoppedBy).toBe("heyreach_auth");
    expect(fixtures.of("/MyNetwork/IsConnection")).toHaveLength(0);
  });
});
