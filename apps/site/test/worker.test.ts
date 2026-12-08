import { describe, expect, it } from "bun:test";
import worker, {
  type AnalyticsEngineDataPoint,
  DEMO_SCREEN_CODES,
  type SiteEnv,
} from "../src/worker.ts";

function createTestEnv(assetResponse: (request: Request) => Response): {
  env: SiteEnv;
  points: AnalyticsEngineDataPoint[];
} {
  const points: AnalyticsEngineDataPoint[] = [];
  const env: SiteEnv = {
    ASSETS: {
      async fetch(input) {
        const req = input instanceof Request ? input : new Request(input);
        return assetResponse(req);
      },
    },
    SITE_ANALYTICS: {
      writeDataPoint(event) {
        if (event) points.push(event);
      },
    },
  };
  return { env, points };
}

function htmlResponse(status = 200, contentType = "text/html; charset=utf-8"): Response {
  return new Response("<!doctype html><html></html>", {
    status,
    headers: { "content-type": contentType },
  });
}

describe("site worker page views", () => {
  for (const [pathname, expectedCode] of [
    ["/", "home_en"],
    ["/ru/", "home_ru"],
    ["/zh/", "home_zh"],
    ["/demo/", "demo"],
  ] as const) {
    it(`counts GET ${pathname} as ${expectedCode} on 200 HTML`, async () => {
      const { env, points } = createTestEnv(() => htmlResponse(200));
      const request = new Request(
        `https://dopusk.dev${pathname}?utm_source=secret&token=abc#frag`,
        {
          method: "GET",
          headers: {
            "cf-connecting-ip": "192.0.2.10",
            "user-agent": "example-browser/1.0",
            referer: "https://external.example/ref",
            cookie: "session=secret-cookie",
          },
        },
      );

      const response = await worker.fetch(request, env);
      expect(response.status).toBe(200);
      expect(points).toEqual([
        {
          blobs: ["page_view", expectedCode],
          doubles: [1],
          indexes: ["page_view"],
        },
      ]);
      const serialized = JSON.stringify(points);
      expect(serialized).not.toContain("192.0.2.10");
      expect(serialized).not.toContain("example-browser");
      expect(serialized).not.toContain("external.example");
      expect(serialized).not.toContain("secret-cookie");
      expect(serialized).not.toContain("utm_source");
    });
  }

  it("ignores trailing-slash redirects, 404s, non-HTML responses, and HEAD requests", async () => {
    const cases: Array<{ url: string; method?: string; response: Response }> = [
      {
        url: "https://dopusk.dev/ru",
        response: new Response(null, { status: 308, headers: { location: "/ru/" } }),
      },
      {
        url: "https://dopusk.dev/zh",
        response: new Response(null, { status: 308, headers: { location: "/zh/" } }),
      },
      {
        url: "https://dopusk.dev/demo",
        response: new Response(null, { status: 308, headers: { location: "/demo/" } }),
      },
      {
        url: "https://dopusk.dev/ru/",
        response: new Response(null, { status: 308, headers: { location: "/ru/" } }),
      },
      {
        url: "https://dopusk.dev/missing",
        response: htmlResponse(404),
      },
      {
        url: "https://dopusk.dev/",
        response: htmlResponse(404),
      },
      {
        url: "https://dopusk.dev/",
        response: new Response("body { color: red; }", {
          status: 200,
          headers: { "content-type": "text/css; charset=utf-8" },
        }),
      },
      {
        url: "https://dopusk.dev/",
        method: "HEAD",
        response: htmlResponse(200),
      },
    ];

    for (const testCase of cases) {
      const { env, points } = createTestEnv(() => testCase.response);
      const response = await worker.fetch(
        new Request(testCase.url, { method: testCase.method ?? "GET" }),
        env,
      );
      expect(response.status).toBe(testCase.response.status);
      expect(points).toEqual([]);
    }
  });

  it("serves pages cleanly when SITE_ANALYTICS binding is omitted", async () => {
    const env: SiteEnv = {
      ASSETS: {
        async fetch() {
          return htmlResponse(200);
        },
      },
    };
    const response = await worker.fetch(new Request("https://dopusk.dev/"), env);
    expect(response.status).toBe(200);
  });
});

describe("site worker POST /_stats", () => {
  it("records every allowed DemoScreenCode and strips all request metadata", async () => {
    for (const screen of DEMO_SCREEN_CODES) {
      const { env, points } = createTestEnv(() => htmlResponse(404));
      const response = await worker.fetch(
        new Request("https://dopusk.dev/_stats?visitor=123", {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cf-connecting-ip": "198.51.100.7",
            "user-agent": "sensitive-ua",
            referer: "https://dopusk.dev/demo/#/people/42",
            cookie: "sid=do-not-log",
          },
          body: JSON.stringify({ screen }),
        }),
        env,
      );

      expect(response.status).toBe(204);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
      expect(points).toEqual([
        {
          blobs: ["demo_screen", screen],
          doubles: [1],
          indexes: ["demo_screen"],
        },
      ]);
      const serialized = JSON.stringify(points);
      expect(serialized).not.toContain("198.51.100.7");
      expect(serialized).not.toContain("sensitive-ua");
      expect(serialized).not.toContain("do-not-log");
      expect(serialized).not.toContain("visitor=123");
      expect(serialized).not.toContain("/people/42");
    }
  });

  it("rejects non-POST methods with 405", async () => {
    const { env, points } = createTestEnv(() => htmlResponse(200));
    const response = await worker.fetch(
      new Request("https://dopusk.dev/_stats", { method: "GET" }),
      env,
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(points).toEqual([]);
  });

  it("rejects non-JSON content types with 415", async () => {
    const { env, points } = createTestEnv(() => htmlResponse(200));
    for (const contentType of ["text/plain", "application/jsonx", ""]) {
      const headers: Record<string, string> = {};
      if (contentType) headers["content-type"] = contentType;
      const response = await worker.fetch(
        new Request("https://dopusk.dev/_stats", {
          method: "POST",
          headers,
          body: JSON.stringify({ screen: "dashboard" }),
        }),
        env,
      );
      expect(response.status).toBe(415);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(points).toEqual([]);
  });

  it("rejects oversized payloads by declared Content-Length and actual byte length with 413", async () => {
    const { env, points } = createTestEnv(() => htmlResponse(200));

    const declaredOver = await worker.fetch(
      new Request("https://dopusk.dev/_stats", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "129",
        },
        body: JSON.stringify({ screen: "dashboard" }),
      }),
      env,
    );
    expect(declaredOver.status).toBe(413);

    const exactLimit = JSON.stringify({ screen: "dashboard" }).padEnd(128, " ");
    const exactOk = await worker.fetch(
      new Request("https://dopusk.dev/_stats", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: exactLimit,
      }),
      env,
    );
    expect(exactOk.status).toBe(204);

    const actualOver = JSON.stringify({ screen: "dashboard" }).padEnd(129, " ");
    const overResponse = await worker.fetch(
      new Request("https://dopusk.dev/_stats", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "32" },
        body: actualOver,
      }),
      env,
    );
    expect(overResponse.status).toBe(413);

    // Multibyte UTF-8 exceeding 128 bytes even when JS string length < 128.
    const multibyteOver = JSON.stringify({ screen: "é".repeat(70) });
    expect(multibyteOver.length).toBeLessThan(128);
    const multibyteResponse = await worker.fetch(
      new Request("https://dopusk.dev/_stats", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: multibyteOver,
      }),
      env,
    );
    expect(multibyteResponse.status).toBe(413);
    expect(points).toHaveLength(1);
  });

  it("rejects malformed JSON, unknown screen codes, and extra fields with 400", async () => {
    const { env, points } = createTestEnv(() => htmlResponse(200));
    const invalidBodies = [
      "",
      "{",
      "null",
      "[]",
      JSON.stringify({}),
      JSON.stringify({ screen: "unknown_screen" }),
      JSON.stringify({ screen: "__kit" }),
      JSON.stringify({ screen: "/catalog/42" }),
      JSON.stringify({ screen: 123 }),
      JSON.stringify({ screen: "dashboard", extra: "no" }),
    ];

    for (const body of invalidBodies) {
      const response = await worker.fetch(
        new Request("https://dopusk.dev/_stats", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(points).toEqual([]);
  });
});
