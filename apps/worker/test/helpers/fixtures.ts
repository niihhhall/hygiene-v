import type { NormalizedLead } from "@hygiene/shared";

export function normalizedLead(overrides: Partial<NormalizedLead> = {}): NormalizedLead {
  return {
    lead_id: "L-1",
    full_name: "Jane Doe",
    first_name: "Jane",
    middle_name: null,
    last_name: "Doe",
    job_title: "Founder",
    company_name: "Acme CFO Partners",
    company_domain: "acme.com",
    company_website: "https://acme.com",
    linkedin_url: "https://www.linkedin.com/in/janedoe",
    linkedin_status: "present_needs_existence_check",
    email_raw: "j****@acme.com",
    email_masked: true,
    email_domain: "acme.com",
    email_local_masked: "j****",
    email_first_initial: "j",
    email_status: "masked_needs_verification",
    country: "US",
    campaign_status: "no_reply",
    prior_emails_sent: 1,
    prior_replies: 0,
    latest_sent_at: new Date("2026-10-20T04:52:10Z"),
    latest_reply_at: null,
    previous_context: null,
    notes: null,
    ...overrides,
  };
}
