import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { DockerImageClient } from "testcontainers/build/container-runtime/clients/image/docker-image-client";
import { OPENSSH_IMAGE, pullImage } from "../testing";

// The image client getContainerRuntimeClient() builds, over the dockerode copy testcontainers ships with,
// pointed at a local stand-in for the Docker Engine API rather than the process-wide Docker host.
type Dockerode = ConstructorParameters<typeof DockerImageClient>[0];
const Dockerode: new (options: { host: string; port: number }) => Dockerode = createRequire(
  import.meta.resolve("testcontainers"),
)("dockerode");

type PresenceAnswer = "present" | "missing" | "failing" | "dropped" | "stalled";

const inspectPath = `/images/${OPENSSH_IMAGE}/json`;
const engine = { answers: [] as PresenceAnswer[], requests: [] as string[] };
const sockets = new Set<Socket>();

const server = createServer((request, response) => {
  const path = (request.url ?? "").split("?")[0] ?? "";
  engine.requests.push(`${request.method} ${path}`);
  response.setHeader("connection", "close");
  response.setHeader("content-type", "application/json");
  if (request.method === "POST" && path === "/images/create") {
    response.end(`${JSON.stringify({ status: "Pull complete" })}\n`);
    return;
  }
  if (request.method !== "GET" || !/^\/images\/.+\/json$/.test(path)) {
    response.writeHead(404).end(JSON.stringify({ message: "page not found" }));
    return;
  }
  const answer = engine.answers.length > 1 ? engine.answers.shift() : engine.answers[0];
  if (answer === "present") {
    response.end(JSON.stringify({ Id: "sha256:0123", RepoDigests: [OPENSSH_IMAGE] }));
  } else if (answer === "missing") {
    response.writeHead(404).end(JSON.stringify({ message: `No such image: ${OPENSSH_IMAGE}` }));
  } else if (answer === "failing") {
    response.writeHead(500).end(JSON.stringify({ message: "internal error" }));
  } else if (answer === "dropped") {
    request.socket.destroy();
  }
});
server.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
});

let port = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(() => {
  for (const socket of sockets) {
    socket.destroy();
  }
  engine.answers = [];
  engine.requests = [];
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function imageClient(...answers: PresenceAnswer[]) {
  engine.answers = answers;
  return new DockerImageClient(
    new Dockerode({ host: "127.0.0.1", port }),
    "https://index.docker.io/v1/",
  );
}

test("an image Docker already holds by the pinned digest is not pulled", async () => {
  await pullImage(imageClient("present"), { timeoutMs: 5_000, retryPauseMs: 10 });

  expect(engine.requests).toEqual([`GET ${inspectPath}`]);
});

test("an image Docker lacks is checked once and pulled", async () => {
  await pullImage(imageClient("missing"), { timeoutMs: 5_000, retryPauseMs: 10 });

  expect(engine.requests).toEqual([`GET ${inspectPath}`, "POST /images/create"]);
});

test.each([
  ["fails once with status 500", "failing"],
  ["drops the connection before answering", "dropped"],
] as const)("a presence check that %s is retried", async (_name, answer) => {
  await pullImage(imageClient(answer, "present"), { timeoutMs: 5_000, retryPauseMs: 10 });

  expect(engine.requests).toEqual([`GET ${inspectPath}`, `GET ${inspectPath}`]);
});

test("a presence check that never answers fails at the pull deadline", async () => {
  const started = performance.now();
  const outcome = await Promise.race([
    pullImage(imageClient("stalled"), { timeoutMs: 50, retryPauseMs: 10 }).then(
      () => "resolved",
      (error: unknown) => error,
    ),
    sleep(1_000).then(() => "still pending"),
  ]);
  const elapsed = performance.now() - started;

  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toMatch(/did not finish within 50 ms$/);
  expect(elapsed).toBeLessThan(500);
  expect(engine.requests).toEqual([`GET ${inspectPath}`]);
});
