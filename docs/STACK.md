---
title: "Tech stack"
description: "Pinned runtime, database and library versions, and the one-job-one-library rule."
---

Version selection rules:

- Exact pins in the root `workspaces.catalog`, no `^` or `~`.
- Minimum package age of 7 days at selection time.
- Add a new library only when the task cannot be solved with an existing choice (§2).

---

## 1. Pinned Versions

| Layer | Pin | Notes |
|---|---|---|
| Bun | **1.5.0** (`.tool-versions`, `packageManager`, base image `oven/bun:1.5.0-slim`) | Native runtime, no `bun build --compile` except for the standalone `dopusk-vpn-agent` gateway binary ([ADR-0009](./adr/0009-vpn-module.md), built with `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`); isolated linker; `--env-file` in scripts |
| Container image | `linux/amd64` and `linux/arm64`: base image pinned by multi-arch index digest; built via buildx + QEMU (`docker/setup-qemu-action`) | Native `amd64` and `arm64` CI jobs run the same runtime smoke before publishing; Trivy scans `amd64` |
| Node | **24.22.3** (`.tool-versions`, CI) | Used by Astro, Vitest 5, msw, commitlint, kysely-ctl, Playwright, and the `apps/telemetry` tests (`node --test` with Wrangler) |
| TypeScript | **7.1.2** (`tsgo`) | TanStack Router infers search types from Zod validators |
| Elysia / Eden | **1.4.34** / **1.4.9** | HTTP API and typed client |
| Schemas | zod **4.6.7** | DTOs in `packages/contract` |
| better-auth | **1.7.31** | OIDC (`genericOAuth`) and `admin` plugin; review security changelogs on updates |
| PostgreSQL | **18.7** | Compose and image CI; `testcontainers` uses **18.6** in tests |
| Keycloak | **26.8.4-1** | Test fixture matches target installation version; image pinned by digest |
| Kysely / kysely-ctl | **0.29.10** / **0.22.0** | `pg` **8.23.1** (shared with `pg-boss`); generated table types via `kysely-codegen` **0.20.0** |
| pg-boss | **12.43.0** | Queues, retries, schedules; enqueued inside Kysely transactions (`send(..., { db })`) |
| Elysia plugins | `@elysiajs/openapi` **1.4.17**, `@elysiajs/static` **1.4.12** | OpenAPI from zod schemas (`mapJsonSchema` → `z.toJSONSchema`); SPA serving |
| Configuration | yaml **2.9.1** | Config file parsing; validated with zod |
| LogTape / OpenTelemetry | **2.4.3** / api **1.10.0**, sdk-node **0.303.0**, exporter-prometheus **0.303.0**, exporter-trace-otlp-http **0.303.0** | Prometheus-format metrics exported through OTel |
| Prometheus / Grafana | `prom/prometheus:v3.17.0` / `grafana/grafana:13.4.0` | Rule checks (`promtool`), local stand (`observability`), `deploy/compose/full` |
| Mail catcher | `axllent/mailpit:v1.35.1` | Local stand and `deploy/compose/full` (pinned by digest) for Keycloak and dopusk emails |
| Frontend | React **19.3.1**, Vite **8.4.4**, `@vitejs/plugin-react` **6.3.1**, TanStack Router **1.171.0** / Query **5.108.9** / Form **1.33.6** / Table **9.3.1**, `@tanstack/router-plugin` **1.170.1**, `@base-ui/react` **1.10.0**, Tailwind **4.3.5** + `@tailwindcss/vite` **4.3.5** | SPA (no SSR); zero-dependency `@dopusk/i18n` for RU/EN; native `Intl` for dates and numbers |
| Landing page | Astro **7.5.2** | Pre-renders `apps/site` to static HTML using the shared Vite and Tailwind stack. [ADR-0012](./adr/0012-static-landing-page.md) |
| Email | nodemailer **10.6.8** | SMTP delivery for participant emails; `packages/notify` / `worker` only |
| QR codes | qr **0.7.2** | Zero-dependency, MIT OR Apache-2.0, npm provenance attestation. The worker renders WireGuard and AmneziaWG profile QR codes as PNG via `node:zlib` for email. The download panel renders SVG QR codes from the profile assembled in the tab. Tests use `qr/decode.js`. [ADR-0009](./adr/0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download) |
| Browser ML-KEM fallback | `@noble/post-quantum` **0.8.0** | Pure JavaScript, MIT, npm provenance attestation. `apps/web` loads it lazily, for ML-KEM-768 only, when native WebCrypto `ML-KEM-768` is unavailable. Not independently audited per upstream: self-audited at 0.6.1; QuantaKrypto reviewed 0.7.0 and rechecked its fixes on 0.7.1, both before the 0.8.0 ML-KEM rewrite. No constant-time claim. [ADR-0009](./adr/0009-vpn-module.md#8-post-quantum) |
| Testing | `bun test` + `@types/bun` **1.5.0**; `testcontainers` and `@testcontainers/postgresql` **12.2.3**; Vitest **5.1.2** + happy-dom **21.0.4** + `@testing-library/react` **16.3.3** + `@testing-library/dom` **10.4.2** + `msw` **3.0.12**; Playwright **1.66.1** | Test scope per [docs/TESTING.md](./TESTING.md) ("Tests — minimum") |
| Site and telemetry receiver | Wrangler **4.176.0** | Cloudflare Static Assets deployment for the site, and Cloudflare Worker deployment, D1 migrations, generated runtime types, and local integration tests for the receiver |
| Documentation site checks | Mintlify CLI (`mint`) **4.3.121** | Validates `docs/` on a pull request that changes it: `mint validate` runs in `docs/` through `npx --yes` on Node, in the `docs` job of `.github/workflows/ci.yml`. Not a workspace dependency: nothing is added to `package.json` or `bun.lock` |
| Linting and commits | Biome **2.6.11**, lefthook **2.3.3**, commitlint **21.3.0** | Conventional Commits + DCO `Signed-off-by` |

---

## 2. One Job — One Library

| Job | Chosen library | Do not add |
|---|---|---|
| HTTP API and client types | Elysia + Eden Treaty | Express, Fastify, tRPC, axios |
| Sign-in and sessions | better-auth (OIDC, admin) | Custom auth |
| DB queries and migrations | Kysely + kysely-ctl | Prisma, Drizzle, TypeORM |
| Queue and scheduling | pg-boss + outbox | BullMQ, Redis, Temporal, node-cron |
| Logs, traces, metrics | LogTape + OpenTelemetry | pino, prom-client |
| Forms and tables | TanStack Form / Table | react-hook-form, AG Grid |
| UI primitives | Base UI + Tailwind CSS | MUI, Chakra |
| Static landing page generation | Astro | Next.js, Eleventy, custom HTML generator |
| SMTP email | nodemailer | emailjs, `@upyo/smtp`, custom SMTP clients, HTTP mail APIs |
| QR codes | qr | qrcode, lean-qr, uqr, qrcode-generator, custom QR encoders |
| Browser ML-KEM-768 fallback | `@noble/post-quantum` | WASM KEM libraries, alternate ML-KEM packages, custom KEM implementations |

The Settings page is the one exception to TanStack Form: it keeps its form state in a small reducer (`apps/web/src/features/settings/settingsFormSync.ts`), because the base revision and the edited values must change together in one step (#613). Other forms use TanStack Form.

`dopusk` does not use NATS, Valkey, S3, or AI agents in MVP.
