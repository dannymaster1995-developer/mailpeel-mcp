import type { Readable, Writable } from "node:stream";
import type { MailPeelClient } from "./client.js";
import { MAX_STDIN_FRAME_BYTES, PACKAGE_NAME, PACKAGE_VERSION } from "./config.js";
import { sanitizeLogMessage } from "./sanitize.js";
import { TOOL_DEFINITIONS, dispatchToolCall, isKnownToolName } from "./tools.js";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;

type JsonRpcId = string | number | null;

interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
}

interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: {
    readonly code: number;
    readonly message: string;
  };
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

export interface StartMcpServerOptions {
  readonly client: MailPeelClient;
  readonly input: Readable;
  readonly output: Writable;
  readonly onError?: (message: string) => void;
}

export interface McpServerHandle {
  readonly done: Promise<void>;
  readonly close: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function negotiateProtocolVersion(params: unknown): string {
  if (isPlainObject(params) && typeof params.protocolVersion === "string") {
    if ((SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(params.protocolVersion)) {
      return params.protocolVersion;
    }
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

/**
 * Zero-dependency JSON-RPC 2.0 `stdio` transport for MCP (`2025-03-26` / `2024-11-05`):
 *  - Single `stdout` writer emitting strictly newline-delimited JSON-RPC 2.0 frames
 *  - `64 KiB` per-frame `stdin` byte cap (drops oversized frames without buffering OOM)
 *  - Rejects JSON-RPC batch arrays (`-32600`)
 *  - Tracks in-flight requests for `notifications/cancelled` and clean EOF/signal shutdown
 */
export function startMcpServer(options: StartMcpServerOptions): McpServerHandle {
  const { client, input, output, onError } = options;
  const inFlight = new Map<string | number, AbortController>();
  const pendingTasks = new Set<Promise<void>>();

  let closed = false;
  let finishing = false;
  let discardingOversized = false;
  let lineChunks: Buffer[] = [];
  let lineByteLength = 0;

  // Single exclusive writer for stdout JSON-RPC frames.
  const writeMessage = (message: JsonRpcResponse): void => {
    if (closed || output.destroyed || output.writableEnded) return;
    output.write(`${JSON.stringify(message)}\n`);
  };

  const writeError = (id: JsonRpcId, code: number, message: string): void => {
    writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const logError = (msg: string): void => {
    onError?.(sanitizeLogMessage(msg));
  };

  const abortAllInFlight = (): void => {
    for (const controller of inFlight.values()) {
      controller.abort();
    }
    inFlight.clear();
  };

  const handleRequest = async (
    id: JsonRpcId,
    hasId: boolean,
    method: string,
    params: unknown,
  ): Promise<void> => {
    if (!hasId) {
      if (method === "notifications/initialized") return;
      if (method === "notifications/cancelled" && isPlainObject(params)) {
        const reqId = params.requestId;
        if (typeof reqId === "string" || (typeof reqId === "number" && Number.isFinite(reqId))) {
          const controller = inFlight.get(reqId);
          if (controller !== undefined) {
            controller.abort();
            inFlight.delete(reqId);
          }
        }
      }
      return;
    }

    switch (method) {
      case "initialize": {
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: negotiateProtocolVersion(params),
            capabilities: { tools: {} },
            serverInfo: {
              name: PACKAGE_NAME,
              version: PACKAGE_VERSION,
            },
          },
        });
        return;
      }
      case "ping": {
        writeMessage({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "tools/list": {
        writeMessage({ jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } });
        return;
      }
      case "tools/call": {
        if (!isPlainObject(params) || typeof params.name !== "string") {
          writeError(id, ERR_INVALID_PARAMS, "Invalid params: tool name is required.");
          return;
        }
        if (!isKnownToolName(params.name)) {
          writeError(id, ERR_INVALID_PARAMS, "Invalid params: unknown tool.");
          return;
        }
        const toolArgs = params.arguments === undefined ? {} : params.arguments;
        if (!isPlainObject(toolArgs)) {
          writeError(id, ERR_INVALID_PARAMS, "Invalid params: arguments must be an object.");
          return;
        }

        const controller = new AbortController();
        if (typeof id === "string" || typeof id === "number") {
          inFlight.set(id, controller);
        }
        try {
          const result = await dispatchToolCall(client, params.name, toolArgs, controller.signal);
          if (!controller.signal.aborted && !closed) {
            writeMessage({ jsonrpc: "2.0", id, result });
          }
        } catch (err) {
          if (!controller.signal.aborted && !closed) {
            const detail = err instanceof Error ? err.message : "Internal tool execution error.";
            logError(`Tool execution error: ${detail}`);
            writeError(id, ERR_INTERNAL, "Internal server error.");
          }
        } finally {
          if (typeof id === "string" || typeof id === "number") {
            if (inFlight.get(id) === controller) {
              inFlight.delete(id);
            }
          }
        }
        return;
      }
      default: {
        writeError(id, ERR_METHOD_NOT_FOUND, "Method not found.");
        return;
      }
    }
  };

  const handleFrame = (rawFrame: Buffer): void => {
    if (rawFrame.byteLength === 0) return;
    let frame = rawFrame;
    if (frame[frame.byteLength - 1] === 0x0d) {
      frame = frame.subarray(0, frame.byteLength - 1);
    }
    const text = frame.toString("utf8").trim();
    if (text.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      writeError(null, ERR_PARSE, "Parse error.");
      return;
    }

    if (!isPlainObject(parsed)) {
      writeError(null, ERR_INVALID_REQUEST, "Invalid Request: expected a single JSON-RPC 2.0 object.");
      return;
    }

    const hasId = Object.hasOwn(parsed, "id");
    const rawId = hasId ? parsed.id : null;
    if (hasId && !isValidId(rawId)) {
      writeError(null, ERR_INVALID_REQUEST, "Invalid Request: invalid id.");
      return;
    }
    const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;

    if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string" || parsed.method.length === 0) {
      writeError(id, ERR_INVALID_REQUEST, "Invalid Request: expected jsonrpc '2.0' and non-empty method.");
      return;
    }

    const task = handleRequest(id, hasId, parsed.method, parsed.params).catch((err) => {
      const detail = err instanceof Error ? err.message : "Unhandled request error.";
      logError(`Request error: ${detail}`);
    });
    pendingTasks.add(task);
    void task.finally(() => {
      pendingTasks.delete(task);
    });
  };

  const appendSegment = (segment: Buffer): void => {
    if (discardingOversized || segment.byteLength === 0) return;
    if (lineByteLength + segment.byteLength > MAX_STDIN_FRAME_BYTES) {
      lineChunks = [];
      lineByteLength = 0;
      discardingOversized = true;
      writeError(null, ERR_INVALID_REQUEST, "Invalid Request: frame exceeds 64 KiB limit.");
      return;
    }
    lineChunks.push(segment);
    lineByteLength += segment.byteLength;
  };

  const onData = (chunk: string | Buffer): void => {
    if (closed) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let start = 0;
    while (start < buf.byteLength) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) {
        appendSegment(buf.subarray(start));
        return;
      }
      const segment = buf.subarray(start, nl);
      if (discardingOversized) {
        discardingOversized = false;
      } else {
        appendSegment(segment);
        if (discardingOversized) {
          // The terminating `\n` ends the oversized frame; resume cleanly on the next line.
          discardingOversized = false;
        } else if (lineByteLength > 0) {
          const frame = lineChunks.length === 1 ? (lineChunks[0] as Buffer) : Buffer.concat(lineChunks, lineByteLength);
          lineChunks = [];
          lineByteLength = 0;
          handleFrame(frame);
        }
      }
      start = nl + 1;
    }
  };

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finish = (flushTrailingFrame: boolean): void => {
    if (finishing) return;
    finishing = true;
    if (flushTrailingFrame && !discardingOversized && lineByteLength > 0) {
      const frame = lineChunks.length === 1 ? (lineChunks[0] as Buffer) : Buffer.concat(lineChunks, lineByteLength);
      lineChunks = [];
      lineByteLength = 0;
      handleFrame(frame);
    }
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onClose);
    input.off("error", onInputError);
    abortAllInFlight();
    void Promise.allSettled([...pendingTasks]).then(() => {
      closed = true;
      output.off("error", onOutputError);
      resolveDone();
    });
  };

  const onEnd = (): void => finish(true);
  const onClose = (): void => finish(false);
  const onInputError = (err: Error): void => {
    logError(`Input stream error: ${err.message}`);
    finish(false);
  };
  const onOutputError = (err: Error): void => {
    logError(`Output stream error: ${err.message}`);
    finish(false);
  };

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", onClose);
  input.on("error", onInputError);
  output.on("error", onOutputError);

  return {
    done,
    close: () => finish(false),
  };
}
