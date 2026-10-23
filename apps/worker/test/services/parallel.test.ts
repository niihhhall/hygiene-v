import { describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../../src/db/memory-repository";
import { noopLogger } from "../../src/lib/logger";
import { researchEmail, researchTaskInput } from "../../src/services/parallel.service";
import type { CallContext } from "../../src/services/provider-client";
import { FakeClock } from "../helpers/fake-clock";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cfg = { apiKey: "test-only-fake-credential-123" };
const person = {
  fullName: "Jane Doe",
  companyName: "Acme CFO Partners",
  companyDomain: "acme.com",
  linkedinUrl: "https://www.linkedin.com/in/janedoe",
  emailDomain: "acme.com",
  emailFirstInitial: "j",
};
const ctx = (f: typeof fetch, repo = new MemoryRepository()): CallContext => ({
  repo,
  logger: noopLogger,
  mode: "live",
  fetch: f,
  clock: new FakeClock(),
  retry: { maxAttempts: 1 },
});

const result = (emails: unknown[]) => ({
  run: { run_id: "trun_1", status: "completed" },
  output: { type: "json", content: { emails }, basis: [] },
});

describe("researchEmail", () => {
  it("creates a run, waits for the result, and returns pending parallel candidates", async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() =>
        Promise.resolve(json(200, { run_id: "trun_1", status: "queued" })),
      )
      .mockImplementationOnce(() =>
        Promise.resolve(
          json(
            200,
            result([
              { email: "Jane@Acme.com", confidence: "high", source_url: "https://acme.com/team" },
              { email: "jane@acme.com", confidence: "low", source_url: "x" },
              { email: "info@acme.com", confidence: "medium", source_url: "y" },
              { email: "not an email", confidence: "high", source_url: "z" },
            ]),
          ),
        ),
      );
    const out = await researchEmail(person, cfg, ctx(f));
    expect(out).toEqual({
      kind: "candidates",
      runId: "trun_1",
      raw: expect.anything() as unknown,
      candidates: [
        {
          candidateEmail: "jane@acme.com",
          pattern: null,
          source: "parallel",
          confidenceScore: 75,
          isRoleAddress: false,
        },
        {
          candidateEmail: "info@acme.com",
          pattern: null,
          source: "parallel",
          confidenceScore: 50,
          isRoleAddress: true,
        },
      ],
    });
    const [createUrl, createInit] = f.mock.calls[0]!;
    expect(createUrl).toBe("https://api.parallel.ai/v1/tasks/runs");
    expect((createInit?.headers as Record<string, string>)["x-api-key"]).toBe(cfg.apiKey);
    const body = JSON.parse(createInit?.body as string) as {
      processor: string;
      task_spec: { output_schema: { type: string } };
    };
    expect(body.processor).toBe("base");
    expect(body.task_spec.output_schema.type).toBe("json");
    expect(f.mock.calls[1]?.[0]).toBe("https://api.parallel.ai/v1/tasks/runs/trun_1/result");
  });

  it("reuses a cached run instead of paying for the same research twice", async () => {
    const repo = new MemoryRepository();
    const f = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => Promise.resolve(json(200, { run_id: "trun_1" })))
      .mockImplementationOnce(() => Promise.resolve(json(200, result([]))));
    await researchEmail(person, cfg, ctx(f, repo));
    await researchEmail(person, cfg, ctx(f, repo));
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("reports failures without throwing", async () => {
    const f = vi.fn<typeof fetch>(() => Promise.resolve(json(401, { error: "bad key" })));
    expect(await researchEmail(person, cfg, ctx(f))).toMatchObject({
      kind: "failed",
      reason: "HTTP 401",
    });
    const g = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => Promise.resolve(json(200, { run_id: "trun_2" })))
      .mockImplementationOnce(() => Promise.resolve(json(200, { run: { status: "failed" } })));
    expect(await researchEmail(person, cfg, ctx(g))).toMatchObject({
      kind: "failed",
      reason: "result had no emails array",
    });
  });

  it("tells the researcher not to guess addresses and includes the known initial and domain", () => {
    const text = researchTaskInput(person);
    expect(text).toContain("do not construct or guess");
    expect(text).toContain('domain acme.com and to start with the letter "j"');
  });
});
