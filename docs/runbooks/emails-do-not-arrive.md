---
title: "Emails do not arrive"
description: "Diagnose missing notification emails: SMTP relay, outbox retries and failed notification rows."
---

## Symptoms

- People report no "request submitted", "awaits approval", "item approved" or "access granted" emails, while requests, approvals and grants work in the panel.
- `dopusk_notifications_failed_total{channel="email"}` grows, or `dopusk_notifications_sent_total{channel="email"}` stays flat after activity.
- `notification` rows with `channel = 'email'` stay `pending` or turn `failed`.

Email never blocks a request: the row and the job are written with the scenario, `worker` retries for about an hour (`outbox.*`), then marks the row `failed`, logs it and counts it.

## Steps

### 1. Confirm that email is on and what the config says

```sh
kubectl -n dopusk get configmap dopusk -o go-template='{{index .data "config.yaml"}}' | grep -A8 '^  email:'
```

No `email:` block means `notify.email.enabled` is `false` in the values: turn it on as in [Installing dopusk](../INSTALL.md#email). Check `from`, `smtp.host`, `smtp.port` and `smtp.security` against the relay; the password is never in the config, only the variable name `passwordEnv`.

### 2. Read the metric and the worker log

`worker` exposes `/metrics` on port `9464`; query `dopusk_notifications_sent_total` and `dopusk_notifications_failed_total` with `channel="email"` (labels `event`, `adapter="smtp"`), or open the notifications panel of the dashboard.

```sh
kubectl -n dopusk logs deploy/dopusk-worker --tail=500 | grep 'Notification delivery failed'
```

The log line carries `code` and `kind`; it never carries the password or the recipient address.

| `code` | `kind` | Meaning and action |
|---|---|---|
| `smtp_unavailable` | `retryable` | Connection, DNS, timeout or an SMTP `4xx`: step 4 (network, relay) |
| `smtp_auth_failed` | `permanent` | The relay rejected the account: wrong `user` or password, or the account may not send as `from`; step 5 |
| `smtp_rejected` | `permanent` | The relay answered `5xx`: the sender or recipient is refused, or the TLS mode does not match the port; step 5 and the relay log |
| `smtp_not_configured` | `permanent` | `worker` runs without the email config: step 1 |
| `recipient_unavailable` | `permanent` | The person has no address or is inactive: not a delivery fault |
| `recipient_not_entitled` | `permanent` | Nobody at that address may still see the request or the access: by design |

### 3. List the unsent emails

```sql
SELECT n.id, n.event, n.recipient_id, n.status, n.created_at, n.sent_at
FROM notification n
WHERE n.channel = 'email' AND n.status <> 'sent'
ORDER BY n.id DESC
LIMIT 50;
```

Look at the jobs of the same rows for the last error:

```sql
SELECT t.id, t.status, t.attempts, t.created_at, t.last_error
FROM outbox_task t
WHERE t.operation = 'notify' AND t.status IN ('queued', 'failed')
ORDER BY t.created_at DESC
LIMIT 50;
```

### 4. Check the path from `worker` to the relay

- `networkPolicy.worker.egress` has an entry for the address and port of the relay (see [Email](../INSTALL.md#email)); without it the connection times out and the mail stays `pending`, then `failed`.
- The relay host resolves from the namespace (DNS egress is enabled, `networkPolicy.dns`).
- The relay listens on the port and the mode matches it: `starttls` on 587, `tls` on 465, `none` only on a trusted plain port.
- The relay log shows the connection attempt from the node or pod network; no entry means the traffic is blocked before the relay.

### 5. Check the account and the sender

- The Secret of `worker` has the key `DOPUSK_SMTP_PASSWORD` (or the key set in `secrets.worker.smtp`), and the pods restarted after the last change: a running pod keeps its old environment (`kubectl -n dopusk rollout restart deploy/dopusk-worker`). A missing password with an SMTP `user` stops `worker` at start.
- The relay account may send as `from`, and the domain of `from` has SPF and DKIM for the relay. Mail that the relay accepts but the mailbox provider moves to junk shows up as `sent` here: check the junk folder and the DMARC reports.

### 6. Verify

After the fix a message in the retry window goes out by itself. A row already `failed` is final: dopusk does not repeat the event. Submit a test request as a test user and confirm that `dopusk_notifications_sent_total{channel="email"}` grows and the author receives "request submitted".

## Expected result

- No new `Notification delivery failed` lines for `channel: email`.
- `dopusk_notifications_failed_total{channel="email"}` stops growing.
- A test request produces its emails in the language of each recipient.
