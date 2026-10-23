/**
 * Lead scoring agent — Phase 2 placeholder (MARKEYE-56).
 *
 * Scoring was deferred from Phase 1 by the owner on 2026-10-23. The rules, open questions and
 * data findings are in docs/PHASE_2_SCORING_NOTES.md. This module is intentionally NOT wired
 * into leadHygieneWorkflow; score/tier columns stay null in Phase 1.
 */
export const LEAD_SCORING_PHASE = 2 as const;

export interface LeadScore {
  fitScore: number | null;
  intentScore: number | null;
  totalScore: number | null;
  tier: "A" | "B" | "C" | null;
}

/** Phase 1 contract: no score is produced. */
export function scoreLead(): LeadScore {
  return { fitScore: null, intentScore: null, totalScore: null, tier: null };
}
