---
title: "Temporary group membership in Keycloak"
sidebarTitle: "Temporary Keycloak membership"
description: "Give a person a Keycloak group for a limited time, with approval, and have dopusk remove the membership when it expires."
---

Keycloak has no built-in expiry on group membership. A common workaround is to add someone to a group for an incident or a deployment and remember to remove them later. dopusk replaces the reminder: a person requests the group for a set number of days, an owner approves, dopusk adds the membership, and dopusk removes it when the access expires. Every step is recorded in the audit log.

This page assumes a running installation with a connected Keycloak realm. See [Install](./INSTALL.md#2-keycloak-realm) for the realm and the service client.

## How it works

1. A catalog item points to a Keycloak group, for example `/ops/prod-admin`, with optional realm and client roles on that group.
2. The item has a duration: a default and a maximum number of days.
3. A person requests the item, picks a duration up to the maximum, and enters a justification.
4. The owners or administrators approve. dopusk adds the person to the group.
5. dopusk reminds the holder before expiry (by default 14, 7 and 1 days before). The holder can request an extension or give up the access early.
6. When the access expires, dopusk records the expiry and, in effective `enforce`, removes the person from the group in Keycloak.

## Limits

- **Item durations are whole days.** The default and the maximum duration of an item are whole days. The request form offers day presets and **Until date**, and the panel turns either choice into a calendar date: the access ends at 23:59:59 UTC on that date. The earliest date is the next calendar day in the requester's browser time zone, so west of UTC a one-day access can last less than 24 hours. dopusk promises no minimum length. A request sent through the API can carry an exact time (`requestedUntil`, see [the API reference](./API.md)).
- **Removal at expiry needs effective `enforce`.** In `observe` or `off`, dopusk closes the access in dopusk only and leaves the Keycloak membership in place. In `observe`, the next reconciliation run after a successful snapshot lists the membership as extra access on **Reconciliation**. In `off`, nothing reports it.
- **`enforce` also removes memberships that dopusk did not grant.** After each successful snapshot, reconciliation compares the members of the group in that snapshot with the active access in dopusk. A member without active access is extra access, and in effective `enforce` dopusk queues a separate job that removes the membership shortly after the run. Reconciliation neither reports nor removes accounts listed in `connection.import.excludeAccounts`, accounts that dopusk protects from membership changes (see [Reviewing drift](./ADMIN.md#reviewing-drift)), and members whose access is still granting or being revoked. Use a dedicated group, or import the current members first (step 3).

## 1. Prepare the group

Choose a group that exists only for temporary access, such as `/ops/prod-admin`, and put the roles that the temporary access needs on that group. Keycloak catalog items always target groups; dopusk does not grant standalone realm or client roles.

- **The group does not exist yet:** go to step 2 and create the catalog item with its group path.
- **The group already has members:** create its catalog item by import, so that step 3 can bring the members in with a set duration.
  1. Open **Import groups and memberships** (`/admin/import`), select the group and click **Import**. The new item is a draft that is closed for requests, in reconciliation mode `Off`, with the **Class default** duration.
  2. On the **Members** step, click **Finish without members**. Import the members only after step 2. In a new installation the `standard` class has no expiry, and an import before that gives every current member access that never expires.

See [Adopting dopusk](./ADOPTION.md#keycloak) for the full rollout and for other ways to add people to groups that need to be closed.

## 2. Configure the catalog item

Open **Catalog management** and create or edit the access item:

- **Group path:** the group from step 1. Select realm and client roles from the latest snapshot if the group should carry them.
- **Approval class:** `privileged` for production or administrator access, so administrators approve it. **Number of approvals:** `2` when two different people should approve.
- **Duration:** **Custom duration**, for example a default of `1` day and a maximum of `7` days. Avoid **No expiry**: access without an expiry date never expires.
- **Owners:** add access-specific owners when the team that owns the group should approve standard requests.
- **Reconciliation mode:** `Observe` for now. An imported draft can stay in `Off`: the member import in step 3 moves it to `Observe`.
- **Can be requested in the catalog:** on.

Saving a new item, or an item whose group or roles changed, queues a job that creates the group in Keycloak if it is missing and sets its roles. The **State** column of **Catalog management** shows **Waiting to apply** until the job finishes and **Applied** after it. Wait for **Applied** before anyone requests or uses the group. If the job fails, the state is **Not applied**, for example when a role is missing in the realm: fix the cause and click **Retry** (see [Lifecycle: apply, retire, restore, delete](./ADMIN.md#lifecycle-apply-retire-restore-delete)).

Reminders and extensions apply only to access with an expiry date. Class defaults and the extension window are under **Settings → Durations by class**.

## 3. Import the current members

Skip this step when the group has no members.

1. Open **Import groups and memberships** again, select the group (it shows **Already in catalog**) and click **Import**. The existing draft is skipped and the wizard goes to the **Members** step.
2. Check the preview before you import. **Future grants** must read `0 with no expiry`, and the **Duration** column must show the days from step 2, not **No expiry**. **Unlinked accounts** lists the members that are not imported, with the reason, for example **Disabled in source** or **No email**. They keep their Keycloak membership and appear as extra access after the next reconciliation run. Members listed in `connection.import.excludeAccounts` are skipped and do not appear under **Unlinked accounts**.
3. Click **Import members** and confirm. When **Settings → Governance** requires approval for member imports, or for mode changes (the import moves the item from `off` to `observe`), the import stays pending and creates no grants until a second administrator approves it. See [Governance approvals](./ADMIN.md#governance-approvals).
4. Check the result. On the **Summary** step, compare **Grants created**, **Grants skipped** and **Unlinked accounts** with the preview. On the **Holders** tab of the access page, every imported holder has an expiry date: the item's default duration counted from the import. Importing again creates no duplicates.

## 4. Switch to `enforce`

The effective mode is the lowest of the item mode, the system ceiling and the global override ([Modes, system ceilings, and `DOPUSK_RECONCILE_CEILING`](./ADMIN.md#modes-system-ceilings-and-dopusk_reconcile_ceiling)). To let dopusk remove the membership at expiry:

1. Keep the item in `observe` for a few days and resolve every open drift item for it on **Reconciliation**. In `enforce`, dopusk removes every extra membership that is still open.
2. Check both sources of the global override and remove the ones that are set: the `DOPUSK_RECONCILE_CEILING` environment variable (with Helm, the `reconcileCeiling` chart value) and the top-level `reconcileCeiling` key of the configuration file. Each caps every system at `observe` or `off`. Removing only the variable leaves the file value in force.
3. Raise the ceiling of the Keycloak system in the installation configuration, then restart `api` and `worker`. Both read the configuration at start.

   ```yaml
   systems:
     - code: keycloak
       type: keycloak
       reconcileCeiling: enforce
   ```

4. Open **Settings** and find **From configuration**. **Reconciliation override** must read `not set`, and the Keycloak system must show `ceiling: Enforce`.
5. Set the item's **Reconciliation mode** to `Enforce`. When **Settings → Governance** requires a second administrator for mode changes, the item stays in `observe` until another administrator approves the change in the pending list in **Settings**.
6. In **Catalog management**, the **Reconciliation** column of the item reads `Enforce` and has no `Effective:` line under it. An `Effective: Observe` or `Effective: Off` line means that a ceiling still lowers the mode, and dopusk closes expired access in dopusk only.

The ceiling raises the limit for every item of the system, but each item keeps its own mode, so items in `observe` stay in `observe`. If the ceiling was `off` before, those items start recording drift.

## 5. Request and approve

The requester opens **Catalog**, adds the item to the cart, chooses a duration (a preset or **Until date**), enters a justification, and sends the request. The approvers see it in **Approvals**. After approval, dopusk queues the grant and the person appears in the Keycloak group. The access shows in **My access** with its expiry date.

## 6. What happens at expiry

The `worker` checks for expired access every 5 minutes by default (`lifecycle.expiryEvery`, environment variable `DOPUSK_LIFECYCLE_EXPIRY_EVERY`). For each expired access in effective `enforce`, dopusk marks it **Revoking**, writes an **Access revoked** audit event with the reason `expired`, and queues a job that removes the person from the group in Keycloak. The membership stays in Keycloak until that job finishes. If Keycloak is unavailable, the access stays **Revoking** and the job is retried. When the job finishes, dopusk marks the access **Revoked**, notifies the holder, and moves the access to the **History** tab of **My access**. The notification reaches the holder through the channels and email configured for the installation.

If someone adds the person back to the group directly in Keycloak, reconciliation reports the membership as extra access after the next successful snapshot and, in `enforce`, queues a job that removes it. Excluded and protected accounts are the exception.

## 7. Check the result

- **Audit log:** the expiry writes two **Access revoked** events with the reason `expired`. The first one records that revocation started: its details show `status: revoking`. The second one records that the worker finished it: its details show `result: changed`, or `already` when the person was no longer in the group. Only the second event means that the membership is gone. The audit log is hash-chained; see [Verifying the audit log](./ADMIN.md#verifying-the-audit-log).
- **My access:** the access is in the **History** tab with the status **Revoked**. While it is **Revoking**, it is still in the active list.
- **Keycloak:** the group's **Members** tab no longer lists the person.
- **Reconciliation:** no open drift for the item.

## Keycloak Workflows

Keycloak Workflows became a supported feature in Keycloak 26.6, after starting as an experiment in 26.4. A workflow reacts to an event and runs steps, and a step can wait with `after`. A `join-group` step followed by a `leave-group` step with a delay removes a membership after a fixed time without dopusk. A `notify-user` step with its own `after` placed before `leave-group` emails the user in advance, so a fixed reminder is possible.

Workflows fit a fixed rule that applies to everyone, such as "remove everyone from this group 24 hours after they join". They have no request form, justification, approval by an owner, duration chosen per request, or extension. The reminder of a workflow follows the fixed schedule of that workflow. dopusk reminds by the expiry date of each access (by default 14, 7 and 1 days before), sends the reminders again after an extension, and lets the holder extend or give up the access. Use one mechanism per group: if a workflow and dopusk in `enforce` both manage the same group, they undo each other's changes.

## Related pages

- [Maintaining the catalog](./ADMIN.md#maintaining-the-catalog)
- [Reconciliation and drift](./ADMIN.md#reconciliation-and-drift)
- [Request and track access](./USER.md)
