import type { Response } from "express";

/**
 * CSV export safety helpers.
 *
 * - Text cells are protected against spreadsheet formula injection by prefixing
 *   a single quote when the cell starts with (or whitespace-precedes) = + - @,
 *   tab, or carriage return/newline.
 * - Cells are RFC 4180 quoted when they contain commas, quotes, newlines, or
 *   leading/trailing whitespace; embedded quotes are doubled.
 * - NUL bytes and overly long cells are neutralized/bounded so exports stay
 *   predictable and safe to open.
 */
const FORMULA_TRIGGER = /^[\s]*[=+\-@\t\r\n]/;
const MAX_CELL_LENGTH = 500;

export function sanitizeCsvCell(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) {
    text = "";
  } else if (typeof value === "number") {
    text = Number.isFinite(value) ? String(value) : "";
  } else if (typeof value === "boolean") {
    text = value ? "true" : "false";
  } else if (value instanceof Date) {
    text = value.toISOString();
  } else {
    text = String(value);
  }

  // Strip NUL bytes and normalize newlines so each logical row stays bounded.
  text = text.split("\u0000").join("").replace(/\r\n?/g, "\n");
  if (text.length > MAX_CELL_LENGTH) text = text.slice(0, MAX_CELL_LENGTH);
  if (FORMULA_TRIGGER.test(text)) text = `'${text}`;
  return text;
}

function quoteCsvCell(text: string): string {
  if (/[",\n]/.test(text) || /^\s|\s$/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function toCsv(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<unknown>>): string {
  const lines = [headers.map((header) => quoteCsvCell(sanitizeCsvCell(header))).join(",")];
  for (const row of rows) {
    lines.push(row.map((cell) => quoteCsvCell(sanitizeCsvCell(cell))).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** Formats integer cents as a plain decimal USD amount for CSV numeric cells. */
export function centsToCsvAmount(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0;
  return (safe / 100).toFixed(2);
}

export interface ExportFilenameRange {
  fromKey: string | null;
  toKey: string | null;
}

/** Filename is built only from fixed identifiers and validated date keys. */
export function buildExportFilename(prefix: string, range: ExportFilenameRange): string {
  const safePrefix = prefix.replace(/[^a-z0-9-]/g, "");
  if (range.fromKey && range.toKey) return `pixelmart-${safePrefix}-${range.fromKey}_${range.toKey}.csv`;
  if (range.fromKey) return `pixelmart-${safePrefix}-from-${range.fromKey}.csv`;
  if (range.toKey) return `pixelmart-${safePrefix}-to-${range.toKey}.csv`;
  return `pixelmart-${safePrefix}-all-time.csv`;
}

export function sendCsv(
  res: Response,
  options: { filename: string; csv: string; rowCount: number; rowLimit: number },
): void {
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${options.filename}"`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Export-Row-Count", String(options.rowCount));
  res.setHeader("X-Export-Row-Limit", String(options.rowLimit));
  res.send(options.csv);
}
