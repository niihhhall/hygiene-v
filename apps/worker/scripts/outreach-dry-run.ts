/**
 * `pnpm outreach:dry-run` runs one LinkedIn outreach day on synthetic leads, then the 16:00
 * scout with the daily summary (ADR 0004, MARKEYE-148, MARKEYE-149). Fixtures answer
 * HeyReach, Airtable and Slack; nothing is sent, nothing is posted and the
 * network is never used. Time is virtual: it starts at the next send day one minute before
 * the send window and every sleep passes instantly.
 *
 *   --leads 5    number of synthetic leads (default 5, at most 100)
 *
 * Env is read from process.env, then apps/worker/.dev.vars (never printed). Refuses to run
 * when LINKEDIN_OUTREACH_MODE=live.
 */
import { parseArgs } from "node:util";
import type { NormalizedLead } from "@hygiene/shared";
import { MemoryRepository } from "../src/db/memory-repository";
import { parseEnv } from "../src/lib/env";
import { createLogger } from "../src/lib/logger";
import { isSendDay, zonedParts, zonedToUtc } from "../src/lib/timezone";
import type { Clock } from "../src/lib/utils";
import { inlineOutreachSteps, runOutreachDay, runScout } from "../src/pipeline/linkedin-outreach";
import { buildOutreachServices } from "../src/pipeline/outreach-services";
import { loadDevVars } from "./lib/cli";

const { values: args } = parseArgs({
  options: { leads: { type: "string", default: "5" } },
});

/** Virtual clock: sleep moves time forward at once. */
class VirtualClock implements Clock {
  constructor(private t: number) {}
  now(): number {
    return this.t;
  }
  sleep(ms: number): Promise<void> {
    this.t += Math.max(0, ms);
    return Promise.resolve();
  }
}

/** The calendar day after `date` (YYYY-MM-DD); daylight-saving changes cannot skip a day. */
function nextDate(date: string): string {
  const [year = 1970, month = 1, day = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

/** Next send day (from `nowMs`) at one minute before the window start, in `tz`. */
function nextStart(nowMs: number, startMinutes: number, tz: string, weekends: boolean): number {
  let date = zonedParts(nowMs, tz).date;
  for (let d = 0; d < 8; d++) {
    const at = zonedToUtc(date, Math.max(0, startMinutes - 1), tz);
    if (at > nowMs && isSendDay(at, tz, weekends)) return at;
    date = nextDate(date);
  }
  throw new Error("no send day found in the next 8 days");
}

function syntheticLead(n: number): NormalizedLead {
  const id = String(n);
  return {
    lead_id: `DRY-${id.padStart(3, "0")}`,
    full_name: `Test Lead ${id}`,
    first_name: "Test",
    middle_name: null,
    last_name: `Lead${id}`,
    job_title: "Founder",
    company_name: `Example Firm ${id}`,
    company_domain: "example.com",
    company_website: "https://example.com",
    linkedin_url: `https://www.linkedin.com/in/fixture-lead-${id}`,
    linkedin_status: "linkedin_live",
    email_raw: `test.lead${id}@example.com`,
    email_masked: false,
    email_domain: "example.com",
    email_local_masked: null,
    email_first_initial: "t",
    email_status: "verified",
    country: "US",
    campaign_status: null,
    prior_emails_sent: 0,
    prior_replies: 0,
    latest_sent_at: null,
    latest_reply_at: null,
    previous_context: null,
    notes: null,
  };
}

const pad = (v: string, n: number) => (v.length > n ? v.slice(0, n) : v.padEnd(n));

async function main() {
  const count = Number(args.leads);
  if (!Number.isInteger(count) || count < 1 || count > 100)
    throw new Error("--leads must be a whole number from 1 to 100");

  const raw: Record<string, unknown> = { ...loadDevVars(), ...process.env };
  if (raw["LINKEDIN_OUTREACH_MODE"] === "live")
    throw new Error("refusing to run: LINKEDIN_OUTREACH_MODE=live. This script is dry run only.");
  const env = parseEnv({ ...raw, LINKEDIN_OUTREACH_MODE: "dry_run" });
  if (env.outreachLive) throw new Error("refusing to run: outreach would be live");

  const tz = env.LINKEDIN_SEND_TIMEZONE;
  const clock = new VirtualClock(
    nextStart(Date.now(), env.LINKEDIN_SEND_WINDOW.startMinutes, tz, env.LINKEDIN_SEND_WEEKENDS),
  );
  const repo = new MemoryRepository(() => new Date(clock.now()));
  const logger = createLogger({ level: "warn" });
  const s = buildOutreachServices(env, repo, logger, { clock });
  if (s.live || s.ctx.mode !== "dry_run")
    throw new Error("refusing to run: context is not dry run");

  for (let i = 1; i <= count; i++) {
    const { lead } = await repo.upsertLead(syntheticLead(i));
    await repo.updateLead(lead.id, {
      nextAction: "ready_for_phase_2",
      linkedinStatus: "linkedin_live",
      airtableSyncStatus: "synced",
      airtableRecordId: `rec_fixture_${String(i)}`,
    });
  }

  const startLocal = zonedParts(clock.now(), tz);
  process.stdout.write(
    `\nDRY RUN, fixtures only, nothing is sent. No network.\n` +
      `${String(count)} synthetic leads · day ${startLocal.date} (${tz}) · window ${env.LINKEDIN_SEND_WINDOW.start} to ${env.LINKEDIN_SEND_WINDOW.end} · daily limit ${String(env.LINKEDIN_DAILY_LIMIT)}\n\n`,
  );

  const steps = inlineOutreachSteps(clock);
  const summary = await runOutreachDay(s, steps);
  const daySent = new Map(summary.results.map((r) => [r.leadId, r.status]));

  // The 16:00 scout of the same day (with the daily summary).
  const scoutAt = zonedToUtc(startLocal.date, 16 * 60, tz);
  if (scoutAt > clock.now()) await clock.sleep(scoutAt - clock.now());
  const scout = await runScout(s, steps, { summary: true });

  const hhmm = (d: Date | null) => {
    if (!d) return "-";
    const m = zonedParts(d.getTime(), tz).minutes;
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const header = [
    pad("lead_id", 9),
    pad("name", 16),
    pad("planned", 8),
    pad("day run", 18),
    pad("after scout", 18),
    "detail",
  ].join(" ");
  process.stdout.write(`${header}\n${"-".repeat(header.length + 20)}\n`);
  for (let i = 1; i <= count; i++) {
    const n = syntheticLead(i);
    const lead = await repo.getLeadByLeadId(n.lead_id);
    const row = lead ? await repo.getOutreach(lead.id, s.mode) : null;
    const planned = summary.results.find((r) => r.leadId === n.lead_id);
    process.stdout.write(
      [
        pad(n.lead_id, 9),
        pad(n.full_name ?? "", 16),
        pad(hhmm(row?.plannedFor ?? null), 8),
        pad(daySent.get(n.lead_id) ?? "not_sent", 18),
        pad(row?.status ?? "not_sent", 18),
        planned?.detail ?? row?.detail ?? "",
      ].join(" ") + "\n",
    );
  }
  process.stdout.write(
    `\nday run: planned ${String(summary.planned)} · sent ${String(summary.sent)} · already connected ${String(summary.alreadyConnected)} · sent by hand ${String(summary.sentManually)} · held ${String(summary.held)} · failed ${String(summary.failed)} · put back ${String(summary.reset)} · stopped by ${summary.stoppedBy ?? "none"}\n` +
      `scout 16:00: checked ${String(scout.checked)} · accepted ${String(scout.accepted)} · Slack alerts ${String(scout.alerts)} (fixture) · expired ${String(scout.expired)} · stopped by ${scout.stoppedBy ?? "none"}\n` +
      `summary (not posted, fixture): ${scout.summaryText ?? "-"}\n\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
