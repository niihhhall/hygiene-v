import type {
  ListLeadsQuery,
  LiRequestStatus,
  NormalizedLead,
  OutreachMode,
} from "@hygiene/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  sum,
  type SQL,
} from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  CSV_UPDATABLE_FIELDS,
  FINAL_VERIFICATION_STATUSES,
  NotFoundError,
  assertUniqueLeadIds,
  leadInsertValues,
  type AirtableSyncResultRow,
  type CandidatePatch,
  type FinishAgentRun,
  type LeadPatch,
  type NewAgentRun,
  type NewProviderResponse,
  type OutreachListFilter,
  type OutreachPatch,
  type NewAirtableChange,
  type PatternStat,
  type ProviderHealthUpdate,
  type Repository,
  type UpsertLeadResult,
} from "./repository";
import {
  agentRuns,
  airtableChanges,
  type AirtableChangeRow,
  csvImports,
  emailCandidates,
  leads,
  linkedinOutreach,
  linkedinResults,
  providerHealth,
  providerResponses,
  type CsvImportRow,
  type LeadRow,
  type NewLinkedInResultRow,
} from "./schema";

/** Groups runs by (runKey, agentName) with their lead ids, for replace-before-insert. */
function groupRunsByKey(runs: readonly NewAgentRun[]) {
  const groups = new Map<string, { key: { runKey: string; agentName: string }; ids: string[] }>();
  for (const r of runs) {
    if (r.runKey === null || r.leadId === null) continue;
    const k = `${r.runKey}\u0000${r.agentName}`;
    const g = groups.get(k) ?? { key: { runKey: r.runKey, agentName: r.agentName }, ids: [] };
    g.ids.push(r.leadId);
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => [g.key, g.ids] as const);
}

/** Any Drizzle Postgres database: neon-http in production, PGlite in tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle's own default for "any schema"; only the query builder is used, never relational queries
export type Db<H extends PgQueryResultHKT = PgQueryResultHKT> = PgDatabase<H, any>;

export class DrizzleRepository<H extends PgQueryResultHKT> implements Repository {
  constructor(private readonly db: Db<H>) {}

  // ---- leads ----

  async upsertLead(lead: NormalizedLead): Promise<UpsertLeadResult> {
    const values = leadInsertValues(lead);
    const set = Object.fromEntries(CSV_UPDATABLE_FIELDS.map((f) => [f, values[f]]));
    const [row] = await this.db
      .insert(leads)
      .values(values)
      .onConflictDoUpdate({ target: leads.leadId, set: { ...set, updatedAt: new Date() } })
      .returning({ id: leads.id, inserted: sql<boolean>`(xmax = 0)` });
    if (!row) throw new Error(`upsertLead returned no row for ${lead.lead_id}`);
    const stored = await this.getLeadById(row.id);
    if (!stored) throw new NotFoundError("lead", row.id);
    return { lead: stored, inserted: row.inserted };
  }

  /** Rows per INSERT; keeps each statement well under Postgres' 65,535 parameter limit. */
  private static readonly BULK_CHUNK = 200;

  async upsertLeads(input: readonly NormalizedLead[]): Promise<UpsertLeadResult[]> {
    assertUniqueLeadIds(input);
    const inserted = new Map<string, boolean>();
    for (let i = 0; i < input.length; i += DrizzleRepository.BULK_CHUNK) {
      const values = input.slice(i, i + DrizzleRepository.BULK_CHUNK).map(leadInsertValues);
      if (!values.length) continue;
      const set = Object.fromEntries(
        CSV_UPDATABLE_FIELDS.map((f) => [f, sql.raw(`excluded."${leads[f].name}"`)]),
      );
      const rows = await this.db
        .insert(leads)
        .values(values)
        .onConflictDoUpdate({ target: leads.leadId, set: { ...set, updatedAt: new Date() } })
        .returning({ leadId: leads.leadId, inserted: sql<boolean>`(xmax = 0)` });
      for (const r of rows) inserted.set(r.leadId, r.inserted);
    }
    const stored = new Map(
      (await this.listLeadsByLeadIds(input.map((l) => l.lead_id))).map((l) => [l.leadId, l]),
    );
    return input.map((l) => {
      const lead = stored.get(l.lead_id);
      if (!lead) throw new NotFoundError("lead", l.lead_id);
      return { lead, inserted: inserted.get(l.lead_id) ?? false };
    });
  }

  async listLeadsByLeadIds(leadIds: readonly string[]): Promise<LeadRow[]> {
    const out: LeadRow[] = [];
    for (let i = 0; i < leadIds.length; i += 1000) {
      const chunk = leadIds.slice(i, i + 1000);
      if (chunk.length)
        out.push(...(await this.db.select().from(leads).where(inArray(leads.leadId, chunk))));
    }
    return out;
  }

  async setAirtableSyncResults(
    results: readonly AirtableSyncResultRow[],
    syncedAt: Date,
  ): Promise<void> {
    // Chunked so no statement nears Postgres' 65,535 bind-parameter limit.
    for (let i = 0; i < results.length; i += DrizzleRepository.SYNC_CHUNK)
      await this.setAirtableSyncChunk(results.slice(i, i + DrizzleRepository.SYNC_CHUNK), syncedAt);
  }

  private static readonly SYNC_CHUNK = 1000;

  private async setAirtableSyncChunk(
    results: readonly AirtableSyncResultRow[],
    syncedAt: Date,
  ): Promise<void> {
    const synced = results.filter((r) => r.status === "synced");
    const failed = results.filter((r) => r.status === "failed").map((r) => r.id);
    if (synced.length) {
      // One UPDATE for every synced lead in the chunk: record ids come from a VALUES list.
      const rows = sql.join(
        synced.map((r) => sql`(${r.id}::uuid, ${r.recordId}::text)`),
        sql`, `,
      );
      await this.db.execute(sql`
        update ${leads} set
          airtable_sync_status = 'synced',
          last_synced_at = ${syncedAt.toISOString()}::timestamptz,
          airtable_record_id = coalesce(v.record_id, ${leads.airtableRecordId}),
          updated_at = now()
        from (values ${rows}) as v(id, record_id)
        where ${leads.id} = v.id`);
    }
    if (failed.length)
      await this.db
        .update(leads)
        .set({ airtableSyncStatus: "failed", updatedAt: new Date() })
        .where(inArray(leads.id, failed));
  }

  async getLeadByLeadId(leadId: string): Promise<LeadRow | null> {
    const [row] = await this.db.select().from(leads).where(eq(leads.leadId, leadId)).limit(1);
    return row ?? null;
  }

  async getLeadById(id: string): Promise<LeadRow | null> {
    const [row] = await this.db.select().from(leads).where(eq(leads.id, id)).limit(1);
    return row ?? null;
  }

  async updateLead(id: string, patch: LeadPatch): Promise<LeadRow> {
    const [row] = await this.db
      .update(leads)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(leads.id, id))
      .returning();
    if (!row) throw new NotFoundError("lead", id);
    return row;
  }

  async listLeads(query: ListLeadsQuery): Promise<{ rows: LeadRow[]; total: number }> {
    const filters: SQL[] = [];
    if (query.tier) filters.push(eq(leads.tier, query.tier));
    if (query.email_status) filters.push(eq(leads.emailStatus, query.email_status));
    if (query.linkedin_status) filters.push(eq(leads.linkedinStatus, query.linkedin_status));
    if (query.campaign_track) filters.push(eq(leads.campaignTrack, query.campaign_track));
    if (query.next_action) filters.push(eq(leads.nextAction, query.next_action));
    const where = filters.length ? and(...filters) : undefined;

    const order =
      query.sort === "updated_at_desc"
        ? [desc(leads.updatedAt), asc(leads.leadId)]
        : query.sort === "lead_id_asc"
          ? [asc(leads.leadId)]
          : [sql`${leads.totalScore} DESC NULLS LAST`, asc(leads.leadId)];

    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(leads)
        .where(where)
        .orderBy(...order)
        .limit(query.page_size)
        .offset((query.page - 1) * query.page_size),
      this.db.select({ total: count() }).from(leads).where(where),
    ]);
    return { rows, total: totals[0]?.total ?? 0 };
  }

  async findDuplicateLead(probe: {
    linkedinUrl: string | null;
    fullName: string | null;
    companyName: string | null;
  }): Promise<LeadRow | null> {
    const clean = (s: string | null) => s?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
    const byUrl = probe.linkedinUrl ? eq(leads.linkedinUrl, probe.linkedinUrl) : undefined;
    const name = clean(probe.fullName);
    const company = clean(probe.companyName);
    const byName =
      name && company
        ? and(
            sql`lower(regexp_replace(btrim(${leads.fullName}), '\\s+', ' ', 'g')) = ${name}`,
            sql`lower(regexp_replace(btrim(${leads.companyName}), '\\s+', ' ', 'g')) = ${company}`,
          )
        : undefined;
    const where = byUrl && byName ? or(byUrl, byName) : (byUrl ?? byName);
    if (!where) return null;
    const [row] = await this.db
      .select()
      .from(leads)
      .where(where)
      .orderBy(asc(leads.createdAt))
      .limit(1);
    return row ?? null;
  }

  async insertAirtableChanges(rows: readonly NewAirtableChange[]): Promise<void> {
    if (!rows.length) return;
    await this.db.insert(airtableChanges).values([...rows]);
  }

  async hasAirtableChange(
    airtableRecordId: string,
    action: NewAirtableChange["action"],
  ): Promise<boolean> {
    const [row] = await this.db
      .select({ id: airtableChanges.id })
      .from(airtableChanges)
      .where(
        and(
          eq(airtableChanges.airtableRecordId, airtableRecordId),
          eq(airtableChanges.action, action),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  async listAirtableChanges(limit: number): Promise<AirtableChangeRow[]> {
    return this.db
      .select()
      .from(airtableChanges)
      .orderBy(desc(airtableChanges.appliedAt), desc(airtableChanges.id))
      .limit(limit);
  }

  async updateLeadIfUnchanged(
    id: string,
    expected: Pick<
      LeadRow,
      "linkedinUrl" | "fullName" | "companyName" | "companyDomain" | "linkedinStatus"
    >,
    patch: LeadPatch,
  ): Promise<LeadRow | null> {
    const url = expected.linkedinUrl;
    const name = expected.fullName;
    const company = expected.companyName;
    const domain = expected.companyDomain;
    const [row] = await this.db
      .update(leads)
      .set({ ...patch, updatedAt: new Date() })
      .where(
        and(
          eq(leads.id, id),
          url === null ? isNull(leads.linkedinUrl) : eq(leads.linkedinUrl, url),
          name === null ? isNull(leads.fullName) : eq(leads.fullName, name),
          company === null ? isNull(leads.companyName) : eq(leads.companyName, company),
          domain === null ? isNull(leads.companyDomain) : eq(leads.companyDomain, domain),
          eq(leads.linkedinStatus, expected.linkedinStatus),
        ),
      )
      .returning();
    return row ?? null;
  }

  async listLeadsForLinkedInCheck(limit: number): Promise<LeadRow[]> {
    return this.db
      .select()
      .from(leads)
      .where(
        and(
          eq(leads.linkedinStatus, "present_needs_existence_check"),
          isNotNull(leads.linkedinUrl),
          sql`btrim(${leads.linkedinUrl}) <> ''`,
        ),
      )
      .orderBy(asc(leads.createdAt), asc(leads.leadId))
      .limit(limit);
  }

  async listLeadsBySyncStatus(status: "failed" | "pending", limit: number): Promise<LeadRow[]> {
    return this.db
      .select()
      .from(leads)
      .where(eq(leads.airtableSyncStatus, status))
      .orderBy(asc(leads.updatedAt))
      .limit(limit);
  }

  // ---- email candidates ----

  async upsertCandidates(leadId: string, drafts: Parameters<Repository["upsertCandidates"]>[1]) {
    if (drafts.length) {
      await this.db
        .insert(emailCandidates)
        .values(
          drafts.map((d) => ({
            leadId,
            candidateEmail: d.candidateEmail.toLowerCase(),
            pattern: d.pattern,
            source: d.source,
            confidenceScore: d.confidenceScore,
            isRoleAddress: d.isRoleAddress,
          })),
        )
        .onConflictDoNothing({ target: [emailCandidates.leadId, emailCandidates.candidateEmail] });
    }
    return this.listCandidates(leadId);
  }

  async listCandidates(leadId: string) {
    return this.db
      .select()
      .from(emailCandidates)
      .where(eq(emailCandidates.leadId, leadId))
      .orderBy(desc(emailCandidates.confidenceScore), asc(emailCandidates.candidateEmail));
  }

  async updateCandidate(id: string, patch: CandidatePatch) {
    const [row] = await this.db
      .update(emailCandidates)
      .set(patch)
      .where(eq(emailCandidates.id, id))
      .returning();
    if (!row) throw new NotFoundError("email candidate", id);
    return row;
  }

  async selectCandidate(leadId: string, candidateId: string | null): Promise<void> {
    // Two statements: a single UPDATE could transiently violate the partial unique index.
    await this.db
      .update(emailCandidates)
      .set({ isSelected: false })
      .where(and(eq(emailCandidates.leadId, leadId), eq(emailCandidates.isSelected, true)));
    if (candidateId) {
      const [row] = await this.db
        .update(emailCandidates)
        .set({ isSelected: true })
        .where(and(eq(emailCandidates.leadId, leadId), eq(emailCandidates.id, candidateId)))
        .returning({ id: emailCandidates.id });
      if (!row) throw new NotFoundError("email candidate", candidateId);
    }
  }

  async findVerifiedCandidateByEmail(email: string) {
    const [row] = await this.db
      .select()
      .from(emailCandidates)
      .where(
        and(
          eq(emailCandidates.candidateEmail, email.toLowerCase()),
          inArray(emailCandidates.verificationStatus, [...FINAL_VERIFICATION_STATUSES]),
        ),
      )
      .orderBy(sql`${emailCandidates.checkedAt} DESC NULLS LAST`)
      .limit(1);
    return row ?? null;
  }

  async patternStats(): Promise<PatternStat[]> {
    const rows = await this.db
      .select({
        pattern: emailCandidates.pattern,
        status: emailCandidates.verificationStatus,
        n: count(),
      })
      .from(emailCandidates)
      .where(
        and(
          eq(emailCandidates.source, "pattern"),
          isNotNull(emailCandidates.pattern),
          ne(emailCandidates.verificationStatus, "pending"),
        ),
      )
      .groupBy(emailCandidates.pattern, emailCandidates.verificationStatus);
    return rows.map((r) => ({ pattern: r.pattern, status: r.status, count: r.n }) as PatternStat);
  }

  // ---- linkedin ----

  async insertLinkedInResult(row: Omit<NewLinkedInResultRow, "id">) {
    const [out] = await this.db.insert(linkedinResults).values(row).returning();
    if (!out) throw new Error("insertLinkedInResult returned no row");
    return out;
  }

  async clearLinkedInResults(leadId: string): Promise<void> {
    await this.db.delete(linkedinResults).where(eq(linkedinResults.leadId, leadId));
  }

  async latestLinkedInResult(leadId: string) {
    const [row] = await this.db
      .select()
      .from(linkedinResults)
      .where(eq(linkedinResults.leadId, leadId))
      .orderBy(desc(linkedinResults.checkedAt))
      .limit(1);
    return row ?? null;
  }

  // ---- audit ----

  async startAgentRun(run: NewAgentRun) {
    const [row] = await this.db
      .insert(agentRuns)
      .values({ ...run, status: "running", input: run.input ?? null })
      .returning();
    if (!row) throw new Error("startAgentRun returned no row");
    return row;
  }

  async insertFinishedAgentRuns(runs: readonly (NewAgentRun & FinishAgentRun)[]) {
    for (let i = 0; i < runs.length; i += DrizzleRepository.BULK_CHUNK) {
      const chunk = runs.slice(i, i + DrizzleRepository.BULK_CHUNK);
      if (!chunk.length) continue;
      const at = new Date();
      // Replace, don't append: a retried import (same run key) must not duplicate rows.
      for (const [key, leadIds] of groupRunsByKey(chunk))
        await this.db
          .delete(agentRuns)
          .where(
            and(
              eq(agentRuns.runKey, key.runKey),
              eq(agentRuns.agentName, key.agentName),
              inArray(agentRuns.leadId, leadIds),
            ),
          );
      await this.db.insert(agentRuns).values(
        chunk.map((r) => ({
          leadId: r.leadId,
          agentName: r.agentName,
          status: r.status,
          runKey: r.runKey,
          mode: r.mode,
          input: r.input ?? null,
          output: r.output ?? null,
          error: r.error ?? null,
          startedAt: at,
          finishedAt: at,
        })),
      );
    }
  }

  async finishAgentRun(id: string, result: FinishAgentRun) {
    const [row] = await this.db
      .update(agentRuns)
      .set({
        status: result.status,
        output: result.output ?? null,
        error: result.error ?? null,
        finishedAt: new Date(),
      })
      .where(eq(agentRuns.id, id))
      .returning();
    if (!row) throw new NotFoundError("agent run", id);
    return row;
  }

  async listAgentRuns(leadId: string, limit = 50) {
    return this.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.leadId, leadId))
      .orderBy(desc(agentRuns.startedAt))
      .limit(limit);
  }

  // ---- provider responses ----

  async insertProviderResponse(row: NewProviderResponse) {
    const [out] = await this.db.insert(providerResponses).values(row).returning();
    if (!out) throw new Error("insertProviderResponse returned no row");
    return out;
  }

  async findCachedResponse(requestHash: string, since: Date) {
    const [row] = await this.db
      .select()
      .from(providerResponses)
      .where(
        and(
          eq(providerResponses.requestHash, requestHash),
          eq(providerResponses.success, true),
          gte(providerResponses.createdAt, since),
        ),
      )
      .orderBy(desc(providerResponses.createdAt))
      .limit(1);
    return row ?? null;
  }

  async creditsUsed(providers: readonly string[], since?: Date): Promise<number> {
    if (!providers.length) return 0;
    const filters: SQL[] = [inArray(providerResponses.provider, [...providers])];
    if (since) filters.push(gte(providerResponses.createdAt, since));
    const [row] = await this.db
      .select({ total: sum(providerResponses.creditsUsed) })
      .from(providerResponses)
      .where(and(...filters));
    return Number(row?.total ?? 0);
  }

  // ---- provider health ----

  async getProviderHealth(provider: string) {
    const [row] = await this.db
      .select()
      .from(providerHealth)
      .where(eq(providerHealth.provider, provider))
      .limit(1);
    return row ?? null;
  }

  async listProviderHealth() {
    return this.db.select().from(providerHealth).orderBy(asc(providerHealth.provider));
  }

  async setProviderHealth(provider: string, update: ProviderHealthUpdate) {
    const set = {
      state: update.state,
      ...(update.cooldownUntil !== undefined ? { cooldownUntil: update.cooldownUntil } : {}),
      ...(update.lastError !== undefined ? { lastError: update.lastError } : {}),
      ...(update.creditsRemaining !== undefined
        ? { creditsRemaining: update.creditsRemaining }
        : {}),
      updatedAt: new Date(),
    };
    const [row] = await this.db
      .insert(providerHealth)
      .values({ provider, ...set })
      .onConflictDoUpdate({ target: providerHealth.provider, set })
      .returning();
    if (!row) throw new Error("setProviderHealth returned no row");
    return row;
  }

  // ---- linkedin outreach ----

  async listOutreachEligibleLeads(mode: OutreachMode, limit: number): Promise<LeadRow[]> {
    const rows = await this.db
      .select({ lead: leads })
      .from(leads)
      .leftJoin(
        linkedinOutreach,
        and(eq(linkedinOutreach.leadId, leads.id), eq(linkedinOutreach.mode, mode)),
      )
      .where(
        and(
          eq(leads.linkedinStatus, "linkedin_live"),
          isNotNull(leads.linkedinUrl),
          sql`btrim(${leads.linkedinUrl}) <> ''`,
          // HeyReach silently skips a lead without a last name (MARKEYE-173).
          isNotNull(leads.lastName),
          // Same as JavaScript trim(): tabs and line breaks count as empty too.
          sql`${leads.lastName} ~ '[^[:space:]]'`,
          // Only leads already in Airtable: the owner's switch is read there before a send.
          eq(leads.airtableSyncStatus, "synced"),
          isNotNull(leads.airtableRecordId),
          or(
            isNull(linkedinOutreach.id),
            and(eq(linkedinOutreach.status, "not_sent"), eq(linkedinOutreach.hold, false)),
          ),
        ),
      )
      .orderBy(asc(leads.createdAt), asc(leads.leadId))
      .limit(limit);
    return rows.map((r) => r.lead);
  }

  async listLeadsWithOutreach(
    mode: OutreachMode,
    by: {
      leadIds?: readonly string[];
      leadUuids?: readonly string[];
      linkedinUrls?: readonly string[];
    },
  ) {
    const where = by.leadIds
      ? by.leadIds.length
        ? inArray(leads.leadId, [...by.leadIds])
        : null
      : by.leadUuids
        ? by.leadUuids.length
          ? inArray(leads.id, [...by.leadUuids])
          : null
        : by.linkedinUrls?.length
          ? inArray(leads.linkedinUrl, [...by.linkedinUrls])
          : null;
    if (!where) return [];
    const rows = await this.db
      .select({ lead: leads, outreach: linkedinOutreach })
      .from(leads)
      .leftJoin(
        linkedinOutreach,
        and(eq(linkedinOutreach.leadId, leads.id), eq(linkedinOutreach.mode, mode)),
      )
      .where(where)
      .orderBy(asc(leads.createdAt), asc(leads.leadId));
    return rows.map((r) => ({ lead: r.lead, outreach: r.outreach }));
  }

  async getOutreach(leadUuid: string, mode: OutreachMode) {
    const [row] = await this.db
      .select()
      .from(linkedinOutreach)
      .where(and(eq(linkedinOutreach.leadId, leadUuid), eq(linkedinOutreach.mode, mode)))
      .limit(1);
    return row ?? null;
  }

  async upsertOutreach(leadUuid: string, mode: OutreachMode, patch: OutreachPatch) {
    const { hold, ...rest } = patch;
    // The hold is sticky: an update can set it, never clear it.
    const set = { ...rest, ...(hold === true ? { hold: true } : {}), updatedAt: new Date() };
    const [row] = await this.db
      .insert(linkedinOutreach)
      .values({ leadId: leadUuid, mode, ...rest, hold: hold ?? false })
      .onConflictDoUpdate({ target: [linkedinOutreach.leadId, linkedinOutreach.mode], set })
      .returning();
    if (!row) throw new Error(`upsertOutreach returned no row for ${leadUuid}`);
    return row;
  }

  async transitionOutreach(
    leadUuid: string,
    mode: OutreachMode,
    from: readonly LiRequestStatus[],
    patch: OutreachPatch,
  ) {
    if (!from.length) return null;
    const { hold, ...rest } = patch;
    const [row] = await this.db
      .update(linkedinOutreach)
      .set({ ...rest, ...(hold === true ? { hold: true } : {}), updatedAt: new Date() })
      .where(
        and(
          eq(linkedinOutreach.leadId, leadUuid),
          eq(linkedinOutreach.mode, mode),
          inArray(linkedinOutreach.status, [...from]),
        ),
      )
      .returning();
    return row ?? null;
  }

  async claimOutreachAlert(leadUuid: string, mode: OutreachMode, at: Date) {
    const [row] = await this.db
      .update(linkedinOutreach)
      .set({ alertedAt: at, updatedAt: new Date() })
      .where(
        and(
          eq(linkedinOutreach.leadId, leadUuid),
          eq(linkedinOutreach.mode, mode),
          eq(linkedinOutreach.status, "accepted"),
          isNull(linkedinOutreach.alertedAt),
        ),
      )
      .returning();
    return row ?? null;
  }

  async listOutreachByStatus(
    mode: OutreachMode,
    statuses: readonly LiRequestStatus[],
    limit: number,
    filter: OutreachListFilter = {},
  ) {
    if (!statuses.length) return [];
    return this.db
      .select()
      .from(linkedinOutreach)
      .where(
        and(
          eq(linkedinOutreach.mode, mode),
          inArray(linkedinOutreach.status, [...statuses]),
          filter.airtableSyncStatus === undefined
            ? undefined
            : eq(linkedinOutreach.airtableSyncStatus, filter.airtableSyncStatus),
          filter.unalerted ? isNull(linkedinOutreach.alertedAt) : undefined,
        ),
      )
      .orderBy(asc(linkedinOutreach.createdAt), asc(linkedinOutreach.id))
      .limit(limit);
  }

  async countOutreachSentSince(mode: OutreachMode, since: Date): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(linkedinOutreach)
      .where(and(eq(linkedinOutreach.mode, mode), gte(linkedinOutreach.requestSentAt, since)));
    return row?.n ?? 0;
  }

  async outreachStatusCounts(mode: OutreachMode) {
    const rows = await this.db
      .select({ status: linkedinOutreach.status, n: count() })
      .from(linkedinOutreach)
      .where(eq(linkedinOutreach.mode, mode))
      .groupBy(linkedinOutreach.status);
    return Object.fromEntries(rows.map((r) => [r.status, r.n])) as Partial<
      Record<LiRequestStatus, number>
    >;
  }

  async findLeadByLinkedinUrl(url: string): Promise<LeadRow | null> {
    const [row] = await this.db
      .select()
      .from(leads)
      .where(eq(leads.linkedinUrl, url))
      .orderBy(asc(leads.createdAt), asc(leads.leadId))
      .limit(1);
    return row ?? null;
  }

  // ---- csv imports ----

  async createImport(input: {
    filename: string | null;
    csvText: string;
    contentSha256: string;
    options: unknown;
  }) {
    const [existing] = await this.db
      .select()
      .from(csvImports)
      .where(eq(csvImports.contentSha256, input.contentSha256))
      .orderBy(asc(csvImports.createdAt))
      .limit(1);
    if (existing) return { row: existing, created: false };
    const [row] = await this.db
      .insert(csvImports)
      .values({ ...input, status: "uploaded" })
      .returning();
    if (!row) throw new Error("createImport returned no row");
    return { row, created: true };
  }

  async getImport(id: string) {
    const [row] = await this.db.select().from(csvImports).where(eq(csvImports.id, id)).limit(1);
    return row ?? null;
  }

  async updateImport(
    id: string,
    patch: Partial<
      Pick<CsvImportRow, "status" | "options" | "summary" | "invalidRows" | "finishedAt">
    >,
  ) {
    const [row] = await this.db
      .update(csvImports)
      .set(patch)
      .where(eq(csvImports.id, id))
      .returning();
    if (!row) throw new NotFoundError("csv import", id);
    return row;
  }
}
