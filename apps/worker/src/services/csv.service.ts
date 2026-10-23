/**
 * CSV parsing + row validation (MARKEYE-45). RFC 4180: quoted fields, `""` escapes,
 * embedded commas/newlines, CRLF or LF, optional UTF-8 BOM. Pure — no I/O.
 *
 * Row numbers follow spreadsheet convention: the header is row 1, first data row is 2.
 */
import {
  CsvLeadRowSchema,
  REQUIRED_CSV_COLUMNS,
  type CsvLeadRow,
  type InvalidRow,
} from "@hygiene/shared";

export class CsvParseError extends Error {
  override readonly name = "CsvParseError";
}

export interface RawCsv {
  header: string[];
  /** Data records with their spreadsheet row number. */
  records: { rowNumber: number; fields: string[] }[];
}

/** Splits CSV text into records. Throws CsvParseError only for unrecoverable syntax. */
export function parseCsv(text: string): RawCsv {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: { line: number; fields: string[] }[] = [];
  let field = "";
  let fields: string[] = [];
  let inQuotes = false;
  let line = 1;
  let recordStartLine = 1;
  let fieldStarted = false;

  const endField = () => {
    fields.push(field);
    field = "";
    fieldStarted = false;
  };
  const endRecord = () => {
    endField();
    // Skip fully blank lines (a single empty field).
    if (!(fields.length === 1 && fields[0] === "")) records.push({ line: recordStartLine, fields });
    fields = [];
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (fieldStarted && field.trim() !== "") {
        throw new CsvParseError(`Unexpected quote inside an unquoted field on line ${line}`);
      }
      field = "";
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === ",") {
      endField();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      endRecord();
      line++;
      recordStartLine = line;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (inQuotes)
    throw new CsvParseError(`Unterminated quoted field starting on line ${recordStartLine}`);
  if (field !== "" || fields.length > 0) endRecord();

  const [head, ...rest] = records;
  if (!head) throw new CsvParseError("CSV is empty");
  const header = head.fields.map((h) => h.trim());
  return { header, records: rest.map((r, idx) => ({ rowNumber: idx + 2, fields: r.fields })) };
}

export interface ValidatedCsv {
  totalRows: number;
  valid: { rowNumber: number; row: CsvLeadRow }[];
  invalid: InvalidRow[];
}

/** Parses and validates every row with CsvLeadRowSchema. Invalid rows are reported, not thrown. */
export function parseLeadCsv(text: string, options: { limit?: number } = {}): ValidatedCsv {
  const { header, records } = parseCsv(text);

  const missing = REQUIRED_CSV_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) throw new CsvParseError(`Missing required column(s): ${missing.join(", ")}`);
  const dupes = header.filter((h, i) => h !== "" && header.indexOf(h) !== i);
  if (dupes.length)
    throw new CsvParseError(`Duplicate column(s): ${[...new Set(dupes)].join(", ")}`);

  const selected = options.limit === undefined ? records : records.slice(0, options.limit);
  const valid: ValidatedCsv["valid"] = [];
  const invalid: InvalidRow[] = [];

  for (const { rowNumber, fields } of selected) {
    if (fields.length !== header.length) {
      invalid.push({
        row_number: rowNumber,
        issues: [
          { path: [], message: `Expected ${header.length} columns, found ${fields.length}` },
        ],
      });
      continue;
    }
    const obj = Object.fromEntries(header.map((h, i) => [h, fields[i] ?? ""]));
    const parsed = CsvLeadRowSchema.safeParse(obj);
    if (parsed.success) valid.push({ rowNumber, row: parsed.data });
    else {
      invalid.push({
        row_number: rowNumber,
        issues: parsed.error.issues.map((iss) => ({
          path: iss.path.filter((p): p is string | number => typeof p !== "symbol"),
          message: iss.message,
        })),
      });
    }
  }
  return { totalRows: selected.length, valid, invalid };
}
