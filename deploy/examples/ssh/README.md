# OpenSSH host configuration for dopusk

1. On hosts in the trust zone, install `40-dopusk.conf` in `/etc/ssh/sshd_config.d/` and confirm the main configuration includes it.
2. Put the active and additional public keys for that zone in `/etc/ssh/dopusk_user_ca.pub`, one key per line.
3. On hosts in `web-prod`, install `auth_principals/deploy` as `/etc/ssh/auth_principals/deploy` (`root:root`, mode `0644`). Use the corresponding group and local account for each principals file you manage.
4. Run `sshd -t` and verify the effective `trustedusercakeys` and `authorizedprincipalsfile` settings in `sshd -T` before reloading the service.

See [Connecting an SSH certificate authority](../../../docs/INSTALL.md#connecting-an-ssh-certificate-authority) for dopusk configuration.
