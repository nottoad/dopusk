# syntax=docker/dockerfile:1

# The digest is of the multi-platform index (amd64 and arm64), not of one platform manifest.
ARG BUN_IMAGE=oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d

FROM ${BUN_IMAGE} AS web-builder
WORKDIR /app

COPY package.json bun.lock bunfig.toml tsconfig.base.json tsconfig.json ./
COPY apps ./apps
COPY packages ./packages

RUN bun install --frozen-lockfile --ignore-scripts \
  && bun run --cwd apps/web build

FROM ${BUN_IMAGE} AS deps
WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY apps ./apps
COPY packages ./packages

RUN bun install --frozen-lockfile --production --ignore-scripts \
  --filter '!@dopusk/testing' --filter '!@dopusk/web' --filter '!@dopusk/ui' \
  && rm -rf \
    apps/*/test \
    packages/*/test \
    packages/*/testing \
    packages/*/scripts \
    packages/testing \
    packages/ui \
    apps/web \
  && bun -e ' \
    import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync } from "node:fs"; \
    import { dirname, resolve } from "node:path"; \
    const forbidden = /^(?:typescript|vite|vitest|happy-dom|msw|testcontainers|playwright|@playwright\/|@testcontainers\/|@vitest\/|@typescript\/|@mswjs\/|@msw\/)/; \
    function cleanNodeModules(dir) { \
      if (!existsSync(dir)) return []; \
      const targets = []; \
      for (const entry of readdirSync(dir)) { \
        if (entry.startsWith(".")) continue; \
        const full = `${dir}/${entry}`; \
        if (entry.startsWith("@")) { \
          if (!existsSync(full)) continue; \
          for (const sub of readdirSync(full)) { \
            const subFull = `${full}/${sub}`; \
            if (forbidden.test(`${entry}/${sub}`)) { \
              rmSync(subFull, { recursive: true, force: true }); \
            } else { \
              targets.push(subFull); \
            } \
          } \
        } else if (forbidden.test(entry)) { \
          rmSync(full, { recursive: true, force: true }); \
        } else { \
          targets.push(full); \
        } \
      } \
      return targets; \
    } \
    const roots = [ \
      ...readdirSync("/app/apps").map((d) => `/app/apps/${d}/node_modules`), \
      ...readdirSync("/app/packages").map((d) => `/app/packages/${d}/node_modules`), \
    ]; \
    const keep = new Set(); \
    const queue = [...roots]; \
    while (queue.length > 0) { \
      const nm = queue.pop(); \
      for (const p of cleanNodeModules(nm)) { \
        if (!lstatSync(p).isSymbolicLink()) continue; \
        const target = resolve(dirname(p), readlinkSync(p)); \
        const match = target.match(/^(\/app\/node_modules\/\.bun\/[^/]+)/); \
        if (match && !keep.has(match[1])) { \
          keep.add(match[1]); \
          queue.push(`${match[1]}/node_modules`); \
        } \
      } \
    } \
    for (const entry of readdirSync("/app/node_modules/.bun")) { \
      if (entry === "node_modules") continue; \
      const full = `/app/node_modules/.bun/${entry}`; \
      if (!keep.has(full)) { \
        rmSync(full, { recursive: true, force: true }); \
      } \
    } \
    cleanNodeModules("/app/node_modules/.bun/node_modules"); \
  ' \
  && find /app/node_modules -xtype l -delete \
  && find /app/node_modules/.bun/node_modules -type d -empty -delete

FROM ${BUN_IMAGE} AS runtime

LABEL org.opencontainers.image.title="dopusk" \
  org.opencontainers.image.description="Access that is requested, approved, granted and revoked on time" \
  org.opencontainers.image.source="https://github.com/nottoad/dopusk" \
  org.opencontainers.image.licenses="Apache-2.0"

RUN export DEBIAN_FRONTEND=noninteractive \
  && apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
  DOPUSK_PORT=3000 \
  DOPUSK_HOST=0.0.0.0 \
  DOPUSK_STATIC_DIR=/app/apps/web/dist

COPY --from=deps /app/package.json /app/bunfig.toml ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps ./apps
COPY --from=deps /app/packages ./packages
COPY --from=web-builder /app/apps/web/dist ./apps/web/dist

RUN printf '#!/bin/sh\nexec bun run /app/apps/cli/src/main.ts "$@"\n' > /usr/local/bin/dopusk \
  && chmod 0755 /usr/local/bin/dopusk \
  && chmod -R a+rX /app

EXPOSE 3000

USER bun

ENTRYPOINT ["dopusk"]
CMD ["api"]
