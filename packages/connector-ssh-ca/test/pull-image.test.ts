import { expect, test } from "bun:test";
import { type ContainerRuntimeClient, ImageName } from "testcontainers";
import { type ImagePuller, OPENSSH_IMAGE, type PullTimers, pullImage } from "../testing";

// Shaped like the errors docker-modem raises for a failed registry call.
function dockerError(statusCode: number, reason: string, cause: string): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) ${reason} - ${cause} `), {
    statusCode,
    reason,
  });
}

// Shaped like the errors a dropped Docker socket raises: a code and no HTTP status.
function transportError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const throttled = () =>
  dockerError(
    500,
    "server error",
    "error from registry: retry-after: 271.558µs, allowed: 44000/minute",
  );

// A sleep fires on a later macrotask, after a scripted pull has settled, and only then moves the
// clock. `oversleepMs` models a process that wakes up late.
function virtualTime({ oversleepMs = 0 } = {}) {
  let clock = 0;
  const timers: PullTimers = {
    now: () => clock,
    sleep: (ms, signal) =>
      new Promise((resolve, reject) => {
        setImmediate(() => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          clock += ms + oversleepMs;
          resolve();
        });
      }),
  };
  return { timers, now: () => clock };
}

function scriptedPuller(outcomes: Array<Error | "ok" | "never">, now: () => number) {
  const calls: number[] = [];
  const puller: ImagePuller = {
    async pull() {
      calls.push(now());
      const outcome = outcomes[Math.min(calls.length, outcomes.length) - 1];
      if (outcome === "never") {
        await new Promise(() => {});
      }
      if (outcome instanceof Error) {
        throw outcome;
      }
    },
  };
  return { puller, calls };
}

// Shaped like the testcontainers image client, whose unforced pull checks for the image itself.
function imageClient() {
  const pulls: Parameters<ContainerRuntimeClient["image"]["pull"]>[] = [];
  let presenceChecks = 0;
  const client: Pick<ContainerRuntimeClient["image"], "exists" | "pull"> = {
    async exists() {
      presenceChecks += 1;
      throw new Error("pullImage checked for the image outside the bounded pull");
    },
    async pull(...args) {
      pulls.push(args);
    },
  };
  return { client, pulls, presenceChecks: () => presenceChecks };
}

const settleTimers = () => new Promise((resolve) => setImmediate(resolve));

test("an image pull that succeeds first time is attempted once and leaves no timer", async () => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller(["ok"], time.now);

  await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 20 }, time.timers);
  await settleTimers();

  expect(calls).toHaveLength(1);
  expect(time.now()).toBe(0);
});

test("an image pull leaves the presence check to the client's bounded pull", async () => {
  const time = virtualTime();
  const { client, pulls, presenceChecks } = imageClient();

  const outcome = await pullImage(client, { timeoutMs: 1_000, retryPauseMs: 20 }, time.timers).then(
    () => "pulled",
    (error: unknown) => error,
  );

  expect(presenceChecks()).toBe(0);
  expect(outcome).toBe("pulled");
  expect(pulls).toHaveLength(1);
});

test("an image pull is not forced, so the client checks for the pinned image first", async () => {
  const time = virtualTime();
  const { client, pulls } = imageClient();

  await pullImage(client, { timeoutMs: 1_000, retryPauseMs: 20 }, time.timers);

  expect(pulls).toEqual([[ImageName.fromString(OPENSSH_IMAGE)]]);
});

test("a registry that throttles once is retried after one pause", async () => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller([throttled(), "ok"], time.now);

  await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 40 }, time.timers);

  expect(calls).toEqual([0, 40]);
});

test("repeated rate limiting is retried until the pull succeeds within the budget", async () => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller(
    [
      dockerError(429, "unexpected", "toomanyrequests: You have reached your pull rate limit"),
      dockerError(500, "server error", "toomanyrequests: slow down"),
      dockerError(503, "server error", "service unavailable"),
      "ok",
    ],
    time.now,
  );

  await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 5 }, time.timers);

  expect(calls).toEqual([0, 5, 10, 15]);
});

test.each([
  ["ECONNRESET", "socket hang up"],
  ["EPIPE", "write EPIPE"],
  ["ETIMEDOUT", "connect ETIMEDOUT"],
  ["EAI_AGAIN", "getaddrinfo EAI_AGAIN docker"],
])("a Docker connection dropped with %s is retried", async (code, message) => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller([transportError(code, message), "ok"], time.now);

  await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 5 }, time.timers);

  expect(calls).toEqual([0, 5]);
});

test.each([
  ["manifest unknown", dockerError(404, "no such container", "manifest unknown: manifest unknown")],
  [
    "not found",
    dockerError(404, "no such container", "pull access denied, repository does not exist"),
  ],
  ["unauthorized", dockerError(401, "unauthorized", "unauthorized: authentication required")],
  ["forbidden", dockerError(403, "forbidden", "forbidden: access to the resource is forbidden")],
  ["denied behind a 500", dockerError(500, "server error", "denied: requested access is denied")],
  ["unknown manifest behind a 500", dockerError(500, "server error", "manifest unknown")],
  [
    "unknown repository name behind a 500",
    dockerError(500, "server error", "name unknown: repository name not known to registry"),
  ],
  [
    "status 404 with a retry-after text",
    dockerError(404, "no such container", "repository gone, retry-after: 30s"),
  ],
  [
    "status 401 with a rate limit text",
    dockerError(401, "unexpected", "anonymous pulls hit the rate limit, sign in"),
  ],
  ["status 403 with a toomanyrequests text", dockerError(403, "unexpected", "toomanyrequests")],
  [
    "a refused Docker connection",
    transportError("ECONNREFUSED", "connect ECONNREFUSED /var/run/docker.sock"),
  ],
])("a permanent refusal (%s) fails at once with its reason", async (_name, refusal) => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller([refusal, "ok"], time.now);

  const failure = await pullImage(puller, { timeoutMs: 1_000, retryPauseMs: 5 }, time.timers).catch(
    (error: unknown) => error,
  );

  expect(calls).toHaveLength(1);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain("OpenSSH fixture did not start");
  expect((failure as Error).message).toContain(refusal.message.trim());
  expect((failure as Error).cause).toBe(refusal);
});

test("an exhausted budget reports the last of several failures and stops retrying", async () => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller(
    [
      throttled(),
      dockerError(429, "unexpected", "toomanyrequests: slow down"),
      transportError("ECONNRESET", "socket hang up"),
      "ok",
    ],
    time.now,
  );

  const failure = await pullImage(puller, { timeoutMs: 30, retryPauseMs: 10 }, time.timers).catch(
    (error: unknown) => error,
  );

  expect((failure as Error).message).toMatch(
    /did not finish within 30 ms; last failure: socket hang up$/,
  );
  expect(calls).toEqual([0, 10, 20]);
  await settleTimers();
  expect(calls).toHaveLength(3);
});

test("a pause that wakes up past the deadline starts no new attempt", async () => {
  const time = virtualTime({ oversleepMs: 500 });
  const { puller, calls } = scriptedPuller([throttled(), "ok"], time.now);

  const failure = await pullImage(puller, { timeoutMs: 100, retryPauseMs: 10 }, time.timers).catch(
    (error: unknown) => error,
  );

  expect(calls).toEqual([0]);
  expect((failure as Error).message).toMatch(
    /did not finish within 100 ms; last failure: .*retry-after/,
  );
});

test("a pause longer than the budget ends at the deadline", async () => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller([throttled(), "ok"], time.now);

  const failure = await pullImage(puller, { timeoutMs: 50, retryPauseMs: 600 }, time.timers).catch(
    (error: unknown) => error,
  );

  expect((failure as Error).message).toMatch(/did not finish within 50 ms; last failure: /);
  expect(calls).toEqual([0]);
  expect(time.now()).toBe(50);
});

test("a pull that never settles fails at the deadline with no failure reason", async () => {
  const time = virtualTime();
  const { puller, calls } = scriptedPuller(["never"], time.now);

  const failure = await pullImage(puller, { timeoutMs: 50, retryPauseMs: 10 }, time.timers).catch(
    (error: unknown) => error,
  );

  expect((failure as Error).message).toMatch(/did not finish within 50 ms$/);
  expect(calls).toEqual([0]);
  expect(time.now()).toBe(50);
});
