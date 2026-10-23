import { describe, expect, it } from "vitest";
import {
  isMaskedLocalPart,
  isRoleAddress,
  maskEmailForLog,
  parseCsvTimestamp,
  parseEmail,
} from "../src";

describe("parseEmail", () => {
  it("lowercases and splits on the last @", () => {
    expect(parseEmail(" Jane.Doe@Acme.COM ")).toEqual({ local: "jane.doe", domain: "acme.com" });
  });

  it.each(["", "jane", "@acme.com", "jane@", "jane@acme", "ja ne@acme.com"])("rejects %j", (v) => {
    expect(parseEmail(v)).toBeNull();
  });
});

describe("isMaskedLocalPart", () => {
  it.each(["j****", "a*", "7***"])("detects %j as masked", (v) => {
    expect(isMaskedLocalPart(v)).toBe(true);
  });

  it.each(["jane", "j", "****", "ja***", "j***n"])("does not treat %j as masked", (v) => {
    expect(isMaskedLocalPart(v)).toBe(false);
  });
});

describe("isRoleAddress", () => {
  it.each(["info@acme.com", "Hello@acme.com", "support+leads@acme.com"])("flags %j", (v) => {
    expect(isRoleAddress(v)).toBe(true);
  });

  it.each(["jane@acme.com", "information.jane@acme.com", "not-an-email"])(
    "does not flag %j",
    (v) => {
      expect(isRoleAddress(v)).toBe(false);
    },
  );
});

describe("maskEmailForLog", () => {
  it("keeps only the first character and the domain", () => {
    expect(maskEmailForLog("jane.doe@acme.com")).toBe("j***@acme.com");
  });

  it("never echoes input that isn't an email", () => {
    expect(maskEmailForLog("secret-value")).toBe("***");
  });
});

describe("parseCsvTimestamp", () => {
  it("treats zone-less values as UTC", () => {
    expect(parseCsvTimestamp("2026-10-20 04:52:10")?.toISOString()).toBe(
      "2026-10-20T04:52:10.000Z",
    );
  });

  it("accepts dates without time and ISO with offsets", () => {
    expect(parseCsvTimestamp("2026-01-05")?.toISOString()).toBe("2026-01-05T00:00:00.000Z");
    expect(parseCsvTimestamp("2026-01-05T10:00:00+05:30")?.toISOString()).toBe(
      "2026-01-05T04:30:00.000Z",
    );
  });

  it.each(["2026-02-31", "20/10/2026", "not a date", ""])("rejects %j", (v) => {
    expect(parseCsvTimestamp(v)).toBeNull();
  });
});
