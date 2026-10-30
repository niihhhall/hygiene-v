/**
 * Optional Slack alerts for LinkedIn outreach (ADR 0004, MARKEYE-149) through an incoming
 * webhook. The webhook URL is a secret: it is only used as the request URL, never logged or
 * stored. The stored payload is `{kind, leadId}` only, so no names reach provider_responses.
 *
 * In dry run the call context answers from fixtures, so nothing is posted. In live mode an
 * empty SLACK_WEBHOOK_URL turns alerts into one log line. A failed post never throws: the
 * outreach result already stands, the alert is extra.
 */
import { HttpError, TimeoutError } from "../lib/errors";
import { callProvider, type CallContext } from "./provider-client";

/** Slack incoming webhook. The URL is a secret: never logged or stored. */
export interface SlackConfig {
  webhookUrl: string;
}

export type SlackAlertKind =
  | "acceptance"
  | "summary"
  | "tracking_stopped"
  | "plan"
  | "sent"
  | "failed"
  | "stopped"
  | "verify"
  | "airtable_import"
  | "test";

export interface SlackMeta {
  kind: SlackAlertKind;
  /** External lead id, or null for messages about the whole run. */
  leadId: string | null;
}

export interface SlackResult {
  delivered: boolean;
  reason?: string;
}

function reasonOf(error: unknown): string {
  if (error instanceof HttpError) return `HTTP ${String(error.status)}`;
  if (error instanceof TimeoutError) return "timeout";
  if (error instanceof TypeError) return "network error";
  return "error";
}

/** Posts `text` to Slack. Returns whether it was delivered; never throws. */
export async function postSlack(
  cfg: SlackConfig | null,
  text: string,
  ctx: CallContext,
  meta: SlackMeta,
): Promise<SlackResult> {
  if (!cfg) {
    ctx.logger.info("slack alert skipped: SLACK_WEBHOOK_URL is not set", { ...meta });
    return { delivered: false, reason: "not_configured" };
  }
  try {
    await callProvider(ctx, {
      provider: "slack",
      endpoint: "/incoming-webhook",
      method: "POST",
      url: cfg.webhookUrl,
      body: { text },
      payload: { kind: meta.kind, leadId: meta.leadId },
      cacheTtlMs: 0,
    });
    return { delivered: true };
  } catch (error) {
    const reason = reasonOf(error);
    ctx.logger.warn("slack alert failed", { ...meta, reason });
    return { delivered: false, reason };
  }
}
