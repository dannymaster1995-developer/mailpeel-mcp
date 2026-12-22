#!/usr/bin/env node
import { MailPeelClient } from "./client.js";
import { ConfigError, loadConfig } from "./config.js";
import { sanitizeLogMessage } from "./sanitize.js";
import { startMcpServer } from "./server.js";

function writeStderr(message: string): void {
  process.stderr.write(`${sanitizeLogMessage(message)}\n`);
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env, process.argv.slice(2));
  } catch (err) {
    if (err instanceof ConfigError) {
      writeStderr(err.message);
    } else {
      writeStderr("Failed to load configuration.");
    }
    process.exitCode = 1;
    return;
  }

  const client = new MailPeelClient(config);
  const server = startMcpServer({
    client,
    input: process.stdin,
    output: process.stdout,
    onError: writeStderr,
  });

  const onSignal = (): void => {
    server.close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await server.done;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

main().catch((err) => {
  const detail = err instanceof Error ? err.message : "Fatal error.";
  writeStderr(`mailpeel-mcp fatal error: ${detail}`);
  process.exitCode = 1;
});
