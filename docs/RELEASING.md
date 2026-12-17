---
title: "Releasing dopusk"
description: "How the maintainer cuts a release with the Release workflow, writes release notes and publishes the documentation site."
---

For the maintainer. A release is cut only by the maintainer, with the **Release** workflow (`.github/workflows/release.yml`). Nothing else publishes versions: pushes to `main` publish snapshot images and verified VPN agent artifacts, and tags never trigger a publish. A published release from `main` also publishes the site dopusk.dev: see [The site](#the-site).

## Versions

Releases use CalVer `YYYY.M.MICRO`: `2026.12.1`, `2026.12.2`, `2027.1.1`.

- `YYYY.M` is the **series**: the year and the month without a leading zero. A release from `main` belongs to the current month in UTC.
- `MICRO` starts at 1 in every series and grows with every release, with or without features. It is not a SemVer patch: breaking changes get their own section in the release notes, and a release with new database migrations says so.
- The month has no leading zero because `2026.01.1` is not valid SemVer, and Helm accepts only SemVer chart versions. Versions compare as SemVer: `2026.11.5 < 2026.12.1`.

| Where | Value | Example |
|---|---|---|
| Git tag | `v` + version | `v2026.12.1` |
| GitHub Release | title = version, tag = git tag | `2026.12.1` / `v2026.12.1` |
| Image | version, no `v` | `ghcr.io/nottoad/dopusk:2026.12.1` |
| Chart | `version` = `appVersion` = version, set when packaged | `oci://ghcr.io/nottoad/charts/dopusk --version 2026.12.1` |
| Compose `DOPUSK_VERSION` | version, no `v` | `2026.12.1` |

Image tags:

- `latest` is the last release from `main`. A fix of a past series does not move it.
- The Codespaces dev container runs `docker pull` for `ghcr.io/nottoad/dopusk:latest` before starting the stand. Each release from `main` reaches new and restarted codespaces that use this configuration.
- `main` and `sha-<short>` are snapshots of `main` for development, not for installations.
- The full commit hash is the tag the Release workflow promotes.

The change log is the list of GitHub Releases: no `CHANGELOG.md`, no release commit in `main`.

## Cutting a release

1. Before merging the pull request that prepares the release, run `bun run docs:translations` to inspect translations (`README.ru.md`, `README.zh.md`, `docs/ru/`, `docs/zh/`, and future `docs/<lang>/` mirrors) that have fallen behind their English source so you can update them or ship knowingly.
2. Merge the pull request that prepares the release, including its [written notes](#release-notes). Open Actions → **Release** → **Run workflow**. Choose `main` for a regular release or `release/YYYY.M` for a fix of a past series.
3. The **Plan the release** job takes a minute or two. It refuses, with a reason in the log, when:
   - the commit has no successful push run of **CI** and of **Container Image**. Only a push run publishes and attests the image and VPN agent binaries of the commit, and a pull request run checks a trial merge, not the commit that lands on the branch, so a green pull request is not enough;
   - the run is from a tag, not from a branch;
   - the commit is not on `origin/main` (or on `origin/release/YYYY.M` for a fix);
   - the commit is already released;
   - the commit is on `main` but does not contain the last release from `main`, for example on a re-run of an older run;
   - a branch rule from [Fixing a past series](#fixing-a-past-series) is broken;
   - the notes file for the computed version is missing, lacks a required section, or has open markup that would interfere with the release page;
   - the image tagged with the full commit hash has no provenance attestation from `image.yml` for this commit;
   - the **Container Image** run has no retained `vpn-agent-release` artifact, its binaries do not match the computed version or `SHA256SUMS` (for example, a commit without release notes built in a previous month and released after UTC month rollover, which needs a release-prep commit in the current month), or any asset lacks a provenance attestation from `image.yml` for this commit.

   The run summary shows the tag, the commit and the release page as it will be published. The chart digest reads `pending` in the artifact list and provenance command until Helm pushes the chart after approval.
4. **Plan the release** retains the release notes and verified VPN agent assets for seven days. The **Tag and publish** job waits only for the `release` environment. Review deployments → **Approve** publishes, **Reject** stops: no tag exists yet and the version stays free.
5. After the approval the job:
   - creates the annotated tag with the token of the release app;
   - tags the verified image digest with the version (and `latest` from `main`) without rebuilding it, then checks the digest;
   - packages the chart from the same commit, pushes it to `oci://ghcr.io/nottoad/charts` and attests its provenance;
   - verifies the downloaded VPN agent assets and their provenance from `image.yml`, creates a draft Release, and uploads and checks all three assets before publishing. A release from `main` is marked Latest; a fix of a past series is not;
   - after the GitHub Release is published, publishes `io.github.nottoad/dopusk` to the [MCP Registry](https://registry.modelcontextprotocol.io) for releases from `main` only. It writes the release version to a temporary copy of `server.json`, validates it with the checksum-verified `mcp-publisher`, and authenticates through GitHub OIDC. Leave the template's `version` field as is when preparing releases;
   - the published release starts **Site**, which builds dopusk.dev from the tag and deploys it to Cloudflare. A fix of a past series leaves the site alone.

Release runs are serialized; cancelling a run that waits for approval is safe.

## Release notes

In the pull request that prepares the release, add `docs/releases/<version>.md` and register it at the top of the **Release Notes** group in `docs/docs.json` (newest first). Aim for **300–700 words** (up to ~900 for a major release; 1–3 bullets under `## What's new` and a 3-line `## Upgrade notes` for a patch release with no operator steps), using 1–3 concise sentences per bullet.

Start the file with YAML frontmatter containing `title: "dopusk <version>"` and a one-sentence `description` for the documentation site; the **Release** workflow drops the frontmatter before publishing to GitHub Releases. Use this structure:

```markdown
---
title: "dopusk YYYY.M.MICRO"
description: "One-sentence summary of the main user and operator changes."
---

> [!IMPORTANT]
> *(Optional; only if pre-upgrade steps or breaking changes apply.)* Summary of required action, linking to `#upgrade-notes`.

## What's new

### For users and resource owners
- **Feature name:** What users or owners can now do and why it helps. [Guide](../USER.md#...)

### For administrators and operators
- **Feature or connector change:** Operational capability and constraints in plain language. [Guide](../ADMIN.md#...)

## Upgrade notes

> [!WARNING]
> *(Optional; only for real operational risks or unverified cloud behavior.)*

### Before upgrading
*(Optional; real pre-upgrade actions, removed keys, or incompatibilities only. Do not repeat `What's new` or list migration tables.)*

### New options and defaults
*(Optional; new configuration, Helm, or admin setting keys with their defaults.)*

### API changes
*(Optional; 1–2 lines on breaking contract changes plus a compact summary of new routes and audit events linking to [API reference](../API.md). Do not list every DTO field.)*

### Migrations and rollback
- **Migrations:** `037`–`041` *(or `none`)*
- **Rollback without restore:** `no` *(or `yes` per the rule below)*
- **Procedure:** Follow the [upgrade guide](../INSTALL.md#upgrade) and [database restore runbook](../runbooks/database-restore.md) *(plus 1–3 release-unique steps only; never copy the generic procedure)*.
```

Keep internal development work (`Documentation and maintenance`, test updates, linter cleanups, demo mocks, fixture names) and internal database details (table/column breakdowns, index names, check constraints, lock modes) out of `docs/releases/<version>.md`—those belong in **All changes since vX**. Mention documentation updates only for a new translation or major guide, and mention migrations only by number range and whether a migration locks, rewrites data, or stops on conflict.

Use relative `.md` links from `docs/releases/` (`../ADMIN.md#...`, `../INSTALL.md#upgrade`, `../API.md`, `../runbooks/database-restore.md`) and backticks for repository files outside `docs/`. Never add `github.com/nottoad/dopusk` `blob/` or `tree/` links (`scripts/release/body.ts` rewrites relative `.md` links to `https://docs.dopusk.dev/...` for GitHub Releases). For a full example, see [the notes for 2026.12.11](./releases/2026.12.11.md).

The plan job reads the file at the release commit. It reports the file path and stops before approval or publication if the file or either `## What's new` or `## Upgrade notes` is missing, any `github.com/nottoad/dopusk/(blob|tree)/` link appears, a Markdown or HTML block remains open at the end, frontmatter is unclosed, or `<details>` tags are unbalanced.

The published GitHub Release contains, in order:

1. The written `## What's new` and `## Upgrade notes` with links resolved to `https://docs.dopusk.dev/...`.
2. **Artifacts** with the image, chart, VPN agent binaries, digests and `gh attestation verify` commands.
3. **All changes since vX**, a collapsed list of the non-merge commits since the previous release reachable from the release commit. It keeps the existing groups for breaking changes, features, fixes, performance and maintenance.
4. **Full changelog**, a link to the comparison with the previous release. The first public release ends with “First public release.”

When the planner detects new migrations, it adds their names and `Rollback without restore: no` under **All changes since vX**. For other upgrades, write `Rollback without restore: yes` only after verifying that the release leaves the pg-boss schema unchanged and supports running the previous release against the upgraded database. Use `no` if either condition is unverified.

Read published notes in [GitHub Releases](https://github.com/nottoad/dopusk/releases).

## Fixing a past series

**By default a fix goes forward through `main`.** It is merged by pull request, and the next release from `main` ships it. This also covers an urgent fix of the current month: `main` is that series. So keep `main` releasable: unfinished work is not merged, or stays behind a setting.

A `release/YYYY.M` branch exists only when an installation needs a fix without the features released after its series:

1. Merge the fix into `main` first if `main` has the bug too.
2. Create `release/YYYY.M` from the **last tag of the series**, once per series. In the UI, switch to the tag and create the branch. From the command line:

   ```sh
   gh api repos/Nottoad/dopusk/git/refs -f ref=refs/heads/release/2026.11 \
     -f sha="$(git rev-parse 'v2026.11.4^{commit}')"
   ```

3. The maintainer backports on a branch from `release/YYYY.M`, for example `fix/<issue>-backport-2026.11`. Run `git cherry-pick -x -s -S <commit>`: `-x` records the original commit, `-s` and `-S` add the sign-off and the signature. Open a pull request into `release/2026.11`.
4. After the merge, the push to the branch runs **CI** and **Container Image**, which publishes and attests the image and VPN agent artifacts of the commit.
5. Run **Release** from `release/2026.11`. It ships the next `MICRO` of that series, for example `v2026.11.5`, and does not touch `latest`.

The plan job enforces the rules of a release branch:

| Rule | Why |
|---|---|
| No `release/YYYY.M` of the current month: release it from `main` | Two lines in one series would make `2026.12.3` without the features of `2026.12.2`, and the "upgrade" would roll an installation back |
| The version is the next `MICRO` of the branch series; there is no fourth component | `2026.11.4.1` is not SemVer; a `-hotfix.1` pre-release sorts below `2026.11.4`, and Helm hides it without `--devel` |
| The branch contains the last tag of its series and no later release | Otherwise `2026.11.5` might miss a change of `2026.11.4`, or carry features of a later series |
| No change under `packages/db/src/migrations` since the last tag of the series | Migrations run in order: an extra migration in `2026.11.5` breaks the upgrade to `2026.12.x`. A fix that needs a schema change ships from `main` only |

Supported series: the latest release. A fix to a past series is the maintainer's decision. A `release/*` branch lives as long as its series is supported and is never deleted.

## When a run fails

- **Plan the release** failed: nothing was published. Fix the cause and run **Release** again.
- **Tag and publish** failed after the tag was created: use **Re-run failed jobs** within seven days, while the notes and verified agent artifacts retained by the release run are kept (source artifacts in **Container Image** are kept for 90 days). Do not use "Re-run all jobs": the plan job refuses a commit that already carries a tag. On a re-run:
  - the tag step accepts a tag that already points at the same commit and refuses one that points elsewhere;
  - the image is tagged again with the same digest;
  - the chart is packaged and pushed again under the same version.
  - a draft from the same run is resumed using the retained bytes; matching assets are reused, empty `starter` records left by failed uploads are removed and retried, and mismatched or unexpected assets stop publication.
  - the MCP Registry lookup skips publication when the registry confirms the same server name and version. If the registry step fails, the job fails and the GitHub Release stays published. Use **Re-run failed jobs** to retry the registry step as part of the same job.
- A version taken by a tag without a published release is not reused: the next run takes the next `MICRO`. A gap in the numbers is fine.

If the job can no longer be rerun, the maintainer can publish the current Latest release to the registry manually. Use the checkout for that release tag and the `mcp-publisher` version pinned in its workflow, with the checksum verified. Set `VERSION` to the published version without the `v` prefix before rendering the temporary manifest.

```sh
manifest_dir=$(mktemp -d) &&
  bun scripts/release/prepare-mcp-server.ts "$VERSION" "$manifest_dir/server.json"
```

If the script prints `publish=true`, run these commands to validate the manifest, sign in through the interactive GitHub flow, and publish.

```sh
mcp-publisher validate "$manifest_dir/server.json" &&
  mcp-publisher login github &&
  mcp-publisher publish "$manifest_dir/server.json"
```

## The site

**Site** (`.github/workflows/site.yml`) builds and checks dopusk.dev on every pull request and publishes the checked build using Wrangler in three cases:

- a release from `main` is published: the site is built from the tag. A fix of a past series leaves the site alone;
- a push to `main` changes one of the files the site is built from; the `paths` filter of the workflow lists them (see `apps/site/README.md`). Other pushes to `main` do not start the workflow;
- a manual run: Actions → **Site** → **Run workflow**, from `main` or from a tag.

So dopusk.dev is the latest release plus the site changes merged into `main` since, and it may show copy for changes that are not released yet.

Cloudflare Workers Static Assets serves the landing pages, demo and custom 404 directly from the build. The site uses the same Wrangler-based deployment as telemetry, with an assets-only configuration (`apps/site/wrangler.jsonc`).

- A new build input joins the `paths` filter in the same pull request.
- Back to the site of a release: **Run workflow** from a tag that contains the Cloudflare deployment. The run uses the workflow file of that tag.
- A failed deploy does not touch the release: **Re-run failed jobs** of the Site run.

### One-time Cloudflare setup

1. In the Cloudflare account with the active `dopusk.dev` zone, go to **Manage account → Account API tokens → Create Token**. Create a dedicated site token with **Account → Workers Scripts → Edit** for that account. See [Account API tokens](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/).
2. Before merging the site workflow, open **GitHub → Settings → Environments → cloudflare**. Under **Deployment branches and tags**, choose **Selected branches and tags** and add a branch rule for `main` and a tag rule for `v*`. Save the site token as the environment secret `CLOUDFLARE_SITE_API_TOKEN` and keep `CLOUDFLARE_ACCOUNT_ID` for the same account. Telemetry uses a separate token in this environment.
3. After the workflow is on `main`, run **Actions → Site → Run workflow** from `main` and confirm that **Deploy site to Cloudflare** passes. The first [`wrangler deploy`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy) creates `dopusk-site`.
4. Keep GitHub Pages published during the cutover. In Cloudflare **DNS → Records**, record the type, name, value, TTL and proxy status of the GitHub Pages records for `dopusk.dev`, then remove those records. Go to **Workers & Pages → dopusk-site → Settings → Domains & Routes → Add → Custom Domain**, enter `dopusk.dev` and select **Add Custom Domain**. Cloudflare creates the DNS record and issues the certificate. See [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
5. Verify that `https://dopusk.dev/`, `/ru/` and `/demo/` return HTTP 200 and that an unknown path returns HTTP 404 with the site's 404 page. If the cutover fails, remove the Custom Domain from the Worker, restore the saved DNS records and verify that GitHub Pages serves `dopusk.dev` over HTTPS again.
6. After the checks pass, go to **GitHub → Settings → Pages**, open the menu next to **Your site is live at** and select **Unpublish site**. See [Unpublishing a GitHub Pages site](https://docs.github.com/en/pages/getting-started-with-github-pages/unpublishing-a-github-pages-site).

## Documentation site (docs.dopusk.dev)

The documentation at `https://docs.dopusk.dev` is built with Mintlify directly from `docs/` using `docs/docs.json`: English at root paths, Russian under `/ru/`, Simplified Chinese under `/zh/`, and Japanese under `/ja/`, with search and sidebar navigation, and no copies of the Markdown files.

### Checks on a pull request

The current Mintlify plan has no preview deployment for a pull request, so the **Mintlify Deployment** status of a pull request stays **skipped**. In its place, the **docs** job of the **CI** workflow runs `mint validate` in `docs/` with the pinned Mintlify CLI ([docs/STACK.md](./STACK.md)) when a pull request changes `docs/` or `ci.yml`. The required check **Check, typecheck, and test** fails when the command fails, so a page that does not build is found before the merge. The command checks the content, the navigation and the configuration, not the links: links are checked after the deployment.

### Deployment

A push to `main` that changes `docs/` publishes the site from `main`, so `docs.dopusk.dev` shows the branch, including changes that are not released yet. The Mintlify GitHub App makes this deployment and names its GitHub environment `staging - docs`. The name is set by the app, and the word "staging" does not make the deployment one: it is the production deployment of the documentation, with no approval step. GitHub shows the deployment with the status **success** once the site is published.

After a deployment, check the site:

- The start pages of the four languages answer HTTP 200: `/`, `/ru`, `/zh` and `/ja`.
- Search finds a page, for example one that the deployment changed.
- The links of the changed pages open.

### One-time Mintlify and DNS setup (maintainer-only)

1. **Connect the Mintlify GitHub App.** Install and authorize the Mintlify GitHub App once on `Nottoad/dopusk` with read/write access as required by Mintlify for deployments.
2. **Set the monorepo subdirectory.** In the Mintlify Dashboard under **Git Settings**, enable the custom subdirectory option (`docs.json` is in a subdirectory) and set the root path to `/docs` (no trailing slash), with `main` as the single production deployment branch (Mintlify binds one repository once per project and tracks a single branch).
3. **Configure the custom domain `docs.dopusk.dev`.** In Mintlify Dashboard → **Settings → Custom Domain**, add `docs.dopusk.dev`. In Cloudflare **DNS → Records** for the `dopusk.dev` zone, add the verification `TXT` records Mintlify displays (`_acme-challenge` / `_cf-custom-hostname`), and only after TXT verification create a **DNS only** (unproxied, grey-cloud) `CNAME` record for `docs` pointing to `cname.mintlify.builders` so Cloudflare Proxy and `Always Use HTTPS` do not block Let's Encrypt TLS certificate issuance.
4. **Release tag versioning.** Do not copy Markdown into versioned folders under `docs/`, and do not configure `release/YYYY.M` branches in Mintlify Git Settings (`Nottoad/dopusk` can only be connected once on `main`, and `release/YYYY.M` branches exist only for backporting fixes to past series, never for regular `vYYYY.M.MICRO` releases). If multi-version switching is needed later for `vYYYY.M.MICRO` release tags, configure `navigation.versions` in `docs.json` (or an automated publishing workflow from release tags) without duplicating Markdown in the source `docs/` directory.

## One-time setup

The maintainer configures this in the organization and repository settings:

- **Release app.** An organization GitHub App with one repository permission, Contents: Read and write, and no webhook, installed on this repository only. In the `release` environment, set the variable `RELEASE_APP_CLIENT_ID` to the **Client ID** from the app's settings before running the updated workflow. The app's private key goes to the secret `RELEASE_APP_PRIVATE_KEY`.
- **`release` environment.** Required reviewer: the maintainer. Deployment branches: `main` and `release/*`.
- **`cloudflare` environment.** See [One-time Cloudflare setup](#one-time-cloudflare-setup).
- **Documentation site (`docs.dopusk.dev`).** See [One-time Mintlify and DNS setup](#one-time-mintlify-and-dns-setup-maintainer-only).
- **Tag rulesets.**
  - Creation of `v*`: bypass for the release app only, with no administrator bypass, so a release tag has one path.
  - Update, deletion and non-fast-forward of `v*`: no bypass.
- **Branch rulesets.** `main CI` requires the four CI checks listed in `CONTRIBUTING.md` on `main`. The `release/*` ruleset requires pull requests, the same four checks with the branch up to date, and verified signatures. It also blocks deletion and force-push. Only the maintainer can create release branches. `branch writes: owner only` lets only the maintainer create, update and delete repository branches other than `main`; `main` changes only through pull requests under the `main` ruleset.
- **Immutable releases.** Enabled: a published release and its tag no longer move.
- **Chart package.** Keep `charts/dopusk` public so anyone can install a published release. If the package needs to be set up again, set its visibility to public in Packages → `charts/dopusk` → Package settings, link the repository and inherit its access.

## Verifying a release

The workflows publish signed provenance to GitHub and GHCR. They skip the optional storage records used by the organization's Linked Artifacts page.

Anyone can check that an image, VPN agent asset or chart was built by this repository from the commit of the release (the image and VPN agent binaries are attested by `image.yml`, and the chart by `release.yml`; see [Download and verify `dopusk-vpn-agent`](./ADMIN.md#download-and-verify-dopusk-vpn-agent) for the VPN agent commands):

```sh
gh attestation verify oci://ghcr.io/nottoad/dopusk:2026.12.1 --repo Nottoad/dopusk \
  --signer-workflow Nottoad/dopusk/.github/workflows/image.yml \
  --source-ref refs/heads/main
gh attestation verify oci://ghcr.io/nottoad/charts/dopusk:2026.12.1 --repo Nottoad/dopusk \
  --signer-workflow Nottoad/dopusk/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

For a patch release cut from a release branch, replace `refs/heads/main` with `refs/heads/release/YYYY.M`.

To check the published chart anonymously, run `HELM_REGISTRY_CONFIG=/dev/null helm show chart oci://ghcr.io/nottoad/charts/dopusk --version 2026.12.1` with the version you want to verify.

After a release from `main`, confirm that `server.version` in the [MCP Registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.nottoad%2Fdopusk/versions/latest) matches the GitHub Release version.
