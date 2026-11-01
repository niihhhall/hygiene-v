import type {
  CandidateDraft,
  ListLeadsQuery,
  LiRequestStatus,
  NormalizedLead,
  OutreachMode,
} from "@hygiene/shared";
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
import type {
  AgentRunRow,
  AirtableChangeRow,
  CsvImportRow,
  EmailCandidateRow,
  LeadRow,
  LinkedInResultRow,
  LinkedinOutreachRow,
  NewLinkedInResultRow,
  ProviderHealthRow,
  ProviderResponseRow,
} from "./schema";

/**
 * In-memory Repository with the same observable behavior as DrizzleRepository
 * (verified by the shared contract test). Used by the dry-run script and unit tests.
 * Returned rows are copies, so callers cannot mutate stored state.
 */
export class MemoryRepository implements Repository {
  private readonly leads = new Map<string, LeadRow>();
  private readonly candidates = new Map<string, EmailCandidateRow>();
  private readonly linkedin: LinkedInResultRow[] = [];
  private readonly runs = new Map<string, AgentRunRow>();
  private readonly responses: ProviderResponseRow[] = [];
  private readonly health = new Map<string, ProviderHealthRow>();
  private readonly imports = new Map<string, CsvImportRow>();
  private readonly outreach = new Map<string, LinkedinOutreachRow>();
  private seq = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  private id(): string {
    return crypto.randomUUID();
  }
  /** Strictly increasing timestamps so ordering matches insertion like a real DB clock. */
  private stamp(): Date {
    const t = this.now().getTime();
    this.seq = Math.max(this.seq + 1, t);
    return new Date(this.seq);
  }

  // ---- leads ----

  upsertLead(lead: NormalizedLead): Promise<UpsertLeadResult> {
    const values = leadInsertValues(lead);
    const existing = [...this.leads.values()].find((l) => l.leadId === lead.lead_id);
    if (existing) {
      const updated: LeadRow = { ...existing, updatedAt: this.stamp() };
      for (const f of CSV_UPDATABLE_FIELDS) (updated as Record<string, unknown>)[f] = values[f];
      this.leads.set(existing.id, updated);
      return Promise.resolve({ lead: { ...updated }, inserted: false });
    }
    const at = this.stamp();
    const row: LeadRow = {
      id: this.id(),
      ...values,
      verifiedEmail: null,
      fitScore: null,
      intentScore: null,
      totalScore: null,
      tier: null,
      campaignTrack: null,
      signalType: null,
      signalStrength: null,
      scoreReasons: null,
      researchStatus: "not_started",
      nextAction: null,
      hygieneStatus: "pending",
      lastHygieneRunAt: null,
      airtableRecordId: null,
      airtableSyncStatus: "pending",
      lastSyncedAt: null,
      createdAt: at,
      updatedAt: at,
    };
    this.leads.set(row.id, row);
    return Promise.resolve({ lead: { ...row }, inserted: true });
  }

  async upsertLeads(leads: readonly NormalizedLead[]): Promise<UpsertLeadResult[]> {
    assertUniqueLeadIds(leads);
    const out: UpsertLeadResult[] = [];
    for (const lead of leads) out.push(await this.upsertLead(lead));
    return out;
  }

  listLeadsByLeadIds(leadIds: readonly string[]): Promise<LeadRow[]> {
    const want = new Set(leadIds);
    return Promise.resolve(
      [...this.leads.values()].filter((l) => want.has(l.leadId)).map((l) => ({ ...l })),
    );
  }

  setAirtableSyncResults(results: readonly AirtableSyncResultRow[], syncedAt: Date) {
    for (const r of results) {
      const row = this.leads.get(r.id);
      if (!row) continue;
      this.leads.set(r.id, {
        ...row,
        airtableSyncStatus: r.status,
        ...(r.status === "synced"
          ? { lastSyncedAt: syncedAt, airtableRecordId: r.recordId ?? row.airtableRecordId }
          : {}),
        updatedAt: this.stamp(),
      });
    }
    return Promise.resolve();
  }

  getLeadByLeadId(leadId: string): Promise<LeadRow | null> {
    const row = [...this.leads.values()].find((l) => l.leadId === leadId);
    return Promise.resolve(row ? { ...row } : null);
  }

  getLeadById(id: string): Promise<LeadRow | null> {
    const row = this.leads.get(id);
    return Promise.resolve(row ? { ...row } : null);
  }

  updateLead(id: string, patch: LeadPatch): Promise<LeadRow> {
    const row = this.leads.get(id);
    if (!row) return Promise.reject(new NotFoundError("lead", id));
    const updated = { ...row, ...definedOnly(patch), updatedAt: this.stamp() };
    this.leads.set(id, updated);
    return Promise.resolve({ ...updated });
  }

  listLeads(query: ListLeadsQuery): Promise<{ rows: LeadRow[]; total: number }> {
    const matches = [...this.leads.values()].filter(
      (l) =>
        (!query.tier || l.tier === query.tier) &&
        (!query.email_status || l.emailStatus === query.email_status) &&
        (!query.linkedin_status || l.linkedinStatus === query.linkedin_status) &&
        (!query.campaign_track || l.campaignTrack === query.campaign_track) &&
        (!query.next_action || l.nextAction === query.next_action),
    );
    const byLeadId = (a: LeadRow, b: LeadRow) =>
      a.leadId < b.leadId ? -1 : a.leadId > b.leadId ? 1 : 0;
    matches.sort((a, b) => {
      if (query.sort === "lead_id_asc") return byLeadId(a, b);
      if (query.sort === "updated_at_desc")
        return b.updatedAt.getTime() - a.updatedAt.getTime() || byLeadId(a, b);
      const sa = a.totalScore ?? Number.NEGATIVE_INFINITY;
      const sb = b.totalScore ?? Number.NEGATIVE_INFINITY;
      return sb - sa || byLeadId(a, b);
    });
    const start = (query.page - 1) * query.page_size;
    return Promise.resolve({
      rows: matches.slice(start, start + query.page_size).map((r) => ({ ...r })),
      total: matches.length,
    });
  }

  findDuplicateLead(probe: {
    linkedinUrl: string | null;
    fullName: string | null;
    companyName: string | null;
  }): Promise<LeadRow | null> {
    const clean = (s: string | null) => s?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
    const name = clean(probe.fullName);
    const company = clean(probe.companyName);
    const hit = [...this.leads.values()]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .find(
        (l) =>
          (probe.linkedinUrl !== null && l.linkedinUrl === probe.linkedinUrl) ||
          (name !== "" &&
            company !== "" &&
            clean(l.fullName) === name &&
            clean(l.companyName) === company),
      );
    return Promise.resolve(hit ? { ...hit } : null);
  }

  private readonly airtableLog: AirtableChangeRow[] = [];

  insertAirtableChanges(rows: readonly NewAirtableChange[]): Promise<void> {
    for (const r of rows)
      this.airtableLog.push({ ...r, id: crypto.randomUUID(), appliedAt: this.now() });
    return Promise.resolve();
  }

  hasAirtableChange(
    airtableRecordId: string,
    action: NewAirtableChange["action"],
  ): Promise<boolean> {
    return Promise.resolve(
      this.airtableLog.some((c) => c.airtableRecordId === airtableRecordId && c.action === action),
    );
  }

  listAirtableChanges(limit: number): Promise<AirtableChangeRow[]> {
    return Promise.resolve(
      [...this.airtableLog]
        .reverse()
        .slice(0, limit)
        .map((r) => ({ ...r })),
    );
  }

  async updateLeadIfUnchanged(
    id: string,
    expected: Pick<
      LeadRow,
      "linkedinUrl" | "fullName" | "companyName" | "companyDomain" | "linkedinStatus"
    >,
    patch: LeadPatch,
  ): Promise<LeadRow | null> {
    const cur = this.leads.get(id);
    if (cur === undefined) return null;
    if (
      cur.linkedinUrl !== expected.linkedinUrl ||
      cur.fullName !== expected.fullName ||
      cur.companyName !== expected.companyName ||
      cur.companyDomain !== expected.companyDomain ||
      cur.linkedinStatus !== expected.linkedinStatus
    )
      return null;
    return this.updateLead(id, patch);
  }

  listLeadsForLinkedInCheck(limit: number): Promise<LeadRow[]> {
    const rows = [...this.leads.values()]
      .filter(
        (l) =>
          l.linkedinStatus === "present_needs_existence_check" &&
          l.linkedinUrl !== null &&
          l.linkedinUrl.trim() !== "",
      )
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.leadId < b.leadId ? -1 : a.leadId > b.leadId ? 1 : 0),
      );
    return Promise.resolve(rows.slice(0, limit).map((r) => ({ ...r })));
  }

  listLeadsBySyncStatus(status: "failed" | "pending", limit: number): Promise<LeadRow[]> {
    return Promise.resolve(
      [...this.leads.values()]
        .filter((l) => l.airtableSyncStatus === status)
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
        .slice(0, limit)
        .map((r) => ({ ...r })),
    );
  }

  // ---- email candidates ----

  async upsertCandidates(
    leadId: string,
    drafts: readonly CandidateDraft[],
  ): Promise<EmailCandidateRow[]> {
    for (const d of drafts) {
      const email = d.candidateEmail.toLowerCase();
      const exists = [...this.candidates.values()].some(
        (c) => c.leadId === leadId && c.candidateEmail === email,
      );
      if (exists) continue;
      const row: EmailCandidateRow = {
        id: this.id(),
        leadId,
        candidateEmail: email,
        pattern: d.pattern,
        source: d.source,
        confidenceScore: d.confidenceScore,
        verificationStatus: "pending",
        verificationProvider: null,
        providerResponse: null,
        isRoleAddress: d.isRoleAddress,
        isSelected: false,
        checkedAt: null,
      };
      this.candidates.set(row.id, row);
    }
    return this.listCandidates(leadId);
  }

  listCandidates(leadId: string): Promise<EmailCandidateRow[]> {
    return Promise.resolve(
      [...this.candidates.values()]
        .filter((c) => c.leadId === leadId)
        .sort(
          (a, b) =>
            b.confidenceScore - a.confidenceScore ||
            (a.candidateEmail < b.candidateEmail
              ? -1
              : a.candidateEmail > b.candidateEmail
                ? 1
                : 0),
        )
        .map((c) => ({ ...c })),
    );
  }

  updateCandidate(id: string, patch: CandidatePatch): Promise<EmailCandidateRow> {
    const row = this.candidates.get(id);
    if (!row) return Promise.reject(new NotFoundError("email candidate", id));
    const updated = { ...row, ...definedOnly(patch) };
    this.candidates.set(id, updated);
    return Promise.resolve({ ...updated });
  }

  selectCandidate(leadId: string, candidateId: string | null): Promise<void> {
    if (candidateId) {
      const target = this.candidates.get(candidateId);
      if (target?.leadId !== leadId)
        return Promise.reject(new NotFoundError("email candidate", candidateId));
    }
    for (const c of this.candidates.values()) {
      if (c.leadId === leadId)
        this.candidates.set(c.id, { ...c, isSelected: c.id === candidateId });
    }
    return Promise.resolve();
  }

  findVerifiedCandidateByEmail(email: string): Promise<EmailCandidateRow | null> {
    const e = email.toLowerCase();
    const hit = [...this.candidates.values()]
      .filter(
        (c) =>
          c.candidateEmail === e &&
          FINAL_VERIFICATION_STATUSES.includes(c.verificationStatus as never),
      )
      .sort((a, b) => (b.checkedAt?.getTime() ?? -1) - (a.checkedAt?.getTime() ?? -1))[0];
    return Promise.resolve(hit ? { ...hit } : null);
  }

  patternStats(): Promise<PatternStat[]> {
    const counts = new Map<string, PatternStat>();
    for (const c of this.candidates.values()) {
      if (c.source !== "pattern" || c.pattern === null || c.verificationStatus === "pending")
        continue;
      const key = `${c.pattern}|${c.verificationStatus}`;
      const prev = counts.get(key);
      counts.set(key, {
        pattern: c.pattern,
        status: c.verificationStatus,
        count: (prev?.count ?? 0) + 1,
      } as PatternStat);
    }
    return Promise.resolve([...counts.values()]);
  }

  // ---- linkedin ----

  insertLinkedInResult(row: Omit<NewLinkedInResultRow, "id">): Promise<LinkedInResultRow> {
    const out: LinkedInResultRow = {
      id: this.id(),
      leadId: row.leadId,
      provider: row.provider,
      status: row.status,
      profileFullName: row.profileFullName ?? null,
      profileTitle: row.profileTitle ?? null,
      profileCompany: row.profileCompany ?? null,
      profileLocation: row.profileLocation ?? null,
      publicIdentifier: row.publicIdentifier ?? null,
      intentSignals: row.intentSignals ?? null,
      providerRequestId: row.providerRequestId ?? null,
      rawResponse: row.rawResponse ?? null,
      checkedAt: row.checkedAt ?? this.stamp(),
    };
    this.linkedin.push(out);
    return Promise.resolve({ ...out });
  }

  clearLinkedInResults(leadId: string): Promise<void> {
    for (let i = this.linkedin.length - 1; i >= 0; i--)
      if (this.linkedin[i]?.leadId === leadId) this.linkedin.splice(i, 1);
    return Promise.resolve();
  }

  latestLinkedInResult(leadId: string): Promise<LinkedInResultRow | null> {
    const hit = this.linkedin
      .filter((r) => r.leadId === leadId)
      .sort((a, b) => b.checkedAt.getTime() - a.checkedAt.getTime())[0];
    return Promise.resolve(hit ? { ...hit } : null);
  }

  // ---- audit ----

  startAgentRun(run: NewAgentRun): Promise<AgentRunRow> {
    const row: AgentRunRow = {
      id: this.id(),
      leadId: run.leadId,
      agentName: run.agentName,
      status: "running",
      runKey: run.runKey,
      mode: run.mode,
      input: run.input ?? null,
      output: null,
      error: null,
      startedAt: this.stamp(),
      finishedAt: null,
    };
    this.runs.set(row.id, row);
    return Promise.resolve({ ...row });
  }

  insertFinishedAgentRuns(runs: readonly (NewAgentRun & FinishAgentRun)[]): Promise<void> {
    // Replace, don't append: same (runKey, agentName, leadId) as an earlier call is overwritten.
    for (const [id, existing] of [...this.runs]) {
      // Same rule as DrizzleRepository: rows without a run key or lead are never replaced.
      if (
        existing.runKey !== null &&
        existing.leadId !== null &&
        runs.some(
          (r) =>
            r.runKey === existing.runKey &&
            r.agentName === existing.agentName &&
            r.leadId === existing.leadId,
        )
      )
        this.runs.delete(id);
    }
    for (const run of runs) {
      const at = this.stamp();
      const row: AgentRunRow = {
        id: this.id(),
        leadId: run.leadId,
        agentName: run.agentName,
        status: run.status,
        runKey: run.runKey,
        mode: run.mode,
        input: run.input ?? null,
        output: run.output ?? null,
        error: run.error ?? null,
        startedAt: at,
        finishedAt: at,
      };
      this.runs.set(row.id, row);
    }
    return Promise.resolve();
  }

  finishAgentRun(id: string, result: FinishAgentRun): Promise<AgentRunRow> {
    const row = this.runs.get(id);
    if (!row) return Promise.reject(new NotFoundError("agent run", id));
    const updated: AgentRunRow = {
      ...row,
      status: result.status,
      output: result.output ?? null,
      error: result.error ?? null,
      finishedAt: this.stamp(),
    };
    this.runs.set(id, updated);
    return Promise.resolve({ ...updated });
  }

  listAgentRuns(leadId: string, limit = 50): Promise<AgentRunRow[]> {
    return Promise.resolve(
      [...this.runs.values()]
        .filter((r) => r.leadId === leadId)
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
        .slice(0, limit)
        .map((r) => ({ ...r })),
    );
  }

  // ---- provider responses ----

  insertProviderResponse(row: NewProviderResponse): Promise<ProviderResponseRow> {
    const out: ProviderResponseRow = { id: this.id(), ...row, createdAt: this.stamp() };
    this.responses.push(out);
    return Promise.resolve({ ...out });
  }

  findCachedResponse(requestHash: string, since: Date): Promise<ProviderResponseRow | null> {
    const hit = this.responses
      .filter((r) => r.requestHash === requestHash && r.success && r.createdAt >= since)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    return Promise.resolve(hit ? { ...hit } : null);
  }

  creditsUsed(providers: readonly string[], since?: Date): Promise<number> {
    return Promise.resolve(
      this.responses
        .filter((r) => providers.includes(r.provider) && (!since || r.createdAt >= since))
        .reduce((n, r) => n + r.creditsUsed, 0),
    );
  }

  // ---- provider health ----

  getProviderHealth(provider: string): Promise<ProviderHealthRow | null> {
    const row = this.health.get(provider);
    return Promise.resolve(row ? { ...row } : null);
  }

  listProviderHealth(): Promise<ProviderHealthRow[]> {
    return Promise.resolve(
      [...this.health.values()]
        .sort((a, b) => (a.provider < b.provider ? -1 : 1))
        .map((r) => ({ ...r })),
    );
  }

  setProviderHealth(provider: string, update: ProviderHealthUpdate): Promise<ProviderHealthRow> {
    const prev = this.health.get(provider);
    const row: ProviderHealthRow = {
      provider,
      state: update.state,
      cooldownUntil:
        update.cooldownUntil !== undefined ? update.cooldownUntil : (prev?.cooldownUntil ?? null),
      lastError: update.lastError !== undefined ? update.lastError : (prev?.lastError ?? null),
      creditsRemaining:
        update.creditsRemaining !== undefined
          ? update.creditsRemaining
          : (prev?.creditsRemaining ?? null),
      updatedAt: this.stamp(),
    };
    this.health.set(provider, row);
    return Promise.resolve({ ...row });
  }

  // ---- linkedin outreach ----

  private findOutreach(leadUuid: string, mode: OutreachMode): LinkedinOutreachRow | undefined {
    return [...this.outreach.values()].find((o) => o.leadId === leadUuid && o.mode === mode);
  }

  listOutreachEligibleLeads(mode: OutreachMode, limit: number): Promise<LeadRow[]> {
    const rows = [...this.leads.values()]
      .filter((l) => {
        if (l.linkedinStatus !== "linkedin_live") return false;
        if (l.linkedinUrl === null || l.linkedinUrl.trim() === "") return false;
        // HeyReach silently skips a lead without a last name (MARKEYE-173).
        if (l.lastName === null || l.lastName.trim() === "") return false;
        // Only leads already in Airtable: the owner's switch is read there before a send.
        if (l.airtableSyncStatus !== "synced" || l.airtableRecordId === null) return false;
        const o = this.findOutreach(l.id, mode);
        return !o || (o.status === "not_sent" && !o.hold);
      })
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.leadId < b.leadId ? -1 : a.leadId > b.leadId ? 1 : 0),
      );
    return Promise.resolve(rows.slice(0, limit).map((r) => ({ ...r })));
  }

  listLeadsWithOutreach(
    mode: OutreachMode,
    by: {
      leadIds?: readonly string[];
      leadUuids?: readonly string[];
      linkedinUrls?: readonly string[];
    },
  ): Promise<{ lead: LeadRow; outreach: LinkedinOutreachRow | null }[]> {
    const keys = by.leadIds ?? by.leadUuids ?? by.linkedinUrls ?? [];
    const set = new Set(keys);
    const pick = (l: LeadRow) =>
      by.leadIds
        ? set.has(l.leadId)
        : by.leadUuids
          ? set.has(l.id)
          : l.linkedinUrl !== null && set.has(l.linkedinUrl);
    const rows = [...this.leads.values()]
      .filter(pick)
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.leadId < b.leadId ? -1 : a.leadId > b.leadId ? 1 : 0),
      )
      .map((l) => {
        const o = this.findOutreach(l.id, mode);
        return { lead: { ...l }, outreach: o ? { ...o } : null };
      });
    return Promise.resolve(rows);
  }

  getOutreach(leadUuid: string, mode: OutreachMode): Promise<LinkedinOutreachRow | null> {
    const row = this.findOutreach(leadUuid, mode);
    return Promise.resolve(row ? { ...row } : null);
  }

  upsertOutreach(
    leadUuid: string,
    mode: OutreachMode,
    patch: OutreachPatch,
  ): Promise<LinkedinOutreachRow> {
    if (!this.leads.has(leadUuid)) return Promise.reject(new NotFoundError("lead", leadUuid));
    const existing = this.findOutreach(leadUuid, mode);
    const { hold, ...rest } = patch;
    if (existing) {
      const updated: LinkedinOutreachRow = {
        ...existing,
        ...definedOnly(rest),
        hold: existing.hold || hold === true,
        updatedAt: this.stamp(),
      };
      this.outreach.set(existing.id, updated);
      return Promise.resolve({ ...updated });
    }
    const at = this.stamp();
    const row: LinkedinOutreachRow = {
      id: this.id(),
      leadId: leadUuid,
      mode,
      status: "not_sent",
      hold: false,
      holdReason: null,
      planDay: null,
      plannedFor: null,
      addAttemptedAt: null,
      requestSentAt: null,
      pendingSince: null,
      acceptedAt: null,
      alertedAt: null,
      lastCheckedAt: null,
      detail: null,
      airtableSyncStatus: "pending",
      createdAt: at,
      updatedAt: at,
      ...definedOnly(rest),
    };
    row.hold = hold === true;
    this.outreach.set(row.id, row);
    return Promise.resolve({ ...row });
  }

  transitionOutreach(
    leadUuid: string,
    mode: OutreachMode,
    from: readonly LiRequestStatus[],
    patch: OutreachPatch,
  ): Promise<LinkedinOutreachRow | null> {
    const existing = this.findOutreach(leadUuid, mode);
    if (!existing || !from.includes(existing.status as LiRequestStatus))
      return Promise.resolve(null);
    const { hold, ...rest } = patch;
    const updated: LinkedinOutreachRow = {
      ...existing,
      ...definedOnly(rest),
      hold: existing.hold || hold === true,
      updatedAt: this.stamp(),
    };
    this.outreach.set(existing.id, updated);
    return Promise.resolve({ ...updated });
  }

  claimOutreachAlert(
    leadUuid: string,
    mode: OutreachMode,
    at: Date,
  ): Promise<LinkedinOutreachRow | null> {
    const existing = this.findOutreach(leadUuid, mode);
    if (existing?.status !== "accepted" || existing.alertedAt !== null)
      return Promise.resolve(null);
    const updated: LinkedinOutreachRow = { ...existing, alertedAt: at, updatedAt: this.stamp() };
    this.outreach.set(existing.id, updated);
    return Promise.resolve({ ...updated });
  }

  listOutreachByStatus(
    mode: OutreachMode,
    statuses: readonly LiRequestStatus[],
    limit: number,
    filter: OutreachListFilter = {},
  ): Promise<LinkedinOutreachRow[]> {
    return Promise.resolve(
      [...this.outreach.values()]
        .filter(
          (o) =>
            o.mode === mode &&
            statuses.includes(o.status as LiRequestStatus) &&
            (filter.airtableSyncStatus === undefined ||
              o.airtableSyncStatus === filter.airtableSyncStatus) &&
            (!filter.unalerted || o.alertedAt === null),
        )
        .sort(
          (a, b) =>
            a.createdAt.getTime() - b.createdAt.getTime() ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
        .slice(0, limit)
        .map((o) => ({ ...o })),
    );
  }

  countOutreachSentSince(mode: OutreachMode, since: Date): Promise<number> {
    return Promise.resolve(
      [...this.outreach.values()].filter(
        (o) => o.mode === mode && o.requestSentAt !== null && o.requestSentAt >= since,
      ).length,
    );
  }

  outreachStatusCounts(mode: OutreachMode): Promise<Partial<Record<LiRequestStatus, number>>> {
    const counts: Partial<Record<LiRequestStatus, number>> = {};
    for (const o of this.outreach.values()) {
      if (o.mode !== mode) continue;
      const s = o.status as LiRequestStatus;
      counts[s] = (counts[s] ?? 0) + 1;
    }
    return Promise.resolve(counts);
  }

  findLeadByLinkedinUrl(url: string): Promise<LeadRow | null> {
    const hit = [...this.leads.values()]
      .filter((l) => l.linkedinUrl === url)
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.leadId < b.leadId ? -1 : a.leadId > b.leadId ? 1 : 0),
      )[0];
    return Promise.resolve(hit ? { ...hit } : null);
  }

  // ---- csv imports ----

  createImport(input: {
    filename: string | null;
    csvText: string;
    contentSha256: string;
    options: unknown;
  }) {
    const existing = [...this.imports.values()]
      .filter((i) => i.contentSha256 === input.contentSha256)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    if (existing) return Promise.resolve({ row: { ...existing }, created: false });
    const row: CsvImportRow = {
      id: this.id(),
      filename: input.filename,
      contentSha256: input.contentSha256,
      csvText: input.csvText,
      status: "uploaded",
      options: input.options ?? null,
      summary: null,
      invalidRows: null,
      createdAt: this.stamp(),
      finishedAt: null,
    };
    this.imports.set(row.id, row);
    return Promise.resolve({ row: { ...row }, created: true });
  }

  getImport(id: string): Promise<CsvImportRow | null> {
    const row = this.imports.get(id);
    return Promise.resolve(row ? { ...row } : null);
  }

  updateImport(
    id: string,
    patch: Partial<
      Pick<CsvImportRow, "status" | "options" | "summary" | "invalidRows" | "finishedAt">
    >,
  ) {
    const row = this.imports.get(id);
    if (!row) return Promise.reject(new NotFoundError("csv import", id));
    const updated = { ...row, ...definedOnly(patch) };
    this.imports.set(id, updated);
    return Promise.resolve({ ...updated });
  }
}

/** Mirrors Drizzle's `.set()`: undefined keys are ignored, null clears. */
function definedOnly<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}
