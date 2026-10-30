/**
 * Airtable to Neon rules (MARKEYE-153). Pure: given a lead and the owner's Airtable row, what
 * to change in Neon; given a new Airtable row, the lead to create.
 *
 * - An empty Airtable cell never clears a Neon value (Airtable omits empty cells, so empty
 *   cannot be told apart from "not filled in yet").
 * - LinkedIn (owner chose A+B, 2026-10-30): a new link alone sets the lead back to unchecked,
 *   so the daily check verifies it (A). A new link with `linkedin_status = linkedin_live` is
 *   trusted as the owner set it (B).
 */
import { LINKEDIN_STATUSES, type LinkedInStatus, type NormalizedLead } from "@hygiene/shared";
import type { OwnerChangedRow, WatchedField } from "../services/airtable-import.service";
import {
  cleanText,
  normalizeDomain,
  normalizeLinkedInUrl,
  normalizeName,
} from "./normalizer.agent";

export interface ImportLeadView {
  fullName: string | null;
  jobTitle: string | null;
  companyName: string | null;
  companyDomain: string | null;
  linkedinUrl: string | null;
  linkedinStatus: string;
}

export interface FieldChange {
  field: WatchedField;
  oldValue: string | null;
  newValue: string;
}

export interface OwnerEditPlan {
  /** Neon columns to set. Empty when nothing differs. */
  patch: {
    fullName?: string;
    firstName?: string | null;
    middleName?: string | null;
    lastName?: string | null;
    jobTitle?: string;
    companyName?: string;
    companyDomain?: string;
    linkedinUrl?: string;
    linkedinStatus?: LinkedInStatus;
  };
  changes: FieldChange[];
  /** Values that could not be used (not a LinkedIn profile link, not a domain, unknown status). */
  invalid: { field: WatchedField; value: string }[];
}

const isLinkedInStatus = (v: string): v is LinkedInStatus =>
  (LINKEDIN_STATUSES as readonly string[]).includes(v);

export function planOwnerEdit(lead: ImportLeadView, row: OwnerChangedRow): OwnerEditPlan {
  const plan: OwnerEditPlan = { patch: {}, changes: [], invalid: [] };
  const f = row.fields;
  const change = (field: WatchedField, oldValue: string | null, newValue: string) =>
    plan.changes.push({ field, oldValue, newValue });

  const name = cleanText(f.full_name);
  if (name && name !== lead.fullName) {
    const parts = normalizeName({
      full_name: name,
      first_name: null,
      middle_name: null,
      last_name: null,
    });
    plan.patch.fullName = name;
    plan.patch.firstName = parts.first;
    plan.patch.middleName = parts.middle;
    plan.patch.lastName = parts.last;
    change("full_name", lead.fullName, name);
  }
  const title = cleanText(f.job_title);
  if (title && title !== lead.jobTitle) {
    plan.patch.jobTitle = title;
    change("job_title", lead.jobTitle, title);
  }
  const company = cleanText(f.company_name);
  if (company && company !== lead.companyName) {
    plan.patch.companyName = company;
    change("company_name", lead.companyName, company);
  }
  if (f.company_domain) {
    const domain = normalizeDomain(f.company_domain);
    if (!domain) plan.invalid.push({ field: "company_domain", value: f.company_domain });
    else if (domain !== lead.companyDomain) {
      plan.patch.companyDomain = domain;
      change("company_domain", lead.companyDomain, domain);
    }
  }

  const askedStatus = f.linkedin_status;
  if (askedStatus && !isLinkedInStatus(askedStatus))
    plan.invalid.push({ field: "linkedin_status", value: askedStatus });
  const status = askedStatus && isLinkedInStatus(askedStatus) ? askedStatus : null;

  let urlChanged = false;
  if (f.linkedin_url) {
    const url = normalizeLinkedInUrl(f.linkedin_url)?.url ?? null;
    if (!url) plan.invalid.push({ field: "linkedin_url", value: f.linkedin_url });
    else if (url !== lead.linkedinUrl) {
      urlChanged = true;
      plan.patch.linkedinUrl = url;
      change("linkedin_url", lead.linkedinUrl, url);
    }
  }
  // Airtable returns every watched value, changed or not, so `linkedin_live` only counts as
  // the owner's approval of a new link when he changed the status too (it differs from Neon).
  const approvedNewLink = status === "linkedin_live" && lead.linkedinStatus !== "linkedin_live";
  const nextStatus: LinkedInStatus | null = urlChanged
    ? approvedNewLink
      ? "linkedin_live"
      : "present_needs_existence_check"
    : status;
  if (nextStatus && nextStatus !== lead.linkedinStatus) {
    plan.patch.linkedinStatus = nextStatus;
    change("linkedin_status", lead.linkedinStatus, nextStatus);
  }
  return plan;
}

/** Lead id for a row the owner created in Airtable. */
export const airtableLeadId = (recordId: string) => `AT-${recordId}`;

export type NewRowPlan =
  | { kind: "create"; lead: NormalizedLead; missing: string[] }
  | { kind: "needs_details"; missing: string[] };

/**
 * A row the owner added in Airtable becomes a lead when it has at least a name or a LinkedIn
 * link. Missing firm or link is reported, not fatal: the daily check and the owner fill it in.
 */
export function planNewRow(row: OwnerChangedRow): NewRowPlan {
  const f = row.fields;
  const name = cleanText(f.full_name);
  const url = normalizeLinkedInUrl(f.linkedin_url)?.url ?? null;
  const company = cleanText(f.company_name);
  const missing = [
    ...(name ? [] : ["full_name"]),
    ...(company ? [] : ["company_name"]),
    ...(url ? [] : ["linkedin_url"]),
  ];
  if (!name && !url) return { kind: "needs_details", missing };
  const parts = normalizeName({
    full_name: name,
    first_name: null,
    middle_name: null,
    last_name: null,
  });
  const linkedinStatus: LinkedInStatus = !url
    ? "missing"
    : f.linkedin_status === "linkedin_live"
      ? "linkedin_live"
      : "present_needs_existence_check";
  return {
    kind: "create",
    missing,
    lead: {
      lead_id: row.leadId ?? airtableLeadId(row.recordId),
      full_name: parts.full,
      first_name: parts.first,
      middle_name: parts.middle,
      last_name: parts.last,
      job_title: cleanText(f.job_title),
      company_name: company,
      company_domain: normalizeDomain(f.company_domain),
      company_website: null,
      linkedin_url: url,
      linkedin_status: linkedinStatus,
      email_raw: null,
      email_masked: false,
      email_domain: null,
      email_local_masked: null,
      email_first_initial: null,
      email_status: "missing",
      country: null,
      campaign_status: null,
      prior_emails_sent: 0,
      prior_replies: 0,
      latest_sent_at: null,
      latest_reply_at: null,
      previous_context: null,
      notes: "created from a row added in Airtable",
    },
  };
}

export interface ImportCounts {
  updated: number;
  created: number;
  duplicates: number;
  needsDetails: number;
  invalid: number;
}

export function importSummaryMessage(counts: ImportCounts, live: boolean): string | null {
  const parts = [
    ...(counts.updated ? [`${String(counts.updated)} leads updated`] : []),
    ...(counts.created ? [`${String(counts.created)} new leads created`] : []),
    ...(counts.duplicates ? [`${String(counts.duplicates)} duplicate rows skipped`] : []),
    ...(counts.needsDetails
      ? [`${String(counts.needsDetails)} new rows need a name or LinkedIn link`]
      : []),
    ...(counts.invalid ? [`${String(counts.invalid)} values not usable (see notes)`] : []),
  ];
  if (!parts.length) return null;
  return `${live ? "" : "[DRY RUN] "}From Airtable: ${parts.join(", ")}.`;
}
