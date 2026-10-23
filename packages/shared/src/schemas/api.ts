import { z } from "zod";
import { EmailStatusSchema, LinkedInStatusSchema, NextActionSchema } from "./enums";

/** Request/response bodies for docs/API_CONTRACTS.md. */

export const ApiErrorCodeSchema = z.enum([
  "UNAUTHORIZED",
  "NOT_FOUND",
  "VALIDATION_FAILED",
  "PAYLOAD_TOO_LARGE",
  "CONFLICT",
  "INTERNAL",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({
    code: ApiErrorCodeSchema,
    message: z.string(),
    details: z.array(z.unknown()).optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

const boolish = z
  .union([z.boolean(), z.enum(["true", "false"])])
  .transform((v) => v === true || v === "true");

export const ImportOptionsSchema = z.object({
  limit: z.coerce.number().int().positive().max(10_000).optional(),
  trigger_hygiene: boolish.default(true),
});
export type ImportOptions = z.infer<typeof ImportOptionsSchema>;

export const ImportByReferenceBodySchema = ImportOptionsSchema.extend({
  import_id: z.uuid(),
});

export const ImportSummarySchema = z.object({
  total_rows: z.number().int().nonnegative(),
  inserted: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  invalid_rows: z.number().int().nonnegative(),
  triggered_workflows: z.number().int().nonnegative(),
});
export type ImportSummary = z.infer<typeof ImportSummarySchema>;

export const InvalidRowSchema = z.object({
  row_number: z.number().int().positive(),
  issues: z.array(
    z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }),
  ),
});
export type InvalidRow = z.infer<typeof InvalidRowSchema>;

export const RerunBodySchema = z.object({ force: z.boolean().default(false) });

export const ManualEmailBodySchema = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  note: z.string().max(1000).optional(),
  allow_role_address: z.boolean().default(false),
});

export const ListLeadsQuerySchema = z.object({
  tier: z.enum(["A", "B", "C"]).optional(),
  email_status: EmailStatusSchema.optional(),
  linkedin_status: LinkedInStatusSchema.optional(),
  campaign_track: z.enum(["fractional_cfo", "cpa_firm", "bookkeeping_firm", "unclear"]).optional(),
  next_action: NextActionSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(25),
  sort: z.enum(["total_score_desc", "updated_at_desc", "lead_id_asc"]).default("total_score_desc"),
});
export type ListLeadsQuery = z.infer<typeof ListLeadsQuerySchema>;
