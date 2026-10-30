import { describe, expect, it } from "vitest";
import { classifyLinkedIn } from "../../src/agents/linkedin.agent";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { buildServices } from "../../src/pipeline/services";
import { VERIFIER_SPECS } from "../../src/services/email-verifiers.service";
import { bucket, dryRunFixtures, fixtureVerdict } from "../../src/services/fixtures";

const emails = Array.from({ length: 400 }, (_, i) => `person${i}@domain${i % 60}.com`);
const respond = (provider: string, endpoint: string, payload: unknown) =>
  dryRunFixtures.respond(provider, endpoint, payload) as { status: number; body: unknown };

describe("dry-run fixtures", () => {
  it("are deterministic", () => {
    expect(bucket("x")).toBe(bucket("x"));
    for (const e of emails.slice(0, 20))
      expect(respond("bouncer", "/v", { email: e })).toEqual(
        respond("bouncer", "/v", { email: e }),
      );
  });

  it("cover every verdict across a realistic sample", () => {
    const seen = new Set(emails.map(fixtureVerdict));
    expect([...seen].sort()).toEqual([
      "catch_all",
      "deliverable",
      "risky",
      "undeliverable",
      "unknown",
    ]);
  });

  it("speak each provider's native format so the real adapters map them consistently", () => {
    for (const email of emails.slice(0, 120)) {
      const expected = fixtureVerdict(email);
      for (const [name, spec] of Object.entries(VERIFIER_SPECS)) {
        const mapped = spec.map(respond(name, spec.endpoint, { email }).body);
        expect(mapped.kind).toBe("verdict");
        if (mapped.kind !== "verdict") continue;
        const want = {
          catch_all: "catch_all",
          deliverable: "safe",
          undeliverable: "invalid",
          unknown: "unknown",
          risky: "risky",
        }[expected];
        expect(mapped.status, `${name} ${email}`).toBe(want);
      }
    }
  });

  it("produce live, unknown and not-found LinkedIn outcomes", () => {
    const statuses = new Set(
      Array.from({ length: 200 }, (_, i) => {
        const { body } = respond("brightdata", "/datasets/v3/scrape", {
          url: `https://www.linkedin.com/in/person-${i}`,
        });
        return classifyLinkedIn({
          kind: "records",
          records: body as never,
          snapshotId: null,
          raw: body,
          fromCache: false,
        }).status;
      }),
    );
    expect([...statuses].sort()).toEqual([
      "linkedin_live",
      "linkedin_not_found",
      "linkedin_unknown",
    ]);
  });

  it("mark every body as a fixture and answer Parallel/Airtable without network", () => {
    expect(respond("bouncer", "/v", { email: "a@b.co" }).body).toMatchObject({ _fixture: true });
    expect(respond("parallel", "/v1/tasks/runs", {}).body).toMatchObject({
      _fixture: true,
      run_id: expect.stringMatching(/^trun_fixture_/) as unknown,
    });
    expect(respond("parallel", "/v1/tasks/runs/result", {}).body).toMatchObject({
      output: { content: { emails: [] } },
    });
    expect(respond("airtable", "/v0", {}).status).toBe(200);
    expect(respond("nobody", "/x", {}).status).toBe(404);
  });

  it("answer HeyReach with a running campaign, one healthy fake sender and spread outcomes", () => {
    expect(respond("heyreach", "/campaign/GetById", { campaignId: "2002" }).body).toMatchObject({
      _fixture: true,
      status: "IN_PROGRESS",
      campaignAccountIds: [1001],
    });
    expect(respond("heyreach", "/li_account/GetAll", {}).body).toMatchObject({
      items: [{ id: 1001, authIsValid: true, connectionRequestCooldown: false }],
    });
    const hashes = Array.from({ length: 400 }, (_, i) => `hash-${String(i)}`);
    const connected = (purpose: string) =>
      hashes.filter(
        (profileHash) =>
          (
            respond("heyreach", "/MyNetwork/IsConnection", { profileHash, purpose }).body as {
              isConnection: boolean;
            }
          ).isConnection,
      ).length;
    expect(connected("pre_send")).toBeGreaterThan(10);
    expect(connected("pre_send")).toBeLessThan(80);
    expect(connected("scout")).toBeGreaterThan(connected("pre_send"));
    const updatedOnly = hashes.filter(
      (profileHash) =>
        (
          respond("heyreach", "/campaign/AddLeadsToCampaignV2", { profileHash }).body as {
            updatedLeadsCount: number;
          }
        ).updatedLeadsCount === 1,
    ).length;
    expect(updatedOnly).toBeGreaterThan(0);
    expect(updatedOnly).toBeLessThan(60);
    expect(
      respond("heyreach", "/MyNetwork/IsConnection", { profileHash: "h", purpose: "scout" }),
    ).toEqual(
      respond("heyreach", "/MyNetwork/IsConnection", { profileHash: "h", purpose: "scout" }),
    );
    expect(respond("heyreach", "/campaign/GetLeadsFromCampaign", {}).body).toMatchObject({
      items: [],
    });
    expect(respond("heyreach", "/unknown", {}).status).toBe(404);
  });

  it("answer Slack and the Airtable outreach endpoints without changing Phase 1 answers", () => {
    expect(respond("slack", "/incoming-webhook", {})).toEqual({
      status: 200,
      body: { _fixture: true, text: "ok" },
    });
    expect(respond("airtable", "/v0/{base}/{table}/lookup", { leadId: "DRY-1" }).body).toEqual({
      _fixture: true,
      records: [
        { id: "recFixture", fields: { lead_id: "DRY-1", linkedin_status: "linkedin_live" } },
      ],
    });
    expect(respond("airtable", "/v0/{base}/{table}/sent-manually", {}).body).toEqual({
      _fixture: true,
      records: [],
    });
    expect(respond("airtable", "/v0/{base}/{table}/owner-guard", {}).body).toEqual({
      _fixture: true,
      records: [],
    });
    expect(respond("airtable", "/v0/{base}/{table}/outreach", {}).body).toEqual({
      _fixture: true,
      records: [],
    });
    expect(respond("airtable", "/v0/{base}/{table}", {})).toEqual({
      status: 200,
      body: { _fixture: true, records: [] },
    });
  });
});

describe("buildServices", () => {
  const repo = new MemoryRepository();

  it("uses fixtures and placeholder credentials outside live mode", () => {
    const s = buildServices(parseEnv({}), repo, noopLogger);
    expect(s.ctx.fixtures).toBeDefined();
    expect(s.ctx.limiterFor?.("bouncer")).toBeUndefined();
    expect(s.chain.providerNames).toEqual(["bouncer", "emailable", "kickbox", "zerobounce"]);
    expect(s.brightdata?.apiToken).toBe("dry-run-placeholder");
    expect(s.parallel).toBeNull();
    expect(s.review).toBeNull();
  });

  it("uses real keys, rate limiters and only configured verifiers in live mode", () => {
    const env = parseEnv({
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
      PARALLEL_ENABLED: "true",
      PARALLEL_API_KEY: "p",
    });
    const s = buildServices(env, repo, noopLogger);
    expect(s.ctx.fixtures).toBeUndefined();
    expect(s.chain.providerNames).toEqual(["kickbox"]);
    expect(s.brightdata).toEqual({ apiToken: "bd", datasetId: "gd_1" });
    expect(s.parallel).toEqual({ apiKey: "p" });
    expect(s.review).not.toBeNull();
    const limiter = s.ctx.limiterFor?.("kickbox");
    expect(limiter).toBeDefined();
    expect(s.ctx.limiterFor?.("kickbox")).toBe(limiter);
  });

  it("lets callers override the verify mode", () => {
    expect(
      buildServices(parseEnv({}), repo, noopLogger, { verifyMode: "learned_order" }).verifyMode,
    ).toBe("learned_order");
  });
});
