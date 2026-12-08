# ADR 0001 — Email verification via a multi-provider failover chain (replaces Reacher)

Date: 2026-10-23 · Status: Accepted

## Context

The master prompt specifies Reacher. Reacher performs SMTP checks over TCP port 25, which
Cloudflare Workers cannot open, and most cloud VMs block outbound port 25. Self-hosting
Reacher would add a server we would need to run and keep off blocklists. Docker is not
installed on the development machine.

The four hosted verifiers below expose HTTPS APIs callable from Workers and give 550 free
credits combined:

| Order | Provider | Free credits |
|---|---|---|
| 1 | Bouncer | 100 one-time — strongest independent catch-all accuracy |
| 2 | Emailable | 250 one-time |
| 3 | Kickbox | 100 one-time |
| 4 | ZeroBounce | 100 per month — kept last because it refills |

## Decision

Implement `EmailVerifier` adapters for all four and run them as an ordered chain:

- Each adapter maps its native result to `safe | risky | invalid | catch_all | unknown`.
- A **verdict** is final. Failover happens only when a provider is **unavailable**
  (retries exhausted on 429/5xx/timeout, auth failure, out of credits). The failing
  provider enters a cooldown recorded in `provider_health`.
- Credit discipline: confidence-ordered checks, domain catch-all short-circuit, per-address
  cache across leads and reruns, and a hard `VERIFICATION_CREDIT_BUDGET`.
- Order and enablement are configured with `VERIFIER_CHAIN=bouncer,emailable,kickbox,zerobounce`.

## Consequences

- No Reacher, no Docker dependency for verification; `docker-compose.yml` is only for local
  Postgres (optional — Neon branches work too).
- Results from different providers are not perfectly comparable; `verification_provider` is
  stored per candidate so results can be audited by source.
- Native response fields were checked against live answers (MARKEYE-74); out-of-credit
  answers were never seen and still follow the docs.
- Use one account per vendor; multiple free accounts usually violate terms of service.
