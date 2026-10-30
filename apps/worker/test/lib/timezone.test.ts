import { describe, expect, it } from "vitest";
import { isSendDay, isWeekday, windowFor, zonedParts, zonedToUtc } from "../../src/lib/timezone";

const NY = "America/New_York";
const at = (iso: string) => Date.parse(iso);

describe("zonedToUtc", () => {
  it("handles the end of US daylight time on 2026-11-01", () => {
    expect(new Date(zonedToUtc("2026-10-30", 9 * 60, NY)).toISOString()).toBe(
      "2026-10-30T13:00:00.000Z",
    );
    expect(new Date(zonedToUtc("2026-11-02", 9 * 60, NY)).toISOString()).toBe(
      "2026-11-02T14:00:00.000Z",
    );
  });

  it("round-trips through zonedParts in several zones", () => {
    for (const tz of [NY, "America/Los_Angeles", "Asia/Kolkata", "UTC"]) {
      const ms = zonedToUtc("2026-11-04", 13 * 60 + 15, tz);
      expect(zonedParts(ms, tz)).toMatchObject({ date: "2026-11-04", minutes: 13 * 60 + 15 });
    }
  });

  it("maps a wall time skipped by spring forward to a real instant", () => {
    const ms = zonedToUtc("2026-03-08", 2 * 60 + 30, NY);
    expect(zonedParts(ms, NY).date).toBe("2026-03-08");
    expect(zonedParts(ms, NY).minutes).toBe(3 * 60 + 30);
  });
});

describe("zonedParts", () => {
  it("returns the local date, weekday and minutes", () => {
    expect(zonedParts(at("2026-10-30T13:05:00Z"), NY)).toEqual({
      date: "2026-10-30",
      weekday: 5,
      minutes: 9 * 60 + 5,
    });
    expect(zonedParts(at("2026-11-01T03:30:00Z"), NY)).toEqual({
      date: "2026-10-31",
      weekday: 6,
      minutes: 23 * 60 + 30,
    });
    expect(zonedParts(at("2026-11-02T04:00:00Z"), NY).minutes).toBe(23 * 60);
  });
});

describe("windowFor", () => {
  it("gives the local window of the day as UTC instants", () => {
    const w = windowFor(at("2026-11-02T12:00:00Z"), { startMinutes: 540, endMinutes: 780 }, NY);
    expect(w).toEqual({
      date: "2026-11-02",
      startMs: at("2026-11-02T14:00:00Z"),
      endMs: at("2026-11-02T18:00:00Z"),
    });
  });
});

describe("isWeekday", () => {
  it("uses the local day, not the UTC day", () => {
    expect(isWeekday(at("2026-10-31T02:00:00Z"), NY)).toBe(true);
    expect(isWeekday(at("2026-10-31T14:00:00Z"), NY)).toBe(false);
    expect(isWeekday(at("2026-11-01T14:00:00Z"), NY)).toBe(false);
    expect(isWeekday(at("2026-11-02T14:00:00Z"), NY)).toBe(true);
  });
});

describe("isSendDay", () => {
  it("skips Saturday and Sunday unless weekends are on", () => {
    const saturday = at("2026-10-31T14:00:00Z");
    const sunday = at("2026-11-01T14:00:00Z");
    expect(isSendDay(saturday, NY, false)).toBe(false);
    expect(isSendDay(sunday, NY, false)).toBe(false);
    expect(isSendDay(saturday, NY, true)).toBe(true);
    expect(isSendDay(sunday, NY, true)).toBe(true);
    expect(isSendDay(at("2026-11-02T14:00:00Z"), NY, false)).toBe(true);
  });
});
