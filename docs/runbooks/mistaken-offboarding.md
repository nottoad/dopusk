---
title: "Mistaken offboarding"
description: "Reactivate a person who was offboarded by mistake and restore their sign-in and external accounts."
---

## Symptoms

- A person was offboarded by mistake.
- On their **People** card, their status is **Offboarded** (`person.status = 'disabled'`), **Sign-in** shows **Blocked** (`auth_user.banned = true`), linked external accounts are marked **Disabled** (`external_account.disabled_at` set), pending requests were cancelled, and active grants were revoked or are `revoking`.
- In Keycloak, the roles assigned directly to the account are gone: it keeps only the realm default role and the roles listed in `connection.directRoles.keep`.
- There is no undo route in the web panel.

## Steps

### 1. Confirm the person's `login`

Open **People** (enable **Show offboarded**) and copy the person's **Login**, or list users from an `api` pod:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
```

If any offboarding jobs are still running, wait for them to finish (`worker` prioritizes `disable_account` and `sync_grant` revocations) before reactivating so in-flight jobs do not race with the enabling tasks.

### 2. Reactivate the person in dopusk via CLI

Run `dopusk admin reactivate <login>` in an `api` pod:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
```

This command runs in one transaction, sets `person.status` to `active` (`disabled_at = null`), unblocks `auth_user` (`banned = false`, `ban_reason = null`, `ban_expires = null`), records `person.reactivated` and `cli.command` in `audit_event`, and queues an `enable_account` task for each account that dopusk disabled in a system whose connector can enable accounts (Keycloak, GitLab). For systems without that capability, it clears `external_account.disabled_at` at once.

Revoked grants and the direct roles removed by offboarding are not restored: access comes back through new requests (see step 4).

### 3. Check that the accounts are enabled

`worker` runs the `enable_account` tasks and enables each account in its system. Keycloak sets **Enabled** to `ON`. GitLab unblocks the user, and only from the `blocked` state. When a task succeeds, dopusk clears `external_account.disabled_at`. If the person is offboarded again before a task runs, the task is skipped and the account stays disabled.

1. Wait until the person's `enable_account` tasks are `done`. Ask the person to test SSO sign-in (since offboarding ended their active sessions).

   ```sql
   SELECT t.system_id, t.status, t.attempts, t.last_error
   FROM outbox_task t
   WHERE t.operation = 'enable_account' AND t.person_id = <person id>;
   ```

2. If a task failed, read its `last_error` (the queue is described in [Connector failure and job queue growth](./connector-failure-queue-backlog.md)). A protected account is never changed by dopusk: handle it in the system. A GitLab user blocked by LDAP (`account_ldap_blocked`) or banned (`account_banned`) is not unblocked by dopusk: fix it in GitLab. After fixing, run `dopusk admin reactivate <login>` again. It queues the tasks for the accounts that are still marked as disabled.
3. **Tailscale**. dopusk cannot restore the user: on the admin console's **Users** page, find the suspended
   account and choose **Restore user**. Check the person's existing devices
   and credentials. Restoration can reactivate unexpired API tokens and auth
   keys. Rotate any credentials that should stay revoked. See
   [Restoring users](https://tailscale.com/docs/features/sharing/how-to/remove-team-members#restoring-users).
4. **Headscale**. dopusk cannot restore the user: re-enable sign-in in the identity provider if it was
   blocked, then have the person authenticate their devices again. Create
   new pre-auth keys only if needed. The existing Headscale user is retained
   and its expired pre-auth keys stay expired.

### 4. Restore required access with new requests

1. Verify the person can sign in to dopusk and appears as **Active** under **People**.
2. Submit new access requests in **Catalog** (either by the person or via **Request for someone else**) for the access items they need.
3. Have the owners/admins approve the new requests so `worker` grants the memberships cleanly with new `access_grant` records and `audit_event` entries.

## Expected result

- `dopusk admin reactivate <login>` prints `Reactivated <login> (status: disabled -> active, user unblocked: true, accounts re-enabled: <N>)`, where `<N>` counts the disabled accounts handled, queued tasks included.
- The person can sign in to dopusk and use the restored target systems under their current access policies.
- New requests are approved and granted, and their **People** card shows **Active** status and active grants.

## Direct roles removed in Keycloak

Offboarding removes every role assigned to the person's Keycloak account directly, realm and client roles alike, except the realm default role and the roles listed in `connection.directRoles.keep`. Reactivation does not bring them back. dopusk does not grant direct roles: the access an application received through such a role has to be requested through a catalog item. Roles are written as `realm:<name>` and `client:<client>:<name>`.

The list of removed roles is kept in three places:

1. **Offboarding step.** Open `/people/<id>?tab=offboarding`: each Keycloak account step shows how many direct roles were removed and lists the roles that could not be removed with the reason.
2. **Audit log.** Each account step writes one `connector.service_account` event for the `external_account` with `details.operation = 'disable_account'`, `details.removedDirectRoles` and, when some roles stayed, `details.remainingDirectRoles`:

   ```sql
   SELECT a.occurred_at,
          a.details ->> 'systemCode' AS system,
          a.details -> 'removedDirectRoles' AS removed_direct_roles,
          a.details -> 'remainingDirectRoles' AS remaining_direct_roles
   FROM audit_event a
   WHERE a.action = 'connector.service_account'
     AND a.object_type = 'external_account'
     AND a.details ->> 'operation' = 'disable_account'
     AND a.details ->> 'personId' = '<person id>'
   ORDER BY a.id;
   ```

3. **Worker log.** The `connector-keycloak` logger writes `Removed direct Keycloak roles on offboarding` with `userId` and `removedDirectRoles` for every successful removal.

A task that failed lists the roles removed before the failure in the same way, in `outbox_task.result`:

```sql
SELECT t.id, t.status, t.finished_at, t.result -> 'removedDirectRoles' AS removed_direct_roles
FROM outbox_task t
WHERE t.operation = 'disable_account'
  AND t.person_id = <person id>
  AND t.result -> 'removedDirectRoles' IS NOT NULL
ORDER BY t.id;
```

To return a role that must stay assigned directly, assign it in Keycloak and add it to `connection.directRoles.keep` so that the next offboarding leaves it in place.
