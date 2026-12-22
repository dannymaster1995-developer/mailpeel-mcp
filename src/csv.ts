import { stripTerminalAndBidi } from "./sanitize.js";

export type CsvFormat = "raw" | "rows";

export interface BoundedCsvSuccess {
  readonly ok: true;
  readonly format: CsvFormat;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly raw: string;
  readonly returnedRows: number;
  readonly bytesReturned: number;
  readonly truncated: boolean;
  readonly truncationReason: "max_rows" | "max_bytes" | null;
}

export interface BoundedCsvFailure {
  readonly ok: false;
  readonly code: "RESPONSE_TOO_LARGE";
  readonly message: string;
}

export type BoundedCsvResult = BoundedCsvSuccess | BoundedCsvFailure;

export interface ReadBoundedCsvOptions {
  readonly maxBytes: number;
  readonly maxRows: number;
  readonly format: CsvFormat;
  readonly onLimit?: () => void;
}

function quoteCsvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function serializeCsvLine(cells: readonly string[]): string {
  return `${cells.map(quoteCsvCell).join(",")}\r\n`;
}

function sanitizeCell(cell: string): string {
  return stripTerminalAndBidi(cell, { preserveNewlinesAndTabs: true });
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Linear RFC 4180 streaming CSV parser (zero backtracking regex, zero disk writes, zero dynamic
 * object keys). Stops immediately when `maxRows` data rows or `maxBytes` UTF-8 bytes are reached,
 * discards any partial trailing record, and preserves OWASP leading `'` formula neutralization.
 */
export async function readBoundedCsv(
  response: Response,
  opts: ReadBoundedCsvOptions,
): Promise<BoundedCsvResult> {
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

  let inQuotes = false;
  let justClosedQuote = false;
  let pendingCR = false;
  let sawFirstChar = false;
  let fieldStarted = false;
  let currentField = "";
  let currentRow: string[] = [];

  let headers: string[] | null = null;
  const rows: string[][] = [];
  let rawLines: string[] = [];
  let outputBytes = 0;

  let totalRawBytes = 0;
  let hitByteLimit = false;
  let hitRowLimit = false;
  let headerTooLarge = false;
  let stopEarly = false;

  const commitRecord = (cells: string[]): void => {
    const sanitized = cells.map(sanitizeCell);
    if (headers === null) {
      if (opts.format === "raw") {
        const line = serializeCsvLine(sanitized);
        const lineBytes = utf8Bytes(line);
        if (lineBytes > opts.maxBytes) {
          headerTooLarge = true;
          stopEarly = true;
          return;
        }
        headers = sanitized;
        rawLines = [line];
        outputBytes = lineBytes;
      } else {
        const headerJsonBytes = utf8Bytes(JSON.stringify({ headers: sanitized, rows: [] }));
        if (headerJsonBytes > opts.maxBytes) {
          headerTooLarge = true;
          stopEarly = true;
          return;
        }
        headers = sanitized;
        outputBytes = headerJsonBytes;
      }
      return;
    }

    if (rows.length >= opts.maxRows) {
      hitRowLimit = true;
      stopEarly = true;
      return;
    }

    if (opts.format === "raw") {
      const line = serializeCsvLine(sanitized);
      const lineBytes = utf8Bytes(line);
      if (outputBytes + lineBytes > opts.maxBytes) {
        hitByteLimit = true;
        stopEarly = true;
        return;
      }
      rows.push(sanitized);
      rawLines.push(line);
      outputBytes += lineBytes;
    } else {
      const commaByte = rows.length > 0 ? 1 : 0;
      const rowJsonBytes = utf8Bytes(JSON.stringify(sanitized)) + commaByte;
      if (outputBytes + rowJsonBytes > opts.maxBytes) {
        hitByteLimit = true;
        stopEarly = true;
        return;
      }
      rows.push(sanitized);
      outputBytes += rowJsonBytes;
    }
  };

  const finishRow = (): void => {
    currentRow.push(currentField);
    const completed = currentRow;
    currentField = "";
    currentRow = [];
    fieldStarted = false;
    justClosedQuote = false;
    commitRecord(completed);
  };

  const processChar = (ch: string): void => {
    if (stopEarly) return;

    if (!sawFirstChar) {
      sawFirstChar = true;
      if (ch === "\uFEFF") {
        // Strip at most one leading UTF-8 BOM without mutating cell values.
        return;
      }
    }

    // Once `maxRows` data rows are collected, ignore trailing blank terminators;
    // any real character signals at least one more row exists.
    if (headers !== null && rows.length >= opts.maxRows && currentRow.length === 0 && !fieldStarted) {
      if (ch === "\r" || ch === "\n") return;
      hitRowLimit = true;
      stopEarly = true;
      return;
    }

    if (pendingCR) {
      pendingCR = false;
      if (ch === "\n") {
        if (inQuotes) {
          currentField += "\r\n";
        } else {
          finishRow();
        }
        return;
      }
      if (inQuotes) {
        currentField += "\r";
      } else {
        finishRow();
        if (stopEarly) return;
      }
    }

    if (inQuotes) {
      if (ch === '"') {
        inQuotes = false;
        justClosedQuote = true;
      } else if (ch === "\r") {
        pendingCR = true;
      } else {
        currentField += ch;
      }
      return;
    }

    if (justClosedQuote) {
      justClosedQuote = false;
      if (ch === '"') {
        // Escaped RFC 4180 double quote inside a quoted field.
        inQuotes = true;
        currentField += '"';
        return;
      }
      if (ch === ",") {
        currentRow.push(currentField);
        currentField = "";
        fieldStarted = true;
        return;
      }
      if (ch === "\r") {
        pendingCR = true;
        return;
      }
      if (ch === "\n") {
        finishRow();
        return;
      }
      currentField += ch;
      return;
    }

    if (ch === '"' && currentField.length === 0) {
      inQuotes = true;
      fieldStarted = true;
      return;
    }
    if (ch === ",") {
      currentRow.push(currentField);
      currentField = "";
      fieldStarted = true;
      return;
    }
    if (ch === "\r") {
      pendingCR = true;
      fieldStarted = true;
      return;
    }
    if (ch === "\n") {
      if (currentRow.length > 0 || fieldStarted) {
        finishRow();
      }
      return;
    }

    currentField += ch;
    fieldStarted = true;
  };

  const processText = (text: string): void => {
    for (let i = 0; i < text.length; i++) {
      processChar(text[i] ?? "");
      if (stopEarly) return;
    }
  };

  const reader = response.body?.getReader();
  if (reader !== undefined) {
    try {
      while (!stopEarly) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined || value.byteLength === 0) continue;

        const remaining = opts.maxBytes - totalRawBytes;
        if (value.byteLength > remaining) {
          // Decode only the slice within the byte cap, then cancel immediately.
          if (remaining > 0) {
            processText(decoder.decode(value.subarray(0, remaining), { stream: true }));
          }
          totalRawBytes += value.byteLength;
          if (!stopEarly) {
            hitByteLimit = true;
            stopEarly = true;
          }
          break;
        }

        totalRawBytes += value.byteLength;
        processText(decoder.decode(value, { stream: true }));
      }
    } finally {
      if (stopEarly) {
        await reader.cancel().catch(() => undefined);
        opts.onLimit?.();
      }
    }
  }

  if (headerTooLarge) {
    return {
      ok: false,
      code: "RESPONSE_TOO_LARGE",
      message: "CSV header exceeds the 64 KiB safety limit.",
    };
  }

  if (!stopEarly && !hitByteLimit) {
    const tail = decoder.decode();
    if (tail.length > 0) {
      processText(tail);
    }
    if (!stopEarly && pendingCR) {
      pendingCR = false;
      if (inQuotes) {
        currentField += "\r";
      } else {
        finishRow();
      }
    }
    if (!stopEarly && !inQuotes && (currentRow.length > 0 || fieldStarted)) {
      finishRow();
    }
  } else if (hitByteLimit && headers === null) {
    return {
      ok: false,
      code: "RESPONSE_TOO_LARGE",
      message: "CSV header exceeds the 64 KiB safety limit.",
    };
  }

  const finalHeaders = headers ?? [];
  const raw = opts.format === "raw" ? rawLines.join("") : "";
  const bytesReturned =
    opts.format === "raw"
      ? utf8Bytes(raw)
      : utf8Bytes(JSON.stringify({ headers: finalHeaders, rows }));
  const truncated = hitRowLimit || hitByteLimit;
  const truncationReason: "max_rows" | "max_bytes" | null = hitByteLimit
    ? "max_bytes"
    : hitRowLimit
      ? "max_rows"
      : null;

  return {
    ok: true,
    format: opts.format,
    headers: finalHeaders,
    rows,
    raw,
    returnedRows: rows.length,
    bytesReturned,
    truncated,
    truncationReason,
  };
}
