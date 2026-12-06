import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createAgent } from "./agent";
import { configSchema, interfaceNameSchema } from "./config";
import { type RunTunnelCommand, tunnelCommandRunner } from "./drivers/tunnel";
import { createAgentServer } from "./server";
import { createStateStore } from "./state";

async function readTlsKey(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await file.stat();
    if (!stats.isFile() || (stats.mode & 0o077) !== 0 || stats.uid !== process.geteuid?.()) {
      throw new Error("Unsafe TLS key file permissions");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function runCli(
  args: string[],
  version: string,
  io: { write: (line: string) => void; log: (event: string) => void },
  run?: RunTunnelCommand,
) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      json: { type: "boolean" },
      version: { type: "boolean" },
    },
  });
  if (values.version) {
    if (positionals.length !== 0 || values.config !== undefined || values.json) {
      throw new Error(
        "Usage: dopusk-vpn-agent {serve|restore <interface>|status [--json]|--version} [--config <file>]",
      );
    }
    io.write(version);
    return;
  }
  const [command, name, extra] = positionals;
  if (
    extra !== undefined ||
    (command !== "serve" && command !== "restore" && command !== "status") ||
    (command !== "status" && values.json) ||
    (command === "restore" ? !interfaceNameSchema.safeParse(name).success : name !== undefined)
  ) {
    throw new Error(
      "Usage: dopusk-vpn-agent {serve|restore <interface>|status [--json]|--version} [--config <file>]",
    );
  }
  const config = configSchema.parse(
    JSON.parse(await readFile(values.config ?? "/etc/dopusk-vpn-agent/config.json", "utf8")),
  );
  const store = createStateStore(config.stateFile);
  const agent = createAgent(
    version,
    config.endpoints,
    store,
    run ?? tunnelCommandRunner(store.directory),
  );

  if (command === "restore" && name !== undefined) {
    await agent.restore(name);
    return;
  }
  if (command === "status") {
    const entries = await Promise.all(
      config.endpoints.map(async ({ id }) => ({ id, members: await agent.members(id) })),
    );
    if (values.json) io.write(JSON.stringify(entries));
    else {
      for (const { id, members } of entries) {
        io.write(id);
        for (const { account, credentials } of members) {
          io.write(`  ${account ?? "(unmanaged)"}`);
          for (const credential of credentials) {
            if ("publicKey" in credential) {
              io.write(
                `    ${credential.publicKey}  ${credential.address ?? "-"}  ${credential.lastSeenAt ?? "-"}`,
              );
            } else {
              io.write(`    ${credential.serial}  ${credential.lastSeenAt ?? "-"}`);
            }
          }
        }
      }
    }
    return;
  }

  const [cert, key, trustedClients] = await Promise.all([
    readFile(config.tls.certFile, "utf8"),
    readTlsKey(config.tls.keyFile),
    readFile(config.trustedClientsFile, "utf8"),
  ]);
  const server = createAgentServer(agent, { cert, key, trustedClients }, () =>
    io.log("request_failed"),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listen.port, config.listen.hostname, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  let active: Promise<void> | undefined;
  const tick = () => {
    active ??= agent
      .reconcileAll(() => io.log("reconcile_failed"))
      .finally(() => {
        active = undefined;
      });
  };
  tick();
  const timer = setInterval(tick, 60_000);
  io.log("listening");

  const stop = () => {
    clearInterval(timer);
    server.close();
    server.closeIdleConnections();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await new Promise<void>((resolve) => server.once("close", resolve));
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
  await active;
}
