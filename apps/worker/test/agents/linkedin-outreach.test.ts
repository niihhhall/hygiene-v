import { describe, expect, it } from "vitest";
import {
  accountProblem,
  accountWarning,
  acceptanceMessage,
  dayStopReason,
  isEligibleForOutreach,
  isPendingExpired,
  mapAddLeadsResult,
  mapCampaignLead,
  ownerSwitchDecision,
  planSendTimes,
  summaryMessage,
  trackingStoppedMessage,
  type DayStopInput,
  type OutreachLeadView,
} from "../../src/agents/linkedin-outreach.agent";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Small deterministic generator (mulberry32) so random tests are repeatable. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const readyLead: OutreachLeadView = {
  linkedinStatus: "linkedin_live",
  linkedinUrl: "https://www.linkedin.com/in/fixture-lead-1",
  airtableSyncStatus: "synced",
  airtableRecordId: "rec_fixture_1",
};

describe("isEligibleForOutreach", () => {
  it("accepts a live lead with a URL and no row or a fresh not_sent row", () => {
    expect(isEligibleForOutreach(readyLead, null)).toBe(true);
    expect(isEligibleForOutreach(readyLead, { status: "not_sent", hold: false })).toBe(true);
  });

  it.each([
    ["not live", { ...readyLead, linkedinStatus: "linkedin_unknown" }],
    ["not found", { ...readyLead, linkedinStatus: "linkedin_not_found" }],
    ["no URL", { ...readyLead, linkedinUrl: null }],
    ["blank URL", { ...readyLead, linkedinUrl: "  " }],
    ["not synced to Airtable", { ...readyLead, airtableSyncStatus: "pending" }],
    ["failed to sync to Airtable", { ...readyLead, airtableSyncStatus: "failed" }],
    ["without an Airtable record id", { ...readyLead, airtableRecordId: null }],
  ])("rejects a lead that is %s", (_label, lead) => {
    expect(isEligibleForOutreach(lead, null)).toBe(false);
  });

  it.each(["scheduled", "sent", "sent_manually", "accepted", "already_connected", "failed"])(
    "rejects a lead whose row is already %s",
    (status) => {
      expect(isEligibleForOutreach(readyLead, { status, hold: false })).toBe(false);
    },
  );

  it("rejects a held lead even when the row is not_sent", () => {
    expect(isEligibleForOutreach(readyLead, { status: "not_sent", hold: true })).toBe(false);
  });
});

describe("planSendTimes", () => {
  const startMs = Date.parse("2026-11-02T14:00:00Z");
  const endMs = startMs + 4 * HOUR;

  function checkTimes(times: number[], from: number) {
    for (const t of times) {
      expect(t).toBeGreaterThanOrEqual(from);
      expect(t).toBeLessThan(endMs);
    }
    for (let i = 1; i < times.length; i++) {
      expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(3 * MIN);
    }
  }

  it("plans exactly count times inside the window with gaps of at least 3 minutes", () => {
    for (const seed of [1, 2, 3, 42, 99]) {
      const times = planSendTimes({ startMs, endMs, nowMs: 0, count: 20, random: seeded(seed) });
      expect(times).toHaveLength(20);
      checkTimes(times, startMs);
      expect(new Set(times.slice(1).map((t, i) => t - (times[i] ?? 0))).size).toBeGreaterThan(1);
    }
  });

  it("gives different times for different random seeds", () => {
    const a = planSendTimes({ startMs, endMs, nowMs: 0, count: 10, random: seeded(1) });
    const b = planSendTimes({ startMs, endMs, nowMs: 0, count: 10, random: seeded(2) });
    expect(a).not.toEqual(b);
  });

  it("keeps gaps even when random always returns the extremes", () => {
    for (const r of [0, 0.999_999_9, 1, -1]) {
      const times = planSendTimes({ startMs, endMs, nowMs: 0, count: 20, random: () => r });
      expect(times).toHaveLength(20);
      checkTimes(times, startMs);
    }
  });

  it("starts from now when the run begins late in the window", () => {
    const nowMs = startMs + 3 * HOUR;
    const times = planSendTimes({ startMs, endMs, nowMs, count: 5, random: seeded(7) });
    expect(times).toHaveLength(5);
    checkTimes(times, nowMs);
  });

  it("compresses the count when the remaining window is too short", () => {
    const nowMs = endMs - 10 * MIN;
    const times = planSendTimes({ startMs, endMs, nowMs, count: 20, random: seeded(5) });
    expect(times).toHaveLength(3);
    checkTimes(times, nowMs);
  });

  it("returns nothing after the window, for zero count, or for a zero gap", () => {
    const random = seeded(1);
    expect(planSendTimes({ startMs, endMs, nowMs: endMs, count: 5, random })).toEqual([]);
    expect(planSendTimes({ startMs, endMs, nowMs: 0, count: 0, random })).toEqual([]);
    expect(planSendTimes({ startMs, endMs, nowMs: 0, count: 5, random, minGapMs: 0 })).toEqual([]);
  });
});

describe("dayStopReason", () => {
  const nowMs = Date.parse("2026-11-02T15:00:00Z");
  const ok: DayStopInput = {
    paused: false,
    trialEndsOn: "2026-11-11",
    today: "2026-11-02",
    health: null,
    nowMs,
    inWindow: true,
    sentToday: 0,
    limit: 20,
  };

  it("goes ahead when nothing applies", () => {
    expect(dayStopReason(ok)).toBeNull();
    expect(dayStopReason({ ...ok, trialEndsOn: undefined })).toBeNull();
    expect(dayStopReason({ ...ok, today: "2026-11-11" })).toBeNull();
    expect(
      dayStopReason({ ...ok, health: { state: "available", cooldownUntil: null } }),
    ).toBeNull();
    expect(
      dayStopReason({
        ...ok,
        health: { state: "cooling_down", cooldownUntil: new Date(nowMs - 1) },
      }),
    ).toBeNull();
  });

  it.each<[string, Partial<DayStopInput>]>([
    ["paused", { paused: true }],
    ["trial_ended", { today: "2026-11-12" }],
    ["heyreach_auth", { health: { state: "exhausted", cooldownUntil: null } }],
    ["heyreach_auth", { health: { state: "misconfigured", cooldownUntil: null } }],
    ["day_stopped", { health: { state: "cooling_down", cooldownUntil: new Date(nowMs + 1) } }],
    ["outside_window", { inWindow: false }],
    ["daily_limit", { sentToday: 20 }],
  ])("stops with %s", (reason, patch) => {
    expect(dayStopReason({ ...ok, ...patch })).toBe(reason);
  });

  it("checks the pause switch before anything else", () => {
    expect(dayStopReason({ ...ok, paused: true, inWindow: false, sentToday: 99 })).toBe("paused");
  });
});

describe("ownerSwitchDecision", () => {
  it.each([
    [null, "retry_later"],
    [{ found: false, linkedinStatus: null, liRequestStatus: null }, "retry_later"],
    [{ found: true, linkedinStatus: "linkedin_unknown", liRequestStatus: null }, "hold"],
    [{ found: true, linkedinStatus: null, liRequestStatus: "scheduled" }, "hold"],
    [
      { found: true, linkedinStatus: "linkedin_live", liRequestStatus: "sent_manually" },
      "sent_manually",
    ],
    [{ found: true, linkedinStatus: "linkedin_live", liRequestStatus: "scheduled" }, "proceed"],
    [{ found: true, linkedinStatus: "linkedin_live", liRequestStatus: null }, "proceed"],
  ] as const)("maps %j to %s", (fields, expected) => {
    expect(ownerSwitchDecision(fields)).toBe(expected);
  });
});

describe("mapAddLeadsResult", () => {
  it("maps added, updated-only and failed answers", () => {
    const counts = (added: number, updated: number, failed: number) => ({
      addedLeadsCount: added,
      updatedLeadsCount: updated,
      failedLeadsCount: failed,
    });
    expect(mapAddLeadsResult(counts(1, 0, 0), false)).toBe("sent");
    expect(mapAddLeadsResult(counts(0, 1, 0), false)).toBe("sent_manually");
    expect(mapAddLeadsResult(counts(0, 1, 0), true)).toBe("sent");
    expect(mapAddLeadsResult(counts(0, 0, 1), false)).toBe("failed");
    expect(mapAddLeadsResult(counts(0, 0, 0), true)).toBe("failed");
  });
});

describe("mapCampaignLead", () => {
  it.each([
    [{ leadConnectionStatus: "ConnectionAccepted" }, "accepted"],
    [{ leadConnectionStatus: "connectionaccepted", errorCode: "AlreadyAConnection" }, "accepted"],
    [{ leadCampaignStatus: "Failed", errorCode: "AlreadyAConnection" }, "already_connected"],
    [{ leadCampaignStatus: "Failed", errorCode: "AccountUnderReview" }, "account_warning"],
    [
      { leadCampaignStatus: "Failed", errorCode: "TryingToResendConnectionRequestTooSoon" },
      "sent_manually",
    ],
    [
      { leadCampaignStatus: "Failed", leadCampaignStatusMessage: "Invitation already pending" },
      "sent_manually",
    ],
    [{ errorCode: "InvitationPending" }, "sent_manually"],
    [{ leadCampaignStatus: "Failed", errorCode: "FailedToSendConnection" }, "failed"],
    [{ leadCampaignStatus: "Failed" }, "failed"],
    [{ leadCampaignStatus: "InSequence", leadConnectionStatus: "ConnectionSent" }, "sent"],
    [{ leadCampaignStatus: "Pending", leadConnectionStatus: "None" }, "none"],
    [{ leadCampaignStatus: "Pending", leadCampaignStatusMessage: "Pending" }, "none"],
    [{}, "none"],
  ] as const)("maps %j to %s", (item, expected) => {
    expect(mapCampaignLead(item)).toBe(expected);
  });
});

describe("accountWarning", () => {
  it("warns on invalid auth or an active cooldown, with the reason", () => {
    const ok = { authIsValid: true, connectionRequestCooldown: false, isActive: true };
    expect(accountWarning(ok)).toBe(false);
    expect(accountWarning({ ...ok, authIsValid: false })).toBe(true);
    expect(accountWarning({ ...ok, connectionRequestCooldown: true })).toBe(true);
    expect(accountProblem({ ...ok, authIsValid: false })).toMatch(/disconnected/);
    expect(accountProblem({ ...ok, connectionRequestCooldown: true })).toMatch(/cooldown/);
    // No running campaign (Finished) makes isActive false: not a reason to stop (MARKEYE-155).
    expect(accountWarning({ ...ok, isActive: false })).toBe(false);
  });
});

describe("isPendingExpired", () => {
  const nowMs = Date.parse("2026-11-30T12:00:00Z");
  const createdAt = new Date(nowMs - 30 * DAY);

  it("expires a sent request after 21 days, counted from the send time", () => {
    const sent = (ago: number) => ({
      status: "sent",
      requestSentAt: new Date(nowMs - ago),
      pendingSince: null,
      createdAt,
    });
    expect(isPendingExpired(sent(21 * DAY + HOUR), nowMs)).toBe(true);
    expect(isPendingExpired(sent(20 * DAY), nowMs)).toBe(false);
    expect(
      isPendingExpired(
        { status: "sent", requestSentAt: null, pendingSince: null, createdAt },
        nowMs,
      ),
    ).toBe(false);
  });

  it("counts sent_manually rows from when they became sent_manually, not row creation", () => {
    const row = { status: "sent_manually", requestSentAt: null };
    // A row created 30 days ago (planned earlier) and marked by hand 2 days ago is not expired.
    expect(
      isPendingExpired({ ...row, pendingSince: new Date(nowMs - 2 * DAY), createdAt }, nowMs),
    ).toBe(false);
    expect(
      isPendingExpired({ ...row, pendingSince: new Date(nowMs - 22 * DAY), createdAt }, nowMs),
    ).toBe(true);
    // Older rows without pendingSince fall back to creation time.
    const legacy = { ...row, pendingSince: null };
    expect(isPendingExpired({ ...legacy, createdAt: new Date(nowMs - 22 * DAY) }, nowMs)).toBe(
      true,
    );
    expect(isPendingExpired({ ...legacy, createdAt: new Date(nowMs - 2 * DAY) }, nowMs)).toBe(
      false,
    );
  });

  it("never expires other statuses and honors a custom day count", () => {
    expect(
      isPendingExpired(
        { status: "accepted", requestSentAt: createdAt, pendingSince: null, createdAt },
        nowMs,
      ),
    ).toBe(false);
    expect(
      isPendingExpired(
        { status: "sent", requestSentAt: new Date(nowMs - 3 * DAY), pendingSince: null, createdAt },
        nowMs,
        2,
      ),
    ).toBe(true);
  });
});

describe("Slack messages", () => {
  const lead = {
    fullName: "Test Lead",
    companyName: "Example Co",
    linkedinUrl: "https://www.linkedin.com/in/fixture-lead-1",
  };

  it("prefixes dry-run messages and leaves live messages plain", () => {
    expect(acceptanceMessage(lead, false)).toBe(
      "[DRY RUN] LinkedIn request accepted: Test Lead (Example Co). https://www.linkedin.com/in/fixture-lead-1",
    );
    expect(acceptanceMessage(lead, true).startsWith("LinkedIn request accepted")).toBe(true);
  });

  it("falls back when name, company or URL is missing", () => {
    expect(acceptanceMessage({ fullName: " ", companyName: null, linkedinUrl: null }, true)).toBe(
      "LinkedIn request accepted: A lead.",
    );
  });

  it("summarizes every status in a fixed order", () => {
    const text = summaryMessage({ sent: 3, accepted: 1, sent_manually: 2 }, false);
    expect(text).toBe(
      "[DRY RUN] LinkedIn outreach summary: not sent 0, scheduled 0, sent 3, sent by hand 2, already connected 0, accepted 1, held by owner 0, expired 0, failed 0.",
    );
    expect(summaryMessage({}, true).startsWith("LinkedIn outreach summary")).toBe(true);
  });

  it("never uses en or em dashes", () => {
    for (const text of [
      acceptanceMessage(lead, true),
      acceptanceMessage(lead, false),
      summaryMessage({ sent: 1 }, true),
      summaryMessage({ sent: 1 }, false),
      trackingStoppedMessage("trial_ended", true),
      trackingStoppedMessage("heyreach_auth", false),
    ]) {
      expect(text).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it("says why tracking stopped, with the dry-run prefix outside live", () => {
    expect(trackingStoppedMessage("trial_ended", true)).toContain("trial has ended");
    const auth = trackingStoppedMessage("heyreach_auth", false);
    expect(auth.startsWith("[DRY RUN] ")).toBe(true);
    expect(auth).toContain("API key");
  });
});
