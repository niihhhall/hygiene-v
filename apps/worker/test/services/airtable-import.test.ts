import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { noopLogger } from "../../src/lib/logger";
import { fetchWatchedFields } from "../../src/services/airtable-import.service";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const cfg = { apiToken: "test-only-fake-credential-156", baseId: "appBASE", table: "Leads" };

describe("fetchWatchedFields", () => {
  it("reads one record without a fields[] filter, which Airtable rejects with 422 (MARKEYE-156)", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: "rec1",
            fields: { full_name: "Test Lead", linkedin_status: "linkedin_live", notes: "x" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const ctx: CallContext = {
      repo: new MemoryRepository(),
      logger: noopLogger,
      mode: "live",
      fetch: f,
      clock: new FakeClock(Date.UTC(2026, 10, 2, 12)),
      retry: { maxAttempts: 1, random: () => 0 },
    };
    const fields = await fetchWatchedFields(cfg, "rec1", ctx);
    const u = f.mock.calls[0]?.[0];
    const url = new URL(typeof u === "string" ? u : "https://invalid.example");
    expect(url.pathname).toBe("/v0/appBASE/Leads/rec1");
    expect(url.search).toBe("");
    expect(fields).toMatchObject({ full_name: "Test Lead", linkedin_status: "linkedin_live" });
  });
});
