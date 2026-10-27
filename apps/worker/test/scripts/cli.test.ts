import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAirtableRows, loadDevVars, parseRows } from "../../scripts/lib/cli";

describe("parseRows", () => {
  it("accepts commas, spaces and ranges", () => {
    expect(parseRows("5,26-28 30", 50)).toEqual([5, 26, 27, 28, 30]);
  });

  it("stops early on a huge range instead of expanding it", () => {
    expect(() => parseRows("1-100000000", 50)).toThrow("at most 50 rows");
    expect(() => parseRows("3-1", 50)).toThrow("not a valid range");
    expect(() => parseRows(undefined, 50)).toThrow("--rows is required");
  });
});

describe("loadDevVars", () => {
  let dir = "";
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes surrounding quotes and skips comments", () => {
    dir = mkdtempSync(join(tmpdir(), "devvars-"));
    const file = join(dir, ".dev.vars");
    writeFileSync(file, "# c\nA=\"x,y\"\nB='z'\nC=plain\nbad line\n");
    expect(loadDevVars(file)).toEqual({ A: "x,y", B: "z", C: "plain" });
  });
});

describe("fetchAirtableRows", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("follows offsets past the first 100 rows and uses the table name", async () => {
    const page = (n: number, offset?: string) =>
      new Response(
        JSON.stringify({
          records: Array.from({ length: n }, (_, i) => ({ fields: { i } })),
          ...(offset ? { offset } : {}),
        }),
      );
    const f = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(100, "next"))
      .mockResolvedValueOnce(page(20));
    vi.stubGlobal("fetch", f);
    const rows = await fetchAirtableRows({ token: "t", baseId: "appX", table: "My Leads" }, 110);
    expect(rows).toHaveLength(120);
    expect(f.mock.calls[0]?.[0]).toContain("/appX/My%20Leads?");
    expect(f.mock.calls[1]?.[0]).toContain("offset=next");
  });
});
