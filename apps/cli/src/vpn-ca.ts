import { writeSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createOpenVpnCa } from "@dopusk/connector-vpn";

const usage =
  "Usage: dopusk vpn-ca init --cn <name> --key-out <path> [--curve p256|p384] [--days N]";

function parseInit(args: readonly string[]) {
  if (args[0] !== "init") throw new Error(usage);
  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      cn: { type: "string" },
      "key-out": { type: "string" },
      curve: { type: "string", default: "p384" },
      days: { type: "string", default: "3650" },
    },
  });
  const { cn, "key-out": keyOut, curve } = values;
  const days = Number(values.days);
  if (
    !cn?.trim() ||
    /\p{Cc}/u.test(cn) ||
    [...cn].length > 64 ||
    !keyOut ||
    (curve !== "p256" && curve !== "p384") ||
    !/^\d+$/.test(values.days) ||
    !Number.isSafeInteger(days) ||
    days < 1
  ) {
    throw new Error(usage);
  }
  return { commonName: cn, keyOut, curve, days } as const;
}

function writeStdout(text: string): void {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length; ) {
    const written = writeSync(1, bytes, offset, bytes.length - offset);
    if (written <= 0) {
      throw new Error("Could not write certificate to stdout");
    }
    offset += written;
  }
}

export async function runVpnCa(
  args: readonly string[],
  writeOutput: (text: string) => void = writeStdout,
): Promise<number> {
  let init: ReturnType<typeof parseInit>;
  try {
    init = parseInit(args);
  } catch {
    console.error(usage);
    return 2;
  }

  let keyCreated = false;
  try {
    const { certificate, privateKey } = createOpenVpnCa({ ...init, now: new Date() });
    const file = await open(init.keyOut, "wx", 0o600);
    keyCreated = true;
    try {
      await file.chmod(0o600);
      await file.writeFile(privateKey.export({ format: "pem", type: "pkcs8" }));
      await file.sync();
    } finally {
      await file.close();
    }
    writeOutput(certificate);
    return 0;
  } catch (error) {
    if (keyCreated) {
      await unlink(init.keyOut).catch(() => {});
    }
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      console.error("OpenVPN CA key file already exists");
    } else {
      console.error("Could not initialize the OpenVPN CA");
    }
    return 1;
  }
}
