import { z } from "zod";
import {
  AGENT_NAMES,
  AGENT_RUN_STATUSES,
  AIRTABLE_SYNC_STATUSES,
  CANDIDATE_SOURCES,
  EMAIL_PATTERNS,
  EMAIL_STATUSES,
  HYGIENE_STATUSES,
  IMPORT_STATUSES,
  LI_REQUEST_STATUSES,
  LINKEDIN_RESULT_STATUSES,
  LINKEDIN_STATUSES,
  NEXT_ACTIONS,
  OUTREACH_MODES,
  PROVIDER_HEALTH_STATES,
  PROVIDER_NAMES,
  RESEARCH_STATUSES,
  RUN_MODES,
  UNAVAILABLE_REASONS,
  VERIFICATION_STATUSES,
  VERIFICATION_VERDICTS,
  VERIFIER_NAMES,
  VERIFY_MODES,
} from "../constants";

export const RunModeSchema = z.enum(RUN_MODES);
export const LinkedInStatusSchema = z.enum(LINKEDIN_STATUSES);
export const LinkedInResultStatusSchema = z.enum(LINKEDIN_RESULT_STATUSES);
export const EmailStatusSchema = z.enum(EMAIL_STATUSES);
export const VerificationStatusSchema = z.enum(VERIFICATION_STATUSES);
export const VerificationVerdictSchema = z.enum(VERIFICATION_VERDICTS);
export const CandidateSourceSchema = z.enum(CANDIDATE_SOURCES);
export const EmailPatternSchema = z.enum(EMAIL_PATTERNS);
export const NextActionSchema = z.enum(NEXT_ACTIONS);
export const VerifyModeSchema = z.enum(VERIFY_MODES);
export const VerifierNameSchema = z.enum(VERIFIER_NAMES);
export const ProviderNameSchema = z.enum(PROVIDER_NAMES);
export const ProviderHealthStateSchema = z.enum(PROVIDER_HEALTH_STATES);
export const UnavailableReasonSchema = z.enum(UNAVAILABLE_REASONS);
export const AgentNameSchema = z.enum(AGENT_NAMES);
export const AgentRunStatusSchema = z.enum(AGENT_RUN_STATUSES);
export const HygieneStatusSchema = z.enum(HYGIENE_STATUSES);
export const AirtableSyncStatusSchema = z.enum(AIRTABLE_SYNC_STATUSES);
export const ResearchStatusSchema = z.enum(RESEARCH_STATUSES);
export const ImportStatusSchema = z.enum(IMPORT_STATUSES);
export const LiRequestStatusSchema = z.enum(LI_REQUEST_STATUSES);
export const OutreachModeSchema = z.enum(OUTREACH_MODES);

export type RunMode = z.infer<typeof RunModeSchema>;
export type LinkedInStatus = z.infer<typeof LinkedInStatusSchema>;
export type LinkedInResultStatus = z.infer<typeof LinkedInResultStatusSchema>;
export type EmailStatus = z.infer<typeof EmailStatusSchema>;
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;
export type VerificationVerdict = z.infer<typeof VerificationVerdictSchema>;
export type CandidateSource = z.infer<typeof CandidateSourceSchema>;
export type EmailPattern = z.infer<typeof EmailPatternSchema>;
export type NextAction = z.infer<typeof NextActionSchema>;
export type VerifyMode = z.infer<typeof VerifyModeSchema>;
export type VerifierName = z.infer<typeof VerifierNameSchema>;
export type ProviderName = z.infer<typeof ProviderNameSchema>;
export type ProviderHealthState = z.infer<typeof ProviderHealthStateSchema>;
export type UnavailableReason = z.infer<typeof UnavailableReasonSchema>;
export type AgentName = z.infer<typeof AgentNameSchema>;
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;
export type HygieneStatus = z.infer<typeof HygieneStatusSchema>;
export type AirtableSyncStatus = z.infer<typeof AirtableSyncStatusSchema>;
export type ResearchStatus = z.infer<typeof ResearchStatusSchema>;
export type ImportStatus = z.infer<typeof ImportStatusSchema>;
export type LiRequestStatus = z.infer<typeof LiRequestStatusSchema>;
export type OutreachMode = z.infer<typeof OutreachModeSchema>;
