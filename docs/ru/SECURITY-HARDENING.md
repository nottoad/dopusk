# Усиление защиты

[English](../SECURITY-HARDENING.md) | [Русский](SECURITY-HARDENING.md) | [简体中文](../zh/SECURITY-HARDENING.md)

## Гибридный TLS 1.3

Рекомендации проверены 3 декабря 2026 года. Группа `X25519MLKEM768` сочетает X25519 и ML-KEM-768, чтобы защитить записанный трафик от расшифровки в будущем. Группа согласуется отдельно для каждого TLS-соединения. Подлинность сторон по-прежнему проверяется по сертификатам, и гибридный обмен ключами совместим с классическими подписями сертификатов. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024)

В используемой версии Bun 1.4.5 клиенты `fetch` и `node:tls` по умолчанию предлагают `X25519MLKEM768`. Исходящие HTTPS-запросы dopusk и его TLS-соединения с PostgreSQL и SMTP используют гибридную группу, когда её согласует другая сторона. Оставьте выбор групп исходящего TLS за рантаймом, чтобы получать обновления его настроек по умолчанию. Если другая сторона не поддерживает гибридную группу, стороны могут согласовать классическую. [Документация Bun по TLS](https://bun.com/docs/runtime/http/tls)

API скачивания профилей WireGuard и AmneziaWG использует гибридное шифрование на уровне приложения. Держатель передаёт открытый ключ устройства и одноразовый открытый ключ получателя. Процесс `worker` шифрует остаток профиля с PSK для ключа получателя с помощью ML-KEM-768 + X25519. Закрытый ключ устройства остаётся у клиента. Держатель может однократно забрать зашифрованный остаток с `Cache-Control: no-store`. Процесс `worker` удаляет просроченные записи выдачи и отзывает устройства, за которыми вовремя не забрали профиль. Панель создаёт ключи и расшифровывает профиль во вкладке. Доставка по почте доступна и в браузерах без поддержки ML-KEM-768. [Проект VPN](../adr/0009-vpn-module.md#8-post-quantum)

### PostgreSQL

Используйте PostgreSQL 18 или новее с TLS-библиотекой, которая поддерживает эту группу, например OpenSSL 3.5 или новее. Если TLS уже включён на сервере, задайте параметр в `postgresql.conf` или в группе параметров управляемого сервиса и примените конфигурацию. Значение по умолчанию в PostgreSQL 18 — `X25519:prime256v1`. Две классические группы в примере сохраняют совместимость с клиентами без поддержки гибридного обмена. [Параметр PostgreSQL `ssl_groups`](https://www.postgresql.org/docs/18/runtime-config-connection.html#GUC-SSL-GROUPS)

```conf
ssl_groups = 'X25519MLKEM768:X25519:prime256v1'
```

Оставьте включённой проверку сертификата и имени сервера. Если TLS завершается на пулере, настройте и проверьте отдельно соединение от клиента до пулера и от пулера до базы. [Настройка TLS к базе](INSTALL.md#1-база-данных)

### Ingress, Gateway и Keycloak

Разрешите TLS 1.3 и группу `X25519MLKEM768` на HTTPS-слушателе, который завершает соединение. Для NGINX с OpenSSL 3.5 или новее оставьте настройки библиотеки по умолчанию, если с ними группа уже согласуется. Если нужен явный список групп, укажите в блоке нужного сервера `ssl_conf_command Groups X25519MLKEM768:X25519:prime256v1;`. В совместимой версии Envoy Gateway добавьте `X25519MLKEM768`, `X25519` и `P-256` в список `spec.tls.ecdhCurves` политики `ClientTrafficPolicy` для слушателя. После применения политики проверьте сборку прокси и сам слушатель. [Директивы NGINX](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_conf_command) · [Группы TLS в Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/security/ssl.html#post-quantum-cryptography-pqc) · [Политика TLS в Envoy Gateway](https://gateway.envoyproxy.io/docs/tasks/security/secure-gateways/#customize-gateway-tls-parameters)

Так же настройте HTTPS-слушатель перед Keycloak, если его рантайм не поддерживает гибридный TLS, например со штатным поставщиком TLS в JDK 21. Настройте браузер и dopusk на работу через этот слушатель и убедитесь, что URL издателя совпадает с `issuer` в документе обнаружения OIDC. Прокси защищает TLS-соединение, которое на нём завершается. Отдельное соединение от прокси до Keycloak требует собственной защиты, а Keycloak продолжает подписывать токены OIDC настроенным ключом realm. [Гибридный TLS в OpenJDK](https://openjdk.org/jeps/527) · [Публикация панели](INSTALL.md#публикация-панели)

### SMTP-релей

Используйте STARTTLS на порту 587 или неявный TLS на порту 465 с доверенным сертификатом релея. Разрешите TLS 1.3 и гибридную группу на слушателе, который принимает исходящую почту. Например, в Postfix 3.10 с OpenSSL 3.5 или новее можно оставить оба параметра `tls_eecdh_auto_curves` и `tls_ffdhe_auto_groups` пустыми, чтобы группы определялись конфигурацией OpenSSL. Проверьте режим и порт, которые использует `worker`. Эта настройка защищает соединение до релея. У каждого следующего почтового сервера своя политика TLS, а сами письма хранят содержимое сообщения. [Настройка почты](INSTALL.md#почта) · [Изменения TLS в Postfix 3.10](https://www.postfix.org/announcements/postfix-3.10.0.html) · [Группы OpenSSL по умолчанию](https://docs.openssl.org/3.5/man3/SSL_CONF_cmd/)

### Проверка каждой точки подключения

Выполните подходящую команду с OpenSSL 3.5 или новее из той сети, откуда подключается клиент. Подставьте имя сервера и порт. Если сертификат выдан частным удостоверяющим центром, добавьте `-CAfile /path/to/ca.pem`.

```sh
openssl s_client -connect access.example.com:443 -servername access.example.com \
  -verify_hostname access.example.com -verify_return_error -tls1_3 \
  -groups X25519MLKEM768 -brief </dev/null

openssl s_client -connect db.example.com:5432 -starttls postgres \
  -servername db.example.com -verify_hostname db.example.com -verify_return_error \
  -tls1_3 -groups X25519MLKEM768 -brief </dev/null

openssl s_client -connect smtp.example.com:587 -starttls smtp \
  -servername smtp.example.com -verify_hostname smtp.example.com -verify_return_error \
  -tls1_3 -groups X25519MLKEM768 -brief </dev/null
```

Для неявного TLS в SMTP используйте порт 465 без `-starttls smtp`. Убедитесь, что рукопожатие TLS 1.3 завершилось, сертификат прошёл проверку, а согласованная группа — `X25519MLKEM768`. Если клиент предлагает только эту группу, проверка показывает, способен ли сервер её согласовать. Повторите команду без `-groups`, чтобы проверить выбор OpenSSL по умолчанию. Если настройки рабочего клиента отличаются, проверьте группу на рабочем клиенте или сервере. [Команда OpenSSL `s_client`](https://docs.openssl.org/3.5/man1/openssl-s_client/)

## Зависимости от поставщиков

- **Внешние HTTPS-сервисы.** Группу должен поддерживать сервер. В проверке 3 декабря 2026 года её согласовали Google OAuth API, Google Admin API и GitLab.com. GitHub API и GHCR не согласовали её, когда клиент предлагал только гибридную группу. Проверьте адрес своей инсталляции, включая прокси или собственный GitLab.
- **OIDC, аутентификация GitHub App и аттестации релиза.** Гибридный TLS не меняет алгоритмы подписи токенов и артефактов. Подпись OIDC зависит от поставщика удостоверений, JWT в GitHub App подписывается RS256, а переход аттестаций GitHub зависит от поддержки подписи и проверки в GitHub и Sigstore. [Работа над ML-DSA для OIDC в Keycloak](https://github.com/keycloak/keycloak/pull/50358) · [JWT для GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) · [Задача ML-DSA в Sigstore](https://github.com/sigstore/cosign/issues/5269)
- **Аутентификация SSH и VPN.** Алгоритмы подписи задаются параметром, а долгоживущие ключи удостоверяющих центров и закреплённые сертификаты можно заменить. Срок ротации отслеживается через `secretExpiresAt`. Гибридная подпись SSH требует поддержки и на клиенте, и на сервере OpenSSH. Гибридный TLS агента VPN защищает транспорт, а аутентификация по сертификатам P-384 остаётся классической. Её переход на ML-DSA зависит от поддержки таких сертификатов в TLS-клиенте Bun. Для OpenVPN важны возможности TLS-библиотек обеих сторон и поддержка новых алгоритмов сертификатов на клиенте. [Проект SSH](../adr/0008-ssh-certificate-authority.md) · [Проект VPN](../adr/0009-vpn-module.md#8-post-quantum)

[//]: # (dopusk-en-source: d0a5a0a67b171a25cf94067d66a02e35dbe72d163c4e24172d9370fbd26d481f)
