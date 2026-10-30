/**
 * HTTP API (docs/API_CONTRACTS.md, MARKEYE-60..63). Built as a factory over injected
 * dependencies so it can be tested without Workers, Neon or Inngest.
 */
import {
  ImportByReferenceBodySchema,
  ImportOptionsSchema,
  isRoleAddress,
  ListLeadsQuerySchema,
  ManualEmailBodySchema,
  RerunBodySchema,
  type ApiErrorCode,
} from "@hygiene/shared";
import { Hono, type Context } from "hono";
import { routePath } from "hono/route";
import { ZodError } from "zod";
import { NotFoundError, type Repository } from "../db/repository";
import type { AgentRunRow, EmailCandidateRow, LeadRow, LinkedInResultRow } from "../db/schema";
import { configurationStatus, type AppEnv } from "../lib/env";
import { reportError, reportWarning } from "../lib/sentry";
import type { Logger } from "../lib/logger";
import { sha256Hex } from "../lib/utils";
import { mergeNotes } from "../pipeline/lead-hygiene";
import { parseHeyReachWebhook } from "../services/heyreach.service";
import { storedProviderName } from "../services/provider-client";
import { EVENTS, eventIds, HeyReachWebhookEventSchema } from "../inngest/client";

/** Response header the alert test sets when it asks the Worker to crash on purpose. */
export const ALERT_TEST_CRASH_HEADER = "x-alert-test-crash";

export const MAX_CSV_BYTES = 5 * 1024 * 1024;
export const MAX_WEBHOOK_BYTES = 64 * 1024;
export const MANUAL_EMAIL_CONFIDENCE = 95;

export interface OutboundEvent {
  name: string;
  id: string;
  data: Record<string, unknown>;
}

export interface ApiDeps {
  env: AppEnv;
  logger: Logger;
  /** Null when DATABASE_URL is not configured. */
  repo: () => Repository | null;
  sendEvents: (events: OutboundEvent[]) => Promise<string[]>;
  pingDatabase: () => Promise<{ ok: boolean; latencyMs: number }>;
  /** Posts one `[TEST]` sample of every Slack alert; returns how many were delivered. */
  alertTest?: () => Promise<{ posted: number; delivered: number }>;
  now?: () => Date;
}

class ApiError extends Error {
  constructor(
    readonly status: 401 | 404 | 409 | 413 | 422 | 503,
    readonly code: ApiErrorCode | "UNAVAILABLE",
    message: string,
    readonly details?: unknown[],
  ) {
    super(message);
  }
}

/** Constant-time token comparison (hash both sides, then compare fixed-length digests). */
export async function tokensMatch(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function isAuthorized(
  c: { req: { header(name: string): string | undefined } },
  env: AppEnv,
): Promise<boolean> {
  const header = c.req.header("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  // Fail closed: without a configured API_TOKEN nothing is authorized.
  if (!env.API_TOKEN || !token) return false;
  return tokensMatch(token, env.API_TOKEN);
}

// ---- serializers: snake_case, no raw provider payloads ----
export function serializeLead(l: LeadRow) {
  return {
    lead_id: l.leadId,
    full_name: l.fullName,
    first_name: l.firstName,
    middle_name: l.middleName,
    last_name: l.lastName,
    job_title: l.jobTitle,
    company_name: l.companyName,
    company_domain: l.companyDomain,
    company_website: l.companyWebsite,
    linkedin_url: l.linkedinUrl,
    linkedin_status: l.linkedinStatus,
    email_raw: l.emailRaw,
    email_masked: l.emailMasked,
    email_domain: l.emailDomain,
    email_first_initial: l.emailFirstInitial,
    email_status: l.emailStatus,
    verified_email: l.verifiedEmail,
    country: l.country,
    campaign_status: l.campaignStatus,
    prior_emails_sent: l.priorEmailsSent,
    prior_replies: l.priorReplies,
    latest_sent_at: l.latestSentAt?.toISOString() ?? null,
    latest_reply_at: l.latestReplyAt?.toISOString() ?? null,
    previous_context: l.previousContext,
    fit_score: l.fitScore,
    intent_score: l.intentScore,
    total_score: l.totalScore,
    tier: l.tier,
    campaign_track: l.campaignTrack,
    signal_type: l.signalType,
    signal_strength: l.signalStrength,
    research_status: l.researchStatus,
    next_action: l.nextAction,
    notes: l.notes,
    hygiene_status: l.hygieneStatus,
    last_hygiene_run_at: l.lastHygieneRunAt?.toISOString() ?? null,
    airtable_sync_status: l.airtableSyncStatus,
    last_synced_at: l.lastSyncedAt?.toISOString() ?? null,
    created_at: l.createdAt.toISOString(),
    updated_at: l.updatedAt.toISOString(),
  };
}

const serializeLeadSummary = (l: LeadRow) => {
  const s = serializeLead(l);
  return {
    lead_id: s.lead_id,
    full_name: s.full_name,
    company_name: s.company_name,
    tier: s.tier,
    total_score: s.total_score,
    email_status: s.email_status,
    verified_email: s.verified_email,
    linkedin_status: s.linkedin_status,
    campaign_track: s.campaign_track,
    next_action: s.next_action,
    updated_at: s.updated_at,
  };
};

const serializeCandidate = (c: EmailCandidateRow) => ({
  id: c.id,
  candidate_email: c.candidateEmail,
  source: c.source,
  pattern: c.pattern,
  confidence_score: c.confidenceScore,
  verification_status: c.verificationStatus,
  verification_provider: c.verificationProvider,
  is_role_address: c.isRoleAddress,
  is_selected: c.isSelected,
  checked_at: c.checkedAt?.toISOString() ?? null,
});

const serializeLinkedIn = (r: LinkedInResultRow) => ({
  status: r.status,
  provider: r.provider,
  profile_full_name: r.profileFullName,
  profile_title: r.profileTitle,
  profile_company: r.profileCompany,
  profile_location: r.profileLocation,
  public_identifier: r.publicIdentifier,
  checked_at: r.checkedAt.toISOString(),
});

const serializeRun = (r: AgentRunRow) => ({
  agent_name: r.agentName,
  status: r.status,
  mode: r.mode,
  run_key: r.runKey,
  started_at: r.startedAt.toISOString(),
  finished_at: r.finishedAt?.toISOString() ?? null,
  error: r.error,
});

export function createApp(deps: ApiDeps) {
  const app = new Hono();
  const now = deps.now ?? (() => new Date());

  const requireRepo = (): Repository => {
    const repo = deps.repo();
    if (!repo) throw new ApiError(503, "UNAVAILABLE", "DATABASE_URL is not configured");
    return repo;
  };
  const requireLead = async (repo: Repository, leadId: string) => {
    const lead = await repo.getLeadByLeadId(leadId);
    if (!lead) throw new ApiError(404, "NOT_FOUND", `lead not found: ${leadId}`);
    return lead;
  };
  const jsonBody = async (c: Context): Promise<unknown> => {
    const text = await c.req.text();
    if (text.trim() === "") return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ApiError(422, "VALIDATION_FAILED", "body is not valid JSON");
    }
  };

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        },
        err.status,
      );
    }
    if (err instanceof ZodError) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            message: "request validation failed",
            details: err.issues.map((i) => ({ path: i.path, message: i.message })),
          },
        },
        422,
      );
    }
    if (err instanceof NotFoundError)
      return c.json({ error: { code: "NOT_FOUND", message: err.message } }, 404);
    deps.logger.error("unhandled API error", { error: err, path: c.req.path });
    reportError(err, {
      api_path: routePath(c),
      method: c.req.method,
      run_mode: deps.env.RUN_MODE,
    });
    return c.json({ error: { code: "INTERNAL", message: "internal error" } }, 500);
  });

  // ---- health (public minimal; full with token) ----
  app.get("/api/health", async (c) => {
    const config = configurationStatus(deps.env);
    const db = deps.env.DATABASE_URL ? await deps.pingDatabase() : { ok: false, latencyMs: 0 };
    const repo = deps.repo();
    const health = repo ? await repo.listProviderHealth() : [];
    const nowMs = now().getTime();
    const chain = deps.env.VERIFIER_CHAIN_REQUESTED.map((name) => {
      const h = health.find((x) => x.provider === storedProviderName(name, deps.env.RUN_MODE));
      const benched =
        h && h.state !== "available" && h.cooldownUntil && h.cooldownUntil.getTime() > nowMs;
      return {
        provider: name,
        configured: config.verifiers[name],
        state: benched ? h.state : "available",
        ...(benched ? { cooldown_until: h.cooldownUntil?.toISOString() ?? null } : {}),
        credits_remaining: h?.creditsRemaining ?? null,
      };
    });
    const anyVerifier = chain.some((v) => v.configured && v.state === "available");
    const ok = db.ok && (deps.env.RUN_MODE !== "live" || anyVerifier);
    if (!(await isAuthorized(c, deps.env))) return c.json({ status: ok ? "ok" : "degraded" });

    const used = repo
      ? await repo.creditsUsed(
          deps.env.VERIFIER_CHAIN_REQUESTED.map((n) => storedProviderName(n, deps.env.RUN_MODE)),
        )
      : 0;
    return c.json({
      status: ok ? "ok" : "degraded",
      mode: config.mode,
      database: { ok: db.ok, latency_ms: db.latencyMs },
      inngest: { configured: config.inngest, dev: deps.env.INNGEST_DEV },
      providers: {
        brightdata: { configured: config.brightdata },
        parallel: config.parallel,
        airtable: { configured: config.airtable },
        verification_chain: chain,
        verification_budget: { limit: deps.env.VERIFICATION_CREDIT_BUDGET, used },
      },
    });
  });

  // ---- HeyReach webhook (ADR 0004): outside the bearer middleware, token in the query ----
  // HeyReach documents no signing or custom header, so the secret is part of the webhook
  // URL. Fails closed when HEYREACH_WEBHOOK_SECRET is unset. The token is never logged.
  app.post("/webhooks/heyreach", async (c) => {
    const secret = deps.env.HEYREACH_WEBHOOK_SECRET;
    const token = c.req.query("token") ?? "";
    if (!secret || token === "" || !(await tokensMatch(token, secret)))
      throw new ApiError(401, "UNAUTHORIZED", "missing or invalid webhook token");
    const declared = Number(c.req.header("content-length") ?? "0");
    const tooLarge = () =>
      new ApiError(413, "PAYLOAD_TOO_LARGE", `body must be at most ${MAX_WEBHOOK_BYTES} bytes`);
    if (declared > MAX_WEBHOOK_BYTES) throw tooLarge();
    const text = await c.req.text();
    if (new TextEncoder().encode(text).length > MAX_WEBHOOK_BYTES) throw tooLarge();
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      throw new ApiError(422, "VALIDATION_FAILED", "body is not valid JSON");
    }
    const parsed = parseHeyReachWebhook(body);
    if (!parsed) throw new ApiError(422, "VALIDATION_FAILED", "body must be a JSON object");
    // Other event types, or no profile URL: answer 202 so HeyReach does not retry.
    const event = HeyReachWebhookEventSchema.safeParse(parsed);
    if (!event.success) return c.json({ ignored: true }, 202);
    const urlHash = await sha256Hex(event.data.profileUrl);
    await deps.sendEvents([
      {
        name: EVENTS.heyreachWebhook,
        id: eventIds.heyreachWebhook(event.data.eventType, urlHash, event.data.occurredAt),
        data: { ...event.data },
      },
    ]);
    return c.json({ accepted: true }, 202);
  });

  // ---- everything below requires the bearer token ----
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/health") return next();
    if (!(await isAuthorized(c, deps.env)))
      throw new ApiError(401, "UNAUTHORIZED", "missing or invalid bearer token");
    return next();
  });

  /** Sends a test error to Sentry (MARKEYE-94). Bearer token required; contains no data. */
  app.post("/api/debug/sentry", () => {
    throw new Error("Sentry test error from hygiene-v (safe to ignore)");
  });

  /**
   * False alarm (MARKEYE-151): one `[TEST]` sample of every Slack alert, a Sentry warning, and
   * an Inngest job that fails on purpose (its failure handler reports to Sentry). With
   * `?crash=true` the request then throws, so Cloudflare Issues records an exception too.
   * Bearer token required. Uses synthetic text only; sends no LinkedIn request.
   */
  app.post("/api/alerts/test", async (c) => {
    const slack = deps.alertTest ? await deps.alertTest() : { posted: 0, delivered: 0 };
    reportWarning("[TEST] hygiene-v alert check (safe to ignore)", { alert_test: true });
    await deps.sendEvents([
      {
        name: EVENTS.alertTestRequested,
        // Unique per request: Inngest drops a repeated event id for 24 hours.
        id: `alert-test:${String(now().getTime())}:${crypto.randomUUID()}`,
        data: {},
      },
    ]);
    // The Worker entry sees this marker and throws, so Cloudflare Issues records a real
    // exception; any other 500 (say a failed Inngest send above) never carries it.
    if (c.req.query("crash") === "true")
      return c.json({ crash: true }, 500, { [ALERT_TEST_CRASH_HEADER]: "1" });
    return c.json({ slack, sentry: "sent", inngest: "queued" });
  });

  app.post("/api/leads/import-csv", async (c) => {
    const repo = requireRepo();
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > MAX_CSV_BYTES + 64 * 1024)
      throw new ApiError(413, "PAYLOAD_TOO_LARGE", `CSV must be at most ${MAX_CSV_BYTES} bytes`);
    const contentType = c.req.header("content-type") ?? "";

    let importId: string;
    let deduplicated = false;
    let options;
    if (contentType.includes("multipart/form-data")) {
      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File))
        throw new ApiError(422, "VALIDATION_FAILED", 'multipart field "file" is required');
      if (file.size > MAX_CSV_BYTES)
        throw new ApiError(413, "PAYLOAD_TOO_LARGE", `CSV must be at most ${MAX_CSV_BYTES} bytes`);
      options = ImportOptionsSchema.parse({
        ...(form.get("limit") ? { limit: form.get("limit") } : {}),
        ...(form.get("trigger_hygiene") ? { trigger_hygiene: form.get("trigger_hygiene") } : {}),
      });
      const csvText = await file.text();
      const created = await repo.createImport({
        filename: file.name,
        csvText,
        contentSha256: await sha256Hex(csvText),
        options,
      });
      importId = created.row.id;
      deduplicated = !created.created;
    } else {
      const body = ImportByReferenceBodySchema.parse(await jsonBody(c));
      const existing = await repo.getImport(body.import_id);
      if (!existing) throw new ApiError(404, "NOT_FOUND", `import not found: ${body.import_id}`);
      importId = existing.id;
      options = {
        trigger_hygiene: body.trigger_hygiene,
        ...(body.limit === undefined ? {} : { limit: body.limit }),
      };
    }
    await repo.updateImport(importId, { status: "processing", options });
    const ids = await deps.sendEvents([
      {
        name: EVENTS.csvImportRequested,
        // Unique per request so a deliberate re-process isn't swallowed by event dedupe.
        id: `${eventIds.csvImport(importId)}:${now().getTime()}`,
        data: {
          importId,
          triggerHygiene: options.trigger_hygiene,
          ...(options.limit === undefined ? {} : { limit: options.limit }),
        },
      },
    ]);
    return c.json(
      {
        import_id: importId,
        status: "processing",
        deduplicated_upload: deduplicated,
        inngest_event_ids: ids,
      },
      202,
    );
  });

  app.get("/api/imports/:importId", async (c) => {
    const repo = requireRepo();
    const imp = await repo.getImport(c.req.param("importId"));
    if (!imp) throw new ApiError(404, "NOT_FOUND", "import not found");
    return c.json({
      import_id: imp.id,
      status: imp.status,
      filename: imp.filename,
      summary: imp.summary,
      invalid_rows: imp.invalidRows ?? [],
      created_at: imp.createdAt.toISOString(),
      finished_at: imp.finishedAt?.toISOString() ?? null,
    });
  });

  app.post("/api/leads/:leadId/rerun", async (c) => {
    const repo = requireRepo();
    const lead = await requireLead(repo, c.req.param("leadId"));
    const body = RerunBodySchema.parse(await jsonBody(c));
    const runKey = `rerun:${now().getTime()}`;
    const [eventId] = await deps.sendEvents([
      {
        name: EVENTS.hygieneRequested,
        id: eventIds.hygiene(lead.leadId, runKey),
        data: { leadId: lead.leadId, runKey, force: body.force },
      },
    ]);
    return c.json({ lead_id: lead.leadId, event_id: eventId ?? null }, 202);
  });

  app.post("/api/leads/:leadId/manual-email", async (c) => {
    const repo = requireRepo();
    const lead = await requireLead(repo, c.req.param("leadId"));
    const body = ManualEmailBodySchema.parse(await jsonBody(c));
    const role = isRoleAddress(body.email);
    if (role && !body.allow_role_address) {
      throw new ApiError(
        422,
        "VALIDATION_FAILED",
        "generic role addresses (info@, hello@, …) are rejected unless allow_role_address is true",
      );
    }
    const [candidate] = (
      await repo.upsertCandidates(lead.id, [
        {
          candidateEmail: body.email,
          pattern: null,
          source: "manual",
          confidenceScore: MANUAL_EMAIL_CONFIDENCE,
          isRoleAddress: role,
        },
      ])
    ).filter((x) => x.candidateEmail === body.email);
    if (!candidate) throw new Error("manual candidate was not stored");
    const notes: string[] = [`manual email added${body.note ? `: ${body.note}` : ""}`];
    if (
      lead.emailMasked &&
      lead.emailFirstInitial &&
      !body.email.startsWith(lead.emailFirstInitial)
    ) {
      notes.push(
        "manual email does not match the masked first initial; it cannot be auto-promoted",
      );
    }
    await repo.updateLead(lead.id, { notes: mergeNotes(lead.notes, notes) });
    const [eventId] = await deps.sendEvents([
      {
        name: EVENTS.manualEmailSubmitted,
        id: `manual:${lead.leadId}:${candidate.id}:${now().getTime()}`,
        data: { leadId: lead.leadId, candidateId: candidate.id },
      },
    ]);
    return c.json(
      { lead_id: lead.leadId, candidate_id: candidate.id, event_id: eventId ?? null },
      202,
    );
  });

  app.get("/api/leads", async (c) => {
    const repo = requireRepo();
    const query = ListLeadsQuerySchema.parse(c.req.query());
    const { rows, total } = await repo.listLeads(query);
    return c.json({
      data: rows.map(serializeLeadSummary),
      pagination: {
        page: query.page,
        page_size: query.page_size,
        total,
        total_pages: Math.max(1, Math.ceil(total / query.page_size)),
      },
    });
  });

  app.get("/api/leads/:leadId", async (c) => {
    const repo = requireRepo();
    const lead = await requireLead(repo, c.req.param("leadId"));
    const [candidates, linkedin, runs] = await Promise.all([
      repo.listCandidates(lead.id),
      repo.latestLinkedInResult(lead.id),
      repo.listAgentRuns(lead.id, 50),
    ]);
    return c.json({
      lead: serializeLead(lead),
      email_candidates: candidates.map(serializeCandidate),
      linkedin_result: linkedin ? serializeLinkedIn(linkedin) : null,
      agent_runs: runs.map(serializeRun),
    });
  });

  app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "route not found" } }, 404));
  return app;
}
