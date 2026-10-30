import { CSV_COLUMNS } from "@hygiene/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, tokensMatch, type OutboundEvent } from "../../src/api/app";
import { MemoryRepository } from "../../src/db/memory-repository";
import { parseEnv } from "../../src/lib/env";
import { noopLogger } from "../../src/lib/logger";
import { normalizedLead } from "../helpers/fixtures";

const TOKEN = "test-only-api-token";
const auth = { authorization: `Bearer ${TOKEN}` };
const CSV_VALUES: Partial<Record<string, string>> = {
  lead_id: "L-9",
  full_name: "Ann Lee",
  email_raw: "a****@a.com",
  linkedin_url: "https://www.linkedin.com/in/annlee",
};
const csv = [CSV_COLUMNS.join(","), CSV_COLUMNS.map((c) => CSV_VALUES[c] ?? "").join(",")].join(
  "\n",
);

describe("API", () => {
  let repo: MemoryRepository;
  let sent: OutboundEvent[];
  let app: ReturnType<typeof createApp>;
  const build = (env: Record<string, string> = {}, withRepo = true) =>
    createApp({
      env: parseEnv({ API_TOKEN: TOKEN, DATABASE_URL: "postgres://test", ...env }),
      logger: noopLogger,
      repo: () => (withRepo ? repo : null),
      sendEvents: (events) => {
        sent.push(...events);
        return Promise.resolve(events.map((e) => `evt_${e.id}`));
      },
      pingDatabase: () => Promise.resolve({ ok: true, latencyMs: 3 }),
      now: () => new Date("2026-10-23T10:00:00Z"),
    });

  beforeEach(async () => {
    repo = new MemoryRepository();
    sent = [];
    app = build();
    await repo.upsertLead(normalizedLead());
  });

  describe("auth", () => {
    it.each([
      ["GET", "/api/leads"],
      ["GET", "/api/leads/L-1"],
      ["POST", "/api/leads/L-1/rerun"],
      ["POST", "/api/leads/L-1/manual-email"],
      ["POST", "/api/leads/import-csv"],
      ["GET", "/api/imports/x"],
      ["POST", "/api/debug/sentry"],
      ["POST", "/api/alerts/test"],
    ])("rejects %s %s without a valid token", async (method, path) => {
      for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }]) {
        const res = await app.request(path, { method, headers });
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: { code: "UNAUTHORIZED" } });
      }
    });

    it("the Sentry test route throws a data-free error behind auth", async () => {
      const res = await app.request("/api/debug/sentry", { method: "POST", headers: auth });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: { code: "INTERNAL", message: "internal error" } });
    });

    it("the alert test posts the Slack samples and queues a failing Inngest job", async () => {
      const alertTest = vi.fn(() => Promise.resolve({ posted: 7, delivered: 7 }));
      const tested = createApp({
        env: parseEnv({ API_TOKEN: TOKEN, DATABASE_URL: "postgres://test" }),
        logger: noopLogger,
        repo: () => repo,
        sendEvents: (events) => {
          sent.push(...events);
          return Promise.resolve(events.map((e) => e.id));
        },
        pingDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
        alertTest,
      });
      const res = await tested.request("/api/alerts/test", { method: "POST", headers: auth });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        slack: { posted: 7, delivered: 7 },
        sentry: "sent",
        inngest: "queued",
      });
      expect(alertTest).toHaveBeenCalledOnce();
      expect(sent.map((e) => e.name)).toEqual(["ops/alert-test.requested"]);
      const crash = await tested.request("/api/alerts/test?crash=true", {
        method: "POST",
        headers: auth,
      });
      expect(crash.status).toBe(500);
      expect(crash.headers.get("x-alert-test-crash")).toBe("1");
    });

    it("never marks an ordinary 500 as the alert test crash", async () => {
      const res = await app.request("/api/debug/sentry", { method: "POST", headers: auth });
      expect(res.status).toBe(500);
      expect(res.headers.get("x-alert-test-crash")).toBeNull();
    });

    it("fails closed when API_TOKEN is not configured", async () => {
      const open = createApp({
        env: parseEnv({}),
        logger: noopLogger,
        repo: () => repo,
        sendEvents: () => Promise.resolve([]),
        pingDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
      });
      expect(
        (await open.request("/api/leads", { headers: { authorization: "Bearer anything" } }))
          .status,
      ).toBe(401);
    });

    it("compares tokens correctly", async () => {
      expect(await tokensMatch("abc", "abc")).toBe(true);
      expect(await tokensMatch("abc", "abd")).toBe(false);
    });
  });

  describe("GET /api/health", () => {
    it("returns only a status without a token", async () => {
      const res = await app.request("/api/health");
      expect(await res.json()).toEqual({ status: "ok" });
    });

    it("returns the full report with a token and never leaks secret values", async () => {
      const a = build({ BOUNCER_API_KEY: "secret-bouncer-key", RUN_MODE: "dry_run" });
      await repo.setProviderHealth("emailable:dry_run", {
        state: "cooling_down",
        cooldownUntil: new Date("2026-10-23T11:00:00Z"),
      });
      const res = await a.request("/api/health", { headers: auth });
      const body = await res.json<Record<string, unknown>>();
      expect(JSON.stringify(body)).not.toMatch(
        /secret-bouncer-key|postgres:\/\/test|test-only-api-token/,
      );
      expect(body).toMatchObject({
        status: "ok",
        mode: "dry_run",
        database: { ok: true },
        providers: {
          verification_chain: [
            { provider: "bouncer", configured: true, state: "available" },
            { provider: "emailable", configured: false, state: "cooling_down" },
            { provider: "kickbox", state: "available" },
            { provider: "zerobounce", state: "available" },
          ],
          verification_budget: { limit: 500, used: 0 },
        },
      });
    });
  });

  describe("POST /api/leads/import-csv", () => {
    it("stores an uploaded CSV and starts the import workflow", async () => {
      const form = new FormData();
      form.set("file", new File([csv], "leads.csv", { type: "text/csv" }));
      form.set("limit", "10");
      form.set("trigger_hygiene", "false");
      const res = await app.request("/api/leads/import-csv", {
        method: "POST",
        headers: auth,
        body: form,
      });
      expect(res.status).toBe(202);
      const body = await res.json<{ import_id: string; deduplicated_upload: boolean }>();
      expect(body.deduplicated_upload).toBe(false);
      expect(sent).toEqual([
        expect.objectContaining({
          name: "leads/csv.import.requested",
          data: { importId: body.import_id, triggerHygiene: false, limit: 10 },
        }),
      ]);
      expect((await repo.getImport(body.import_id))?.csvText).toBe(csv);
    });

    it("recognises an identical re-upload", async () => {
      const upload = () => {
        const form = new FormData();
        form.set("file", new File([csv], "leads.csv"));
        return app.request("/api/leads/import-csv", { method: "POST", headers: auth, body: form });
      };
      const first = await (await upload()).json<{ import_id: string }>();
      const second = await (
        await upload()
      ).json<{ import_id: string; deduplicated_upload: boolean }>();
      expect(second).toMatchObject({ import_id: first.import_id, deduplicated_upload: true });
    });

    it("re-processes an existing import by reference", async () => {
      const { row } = await repo.createImport({
        filename: null,
        csvText: csv,
        contentSha256: "x",
        options: {},
      });
      const res = await app.request("/api/leads/import-csv", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ import_id: row.id }),
      });
      expect(res.status).toBe(202);
      expect(sent[0]?.data).toEqual({ importId: row.id, triggerHygiene: true });
    });

    it("rejects oversized uploads and missing files", async () => {
      const big = await app.request("/api/leads/import-csv", {
        method: "POST",
        headers: {
          ...auth,
          "content-length": String(6 * 1024 * 1024),
          "content-type": "multipart/form-data; boundary=x",
        },
        body: "x",
      });
      expect(big.status).toBe(413);
      const form = new FormData();
      form.set("other", "x");
      expect(
        (await app.request("/api/leads/import-csv", { method: "POST", headers: auth, body: form }))
          .status,
      ).toBe(422);
    });

    it("returns 404 for an unknown import reference and 422 for a bad id", async () => {
      const h = { ...auth, "content-type": "application/json" };
      expect(
        (
          await app.request("/api/leads/import-csv", {
            method: "POST",
            headers: h,
            body: JSON.stringify({ import_id: crypto.randomUUID() }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await app.request("/api/leads/import-csv", {
            method: "POST",
            headers: h,
            body: JSON.stringify({ import_id: "nope" }),
          })
        ).status,
      ).toBe(422);
    });
  });

  describe("GET /api/imports/:id", () => {
    it("returns the summary", async () => {
      const { row } = await repo.createImport({
        filename: "a.csv",
        csvText: csv,
        contentSha256: "x",
        options: {},
      });
      await repo.updateImport(row.id, {
        status: "complete",
        summary: { total_rows: 1 },
        invalidRows: [],
      });
      const res = await app.request(`/api/imports/${row.id}`, { headers: auth });
      expect(await res.json()).toMatchObject({
        import_id: row.id,
        status: "complete",
        summary: { total_rows: 1 },
        invalid_rows: [],
      });
    });
  });

  describe("POST /api/leads/:leadId/rerun", () => {
    it("sends a hygiene event with force", async () => {
      const res = await app.request("/api/leads/L-1/rerun", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ force: true }),
      });
      expect(res.status).toBe(202);
      expect(sent[0]).toMatchObject({
        name: "leads/hygiene.requested",
        data: { leadId: "L-1", force: true },
      });
    });

    it("accepts an empty body and 404s an unknown lead", async () => {
      expect(
        (await app.request("/api/leads/L-1/rerun", { method: "POST", headers: auth })).status,
      ).toBe(202);
      expect(
        (await app.request("/api/leads/nope/rerun", { method: "POST", headers: auth })).status,
      ).toBe(404);
    });
  });

  describe("POST /api/leads/:leadId/manual-email", () => {
    it("adds a manual candidate and triggers verification", async () => {
      const res = await app.request("/api/leads/L-1/manual-email", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ email: "Jane@Acme.com", note: "from website" }),
      });
      expect(res.status).toBe(202);
      const body = await res.json<{ candidate_id: string }>();
      const lead = (await repo.getLeadByLeadId("L-1"))!;
      const candidates = await repo.listCandidates(lead.id);
      expect(candidates).toEqual([
        expect.objectContaining({
          id: body.candidate_id,
          candidateEmail: "jane@acme.com",
          source: "manual",
          verificationStatus: "pending",
        }),
      ]);
      expect(lead.notes).toContain("manual email added: from website");
      expect(sent[0]).toMatchObject({
        name: "leads/manual-email.submitted",
        data: { leadId: "L-1", candidateId: body.candidate_id },
      });
    });

    it("rejects role addresses unless explicitly allowed", async () => {
      const res = await app.request("/api/leads/L-1/manual-email", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ email: "info@acme.com" }),
      });
      expect(res.status).toBe(422);
      const ok = await app.request("/api/leads/L-1/manual-email", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ email: "info@acme.com", allow_role_address: true }),
      });
      expect(ok.status).toBe(202);
    });

    it("notes an initial mismatch", async () => {
      await app.request("/api/leads/L-1/manual-email", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ email: "bob@acme.com" }),
      });
      expect((await repo.getLeadByLeadId("L-1"))?.notes).toContain(
        "does not match the masked first initial",
      );
    });

    it("validates the email", async () => {
      const res = await app.request("/api/leads/L-1/manual-email", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ email: "not-an-email" }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        error: {
          code: "VALIDATION_FAILED",
          details: [expect.objectContaining({ path: ["email"] })],
        },
      });
    });
  });

  describe("GET /api/leads", () => {
    it("filters and paginates", async () => {
      for (let i = 2; i <= 4; i++) {
        const { lead } = await repo.upsertLead(normalizedLead({ lead_id: `L-${i}` }));
        await repo.updateLead(lead.id, { nextAction: "manual_review" });
      }
      const res = await app.request(
        "/api/leads?next_action=manual_review&page_size=2&sort=lead_id_asc",
        { headers: auth },
      );
      expect(await res.json()).toMatchObject({
        data: [{ lead_id: "L-2" }, { lead_id: "L-3" }],
        pagination: { page: 1, page_size: 2, total: 3, total_pages: 2 },
      });
    });

    it("422s an unknown filter value", async () => {
      expect((await app.request("/api/leads?tier=Z", { headers: auth })).status).toBe(422);
      expect((await app.request("/api/leads?page_size=500", { headers: auth })).status).toBe(422);
    });

    it("503s when the database is not configured", async () => {
      const noDb = build({}, false);
      expect((await noDb.request("/api/leads", { headers: auth })).status).toBe(503);
    });
  });

  describe("GET /api/leads/:leadId", () => {
    it("returns the lead, candidates, LinkedIn result and run history without raw payloads", async () => {
      const lead = (await repo.getLeadByLeadId("L-1"))!;
      await repo.upsertCandidates(lead.id, [
        {
          candidateEmail: "jane@acme.com",
          pattern: "first",
          source: "pattern",
          confidenceScore: 80,
          isRoleAddress: false,
        },
      ]);
      await repo.insertLinkedInResult({
        leadId: lead.id,
        provider: "brightdata",
        status: "linkedin_live",
        rawResponse: { marker: "RAW-PAYLOAD-MARKER" },
      });
      const run = await repo.startAgentRun({
        leadId: lead.id,
        agentName: "linkedin",
        runKey: "r",
        mode: "test",
        input: {},
      });
      await repo.finishAgentRun(run.id, { status: "succeeded" });
      const res = await app.request("/api/leads/L-1", { headers: auth });
      const body = await res.json<Record<string, unknown>>();
      expect(body).toMatchObject({
        lead: { lead_id: "L-1", email_status: "masked_needs_verification" },
        email_candidates: [{ candidate_email: "jane@acme.com", verification_status: "pending" }],
        linkedin_result: { status: "linkedin_live" },
        agent_runs: [{ agent_name: "linkedin", status: "succeeded" }],
      });
      expect(JSON.stringify(body)).not.toContain("RAW-PAYLOAD-MARKER");
    });

    it("404s an unknown lead and unknown routes", async () => {
      expect((await app.request("/api/leads/nope", { headers: auth })).status).toBe(404);
      expect((await app.request("/api/nothing", { headers: auth })).status).toBe(404);
    });
  });

  describe("POST /webhooks/heyreach", () => {
    const SECRET = "test-only-webhook-secret";
    const url = `/webhooks/heyreach?token=${SECRET}`;
    const profileUrl = "https://www.linkedin.com/in/fixture-lead-1";
    const accepted = {
      eventType: "CONNECTION_REQUEST_ACCEPTED",
      timestamp: "2026-10-29T18:00:00Z",
      lead: {
        firstName: "Test",
        lastName: "Lead",
        companyName: "Example Firm",
        profileUrl: "http://linkedin.com/in/fixture-lead-1/",
      },
    };
    const post = (a: ReturnType<typeof createApp>, path: string, body: unknown) =>
      a.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    it("rejects a missing or wrong token, and everything when the secret is unset", async () => {
      const hooked = build({ HEYREACH_WEBHOOK_SECRET: SECRET });
      for (const path of [
        "/webhooks/heyreach",
        "/webhooks/heyreach?token=",
        "/webhooks/heyreach?token=wrong",
      ]) {
        const res = await post(hooked, path, accepted);
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: { code: "UNAUTHORIZED" } });
      }
      expect((await post(build(), url, accepted)).status).toBe(401);
      expect(sent).toHaveLength(0);
    });

    it("sends one minimal event with a stable id and answers 202", async () => {
      const hooked = build({ HEYREACH_WEBHOOK_SECRET: SECRET });
      const res = await post(hooked, url, accepted);
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ accepted: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.name).toBe("linkedin/heyreach.webhook.received");
      expect(sent[0]?.data).toEqual({
        eventType: "CONNECTION_REQUEST_ACCEPTED",
        profileUrl,
        occurredAt: "2026-10-29T18:00:00.000Z",
      });
      expect(sent[0]?.id).toMatch(
        /^heyreach:CONNECTION_REQUEST_ACCEPTED:[0-9a-f]{64}:2026-10-29T18:00:00\.000Z$/,
      );
      expect(JSON.stringify(sent)).not.toContain("Test");

      await post(hooked, url, accepted);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.id).toBe(sent[0]?.id);
    });

    it("reads other field names for the event type, URL and time", async () => {
      const hooked = build({ HEYREACH_WEBHOOK_SECRET: SECRET });
      await post(hooked, url, {
        event_type: "connection_request_sent",
        linkedInUserProfile: { profileUrl },
      });
      expect(sent[0]?.data).toEqual({
        eventType: "CONNECTION_REQUEST_SENT",
        profileUrl,
        occurredAt: null,
      });
      expect(sent[0]?.id).toMatch(/^heyreach:CONNECTION_REQUEST_SENT:[0-9a-f]{64}:no-time$/);
      // A later delivery with a time gets its own id, so it is not dropped as a duplicate.
      await post(hooked, url, {
        event_type: "connection_request_sent",
        linkedInUserProfile: { profileUrl },
        timestamp: "2026-10-29T15:00:00Z",
      });
      expect(sent[1]?.id).not.toBe(sent[0]?.id);
    });

    it("ignores other event types and bodies without a profile URL", async () => {
      const hooked = build({ HEYREACH_WEBHOOK_SECRET: SECRET });
      for (const body of [
        { ...accepted, eventType: "MESSAGE_REPLY_RECEIVED" },
        { eventType: "CONNECTION_REQUEST_ACCEPTED", lead: { profileUrl: "not a url" } },
      ]) {
        const res = await post(hooked, url, body);
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ ignored: true });
      }
      expect(sent).toHaveLength(0);
    });

    it("rejects non-JSON and non-object bodies with 422", async () => {
      const hooked = build({ HEYREACH_WEBHOOK_SECRET: SECRET });
      for (const body of ["not json", "[1,2]", "null", "42"]) {
        const res = await post(hooked, url, body);
        expect(res.status).toBe(422);
      }
      expect(sent).toHaveLength(0);
    });

    it("rejects a body above 64 KB with 413", async () => {
      const hooked = build({ HEYREACH_WEBHOOK_SECRET: SECRET });
      const res = await post(hooked, url, { ...accepted, padding: "x".repeat(70 * 1024) });
      expect(res.status).toBe(413);
      expect(sent).toHaveLength(0);
    });

    it("does not open the bearer-protected routes", async () => {
      const hooked = build({ HEYREACH_WEBHOOK_SECRET: SECRET });
      const res = await hooked.request(`/api/leads?token=${SECRET}`);
      expect(res.status).toBe(401);
    });
  });

  it("hides internal errors behind a generic 500", async () => {
    const failing = createApp({
      env: parseEnv({ API_TOKEN: TOKEN, DATABASE_URL: "x" }),
      logger: noopLogger,
      repo: () => {
        vi.spyOn(repo, "listLeads").mockRejectedValue(new Error("db exploded with secret detail"));
        return repo;
      },
      sendEvents: vi.fn(),
      pingDatabase: () => Promise.resolve({ ok: true, latencyMs: 1 }),
    });
    const res = await failing.request("/api/leads", { headers: auth });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret detail");
  });
});
