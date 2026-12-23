---
title: "Using dopusk"
description: "Sign in, request and track access, extend it or give it up, and approve requests as a resource owner."
---

Short guide for employees and resource owners. For administration and catalog setup, see [ADMIN.md](./ADMIN.md).

---

## Sign in and profile

Sign in through your organization's identity provider (**Sign in with SSO**): dopusk stores no passwords of its own. On first sign-in your UI language comes from your browser (`Accept-Language`) or the installation default; use the controls at the bottom of the sidebar to choose English, Russian, Simplified Chinese or Japanese (each is named in its own language) and the light, dark, or system theme. Your choices are saved in your profile, and emails to you use the same language.

![Sign-in screen](screens/en/light/01-login.png)

Open the account menu in the header and choose **My sessions** to see your devices, IP addresses, sign-in times, and expiry times. You can end an individual session or end all other sessions after confirmation; your current session remains active.

The same dialog lists your **Sign-in methods**. Click **Connect** next to another configured provider to link it to your active session without comparing email addresses (this is how you attach a provider with `emailTrust: never`, such as GitHub), or **Unlink** after confirmation to remove a method; the last working method of a configured provider cannot be unlinked.

Choose **Agent keys** in the same account menu to manage scoped credentials for MCP agents acting on your behalf ([MCP.md](./MCP.md)). When agent access is enabled by an administrator, click **Issue key**, optionally set a label (up to 64 characters), pick scopes and a lifetime (1–90 days), and copy the key once before closing the dialog—it is not shown again. You can revoke any active key at any time, including while agent access is turned off.

## Home

**Home** (`/`) opens work resources in a new tab. It shows active access with a resource link and combines roles that open the same address into one tile. Search by resource name, host, or system. Use the pin button to keep a tile at the top for your account in this browser.

The **Now** section appears when access will expire soon or an approval needs your decision. It links to **My access** or **Approvals** for the next action. Use **My access** to find access without a link and **Catalog** to request access.

## My access

**My access** (`/access`) lists every active access item you hold, when it was granted, and when it expires.

- **With an expiry date:** dopusk sends reminders before expiry (by default 14, 7, and 1 days prior). Click **Extend** (or open the **Now** block when an item expires soon) to choose a new duration up to the allowed maximum and send an extension request. Once submitted, the grant shows **Extension pending**.
- **No expiry:** requires no extension.
- **Give up access:** open the `⋯` menu on an active item to return access early. The grant moves to the **History** tab.
- **History:** shows revoked, expired, and given-up access with the revocation reason. Revoked access can only be restored with a new request.

![My access](screens/en/light/02-my-access.png)

For access with multiple levels, request another level on the active grant. Increases and downgrades requested by regular holders go through approval. dopusk records the new level once the target system confirms the change. If the grant expires before the change is applied, dopusk cancels the change. The request history shows the result.

At expiry, dopusk closes the grant in **My access**. In Observe mode, access can remain available in the target system. Ask the resource owner or an administrator if it needs to be removed.

An **Also granted via** label in **My access** means another grant covers the item at its current level through its full term.

### Accept a GitHub invitation

When GitHub sends an invitation for granted organization or team access, sign in with the GitHub account linked to dopusk and accept the invitation. The grant can already appear as active in **My access** while GitHub is waiting for you to accept it.

### Sign in to a Kubernetes cluster

1. Get the cluster's kubeconfig and sign-in instructions from your administrator. Use the context for the cluster named on your grant and sign in with the same organization account you use in dopusk.
2. Run [`kubectl auth whoami`](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_auth/kubectl_auth_whoami/) in that context. Compare the username in the output with **Cluster username** on your active grant in **My access**.
3. If the usernames differ, check the selected context and the account you signed in with.

### Connect to a Yandex Managed PostgreSQL database

On an active grant for a Yandex Managed PostgreSQL database, **My access** shows a **How to connect** button in the row actions. It opens a dialog with:

- **Host** and **Port**: the primary host of the cluster and port `6432`.
- **TLS**: the settings for a direct connection, for example from a GUI client: mode `verify-full` and the CA file. The **CA certificate** link opens the public [Yandex Cloud CA](https://storage.yandexcloud.net/cloud-certs/CA.pem). The `yc` commands below need neither.
- **Databases**: the databases your administrator listed for the system, in that order.
- **Role**: the database role of this access item.
- **Database login**: the login of your account in the database.
- For a password grant: the time of the last delivery, whether you can order a new password now, and the **Get password** button. When a new password cannot be ordered now, the button is disabled and the hint reads “A new password isn’t available right now.”; the specific reason for a refused order appears in the dialog.

Only you, the holder, see the button and the dialog, and only while the grant is active. The dialog itself holds no password. Closing it returns focus to the **How to connect** button, or to the search field when the grant is no longer listed.

**With IAM sign-in,** connect from the command line, which is the way verified for IAM:

1. If the dialog shows a sign-in command, run it once: `yc init --federation-id=<federation-id>`. Without that command, sign in with your own `yc` profile as your administrator describes.
2. Install the `psql` client. If the grant lists several databases, choose one. Run the connect command shown: `yc managed-postgresql connect --id <cluster-id> --db=<database>`.

**Copy** puts the exact command on the clipboard and the dialog confirms it. If the browser blocks the clipboard, the command stays on screen: select it and copy it yourself.

The dialog also gives short notes for DBeaver and DataGrip: host, port, database, user, and SSL mode `verify-full` with the CA file. Signing in straight from a GUI client with IAM is not confirmed, so use `yc managed-postgresql connect` when you can.

**With password sign-in,** you need no Yandex Cloud account and no `yc` sign-in. Use the host, port, database, user name, `verify-full` TLS mode and CA certificate from the dialog in any PostgreSQL client, such as `psql` or a GUI client:

1. Click **Get password** in the connection dialog. The password dialog replaces it: click **Get password** to confirm the order, or **Cancel** to close it without ordering, and keep the dialog open until the password is ready. The tab creates a one-time recipient key and orders a new password for your account. If the browser cannot securely receive a password, the dialog shows “This browser cannot securely receive a password. Use a supported browser.” and the order cannot be confirmed.
2. Click **Copy password** and store the password in your password manager before closing the dialog. The password is shown once; it stays in the dialog until you close it, and clicking **Close** closes the dialog and removes the password from the page. Leaving the page or going back in the browser also closes the dialog and clears the password and the one-time key.
3. The tab can claim the password for five minutes after it is issued. If the pickup expires before you receive the password, the password is not delivered; click **Get password** again while your access allows a new order. When password reissue is set to `once`, an unclaimed pickup does not count.

Email delivery must be enabled on the installation and your account must have a usable email address; otherwise **Get password** is refused and no password is delivered. An accepted order has the installation write a new password to your cluster user; after the write, the installation stores the sealed password and queues the email to your address about the issuance in one step, so a password is not delivered unless its email notification was queued. That email is sent afterwards: if the mail server is unavailable after the email is queued, you can still receive the password before the email is sent. The email names the system, the user name and the time and never contains the password. If you did not request the password, contact an administrator. The previous password stops working when the new password is written: a client that signs in with it again is refused, while a connection already open keeps working until it has to authenticate again. Only one order can be open at a time for your account in a system. When password reissue is set to `once` for the system, you can receive one password per access period: after a delivery, further orders are refused until the access ends and is granted again; a pickup that expired unclaimed does not count. A pickup that reached the tab counts as delivered for that period even if you closed the dialog before copying it; if the response was lost before the password appeared, the pickup still counts as delivered and the password cannot be shown again. With `repeatable`, you can order another password; with `once`, it counts for the access period.

If the data is incomplete, the dialog says what is missing:

- **No databases listed:** it shows no connect command. Ask an administrator to list the databases.
- **No database login:** it asks you to contact an administrator, because your login in the database is not known yet. The other values stay visible.
- **A value in an unsupported format:** it shows a note to contact an administrator in place of the command that would contain the value, whether it is the federation ID, the cluster ID or a database name. The other values stay visible.

### Connecting over SSH

1. Request SSH access in **Catalog** for the host group and local account you need.
2. After approval, open the active SSH grant in **My access** and request an SSH certificate. Paste your OpenSSH public key, for example the contents of `~/.ssh/id_ed25519.pub`. Keep the matching private key on your computer.
3. Save the issued certificate as `~/.ssh/dopusk-cert.pub`. Inspect its validity and principals, then connect using the account and host provided by your administrator.

   ```sh
   ssh-keygen -L -f ~/.ssh/dopusk-cert.pub
   ssh -l deploy -i ~/.ssh/id_ed25519 -o CertificateFile=~/.ssh/dopusk-cert.pub web.example.com
   ```

Request a fresh certificate when the current one expires. Its lifetime is limited by the system's certificate lifetime and the earliest expiry of the grants it uses. Giving up access stops new issuance immediately. A certificate already issued can still start a session until its displayed expiry.

To add a device to an active WireGuard, AmneziaWG, or OpenVPN grant, open its `⋯` menu and choose **VPN profile**.

- **Download to this device or phone** (WireGuard and AmneziaWG) or **Download to this device** (OpenVPN) is available in current browsers with WebCrypto X25519, including Safari. Where a browser has no ML-KEM-768 in WebCrypto, the panel loads its own implementation; the profile is sealed the same way. Enter a device name and choose **Prepare profile**. Keep the dialog open until the profile is ready. For WireGuard and AmneziaWG, choose **Download .conf** and import the file into your VPN app, or choose **Show QR** and scan it in the app on your phone. For OpenVPN, choose **Download .ovpn** and import the file into your OpenVPN client (OpenVPN profiles are file-only and have no QR code).
- **Send by email** sends the profile to the email address on your person card.

The downloaded profile is shown once. Save the file (or scan the code for WireGuard and AmneziaWG) before closing the dialog. Keep the file and QR code private and use each profile on one device.

The **VPN profile** dialog also lists active devices for that grant. To revoke a lost or unused device, choose **Revoke** next to it and confirm **Revoke device**. The device loses access after the VPN gateway updates, and you can issue a new profile if needed. Administrators can also view and revoke a person's VPN devices on the person card (`/people/:id`).

## Requesting access

Open **Catalog** (`/catalog`) to browse requestable access items across connected systems. Access is requested only through items or packages in the catalog—there are no free-text or off-catalog requests. Click an item's name to open its access card (properties, owners, and holders if visibility allows).

Access items can belong to an application. The catalog lists them under the application's name, the **Application** filter shows the access items of one application, and the access card names the application of the item.

Owners and administrators can follow links between access items in **Relationships**. Administrators can add, remove or restore links based on naming patterns or manual rules there. GitLab inheritance follows the GitLab group hierarchy.

![Access card](screens/en/light/12-resource-card.png)

Requests take three steps, and your browser keeps the draft until you send it:

1. **Who and what (`/catalog`):** search or filter by system, click **Add** on one or more items, then click **Continue to request** in the selection bar. In the cart, choose **For me** or **For someone else** (if enabled in Settings; while **Request visibility** is set to **Request participants and admins**, non-administrators cannot submit requests for someone else regardless of **Who can request for someone else**). Items with a direct grant or a pending request are marked and excluded from submission. **Already granted via** names a different item that covers this access when you can see that item's holders. You can still request a separate grant if the requested level is available.

![Catalog and request cart](screens/en/light/03-catalog.png)

2. **Duration and justification (`/requests/new`):** set the duration (preset pills or **Until date**, up to the item's maximum; perpetual access has no duration input) and enter a justification if required. A separate grant requires justification when visible coverage lasts through the requested term at the requested level. For GitLab, choose the inherited level or a higher level.

![Request step 2: duration and justification](screens/en/light/04-request-new.png)

3. **Review (`/requests/new/review`):** verify the recipient, items, approvers, and justification, then click **Send request**.

![Request step 3: review](screens/en/light/05-request-review.png)

### Access packages

When administrators configure requestable access packages, **Catalog** shows an **Access packages** group above individual rights:

- **Requesting a package.** Click **Request package** on a card to see its included rights, levels, system icons, detailed description, and how many of those rights you already hold. Pick one duration (up to the package limit) and recipient rules, add a justification if needed, and send the request. Approvers decide each component, and access is granted together once all parts are approved; individual items of a package request cannot be cancelled separately, so cancel the whole request if needed.
- **Via access package.** In **My access** (`/access`), packages appear in **Access packages** with per-component states, and each held component grant shows `via access package “…”`. Extension and level changes on package-managed grants are handled through the package rather than individually.
- **Extending and giving up.** When a package grant enters its extension window, click **Extend** on the package card to renew all its components together. Click **Give up** on the package card to release the package; any component access you also hold directly or through another active package stays in place.

## Tracking and cancelling requests

Open **Requests** (`/requests`) to check status across **Sent by me**, **For me**, and **All** (visibility of other people's requests depends on Settings).

When a request is finished — every item is final, or an offboarding is completed — the requester, recipient or an administrator can archive it. A comment is required when a step failed, and optional otherwise. Choose **Archived requests** to find it again; its detail, decisions and audit remain available. A retry that starts work returns it to working requests.

![Requests list](screens/en/light/06-requests.png)

Open a request (`/requests/:id`) to see item-by-item progress: submitted -> awaiting approval (step 1 or 2) -> approved or rejected (with comment) -> granting -> granted.

- While no decision has been made on the request, the requester can click **Cancel request** (or **Cancel item** on a single undecided item).
- If someone else requested access for you, only the requester can cancel the pending request; once granted, you can return it via **Give up access** in **My access**.
- On a rejected item, click **Request again** to reopen the cart with that item.
- For an offboarding request, non-administrators see the overall status (**Offboarding in progress**, **All access removed**, or **Action needed** with **Requires administrator action**), without per-system account or access details.

![Request detail and progress](screens/en/light/07-request-detail.png)

## People

Open **People** (`/people`) to search employees and guests by name or login (offboarded people are hidden by default).

![People directory](screens/en/light/09-people.png)

Open a person's page (`/people/:id`) to view their details, the resources they own, and—depending on visibility settings—their active access and request history. You always see your own full page. When requesting for others is allowed, click **Request access** from a person's page to open the catalog with that recipient pre-selected.

![Person page](screens/en/light/10-person-detail.png)

## Service identities

When an administrator enables service identities (or when you already own one), **Service identities** (`/service-identities`) appears in your navigation.

- **Create:** click **Create service identity** and enter a display name, unique login, and purpose. New service identities start active with no access and cannot sign in to the panel.
- **Request access:** open **Catalog** and choose your service identity as the recipient in the cart—you can request access for your own service identities even when requesting for other people is turned off. Because you own the identity, separation of duties prevents you from approving requests for it.
- **Retire:** click **Retire** on the **Service identities** screen or on the identity's card (`/people/:id`) to disable it and revoke all its active access. Your own person card also lists the service identities you own.

### Issue a token

When a service identity holds active access in a system that issues access tokens (such as GitLab project or group access tokens), only its current owner can issue a token:

1. Open the service identity's card (`/people/:id`), find **Access tokens**, and click **Issue token** next to the active access item. Browser pickup requires a current browser with WebCrypto X25519, including Safari. Where a browser has no ML-KEM-768 in WebCrypto, the panel loads its own implementation; the token is sealed the same way.
2. Confirm **Issue token**. Issuing rotates the token in the target system and immediately revokes the previous token, so anything using the old token stops working right away.
3. Keep the dialog open until the token is ready, then click **Copy token** before closing with **Done**.

The token expires at the earlier of the grant expiry date and the system's maximum token lifetime (`min(grant expiry, maxDays)`). Extending the grant does not extend a token already issued; issue a new token after extension.

The token is sealed to your browser for a five-minute pickup window, shown once, and never stored in dopusk or sent by email. Keep the token private. If you close the dialog before copying—or if pickup expires—click **Issue token** again to rotate and receive a fresh token. If rotation fails because the token is no longer active in the target system, revoke or wait for the grant to close and submit a new access request, or contact an administrator.

## For resource owners

If you own a system or specific access item, **Approvals** appears in your navigation and **Catalog** gains a **My resources** tab (`/catalog?tab=manage`) with a read-only list of what you own. Open **Approvals** (`/approvals`) to approve or reject pending items (rejection requires a comment). For manual decisions, only eligible people other than the requester and recipient can approve. If automatic approval of owner requests is on, dopusk can record your first approval when you request standard access you own for someone else. Administrators approve requests to grant or increase privileged access.

![Approvals queue](screens/en/light/08-approvals.png)

Owners can initiate revocation or a downgrade directly, including for their own access. If the holder is another owner of the resource, an administrator or a third owner must approve the change, including for privileged access. Administrators can initiate these changes directly.

### Recertification tasks

When recertification is enabled by an administrator and there are tasks assigned to you, **Recertification** appears under **For owners** in navigation (`/recertification`) with the count of tasks awaiting your decision.

- **Confirm** keeps the holder's active access unchanged and records your optional note in the audit log.
- **Revoke access** (in the `⋯` row menu) opens a confirmation dialog with an optional note, revokes the grant, and queues removal in the target system.
- Nobody can decide their own access. A non-admin owner who needs to revoke a co-owner's access submits a peer revocation request from the resource or person page instead.
