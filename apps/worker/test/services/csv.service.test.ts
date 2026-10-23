import { CSV_COLUMNS } from "@hygiene/shared";
import { describe, expect, it } from "vitest";
import { CsvParseError, parseCsv, parseLeadCsv } from "../../src/services/csv.service";

const header = CSV_COLUMNS.join(",");
function line(values: Partial<Record<(typeof CSV_COLUMNS)[number], string>>): string {
  return CSV_COLUMNS.map((c) => values[c] ?? "").join(",");
}

describe("parseCsv", () => {
  it("handles quoted commas, escaped quotes and embedded newlines", () => {
    const { header: h, records } = parseCsv('a,b,c\n"x, y","say ""hi""","line1\nline2"\n');
    expect(h).toEqual(["a", "b", "c"]);
    expect(records).toEqual([{ rowNumber: 2, fields: ["x, y", 'say "hi"', "line1\nline2"] }]);
  });

  it("strips a UTF-8 BOM and accepts CRLF", () => {
    const { header: h, records } = parseCsv("\uFEFFa,b\r\n1,2\r\n3,4");
    expect(h).toEqual(["a", "b"]);
    expect(records.map((r) => r.fields)).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  it("keeps empty fields and skips blank lines", () => {
    const { records } = parseCsv("a,b,c\n1,,3\n\n,,\n");
    expect(records.map((r) => r.fields)).toEqual([
      ["1", "", "3"],
      ["", "", ""],
    ]);
  });

  it("numbers rows like a spreadsheet (header = row 1)", () => {
    expect(parseCsv("a\n1\n2").records.map((r) => r.rowNumber)).toEqual([2, 3]);
  });

  it("rejects an unterminated quote", () => {
    expect(() => parseCsv('a,b\n"open,2\n')).toThrow(CsvParseError);
  });

  it("rejects a stray quote inside an unquoted field", () => {
    expect(() => parseCsv('a\nab"c\n')).toThrow(/Unexpected quote/);
  });

  it("rejects empty input", () => {
    expect(() => parseCsv("")).toThrow(/empty/);
  });
});

describe("parseLeadCsv", () => {
  const good = line({
    lead_id: "L-1",
    full_name: "Jane Doe",
    email_raw: "j****@acme.com",
    linkedin_url: "https://www.linkedin.com/in/janedoe",
  });

  it("validates rows and returns typed values", () => {
    const out = parseLeadCsv(`${header}\n${good}\n`);
    expect(out.totalRows).toBe(1);
    expect(out.invalid).toEqual([]);
    expect(out.valid[0]?.row).toMatchObject({
      lead_id: "L-1",
      full_name: "Jane Doe",
      prior_replies: 0,
    });
  });

  it("reports invalid rows with row number and field path without stopping", () => {
    const bad = line({ lead_id: "", full_name: "No Id" });
    const badCount = line({ lead_id: "L-3", full_name: "X Y", prior_replies: "many" });
    const out = parseLeadCsv(`${header}\n${good}\n${bad}\n${badCount}\n`);
    expect(out.valid).toHaveLength(1);
    expect(out.invalid.map((i) => i.row_number)).toEqual([3, 4]);
    expect(out.invalid[0]?.issues[0]?.path).toEqual(["lead_id"]);
    expect(out.invalid[1]?.issues[0]?.path).toEqual(["prior_replies"]);
  });

  it("reports rows with the wrong number of columns", () => {
    const out = parseLeadCsv(`${header}\nL-1,only-two\n`);
    expect(out.invalid[0]?.issues[0]?.message).toMatch(/Expected 31 columns, found 2/);
  });

  it("fails fast when a required column is missing", () => {
    expect(() => parseLeadCsv("lead_id,full_name\nL-1,Jane\n")).toThrow(/email_raw, linkedin_url/);
  });

  it("fails fast on duplicate column names", () => {
    expect(() => parseLeadCsv(`${header},lead_id\n`)).toThrow(/Duplicate column/);
  });

  it("accepts columns in any order and ignores extras", () => {
    const out = parseLeadCsv("extra,linkedin_url,email_raw,full_name,lead_id\nx,,,Jane Doe,L-9\n");
    expect(out.valid[0]?.row.lead_id).toBe("L-9");
  });

  it("applies a row limit", () => {
    const rows = [1, 2, 3].map((i) => line({ lead_id: `L-${i}`, full_name: "A B" }));
    expect(parseLeadCsv(`${header}\n${rows.join("\n")}`, { limit: 2 }).totalRows).toBe(2);
  });
});
