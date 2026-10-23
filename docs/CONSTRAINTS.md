# Constraints — Quality Bar

This is a contract. Changing a threshold requires an explicit decision recorded here with a
date and reason; an agent may not lower it to get to green.

| Dimension | Bar | Enforced by |
|---|---|---|
| Type safety | `strict: true`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` | `pnpm typecheck` in CI |
| Suppressions | No `@ts-ignore`, `@ts-nocheck`, `as any`, or `eslint-disable` without an inline reason and a linked issue | ESLint rule + review |
| External data | Every external input/output parsed with Zod at the boundary (CSV rows, API bodies, provider responses, env) | Review; `env.ts` fails fast on boot |
| Tests | All required unit areas (spec §9.1) covered; no `.skip`/`.only` committed | Vitest in CI; lint rule `no-focused-tests`/`no-disabled-tests` |
| Coverage | Agents + `packages/shared`: ≥ 90 % lines, ≥ 85 % branches. Services: ≥ 70 % lines | `vitest --coverage` thresholds in config |
| Assertions | Tests assert observable behavior (outputs, persisted rows, emitted events), not private internals | Review |
| Idempotency | Running the 10-lead sample twice produces identical output and no duplicate rows | Integration test `rerun.idempotency.test.ts` |
| Secrets | Never in code, git, logs, or stored request payloads | `.gitignore`, logger redaction test, gitleaks in CI |
| PII in logs | Email local parts masked; no raw provider payloads in logs | Logger unit test |
| Paid API safety | Default `RUN_MODE=dry_run`; live mode needs explicit env; verification budget hard stop | Env schema default + unit test |
| No sending | No SMTP/email-sending dependency or code path | Review; dependency allowlist |
| Stubs | No `throw new Error("not implemented")` in merged code; unknown provider shapes are `TODO(confirm-schema)` with lenient parsing, not stubs | Review |

## Change log

- 2026-10-23 — Initial bar set.
