# ADR 0021: Access Packages and Grant Sources

- Status: Accepted
- Date: 2026-12-12

## Context

A person holds at most one open grant per access item (`access_grant_open_uq`). A second reason to hold the same access, such as a second request, is refused as `already_granted`. Access packages need one access item to be held directly and by several packages at the same time. The connector may revoke the access only when nothing holds it any more, and the level it gives is the highest that any holder asks for. A repeated delivery or two concurrent releases must neither revoke the access early nor keep it forever.

## Decision

One effective `access_grant` row per person and access item stays. The reasons to hold it become rows of `access_grant_source`:

- the direct source (`bundle_grant_id IS NULL`), created together with the grant by request approval, member import or accepted extra access, at most one per grant;
- one source per package grant (`bundle_grant`) that holds the access.

A source is live while `released_at` is null. The grant row holds the union of its live sources. `expires_at` is null when a live source is perpetual and the latest expiry otherwise. `level` is null when no live source has a level. Otherwise it is the highest level on the connector's full ladder: a source without a level counts as the default level of the access item, and a level off the ladder ranks below every other.

`packages/core/src/grants/sources.ts` attaches and releases sources and recomputes the grant under the grant row lock. A release updates only live sources, so a repeated release changes nothing. Releasing the last live source ends the grant with the reason of that release. Readers of grants keep reading one row per pair: reconciliation, drift, coverage, catalog markers, merge, offboarding, recertification and the holder's grant list are unchanged.

Rejected alternatives:

- **A stored reference count on the grant.** A repeated delivery decrements or increments it twice and revokes the access early or never. A number yields neither the highest level nor the latest expiry and loses where the access came from.
- **One grant row per source, with the union computed on read.** Every reader of the grant of a pair would be rewritten for a set of rows: reconciliation, `missing` drift by `grant_id`, coverage, markers, merge, offboarding, recertification and the holder's grant list. Connector synchronization would need a lock per pair.
- **Expanding a package into ordinary request items.** A package would have no shared expiry, extension or revocation, and a shared grant would go away together with the direct one.

## Consequences

Every write path of grants goes through sources. Approval, member import and accepted extra access create the direct source with the grant. Migration `040_access_bundles` backfills one direct source for every `pending`, `active` and `failed` grant. Revocation, expiry, offboarding, closing a failed grant and withdrawal before granting release sources in the transaction of the transition, so a grant in `revoking` or `revoked` has no live source. The invariants are listed in [ARCHITECTURE.md](../ARCHITECTURE.md#4-reliability-guarantees).

A holder gives up only the direct source. While a package still holds the grant, it stays `active` and the response names the packages (`heldBy`). Without a direct source, giving up is refused with `bundle_managed`. An owner, administrator, peer or recertification revocation takes the access away from every source. Extension, a level change and accepting an observed level apply to the direct source and are refused with `bundle_managed` while a package holds the grant. Attaching a package source to a grant that is being revoked or has an open change is refused with `bundle_component_busy`.

Transitions of the whole grant are driven by its status, not by its sources. Manual, peer and recertification revocation, offboarding, closing a failed grant, expiry of the grant and withdrawal before granting release every live source. They move the grant on even when it has no source to release, so a grant row written without sources still ends the usual way. Extension, a level change and accepting an observed level are allowed only without live package sources. They write the direct source and the grant row together, so the grant keeps mirroring that source. The grant is recomputed from its live sources only where a release may leave other sources behind: giving up while a package holds the grant, expiry of one source and releasing one package.

Expiry checks the grant and each live source. A source whose expiry has passed is released as `expired` while the others keep the grant. When the last one goes, the grant follows the effective-mode expiry rules. Notifications stay per grant.
