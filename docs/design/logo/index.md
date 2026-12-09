---
title: "Logo"
description: "The dopusk d-key sign, wordmark, app icons and PNG exports."
---

The "d-key" sign stands in for the first letter of the wordmark; "opusk" is IBM Plex Sans 600, outlined. Colors come from [packages/ui/src/styles/tokens.css](https://github.com/nottoad/dopusk/blob/main/packages/ui/src/styles/tokens.css): ink `--ink`, key bits `--accent`, tile `--card` with a `--line` border. The sign itself is `signMark()` in [packages/ui/src/art/dopusk-art.ts](https://github.com/nottoad/dopusk/blob/main/packages/ui/src/art/dopusk-art.ts).

| File | Use |
|---|---|
| `wordmark.svg`, `wordmark-dark.svg` | README, docs, sidebar (light and dark themes) |
| `sign.svg`, `sign-dark.svg` | the sign alone, transparent background |
| `sign-mono.svg` | single-color sign for print and stamps |
| `app-icon.svg`, `app-icon-dark.svg` | sign on a tile: app and social icons |
| `favicon.ico` | 16, 32, 48 px tile |
| `png/sign[-dark]-N.png` | 16, 24, 32, 40, 48, 56, 64, 128, 256 px |
| `png/app-icon[-dark]-N.png` | 32, 180 (Apple touch), 192, 512 (PWA) px |
| `png/wordmark[-dark]@Nx.png` | wordmark at 1x, 2x, 4x |

Do not recolor, stretch or add effects. Keep clear space of at least the stem width around the sign.
