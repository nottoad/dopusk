---
title: "A dopusk admin is assigned or removed"
sidebarTitle: "Admin assigned or removed"
description: "Keep the Keycloak targeted deny policy in step when someone gains or loses the dopusk admin role."
---

## Symptoms

A user was granted or lost the dopusk `admin` role. The Keycloak setup command cannot read the dopusk database, so its configured account list must be maintained separately.

## Steps

1. List active dopusk administrators in **Users and roles** or with `dopusk admin list` and identify their Keycloak usernames.
2. Add or remove those usernames in `protectedUsernames` in the Keycloak setup configuration. Keep the break-glass account and any other account that requires account protection.
3. Run `dopusk keycloak-setup --dry-run` and inspect the planned changes, then run `dopusk keycloak-setup --protect-only` as described in [Installing dopusk](../INSTALL.md#2-keycloak-realm).
4. Re-run the setup after Keycloak role, group or group membership changes. The FGAP user and group resource lists are static snapshots.
5. On a test realm, run the verification described in [Installing dopusk](../INSTALL.md#verifying-the-connectors), using only the dedicated disabled test accounts and groups. On production, inspect the permissions and resource lists without mutating probes.

## Expected result

- The protected user resources include configured accounts and users who hold forbidden Keycloak roles directly or through groups. The group deny contains groups holding forbidden roles, configured groups, and their descendants.
- The service client can read protected users and manage their membership in ordinary groups, but cannot change or disable their accounts, end sessions or reset passwords. It cannot change membership in protected groups.
- dopusk protects active administrators from account operations. Review reconciliation mode for groups needed to sign in to dopusk: ordinary group membership can be changed even for an administrator.
