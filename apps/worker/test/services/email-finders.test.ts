import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { noopLogger } from "../../src/lib/logger";
import {
  hunterFindEmail,
  parseHunter,
  parseProspeo,
  prospeoFindEmail,
} from "../../src/services/email-finders.service";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const key = { apiKey: "test-only-fake-credential-123" };
const person = {
  firstName: "Jane",
  lastName: "Doe",
  domain: "acme.example",
  linkedinUrl: "https://www.linkedin.com/in/janedoe",
};
const ctx = (f: typeof fetch, repo = new MemoryRepository()): CallContext => ({
  repo,
  logger: noopLogger,
  mode: "live",
  fetch: f,
  clock: new FakeClock(),
  retry: { maxAttempts: 1 },
});

describe("prospeoFindEmail", () => {
  it("looks the person up by LinkedIn URL and returns a revealed, verified address", async () => {
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json(200, {
          error: false,
          person: { email: { status: "VERIFIED", revealed: true, email: "Jane@Acme.example" } },
        }),
      ),
    );
    expect(await prospeoFindEmail(person, key, ctx(f))).toEqual({
      kind: "found",
      provider: "prospeo",
      email: "jane@acme.example",
      verified: true,
      score: null,
      acceptAll: null,
      fromCache: false,
      publicSources: null,
    });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://api.prospeo.io/enrich-person");
    expect((init?.headers as Record<string, string>)["X-KEY"]).toBe(key.apiKey);
    expect(JSON.parse(init?.body as string)).toEqual({
      only_verified_email: true,
      data: { linkedin_url: person.linkedinUrl },
    });
  });

  it("treats a no-match error as not found and other errors as unavailable", async () => {
    const nomatch = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(400, { error: true, error_code: "NO_MATCH" })),
    );
    expect(await prospeoFindEmail(person, key, ctx(nomatch))).toMatchObject({
      kind: "not_found",
      reason: "NO_MATCH",
    });
    const denied = vi.fn<typeof fetch>(() =>
      Promise.resolve(json(401, { error: true, error_code: "INVALID_API_KEY" })),
    );
    expect(await prospeoFindEmail(person, key, ctx(denied))).toMatchObject({ kind: "failed" });
    expect(
      await prospeoFindEmail({ ...person, linkedinUrl: null }, key, ctx(denied)),
    ).toMatchObject({
      kind: "not_found",
      reason: "no LinkedIn URL",
    });
  });

  it("does not use a masked address", () => {
    expect(
      parseProspeo(
        { error: false, person: { email: { revealed: false, email: "jane.*****@acme.example" } } },
        false,
      ),
    ).toMatchObject({ kind: "not_found" });
  });
});

describe("hunterFindEmail", () => {
  it("asks by domain and name, keeps the key out of the stored payload, and reads the verdict", async () => {
    const repo = new MemoryRepository();
    const insert = vi.spyOn(repo, "insertProviderResponse");
    const f = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        json(200, {
          data: {
            email: "jane@acme.example",
            score: 94,
            accept_all: false,
            verification: { status: "valid" },
          },
        }),
      ),
    );
    expect(await hunterFindEmail(person, key, ctx(f, repo))).toMatchObject({
      kind: "found",
      provider: "hunter",
      email: "jane@acme.example",
      verified: true,
      score: 94,
      acceptAll: false,
    });
    const url = new URL(f.mock.calls[0]![0] as string);
    expect(url.pathname).toBe("/v2/email-finder");
    expect(url.searchParams.get("domain")).toBe("acme.example");
    expect(insert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(insert.mock.calls)).not.toContain(key.apiKey);
  });

  it("returns not found for an empty answer, a refused person, or missing name parts", async () => {
    expect(parseHunter({ data: { email: null } }, false)).toMatchObject({ kind: "not_found" });
    const claimed = vi.fn<typeof fetch>(() => Promise.resolve(json(451, { errors: [] })));
    expect(await hunterFindEmail(person, key, ctx(claimed))).toMatchObject({ kind: "not_found" });
    expect(await hunterFindEmail({ ...person, lastName: null }, key, ctx(claimed))).toMatchObject({
      kind: "not_found",
    });
  });

  it("answers from fixtures in dry run without calling fetch", async () => {
    const f = vi.fn<typeof fetch>();
    const dry = { ...ctx(f), mode: "dry_run" as const, fixtures: dryRunFixtures };
    expect((await hunterFindEmail(person, key, dry)).kind).toMatch(/found|not_found/);
    expect((await prospeoFindEmail(person, key, dry)).kind).toMatch(/found|not_found/);
    expect(f).not.toHaveBeenCalled();
  });
});
