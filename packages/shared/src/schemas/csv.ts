import { z } from "zod";
import { parseCsvTimestamp } from "../utils/dates";

/** The 31 columns of data/cfo_leads_cleaned.csv, in file order. */
export const CSV_COLUMNS = [
  "lead_id",
  "campaign_status",
  "full_name",
  "first_name",
  "middle_name",
  "last_name",
  "job_title",
  "company_name",
  "company_domain",
  "company_website",
  "email_raw",
  "email_masked",
  "email_domain",
  "email_local_masked",
  "email_first_initial",
  "email_status",
  "linkedin_url",
  "linkedin_status",
  "country",
  "prior_emails_sent",
  "prior_replies",
  "latest_sent_at",
  "latest_reply_at",
  "previous_context",
  "email_verification_status",
  "verified_email",
  "email_candidates",
  "linkedin_existence_status",
  "send_eligibility",
  "next_action",
  "notes",
] as const;

export type CsvColumn = (typeof CSV_COLUMNS)[number];

/** Columns without which a row cannot be processed. */
export const REQUIRED_CSV_COLUMNS = ["lead_id", "full_name", "email_raw", "linkedin_url"] as const;

/** Empty or whitespace-only → null; otherwise the trimmed string. */
const optionalText = z
  .string()
  .optional()
  .transform((v) => {
    const t = v?.trim();
    return t === undefined || t === "" ? null : t;
  });

const countField = z
  .string()
  .optional()
  .transform((v, ctx) => {
    const t = v?.trim() ?? "";
    if (t === "") return 0;
    if (!/^\d+$/.test(t)) {
      ctx.addIssue({ code: "custom", message: `Expected a non-negative integer, got "${t}"` });
      return z.NEVER;
    }
    return Number.parseInt(t, 10);
  });

const timestampField = z
  .string()
  .optional()
  .transform((v, ctx) => {
    const t = v?.trim() ?? "";
    if (t === "") return null;
    const d = parseCsvTimestamp(t);
    if (!d) {
      ctx.addIssue({ code: "custom", message: `Unparseable timestamp "${t}"` });
      return z.NEVER;
    }
    return d;
  });

const booleanField = z
  .string()
  .optional()
  .transform((v, ctx) => {
    const t = v?.trim().toLowerCase() ?? "";
    if (t === "") return null;
    if (["true", "1", "yes"].includes(t)) return true;
    if (["false", "0", "no"].includes(t)) return false;
    ctx.addIssue({ code: "custom", message: `Expected true/false, got "${t}"` });
    return z.NEVER;
  });

/**
 * One raw CSV row (all values are strings as parsed) → typed row.
 * Field-level *format* checks (LinkedIn URL shape, email shape) belong to the normalizer,
 * which records problems in `notes` instead of rejecting the lead. This schema rejects only
 * rows that cannot be processed at all.
 */
export const CsvLeadRowSchema = z
  .object({
    lead_id: z
      .string({ error: "lead_id is required" })
      .trim()
      .min(1, "lead_id is required")
      .max(200),
    campaign_status: optionalText,
    full_name: optionalText,
    first_name: optionalText,
    middle_name: optionalText,
    last_name: optionalText,
    job_title: optionalText,
    company_name: optionalText,
    company_domain: optionalText,
    company_website: optionalText,
    email_raw: optionalText,
    email_masked: booleanField,
    email_domain: optionalText,
    email_local_masked: optionalText,
    email_first_initial: optionalText,
    email_status: optionalText,
    linkedin_url: optionalText,
    linkedin_status: optionalText,
    country: optionalText,
    prior_emails_sent: countField,
    prior_replies: countField,
    latest_sent_at: timestampField,
    latest_reply_at: timestampField,
    previous_context: optionalText,
    email_verification_status: optionalText,
    verified_email: optionalText,
    email_candidates: optionalText,
    linkedin_existence_status: optionalText,
    send_eligibility: optionalText,
    next_action: optionalText,
    notes: optionalText,
  })
  .superRefine((row, ctx) => {
    if (!row.full_name && !(row.first_name && row.last_name)) {
      ctx.addIssue({
        code: "custom",
        path: ["full_name"],
        message: "full_name, or both first_name and last_name, is required",
      });
    }
  });

export type CsvLeadRowInput = z.input<typeof CsvLeadRowSchema>;
export type CsvLeadRow = z.output<typeof CsvLeadRowSchema>;
