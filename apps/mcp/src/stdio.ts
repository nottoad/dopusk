import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { logMcpFailure } from "./logging";
import { type AuthenticateAgent, createDispatcher, MAX_MESSAGE_BYTES } from "./protocol";
import type { McpToolsOptions } from "./tools";

interface StdioOptions extends McpToolsOptions {
  authenticate: AuthenticateAgent;
  token: string;
  input: Readable;
  writeLine: (line: string) => Promise<void>;
}

export async function runMcpStdio(options: StdioOptions): Promise<void> {
  const dispatch = createDispatcher(options);
  const lines = createInterface({ input: options.input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
        await options.writeLine(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Message too large" },
          })}\n`,
        );
        continue;
      }
      let agent: Awaited<ReturnType<AuthenticateAgent>> | undefined;
      try {
        agent = await options.authenticate(options.token);
      } catch (error) {
        logMcpFailure("authentication", error);
      }
      const result = await dispatch(line, agent);
      if (result !== null) {
        await options.writeLine(`${JSON.stringify(result)}\n`);
      }
    }
  } finally {
    lines.close();
  }
}
