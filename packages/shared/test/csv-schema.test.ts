import { describe, expect, it } from "vitest";
import { CsvLeadRowSchema, CSV_COLUMNS } from "../src";

function row(overrides: Record<string, string> = {}): Record<string, string> {
  const base = Object.fromEntries(CSV_COLUMNS.map((c) => [c, ""]));
  return { ...base, lead_id: "L-1", full_name: "Jane Doe", ...overrides };
}

describe("CsvLeadRowSchema", () => {
  it("turns empty and whitespace-only strings into null", () => {
    const out = CsvLeadRowSchema.parse(row({ job_title: "   ", company_name: "" }));
    expect(out.job_title).toBeNull();
    expect(out.company_name).toBeNull();
  });

  it("trims text values", () => {
    expect(CsvLeadRowSchema.parse(row({ company_name: "  Acme CPA  " })).company_name).toBe(
      "Acme CPA",
    );
  });

  it("coerces counts and defaults empty counts to 0", () => {
    const out = CsvLeadRowSchema.parse(row({ prior_emails_sent: "3", prior_replies: "" }));
    expect(out.prior_emails_sent).toBe(3);
    expect(out.prior_replies).toBe(0);
  });

  it("rejects a non-integer count with a path to the field", () => {
    const res = CsvLeadRowSchema.safeParse(row({ prior_replies: "two" }));
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]?.path).toEqual(["prior_replies"]);
  });

  it("parses the CSV timestamp format as UTC", () => {
    const out = CsvLeadRowSchema.parse(row({ latest_sent_at: "2026-10-20 04:52:10" }));
    expect(out.latest_sent_at?.toISOString()).toBe("2026-10-20T04:52:10.000Z");
  });

  it("rejects unparseable timestamps", () => {
    expect(CsvLeadRowSchema.safeParse(row({ latest_reply_at: "yesterday" })).success).toBe(false);
  });

  it("parses True/False booleans and leaves empty as null", () => {
    expect(CsvLeadRowSchema.parse(row({ email_masked: "True" })).email_masked).toBe(true);
    expect(CsvLeadRowSchema.parse(row({ email_masked: "False" })).email_masked).toBe(false);
    expect(CsvLeadRowSchema.parse(row()).email_masked).toBeNull();
  });

  it("requires lead_id", () => {
    const res = CsvLeadRowSchema.safeParse(row({ lead_id: "  " }));
    expect(res.success).toBe(false);
    expect(res.error?.issues.some((i) => i.path[0] === "lead_id")).toBe(true);
  });

  it("requires full_name or both first and last name", () => {
    expect(CsvLeadRowSchema.safeParse(row({ full_name: "" })).success).toBe(false);
    expect(
      CsvLeadRowSchema.safeParse(row({ full_name: "", first_name: "Jane", last_name: "Doe" }))
        .success,
    ).toBe(true);
  });

  it("tolerates missing columns and ignores unknown ones", () => {
    const out = CsvLeadRowSchema.parse({ lead_id: "L-2", full_name: "A B", extra_column: "x" });
    expect(out.country).toBeNull();
    expect(out).not.toHaveProperty("extra_column");
  });
});
