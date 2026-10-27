import { describe, expect, it } from "vitest";
import { screen } from "../../scripts/screen-tool";

const now = new Date("2026-10-27T00:00:00Z");
const repo = (over: Record<string, unknown> = {}) => ({
  full_name: "example/tool",
  archived: false,
  pushed_at: "2026-09-01T00:00:00Z",
  language: "TypeScript",
  stargazers_count: 10,
  license: { spdx_id: "MIT" },
  ...over,
});

describe("screen", () => {
  it("passes a maintained MIT TypeScript repo", () => {
    const r = screen(repo(), now);
    expect([r.license.ok, r.maintained.ok, r.language.ok]).toEqual([true, true, true]);
  });

  it("rejects GPL, no license, archived, stale and non-JS code", () => {
    expect(screen(repo({ license: { spdx_id: "GPL-3.0" } }), now).license.ok).toBe(false);
    expect(screen(repo({ license: null }), now).license).toEqual({ ok: false, value: "none" });
    expect(screen(repo({ archived: true }), now).maintained.ok).toBe(false);
    expect(screen(repo({ pushed_at: "2025-01-01T00:00:00Z" }), now).maintained.ok).toBe(false);
    expect(screen(repo({ language: "Go" }), now).language.ok).toBe(false);
  });

  it("ignores the language when only data is vendored or the rules are ported", () => {
    expect(screen(repo({ language: "Python" }), now, "data").language.ok).toBe(true);
    expect(screen(repo({ language: "Python" }), now, "port").language.ok).toBe(true);
    expect(screen(repo({ language: "Python", license: null }), now, "port").license.ok).toBe(false);
  });

  it("fails code use when GitHub detects no language, but passes data use", () => {
    expect(screen(repo({ language: null }), now).language).toEqual({
      ok: false,
      value: "not detected",
    });
    expect(screen(repo({ language: null }), now, "data").language.ok).toBe(true);
  });
});
