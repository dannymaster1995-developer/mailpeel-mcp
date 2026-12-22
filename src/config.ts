export const PACKAGE_NAME = "mailpeel-mcp";
export const PACKAGE_VERSION = "0.1.1";
export const USER_AGENT = `${PACKAGE_NAME}/${PACKAGE_VERSION}`;

/** Must match `API_KEY_TOKEN_RE` in `src/shared/api-keys.ts` (verified by drift-guard test). */
export const API_KEY_TOKEN_RE = /^mp_live_([a-z0-9]{8})_([A-Za-z0-9_-]{43})$/;

export const DEFAULT_API_BASE_URL = "https://app.mailpeel.com";
export const ALLOWED_API_ORIGINS: ReadonlySet<string> = new Set([
  "https://app.mailpeel.com",
  "https://dev.mailpeel.com",
]);

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_ERROR_BYTES = 16 * 1024;
export const MAX_JSON_BYTES = 256 * 1024;
export const MAX_LIST_EMAILS_BYTES = 512 * 1024;
export const MAX_CSV_BYTES = 64 * 1024;
export const MAX_MCP_OUTPUT_BYTES = 128 * 1024;
export const MAX_STDIN_FRAME_BYTES = 64 * 1024;

export interface MailPeelConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly userAgent: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Reject all CLI arguments so secrets can never appear in `argv` / process listings. */
export function validateCliArgs(argv: readonly string[]): void {
  if (argv.length > 0) {
    throw new ConfigError(
      "CLI arguments are not accepted. Configure MAILPEEL_API_KEY via environment variables only.",
    );
  }
}

/** Validate `MAILPEEL_API_KEY` strictly without trimming whitespace. */
export function validateApiKey(raw: string | undefined): string {
  if (typeof raw !== "string" || !API_KEY_TOKEN_RE.test(raw)) {
    throw new ConfigError(
      "MAILPEEL_API_KEY is missing or malformed. Expected format mp_live_<8 lowercase chars>_<43 base64url chars>.",
    );
  }
  return raw;
}

/** Enforce exact HTTPS origin allowlist with no port override, userinfo, path, query, or fragment. */
export function validateApiBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw === "") {
    return DEFAULT_API_BASE_URL;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(
      "MAILPEEL_API_BASE_URL is not allowed. Only https://app.mailpeel.com and https://dev.mailpeel.com are permitted.",
    );
  }
  const exactOriginMatch = raw === url.origin || raw === `${url.origin}/`;
  if (
    !exactOriginMatch ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !ALLOWED_API_ORIGINS.has(url.origin)
  ) {
    throw new ConfigError(
      "MAILPEEL_API_BASE_URL is not allowed. Only https://app.mailpeel.com and https://dev.mailpeel.com are permitted.",
    );
  }
  return url.origin;
}

/** Validate CLI args and environment variables before starting stdio transport. */
export function loadConfig(
  env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[],
): MailPeelConfig {
  validateCliArgs(argv);
  const apiKey = validateApiKey(env.MAILPEEL_API_KEY);
  const baseUrl = validateApiBaseUrl(env.MAILPEEL_API_BASE_URL);
  return {
    apiKey,
    baseUrl,
    timeoutMs: REQUEST_TIMEOUT_MS,
    userAgent: USER_AGENT,
  };
}
