---
title: "ADR-0019: Yandex Cloud Accounts Through the Identity Federation"
sidebarTitle: "ADR-0019: Yandex federation"
description: "How dopusk manages the Yandex Cloud account of a person through a SAML federation from Keycloak and names the cluster user with it."
---

- **Status:** Accepted (amends [ADR-0004](./0004-database-access.md) on the source of the user name)
- **Date:** 2026-12-11

## Context

With `connection.auth.provider: yandex_mdb`, a cluster user is named with the IAM subject ID of the person. That ID came from one source, a protected Keycloak attribute that an administrator fills in by hand, and the person already had to have an account in the Yandex Cloud organization. An installation whose people have no cloud accounts had to create them by hand, outside dopusk.

## Decision

With `connection.auth.federationId`, dopusk manages the cloud account of a person through a SAML federation from the Keycloak sign-in system to the Yandex Cloud organization.

- **Federation.** The installation creates it with automatic user creation turned off. The Keycloak SAML client sends as NameID the value of a user attribute that holds the Keycloak user ID (mapper **User Attribute Mapper For NameID**). The attribute is declared in the realm user profile with view and edit permissions for administrators only. `connection.personAttributes.federationNameId` of the sign-in system names it. A `yandex_mdb` system with `federationId` and a sign-in system without that key fail at startup.
- **Creating the account.** When it creates the cluster account, the worker writes the person's Keycloak user ID into that attribute, adds the federated user with that NameID to the federation or finds the existing one, and names the cluster user with the ID of the federated user. The person does not have to sign in to Yandex Cloud first. A person without an enabled Keycloak account gets `yandex_mdb_iam_subject_missing`; an ID that already names another person's account gets `yandex_mdb_iam_subject_conflict`. The grant path does not read the protected attribute, and grant sync skips the `yandexIamSubjectId` attribute check when `federationId` is set.
- **Disabling and enabling.** Disabling the account also suspends the federated user, unless another enabled account of the person is named by the same ID. A new grant or enabling the account reactivates the federated user. A failed suspension does not undo the disable; it is recorded in the audit log.
- **Without a federation.** The protected attribute named by `personAttributes.yandexIamSubjectId` stays the source for installations without `federationId`. An account of such a cluster named by the ID of a federated user counts in the rule above: the user is suspended and reactivated through a system with `federationId` where the person has an account under that ID. When the ID names no federated user, reactivation answers `yandex_mdb_iam_subject_conflict`; the account is enabled and the error is recorded in the audit log.
- **Roles.** The service account of the worker holds `organization-manager.federations.userAdmin` and `organization-manager.federations.viewer` on the organization, besides `managed-postgresql.editor` on the cluster. On a live installation, the lookup of federated users (`listUserAccounts`) failed with HTTP 403 under `userAdmin` alone. `managed-postgresql.clusters.connector` is bound once to the system group of the federation, `system:group:federation:<federation-id>:users`.

## NameID is the Keycloak user ID

The NameID decides which cloud account, and therefore which database user, is a person's. An email address and a username can be changed, and a freed one can be given to another person, who would then match the federated user of its former holder. The Keycloak user ID does not change and is not given to anyone else. Keycloak has no NameID format that sends it, so dopusk writes it into an attribute that the NameID mapper reads.

## Rejected options

- **Automatic user creation by the federation:** the account appears only at the person's first sign-in, so access cannot be granted before it.
- **Local users of a user pool:** each person gets a second login and password, and dopusk would hand out secrets.
- **A password issued by dopusk:** dopusk would handle the secrets of the people who use the database, which ADR-0004 rules out.

## Consequences

- `organization-manager.federations.userAdmin` and `organization-manager.federations.viewer` apply to the whole organization: Yandex Cloud does not offer them on a single federation. Beyond adding federated users, `userAdmin` lets its holder remove them, delete the MFA factors of federated and local users, and end their sessions; `viewer` adds read access to the organization and its federations. This is the accepted cost; the key stays with `worker`. On a live installation with both roles, adding and reactivating federated users worked. Suspension (`suspendUserAccounts`) has not yet been verified against Yandex Cloud; verify a test grant, IAM sign-in, and suspension before enabling federation in production.
- Writing the attribute needs no new Keycloak permission: the service client already edits users with `Users:manage` ([ADR-0002](./0002-keycloak-service-client.md)). The deny on protected accounts applies to this write too, so an administrator sets the attribute of such an account by hand once. dopusk accepts a value that is already the user's Keycloak ID and refuses with `protected_account` otherwise.
- A person signs in to Yandex Cloud with `yc init --federation-id=<federation-id>` once dopusk has added them.
- dopusk deletes no federated user. After offboarding it stays suspended until a new grant or enabling the account reactivates it.
- Moving an installation from the attribute to the federation changes the names of its cluster users ([procedure](../ADMIN.md#yandex-managed-postgresql-moving-to-the-identity-federation)).
