# mailpeel-mcp
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-dannymaster1995-developer-mailpeel-mcp-30bcad6a/badge.svg)](https://www.tensorblock.co/mcp/servers/github-dannymaster1995-developer-mailpeel-mcp-30bcad6a)


[![mailpeel-mcp MCP server](https://glama.ai/mcp/servers/dannymaster1995-developer/mailpeel-mcp/badges/score.svg)](https://glama.ai/mcp/servers/dannymaster1995-developer/mailpeel-mcp)

Zero-dependency, read-only `stdio` [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for the [MailPeel](https://mailpeel.com) Public REST API v1.

Query account usage, parsers, confirmed schemas, parsed emails, attachment summaries, and bounded CSV slices directly from Claude Desktop, Cursor, or Antigravity without opening a local port, installing runtime dependencies, or writing files to disk.

For the REST API reference, scopes, and rate limits, see [https://mailpeel.com/docs/api](https://mailpeel.com/docs/api).

- Public repository: [https://github.com/dannymaster1995-developer/mailpeel-mcp](https://github.com/dannymaster1995-developer/mailpeel-mcp)
- Official MCP Registry ID: `io.github.dannymaster1995-developer/mailpeel-mcp`
- Glama MCP directory: [https://glama.ai/mcp/servers/dannymaster1995-developer/mailpeel-mcp](https://glama.ai/mcp/servers/dannymaster1995-developer/mailpeel-mcp)

## Glama MCP Server Listing

You can preview `mailpeel-mcp` on its [Glama MCP server listing](https://glama.ai/mcp/servers/dannymaster1995-developer/mailpeel-mcp) before installing it locally:

- browse the server's tools and check its quality score
- test the server online using [MCP Inspector](https://glama.ai/mcp/inspector)

## Requirements

- Node.js `>= 20.0.0`
- A MailPeel account with a scoped read-only API key created at `/api-keys`

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MAILPEEL_API_KEY` | Yes | — | Read-only API key matching `mp_live_<8 lowercase chars>_<43 base64url chars>`. Environment variable only; CLI arguments are always rejected. |
| `MAILPEEL_API_BASE_URL` | No | `https://app.mailpeel.com` | Optional HTTPS origin override. Strictly restricted to `https://app.mailpeel.com` or `https://dev.mailpeel.com`. |

## Client Configuration (Env-Only)

Create a dedicated least-privilege API key in **MailPeel > API Keys** (`/api-keys`), select only the scopes you need (`parsers:read`, `emails:read`, `exports:read`), and set an expiration date.

Never pass your API key as a command-line argument. Always supply it through the MCP host `env` block. Replace `mp_live_example0_0000000000000000000000000000000000000000000` with your real key.

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mailpeel": {
      "command": "npx",
      "args": ["-y", "mailpeel-mcp"],
      "env": {
        "MAILPEEL_API_KEY": "mp_live_example0_0000000000000000000000000000000000000000000"
      }
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` (or Cursor global MCP settings):

```json
{
  "mcpServers": {
    "mailpeel": {
      "command": "npx",
      "args": ["-y", "mailpeel-mcp"],
      "env": {
        "MAILPEEL_API_KEY": "mp_live_example0_0000000000000000000000000000000000000000000"
      }
    }
  }
}
```

### Antigravity

Add to your Antigravity MCP configuration:

```json
{
  "mcpServers": {
    "mailpeel": {
      "command": "npx",
      "args": ["-y", "mailpeel-mcp"],
      "env": {
        "MAILPEEL_API_KEY": "mp_live_example0_0000000000000000000000000000000000000000000"
      }
    }
  }
}
```

### Local Build

```bash
git clone https://github.com/dannymaster1995-developer/mailpeel-mcp.git
cd mailpeel-mcp
npm run build
```

You can then point your MCP host `"command"` to `"node"` and `"args"` to `["/absolute/path/to/mailpeel-mcp/dist/index.js"]` with `MAILPEEL_API_KEY` set in `"env"`.

## Available Tools (6 Read-Only)

All tools declare `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: true`. No write tools, resources, or dynamic prompts are exposed.

| Tool | Endpoint | Scope | Key Limits |
| --- | --- | --- | --- |
| `mailpeel_get_account` | `GET /api/v1/me` | Any valid active key | `256 KiB` JSON body cap |
| `mailpeel_list_parsers` | `GET /api/v1/parsers` | `parsers:read` | `limit` `1..50` (default `20`), `256 KiB` body cap |
| `mailpeel_get_parser` | `GET /api/v1/parsers/{id}` | `parsers:read` | `256 KiB` body cap |
| `mailpeel_list_emails` | `GET /api/v1/parsers/{id}/emails` | `emails:read` | `limit` `1..50` (default `20`), `since` XOR `from`, `512 KiB` body cap |
| `mailpeel_get_email` | `GET /api/v1/emails/{id}` | `emails:read` | No raw bodies or PDF bytes; `256 KiB` body cap |
| `mailpeel_export_csv` | `GET /api/v1/parsers/{id}/export.csv` | `exports:read` | `from`/`to` only (no `since`), `max_rows` `1..200` (default `50`), `format`: `"raw"` (default) or `"rows"`, `64 KiB` cap, zero disk writes, `10` req/60s account limit |

Transport guardrails: `15,000 ms` timeout per request, `redirect: "manual"` (all `3xx` redirects blocked), `0` automatic retries, `128 KiB` MCP output cap, and `64 KiB` `stdin` frame cap.

## Security Warnings

### Prompt Injection & Confused Deputy Risk

Email subjects, senders, extracted JSON fields, attachment filenames, CSV cells, and user-editable parser metadata originate from **untrusted external input**. Every tool response prepends a static security warning block (`content[0]`) and wraps data in a structured envelope (`content[1]`) marked with `trust_boundary` and `untrusted_data: true`.

Even with this framing, no LLM is completely immune to indirect prompt injection. If you connect `mailpeel-mcp` alongside MCP servers that can execute shell commands, edit files, send messages, or browse the web, **keep human confirmation enabled** for all side-effecting tool calls.

### Least Privilege & Key Hygiene

- Grant only the minimum read-only scopes required and set an `expires_at` date on every key.
- MCP host config files store `MAILPEEL_API_KEY` on your local disk; restrict file permissions to your user account and never commit config files containing keys to Git.
- Revoke exposed keys immediately at `/api-keys` (revocation takes effect right away with HTTP `401`).
- Diagnostic errors go strictly to `stderr` with token, `Bearer`, `Authorization`, and URL query redaction. `stdout` emits only JSON-RPC 2.0 frames.

### Spreadsheet Formula Safety

`mailpeel_export_csv` preserves OWASP formula neutralization (leading `'` on cells/headers starting with formula triggers). It never writes CSV files to disk. If you copy exported data into a spreadsheet application, import or paste values as **plain text** and do not evaluate formulas.

## License

MIT — see [LICENSE](./LICENSE).

Claude Desktop, Cursor, Antigravity, and npm are trademarks of their respective owners; MailPeel is not affiliated.
