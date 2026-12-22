import {
  MAX_CSV_BYTES,
  MAX_ERROR_BYTES,
  MAX_JSON_BYTES,
  MAX_LIST_EMAILS_BYTES,
  type MailPeelConfig,
} from "./config.js";
import { readBoundedCsv, type CsvFormat } from "./csv.js";
import { buildErrorResult, buildSuccessResult, type McpToolResult, type TrustBoundary } from "./framing.js";
import { sanitizeErrorMessage, sanitizeParsedValue, sanitizeRequestId } from "./sanitize.js";

const FORBIDDEN_ERROR_CODES: ReadonlySet<string> = new Set([
  "ACCOUNT_SUSPENDED",
  "API_KEY_PLAN_LIMIT",
  "INSUFFICIENT_SCOPE",
]);

const RETRY_AFTER_DIGITS_RE = /^\d+$/;
const MAX_RETRY_AFTER_SECONDS = 86_400;

export interface MailPeelClientOptions {
  readonly fetchImpl?: typeof fetch;
}

export interface ListParsersParams {
  readonly status?: string;
  readonly cursor?: string;
  readonly limit: number;
}

export interface ListEmailsParams {
  readonly parserId: string;
  readonly status?: string;
  readonly since?: string;
  readonly from?: string;
  readonly to?: string;
  readonly cursor?: string;
  readonly limit: number;
}

export interface ExportCsvParams {
  readonly parserId: string;
  readonly from?: string;
  readonly to?: string;
  readonly maxRows: number;
  readonly format: CsvFormat;
}

type ReadBytesResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: "RESPONSE_TOO_LARGE" };

async function readBoundedText(
  response: Response,
  maxBytes: number,
  onExceed: () => void,
): Promise<ReadBytesResult> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return { ok: true, text: "" };
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceeded = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        exceeded = true;
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    if (exceeded) {
      await reader.cancel().catch(() => undefined);
      onExceed();
    }
  }
  if (exceeded) {
    return { ok: false, code: "RESPONSE_TOO_LARGE" };
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8", { fatal: false }).decode(combined) };
}

function parseRetryAfterSeconds(raw: string | null, status: number): number | null {
  if (raw !== null) {
    const trimmed = raw.trim();
    if (RETRY_AFTER_DIGITS_RE.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.min(MAX_RETRY_AFTER_SECONDS, parsed);
      }
    }
  }
  return status === 429 ? 60 : null;
}

function defaultErrorForStatus(status: number): { code: string; message: string } {
  switch (status) {
    case 400:
      return { code: "VALIDATION_ERROR", message: "The request parameters were rejected." };
    case 401:
      return {
        code: "UNAUTHORIZED",
        message: "API key was rejected. Check MAILPEEL_API_KEY (active, unexpired, not revoked).",
      };
    case 403:
      return {
        code: "FORBIDDEN",
        message: "Access denied. Check key scopes, plan API key limit, or account status.",
      };
    case 404:
      return {
        code: "NOT_FOUND",
        message: "Resource not found, or Public REST API v1 is disabled on this environment.",
      };
    case 405:
      return { code: "METHOD_NOT_ALLOWED", message: "HTTP method not allowed." };
    case 429:
      return {
        code: "RATE_LIMITED",
        message: "Rate limit exceeded. Wait retry_after_seconds before trying again.",
      };
    case 500:
      return { code: "INTERNAL", message: "MailPeel returned an internal server error." };
    case 503:
      return { code: "SERVICE_UNAVAILABLE", message: "MailPeel is temporarily unavailable." };
    default:
      return { code: `HTTP_${status}`, message: `Unexpected HTTP status ${status}.` };
  }
}

function buildApiUrl(baseUrl: string, path: string, query: Record<string, string | number | undefined>): string {
  const url = new URL(path, baseUrl);
  if (url.origin !== baseUrl) {
    throw new Error("Origin mismatch while building API URL.");
  }
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

/**
 * Hardened read-only client for MailPeel Public REST API v1:
 *  - GET only, exact origin from validated `config.baseUrl`
 *  - `redirect: "manual"` (rejects all 3xx)
 *  - `15,000 ms` timeout, `0` automatic retries
 *  - Bounded streaming reads (256 KiB / 512 KiB JSON, 64 KiB CSV, 16 KiB errors)
 */
export class MailPeelClient {
  private readonly config: MailPeelConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: MailPeelConfig, options: MailPeelClientOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  getAccount(signal?: AbortSignal): Promise<McpToolResult> {
    return this.fetchJson("/api/v1/me", {}, MAX_JSON_BYTES, "api_metadata", signal);
  }

  listParsers(params: ListParsersParams, signal?: AbortSignal): Promise<McpToolResult> {
    return this.fetchJson(
      "/api/v1/parsers",
      { status: params.status, cursor: params.cursor, limit: params.limit },
      MAX_JSON_BYTES,
      "external_sender",
      signal,
    );
  }

  getParser(parserId: string, signal?: AbortSignal): Promise<McpToolResult> {
    return this.fetchJson(
      `/api/v1/parsers/${encodeURIComponent(parserId)}`,
      {},
      MAX_JSON_BYTES,
      "external_sender",
      signal,
    );
  }

  listEmails(params: ListEmailsParams, signal?: AbortSignal): Promise<McpToolResult> {
    return this.fetchJson(
      `/api/v1/parsers/${encodeURIComponent(params.parserId)}/emails`,
      {
        status: params.status,
        since: params.since,
        from: params.from,
        to: params.to,
        cursor: params.cursor,
        limit: params.limit,
      },
      MAX_LIST_EMAILS_BYTES,
      "external_sender",
      signal,
    );
  }

  getEmail(emailId: string, signal?: AbortSignal): Promise<McpToolResult> {
    return this.fetchJson(
      `/api/v1/emails/${encodeURIComponent(emailId)}`,
      {},
      MAX_JSON_BYTES,
      "external_sender",
      signal,
    );
  }

  async exportCsv(params: ExportCsvParams, externalSignal?: AbortSignal): Promise<McpToolResult> {
    return this.withAbort(externalSignal, async (controller) => {
      const url = buildApiUrl(this.config.baseUrl, `/api/v1/parsers/${encodeURIComponent(params.parserId)}/export.csv`, {
        from: params.from,
        to: params.to,
      });
      const response = await this.fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          Accept: "text/csv",
          "User-Agent": this.config.userAgent,
        },
        signal: controller.signal,
      });

      const requestId = sanitizeRequestId(response.headers.get("x-request-id"));
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return buildErrorResult({
          code: "REDIRECT_BLOCKED",
          message: "Blocked an unexpected HTTP redirect to protect your API key.",
          status: response.status,
          requestId,
        });
      }
      if (!response.ok) {
        return this.handleErrorResponse(response, requestId, () => controller.abort());
      }

      const csv = await readBoundedCsv(response, {
        maxBytes: MAX_CSV_BYTES,
        maxRows: params.maxRows,
        format: params.format,
        onLimit: () => controller.abort(),
      });
      if (!csv.ok) {
        return buildErrorResult({
          code: csv.code,
          message: csv.message,
          status: response.status,
          requestId,
        });
      }

      const extra: Record<string, unknown> = {
        format: csv.format,
        returned_rows: csv.returnedRows,
        bytes_returned: csv.bytesReturned,
        csv_formula_neutralized: true,
        ...(csv.truncated
          ? {
              guidance:
                "Output was truncated. Narrow from/to dates or download the full CSV from the MailPeel dashboard or REST API directly.",
            }
          : {}),
      };

      const data =
        csv.format === "raw"
          ? csv.raw
          : {
              headers: csv.headers,
              rows: csv.rows,
            };

      return buildSuccessResult({
        trustBoundary: "external_sender",
        requestId,
        truncated: csv.truncated,
        truncationReason: csv.truncationReason,
        extra,
        data,
      });
    });
  }

  private async fetchJson(
    path: string,
    query: Record<string, string | number | undefined>,
    maxBytes: number,
    trustBoundary: TrustBoundary,
    externalSignal?: AbortSignal,
  ): Promise<McpToolResult> {
    return this.withAbort(externalSignal, async (controller) => {
      const url = buildApiUrl(this.config.baseUrl, path, query);
      const response = await this.fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          Accept: "application/json",
          "User-Agent": this.config.userAgent,
        },
        signal: controller.signal,
      });

      const requestId = sanitizeRequestId(response.headers.get("x-request-id"));
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        return buildErrorResult({
          code: "REDIRECT_BLOCKED",
          message: "Blocked an unexpected HTTP redirect to protect your API key.",
          status: response.status,
          requestId,
        });
      }
      if (!response.ok) {
        return this.handleErrorResponse(response, requestId, () => controller.abort());
      }

      const body = await readBoundedText(response, maxBytes, () => controller.abort());
      if (!body.ok) {
        return buildErrorResult({
          code: "RESPONSE_TOO_LARGE",
          message: `Response exceeded the ${Math.round(maxBytes / 1024)} KiB safety limit. Reduce limit or narrow date filters.`,
          status: response.status,
          requestId,
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(body.text);
      } catch {
        return buildErrorResult({
          code: "INVALID_RESPONSE",
          message: "MailPeel returned malformed JSON.",
          status: response.status,
          requestId,
        });
      }

      return buildSuccessResult({
        trustBoundary,
        requestId,
        data: sanitizeParsedValue(parsed),
      });
    });
  }

  private async handleErrorResponse(
    response: Response,
    requestId: string | null,
    onExceed: () => void,
  ): Promise<McpToolResult> {
    const fallback = defaultErrorForStatus(response.status);
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"), response.status);
    let code = fallback.code;
    let message = fallback.message;

    const body = await readBoundedText(response, MAX_ERROR_BYTES, onExceed);
    if (body.ok && body.text.length > 0) {
      try {
        const parsed = JSON.parse(body.text) as { error?: { code?: unknown; message?: unknown } };
        const serverCode = parsed?.error?.code;
        const serverMessage = parsed?.error?.message;
        if (response.status === 403 && typeof serverCode === "string" && FORBIDDEN_ERROR_CODES.has(serverCode)) {
          code = serverCode;
        }
        if (typeof serverMessage === "string") {
          message = sanitizeErrorMessage(serverMessage, fallback.message);
        }
      } catch {
        // Keep safe static fallback message when proxy returned non-JSON error body.
      }
    }

    return buildErrorResult({
      code,
      message,
      status: response.status,
      requestId,
      retryAfterSeconds,
    });
  }

  private async withAbort(
    externalSignal: AbortSignal | undefined,
    run: (controller: AbortController) => Promise<McpToolResult>,
  ): Promise<McpToolResult> {
    if (externalSignal?.aborted) {
      return buildErrorResult({
        code: "CANCELLED",
        message: "Request was cancelled.",
      });
    }

    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = (): void => {
      controller.abort();
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeoutMs);

    try {
      return await run(controller);
    } catch (err) {
      if (timedOut) {
        return buildErrorResult({
          code: "REQUEST_TIMEOUT",
          message: `Request timed out after ${this.config.timeoutMs} ms. No automatic retry was attempted.`,
        });
      }
      if (externalSignal?.aborted) {
        return buildErrorResult({
          code: "CANCELLED",
          message: "Request was cancelled.",
        });
      }
      const rawMessage = err instanceof Error ? err.message : "Network request failed.";
      return buildErrorResult({
        code: "NETWORK_ERROR",
        message: sanitizeErrorMessage(rawMessage, "Network request failed."),
      });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
