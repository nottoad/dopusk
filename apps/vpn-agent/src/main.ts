import { runCli } from "./cli";

declare const DOPUSK_VERSION: string;

if (import.meta.main) {
  const version = typeof DOPUSK_VERSION === "string" ? DOPUSK_VERSION : "0.0.0";
  const log = (event: string) => console.log(JSON.stringify({ event }));
  try {
    await runCli(Bun.argv.slice(2), version, { write: console.log, log });
  } catch {
    log("command_failed");
    process.exitCode = 1;
  }
}
