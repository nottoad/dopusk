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

const USAGE =
  "Usage: dopusk-vpn-agent {serve|restore <interface>|status [--json]|import --endpoint <id> --index <file> --ca <file> [--accounts <csv>] [--revoked <file>] [--json]|import --endpoint <id> --peers <csv> [--json]|revoke --endpoint <id> --serial <hex> [--json]|--version} [--config <file>]";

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
      endpoint: { type: "string" },
      index: { type: "string" },
      accounts: { type: "string" },
      revoked: { type: "string" },
      ca: { type: "string" },
      peers: { type: "string" },
      serial: { type: "string" },
    },
  });
  const peersFile = values.peers;
  // An empty value would pass the flag checks and skip the import branch.
  if (peersFile === "") throw new Error(USAGE);
  const hasImportOptions =
    values.index !== undefined ||
    values.accounts !== undefined ||
    values.revoked !== undefined ||
    values.ca !== undefined;
  const hasPeersOption = peersFile !== undefined;
  const hasRevokeOptions = values.serial !== undefined;
  const hasEndpointOption = values.endpoint !== undefined;

  if (values.version) {
    if (
      positionals.length !== 0 ||
      values.config !== undefined ||
      values.json ||
      hasImportOptions ||
      hasPeersOption ||
      hasRevokeOptions ||
      hasEndpointOption
    ) {
      throw new Error(USAGE);
    }
    io.write(version);
    return;
  }
  const [command, name, extra] = positionals;
  const isKnownCommand =
    command === "serve" ||
    command === "restore" ||
    command === "status" ||
    command === "import" ||
    command === "revoke";
  if (
    extra !== undefined ||
    !isKnownCommand ||
    (command !== "status" && command !== "import" && command !== "revoke" && values.json) ||
    (command === "restore" ? !interfaceNameSchema.safeParse(name).success : name !== undefined) ||
    (command !== "import" && hasImportOptions) ||
    (command !== "import" && hasPeersOption) ||
    (command !== "revoke" && hasRevokeOptions) ||
    (command !== "import" && command !== "revoke" && hasEndpointOption) ||
    (command === "import" &&
      (!values.endpoint || (hasPeersOption ? hasImportOptions : !values.index || !values.ca))) ||
    (command === "revoke" && (!values.endpoint || !values.serial))
  ) {
    throw new Error(USAGE);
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
  if (hasPeersOption && command === "import" && values.endpoint) {
    const summary = await agent.importTunnelPeers(values.endpoint, {
      peersContent: await readFile(peersFile, "utf8"),
    });
    if (values.json) io.write(JSON.stringify(summary));
    else {
      io.write(
        `${values.endpoint}: managed=${summary.managed} unmanaged=${summary.unmanaged} rejected=${summary.rejected} withoutPsk=${summary.withoutPsk}`,
      );
      for (const { publicKey, reason } of summary.rejectedPeers) {
        io.write(`  ${publicKey}: ${reason}`);
      }
    }
    if (summary.rejected > 0) {
      throw new Error(
        `Cannot import peers for endpoint "${values.endpoint}": ${summary.rejected} rejected: ${summary.rejectedPeers.map(({ publicKey, reason }) => `${publicKey}: ${reason}`).join("; ")}`,
      );
    }
    return;
  }
  if (command === "import" && values.endpoint && values.index && values.ca) {
    const [indexContent, caPem, accountsContent, revokedContent] = await Promise.all([
      readFile(values.index, "utf8"),
      readFile(values.ca, "utf8"),
      values.accounts === undefined ? undefined : readFile(values.accounts, "utf8"),
      values.revoked === undefined ? undefined : readFile(values.revoked, "utf8"),
    ]);
    const summary = await agent.importOpenVpn(values.endpoint, {
      indexContent,
      caPem,
      accountsContent,
      revokedContent,
    });
    if (values.json) io.write(JSON.stringify(summary));
    else {
      io.write(
        `${values.endpoint}: managed=${summary.managed} unmanaged=${summary.unmanaged} revoked=${summary.revoked} expired=${summary.expired}`,
      );
    }
    return;
  }
  if (command === "revoke" && values.endpoint && values.serial) {
    const outcome = await agent.revokeSerial(values.endpoint, values.serial);
    if (values.json) io.write(JSON.stringify(outcome));
    else io.write(`${values.endpoint}: ${outcome.serial} ${outcome.result}`);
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

  if (command !== "serve") throw new Error(USAGE);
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
