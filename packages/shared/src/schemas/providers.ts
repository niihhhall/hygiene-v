import { z } from "zod";
import { CANDIDATE_SOURCES } from "../constants/statuses";
import {
  EmailPatternSchema,
  LinkedInResultStatusSchema,
  UnavailableReasonSchema,
  VerificationVerdictSchema,
  VerifierNameSchema,
} from "./enums";

/**
 * Provider-agnostic outcomes. Each adapter in apps/worker/src/services maps its native
 * response onto these; each adapter's header says which native shapes were confirmed live
 * (MARKEYE-74).
 */

/** Email verification (ADR 0001). `verdict` is final; `unavailable` triggers failover. */
export const VerifierOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("verdict"),
    provider: VerifierNameSchema,
    status: VerificationVerdictSchema,
    creditsUsed: z.number().int().nonnegative(),
    raw: z.unknown(),
  }),
  z.object({
    kind: z.literal("unavailable"),
    provider: VerifierNameSchema,
    reason: UnavailableReasonSchema,
    detail: z.string().optional(),
    raw: z.unknown().optional(),
  }),
]);
export type VerifierOutcome = z.infer<typeof VerifierOutcomeSchema>;

/** LinkedIn profile lookup (spec §6.2). */
export const LinkedInProfileSchema = z.object({
  fullName: z.string().nullable(),
  currentTitle: z.string().nullable(),
  currentCompany: z.string().nullable(),
  location: z.string().nullable(),
  profileUrl: z.string().nullable(),
  publicIdentifier: z.string().nullable(),
  intentSignals: z.array(z.object({ type: z.string(), text: z.string() })),
});
export type LinkedInProfile = z.infer<typeof LinkedInProfileSchema>;

export const LinkedInLookupSchema = z.object({
  status: LinkedInResultStatusSchema,
  profile: LinkedInProfileSchema.nullable(),
  providerRequestId: z.string().nullable(),
  reason: z.string().nullable(),
  raw: z.unknown(),
});
export type LinkedInLookup = z.infer<typeof LinkedInLookupSchema>;

/** Parallel.ai person/email research (spec §6.3, fallback only). */
export const PersonResearchInputSchema = z.object({
  fullName: z.string(),
  companyName: z.string().nullable(),
  companyDomain: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  emailDomain: z.string().nullable(),
  emailFirstInitial: z.string().nullable(),
});
export type PersonResearchInput = z.infer<typeof PersonResearchInputSchema>;

export const PersonResearchResultSchema = z.object({
  emails: z.array(z.object({ email: z.string(), confidence: z.number().min(0).max(100) })),
  providerRequestId: z.string().nullable(),
  raw: z.unknown(),
});
export type PersonResearchResult = z.infer<typeof PersonResearchResultSchema>;

/** A reconstructed candidate before persistence (spec §6.3). */
export const CandidateDraftSchema = z.object({
  candidateEmail: z.string(),
  pattern: EmailPatternSchema.nullable(),
  source: z.enum(CANDIDATE_SOURCES),
  confidenceScore: z.number().int().min(0).max(100),
  isRoleAddress: z.boolean(),
});
export type CandidateDraft = z.infer<typeof CandidateDraftSchema>;
