import { setTimeout as sleep } from "node:timers/promises";
import {
  GenericContainer,
  getContainerRuntimeClient,
  ImageName,
  PullPolicy,
  type StartedTestContainer,
  Wait,
} from "testcontainers";

// The backend tests job in .github/workflows/ci.yml pre-pulls this reference.
export const OPENSSH_IMAGE =
  "lscr.io/linuxserver/openssh-server@sha256:6e3ca2367a25ad4601ccc5170c283314bbe8ae3d472ede127a606a751cba5efb";

const fixtureDir = "/ssh-test";
// Registry pulls and sshd readiness have separate budgets so a slow pull does not consume readiness time.
const pullTimeoutMs = 90_000;
const pullRetryPauseMs = 3_000;
const readinessTimeoutMs = 30_000;
const sshdConfig = `Port 2222
ListenAddress 127.0.0.1
HostKey ${fixtureDir}/host
TrustedUserCAKeys ${fixtureDir}/ca.pub
AuthorizedPrincipalsFile ${fixtureDir}/principals/%u
AuthorizedKeysFile none
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers deploy
`;

const startSshd = `
adduser -D -s /bin/sh deploy
passwd -d deploy >/dev/null 2>&1
cd ${fixtureDir}
ssh-keygen -q -t ed25519 -N '' -f host
ssh-keygen -q -t ed25519 -N '' -f ca
ssh-keygen -q -t ed25519 -N '' -f other-ca
ssh-keygen -q -t ed25519 -N "$(head -c 18 /dev/urandom | base64)" -f encrypted-ca
ssh-keygen -q -t ed25519 -N '' -f user
ssh-keygen -q -t rsa -b 2048 -N '' -f rsa-short
ssh-keygen -q -t rsa -b 3072 -N '' -f rsa
ssh-keygen -q -t ecdsa -b 256 -N '' -f ecdsa
mkdir -p principals
printf '%s\\n' web-prod.deploy > principals/deploy
printf '[127.0.0.1]:2222 %s\\n' "$(cat host.pub)" > known_hosts
exec /usr/sbin/sshd.pam -D -e -f sshd_config
`;

// testcontainers bounds the readiness wait only, and that wait starts after the image pull.
// A stalled pull fails with a reason and not with the test timeout.
export async function startSshdFixture(): Promise<StartedTestContainer> {
  const { image } = await getContainerRuntimeClient();
  await pullImage(image, { timeoutMs: pullTimeoutMs, retryPauseMs: pullRetryPauseMs });

  const output: string[] = [];
  try {
    return await new GenericContainer(OPENSSH_IMAGE)
      .withPullPolicy(PullPolicy.neverPull())
      .withNetworkMode("none")
      .withEntrypoint(["/bin/sh", "-eu", "-c"])
      .withCommand([startSshd])
      .withCopyContentToContainer([{ content: sshdConfig, target: `${fixtureDir}/sshd_config` }])
      .withLogConsumer((stream) => stream.on("data", (chunk) => output.push(String(chunk))))
      .withWaitStrategy(Wait.forLogMessage("Server listening on 127.0.0.1 port 2222."))
      .withStartupTimeout(readinessTimeoutMs)
      .start();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const details = [reason, output.join("").trim()].filter(Boolean).join("\n");
    throw new Error(`OpenSSH fixture did not start: ${details}`, { cause: error });
  }
}

export type ImagePuller = { pull(image: ImageName): Promise<void> };

export type PullTimers = {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
};

const systemTimers: PullTimers = {
  now: () => performance.now(),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};

const permanentStatuses = new Set([401, 403, 404]);
const transientTransportCodes = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"]);

// Refused credentials and a missing image or digest do not heal, even when the text also mentions
// a rate limit. Throttling, 5xx and a Docker connection dropped mid-request do.
function isTransientPullFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const status =
    typeof error === "object" && error !== null && "statusCode" in error
      ? error.statusCode
      : undefined;
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (
    (typeof status === "number" && permanentStatuses.has(status)) ||
    /manifest unknown|name unknown|not found|no such image|unauthorized|denied|forbidden/i.test(
      message,
    )
  ) {
    return false;
  }
  if (status === undefined && typeof code === "string") {
    return transientTransportCodes.has(code);
  }
  return (
    status === 429 ||
    (typeof status === "number" && status >= 500) ||
    /toomanyrequests|too many requests|retry-after|rate limit/i.test(message)
  );
}

// testcontainers cannot abort a running pull, so an attempt past the deadline is abandoned.
async function settleWithin(
  attempt: Promise<void>,
  ms: number,
  timers: PullTimers,
): Promise<"settled" | "expired"> {
  const stop = new AbortController();
  const expired = timers.sleep(ms, stop.signal).then(
    () => "expired" as const,
    () => "expired" as const,
  );
  try {
    return await Promise.race([attempt.then(() => "settled" as const), expired]);
  } finally {
    stop.abort();
  }
}

// One deadline covers every attempt and the pauses between them; no attempt starts after it.
// An unforced testcontainers pull first asks Docker for the image and returns if it is there,
// so that check is part of each bounded attempt.
export async function pullImage(
  puller: ImagePuller,
  { timeoutMs, retryPauseMs }: { timeoutMs: number; retryPauseMs: number },
  timers: PullTimers = systemTimers,
): Promise<void> {
  const image = ImageName.fromString(OPENSSH_IMAGE);
  const deadline = timers.now() + timeoutMs;
  let lastFailure: string | undefined;
  for (let remaining = timeoutMs; remaining > 0; remaining = deadline - timers.now()) {
    const attempt = puller.pull(image);
    void attempt.catch(() => {});
    try {
      if ((await settleWithin(attempt, remaining, timers)) === "settled") {
        return;
      }
      break;
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).trim();
      if (!isTransientPullFailure(error)) {
        throw new Error(
          `OpenSSH fixture did not start: pulling ${OPENSSH_IMAGE} failed: ${reason}`,
          {
            cause: error,
          },
        );
      }
      lastFailure = reason;
    }
    const pause = Math.min(retryPauseMs, deadline - timers.now());
    if (pause > 0) {
      await timers.sleep(pause);
    }
  }
  const last = lastFailure ? `; last failure: ${lastFailure}` : "";
  throw new Error(
    `OpenSSH fixture did not start: pulling ${OPENSSH_IMAGE} did not finish within ${timeoutMs} ms${last}`,
  );
}

export async function readSshFixtureFile(
  container: StartedTestContainer,
  name: string,
): Promise<string> {
  const result = await container.exec(["cat", `${fixtureDir}/${name}`]);
  if (result.exitCode !== 0 || !result.stdout) {
    throw new Error("Could not read the SSH fixture file");
  }
  return result.stdout;
}

export async function installSshCertificate(container: StartedTestContainer, certificate: string) {
  await container.copyContentToContainer([
    { content: certificate, target: `${fixtureDir}/test-cert.pub` },
  ]);
}

export function inspectSshCertificate(container: StartedTestContainer) {
  return container.exec(["ssh-keygen", "-L", "-f", `${fixtureDir}/test-cert.pub`]);
}

export function signInWithSshCertificate(
  container: StartedTestContainer,
  { allocatePty = false, command = "id -un" } = {},
) {
  return container.exec([
    "ssh",
    ...(allocatePty ? ["-tt"] : []),
    "-F",
    "/dev/null",
    "-p",
    "2222",
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "ConnectTimeout=3",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${fixtureDir}/known_hosts`,
    "-o",
    `CertificateFile=${fixtureDir}/test-cert.pub`,
    "-i",
    `${fixtureDir}/user`,
    "deploy@127.0.0.1",
    command,
  ]);
}
