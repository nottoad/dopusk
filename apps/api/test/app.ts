import type { ContractHandlers } from "@dopusk/contract";
import { type ApiApp, type ApiDeps, createApp } from "../src/index";

interface TestApiDeps extends Omit<ApiDeps, "auth" | "overrideHandlers"> {
  handlers?: Partial<ContractHandlers>;
}

export function createTestApp({ handlers, ...deps }: TestApiDeps): ApiApp {
  return createApp({
    ...deps,
    auth: {
      handler: () => {
        throw new Error("This test must configure sign-in before using an auth route");
      },
    },
    resolveActor: deps.resolveActor ?? (async () => null),
    overrideHandlers: (defaults) => ({ ...defaults, ...handlers }),
  });
}

export async function startHttpTestApp<T extends { app: ApiApp }>(
  configure: (baseUrl: string) => T | Promise<T>,
) {
  // Auth needs the bound origin before its request handler can be built.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  const baseUrl = server.url.origin;

  try {
    const { app, ...fixture } = await configure(baseUrl);
    server.reload({ fetch: app.handle });
    return {
      ...fixture,
      baseUrl,
      stop: async () => {
        try {
          await server.stop();
        } finally {
          await app.stop();
        }
      },
    };
  } catch (error) {
    await server.stop(true);
    throw error;
  }
}
