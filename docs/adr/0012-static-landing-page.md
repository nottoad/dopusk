# ADR-0012: Static Astro Build for the Landing Page

- **Status:** Accepted
- **Date:** 2026-12-05
- **Tracking issue:** #239

## Context

The landing page renders English and Russian copy and shared UI styles to
static HTML. Its Vite build uses a custom plugin to assemble pages from HTML
strings. Adding more sections or local interactions would extend that plugin
and its string templates.

## Decision

Use Astro layouts and components to pre-render the pages at build time with
`output: "static"`. Keep copy in the existing locale modules and keep Vite
and Tailwind for the shared styles. Publish the build to Cloudflare Workers
Static Assets with the existing Wrangler configuration.

Use `build.format: "preserve"` because Cloudflare needs `ru/404.html` and
`directory` would emit `ru/404/index.html`.

The existing theme and 404 language scripts stay inline with their SHA-256
hashes in the page CSP. Styles are emitted as files. The demo remains a
separate build under `/demo/`.

An SSR adapter would introduce a request-time runtime for pages that can be
built ahead of time. Client islands are deferred until an interaction needs
one.

## Consequences

Page structure lives in `.astro` components and the build emits static files
for the existing site paths. `site:check` validates the output CSP, links
and resources. Reverting the migration restores the previous Vite build.
