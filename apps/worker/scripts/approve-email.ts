/**
 * `pnpm hygiene:approve-email -- --row 6 --checker kickbox` — the owner approves a catch-all
 * lead's suggested address after a second checker found it deliverable (MARKEYE-102).
 *
 * The address must be the email finder suggestion stored in the lead's notes. It is checked
 * again with the named checker (answered from the provider cache when it was checked within
 * 30 days, so no new credit) and promoted only if that checker says `safe`, the address is on
 * the lead's domain and starts with the masked initial. Then the lead is saved in Neon and
 * synced to Airtable. Without --yes it only prints what it would do.
 *
 * Other modes (no checker call, no credits):
 *   --evidence "<what agrees>"  owner approves on stored evidence (for example two finders
 *                               naming the same address); the catch-all verdict is kept.
 *   --reject "<why>"            drops the suggestion; the lead stays in manual review.
 * A pipeline rerun with run-rows --all can undo an evidence approval; run-rows skips
 * leads that already have a verified email by default.
 *
 * Env is read from process.env, then apps/worker/.dev.vars (never printed). Prints masked
 * emails only. Never sends email.
 */
import { parseArgs } from "node:util";
import {
  maskEmailForLog,
  VerifierNameSchema,
  type LinkedInStatus,
  type VerificationStatus,
} from "@hygiene/shared";
import { rejectFinderEmail } from "../src/agents/email-finder.agent";
import { decideNextAction } from "../src/agents/hygiene-outcome.agent";
import { createRepository } from "../src/db/client";
import { parseEnv, verifierApiKey } from "../src/lib/env";
import { noopLogger } from "../src/lib/logger";
import { mergeNotes } from "../src/pipeline/lead-hygiene";
import { buildServices } from "../src/pipeline/services";
import { createVerifier, VERIFIER_SPECS } from "../src/services/email-verifiers.service";
import { fetchAirtableRows, installNeonFetchRetry, loadDevVars, safeErrorMessage } from "./lib/cli";

const { values: args } = parseArgs({
  options: {
    row: { type: "string" },
    checker: { type: "string", default: "kickbox" },
    yes: { type: "boolean", default: false },
    /** Owner approval on stored evidence instead of a new checker verdict (no credits). */
    evidence: { type: "string" },
    /** Drop the stored suggestion instead of approving it. */
    reject: { type: "string" },
  },
});

async function main() {
  const row = Number(args.row);
  if (!Number.isInteger(row) || row < 1) throw new Error("--row must be an Airtable row number");
  const checker = VerifierNameSchema.parse(args.checker);
  const env = parseEnv({ ...loadDevVars(), ...process.env, RUN_MODE: "live" });
  const evidence = args.evidence?.trim();
  const rejectReason = args.reject?.trim();
  if (evidence !== undefined && evidence.length < 10)
    throw new Error("--evidence must say what the evidence is (at least 10 characters)");
  if (evidence && rejectReason) throw new Error("use --evidence or --reject, not both");
  const key = evidence || rejectReason ? "unused" : verifierApiKey(env, checker);
  if (!env.DATABASE_URL || !env.AIRTABLE_API_TOKEN || !env.AIRTABLE_BASE_ID || !key)
    throw new Error(`DATABASE_URL, the Airtable keys and the ${checker} key are required`);
  installNeonFetchRetry();
  const repo = createRepository(env.DATABASE_URL);
  const s = buildServices(env, repo, noopLogger);

  const rows = await fetchAirtableRows(
    { token: env.AIRTABLE_API_TOKEN, baseId: env.AIRTABLE_BASE_ID, table: env.AIRTABLE_TABLE_NAME },
    row,
  );
  const leadId = rows[row - 1]?.["lead_id"];
  const lead = typeof leadId === "string" ? await repo.getLeadByLeadId(leadId) : null;
  if (!lead) throw new Error(`row ${String(row)}: lead not found`);
  if (lead.emailStatus !== "catch_all_manual_review")
    throw new Error(
      `row ${String(row)}: not a catch-all lead (${lead.emailStatus}); nothing to approve`,
    );

  // The newest suggestion that the owner has not rejected. A rejection note also contains
  // "email finder suggestion <address> rejected", so rejected addresses are collected first.
  const notes = (lead.notes ?? "").split("; ");
  const rejectedEmails = new Set(
    notes.flatMap((n) => {
      const m = /email finder suggestion (\S+@\S+) rejected/.exec(n);
      return m?.[1] ? [m[1].toLowerCase()] : [];
    }),
  );
  const email = notes
    .filter((n) => n.includes("email finder suggestion") && !/\srejected\b/.test(n))
    .map((n) => /suggestion (\S+@\S+)/.exec(n)?.[1]?.toLowerCase())
    .filter((e): e is string => !!e && !rejectedEmails.has(e))
    .at(-1);
  if (!email)
    throw new Error(`row ${String(row)}: no email finder suggestion left to approve or reject`);
  const day = new Date().toISOString().slice(0, 10);
  const syncToAirtable = async () => {
    const sync = s.review
      ? await s.review.syncLead(lead.leadId, { ...s.ctx, leadId: lead.id })
      : null;
    await repo.updateLead(lead.id, {
      airtableSyncStatus: sync?.status ?? "skipped",
      ...(sync?.status === "synced" ? { lastSyncedAt: new Date() } : {}),
    });
    return sync?.status ?? "skipped";
  };

  if (rejectReason) {
    process.stdout.write(
      `row ${String(row)} | ${lead.fullName ?? "-"} | reject ${maskEmailForLog(email)}\n`,
    );
    if (!args.yes) {
      process.stdout.write("Would drop the suggestion. Add --yes to save.\n");
      return;
    }
    await repo.updateLead(lead.id, {
      notes: mergeNotes(lead.notes, [
        `email finder suggestion ${email} rejected by owner ${day}: ${rejectReason}`,
      ]),
      airtableSyncStatus: "pending",
    });
    process.stdout.write(
      `saved: suggestion dropped, lead stays manual_review; Airtable ${await syncToAirtable()}\n`,
    );
    return;
  }

  const rejected = rejectFinderEmail(email, lead);
  if (rejected) throw new Error(`row ${String(row)}: suggestion cannot be used (${rejected})`);

  if (evidence) {
    process.stdout.write(
      `row ${String(row)} | ${lead.fullName ?? "-"} | ${maskEmailForLog(email)} | owner approval on evidence\n`,
    );
    if (!args.yes) {
      process.stdout.write("Would approve. Add --yes to save in Neon and sync to Airtable.\n");
      return;
    }
    await repo.upsertCandidates(lead.id, [
      {
        candidateEmail: email,
        pattern: null,
        source: "hunter",
        confidenceScore: 80,
        isRoleAddress: false,
      },
    ]);
    const chosen = (await repo.listCandidates(lead.id)).find((c) => c.candidateEmail === email);
    if (!chosen) throw new Error("could not save the candidate");
    // The checkers still call the domain catch-all; that verdict is kept as it is.
    if (chosen.verificationStatus === "pending")
      await repo.updateCandidate(chosen.id, {
        verificationStatus: "catch_all",
        verificationProvider: "owner_approval",
        checkedAt: new Date(),
      });
    await repo.selectCandidate(lead.id, chosen.id);
    const decision = decideNextAction({
      campaignStatus: lead.campaignStatus,
      linkedinStatus: lead.linkedinStatus as LinkedInStatus,
      emailStatus: "verified",
      candidateStatuses: [],
    });
    await repo.updateLead(lead.id, {
      emailStatus: "verified",
      verifiedEmail: email,
      nextAction: decision.nextAction,
      notes: mergeNotes(lead.notes, [`owner approved ${day} on evidence: ${evidence}`]),
      airtableSyncStatus: "pending",
    });
    process.stdout.write(
      `saved: verified, ${decision.nextAction}; Airtable ${await syncToAirtable()}\n`,
    );
    return;
  }

  const outcome = await createVerifier(VERIFIER_SPECS[checker], key).verify(email, {
    ...s.ctx,
    leadId: lead.id,
    retry: { maxAttempts: 3 },
  });
  const status = outcome.kind === "verdict" ? outcome.status : null;
  process.stdout.write(
    `row ${String(row)} | ${lead.fullName ?? "-"} | ${maskEmailForLog(email)} | ${checker}: ${status ?? `unavailable (${outcome.kind === "unavailable" ? outcome.reason : ""})`}\n`,
  );
  if (status !== "safe") throw new Error(`${checker} did not say safe; not approved`);
  if (!args.yes) {
    process.stdout.write("Would approve. Add --yes to save in Neon and sync to Airtable.\n");
    return;
  }

  const [candidate] = await repo.upsertCandidates(lead.id, [
    {
      candidateEmail: email,
      pattern: null,
      source: "hunter",
      confidenceScore: 80,
      isRoleAddress: false,
    },
  ]);
  const chosen =
    candidate ?? (await repo.listCandidates(lead.id)).find((c) => c.candidateEmail === email);
  if (!chosen) throw new Error("could not save the candidate");
  await repo.updateCandidate(chosen.id, {
    verificationStatus: "safe",
    verificationProvider: checker,
    providerResponse: outcome.kind === "verdict" ? (outcome.raw ?? null) : null,
    checkedAt: new Date(),
  });
  await repo.selectCandidate(lead.id, chosen.id);
  const candidates = await repo.listCandidates(lead.id);
  const decision = decideNextAction({
    campaignStatus: lead.campaignStatus,
    linkedinStatus: lead.linkedinStatus as LinkedInStatus,
    emailStatus: "verified",
    candidateStatuses: candidates.map((c) => c.verificationStatus as VerificationStatus),
  });
  await repo.updateLead(lead.id, {
    emailStatus: "verified",
    verifiedEmail: email,
    nextAction: decision.nextAction,
    notes: mergeNotes(lead.notes, [
      `owner approved ${new Date().toISOString().slice(0, 10)}: ${checker} says deliverable and the domain is not catch-all`,
    ]),
    airtableSyncStatus: "pending",
  });
  const sync = s.review
    ? await s.review.syncLead(lead.leadId, { ...s.ctx, leadId: lead.id })
    : null;
  await repo.updateLead(lead.id, {
    airtableSyncStatus: sync?.status ?? "skipped",
    ...(sync?.status === "synced" ? { lastSyncedAt: new Date() } : {}),
  });
  process.stdout.write(
    `saved: verified, ${decision.nextAction}; Airtable ${sync?.status ?? "skipped"}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`${safeErrorMessage(error)}\n`);
  process.exitCode = 1;
});
