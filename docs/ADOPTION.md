# Adopting dopusk

This guide covers moving existing identity-provider groups and access memberships into `dopusk` without disrupting live access. For installation and secret wiring, see [INSTALL.md](INSTALL.md); for day-to-day catalog, import, and drift operations, see [ADMIN.md](ADMIN.md).

Keep **Allow leads to manage access** off in **Settings → Catalog** so that all catalog access goes through dopusk. Enable it only for groups or projects where leads continue to grant access directly. The setting starts off on new and upgraded installations. See [Admin settings](ADMIN.md#admin-settings).

---

## 1. Boundary with Infrastructure-as-Code

`dopusk` is the source of truth for IdP groups, group role mappings, memberships, and the enabled state of linked people's accounts. Infrastructure-as-code (such as Terraform) keeps only realm-level configuration and OIDC/SAML client definitions.

If Terraform previously managed IdP groups or group memberships, **do not** delete those resource blocks directly from Terraform configuration — removing them normally instructs Terraform to destroy the live groups and memberships. Detach them from Terraform state with `removed` blocks instead:

```hcl
removed {
  from = keycloak_group.example_group

  lifecycle {
    destroy = false
  }
}

removed {
  from = keycloak_group_memberships.example_members

  lifecycle {
    destroy = false
  }
}
```

Apply the Terraform change to drop the resources from state while leaving the groups and memberships intact in Keycloak, then remove the `removed` blocks once applied across all environments.

---

## 2. Rollout Flow: Import -> Observe -> Enforce

Roll out reconciliation gradually across four steps:

### Step 1: Start in `observe`

Keep `systems[].reconcileCeiling: observe` (the default) in configuration and leave `DOPUSK_RECONCILE_CEILING` unset (or set to `observe`). Verify each connector in **Systems** (**Test connection**) and confirm the initial snapshot succeeds.

### Step 2: Import Existing Groups and Memberships

Before importing memberships, open **Import people** (`/people/import`), choose a system with an account directory and review its snapshot. Employee and guest accounts to create or link are selected by default; review service accounts, legacy accounts and possible duplicates separately. Creating possible duplicates also requires the corresponding checkbox. The import creates or links people without sending email or creating access grants. Review skipped accounts and their reasons in the result.

Open **Import groups and memberships** (`/admin/import`):

1. **Import groups** from the latest snapshot. Imported entitlements start as drafts (`isRequestable: false`, `reconcileMode: off`) without modifying target systems. Groups carrying forbidden roles are excluded automatically.
2. **Import memberships** for each imported entitlement, which switches `reconcileMode` from `off` to `observe`. Active grants are created with origin `import` (using `No expiry` when the class or item is perpetual, otherwise the configured default duration). Import uses existing person links even when the snapshot has no email. For unlinked accounts with an email, it matches an existing person or creates an active `person` record and links the account. Members matched to a disabled person in `dopusk` are skipped and remain as `extra` drift. The **Unlinked accounts** list includes accounts disabled in the source system, unlinked accounts without an email, and members whose level falls outside the catalog item's allowed range.

3. **Prepare the catalog:** assign resource owners, verify duration and approval settings, and open selected items for requests (**Open for requests** in **Catalog management**).

For PostgreSQL personal targets, an existing person link takes the place of email matching. See [Initial population by import](ADMIN.md#initial-population-by-import) for the PostgreSQL scope and how to establish a link.

#### GitLab group trees

Use `connection.scope.groupTrees` to discover a group and its subgroups in each snapshot. Set `connection.scope.treeProjects: true` to include projects. GitLab inherits group access into subgroups and projects. The group import preview recommends the root and items with direct members who have a higher level there or lack membership in an ancestor. For the direct memberships that need a separate grant, the preview suggests the most common level and the highest level. Select `owner` explicitly when you intend to import that level.

Membership import processes parents before their descendants. A direct membership covered by an active grant at the same or a higher level on an ancestor is counted as covered, including when that grant was imported in the same batch. Existing direct grants are retained.

[GitLab group trees in Russian](ru/ADOPTION.md)

For GitHub, the import API accepts organization and team objects from the configured snapshot scope. Use `connection.import.excludeTeams` to skip specified teams and `connection.import.excludeAccounts` to skip specified members; the same list also applies to reconciliation and manual **Enforce** (see [ADMIN.md](ADMIN.md)). Team memberships retain their observed `member` or `maintainer` level when allowed by the catalog item. Pending invitations are out of the membership import.

For GitHub Enterprise Cloud with organization-level SAML SSO, the GitHub App reads linked SAML identities with its **Members: read** permission. If the SAML `nameId` is an email address, the snapshot can link the GitHub account to a person with a unique matching email. [GitHub's documentation on external identities](https://docs.github.com/en/enterprise-cloud@latest/organizations/managing-membership-in-your-organization/exporting-member-information-for-your-organization)

For Sentry, the import API accepts the teams and the organization role from the snapshot. A team item imports flat memberships. An imported `orgRole` item starts as the base role `member`: set its `level` and `maxLevel` through the admin API before the membership import, because the import stores the role of a member only inside that range and lists the others as orphans. `connection.import.excludeGroups` takes team objects, and `excludeAccounts` skips members. Pending invitations are out of the membership import, and a member whose only access is a team is not reported on the `orgRole` item; if `orgRole` is not added to the catalog, the residual `member` role after revoking the last team is not visible or tracked by reconciliation.

### Step 3: Observe Drift

Let scheduled snapshot refreshes and reconciliation runs collect drift in `observe` mode, then resolve every open item on **Reconciliation** (`/drift`):

- **`extra` drift** (membership exists externally without an active grant): **Accept** to create an `import` grant (link unlinked accounts by matching email first), or **Enforce** / remove manually if the access should not exist.
- **`missing` drift** (active grant exists without matching external membership, or with a different GitLab access level): **Grant again** to re-provision the expected access, or revoke the grant from the person or entitlement page if it is no longer needed.

GitLab permits one catalog entitlement per `group:<path>` or `project:<path>`, with a default level and an optional maximum. Reconciliation treats a direct membership as covered while an active grant on an ancestor grants at least that level. A higher direct level or an uncovered membership still produces `extra` drift. When an entitlement has its own active grant, reconciliation expects direct membership for that grant.

Revoking a GitLab group membership also removes direct memberships below it, including memberships managed by leads. After the revoke, dopusk queues a sync to restore separately granted, still-active descendant memberships for the same person. Access to those items can be interrupted while the jobs run. A local expiry in `observe` mode leaves GitLab memberships in place.

Migration 010 carries saved GitLab membership levels forward with the catalog references. Reconciliation, drift acceptance, and member imports can use those levels before the next snapshot refresh.

Sentry treats a team membership as carrying the base organization role: a `member` of a team without an open grant on the `orgRole` item is reported through the teams only, and without an `orgRole` catalog item that residual `member` role is not tracked by reconciliation. An `orgRole` grant with a role above `member` produces `missing` drift when the role in Sentry is lower, and **Grant again** restores it. Releasing an `orgRole` grant demotes the member to `member` while they keep a team; only a member without a team leaves the organization.

### Step 4: Enable `enforce` Selectively

Switch entitlements from `observe` to `enforce` (and raise `systems[].reconcileCeiling` to `enforce`) only after all open drift on those items is resolved. Start with low-impact entitlements before enabling `enforce` on sensitive access.

> [!WARNING]
> `enforce` mode has no safety brake, threshold limit, or delayed execution: on every reconciliation run, `worker` automatically removes all `extra` memberships, re-grants all `missing` memberships for entitlements whose effective mode is `enforce`, and enforces the enabled state of linked accounts on capable connectors (re-enabling active people's externally disabled accounts and re-disabling offboarded people's externally enabled accounts). To block an active person, offboard them in dopusk rather than disabling their account directly in the target system.

To halt automatic enforcement across all systems immediately without editing individual catalog items or system settings, set `DOPUSK_RECONCILE_CEILING=observe` (or `off`) and restart `worker`.

## 3. Hand Over Kubernetes User Bindings

[Русская версия](ru/ADOPTION.md)

Keep the dopusk ServiceAccount, its RBAC, and the admission policy in Git. Hand over direct `User` subjects in RoleBindings for namespaces in `connection.scope.namespaces` and ClusterRoles in `connection.levels`. Group and ServiceAccount subjects, ClusterRoleBindings, and bindings to namespace Roles or ClusterRoles outside the configured ladder stay with their current owner.

1. Refresh the Kubernetes snapshot and confirm the Kubernetes usernames are linked to the intended people in dopusk. Import the namespaces in the catalog wizard. New drafts allow only their selected level. To transfer users at several levels, set a maximum level on the catalog item before applying the membership import. Review the unlinked accounts and memberships outside the allowed levels before changing any existing bindings.
2. Wait for the worker to create the dopusk RoleBindings. Use `kubectl -n team-a get rolebindings -l app.kubernetes.io/managed-by=dopusk -o yaml` to check the namespace, `User` subject, and `ClusterRole` reference for each grant you are transferring. Keep the existing binding until the corresponding dopusk binding is present at the same level.
3. If GitOps manages an existing binding, coordinate the removal in Git. Keep the binding in place until the replacement is verified, then remove the transferred subjects from the manifest and sync. Preserve any other subjects on a shared binding. For a manually managed binding, remove just the transferred subjects or delete the binding if every subject was transferred.
4. Refresh the snapshot and check **Reconciliation** in `observe` mode. Later revocations remove the dopusk RoleBinding. If `unmanaged_access` is reported, review the remaining direct bindings and remove any that should no longer grant access. Review Group and ClusterRoleBinding access separately because it can still grant permissions independently.

## 4. Adopt Existing VPN Gateways

[Русская версия](ru/ADOPTION.md#внедрение-существующих-vpn-шлюзов)

Adopting an existing OpenVPN gateway preserves active client profiles and moves certificate revocation onto the gateway agent with one planned OpenVPN restart. Keep every gateway endpoint in `readOnly` mode in the agent configuration and keep `reconcileCeiling: observe` in `dopusk` until drift reaches zero.

> [!IMPORTANT]
> Never switch an OpenVPN endpoint out of `readOnly` before all active grants and devices are imported and reconciliation shows zero drift. Every mutating grant sync (grant extension, issuing an additional device, or `enforce` reconciliation) sends the full active device set stored in `dopusk` to the agent, and the agent revokes any managed serial omitted from that set. Reconciliation compares people and endpoints, not devices: before switching, confirm with `dopusk-vpn-agent status` that every serial listed for an account is stored on that person's grant.

### OpenVPN CA and existing profiles

1. **Choose the CA mode.** By default, initialize a dedicated client CA with `dopusk vpn-ca init --cn "<name>" --key-out <path>` (which creates an ECDSA CA with `basicConstraints: CA:TRUE` and `keyUsage: keyCertSign`) and keep the legacy CA for existing clients and the server certificate (a compromised `worker` then cannot forge the VPN server certificate). Alternatively, you can adopt an existing easy-rsa CA key via `secrets.openvpnCaKeyEnv` (and `secrets.openvpnCaKeyPassphraseEnv` if encrypted), though sharing one CA between clients and the server carries that broader signing blast radius. Any adopted CA must be an X.509 v3 CA certificate (`basicConstraints` `CA:TRUE`) whose `keyUsage` extension includes `keyCertSign`, paired with a matching RSA, ECDSA P-256, or ECDSA P-384 private key (`PKCS#1`, `PKCS#8`, or `SEC1`); a CA created from OpenSSL `v3_ca` defaults without `keyUsage` is rejected and must be reissued (or replaced with a dedicated client CA).
2. **Configure the agent in `readOnly` and `dopusk` in `observe`.** Add the `openvpn` endpoint to `/etc/dopusk-vpn-agent/config.json` with `mode: "readOnly"`, `revocationDir`, `management`, and `serverCaFile`, include `<revocationDir>` in the systemd unit's `ReadWritePaths`, and create `revocationDir` with mode `0755` so the OpenVPN user can search it after dropping privileges. In `dopusk`, configure `connection.endpoints.<id>.caCertificate` with the signing CA certificate, keep `reconcileCeiling: observe`, and run **Test connection** (before switching `server.conf`, `vpn_endpoint_read_only` and `vpn_management_unavailable` warnings are expected, while `vpn_revocation_dir_missing` must not appear). While `vpn_management_unavailable` is active, only **Test connection** and `dopusk-vpn-agent import` work against the endpoint: **Refresh snapshot** and `dopusk-vpn-agent status` need the `management` socket and fail with an error until step 4 enables it.
3. **Import existing certificates and revocations on the gateway host:**

   ```sh
   dopusk-vpn-agent import \
     --endpoint ovpn \
     --index /etc/easy-rsa/pki/index.txt \
     --accounts /root/accounts.csv \
     --revoked /root/crl-serials.txt \
     --ca /etc/easy-rsa/pki/ca.crt
   ```

   - `accounts.csv` contains `account,serial` pairs mapping active (`V`) certificates to `dopusk` VPN accounts. Valid (`V`) rows omitted from `accounts.csv` are recorded as unmanaged credentials and surface as `extra` drift.
   - Revoked (`R`) rows and any extra hex serials listed in `--revoked` (for serials present in `crl.pem` but missing from `index.txt`) are persisted as monotonic revocation tombstones in `state.json` and written as `0644` decimal marker files in `revocationDir`.
   - Expired (`E`) rows are validated and skipped. The command reads only public metadata and prints no keys or passphrases. You can re-run `import` after updating `accounts.csv` to assign previously unmanaged serials before switching modes.
4. **Switch OpenVPN in one planned IaC rollout.** Update `server.conf` once:
   - replace `crl-verify crl.pem` with `crl-verify <revocationDir> dir`;
   - add `management <unix-socket> unix` and restrict socket access with `management-client-user root` (or a dedicated group);
   - in dedicated-CA mode, set `ca` to a PEM bundle containing both the legacy CA and the new `dopusk` client CA.

   Restart OpenVPN once. Existing clients reconnect with unchanged profiles, subsequent revocations require no restarts, and the `management` socket becomes available to **Refresh snapshot** and `dopusk-vpn-agent status`.
5. **Import grants and devices in `dopusk`.** Refresh the VPN system snapshot and run catalog member import. The import matches each member to the person whose login equals the member's login, including case, and links the account on its own. Only a member it cannot match needs manual work: it is listed under **Unlinked accounts** and gets neither a grant nor an account. Add a person who is not in dopusk yet by importing the members of a sign-in system group they belong to, or by their first sign-in to the panel when the [registration mode](./ADMIN.md#registration-modes) lets them in (reactivate a disabled person), then check that the person's login exactly matches the VPN member's login before running the VPN import again. A person's login cannot be edited. Member import creates `origin: import` grants and `origin: 'imported'` `vpn_device` records (serial, expiry, and legacy CA issuer fingerprint for OpenVPN; public key and tunnel IPv4 address for WireGuard and AmneziaWG) in the same database transaction. If any snapshot device entry is incomplete, the transaction rolls back rather than creating a grant without its devices.

   Two snapshot states cannot be imported, and either one rolls back the whole member import. A device without an `issuer` (a serial `dopusk` issued while the endpoint still accepted writes, typically for a grant that is now revoked) fails with `conflict`; a serial stored on a revoked device of an import grant that expired while the endpoint was `readOnly` fails with an internal error, because the serial is unique. Resolve both first: let `dopusk` apply its pending revocations before the endpoint is set to `readOnly`, and extend import grants before they expire. A serial of an already expired import grant cannot be adopted again: the person requests access anew, and member import leaves an account alone once its new grant is open.
6. **Reach zero drift in `observe` mode.** Review **Reconciliation** (`/drift`) while the endpoint remains `readOnly`. Resolve every `extra` item until drift is zero. To keep the access, assign its serial in `accounts.csv`, run the agent `import` again, refresh the snapshot, and run catalog member import again: the import adds the serial to the person's existing `origin: import` grant and leaves the devices already stored untouched. To remove the access, add the serial to `--revoked` and run the agent `import` again. Resolve every `missing` item as well. Serials of an account whose open grant was issued through a request rather than import are not added to that grant.
7. **Enable `enforce` only after verifying reconciliation and completing the switch.** Once step 6 confirms zero drift in `observe` and step 4 has restarted OpenVPN with `crl-verify <revocationDir> dir` and `management … unix`, switch the endpoint in `/etc/dopusk-vpn-agent/config.json` from `readOnly` to `enforce`, restart the agent (`systemctl restart dopusk-vpn-agent`), verify **Test connection** reports **Connected** with no warnings, and raise the entitlement and system `reconcileCeiling` to `enforce`. Stop issuing certificates with easy-rsa or the legacy CA immediately after the switch.

### Revoking an unmanaged serial after enabling `enforce`

Once OpenVPN uses `crl-verify <revocationDir> dir` (step 4), easy-rsa `crl.pem` is no longer consulted. After the endpoint is switched to `enforce` (step 7), revoke an unmanaged or stray legacy serial without restarting OpenVPN by running:

```sh
dopusk-vpn-agent revoke --endpoint ovpn --serial <hex-serial>
```

The command refuses to revoke serials managed by `dopusk`. You cannot revoke a single device or serial from the web UI: revoke the whole grant via **People** or the resource's **Holders** tab, or revoke a single device via `DELETE /api/vpn/devices/:id`. The command also refuses while the endpoint is in `readOnly` (before step 7), even though OpenVPN already reads `revocationDir` from step 4; before step 7, revoke an unmanaged serial by adding it to `--revoked` and re-running `dopusk-vpn-agent import` (step 6). For unmanaged serials in `enforce` mode, it persists the revocation tombstone, writes the `0644` decimal marker in `revocationDir`, and disconnects any active session via `kill` on the management socket when the certificate's common name is known.

### WireGuard and AmneziaWG

Adopting an existing WireGuard or AmneziaWG interface keeps every holder's current profile. Adopt one endpoint at a time and keep it in `readOnly` until drift is zero.

1. **Start in `readOnly` and `observe`.** Add the endpoint to `/etc/dopusk-vpn-agent/config.json` with `mode: "readOnly"`, keep `reconcileCeiling: observe` in `dopusk`, import the endpoint into the catalog, and run **Test connection** (a `vpn_endpoint_read_only` warning is expected).
2. **Import the live peers on the gateway host:**

    ```sh
    dopusk-vpn-agent import --endpoint wg --peers /root/peers.csv
    ```

    - `peers.csv` contains `account,publicKey` pairs, with an optional header line, mapping the public key of a peer to its `dopusk` VPN account, which is the person's login. The agent reads each mapped peer from the interface and records it as a managed member of that account in `state.json` with its public key, IPv4 address and, when it has one, PSK. It runs no `wg set` or `awg set`: nothing on the interface is added, changed or removed, and the output contains no PSK.
    - The command refuses the whole file and leaves `state.json` unchanged when a listed key is revoked, already assigned to another account, absent from the interface, recorded with a PSK that the interface no longer shows, sharing a PSK with another peer listed in the file or with a peer already recorded on any tunnel endpoint of the agent (the same public key on another endpoint is the same peer, not a collision), or without exactly one IPv4 `/32` in `allowed-ips` that no other managed peer of the endpoint uses. It prints the numbers of managed, unmanaged and refused peers and of listed peers without a PSK that passed the per-peer checks (`withoutPsk`; a refused file adopts nothing), and one line per refused peer with its public key and the reason, then exits with an error. Fix the cause on the gateway or in the file and run it again.
    - A peer without a PSK is adopted as it is and marked as a legacy peer without a PSK. Leave the gateway alone: a PSK must match in the client's profile, so adding one there alone breaks that profile. The result counts such peers in `withoutPsk` (`--json` also lists their public keys in `withoutPskPeers`), the API and `dopusk-vpn-agent status --json` report the device with `hasPsk: false`, and catalog member import and reconciliation treat it as a normal managed member. `dopusk` never adds a PSK to it: restore and the reconcile loop leave it without one. The legacy device gets a PSK only if an operator adds the same PSK on the gateway and in the client's profile and runs the agent import again. To give its holder one through `dopusk`, issue a new device: it gets its own key pair and a fresh PSK like every device `dopusk` issues, while the legacy device stays active without a PSK until you revoke it (**Revoke** in the panel or `DELETE /api/vpn/devices/:id`); `dopusk` does not revoke it when the new device is issued. Adopted devices count towards `maxDevicesPerPerson`: when the holder is at the limit, revoke a legacy device first, which ends the access through it before the new profile is in use ([ADR-0009](adr/0009-vpn-module.md#6-wireguard-and-amneziawg-adoption-full-import-single-writer-thereafter)). The PSK uniqueness check covers only peers that have a PSK.
    - Peers missing from `peers.csv` stay unmanaged, and `dopusk-vpn-agent status` lists them as `(unmanaged)`. Running the import again with an unchanged file leaves `state.json` unchanged as long as the interface is unchanged too: a listed peer is read from the interface again, so a PSK or address changed there replaces the recorded value, except that a PSK recorded for a peer the interface now shows without one is refused.
3. **Refresh the VPN snapshot** so `dopusk` reads the managed peers.
4. **Import the members.** Run catalog member import for the endpoint. It creates `origin: import` grants and `origin: 'imported'` devices (public key and tunnel IPv4 address) in the same transaction as the grant, and address allocation skips imported addresses, so the holder keeps the current profile. Members are matched to people, and unmatched ones handled, as in step 5 of the OpenVPN procedure.
5. **Reach zero drift in `observe`.** Review **Reconciliation** (`/drift`). Peers left out of `peers.csv` appear as `extra` drift. To keep such access, add the peer to `peers.csv`, run the agent import again, refresh the snapshot and run catalog member import again: the device is added to the person's existing `origin: import` grant, while a grant issued through a request rather than import does not receive it. To remove the access, delete the peer on the gateway through your existing management process. Resolve every `missing` item as well.
6. **Switch to `enforce`.** Once drift is zero, switch the endpoint from `readOnly` to `enforce` in `/etc/dopusk-vpn-agent/config.json`, restart the agent (`systemctl restart dopusk-vpn-agent`), verify **Test connection** reports **Connected** without `vpn_endpoint_read_only`, and raise the entitlement and system `reconcileCeiling` to `enforce`. From then on `dopusk` is the only writer of peers: stop generating `[Peer]` blocks and `syncconf` calls in your IaC and add `PostUp = /usr/local/bin/dopusk-vpn-agent restore %i` to the `[Interface]` section ([ADR-0009](adr/0009-vpn-module.md#6-wireguard-and-amneziawg-adoption-full-import-single-writer-thereafter)).

## 5. Close Access Paths Outside dopusk

Restrict direct grants after membership import and before switching to `enforce`.
Reconciliation runs after a successful snapshot refresh. Scheduled refreshes
use `snapshot.interval` (default `15m`). In `enforce`, an extra membership can
grant access until a refresh detects it and the revocation job runs.
[Reconciliation and drift](ADMIN.md#reconciliation-and-drift)

Review these access paths on the platforms before enabling enforcement.

- **Keycloak:** dopusk manages group memberships and, on grant revocation,
  removes direct assignments of the revoked catalog item's realm and client
  roles unless `connection.directRoles.mode` is set to `ignore`. Default realm
  roles and default groups, identity provider mappers, LDAP role or group
  mappers, and roles granted indirectly through a directly assigned composite
  role still grant access outside dopusk.
- **GitLab:** dopusk reads direct memberships on catalog groups and projects.
  Access inherited through a group shared with another group or project is
  outside that list, as are pending email invitations.
  [Direct group members](https://docs.gitlab.com/api/group_members/#list-all-group-members),
  [direct project members](https://docs.gitlab.com/api/project_members/#list-all-direct-members-of-a-project),
  [pending invitations](https://docs.gitlab.com/api/invitations/#list-all-pending-invitations-for-a-group-or-project)
- **GitHub:** dopusk reconciles organization and team catalog items. Direct
  repository access and pending repository collaborator invitations are outside
  its scope. Snapshots include pending organization and team invitations, and
  reconciliation can report an extra invitation when its account is already
  known to dopusk. An invitation identified only by its invitation ID has no
  matching account. Review pending invitations in GitHub as well.
  [Organization invitations](https://docs.github.com/en/organizations/managing-membership-in-your-organization/inviting-users-to-join-your-organization),
  [repository collaborators](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-outside-collaborators/adding-outside-collaborators-to-repositories-in-your-organization)
- **VPN (OpenVPN):** Because the legacy CA remains in the server's `ca` bundle
  while adopted profiles live, any certificate still issued by easy-rsa outside
  dopusk is accepted by the server without appearing in dopusk's inventory.
  Retire legacy CA issuance as soon as the switch completes, restrict the
  management Unix socket with `management-client-user`, and revoke stray legacy
  serials with `dopusk-vpn-agent revoke --endpoint <id> --serial <hex>`.

### Keycloak

[Русская версия](ru/ADOPTION.md#keycloak-прямые-роли-и-обходные-пути)

Catalog access in Keycloak is granted through group memberships. When a grant is
revoked (manually, on expiry, on offboarding, or through **Enforce** on extra
access), dopusk removes the user's membership in the catalog group and, under
the default `connection.directRoles.mode: remove`, also removes direct realm and
client role assignments that match the revoked catalog item's roles. The removed
direct roles are recorded in the worker log (`connector-keycloak`, `Removed
direct Keycloak roles on revoke`). If Keycloak
denies removing a direct role (for example, `Users:map-roles` is missing on the
service client, the account is protected, or an external user store rejects the
write), dopusk still removes the group membership and reports `unmanaged_access`
instead of marking the grant revoked.

Offboarding removes every direct role of the account. Once the account is disabled, dopusk removes each realm and client role assigned to it directly, whatever catalog item it belongs to, except the realm default role with its composition and the roles listed in `connection.directRoles.keep`. The removed roles are listed on the offboarding step, in the audit event of the account step, and in the worker log (`connector-keycloak`, `Removed direct Keycloak roles on offboarding`). A role Keycloak refuses to remove stays on the account and is shown as remaining with its reason; the others are still removed, and **Retry** repeats the attempt. `systems[].offboardingUnmanagedAccess: keep` (per system) and `connection.directRoles.mode: ignore` (per Keycloak connection) leave every direct role in place. Removed roles are not restored by reactivating the person: request the access through a catalog item again. An account that holds a `realm-management` role is never disabled, so its direct roles stay too.

What dopusk leaves untouched on revocation:

- the realm default role (`default-roles-<realm>`, identified by its role ID in
  the realm settings) and every role in its composition (`offline_access`,
  `uma_authorization`, account console roles, and any nested composite roles);
- roles listed in `connection.directRoles.keep` (`realm:<name>` and
  `client:<client>:<name>`);
- direct roles that belong to other catalog items or are not part of the revoked
  item;
- catalog roles granted indirectly through a directly assigned composite role —
  direct-role revocation in this version matches only the exact directly
  assigned role, not roles nested inside another composite.

Configuration keys on a Keycloak system (`systems[].connection.directRoles`):

- `mode`: `remove` (default) removes matching direct roles on revocation;
  `ignore` skips reading and removing user role mappings, preserving group-only
  behavior for installations that intentionally manage direct roles outside
  dopusk.
- `keep`: list of role identifiers (`realm:<name>`, `client:<client>:<name>`)
  that dopusk never removes. The realm default role does not need to be listed.

Review these additional Keycloak access paths before relying on revocation and
enforcement:

- **Default roles and default groups:** Keycloak assigns
  `default-roles-<realm>` and any configured default groups to every new user.
  Keep application and catalog roles out of `default-roles-<realm>` and default
  groups: dopusk never removes the realm default role, so roles placed there
  reach every new user outside the catalog. When an active catalog role is
  identical to or nested inside `default-roles-<realm>`, **Reconciliation**
  displays a warning banner listing those roles.
- **Direct catalog role reconciliation:** under effective `enforce` (when
  neither `systems[].reconcileCeiling` nor `DOPUSK_RECONCILE_CEILING` caps it to
  `observe`), reconciliation automatically removes directly assigned catalog
  roles—and directly assigned composite roles containing catalog roles—detected
  on non-protected accounts unless `connection.directRoles.mode` is `ignore`,
  while leaving unrelated non-catalog direct roles, `default-roles-<realm>`,
  and `connection.directRoles.keep` untouched. In `observe`, use **Enforce** or
  **Remove all access** in **Reconciliation**.
- **External identity provider mappers:** OIDC and SAML identity provider
  mappers can re-assign direct roles or group memberships on every sign-in,
  restoring access right after dopusk revokes it. Limit IdP mappers to profile
  attributes or remove role and group mappers for catalog-managed access.
- **LDAP and user federation mappers:** LDAP role and group mappers can re-grant
  roles during synchronization or reject Admin API removals (`unmanaged_access`).
  Keep catalog-managed roles and groups outside LDAP mappers, or list
  intentionally LDAP-managed roles in `connection.directRoles.keep`.

### GitLab

Group Owners can add group members and share groups with other groups. Project
Maintainers and Owners can add direct project members. Sharing a project with a
group requires the project Owner role. For everyday access, use `guest`,
`reporter`, or `developer` as the dopusk catalog maximum. Reserve `maintainer`
and `owner` for people who need to administer projects or groups.
[Group membership](https://docs.gitlab.com/user/group/#add-users-to-a-group),
[project membership](https://docs.gitlab.com/user/project/members/#add-users-to-a-project),
[roles and permissions](https://docs.gitlab.com/user/permissions/),
[sharing projects and groups](https://docs.gitlab.com/user/project/members/sharing_projects_groups/)

The dopusk GitLab connector requires a Self-Managed instance administrator
token. The GitLab.com settings below describe platform controls.
[GitLab token](INSTALL.md#3-gitlab-token)

| Setting | Availability | Action |
| --- | --- | --- |
| **Prevent group member invitations** (`disable_invite_members`) | Self-Managed and Dedicated, Premium and Ultimate, 18.0+ | Enable under **Admin > Settings > General > Visibility and access controls** to reserve invitations for instance administrators, including the dedicated dopusk account. Review sharing separately. [Admin settings](https://docs.gitlab.com/administration/settings/visibility_and_access_controls/#prevent-invitations-to-groups-and-projects), [GitLab 18.0 release notes](https://docs.gitlab.com/releases/18/gitlab-18-0-released/#disable-user-invitations) |
| **Disable Group/Project members invitation** | GitLab.com, Premium and Ultimate, 18.0+ | On a top-level group with enterprise users, enable under **Settings > General > Permissions and group features** to block invitations in the group hierarchy, including invitations by Owners. [Group settings](https://docs.gitlab.com/user/group/manage/#prevent-invitations-to-a-group), [GitLab 18.0 release notes](https://docs.gitlab.com/releases/18/gitlab-18-0-released/#disable-user-invitations) |

On Free, restrict membership management by keeping the standard Owner and
Maintainer roles with designated administrators. On Free and Premium, review
the following controls under **Settings > General > Permissions and group
features** on the groups you manage.

| Setting | Availability | Action |
| --- | --- | --- |
| **Projects in `group` cannot be shared with other groups** | Free and above, Self-Managed and GitLab.com | Enable to block project sharing. Check existing shares first because shared groups lose project access. Check subgroups for Owner overrides. [Prevent project sharing](https://docs.gitlab.com/user/project/members/sharing_projects_groups/#prevent-a-project-from-being-shared-with-groups) |
| **Members cannot invite groups outside of `group` and its subgroups** | Free and above, Self-Managed and GitLab.com | Enable on the top-level group to prevent its subgroups and projects from inviting groups outside that hierarchy. Review shares inside the hierarchy separately. [Restrict group sharing](https://docs.gitlab.com/user/project/members/sharing_projects_groups/#prevent-inviting-groups-outside-the-group-hierarchy) |
| **Users cannot be added to projects in this group** (`membership_lock`) | Premium and Ultimate, Self-Managed and GitLab.com | Enable under **Membership** where access should come through group membership. Set it on each relevant subgroup. The lock also blocks the API call dopusk uses to add direct project members. Keep it off on groups with projects that use `project:` catalog grants. Owners can still grant access through group membership or sharing, subject to the other controls. [Membership lock](https://docs.gitlab.com/user/group/access_and_permissions/#prevent-members-from-being-added-to-projects-in-a-group) |
| **Allow users to request access** | Free and above, Self-Managed and GitLab.com | Clear it to route new requests through dopusk. On public projects, clear **Users can request access** under **Visibility, project features, permissions**. Review pending requests separately. [Group requests](https://docs.gitlab.com/user/group/access_and_permissions/#prevent-users-from-requesting-access-to-a-group), [project requests](https://docs.gitlab.com/user/project/members/#prevent-users-from-requesting-access-to-a-project) |
| **Minimum role required to create projects** and **Roles allowed to create subgroups** | Free and above, Self-Managed and GitLab.com | Require at least Maintainer for project creation and restrict subgroup creation to Owners. [Project creation](https://docs.gitlab.com/user/group/#specify-who-can-add-projects-to-a-group), [subgroup creation](https://docs.gitlab.com/user/group/subgroups/#change-who-can-create-subgroups), [Groups API](https://docs.gitlab.com/api/groups/#update-group-attributes) |

When adopting GitLab service identities with project or group access tokens (`connection.serviceCredentials`), set `scopes` to the minimum set every issued token needs (default `["read_api"]`), cap `maxLevel` (default `developer`) and `maxDays` (≤ 365), and pair it with `connection.scope`. GitLab retains a revoked resource token bot as a member for up to 30 days before garbage collection; dopusk revokes all active tokens of the bot on the resource and omits resource token bots without an active token in `listMembers`, so post-revocation reconciliation does not raise false `extra` drift. Note two limitations of this filter: `listMembers` hides any member whose username matches `^(?:project|group)_\d+_bot_[a-z0-9]+$` and has no active token on the resource without checking `bot: true`, and when `maxDays` is shorter than the grant duration and the token expires before the grant, `listMembers` hides the bot and reconciliation raises `missing` drift.

### GitHub

Organization owners can invite people to join the organization. Team maintainers
can add existing organization members to their teams. Repository admins can grant
repository access to individuals and teams, including outside collaborators where
organization policy allows it. Grant everyday access through the organization
and team `member` levels in dopusk. Reserve team `maintainer` and repository
**Admin** for designated administrators. Give teams **Maintain** or a lower
repository role for everyday access.
[Organization invitations](https://docs.github.com/en/organizations/managing-membership-in-your-organization/inviting-users-to-join-your-organization),
[team maintainers](https://docs.github.com/en/organizations/organizing-members-into-teams/assigning-the-team-maintainer-role-to-a-team-member#about-team-maintainers),
[repository roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization#permissions-for-each-role)

Configure these controls under **Settings > Member privileges** for the organization.

| Setting | Availability | Action |
| --- | --- | --- |
| **Base permissions** | Free, Team, Enterprise Cloud | Set to **No permission** to give members private repository access through assigned teams or other explicit grants. Internal repositories retain at least Read access. [Base permissions](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/setting-base-permissions-for-an-organization) |
| **Allow members to create teams** | Free, Team, Enterprise Cloud | Clear under **Team creation rules** to reserve team creation for organization owners. [Team creation permissions](https://docs.github.com/en/organizations/managing-organization-settings/setting-team-creation-permissions-in-your-organization) |
| **Repository creation** | Free, Team, Enterprise Cloud | Clear the repository types available to members. Organization owners can still create repositories. [Repository creation permissions](https://docs.github.com/en/organizations/managing-organization-settings/restricting-repository-creation-in-your-organization) |
| **Allow repository administrators to invite outside collaborators to repositories for this organization** | Enterprise Cloud | Clear under **Repository outside collaborators** to restrict outside invitations to organization owners. An enterprise policy can set this restriction centrally. On Free and Team, limit who holds repository **Admin**, which includes this invitation permission. [Outside collaborator permissions](https://docs.github.com/en/enterprise-cloud@latest/organizations/managing-organization-settings/setting-permissions-for-adding-outside-collaborators), [enterprise policy](https://docs.github.com/en/enterprise-cloud@latest/admin/enforcing-policies/enforcing-policies-for-your-enterprise/enforcing-repository-management-policies-in-your-enterprise#enforcing-a-policy-for-inviting-outside-collaborators-to-repositories) |

### Sentry

Organization owners and managers invite members in Sentry, and a SAML or OIDC sign-in adds a `member` at first login. Members add themselves to teams while the organization allows joining and leaving. dopusk manages the organization role and direct team memberships through one internal integration. Grant everyday access through the `member` role and team items in dopusk; reserve `admin`, `manager` and `owner` for designated administrators.
[Membership, roles and permissions](https://docs.sentry.io/organization/membership/)

| Control | Where | Action |
| --- | --- | --- |
| **Membership at sign-in (JIT)** | SAML or OIDC provider | Under `enforce` on the `orgRole` item, a member added at sign-in without a grant is removed on the next run and returns at the next sign-in. Import the existing members before switching the item to `enforce`, or keep it in `observe`. |
| **Open Membership** (`allowJoinLeave`) | Organization settings | Turn it off so that team memberships change only through owners, managers and dopusk. While it is on, a team joined or left by a member shows as missing or extra access. |
| **Team Admin role** | Team memberships | dopusk adds team members with the default team role and never changes the team role. Grant **Team Admin** in Sentry; its holders are ordinary team members for dopusk. |
| **Invitations by owners and managers** | **Members** | An invited member without a grant appears as extra access on the `orgRole` item or the team once the invitation is pending. **Accept** it in dopusk or enforce the removal. |
| **SCIM provisioning** | SaaS Business and Enterprise plans | A member provisioned through SCIM is refused by Sentry when dopusk changes it, and the change ends with `system_denied`. Do not provision one organization through both SCIM and dopusk. |
| **Role and team mappings of the provider** | SAML or OIDC provider | Keep role and team assignments out of the attribute mappings of the provider, or they return removed access at the next sign-in. |
