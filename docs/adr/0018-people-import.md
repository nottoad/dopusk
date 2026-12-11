# ADR 0018: Import People from Account Snapshots

- Status: Accepted
- Date: 2026-12-10

## Context

An account in a system snapshot does not necessarily belong to a person in dopusk. Importing members of a catalog group creates people, but cannot create a person for an account outside those groups. An administrator needs to invite those account holders without creating catalog entries or grants.

## Decision

An administrator previews and applies a selection of accounts from a configured system with an account directory. Derived directories and systems whose member import requires an existing link are not sources. The operation shares the matching, account lists and duplicate rules of member import. It excludes disabled and non-human accounts, external users, invitations and accounts already used for sign-in. New people are active. There are no catalog items, grants, queue tasks or notifications.

The import records `person.imported` for each created or linked person in the same transaction. A newly created person receives an account link marked with `person_imported_at`; a link to an existing person does not. This mark lets the selected identity account sign in under `closed`, even without a confirmed email, subject to the same address condition as an imported grant. Unlinking removes the mark. For each sign-in provider system, merge preserves an already trusted link without granting trust to an untrusted one.

Matching uses only confirmed snapshot email for `auth.identitySystem` and uses the snapshot email for other systems, as member import does. When the source is another configured sign-in provider, a newly created person's snapshot email is also recorded in that account's `synced_email`. The administrator selected the account, so its import mark must preserve sign-in for that holder even when the provider does not supply an email verification flag.

## Consequences

Importing an identity account invites its holder to sign in. The administrator chooses each account, including whether to create a possible duplicate. Later profile synchronization fills confirmed identity information. Reconciliation of a linked account is unchanged, so account disabling follows the normal offboarding flow. Automatic import is deferred.
