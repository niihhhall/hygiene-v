/**
 * Parallel.ai Task API adapter — fallback email research (spec §6.3, MARKEYE-51).
 * Disabled by default (PARALLEL_ENABLED=false); only used when no pattern candidate verified.
 *
 * Endpoints per docs.parallel.ai (checked 2026-10-23): POST /v1/tasks/runs with
 * {input, processor, task_spec:{output_schema:{type:"json", json_schema}}} → {run_id,…};
 * GET /v1/tasks/runs/{run_id}/result blocks until complete → {run, output:{type, content, basis}}.
 * Auth header: x-api-key.
 *
 * Results are only ever added as `pending` candidates — never treated as verified.
 * Confirmed live (MARKEYE-74, 7 runs): create answers HTTP 202 {run_id, status: "queued",
 * warnings: [{type: "spec_validation_warning"}], ...}; result answers HTTP 200 {run: {status:
 * "completed"}, output: {type: "json", content: {emails, confidence, source_url, linkedin_url},
 * basis}}. A failed or timed-out run was never seen; it is handled as a failed lookup.
 */
import {
  isRoleAddress,
  parseEmail,
  type CandidateDraft,
  type PersonResearchInput,
} from "@hygiene/shared";
import { z } from "zod";
import { HttpError, TimeoutError } from "../lib/errors";
import { callProvider, type CallContext } from "./provider-client";

const BASE = "https://api.parallel.ai/v1/tasks/runs";
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface ParallelConfig {
  apiKey: string;
  /** Processor tier; "base" is the cheapest tier that does web research. */
  processor?: string;
}

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    emails: {
      type: "array",
      description:
        "Professional email addresses for this exact person found in public sources. Empty if none found. Never guess or construct addresses.",
      items: {
        type: "object",
        properties: {
          email: { type: "string" },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
          source_url: { type: "string" },
        },
        required: ["email", "confidence", "source_url"],
        additionalProperties: false,
      },
    },
  },
  required: ["emails"],
  additionalProperties: false,
} as const;

const ResultSchema = z
  .object({
    output: z
      .object({
        content: z
          .object({
            emails: z.array(
              z
                .object({
                  email: z.string(),
                  confidence: z.string().optional(),
                  source_url: z.string().optional(),
                })
                .loose(),
            ),
          })
          .loose(),
      })
      .loose(),
  })
  .loose();

const CONFIDENCE: Record<string, number> = { high: 75, medium: 50, low: 25 };

export type ParallelResearch =
  | { kind: "candidates"; candidates: CandidateDraft[]; runId: string | null; raw: unknown }
  | { kind: "failed"; reason: string; raw: unknown };

export function researchTaskInput(p: PersonResearchInput): string {
  const lines = [
    `Find the professional work email address of ${p.fullName}`,
    p.companyName ? `at ${p.companyName}` : null,
    p.companyDomain ? `(company website domain: ${p.companyDomain})` : null,
    p.linkedinUrl ? `LinkedIn: ${p.linkedinUrl}` : null,
    p.emailDomain
      ? `Their email is known to be on the domain ${p.emailDomain}${p.emailFirstInitial ? ` and to start with the letter "${p.emailFirstInitial}"` : ""}.`
      : null,
    "Only report addresses that appear in public sources such as the company website, directories or filings; do not construct or guess addresses.",
  ];
  return lines.filter(Boolean).join(" ");
}

export async function researchEmail(
  input: PersonResearchInput,
  cfg: ParallelConfig,
  ctx: CallContext,
  options: { force?: boolean } = {},
): Promise<ParallelResearch> {
  const headers = { "x-api-key": cfg.apiKey };
  const processor = cfg.processor ?? "base";
  try {
    const created = await callProvider(ctx, {
      provider: "parallel",
      endpoint: "/v1/tasks/runs",
      method: "POST",
      url: BASE,
      headers,
      body: {
        input: researchTaskInput(input),
        processor,
        task_spec: { output_schema: { type: "json", json_schema: OUTPUT_SCHEMA } },
      },
      payload: { input, processor },
      cacheTtlMs: CACHE_TTL_MS,
      force: options.force ?? false,
    });
    const runId = z.object({ run_id: z.string() }).loose().safeParse(created.body);
    if (!runId.success)
      return { kind: "failed", reason: "create run returned no run_id", raw: created.body };

    const result = await callProvider(ctx, {
      provider: "parallel",
      endpoint: "/v1/tasks/runs/result",
      method: "GET",
      url: `${BASE}/${encodeURIComponent(runId.data.run_id)}/result`,
      headers,
      payload: { runId: runId.data.run_id },
      cacheTtlMs: CACHE_TTL_MS,
      timeoutMs: 10 * 60_000,
      isCacheable: (b) => ResultSchema.safeParse(b).success,
    });
    const parsed = ResultSchema.safeParse(result.body);
    if (!parsed.success)
      return { kind: "failed", reason: "result had no emails array", raw: result.body };

    const seen = new Set<string>();
    const candidates: CandidateDraft[] = [];
    for (const e of parsed.data.output.content.emails) {
      const email = parseEmail(e.email);
      if (!email) continue;
      const address = `${email.local}@${email.domain}`;
      if (seen.has(address)) continue;
      seen.add(address);
      candidates.push({
        candidateEmail: address,
        pattern: null,
        source: "parallel",
        confidenceScore: CONFIDENCE[e.confidence ?? "low"] ?? 25,
        isRoleAddress: isRoleAddress(address),
      });
    }
    return { kind: "candidates", candidates, runId: runId.data.run_id, raw: result.body };
  } catch (error) {
    if (error instanceof HttpError)
      return { kind: "failed", reason: `HTTP ${error.status}`, raw: error.body };
    if (error instanceof TimeoutError || error instanceof TypeError)
      return { kind: "failed", reason: error.message, raw: null };
    throw error;
  }
}
