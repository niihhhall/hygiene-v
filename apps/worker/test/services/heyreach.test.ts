import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { HttpError, ResponseShapeError, TimeoutError } from "../../src/lib/errors";
import { noopLogger } from "../../src/lib/logger";
import { dryRunFixtures } from "../../src/services/fixtures";
import {
  HEYREACH_BASE_URL,
  addLeadToCampaign,
  classifyHeyReachError,
  getCampaign,
  getCampaignLeads,
  isConnection,
  listAccounts,
  ACCOUNTS_MAX_PAGES,
  profileHash,
} from "../../src/services/heyreach.service";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const cfg = { apiKey: "test-only-fake-credential-456", campaignId: "2002" };
const profileUrl = "https://www.linkedin.com/in/fixture-lead-1";
const lead = {
  firstName: "Test",
  lastName: "Lead",
  profileUrl,
  companyName: "Example Firm",
  position: "Founder",
};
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

type Init = RequestInit & { headers: Record<string, string> };
const callOf = (f: ReturnType<typeof vi.fn<typeof fetch>>, i = 0) => {
  const [url, init] = f.mock.calls[i] ?? [];
  return { url: typeof url === "string" ? url : "", init: init as Init };
};

describe("HeyReach adapter (live request shape)", () => {
  it("reads the campaign by id with the API key header", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json(200, { id: "2002", status: "in_progress", campaignAccountIds: ["1001"] }),
      ),
    );
    const { ctx } = live(f);
    expect(await getCampaign(cfg, ctx)).toEqual({ status: "IN_PROGRESS", accountIds: [1001] });
    const { url, init } = callOf(f);
    expect(url).toBe(`${HEYREACH_BASE_URL}/campaign/GetById?campaignId=2002`);
    expect(init.method).toBe("GET");
    expect(init.headers["X-API-KEY"]).toBe(cfg.apiKey);
  });

  it("parses string numbers and booleans on accounts", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json(200, {
          totalCount: "2",
          items: [
            {
              id: "1001",
              authIsValid: "true",
              connectionRequestCooldown: "false",
              isActive: "true",
            },
            { id: 1002, authIsValid: false, connectionRequestCooldown: true },
            { nope: true },
          ],
        }),
      ),
    );
    const { ctx } = live(f);
    expect(await listAccounts(cfg, ctx)).toEqual([
      { id: 1001, authIsValid: true, connectionRequestCooldown: false, isActive: true },
      { id: 1002, authIsValid: false, connectionRequestCooldown: true, isActive: false },
    ]);
    const { url, init } = callOf(f);
    expect(url).toBe(`${HEYREACH_BASE_URL}/li_account/GetAll`);
    expect(JSON.parse(init.body as string)).toEqual({ offset: 0, keyword: "", limit: 100 });
  });

  it("reads every page of accounts, so a sender past the first 100 is found", async () => {
    const page = (offset: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: 2000 + offset + i,
        authIsValid: true,
        connectionRequestCooldown: false,
        isActive: true,
      }));
    const f = vi.fn<typeof fetch>((_url, init) => {
      const { offset } = JSON.parse(init?.body as string) as { offset: number };
      return Promise.resolve(
        json(200, { totalCount: 150, items: page(offset, offset === 0 ? 100 : 50) }),
      );
    });
    const { ctx } = live(f);
    const accounts = await listAccounts(cfg, ctx);
    expect(accounts).toHaveLength(150);
    expect(accounts.some((a) => a.id === 2120)).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
    const offsets = f.mock.calls.map(
      (c) => (JSON.parse(c[1]?.body as string) as { offset: number }).offset,
    );
    expect(offsets).toEqual([0, 100]);
  });

  it("stops reading accounts after the page cap even if totalCount says more", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, authIsValid: true }));
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(200, { totalCount: 1_000_000, items: full })),
    );
    const { ctx } = live(f);
    await listAccounts(cfg, ctx);
    expect(f).toHaveBeenCalledTimes(ACCOUNTS_MAX_PAGES);
  });

  it("asks IsConnection with the sender and profile URL only, and stores no URL", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { isConnection: "true" })));
    const { ctx, repo } = live(f);
    const insert = vi.spyOn(repo, "insertProviderResponse");
    expect(await isConnection(cfg, 1001, profileUrl, "pre_send", ctx)).toBe(true);
    const { url, init } = callOf(f);
    expect(url).toBe(`${HEYREACH_BASE_URL}/MyNetwork/IsConnection`);
    expect(JSON.parse(init.body as string)).toEqual({
      senderAccountId: 1001,
      leadProfileUrl: profileUrl,
    });
    const stored = JSON.stringify(insert.mock.calls.map((c) => c[0].requestPayload));
    expect(stored).not.toContain("fixture-lead-1");
    expect(stored).toContain(await profileHash(profileUrl));
    expect(stored).toContain("pre_send");
  });

  it("adds a lead with exactly the allowed fields and no note or message", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(200, { addedLeadsCount: "1", updatedLeadsCount: 0 })),
    );
    const { ctx, repo } = live(f);
    const insert = vi.spyOn(repo, "insertProviderResponse");
    expect(await addLeadToCampaign(cfg, 1001, lead, ctx)).toEqual({
      addedLeadsCount: 1,
      updatedLeadsCount: 0,
      failedLeadsCount: 0,
    });
    const { url, init } = callOf(f);
    expect(url).toBe(`${HEYREACH_BASE_URL}/campaign/AddLeadsToCampaignV2`);
    const body = JSON.parse(init.body as string) as {
      accountLeadPairs: { linkedInAccountId: number; lead: Record<string, unknown> }[];
    } & Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "accountLeadPairs",
      "campaignId",
      "resumeFinishedCampaign",
      "resumePausedCampaign",
    ]);
    expect(body).toMatchObject({
      campaignId: 2002,
      resumeFinishedCampaign: true,
      resumePausedCampaign: false,
    });
    expect(body.accountLeadPairs).toHaveLength(1);
    expect(body.accountLeadPairs[0]?.linkedInAccountId).toBe(1001);
    expect(Object.keys(body.accountLeadPairs[0]?.lead ?? {}).sort()).toEqual([
      "companyName",
      "firstName",
      "lastName",
      "position",
      "profileUrl",
    ]);
    const stored = JSON.stringify(insert.mock.calls.map((c) => c[0].requestPayload));
    expect(stored).not.toContain("Test");
    expect(stored).not.toContain(cfg.apiKey);
  });

  it("reads campaign leads leniently", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json(200, {
          totalCount: "2",
          items: [
            {
              linkedInUserProfile: { profileUrl },
              leadCampaignStatus: "InSequence",
              leadConnectionStatus: "ConnectionAccepted",
            },
            { profileUrl, errorCode: "AlreadyAConnection", leadCampaignStatus: "Failed" },
          ],
        }),
      ),
    );
    const { ctx } = live(f);
    const page = await getCampaignLeads(cfg, 0, 100, ctx);
    expect(page.totalCount).toBe(2);
    expect(page.items[0]).toMatchObject({ profileUrl, leadConnectionStatus: "ConnectionAccepted" });
    expect(page.items[1]).toMatchObject({ errorCode: "AlreadyAConnection" });
    expect(JSON.parse(callOf(f).init.body as string)).toEqual({
      campaignId: 2002,
      offset: 0,
      limit: 100,
    });
  });

  it("falls back to empty values when a body does not parse", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { items: "nope" })));
    const { ctx } = live(f);
    expect(await getCampaign(cfg, ctx)).toEqual({ status: "", accountIds: [] });
    expect(await listAccounts(cfg, ctx)).toEqual([]);
  });

  it("throws an unavailable error for an unreadable campaign leads page", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { items: "nope" })));
    const { ctx } = live(f);
    const error = await getCampaignLeads(cfg, 0, 100, ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResponseShapeError);
    expect(classifyHeyReachError(error)?.kind).toBe("unavailable");
  });

  it("reads an explicit zero-added answer as zero, not as unavailable", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(200, { addedLeadsCount: 0, updatedLeadsCount: 0 })),
    );
    const { ctx } = live(f);
    expect(await addLeadToCampaign(cfg, 1001, lead, ctx)).toEqual({
      addedLeadsCount: 0,
      updatedLeadsCount: 0,
      failedLeadsCount: 0,
    });
  });

  it("throws an unavailable error for an add answer without counts", async () => {
    const partial = [
      {},
      { addedLeadsCount: "many" },
      { updatedLeadsCount: null },
      { updatedLeadsCount: 0 },
      { addedLeadsCount: 0, failedLeadsCount: 1 },
    ];
    for (const body of partial) {
      const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, body)));
      const { ctx } = live(f);
      const error = await addLeadToCampaign(cfg, 1001, lead, ctx).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ResponseShapeError);
      expect(classifyHeyReachError(error)?.kind).toBe("unavailable");
    }
  });

  it("throws an unavailable error for an unreadable IsConnection answer", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(200, { items: "nope" })));
    const { ctx } = live(f);
    const error = await isConnection(cfg, 1001, profileUrl, "scout", ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ResponseShapeError);
    expect(classifyHeyReachError(error)?.kind).toBe("unavailable");
  });

  it("reports the raw page size when a campaign lead does not parse", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json(200, {
          totalCount: 3,
          items: [{ profileUrl }, { profileUrl: 42 }, { profileUrl }],
        }),
      ),
    );
    const { ctx } = live(f);
    const page = await getCampaignLeads(cfg, 0, 100, ctx);
    expect(page.items).toHaveLength(2);
    expect(page.pageSize).toBe(3);
  });
});

describe("classifyHeyReachError", () => {
  it("sorts auth, unavailable and rejected answers", async () => {
    for (const [status, kind] of [
      [401, "auth"],
      [403, "auth"],
      [429, "unavailable"],
      [500, "unavailable"],
      [400, "rejected"],
    ] as const) {
      const f = vi.fn<typeof fetch>(() =>
        Promise.resolve(json(status, { errorMessage: "Campaign not found" })),
      );
      const { ctx } = live(f);
      const error = await getCampaign(cfg, ctx).catch((e: unknown) => e);
      expect({ status, kind: classifyHeyReachError(error)?.kind }).toEqual({ status, kind });
    }
    expect(
      classifyHeyReachError(new HttpError(400, "x", null, { errorMessage: "Bad lead" })),
    ).toEqual({ kind: "rejected", status: 400, message: "Bad lead" });
    expect(classifyHeyReachError(new HttpError(404, "x"))?.message).toBe("HTTP 404");
    expect(classifyHeyReachError(new TimeoutError(30_000))?.kind).toBe("unavailable");
    expect(classifyHeyReachError(new TypeError("fetch failed"))?.kind).toBe("unavailable");
    expect(classifyHeyReachError(new Error("database down"))).toBeNull();
  });
});

describe("HeyReach in dry run", () => {
  it("never calls fetch and stores every row as heyreach:dry_run", async () => {
    const repo = new MemoryRepository();
    const insert = vi.spyOn(repo, "insertProviderResponse");
    const f = vi.fn<typeof fetch>(() => {
      throw new Error("network must not be used in dry run");
    });
    const ctx: CallContext = {
      repo,
      logger: noopLogger,
      mode: "dry_run",
      fetch: f,
      fixtures: dryRunFixtures,
    };
    const campaign = await getCampaign(cfg, ctx);
    expect(campaign).toEqual({ status: "IN_PROGRESS", accountIds: [1001] });
    const accounts = await listAccounts(cfg, ctx);
    expect(accounts).toEqual([
      { id: 1001, authIsValid: true, connectionRequestCooldown: false, isActive: true },
    ]);
    await isConnection(cfg, 1001, profileUrl, "pre_send", ctx);
    const added = await addLeadToCampaign(cfg, 1001, lead, ctx);
    expect(added.addedLeadsCount + added.updatedLeadsCount).toBe(1);
    expect((await getCampaignLeads(cfg, 0, 100, ctx)).items).toEqual([]);
    expect(f).not.toHaveBeenCalled();
    const providers = new Set(insert.mock.calls.map((c) => c[0].provider));
    expect([...providers]).toEqual(["heyreach:dry_run"]);
  });
});
