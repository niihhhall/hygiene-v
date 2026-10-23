/**
 * Verification failover chain (ADR 0001, MARKEYE-53).
 *
 * - Tries verifiers in configured order. A verdict is final and is never re-asked of
 *   another provider; only `unavailable` outcomes move to the next verifier.
 * - Provider state lives in `provider_health` (shared across Worker isolates and runs).
 * - Hard credit budget across the whole chain, checked before every call.
 */
import type { ProviderHealthState, UnavailableReason, VerifierOutcome } from "@hygiene/shared";
import type { Repository } from "../db/repository";
import type { Logger } from "../lib/logger";
import { systemClock, type Clock } from "../lib/utils";
import type { EmailVerifier } from "./email-verifiers.service";
import { storedProviderName, type CallContext } from "./provider-client";

const DAY_MS = 24 * 60 * 60 * 1000;

export type ChainResult =
  | { kind: "verdict"; outcome: Extract<VerifierOutcome, { kind: "verdict" }> }
  | { kind: "budget_exhausted"; used: number; limit: number }
  | { kind: "all_unavailable"; attempts: Extract<VerifierOutcome, { kind: "unavailable" }>[] };

export interface ChainOptions {
  creditBudget: number;
  cooldownMinutes: number;
  clock?: Clock;
  logger: Logger;
}

/** How long a provider is benched after each kind of failure. */
export function penaltyFor(
  reason: UnavailableReason,
  cooldownMs: number,
): { state: ProviderHealthState; ms: number } | null {
  switch (reason) {
    case "auth":
      return { state: "misconfigured", ms: DAY_MS };
    case "out_of_credits":
      return { state: "exhausted", ms: DAY_MS };
    case "rate_limited":
    case "server_error":
      return { state: "cooling_down", ms: cooldownMs };
    case "timeout":
      // One slow mailbox (or Emailable's 249) says nothing about the provider: no bench.
      return null;
  }
}

export class VerificationChain {
  private readonly clock: Clock;

  constructor(
    private readonly verifiers: readonly EmailVerifier[],
    private readonly repo: Repository,
    private readonly options: ChainOptions,
  ) {
    this.clock = options.clock ?? systemClock;
  }

  get providerNames(): string[] {
    return this.verifiers.map((v) => v.name);
  }

  /** Credits used so far across this chain in the given mode. */
  creditsUsed(mode: CallContext["mode"]): Promise<number> {
    return this.repo.creditsUsed(this.verifiers.map((v) => storedProviderName(v.name, mode)));
  }

  async verify(
    email: string,
    ctx: CallContext,
    opts: { force?: boolean } = {},
  ): Promise<ChainResult> {
    const used = await this.creditsUsed(ctx.mode);
    if (used >= this.options.creditBudget)
      return { kind: "budget_exhausted", used, limit: this.options.creditBudget };

    const attempts: Extract<VerifierOutcome, { kind: "unavailable" }>[] = [];
    for (const verifier of this.verifiers) {
      const healthKey = storedProviderName(verifier.name, ctx.mode);
      const health = await this.repo.getProviderHealth(healthKey);
      const now = this.clock.now();
      if (
        health &&
        health.state !== "available" &&
        health.cooldownUntil &&
        health.cooldownUntil.getTime() > now
      ) {
        continue;
      }

      const outcome = await verifier.verify(email, ctx, opts);
      if (outcome.kind === "verdict") {
        if (health && health.state !== "available") {
          await this.repo.setProviderHealth(healthKey, { state: "available", cooldownUntil: null });
        }
        return { kind: "verdict", outcome };
      }

      attempts.push(outcome);
      const penalty = penaltyFor(outcome.reason, this.options.cooldownMinutes * 60_000);
      this.options.logger.warn("verifier unavailable; failing over", {
        provider: verifier.name,
        reason: outcome.reason,
        benchedFor: penalty?.ms ?? 0,
      });
      if (penalty) {
        await this.repo.setProviderHealth(healthKey, {
          state: penalty.state,
          cooldownUntil: new Date(now + penalty.ms),
          lastError: `${outcome.reason}${outcome.detail ? `: ${outcome.detail}` : ""}`.slice(
            0,
            500,
          ),
        });
      }
    }
    return { kind: "all_unavailable", attempts };
  }
}
