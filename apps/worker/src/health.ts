type WorkerHealthPayload =
  { readonly status: "ok" } | { readonly status: "stopped"; readonly queue: "stopped" };

export interface WorkerHealthOptions {
  isQueueRunning: () => boolean;
}

const HEALTH_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
} as const;

export function createWorkerHealthHandler(
  options: WorkerHealthOptions,
): (request: Request) => Response {
  return (request: Request): Response => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (pathname === "/healthz" && (request.method === "GET" || request.method === "HEAD")) {
      const running = options.isQueueRunning();
      const body: WorkerHealthPayload = running
        ? { status: "ok" }
        : { status: "stopped", queue: "stopped" };
      return new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
        status: running ? 200 : 503,
        headers: HEALTH_HEADERS,
      });
    }
    return new Response(
      request.method === "HEAD"
        ? null
        : JSON.stringify({ code: "not_found", message: "Not found" }),
      {
        status: 404,
        headers: HEALTH_HEADERS,
      },
    );
  };
}
