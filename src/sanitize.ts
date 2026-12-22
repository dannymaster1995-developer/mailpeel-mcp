const BIDI_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const UNICODE_TAGS_RE = /[\u{e0000}-\u{e007f}]/gu;
const CONTROL_ALL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const CONTROL_KEEP_NT_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const BARE_CR_RE = /\r(?!\n)/g;
const LINE_WS_CONTROL_RE = /[\r\n\t]+/g;

const FULL_TOKEN_RE = /mp_live_[a-z0-9]{8}_[A-Za-z0-9_-]{43}/g;
const PARTIAL_TOKEN_RE = /mp_live_[^\s"'`<>),;\]]+/g;
const BEARER_RE = /\bBearer\s+[^\s"'`<>),;\]]+/gi;
const AUTH_HEADER_RE = /\bAuthorization\s*[:=]\s*(?!Bearer\s+\[REDACTED\])[^\r\n,;]+/gi;
const URL_QUERY_RE = /(https?:\/\/[^\s"'`<>?#]+)\?[^\s"'`<>#]+/gi;

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export const MAX_ERROR_MESSAGE_CODE_POINTS = 256;
export const MAX_LOG_MESSAGE_CODE_POINTS = 512;
const MAX_SANITIZE_DEPTH = 32;

export interface StripOptions {
  /** Collapse CR/LF/TAB to spaces and trim (for metadata, error messages, and stderr). */
  singleLine?: boolean;
  /** Keep `\n`, `\t`, and CRLF `\r\n` while removing bare `\r` and other C0/C1 controls. */
  preserveNewlinesAndTabs?: boolean;
}

/**
 * Single-pass O(n) ANSI escape sequence stripper (zero regex backtracking):
 * handles OSC (`ESC ] ... BEL|ST`), DCS/SOS/PM/APC (`ESC P|X|^|_ ... ST`),
 * 7-bit/8-bit CSI (`ESC [` / `0x9B`), and 2-char ESC sequences (`ESC @.._`).
 */
function stripAnsiSequences(text: string): string {
  if (text.indexOf("\u001b") === -1 && text.indexOf("\u009b") === -1) {
    return text;
  }

  const len = text.length;
  let out = "";
  let keepStart = 0;
  let noDcsTerminator = false;

  let i = 0;
  while (i < len) {
    const code = text.charCodeAt(i);

    // 8-bit CSI (0x9B)
    if (code === 0x9b) {
      let j = i + 1;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c >= 0x30 && c <= 0x3f) j++;
        else break;
      }
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c >= 0x20 && c <= 0x2f) j++;
        else break;
      }
      if (j < len) {
        const finalByte = text.charCodeAt(j);
        if (finalByte >= 0x40 && finalByte <= 0x7e) {
          out += text.slice(keepStart, i);
          i = j + 1;
          keepStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    if (code !== 0x1b) {
      i++;
      continue;
    }

    const next = i + 1 < len ? text.charCodeAt(i + 1) : -1;

    // 7-bit CSI: ESC [ params intermediates final
    if (next === 0x5b) {
      let j = i + 2;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c >= 0x30 && c <= 0x3f) j++;
        else break;
      }
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c >= 0x20 && c <= 0x2f) j++;
        else break;
      }
      if (j < len) {
        const finalByte = text.charCodeAt(j);
        if (finalByte >= 0x40 && finalByte <= 0x7e) {
          out += text.slice(keepStart, i);
          i = j + 1;
          keepStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    // OSC: ESC ] ... (BEL | ESC \), stopping at any stray ESC to preserve O(n) semantics.
    if (next === 0x5d) {
      let j = i + 2;
      let end = -1;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c === 0x07) {
          end = j + 1;
          break;
        }
        if (c === 0x1b) {
          if (j + 1 < len && text.charCodeAt(j + 1) === 0x5c) {
            end = j + 2;
          }
          break;
        }
        j++;
      }
      out += text.slice(keepStart, i);
      i = end !== -1 ? end : i + 2;
      keepStart = i;
      continue;
    }

    // DCS / SOS / PM / APC: ESC (P | X | ^ | _) ... (ESC \ | 0x9C)
    if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
      if (!noDcsTerminator) {
        let j = i + 2;
        let end = -1;
        while (j < len) {
          const c = text.charCodeAt(j);
          if (c === 0x9c) {
            end = j + 1;
            break;
          }
          if (c === 0x1b && j + 1 < len && text.charCodeAt(j + 1) === 0x5c) {
            end = j + 2;
            break;
          }
          j++;
        }
        if (end !== -1) {
          out += text.slice(keepStart, i);
          i = end;
          keepStart = i;
          continue;
        }
        noDcsTerminator = true;
      }
      // Drop the unclosed 2-char introducer without scanning again (strictly O(n)).
      out += text.slice(keepStart, i);
      i += 2;
      keepStart = i;
      continue;
    }

    // Other 2-char ESC sequences: ESC @..Z, ESC \, ESC _
    if (next >= 0x40 && next <= 0x5f) {
      out += text.slice(keepStart, i);
      i += 2;
      keepStart = i;
      continue;
    }

    i++;
  }

  return out + text.slice(keepStart);
}

/**
 * Remove ANSI escape sequences (OSC, DCS/SOS/PM/APC, 7/8-bit CSI, 2-char ESC), Unicode BiDi
 * marks/overrides/isolates, Unicode Tag characters, and C0/C1 control characters.
 */
export function stripTerminalAndBidi(text: string, options: StripOptions = {}): string {
  let out = stripAnsiSequences(text)
    .replace(BIDI_RE, "")
    .replace(UNICODE_TAGS_RE, "");

  if (options.singleLine) {
    out = out
      .replace(LINE_WS_CONTROL_RE, " ")
      .replace(CONTROL_ALL_RE, "")
      .replace(/ {2,}/g, " ")
      .trim();
  } else if (options.preserveNewlinesAndTabs) {
    out = out.replace(BARE_CR_RE, "").replace(CONTROL_KEEP_NT_RE, "");
  } else {
    out = out.replace(CONTROL_ALL_RE, "");
  }
  return out;
}

/**
 * Redact MailPeel API keys, Bearer tokens, Authorization header values, and URL query strings.
 */
export function scrubSecrets(text: string): string {
  return text
    .replace(FULL_TOKEN_RE, "[REDACTED]")
    .replace(PARTIAL_TOKEN_RE, "[REDACTED]")
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(AUTH_HEADER_RE, "Authorization: [REDACTED]")
    .replace(URL_QUERY_RE, "$1?[REDACTED]");
}

/** Truncate to at most `maxCodePoints` Unicode code points without splitting surrogate pairs. */
export function truncateCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  let count = 0;
  let end = 0;
  for (const ch of text) {
    if (count >= maxCodePoints) break;
    end += ch.length;
    count++;
  }
  return count < maxCodePoints ? text : text.slice(0, end);
}

/** Accept only clean server request identifiers matching `[A-Za-z0-9._-]{1,128}`. */
export function sanitizeRequestId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  return REQUEST_ID_RE.test(raw) ? raw : null;
}

/** Sanitize untrusted error messages (strip ANSI/BiDi first so tokens cannot be split). */
export function sanitizeErrorMessage(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = truncateCodePoints(
    scrubSecrets(stripTerminalAndBidi(raw, { singleLine: true })),
    MAX_ERROR_MESSAGE_CODE_POINTS,
  );
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Sanitize a single-line diagnostic string before writing to `stderr`. */
export function sanitizeLogMessage(raw: string): string {
  return truncateCodePoints(
    scrubSecrets(stripTerminalAndBidi(raw, { singleLine: true })),
    MAX_LOG_MESSAGE_CODE_POINTS,
  );
}

/**
 * Recursively strip ANSI/control/BiDi/Unicode Tags from parsed JSON string values and keys while
 * preserving numbers, booleans, null, and array structure. Uses null-prototype objects so keys like
 * `__proto__` cannot mutate prototypes.
 */
export function sanitizeParsedValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH) return null;
  if (typeof value === "string") {
    return stripTerminalAndBidi(value, { preserveNewlinesAndTabs: true });
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeParsedValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
      const safeKey = stripTerminalAndBidi(key, { preserveNewlinesAndTabs: true });
      out[safeKey] = sanitizeParsedValue(entry, depth + 1);
    }
    return out;
  }
  return null;
}
