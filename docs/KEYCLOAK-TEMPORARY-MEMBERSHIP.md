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

- **Durations are whole days.** The request form offers day presets and **Until date**. Access requested until a date ends at the end of that day in UTC. The shortest access is one day; dopusk has no duration in hours.
- **Removal at expiry needs effective `enforce`.** In `observe` or `off`, dopusk closes the access in dopusk only and leaves the Keycloak membership in place. In `observe`, the membership then appears as extra access on **Reconciliation**.
- **`enforce` also removes memberships that dopusk did not grant.** On the next reconciliation run, anyone in the group without active access in dopusk is removed. Use a dedicated group, or import the current members first.

## 1. Prepare the group

Choose a group that exists only for temporary access, such as `/ops/prod-admin`, and put the roles that the temporary access needs on that group. Keycloak catalog items always target groups; dopusk does not grant standalone realm or client roles.

If the group already has members, import them before you switch to `enforce`:

1. Open **Import groups and memberships** (`/admin/import`) and import the group. The new item starts as a draft in `off`.
2. Import its memberships. The item switches to `observe`, and every current member gets access with the item's default duration.

See [Adopting dopusk](./ADOPTION.md#keycloak) for the full rollout and for other ways to add people to groups that need to be closed.

If the group does not exist yet, create the catalog item with its group path. Saving the item creates the group and assigns its roles.

## 2. Configure the catalog item

Open **Catalog management** and create or edit the access item:

- **Group path:** the group from step 1. Select realm and client roles from the latest snapshot if the group should carry them.
- **Approval class:** `privileged` for production or administrator access, so administrators approve it. **Number of approvals:** `2` when two different people should approve.
- **Duration:** **Custom duration**, for example a default of `1` day and a maximum of `7` days. Avoid **No expiry**: access without an expiry date never expires.
- **Owners:** add access-specific owners when the team that owns the group should approve standard requests.
- **Reconciliation mode:** `Observe` for now.
- **Can be requested in the catalog:** on.

Reminders and extensions apply only to access with an expiry date. Class defaults and the extension window are under **Settings → Durations by class**.

## 3. Switch to `enforce`

The effective mode is the lowest of the item mode, the system ceiling and the global override. To let dopusk remove the membership at expiry:

1. Keep the item in `observe` for a few days and resolve every open drift item for it on **Reconciliation**.
2. Raise the ceiling of the Keycloak system in the installation configuration and restart `worker`:

   ```yaml
   systems:
     - code: keycloak
       type: keycloak
       reconcileCeiling: enforce
   ```

3. Make sure `DOPUSK_RECONCILE_CEILING` is unset. It can only lower the mode to `observe` or `off`.
4. Set the item's **Reconciliation mode** to `Enforce`.

The ceiling raises the limit for every item of the system, but each item keeps its own mode. Items that stay in `observe` are not affected.

## 4. Request and approve

The requester opens **Catalog**, adds the item to the cart, chooses a duration (a preset or **Until date**), enters a justification, and sends the request. The approvers see it in **Approvals**. After approval, dopusk queues the grant and the person appears in the Keycloak group. The access shows in **My access** with its expiry date.

## 5. What happens at expiry

The `worker` checks for expired access every 5 minutes by default (`lifecycle.expiryEvery`, environment variable `DOPUSK_LIFECYCLE_EXPIRY_EVERY`). For each expired access in effective `enforce`, dopusk marks it **Revoking**, queues the removal, and removes the person from the group in Keycloak. The holder gets a notification, and the access moves to the **History** tab of **My access**.

If someone adds the person back to the group directly in Keycloak, the next reconciliation run reports the membership as extra access and, in `enforce`, removes it.

## 6. Check the result

- **Audit log:** the revocation appears with the reason `expired`. The audit log is hash-chained; see [Verifying the audit log](./ADMIN.md#verifying-the-audit-log).
- **Keycloak:** the group's **Members** tab no longer lists the person.
- **Reconciliation:** no open drift for the item.

## Keycloak Workflows

Keycloak Workflows became a supported feature in Keycloak 26.6, after starting as an experiment in 26.4. A workflow reacts to an event and runs steps, and a step can wait with `after`. A `join-group` step followed by a `leave-group` step with a delay removes a membership after a fixed time without dopusk.

Workflows fit a fixed rule that applies to everyone, such as "remove everyone from this group 24 hours after they join". They do not provide a request form, a justification, approval by an owner, a duration chosen per request, extensions, or reminders before expiry. Use one mechanism per group: if a workflow and dopusk in `enforce` both manage the same group, they undo each other's changes.

## Related pages

- [Maintaining the catalog](./ADMIN.md#maintaining-the-catalog)
- [Reconciliation and drift](./ADMIN.md#reconciliation-and-drift)
- [Request and track access](./USER.md)
