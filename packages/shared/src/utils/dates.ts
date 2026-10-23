/**
 * Parses CSV timestamps such as `2026-10-20 04:52:10` or ISO 8601. Values without an
 * explicit offset are treated as UTC so results don't depend on the machine's time zone.
 * Returns null for anything unparseable.
 */
export function parseCsvTimestamp(value: string): Date | null {
  const v = value.trim();
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      v,
    );
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00", ms = "0", zone] = m;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms.padEnd(3, "0")}${normalizeZone(zone)}`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  // Reject rollovers such as 2026-02-31 → 2026-03-03.
  if (date.toISOString().slice(0, 10) !== `${y}-${mo}-${d}` && !zone) return null;
  return date;
}

function normalizeZone(zone: string | undefined): string {
  if (!zone || zone === "Z") return "Z";
  return zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
}
