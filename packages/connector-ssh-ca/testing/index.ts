import {
  GenericContainer,
  getContainerRuntimeClient,
  ImageName,
  PullPolicy,
  type StartedTestContainer,
  Wait,
} from "testcontainers";

const OPENSSH_IMAGE =
  "lscr.io/linuxserver/openssh-server@sha256:6e3ca2367a25ad4601ccc5170c283314bbe8ae3d472ede127a606a751cba5efb";

const fixtureDir = "/ssh-test";
// Registry pulls and sshd readiness have separate budgets so a slow pull does not consume readiness time.
const pullTimeoutMs = 90_000;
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
  await pullImage(pullTimeoutMs);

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

async function pullImage(timeoutMs: number): Promise<void> {
  const { image } = await getContainerRuntimeClient();
  const message = `OpenSSH fixture did not start: pulling ${OPENSSH_IMAGE} did not finish within ${timeoutMs} ms`;
  const pullPromise = image.pull(ImageName.fromString(OPENSSH_IMAGE));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void pullPromise.catch(() => {});
      reject(new Error(message));
    }, timeoutMs);
  });
  try {
    await Promise.race([pullPromise, expired]);
  } finally {
    clearTimeout(timer);
  }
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
