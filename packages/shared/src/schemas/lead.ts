import { z } from "zod";
import { EmailStatusSchema, LinkedInStatusSchema } from "./enums";

/**
 * Output of the Normalizer agent (spec §6.1). Shape matches the `leads` table columns the
 * normalizer owns; hygiene results (verified_email, next_action, …) are set by later agents.
 */
export const NormalizedLeadSchema = z.object({
  lead_id: z.string().min(1),
  full_name: z.string().nullable(),
  first_name: z.string().nullable(),
  middle_name: z.string().nullable(),
  last_name: z.string().nullable(),
  job_title: z.string().nullable(),
  company_name: z.string().nullable(),
  company_domain: z.string().nullable(),
  company_website: z.string().nullable(),
  linkedin_url: z.string().nullable(),
  linkedin_status: LinkedInStatusSchema,
  email_raw: z.string().nullable(),
  email_masked: z.boolean(),
  email_domain: z.string().nullable(),
  email_local_masked: z.string().nullable(),
  email_first_initial: z.string().length(1).nullable(),
  email_status: EmailStatusSchema,
  country: z.string().nullable(),
  campaign_status: z.string().nullable(),
  prior_emails_sent: z.number().int().nonnegative(),
  prior_replies: z.number().int().nonnegative(),
  latest_sent_at: z.date().nullable(),
  latest_reply_at: z.date().nullable(),
  previous_context: z.string().nullable(),
  notes: z.string().nullable(),
});

export type NormalizedLead = z.infer<typeof NormalizedLeadSchema>;

/** Keys used for deduplication, in priority order (spec §5.1 step 5). */
export interface DedupeKeys {
  leadId: string;
  linkedinUrl: string | null;
  domainAndName: string | null;
}
