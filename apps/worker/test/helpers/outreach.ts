/** Shared helpers for LinkedIn outreach tests (synthetic data only). */
import type { LiRequestStatus } from "@hygiene/shared";
import type { MemoryRepository } from "../../src/db/memory-repository";
import { dryRunFixtures } from "../../src/services/fixtures";
import type { FixtureResponder, FixtureResponse } from "../../src/services/provider-client";
import type { FakeClock } from "./fake-clock";
import { normalizedLead } from "./fixtures";

type Override = (payload: unknown) => FixtureResponse | undefined;

/** Counts calls per endpoint, records the clock at each call and lets tests override answers. */
export class CountingFixtures implements FixtureResponder {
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

export const ok = (body: unknown): FixtureResponse => ({ status: 200, body });

/** Seeded random in [0, 1) (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const fixtureUrl = (n: number) => `https://www.linkedin.com/in/fixture-lead-${String(n)}`;

/** Lead T-NN (Test Lead N, example.com), ready_for_phase_2 and linkedin_live by default. */
export async function addLead(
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
      linkedin_url: fixtureUrl(n),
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

/** Outreach rows the Airtable writer sent, as stored payload rows. */
export const airtableWrites = (fixtures: CountingFixtures) =>
  fixtures
    .of("/v0/{base}/{table}/outreach")
    .flatMap((c) => (c.payload as { rows: { leadId: string; status: LiRequestStatus }[] }).rows);

/** Slack posts the fixture answered, as stored payloads. */
export const slackPosts = (fixtures: CountingFixtures) =>
  fixtures.of("/incoming-webhook").map((c) => c.payload as { kind: string; leadId: string | null });
