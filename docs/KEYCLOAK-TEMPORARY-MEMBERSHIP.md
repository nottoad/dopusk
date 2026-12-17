---
title: "Temporary group membership in Keycloak"
sidebarTitle: "Temporary Keycloak membership"
description: "Set up time-limited Keycloak group access with approval and verify removal after expiry."
---

Use a dedicated Keycloak group for temporary access. This guide assumes a [connected Keycloak realm](./INSTALL.md#2-keycloak-realm).

## 1. Prepare the group

Choose a group path such as `/ops/prod-admin` and identify the roles the group needs. If the group already has members and no catalog item, open **Import groups and memberships**, select the group, and click **Import**. On the **Members** step, click **Finish without members**. Set a finite duration before importing memberships in step 3. For an empty or new group, go straight to step 2.

## 2. Configure the catalog item

In **Catalog management**, create or edit the item:

- Set **Group path** and select any **Realm roles** and **Client roles** the group needs. See [Keycloak groups and roles](./ADMIN.md#groups-roles-and-target-objects).
- Choose **Privileged** under **Approval class** for administrator approval. Choose **2 approvals** under **Number of approvals** if two people must approve. For **Standard** access, see [item owners and approval settings](./ADMIN.md#access-items-and-durations).
- Under **Duration**, choose **Custom duration** and enter whole days. For example, set **Default duration (days)** to 1 and **Maximum (days)** to 7.
- Set **Reconciliation mode** to **Observe** for a new item. For an imported draft, leave **Off** until the member import. A new item has **Can be requested in the catalog** turned on by default: clear it now and turn it on in step 5.

Saving the item form can queue an apply job, even when you change only the duration of an imported item. The **State** column then shows **Waiting to apply** and then **Applied**; an imported item without a job keeps showing **From system**. Before opening the item for requests, check that **State** shows **Applied** or **From system**. If it shows **Not applied**, fix the reported issue and click **Retry**. To open imported items without saving their form, use **Open for requests** in **Catalog management**; see [Initial population by import](./ADMIN.md#initial-population-by-import) and [catalog item lifecycle](./ADMIN.md#lifecycle-apply-retire-restore-delete).

## 3. Import existing memberships

Skip this step if the group has no members.

1. Open **Import groups and memberships**, select the group marked **Already in catalog**, and click **Import**.
2. On **Members**, check the group's **Duration** under **Future grants** against the default from step 2. Review **Unlinked accounts** before confirming **Import members**.
3. If the import completes in the wizard, review **Grants created**, **Grants skipped**, and **Unlinked accounts** in **Summary**. If the wizard offers **Open approvals in settings**, ask a second administrator to review and approve the import under **Pending governance approvals**. See [Governance approvals](./ADMIN.md#governance-approvals).
4. After the import completes, open **Holders** on the access item. Compare the imported holders with the group's **Members** in Keycloak and check the dates in **Expires**.

## 4. Enable enforcement

1. Set the item to **Observe** if needed, then check its effective mode. If a ceiling keeps it **Off**, raise the ceiling to allow observation and check the other items affected. After a successful snapshot and reconciliation run, open **Reconciliation** and review the item's open drift. Resolve it and compare the holders with the group's **Members** in Keycloak before enabling enforcement. See [Reviewing drift](./ADMIN.md#reviewing-drift).
2. In the installation configuration, set `systems[].reconcileCeiling` to `enforce` for the Keycloak system. Check both `DOPUSK_RECONCILE_CEILING` and the top-level `reconcileCeiling` and clear any override before restarting `api` and `worker`. See [Modes and system ceilings](./ADMIN.md#modes-system-ceilings-and-dopusk_reconcile_ceiling).
3. Set the item's **Reconciliation mode** to **Enforce**. If the change requires approval, have another administrator approve it under **Pending governance approvals** in **Settings**. In **Catalog management**, check that **Reconciliation** shows **Enforce**. If **Effective: Observe** or **Effective: Off** appears beneath it, check the ceilings again.
4. After a successful run, check **Reconciliation** for extra access and check **Members** in Keycloak. Reconciliation queues a separate job for eligible extra access in effective `enforce`. Review any drift still open after a failed attempt. See [Reconciliation and drift](./ADMIN.md#reconciliation-and-drift).

## 5. Request and approve access

Turn on **Can be requested in the catalog**. Ask the requester to add the item in **Catalog**, choose a day preset or **Until date**, enter the justification if required, and send the request. Both duration choices use a calendar date ending at 23:59:59 UTC. Have the approver review the request in **Approvals**. After approval, ask the requester to check the expiry date in **My access** and verify their membership in Keycloak. See [Requesting access](./USER.md#requesting-access).

## 6. Verify expiry and removal

In effective `enforce`, expiry queues a revocation. In `observe` or `off`, expiry closes the grant in dopusk and leaves removal of the external membership to the target system or its administrators. See [Modes and system ceilings](./ADMIN.md#modes-system-ceilings-and-dopusk_reconcile_ceiling).

1. In **Audit log**, look for **Access revoked** with the reason `expired`. Open the event details to check whether they record the start or the outcome of revocation.
2. Check the group's **Members** tab in Keycloak to confirm the person is absent. If the revocation failed, inspect the error under **Holders**. After fixing the cause, click **Retry** if available and check **Members** again. If the member is still present, inspect any open extra access and its actions in [Reconciliation](./ADMIN.md#reviewing-drift). See [Keycloak revocation and direct roles](./ADOPTION.md#keycloak) for direct role failures.
3. In the holder's **My access**, open **History** and check the date in the **Revoked** column and the `expired` reason.

## Keycloak Workflows

For a fixed schedule, Keycloak Workflows can delay a `leave-group` step and can send a reminder beforehand with `notify-user`. Use the dopusk catalog flow above when requesters need to justify access and choose a duration for approval. dopusk schedules configured reminders against each grant's expiry date. Assign one mechanism to manage the group. See [Keycloak workflow steps](https://www.keycloak.org/docs/26.6.4/server_admin/index.html#_workflow_steps_).
