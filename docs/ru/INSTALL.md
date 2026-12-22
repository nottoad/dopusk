---
title: "Установка dopusk"
description: "Установка через Helm или Compose, настройка Keycloak и коннекторов, секреты, уведомления и проверка установки."
---

dopusk поставляется как один образ контейнера, один Helm chart и одна база данных PostgreSQL. Инсталляция хранит свои values (в своём GitOps-репозитории) и свои секреты (в своём хранилище секретов): по умолчанию chart не принимает значений секретов, только ссылки на существующие Secret; `secrets.create` — исключение для пробного запуска ([шаг 4](#4-секреты)).

Примеры в `deploy/examples/` — отправная точка:

| Файл | Что даёт |
|---|---|
| `values.example.yaml` | Values chart с плейсхолдерами: то, что задаёт инсталляция. |
| `argocd-application.example.yaml` | Application Argo CD: chart из GHCR, values из репозитория инсталляции. |
| `externalsecret.example.yaml` | Три Secret Kubernetes, по одному на процесс, которые доставляет External Secrets из хранилища секретов инсталляции. |

CI рендерит и валидирует все три файла вместе с chart; `bun run neutral:check` не даёт им содержать имена, адреса и секреты реальной инсталляции.

Без Kubernetes `deploy/compose/minimal/` запускает те же три процесса на одном хосте в Docker Compose — PostgreSQL, одноразовый `migrate`, `api` и `worker` — с публичными адресами и идентификаторами клиентов в `config.yaml` и секретами в `.env`. Для подключения шлюзов WireGuard, AmneziaWG и OpenVPN используйте `deploy/compose/minimal/compose.vpn.yaml` и `deploy/compose/minimal/config.vpn.example.yaml` (см. [Подключение VPN-шлюза (Compose)](#подключение-vpn-шлюза-compose)); Helm chart по-прежнему отклоняет `type: vpn`. Шаги [2](#2-realm-keycloak), [3](#3-токен-gitlab) и [8](#8-первый-вход) подходят для обоих вариантов; всё остальное на этой странице описывает chart. `deploy/compose/full/README.md` добавляет Keycloak с демо-realm, Mailpit, Prometheus и Grafana, чтобы попробовать всё на одном хосте; это демо, не для продакшена.

## Попробовать в GitHub Codespaces

Чтобы посмотреть dopusk до установки, [откройте репозиторий в GitHub Codespaces](https://codespaces.new/Nottoad/dopusk?quickstart=1) (кнопка в `README.ru.md`). При каждом старте codespace `.devcontainer/devcontainer.json` скачивает `ghcr.io/nottoad/dopusk:latest`, запускает стенд и заполняет примерный каталог. Тег следует за последним релизом из `main`. Используйте тестовые учётные записи и сценарий из `README.ru.md`.

- Первый запуск занимает несколько минут: создаётся codespace, выполняется `bun install`, скачиваются образы стенда и импортируется realm Keycloak. Панель откроется в новой вкладке браузера, когда ответит порт 3000; журнал создания заканчивается адресами и тестовыми учётными записями.
- В codespace стенд отвечает не на `localhost`, а по перенаправленным адресам: `https://<codespace>-3000.app.github.dev` — панель, `-8080` — Keycloak, `-8025` — Mailpit. Их используют вход, ссылки в письмах и `stand:seed`, а вкладка **Ports** показывает все три. В шагах быстрого старта подставляйте их вместо `http://localhost:<порт>`.
- Порты остаются приватными: открыть их можете только вы, войдя в GitHub. Не делайте их публичными: у стенда пароли из фикстуры.
- Codespace работает от вашей учётной записи GitHub и расходует вашу квоту Codespaces; prebuilds в репозитории нет. Закончив, остановите или удалите codespace.
- Чтобы применить обновлённый `devcontainer.json` в существующем codespace, обновите рабочую копию репозитория и один раз запустите **Codespaces: Rebuild Container**. Новые релизы dopusk загружаются при перезапуске codespace.
- Команды `stand:*` в codespace по умолчанию берут опубликованный образ. Чтобы запустить свои правки, соберите локальный образ командой `DOPUSK_STAND_IMAGE=dopusk:stand DOPUSK_STAND_SKIP_BUILD= bun run stand:up`.

## Что понадобится

- **Kubernetes** с CNI, который обеспечивает NetworkPolicy: chart поставляет NetworkPolicy на каждый процесс и включает их по умолчанию. Панель публикуется по HTTPS через Ingress или `HTTPRoute` Gateway API (см. [Публикация панели](#публикация-панели)).
- **Argo CD** или **Helm** для установки из командной строки (chart проверен с Helm 4.3.1).
- **External Secrets Operator** или любой другой способ создать три Secret, которые читает chart; для пробы chart может создать их из values (шаг 4).
- **PostgreSQL 18**, собранный с поддержкой ICU (входит в официальные пакеты и образы и образы CloudNativePG): одна база и две роли (шаг 1).
- **Провайдер входа**: [realm Keycloak](#2-realm-keycloak) или [Google Workspace](#google-workspace).
- **GitLab**, если используется: выделенная учётная запись администратора и токен (шаг 3).
- **Образ и chart** на GHCR: `ghcr.io/nottoad/dopusk` и `oci://ghcr.io/nottoad/charts/dopusk`, напрямую или через pull-through cache реестра инсталляции (шаг 6). Образ публикуется для `linux/amd64` и `linux/arm64`: один тег — мультиархитектурный индекс, а container runtime подтягивает вариант, соответствующий узлу.

## Процессы и их секреты

| Процесс | Команда | Что делает | Секреты |
|---|---|---|---|
| `api` | `dopusk api` | HTTP API, вход через OIDC и GitHub, отдача веб-панели | строка подключения роли приложения, секрет сессии, секрет клиента входа |
| `worker` | `dopusk worker` | очередь заданий, расписания, сверка, уведомления, вызовы коннекторов | строка подключения роли приложения, секреты коннекторов, webhook каналов уведомлений, пароль SMTP |
| `migrate` | `dopusk migrate` | миграции, очереди, системные строки, первый администратор; запускается перед установкой и обновлением | строка подключения владельца схемы |

Только `worker` держит секреты коннекторов. `api` покидает кластер только ради входа: его NetworkPolicy разрешает исходящий трафик к базе, IdP и DNS. Аварийные команды выполняются в поде `api`.

### Статистика использования и исходящий трафик

Статистика использования остаётся выключенной, пока администратор не выберет **«Отправлять анонимные отчёты»** на шаге входа в мастере первой настройки, в разделе **«Настройки» → «Статистика использования»** или в напоминании на страницах администратора; выбор **«Не отправлять»** не создаёт идентификатор установки и ничего не отправляет. Обновление существующей установки с миграцией `042_telemetry_consent` сбрасывает сохранённый выбор и удаляет сохранённый идентификатор, чтобы администратора спросили заново. После разрешения worker раз в день отправляет [анонимный отчёт](../TELEMETRY.md) (англ.) по HTTPS на `telemetry.dopusk.dev/v1/report`. Исходящий трафик подчиняется правилам сети для worker. Если приёмник недоступен, worker пропускает отправку. Чтобы выключить отправку для всей инсталляции Helm без запроса в панели, задайте `telemetry.enabled: false`. При развёртывании без chart задайте `DOPUSK_TELEMETRY=off` для API и worker (или `telemetry.enabled: false` в файле конфигурации).

### Облачная идентичность worker

Chart создаёт для `worker` отдельный ServiceAccount с именем Deployment этого процесса. Привяжите облачную идентичность к этому ServiceAccount и задайте аннотации провайдера в `worker.serviceAccount.annotations` (например, `eks.amazonaws.com/role-arn`). Если провайдеру нужна явная проекция токена, задайте `worker.serviceAccount.projectedToken.enabled: true`, укажите `audience` провайдера и абсолютный `path` к файлу в отдельном каталоге. Проекция по умолчанию выключена. При включении chart монтирует токен в `worker` только для чтения. Автоматическое монтирование токена Kubernetes API для `api` и `worker` остаётся выключенным.

### Секреты

| Secret | Ключ | Процесс | Содержимое |
|---|---|---|---|
| `dopusk-api-secrets` | `DOPUSK_DATABASE_URL` | `api` | Строка подключения роли приложения |
| | `DOPUSK_AUTH_SECRET` | `api` | Секрет сессии: случайный, 32 символа и более (`openssl rand -base64 32`) |
| | `DOPUSK_OIDC_CLIENT_SECRET` | `api` | Секрет клиента входа OIDC |
| | `DOPUSK_GITHUB_OAUTH_SECRET` | `api` | Секрет приложения GitHub для входа, когда провайдер с `type: github` называет эту переменную |
| `dopusk-worker-secrets` | `DOPUSK_DATABASE_URL` | `worker` | Та же строка подключения роли приложения |
| | `DOPUSK_KEYCLOAK_CLIENT_SECRET` | `worker` | Секрет служебного клиента Keycloak |
| | `GITLAB_ADMIN_TOKEN` | `worker` | Токен выделенной учётной записи администратора GitLab |
| | `DOPUSK_GOOGLE_WORKSPACE_KEY` | `worker` | JSON служебной учётной записи Google Workspace, если настроен коннектор |
| | `DOPUSK_GITHUB_KEY` | `worker` | Закрытый ключ RSA (PEM) GitHub App, если настроен коннектор |
| | `DOPUSK_PG_DEV_URL` | `worker` | Строка подключения для целевой БД PostgreSQL (`secrets.urlEnv`) |
| | `DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET` | `worker` | Секрет OAuth-клиента настроенного tailnet Tailscale |
| | `DOPUSK_HEADSCALE_API_KEY` | `worker` | Ключ API настроенного сервера Headscale |
| | `DOPUSK_SENTRY_TOKEN` | `worker` | Токен внутренней интеграции Sentry, если она настроена |
| | `DOPUSK_SSH_PROD_CA_KEY` | `worker` | Закрытый ключ Ed25519 CA (PEM) для настроенного центра сертификации SSH (`secrets.caPrivateKeyEnv`) |
| | `DOPUSK_NOTIFY_WEBHOOK_URL` | `worker` | Входящий webhook мессенджера или webhook-канала; только когда канал в `notify.channels` называет эту переменную. Без каналов Secret не нуждается в webhook |
| | `DOPUSK_SMTP_USER` | `worker` | Пример имени переменной логина SMTP-релея. Используется, если почта включена и `notify.email.smtp.userEnv` указывает на эту переменную |
| | `DOPUSK_SMTP_PASSWORD` | `worker` | Пароль учётной записи SMTP-релея. Используется с `notify.email.enabled`, одним из полей SMTP `user` или `userEnv` и `secrets.worker.smtp.enabled` |
| `dopusk-migrate-secrets` | `DOPUSK_DATABASE_URL` | `migrate` | Строка подключения владельца схемы |

Коннекторы, настраиваемые вне Helm chart (`kubernetes` и `vpn` в `config.yaml`), также передают свои секреты (`DOPUSK_KUBERNETES_TOKEN`, `DOPUSK_VPN_CLIENT_KEY` и ключи OpenVPN) исключительно процессу `worker`.

Имена Secret, их ключей и переменных коннекторов — это values (`secrets.*`, `systems[].secrets`); в таблице — значения по умолчанию, которые сохраняют примеры. База не хранит секретов.

Сами значения секретов в `systems[].connection` запрещены (ключи `agentClientKey`, `openvpnCaKey`, `openvpnTlsCryptKey`, `presharedKey`, `tlsCryptKey`, `passphrase` и подобные отклоняются при загрузке конфигурации); в `systems[].secrets` указываются только имена переменных окружения. Только `worker` читает и требует каждую переменную из `systems[].secrets` — передача секретов коннекторов в окружение `api` вызывает предупреждение при запуске, а `migrate` их не читает. Для VPN-шлюзов (включая OpenVPN) см. [Подключение VPN-шлюза (Compose)](#подключение-vpn-шлюза-compose) и `deploy/compose/minimal/compose.vpn.yaml`.

## Порядок установки

Настройка и проверка гибридного TLS для PostgreSQL, прокси и SMTP описана в [руководстве по усилению защиты](./SECURITY-HARDENING.md#гибридный-tls-13).

### 1. База данных

Создайте базу и две роли входа:

- **владелец схемы** (schema owner): владеет схемой; под ним подключается `dopusk migrate`;
- **роль приложения** с именем `dopusk_app`: под ней подключаются `api` и `worker`. Имя зафиксировано в коде.

При каждом запуске `dopusk migrate` выдаёт роли приложения то, что ей нужно: чтение и запись в таблицах приложения, вставку и чтение в журнале аудита, использование схемы `pgboss`, доступ только для чтения к таблицам миграций. Создайте роль до первой установки; созданная позже роль получит права при следующем обновлении.

База внешняя для chart; резервные копии — на стороне инсталляции: ежедневно и с одной проверенной процедурой восстановления. `db.maxConnections` (10) задаёт размер пула приложения каждого процесса; `api` и `worker` открывают ещё и отдельный пул `pg-boss`, размер которого не переопределяется (по умолчанию 10 подключений в `node-postgres`, то есть до `db.maxConnections + 10` на под `api` или `worker`; `migrate` на время миграций тоже открывает оба пула). Держите сумму по всем репликам `api`, `worker` и `migrate` меньше `max_connections` сервера PostgreSQL. Подключайтесь к PostgreSQL напрямую (или через pooler в режиме session), а не через pooler в режиме transaction: `pg-boss` и advisory locks опираются на состояние сессии.

TLS к PostgreSQL настраивается в строке подключения `DOPUSK_DATABASE_URL` через `sslmode` (например, `?sslmode=verify-full` или `?sslmode=require`). Для частного CA смонтируйте сертификат CA через `*.extraVolumes` и `*.extraVolumeMounts` и передайте его либо через `sslrootcert` в строке подключения (`PGSSLROOTCERT`), либо через `NODE_EXTRA_CA_CERTS` в `*.extraEnv`.

### 2. Realm Keycloak

Keycloak 26.8.2 или новее: служебный клиент настраивается через fine-grained admin permissions v2, а 26.8.2 — версия, в которой закрыты их известные уязвимости.

**Настройки realm**

1. Admin permissions: включено (Realm settings, General).
2. Self-registration: выключено.
3. User profile: атрибут `email` доступен пользователям только для чтения; редактируют его только администраторы.
4. SMTP: настроен. Новая учётная запись получает пароль письмом realm «set password»; без SMTP онбординг завершается ошибкой.

**Клиент входа.** Конфиденциальный клиент (например, `dopusk-web`) с включённым standard flow и redirect URI `{app.baseUrl}/api/auth/callback/keycloak`. Его ID идёт в `auth.providers[].clientId`, секрет — в `DOPUSK_OIDC_CLIENT_SECRET`, issuer realm — в `auth.providers[].issuer`.

В `auth.providers[]` задайте хотя бы один OIDC-провайдер: `id`, `name`, `type: oidc`, `issuer`, `clientId`, `clientSecretEnv` и необязательный `system`. Поле `system` связывает вход только с учётными записями соответствующей системы; без него внешняя учётная запись не создаётся. `auth.identitySystem` остаётся основной системой для онбординга.

Необязательное поле `emailTrust` задаёт доверие к email от провайдера (по умолчанию `claim`):

- `claim` (по умолчанию для `type: oidc`): доверяет адресу только при `email_verified: true`.
- `always`: принимает адрес без признака `email_verified` (используйте только для доверенных корпоративных каталогов, например Entra ID, если claim не передаётся).
- `never`: никогда не использует почту провайдера для сопоставления `person`, режима `domain`, `bootstrapAdmin` и связывания учётных записей (для публичных сервисов, где пользователь сам задаёт email).

Если у пользователя уже есть `auth_user` с подтверждённой почтой и он входит через другой провайдер с доверенным email, dopusk привязывает новую учётную запись входа (`auth_account`) к существующему пользователю и пишет событие `auth_account.linked` в журнал аудита. Оставляйте `claim` и `always` только для доверенных каталогов организации: стойкость входа определяется самым слабым из провайдеров, которым разрешено связывание.

Провайдер, чья почта не доверяется никогда (любой провайдер `type: github` и OIDC-провайдер с `emailTrust: never`), при входе не привязывается. Человек привязывает его в профиле: **Мои сеансы** → **Привязать** рядом с провайдером, затем подтверждает аккаунт у провайдера. Кому достанется способ, решает сеанс, запустивший привязку: адрес не доверяется и не сравнивается, а аккаунт GitHub, уже привязанный к другому пользователю, отклоняется с `sign_in_method_in_use`. См. [Способы входа](./ADMIN.md#способы-входа).

При обновлении перенесите прежние поля единственного провайдера в список и сохраните точное значение старого `auth.providerId` в `id` (по умолчанию было `keycloak`). Этот идентификатор используется в сохранённых аккаунтах входа; его изменение лишит пользователей входа. Старые поля и `DOPUSK_AUTH_ISSUER` / `DOPUSK_AUTH_CLIENT_ID` отклоняются при запуске. API предупреждает, если в сохранённых аккаунтах указан отсутствующий в списке провайдер.

GitLab или другую систему с OIDC можно добавить рядом с Keycloak: укажите отдельные `id: gitlab`, `name: GitLab`, `type: oidc`, `issuer: https://git.example.com`, `clientId`, `clientSecretEnv` и при необходимости `system: gitlab`. Зарегистрируйте `{app.baseUrl}/api/auth/callback/gitlab`, области `openid`, `profile`, `email` и передайте секрет только API. Для дополнительных направлений используйте `networkPolicy.api.additionalIdps`.

**Условие по значению в ID-токене.** Любой провайдер с `type: oidc` принимает необязательный блок `require` с полями `claim` (имя claim в проверенном ID-токене) и `anyOf` (непустой список допустимых строк). Значение claim в проверенном ID-токене может быть строкой или массивом строк; вход разрешается при точном совпадении хотя бы одного значения, а проверенный ID-токен без подходящего значения получает отказ `membership_required` без создания или изменения строк в базе. dopusk читает claim только из проверенного ID-токена — никогда из `userinfo`, access token или параметров запроса. При включённом `require` провайдер должен передавать `email` в самом ID-токене (как и с `hostedDomain`), иначе вход завершится с `unable_to_get_user_info`. Условие проверяется при каждом входе (первом и повторном), но уже открытая сессия живёт до `auth.sessionLifetime` (по умолчанию 12 часов); чтобы закрыть её сразу, используйте **«Заблокировать вход»** или оффбординг.

- **GitLab** — укажите пути групп в `groups_direct` (GitLab помещает в ID-токен прямое членство `groups_direct`, а унаследованное `groups` отдаёт только `userinfo`, который `require` не читает; `claim: groups` подходит, только если ваш провайдер включает `groups` прямо в ID-токен):

  ```yaml
    - id: gitlab
      name: GitLab
      type: oidc
      issuer: https://git.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_GITLAB_OIDC_SECRET
      system: gitlab
      emailTrust: claim
      require:
        claim: groups_direct # или `groups`, если провайдер передаёт их в ID-токене
        anyOf: [platform/dopusk]
  ```

- **Keycloak** — добавьте на клиент входа (`dopusk-web`) protocol mapper **Group Membership** (`oidc-group-membership-mapper`) или mapper ролей с включённой опцией **Add to ID token**, который записывает плоский claim `groups` (с полными путями, если включено) или `roles`:

  ```yaml
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: keycloak
      require:
        claim: groups
        anyOf: [/dopusk-users]
  ```

- **Microsoft Entra ID** — настройте claim `groups` или App Roles (`roles`) в регистрации приложения и укажите `emailTrust: always`, если tenant не присылает `email_verified`. У Entra ID есть лимит на число групп в ID-токене (свыше 200 групп провайдер убирает `groups` из токена и подставляет индикатор переполнения `_claim_names` / `hasgroups`), из-за чего проверка `require` по `groups` начнёт отказывать во входе; чтобы не упереться в лимит, используйте App Roles (`roles`) или фильтрацию групп, назначенных приложению:

  ```yaml
    - id: entra
      name: Microsoft Entra ID
      type: oidc
      issuer: https://login.microsoftonline.com/<tenant-id>/v2.0
      clientId: <app-client-id>
      clientSecretEnv: DOPUSK_ENTRA_OIDC_SECRET
      emailTrust: always
      require:
        claim: roles # или `groups` (ID групп), пока число групп ниже лимита токена Entra ID
        anyOf: [dopusk.member]
  ```

**Вход через GitHub.** Провайдер с `type: github` выполняет вход через OAuth GitHub — для команд, которые живут в GitHub. Обязательны `id`, `name`, `clientId` и `clientSecretEnv`. Зарегистрируйте точный redirect URI `{app.baseUrl}/api/auth/callback/{id}` в собственном GitHub App или OAuth-приложении, отдельном от App коннектора GitHub (закрытый ключ того App принадлежит `worker`). Разрешите исходящие запросы API к `github.com` (для обмена OAuth-кода на `/login/oauth/access_token`) и к `api.github.com` (или к хосту GitHub Enterprise Server из `baseUrl`).

```yaml
    - id: github
      name: GitHub
      type: github
      clientId: <client-id приложения для входа>
      clientSecretEnv: DOPUSK_GITHUB_OAUTH_SECRET
      system: github
      require:
        org: example
        teams: [platform]
```

- Человек сопоставляется только по числовому ID пользователя GitHub. Логин и адрес почты никогда не используются для сопоставления, регистрации и привязки, поэтому `emailTrust` для этого типа всегда `never` и другого значения не принимает.
- Необязательное поле `system` связывает провайдера с системой `github`. При первом входе dopusk сопоставляет человека без учётной записи входа, если у его учётки в этой системе тот же GitHub ID и привязка доверенная. Доверие даёт создание учётки в dopusk, подтверждённый в снимке адрес, импортированная выдача или отметка импорта людей. Для двух последних случаев почта человека должна отсутствовать или совпадать с `synced_email` учётки. Без `system` допуск по учётке недоступен, и для первого входа нужен режим `open`.
- Необязательный `require` ограничивает вход организацией (`org`) и участниками хотя бы одной из `teams`, записанных как `org/team-slug` или как короткий `team-slug`, когда задан `org`. Членство должно быть активным: ожидающее приглашение не считается. dopusk спрашивает API GitHub при каждом входе и при каждой явной привязке; ошибка или задержка ответа отклоняет с `membership_required`.
- `baseUrl` — адрес API GitHub Enterprise Server (например, `https://github.example.com/api/v3`); по умолчанию `https://api.github.com`. `scopes` по умолчанию `read:org` и `user:email`.

**Служебный клиент коннектора.** Рецепт со всеми политиками и разрешениями — в [`adr/0002-keycloak-service-client.md`](../adr/0002-keycloak-service-client.md); коротко:

- Конфиденциальный клиент (например, `dopusk-service`) с включёнными service accounts, без standard flow и без direct access grants, с выключенным full scope, клиентским scope по умолчанию `kc-admin-api` и только `realm-management:view-realm` на его служебной учётной записи.
  Его секрет идёт в `DOPUSK_KEYCLOAK_CLIENT_SECRET` (в `dopusk-worker-secrets`, только для `worker`; секрет клиента входа `DOPUSK_OIDC_CLIENT_SECRET` хранится в `dopusk-api-secrets` для `api`).
  В values это система типа `keycloak`: `connection.baseUrl`, `connection.realm`, `connection.clientId`; её `code` — `auth.identitySystem`.

```yaml
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
      clientId: dopusk-service
      protectedAccounts:
        - break-glass
        - dopusk-admin
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```
- **Разрешено**: все пользователи realm (создание, добавление в группы, отключение, завершение сессий, отправка письма «set password», назначение и снятие прямых ролей), все группы (создание, управление участниками), назначение ролей группам и незащищённым пользователям, просмотр клиентов.
- **Точечный запрет на защищённых учётных записях**: служебный клиент может читать защищённые учётные записи и управлять их членством в обычных группах, но не может изменять, отключать их, сбрасывать пароль или менять их прямые роли. Рецепт включает пользователей с привилегированными ролями; обязательный список `protectedUsernames` дополняет их администраторами dopusk и аварийной учётной записью. Изменять членство в группах с привилегированными ролями и группах из `protectedGroups`, включая дочерние, запрещено. Дополнительные учётные записи перечислите в `systems[].connection.protectedAccounts` для защиты внутри dopusk.
- **Прямые роли пользователей**: `systems[].connection.directRoles.mode` по умолчанию равен `remove` (задайте `ignore`, если установка ведёт прямые роли пользователей вне dopusk). В режиме `remove` отзыв выдачи снимает прямые назначения ролей отзываемой позиции (кроме роли realm по умолчанию и списка `keep`), а проверка подключения сообщает о недостающем праве `users_map_roles`, пока в realm не выполнен повторный полный запуск `dopusk keycloak-setup`; `ignore` отключает снятие прямых ролей и эту проверку. В `systems[].connection.directRoles.keep` перечисляются идентификаторы ролей (`realm:<имя>`, `client:<клиент>:<имя>`), которые не нужно снимать; роль realm по умолчанию указывать не требуется. Подробнее — в [ADOPTION.md, раздел 4 (Keycloak)](../ADOPTION.md#keycloak) ([русская версия](./ADOPTION.md#keycloak-прямые-роли-и-обходные-пути)).
- **Составные роли в каталоге**: при создании или изменении доступа каталог сразу отклоняет запрещённые роли по имени (встроенный список запретов и `connection.forbiddenRoles`). Составная роль, содержащая запрещённую на любой глубине, распознаётся по снимку: при каждом снимке коннектор помечает такие роли, и каталог отклоняет помеченные. Обе проверки сравнивают имена ролей без окружающих пробелов: роль, отличающаяся от запрещённой только такими пробелами, тоже запрещена; регистр сохраняется. Это работает только после первого успешного обновления снимка, следующего за изменением ролей в realm; до этого проверяются только имена. `snapshot.interval` (по умолчанию 15 минут) задаёт, как часто планируется обновление, а не верхнюю границу этой задержки: обновление, которое ждёт в очереди, завершилось ошибкой или не достучалось до Keycloak, отодвигает защиту. Составная роль, созданная или изменённая после последнего снимка или в realm, где снимка ещё нет, поймана не будет, а сохранённый ранее доступ не проверяется снова, пока его не изменят. Запрещающее разрешение служебного клиента — защита, которая держится в самом Keycloak: перезапускайте его настройку после каждого изменения ролей.
- **Принятые остаточные риски**: в Keycloak 26.8.2 на незащищённых учётных записях нельзя отделить смену почты (и отправку письма «set password» на новый адрес) и сброс пароля от отключения учётной записи, поэтому служебный клиент может и то и другое; полный список — в ADR.
  Меры: запрет на защищённых учётных записях, почта только для чтения в профиле, секрет только у `worker`, аудит каждой операции и предупреждения об истечении секрета. Пересмотрите эти риски после обновления Keycloak.

**Применение рецепта.** Образ несёт команду, которая его применяет: `dopusk keycloak-setup` (в checkout — `bun run keycloak:setup`). Она входит в realm `master` как администратор Keycloak или как клиент, созданный для настройки, записывает политики и разрешения служебного клиента, затем входит как служебный клиент и проверяет, что ему разрешено. Команда отказывает до первой записи, пока на служебной учётной записи есть роль `realm-management` кроме `view-realm`. `--dry-run` печатает план и ничего не пишет; `--protect-only` повторно синхронизирует защищённые учётные записи и привилегированные группы, а разрешающие права оставляет как есть. Код выхода: `0` — готово и проверено, `1` — вызов завершился ошибкой, `2` — отказ и ничего не записано, `3` — записано, но проверка показала, что служебный клиент ограничен слабее, чем требуется. Команда читает YAML-файл, адрес Keycloak и одну пару переменных для входа:

| Переменная | Значение |
|---|---|
| `DOPUSK_KC_SETUP_CONFIG` | Путь к YAML-файлу: `realm`, `serviceClientId`, `protectedUsernames` (администраторы dopusk и аварийная (break-glass) учётная запись), `protectedGroups` (необязательные пути групп), `forbiddenRealmRoles`, `forbiddenClientRoles` |
| `DOPUSK_KC_SETUP_BASE_URL` | Адрес Keycloak, без `/realms` |
| `DOPUSK_KC_SETUP_ADMIN_USER`, `DOPUSK_KC_SETUP_ADMIN_PASSWORD` | Администратор realm `master` |
| `DOPUSK_KC_SETUP_CLIENT_ID`, `DOPUSK_KC_SETUP_CLIENT_SECRET` | Клиент realm `master` с правами такого администратора — для инсталляции, где нет учётной записи администратора |

Задаётся ровно одна пара: команда отказывает до первого вызова (`2`), если заданы обе пары, если задана только одна переменная пары или не задано ничего. Клиент создаётся в `master` для настройки: конфиденциальный, с включёнными служебными учётными записями (service accounts), его служебная учётная запись держит роль `admin` realm `master` (или детальные права администратора, покрывающие вызовы настройки), и ему назначена встроенная клиентская область (client scope) `kc-admin-api` как область по умолчанию. Без этой области Keycloak 26.8.2 отвечает `401 Unauthorized` на каждый вызов своего Admin REST API. Секрет клиента попадает в Secret Job так же, как учётные данные администратора, и не попадает в вывод команды.

Chart эту команду не запускает. В Kubernetes запустите её разовым Job в namespace релиза, когда realm и служебный клиент уже существуют. Учётные данные для входа идут в отдельный Secret, никогда — в Secret `api`, `worker` или `migrate`; создайте его из файла, как в [шаге 4](#4-секреты), и удалите после запуска:

```sh
kubectl -n dopusk create secret generic dopusk-keycloak-setup --from-env-file=keycloak-setup.env
```

```yaml
# keycloak-setup.yaml: kubectl -n dopusk apply -f keycloak-setup.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: dopusk-keycloak-setup
data:
  keycloak-setup.yaml: |
    realm: main
    serviceClientId: dopusk-service
    protectedUsernames: [dopusk-admin, second-admin, break-glass]
    protectedGroups: []
    forbiddenRealmRoles: [platform-admin]
---
apiVersion: batch/v1
kind: Job
metadata:
  name: dopusk-keycloak-setup
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: keycloak-setup
          image: ghcr.io/nottoad/dopusk:<appVersion of the chart>
          args: ["keycloak-setup"]    # ["keycloak-setup", "--dry-run"] — только план
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          env:
            - name: DOPUSK_KC_SETUP_CONFIG
              value: /etc/dopusk/keycloak-setup.yaml
            - name: DOPUSK_KC_SETUP_BASE_URL
              value: https://idp.example.com
          envFrom:
            - secretRef:
                name: dopusk-keycloak-setup    # DOPUSK_KC_SETUP_ADMIN_USER, DOPUSK_KC_SETUP_ADMIN_PASSWORD или DOPUSK_KC_SETUP_CLIENT_ID, DOPUSK_KC_SETUP_CLIENT_SECRET
          volumeMounts:
            - name: config
              mountPath: /etc/dopusk
              readOnly: true
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: config
          configMap:
            name: dopusk-keycloak-setup
        - name: tmp
          emptyDir: {}
```

`kubectl -n dopusk logs job/dopusk-keycloak-setup` заканчивается строкой `Verified: the service client can do what dopusk needs and none of what the setup denies.` Чтобы запустить снова, удалите Job и примените файл заново. NetworkPolicy chart не выбирают этот Job; если в namespace исходящий трафик запрещён по умолчанию, разрешите ему доступ к Keycloak. Если образ берётся из частного зеркала, добавьте `imagePullSecrets`, как в [шаге 6](#6-образ).

Когда администратор dopusk добавляется или удаляется, обновите `protectedUsernames` и запустите Job снова с `--protect-only`. Повторяйте полный запуск после изменения ролей или членства, а также после обновления до релиза, рецепт которого добавляет права (например, `Users:map-roles`), чтобы обновить статические цели и области FGAP. Полный запуск всегда выдаёт `Users:map-roles`, что бы ни было задано в `directRoles.mode`: установка, которой это право не нужно, убирает область `map-roles` из `dopusk-users-allow` после каждого полного запуска. `--protect-only` проходит и с этой областью, и без неё. Проверяйте разрешения только на тестовом realm, с проверкой запретов из раздела [Проверка коннекторов](#проверка-коннекторов).

### 3. Токен GitLab

- **Выделенная учётная запись администратора** инстанса: токен никогда не принадлежит учётной записи работающего человека.
- Personal access token со scope `api`; если на инстансе включён Admin Mode, токен несёт ещё и `admin_mode`. Проверка подключения в панели назовёт недостающий scope.
- Срок действия — один год. Он живёт в хранилище секретов, попадает только в `worker` и ротируется по истечении или при компрометации. Запишите день истечения в `secretExpiresAt` системы GitLab: dopusk предупредит за 30 и 7 дней.
- Токен действует на весь инстанс. Задайте отдельные группы и проекты в `connection.scope.groups` и `connection.scope.projects`. Чтобы включить группу со всеми её подгруппами, используйте `connection.scope.groupTrees`. Чтобы добавить проекты этих групп, задайте `connection.scope.treeProjects: true`. По умолчанию этот параметр равен `false`. Чтобы ограничить онбординг и отключение учётных записей, используйте `connection.scope.usernamePrefix`. На рабочем инстансе начните с нескольких действительно нужных групп.
- При обновлении снимка dopusk помечает учётные записи, которые GitLab определяет как ботов или внутренних пользователей. Сверка пропускает их членство.
- **Защищённые учётные записи**: активные администраторы dopusk и учётные записи из `systems[].connection.protectedAccounts` защищены от отключения и повторного письма с паролем; сверка и приведение могут менять их членство в обычных группах. `root` GitLab и собственная служебная учётная запись каждого коннектора остаются защищены от изменения членства. Отключённые или заблокированные администраторы не защищены от отключения учётной записи, чтобы оффбординг мог завершиться.
- Задайте `connection.oidcProvider` (и `connection.createAccounts: true`, если dopusk должен создавать недостающие учётные записи GitLab).
- GitLab хранит идентификатор identity provider в каждой привязанной учётной записи как `extern_uid`. По умолчанию это субъект (`sub`) учётной записи Keycloak: с ним dopusk создаёт учётные записи GitLab и по нему привязывает учётную запись из снимка к человеку. Если провайдер настроен на другое поле `uid_field`, например `preferred_username`, задайте `connection.oidcUidField: login`: тогда dopusk использует логин учётной записи Keycloak в обоих случаях. Опция требует `connection.oidcProvider`. Учётная запись Keycloak без логина завершает создание учётной записи GitLab ошибкой с причиной; её субъект не подставляется.

```yaml
systems:
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
      oidcProvider: keycloak
      scope:
        groups:
          - example/tooling
      protectedAccounts:
        - dopusk-admin
        - ci-bot
    secrets:
      tokenEnv: GITLAB_ADMIN_TOKEN
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```

Ключ в Secret `dopusk-worker-secrets` (`secrets.worker.existingSecret`, передаётся только в `worker`): `GITLAB_ADMIN_TOKEN` (`secrets.tokenEnv`).

### Google Workspace

Включите Admin SDK API в проекте Google Cloud и создайте отдельную служебную
учётную запись. Назначьте ей пользовательскую роль Workspace для чтения
пользователей и групп и управления участниками групп. Начните с прямого доступа.
Если требуется делегирование на весь домен, укажите в `connection.delegatedAdmin`
почту выделенного пользователя Workspace и разрешите только три области доступа
из [ADR-0005](../adr/0005-google-workspace-service-account.md). Права
суперадминистратора нужны человеку, который разрешает делегирование в консоли
Google. Храните JSON служебной учётной записи в `dopusk-worker-secrets`
(`secrets.worker.existingSecret`) под ключом `DOPUSK_GOOGLE_WORKSPACE_KEY`
(`secrets.serviceAccountKeyEnv`). Укажите срок действия или дату ротации в
`secretExpiresAt`. Если настроен и вход через Google OIDC, поместите секрет
веб-клиента OAuth в `dopusk-api-secrets` (например, `DOPUSK_GOOGLE_OIDC_SECRET`).

```yaml
systems:
  - code: workspace
    name: Google Workspace
    type: google-workspace
    connection:
      domain: example.com
      scope:
        groups: [engineering@example.com]
      forbiddenGroups: [workspace-admins@example.com]
    secrets:
      serviceAccountKeyEnv: DOPUSK_GOOGLE_WORKSPACE_KEY
    secretExpiresAt: "2027-03-01"
    reconcileCeiling: observe
```

В `connection.domain` укажите домен Workspace. `customerId` позволяет читать
каталог всего клиента Workspace. По умолчанию `scope.groupDomain` совпадает с
доменом. В `scope.groups` и `forbiddenGroups` укажите адреса групп. В
`protectedAccounts` можно перечислить адреса или идентификаторы учётных записей,
чьё членство коннектор должен сохранить. Разрешите `worker` исходящие
HTTPS-соединения к `oauth2.googleapis.com` и `admin.googleapis.com`.

Для входа через Google добавьте провайдера с `issuer: https://accounts.google.com`,
`id: google`, `hostedDomain: example.com` и `system: workspace`. Возьмите его `clientId`, `clientSecretEnv` и секрет OIDC для API
из отдельного клиента OAuth для веб-приложения. Зарегистрируйте адрес возврата
`{app.baseUrl}/api/auth/callback/google`. Разрешите API доступ к провайдеру и
адресам выдачи токена, данных пользователя и ключей из его документа обнаружения.
При смене провайдера учитывайте сохранённый идентификатор провайдера и связи
учётных записей.
В панели выберите «Проверить подключение», обновите снимок и откройте
«Импорт». Коннектор управляет прямым членством. Оффбординг отзывает доступы,
которыми управляет dopusk, и блокирует вход в dopusk. Учётной записью Workspace
управляйте в Google. Внешние участники без записи доступа видны в сверке как
лишние права. Группы с непрямыми участниками доступны для наблюдения. Для
автоматического приведения снимок должен подтвердить, что в группе только
прямые участники. Порядок ротации ключа описан в
[ADR-0005](../adr/0005-google-workspace-service-account.md).

### GitHub

dopusk подключается к GitHub через GitHub App, установленный на целевую организацию, и никогда — через personal access token ([ADR-0006](../adr/0006-github-app.md), англ.). Выдайте App разрешение организации **Members: read** для снимков и импорта либо **Members: write**, если dopusk также выдаёт и отзывает членство. Процесс `worker` подписывает запросы закрытым ключом App и сам запрашивает токены установки (installation token).

- `connection.org` — логин организации.
- Задайте `connection.appId` (числовой ID App) или `connection.clientId` (client ID App): требуется ровно одно из двух, и `worker` использует его как issuer своего JWT для аутентификации.
- `connection.installationId` необязателен. `worker` всегда находит установку (installation) организации; если ID задан, он дополнительно проверяет, что установка совпадает, иначе завершается ошибкой `system_denied`, — так подключение закрепляется за одной установкой App. [Как найти installation ID](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
- `connection.scope.teams` ограничивает команды, которыми может управлять dopusk: опустите его для всех команд, задайте `[]`, чтобы не управлять ни одной. `scope.org: false` исключает объект членства в организации, сохраняя каталог учётных записей; `scope.org: true` нужен, чтобы выдавать и отзывать прямое членство в организации и чтобы оффбординг отключал учётные записи в организации. `connection.protectedAccounts` и `connection.import.excludeTeams` / `excludeAccounts` защищают и пропускают учётные записи и команды так же, как в других коннекторах. `connection.baseUrl` по умолчанию — `https://api.github.com`.
- Храните закрытый ключ RSA App (PEM) в Secret `worker` под переменной из `secrets.privateKeyEnv`; при установке через Helm это Secret с именем из `secrets.worker.existingSecret`. Срок действия ключа не ограничен: для ротации замените секрет, перезапустите `worker`, проверьте связь и отзовите прежний ключ в GitHub.

```yaml
systems:
  - code: github
    name: GitHub
    type: github
    connection:
      baseUrl: https://api.github.com
      org: example
      appId: 123456
      installationId: 654321
      scope:
        teams: [platform]
    secrets:
      privateKeyEnv: DOPUSK_GITHUB_KEY
    reconcileCeiling: observe
```

Начните с потолка `observe`. У членства в GitHub нет поля срока действия, поэтому остановленный `worker` откладывает отзыв выданных на срок доступов до своего запуска. Пути получения доступа мимо dopusk, которые нужно проверить до включения `enforce`, перечислены в [руководстве по внедрению](../ADOPTION.md#github) (англ.).

### 4. Секреты

Три Secret из таблицы выше должны существовать в namespace релиза до первой установки или синхронизации: Job `migrate` — это pre-install-хук, он стартует раньше каждого обычного ресурса релиза и ждал бы Secret, которого ещё нет. Есть два способа; используйте один из них.

**A. Существующие Secret (по умолчанию, для любой постоянной инсталляции).** Chart только ссылается на них через `secrets.*.existingSecret`.

1. Соберите значения из таблицы выше (webhook — только когда он нужен каналу, пароль SMTP — только когда релей требует входа) и поместите их в хранилище секретов инсталляции.
2. Скопируйте `deploy/examples/externalsecret.example.yaml` (`external-secrets.io/v1`), укажите имя SecretStore и удалённые ключи, примените. External Secrets создаст `dopusk-api-secrets`, `dopusk-worker-secrets` и `dopusk-migrate-secrets` в namespace релиза.
3. Любой другой инструмент работает так же: до первой синхронизации три Secret существуют в namespace релиза с ключами из таблицы.

Для пробы без External Secrets создайте те же три Secret из файлов, чтобы ни одно значение не попало в командную строку или историю оболочки. Каждый файл содержит строки `KEY=value` с ключами из таблицы; не коммитьте их, ставьте `chmod 600` и удаляйте после:

```sh
kubectl create namespace dopusk
kubectl -n dopusk create secret generic dopusk-api-secrets --from-env-file=api.env
kubectl -n dopusk create secret generic dopusk-worker-secrets --from-env-file=worker.env
kubectl -n dopusk create secret generic dopusk-migrate-secrets --from-env-file=migrate.env
```

**B. Secret, создаваемые chart (только для пробы).** С `secrets.create: true` chart сам рендерит три Secret под именами `secrets.*.existingSecret` из `secrets.api.stringData`, `secrets.worker.stringData` и `secrets.migrate.stringData`: ключи — из таблицы (или заданные в `secrets.*`), значения — строки. Держите их в отдельном файле values, который не коммитится:

```yaml
# secrets.values.yaml: никогда не коммитить
secrets:
  create: true
  api:
    stringData:
      DOPUSK_DATABASE_URL: "<строка подключения роли приложения>"
      DOPUSK_AUTH_SECRET: "<случайная строка, 32 символа и более>"
      DOPUSK_OIDC_CLIENT_SECRET: "<секрет клиента входа>"
  worker:
    stringData:
      DOPUSK_DATABASE_URL: "<строка подключения роли приложения>"
      DOPUSK_KEYCLOAK_CLIENT_SECRET: "<секрет служебного клиента Keycloak>"
      GITLAB_ADMIN_TOKEN: "<токен учётной записи администратора GitLab>"
  migrate:
    stringData:
      DOPUSK_DATABASE_URL: "<строка подключения владельца схемы>"
```

```sh
helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> \
  --namespace dopusk --create-namespace -f values.yaml -f secrets.values.yaml
```

- Рендер завершается ошибкой и называет ключ, когда отсутствует или пуст один из читаемых процессами ключей: три ключа `api`, URL базы `worker` с каждой переменной коннектора, webhook канала и, с почтой и `secrets.worker.smtp.enabled`, пароль SMTP, URL базы `migrate`. Ключ из `connectorKeys`, указывающий на другой Secret, здесь не требуется.
- `stringData` принимается только с `create: true`: при `false` схема отклоняет секретное значение в values.
- Secret `migrate` — это хук, созданный перед миграцией и удалённый после её успеха: учётные данные владельца схемы не остаются в кластере. Поды `api` и `worker` перезапускаются при изменении созданного Secret.
- Значения попадают в запись релиза Helm и в вывод `helm get manifest`, а с Argo CD — в любой репозиторий, где лежат values. Именно поэтому способ годится только для пробы: не используйте его с Argo CD и values в git и не храните `secrets.values.yaml` в каком-либо общем месте.
- Chart владеет созданными Secret. Применение Secret или ExternalSecret с тем же именем конфликтует с релизом или борется с ним; чтобы перейти к способу A, создайте постоянные Secret под новыми именами, направьте на них `secrets.*.existingSecret` и установите `create: false` в том же обновлении. Одно только выключение `create` удаляет два обычных Secret.

### 5. Values

Скопируйте `deploy/chart/values.example.yaml` в репозиторий инсталляции и замените каждый плейсхолдер:

| Плейсхолдер | Замените на | Ключи |
|---|---|---|
| `dopusk.example.com` | Публичный HTTPS-адрес панели | `app.baseUrl`, `httpRoute.hostnames[]` |
| `admin@example.com` | Почта первого администратора | `bootstrapAdmin` |
| `idp.example.com`, `main` | Хост и realm Keycloak | `auth.providers[].issuer`, `connection.baseUrl` и `connection.realm` системы Keycloak |
| `dopusk-web`, `dopusk-service` | ID клиента входа и служебного клиента | `auth.providers[].clientId`, `connection.clientId` системы Keycloak |
| `git.example.com` | Хост GitLab | `connection.baseUrl` системы GitLab |
| `keycloak` | Имя OIDC-провайдера в учётных записях GitLab | `connection.oidcProvider` системы GitLab |
| `example/tooling` | Группы, которыми может управлять коннектор | `connection.scope.groups` системы GitLab |
| `break-glass`, `dopusk-admin`, `ci-bot` | Учётные записи, защищённые от отключения | `connection.protectedAccounts` каждой системы |
| `2027-06-01` | Дни истечения секрета служебного клиента и токена GitLab | `secretExpiresAt` каждой системы |
| `shared-gateway`, `gateway-system`, `https` | Имя, namespace и HTTPS-listener существующего Gateway | `httpRoute.parentRefs` |
| `gateway-data`, `monitoring` | Namespace прокси Gateway и подов, которые собирают метрики | `networkPolicy.api.ingress.from`, `networkPolicy.metrics.from` |
| `database`, `postgres` | Namespace и поды кластера PostgreSQL | `networkPolicy.*.database` |
| `198.51.100.10/32`, `198.51.100.0/24` | Сети IdP, GitLab и мессенджера | `networkPolicy.api.idp`, `networkPolicy.worker.egress` |
| `smtp.example.com`, `587`, `starttls`, `dopusk` | Хост, порт, режим TLS и учётная запись SMTP-релея | `notify.email.smtp` (см. [Почта](#почта)) |
| `noreply@example.com` | Адрес отправителя писем | `notify.email.from` |
| `203.0.113.25/32`, `587` | Адрес и порт SMTP-релея | вторая запись `networkPolicy.worker.egress` |

Перед коммитом отрендерите локально. Chart валидирует values по своей схеме и отклоняет неизвестный ключ, ключ, похожий на секрет, где-либо внутри connection, сдвиг часов и `reconcileCeiling: enforce`:

```sh
helm template dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> -f values.yaml
```

NetworkPolicy должна знать базу и IdP: `networkPolicy.api.database`, `networkPolicy.api.idp`, `networkPolicy.worker.database` и `networkPolicy.migrate.database` принимают `podSelector`, `namespaceSelector` или `ipBlock` (для IdP `ipBlock.cidr: 198.51.100.10/32`, для базы — метки подов PostgreSQL, как в `deploy/chart/values.example.yaml`). Без любого из них `helm template` завершается ошибкой и называет ключ: chart не откатывается к «любому адресу на этом порту». Запись `ipBlock.cidr: 0.0.0.0/0` явно фиксирует этот выбор.

Через `networkPolicy.api.ingress.from` разрешите доступ к панели подам ingress-контроллера или прокси Gateway. Через `networkPolicy.metrics.from` разрешите доступ к `/metrics` на `api` и `worker` подам, которые собирают метрики, в том числе при `metrics.serviceMonitor.enabled: true`. Пустые списки закрывают входящий трафик по этим политикам. Перед обновлением задайте источники трафика к панели и к метрикам. См. [Публикация панели](#публикация-панели).

### 6. Образ

- При пустом `image.tag` chart запускает `ghcr.io/nottoad/dopusk` с тегом из `appVersion`. В OCI-релизе версии chart и образа совпадают. `appVersion` в `Chart.yaml` рабочего дерева при выпуске не обновляется и может указывать на старый образ. При развёртывании изменений из `main` задайте в `image.tag` тег образа, собранного из той же ревизии, и при необходимости укажите `image.repository`.
- Версии — CalVer `YYYY.M.MICRO` без `v`, например `2026.12.1`; они перечислены в GitHub Releases. Убедитесь, что образ и chart собраны этим репозиторием: `gh attestation verify oci://ghcr.io/nottoad/dopusk:<version> --repo Nottoad/dopusk --signer-workflow Nottoad/dopusk/.github/workflows/image.yml --source-ref refs/heads/main` и `gh attestation verify oci://ghcr.io/nottoad/charts/dopusk:<version> --repo Nottoad/dopusk --signer-workflow Nottoad/dopusk/.github/workflows/release.yml --source-ref refs/heads/main` (для патч-релиза из ветки релиза замените `refs/heads/main` на `refs/heads/release/YYYY.M`).
- Через pull-through cache реестра: задайте `image.repository` как путь образа в кэше.
- Когда для скачивания через кэш или другое частное зеркало нужен вход, создайте Secret типа `kubernetes.io/dockerconfigjson` в namespace релиза и укажите его в `imagePullSecrets`.

### 7. Развёртывание

**Argo CD.** Скопируйте `deploy/examples/argocd-application.example.yaml`: chart `dopusk` берётся из OCI-репозитория `ghcr.io/nottoad/charts` на `targetRevision`, values — из репозитория инсталляции через ссылку `$values`. В Argo CD репозиторий OCI Helm chart записывается без схемы `oci://`, в отличие от CLI `helm`. Укажите версию chart, URL и ветку репозитория и путь к файлу values.

При способе A шага 4 Secret должны существовать до первой синхронизации. Держите их в отдельном Application или примените заранее и не добавляйте их в это Application как обычные ресурсы: Job миграции — pre-sync-хук, он стартует раньше каждого обычного ресурса Application и ждал бы ещё не синхронизированные Secret.

**Helm.**

```sh
kubectl apply -f externalsecret.yaml    # шаг 4; дождитесь, пока появятся три Secret
helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> \
  --namespace dopusk --create-namespace -f values.yaml
```

Рекомендуется опубликованный OCI chart нужной версии. Для установки из рабочего дерева релиза выполните команду из корня репозитория с теми же values и Secrets. Замените `<V>` на тег рабочего дерева без префикса `v` (например, `2026.12.9` для `v2026.12.9`):

```sh
helm upgrade --install dopusk ./deploy/chart --namespace dopusk --create-namespace \
  -f values.yaml --set image.tag=<V>
```

Без `--set image.tag=<V>` исходный chart использует `appVersion` из `Chart.yaml`, который при выпуске не обновляется и может выбрать старый образ.

При `networkPolicy.enabled: true` NetworkPolicy для `migrate` создаётся до Job миграции, в том числе при первой установке или синхронизации в namespace с политикой default-deny. Исходящий трафик должен доходить до PostgreSQL и DNS. Если у PostgreSQL есть собственная политика входящего трафика, разрешите в ней доступ подам миграции. Новые поды `api` и `worker` запускаются после завершения миграции.

Если миграция завершилась ошибкой, соберите логи всех попыток перед повторным запуском:

```sh
kubectl -n dopusk logs -l job-name=dopusk-migrate --prefix --tail=-1
```

У каждой попытки свой под. По умолчанию `migrate.backoffLimit` допускает три повторные попытки, а `migrate.ttlSecondsAfterFinished` сохраняет завершившуюся Job и её поды на 24 часа. Helm 4 удаляет NetworkPolicy миграции после выполнения хуков, в том числе при ошибке миграции. Job и поды доступны до истечения TTL или до следующего хука миграции Helm, который их заменит.

### 8. Первый вход

1. Откройте панель и войдите через Keycloak как пользователь, чья подтверждённая почта совпадает с `bootstrapAdmin`. Пока в системе нет администратора, эта почта впускается независимо от режима регистрации и получает роль `admin`. `dopusk migrate` выдаёт ту же роль, если пользователь с этой почтой уже существует. Неподтверждённая почта ничего не получает.
2. Назначьте второго администратора в панели.
3. Добавьте обоих администраторов в разрешение запрета служебного клиента (шаг 2). `bootstrapAdmin` не действует, когда администратор уже есть.
4. Откройте **«Настройки» → «Вход»** и выберите, кто ещё может войти впервые. Выбор не в values: это настройка администратора, она хранится в базе, применяется со следующей попытки входа без перезапуска и записывается в журнал аудита.

| Режим | Кто получает учётную запись | Применение |
|---|---|---|
| «Только по приглашению» (`closed`) | Только люди, созданные заранее — онбордингом или импортом. По умолчанию, пока администратор не сменит | Строгий контроль того, кто входит в панель |
| «По приглашению и по домену почты» (`domain`) | Также любой с подтверждённой почтой из списка доменов: сотрудник без доступов. Поддомен указывается отдельно | Организация со своим почтовым доменом |
| «Все, кого пускает служба входа» (`open`) | Все, кого пускает IdP, включая неподтверждённую почту | Тестовые окружения |

Язык по умолчанию и окно продления — тоже настройки администратора (**«Настройки»**): `app.language`, `auth.registration`, `auth.allowedDomains` и `lifecycle.extensionWindow` прежних версий больше не существуют. Их отклоняют и схема chart, и схема конфигурации приложения (`helm upgrade` и старт процесса завершаются ошибкой). После обновления режим — «Только по приглашению», пока администратор не сохранит его в разделе **«Настройки»**; на тех, кто уже входил, это не влияет.

Вход доверяет подтверждённой почте IdP. Не включайте «Trust email» у identity provider, подключённого в realm входа (brokering), если этот провайдер не владеет указанными доменами.

### 9. Проверка

- `GET /readyz` возвращает `200` на `api` (проба готовности); в Argo CD Application в состояниях Synced и Healthy.
- Job `migrate` завершён.
- В разделе **Системы** нажмите **Проверить связь** для Keycloak и GitLab. После успешной проверки нажмите **Обновить снимок** и дождитесь появления времени снимка.
- Администраторов двое.
- С включённой почтой: `worker` в состоянии Ready, и тестовая заявка даёт письмо «Заявка подана» ([Почта](#почта)).

## Подключение целевой базы PostgreSQL

Используйте PostgreSQL 16 или новее и выделенный логин для `worker`. Каждая запись типа `postgres` охватывает один кластер. Настройку выполняет администратор кластера с помощью групповых ролей, привилегии которых поддерживает инсталляция:

```sql
CREATE ROLE app_ro NOLOGIN;
GRANT SELECT ON reporting.summary TO app_ro;
CREATE ROLE dopusk_conn LOGIN CREATEROLE;
GRANT app_ro TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
GRANT pg_signal_backend TO dopusk_conn WITH INHERIT TRUE, SET FALSE;
```

Аутентификацию для `dopusk_conn` настройте отдельно. Сохраните строку подключения `dopusk_conn` к PostgreSQL в `dopusk-worker-secrets` (`secrets.worker.existingSecret`) под ключом `DOPUSK_PG_DEV_URL` (`secrets.urlEnv`) или передайте через `secrets.worker.connectorKeys` / `worker.extraEnv` / `worker.extraEnvFrom`. Подключайтесь напрямую к одной базе кластера или через pooler в режиме session, чтобы `worker` мог удерживать advisory lock при завершении сессий. Используйте `sslmode=verify-full` с доверенным CA цели. Разрешите исходящий трафик `worker` до цели в NetworkPolicy инсталляции. Держите URL вне файла конфигурации и вне окружения API и миграции.

```yaml
systems:
  - code: pg-dev
    name: Development database
    type: postgres
    connection:
      accounts: personal
      roles: [app_ro]
      accountRoles: []
      adoptExisting: false
      protectedAccounts: [app_service]
    secrets:
      urlEnv: DOPUSK_PG_DEV_URL
    reconcileCeiling: observe
```

Выполните обычный шаг миграции, чтобы зарегистрировать систему. В разделе **«Системы»** нажмите **«Проверить связь»**, изучите предупреждения и обновите снимок. Включайте в `roles` только роли с правом чтения. Проверка помечает права записи на таблицы и колонки в базе, названной в URL. Если роль используется и в других базах кластера, проверьте её права там отдельно. Записи каталога используют точное имя групповой роли, не более 63 символов ASCII. Имя начинается с буквы или подчёркивания и может содержать цифры, точки и дефисы.

Настройте персональный вход в PostgreSQL методом аутентификации, которому не нужен пароль роли: сертификатами, LDAP или GSSAPI. Внешнюю идентичность привяжите к логину dopusk в нижнем регистре. Персональные логины подчиняются тем же правилам именования, что и групповые роли. Развёртывание с только парольной аутентификацией PostgreSQL не может использовать новые персональные роли. См. [ADR-0004](../adr/0004-database-access.md).

Задайте `accounts: jit`, чтобы создавать учётные записи с `NOLOGIN` и включать вход на время выдачи. Включая JIT на существующей цели, сначала переведите существующие персональные роли без управляемого доступа в `NOLOGIN` и завершите их сессии. Чтобы принять существующую персональную роль, включите `adoptExisting`, дайте `dopusk_conn` `ADMIN OPTION` с `INHERIT FALSE, SET FALSE` на этой роли и подготовьте её аутентификацию отдельно. Коннектор должен быть единственным членом этой роли. Принятая роль без выдачи стартует с `NOLOGIN`.

Используйте `accountRoles` для существующих ролей аутентификации без доступа к данным. Эти роли и список запрашиваемых групп `roles` не пересекаются. Дайте коннектору `ADMIN OPTION` на каждую роль аутентификации с `INHERIT FALSE, SET FALSE`, как для групп доступа.

Для аутентификации AWS RDS IAM включите RDS IAM authentication на кластере, выдайте `rds_iam` роли `dopusk_conn` с `ADMIN TRUE` (коннектор сохраняет `INHERIT FALSE, SET FALSE` на группах доступа `roles`, а членство в `rds_iam` позволяет `dopusk_conn` входить по IAM и выдавать `rds_iam` управляемым учётным записям), задайте `accountRoles: [rds_iam]` и настройте `connection.auth` с учётными данными AWS только в окружении `worker`:

```yaml
systems:
  - code: pg-prod
    name: Production database
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      accountRoles: [rds_iam]
      auth:
        provider: aws_rds_iam
        region: us-east-1
        # Необязательно, если urlEnv указывает на туннель или прокси вместо эндпоинта RDS:
        # endpoint: pg-prod.123456789012.us-east-1.rds.amazonaws.com:5432
    secrets:
      urlEnv: DOPUSK_PG_PROD_URL # postgresql://dopusk_conn@<rds-endpoint>:5432/<db>?sslmode=verify-full
      awsAccessKeyIdEnv: DOPUSK_PG_PROD_AWS_ACCESS_KEY_ID
      awsSecretAccessKeyEnv: DOPUSK_PG_PROD_AWS_SECRET_ACCESS_KEY
      awsSessionTokenEnv: DOPUSK_PG_PROD_AWS_SESSION_TOKEN # необязательно, для STS-учётных данных
    reconcileCeiling: observe
```

`worker` локально подписывает 15-минутные токены SigV4 `rds-db:connect` и обновляет их до истечения срока. В IAM разрешите `rds-db:connect` для IAM-принципала `worker` (`dbuser:<dbi-resource-id>/dopusk_conn`) и для каждого человека и его точного логина PostgreSQL в нижнем регистре. dopusk добавляет членство `rds_iam` в SQL при создании учётной записи. Поскольку автотесты dopusk выполняются без сетевого доступа к AWS, проверяйте подключение к реальному кластеру RDS и политику IAM в целевой инсталляции через **«Проверить связь»**. [Аутентификация в AWS RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/database-authentication.html)

Для Yandex Managed Service for PostgreSQL операции `CREATE ROLE`, `ALTER ROLE` и постоянные `GRANT` выполняются через API управления Yandex Cloud. Настройте `connection.auth` с `provider: yandex_mdb` и `clusterId`, создайте групповые роли доступа с `NOLOGIN` в кластере, назначьте `dopusk_conn` роль `mdb_admin` в `grants` пользователя Managed PostgreSQL (в Yandex Managed PostgreSQL право `pg_signal_backend` предоставляется через `mdb_admin`; `CREATEROLE` и `ADMIN OPTION` в SQL не требуются) и передайте только в окружение `worker` авторизованный ключ сервисного аккаунта Yandex Cloud в JSON (`{ id, service_account_id, private_key }`) через `secrets.yandexSaKeyJsonEnv` с правами управления пользователями кластера (`managed-postgresql.editor` или эквивалент) вместе с `secrets.urlEnv`:

```yaml
systems:
  - code: pg-mdb
    name: Managed PostgreSQL
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      accountRoles: []
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        # Подключений на каждого нового пользователя (по умолчанию 10):
        # connLimit: 25
        # Базы, доступ к которым выдаётся через Odyssey (новые пользователи по умолчанию получают базу из urlEnv):
        # databases: [app, reporting]
        # Необязательные HTTPS-адреса API (по умолчанию iam/mdb/operation.api.cloud.yandex.net):
        # iamEndpoint: https://iam.api.cloud.yandex.net
        # mdbEndpoint: https://mdb.api.cloud.yandex.net
        # operationEndpoint: https://operation.api.cloud.yandex.net
    secrets:
      urlEnv: DOPUSK_PG_MDB_URL # postgresql://dopusk_conn@<cluster-host>:6432/<db>?sslmode=verify-full
      yandexSaKeyJsonEnv: DOPUSK_PG_MDB_SA_KEY_JSON
    reconcileCeiling: observe
```

`worker` локально подписывает PS256 JWT ключом из `yandexSaKeyJsonEnv`, обменивает его на кэшируемый IAM-токен, создаёт пользователей кластера с `AUTH_METHOD_IAM`, управляет их `grants` и флагом `login` через Managed PostgreSQL v1 API и Operations API, а SQL-подключение использует для проверки каталога, advisory-блокировок и завершения сессий. При подключении через порт пулера `:6432` (Odyssey/PgBouncer) сохраняйте для `dopusk_conn` режим пула `SESSION`, чтобы сессионные блокировки `pg_advisory_lock` работали корректно. Если в `urlEnv` не указан пароль, `worker` подключается к PostgreSQL по тому же кэшируемому IAM-токену. Разрешите исходящий трафик `worker` до кластера PostgreSQL и эндпоинтов API Yandex Cloud в NetworkPolicy инсталляции и проверьте подключение к реальному кластеру через **«Проверить связь»**.

`connection.auth.connLimit` задаёт число подключений, которые кластер резервирует для каждого пользователя, созданного dopusk в режиме `personal` или `jit`. Это целое число от 1, по умолчанию `10`, одно на всю систему. Без лимита провайдер резервирует 50 подключений на пользователя. Лимит передаётся только при создании пользователя. Повторное создание, выдача, отзыв, оффбординг и возврат сотрудника действующий лимит не меняют. Для сессионного режима пула, где лимит применяется к каждому хосту кластера, провайдер указывает минимум 10. Значения от 1 до 9 сначала проверьте на кластере с его режимом пула. Сумма лимитов всех пользователей не должна превышать `max_connections` за вычетом 15 служебных подключений на хост. При превышении создание пользователя завершается с `yandex_mdb_connection_budget_exceeded`. Освободите зарезервированные подключения или уменьшите `connLimit`, затем повторите попытку.

Укажите в `connection.auth.databases` базы, к которым должны подключаться пользователи под управлением dopusk. В кластере с несколькими базами Odyssey может вернуть `FATAL: odyssey: user blocked` для базы, которой нет в разрешениях пользователя в Managed PostgreSQL, даже если у групповой роли пользователя есть SQL-права `CONNECT` и `SELECT`. Задайте непустой список уникальных имён баз. Каждое имя может содержать до 63 латинских букв, цифр, подчёркиваний и дефисов. Имена `postgres`, `template0` и `template1` зарезервированы. [Правила именования баз в Yandex Cloud](https://yandex.cloud/en/docs/managed-postgresql/operations/databases)

Если `databases` не задан, новые пользователи получают доступ к базе из `secrets.urlEnv`, а у существующих сохраняются текущие разрешения на базы. Если список задан, новые пользователи получают ровно эти базы. Если пользователям нужен доступ к базе из URL, включите её в список.

При следующей выдаче или продлении dopusk добавляет в разрешения существующего пользователя недостающие базы из настроенного списка. Пользователи сохраняют доступ к базам, выданным вручную, через другую систему dopusk или входившим в список раньше. Если несколько систем используют один кластер, выданные ими доступы суммируются. Что пользователь может делать в каждой базе, по-прежнему определяют SQL-права группы.

### Yandex Managed PostgreSQL: вход по паролю

В системе `yandex_mdb` поле `connection.auth.method` выбирает способ входа: `iam` (по умолчанию) или `password`. При `password` dopusk создаёт каждого пользователя кластера как `dopusk_<lowercased login>` с паролем, который генерирует сам, один раз выдаёт пароль держателю через браузер и при изменении доступа заменяет или отключает его. Учётная запись Yandex Cloud и привязка IAM сотрудникам не нужны. У способа свои правила:

- `connection.auth.reissue` задаёт, может ли действующая выдача заказать новый пароль: `repeatable` (по умолчанию) позволяет принятому заказу выпустить новый пароль в любой момент, один открытый заказ на учётную запись; `once` выдаёт один пароль на период доступа, а заказ после получения пароля в этом периоде отклоняется с `password_reissue_off`. Если срок получения выданного пароля истёк, а пароль не забрали, такая выдача не учитывается. При `method: iam` ключ отклоняется.
- Для заказа и выдачи пароля нужна доставка почтой: включите `notify.email`, как в разделе [Почта](#почта), и у каждого держателя в карточке человека должен быть пригодный адрес почты. Заказ отклоняется с `409 mail_not_configured`, если отправка почты выключена, или с `409 email_missing`, если у держателя нет пригодного адреса; `worker` проверяет эти же два условия до записи пароля, и задача, обнаружившая любое из них, завершается с этим кодом без записи. Принятый заказ ставит в очередь задачу; задача записывает новый пароль пользователю кластера, а затем в одной транзакции ставит в очередь уведомление держателю (строку уведомления `pending` и его задачу `notify`) и сохраняет запечатанную запись для получения. Если после записи уведомление не удалось поставить в очередь, запись для получения не сохраняется, так что пароль не выдаётся без поставленного в очередь письма-уведомления. Задача уведомления отправляет письмо позже: если SMTP стал недоступен после постановки уведомления в очередь, выдача и получение всё равно могут завершиться, пока письмо не отправлено. В письме указаны только система, имя пользователя и время выдачи — никогда пароль.
- Требуется `accounts: jit`: `method: password` с `accounts: personal` завершается ошибкой при запуске. `federationId` с `method: password` отклоняется и действует только при `method: iam`; `adoptExisting` не применяется.
- Одна система с паролем на кластер: две системы `yandex_mdb` с одним `clusterId` не могут обе использовать `method: password` — это завершается ошибкой при запуске. Две системы `yandex_mdb` на одном кластере, если одна из них использует способ с паролем, должны держать `roles` каждой отдельно и от `roles`, и от `accountRoles` другой; пересечение в любую сторону завершается ошибкой при запуске. Их `accountRoles` могут пересекаться. Продублируйте права в отдельную групповую роль для системы с паролем.
- `dopusk_` зарезервирован за dopusk в кластерах с системой, использующей пароль. Имя пользователя — `dopusk_` плюс логин, приведённый к нижнему регистру через `toLowerCase`, не более 63 символов. Приведённый логин должен содержать от 1 до 56 символов: латинские буквы в нижнем регистре `a-z`, цифры, `_`, `-`, `.` и `@`; проверка применяется к приведённой строке, поэтому заглавные буквы становятся строчными, а символ, чья строчная форма вне этого набора, или приведённый логин длиннее 56 символов отклоняется. Логин, из которого не получается допустимое имя, завершается с `yandex_mdb_user_name_invalid` до любого вызова кластера. Принимает ли `users.create` в Yandex Cloud символы `.` и `@`, проверяется на живой установке после выпуска; без них алфавит сужается до латинских букв в нижнем регистре, цифр, `_` и `-`. Имя сохраняется на весь срок жизни учётной записи, и последующее изменение логина его не переименовывает. Не создавайте и не заменяйте пользователей `dopusk_` вручную: на этом резервировании держится проверка принадлежности.
- Сервисному аккаунту `worker` нужна роль `managed-postgresql.editor` на кластере, а `dopusk_conn` — роль `mdb_admin` в `grants` своего пользователя Managed PostgreSQL (она даёт `pg_signal_backend`), как и для пользователей IAM. Способу с паролем не нужны роль на уровне организации и роль Lockbox; dopusk не использует Connection Manager. Разрешите `worker` исходящий трафик к эндпоинтам API Yandex Cloud (`iamEndpoint`, `mdbEndpoint`, `operationEndpoint`) и к хосту кластера по порту 6432. Клиенты должны иметь доступ к хосту кластера по порту 6432 с `sslmode=verify-full`.

```yaml
systems:
  - code: pg-mdb-password
    name: Managed PostgreSQL password
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro_password]
      accountRoles: []
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef1
        method: password
        # Заказывать новый пароль каждый раз (по умолчанию) или разрешить один выданный пароль за период доступа:
        reissue: repeatable
        # Необязательные HTTPS-адреса API (по умолчанию iam/mdb/operation.api.cloud.yandex.net):
        # iamEndpoint: https://iam.api.cloud.yandex.net
        # mdbEndpoint: https://mdb.api.cloud.yandex.net
        # operationEndpoint: https://operation.api.cloud.yandex.net
    secrets:
      urlEnv: DOPUSK_PG_MDB_PASSWORD_URL # postgresql://dopusk_conn@<cluster-host>:6432/<db>?sslmode=verify-full
      yandexSaKeyJsonEnv: DOPUSK_PG_MDB_SA_KEY_JSON
    reconcileCeiling: observe
```

`connLimit`, `databases` и собственные адреса API работают так же, как в примере для IAM выше. Живые проверки из [ADR-0022](../adr/0022-yandex-mdb-password-credentials.md#verification-on-a-live-installation) (англ.), включая отказ `login: false` в подключениях, перевод MD5-пользователя в SCRAM при записи пароля и приём символов `.` и `@` в `users.create`, выполняются на живой установке после выпуска.

### IAM subject ID пользователя Yandex

Для входа в кластер по IAM-токену имя пользователя PostgreSQL должно в точности совпадать с его IAM subject ID с учётом регистра. dopusk создаёт пользователей под этим ID и не сокращает его. Ни логин, ни ID пользователя Keycloak, ни почта для этого не используются. Источник ID зависит от настройки системы `yandex_mdb`:

- с `connection.auth.federationId` — [через федерацию удостоверений](#через-федерацию-удостоверений), где dopusk управляет учёткой человека в Yandex Cloud;
- без неё — [из защищённого атрибута](#без-федерации), который администратор заполняет ID созданной им учётки Yandex Cloud.

#### Без федерации

dopusk читает ID из защищённого пользовательского атрибута Keycloak в системе входа (`auth.identitySystem`).

1. В realm Keycloak откройте **Realm settings → User profile** и объявите атрибут, например `iamSubjectId`. Разрешите просмотр и правку только администраторам. Значение определяет, какой пользователь базы принадлежит человеку. Не оставляйте атрибут неуправляемым и не заполняйте через маппер из источника, которым управляет сам пользователь.
2. Укажите одно значение на человека — **ID** пользователя Yandex Cloud из Identity Hub, без префикса `federatedUser:` или `userAccount:` из привязки роли. Имя пользователя, почта и ID федерации здесь не подходят. Пригодное значение содержит от 1 до 63 видимых символов ASCII без `:` и уникально в realm, включая пользователей, которых dopusk ещё не знает.
3. Укажите имя атрибута в подключении системы входа:

   ```yaml
   systems:
     - code: keycloak
       type: keycloak
       connection:
         personAttributes:
           yandexIamSubjectId: iamSubjectId
   ```

4. Обновите снимок системы входа через **«Системы → Keycloak → Обновить снимок»** или дождитесь `snapshot.interval` (по умолчанию 15 минут). Значение меняется для dopusk после успешного обновления. Административный API снимков этот атрибут не возвращает.
5. Выдайте каждому человеку роль `managed-postgresql.clusters.connector` на кластере в Yandex Cloud. Привязки IAM настраивает администратор установки. dopusk управляет пользователями базы в кластере.

При создании пользователя, выдаче или повторном включении действует ID из последнего снимка системы входа. Если у атрибута нет пригодного значения, задача завершается с `yandex_mdb_iam_subject_missing`. Заполните атрибут, обновите снимок и повторите. Ошибка `yandex_mdb_iam_subject_conflict` означает, что ID уже принадлежит другой учётке или человеку либо пользователь кластера с таким именем не использует IAM-аутентификацию. В обоих случаях кластер и привязка учётки остаются прежними. С `adoptExisting` можно привязать только пользователя с этим ID, который уже входит через IAM.

Старые пользователи созданы под логином в нижнем регистре. Новая выдача и повторное включение завершаются с `yandex_mdb_iam_subject_missing`, пока у атрибута нет пригодного значения, либо с `yandex_mdb_iam_subject_conflict`, когда ID отличается от сохранённого имени. Отзыв и отключение работают по сохранённому имени, даже если атрибут отсутствует. Переносите такие учётки по одной, следуя [порядку миграции](./ADMIN.md#yandex-managed-postgresql-перенос-старых-учёток-на-iam-subject-id).

#### Через федерацию удостоверений

dopusk управляет учёткой человека в Yandex Cloud через SAML-федерацию системы входа Keycloak (`auth.identitySystem`) с вашей организацией ([ADR-0019](../adr/0019-yandex-identity-federation.md)). При создании пользователя кластера `worker` записывает ID пользователя Keycloak в атрибут, добавляет в федерацию пользователя с таким NameID или находит существующего. Имя пользователя кластера берётся из ID федеративного пользователя. Предварительный вход человека в Yandex Cloud не нужен. При отключении учётки федеративный пользователь приостанавливается, если у человека нет другой включённой учётки с тем же ID. Новая выдача или включение учётки возобновляет его. Ошибка приостановки записывается в аудит и не отменяет отключение.

**Yandex Cloud**

Сначала создайте федерацию. Её ACS URL нужен как **Client ID** SAML-клиента Keycloak.

1. Создайте SAML-федерацию для realm в организации по [руководству Yandex Cloud для Keycloak](https://yandex.cloud/en/docs/tutorials/security/integration-keycloak), отключив автоматическое создание пользователей (в `yc` опустите `--auto-create-account-on-login`). Добавьте сертификат подписи realm. Выберите отдельную федерацию, если в имеющуюся люди уже входят с другим NameID: смена NameID лишит их доступа к существующим учёткам. Затем скопируйте значение поля **ACS URL** на странице федерации: это Client ID клиента Keycloak, и его же Yandex Cloud передаёт как SAML `Issuer`. Сейчас оно имеет вид `https://auth.yandex.cloud/federations/<federation-id>`.
2. Назначьте роль подключения системной группе федерации один раз за всех пользователей:

   ```sh
   yc managed-postgresql cluster add-access-binding <cluster-id> \
     --role managed-postgresql.clusters.connector \
     --subject system:group:federation:<federation-id>:users
   ```

3. В дополнение к `managed-postgresql.editor` на кластере выдайте сервисному аккаунту `worker` две роли для работы с федерациями на уровне организации:

   ```sh
   yc organization-manager organization add-access-binding <organization-id> \
     --role organization-manager.federations.userAdmin \
     --subject serviceAccount:<service-account-id>
   yc organization-manager organization add-access-binding <organization-id> \
     --role organization-manager.federations.viewer \
     --subject serviceAccount:<service-account-id>
   ```

   `userAdmin` позволяет добавлять и удалять федеративных пользователей, а `viewer` — читать организацию, её федерации и пользователей ([роли Yandex Identity Hub](https://yandex.cloud/en/docs/organization/security/)). Выдайте обе: на живой инсталляции поиск федеративных пользователей (`listUserAccounts`) под одной `userAdmin` завершался с HTTP 403, а с обеими ролями добавление и возобновление федеративных пользователей работали. Yandex Cloud не позволяет ограничить эти роли одной федерацией. Они действуют на всю организацию, а `userAdmin` также позволяет владельцу ключа сбрасывать факторы MFA федеративных и локальных пользователей и завершать их сессии. Приостановка (`suspendUserAccounts`) на живом Yandex Cloud ещё не проверялась, поэтому до включения федерации в продакшене проверьте тестовую выдачу, вход по IAM и приостановку.

**Keycloak**

1. В **Realm settings → User profile** объявите атрибут, например `yandexNameId`. Просматривать и менять его должны только администраторы. Иначе человек сможет вписать чужой ID и получить доступ к чужой облачной учётке и пользователю базы. dopusk записывает в атрибут ID пользователя Keycloak.
2. Создайте SAML-клиент по тому же руководству Yandex Cloud. В качестве **Client ID** укажите ACS URL федерации.
   - В **Name ID format** выберите `persistent` и включите **Force Name ID format**.
   - В **Client scopes** откройте выделенную область клиента. Добавьте маппер **User Attribute Mapper For NameID** через конфигурацию. Задайте **Name ID Format** `urn:oasis:names:tc:SAML:2.0:nameid-format:persistent` и **User Attribute** `yandexNameId`.

   Keycloak применяет маппер только при совпадении форматов. Иначе он отправляет другое значение, и вход не проходит. С пустым атрибутом войти через этот клиент также нельзя.

dopusk не может записать атрибут защищённой учётки, например администратора dopusk, аварийного пользователя или пользователя с ролью `realm-management` (см. [Realm Keycloak](#2-realm-keycloak)). Администратор один раз вручную записывает туда ID пользователя Keycloak. dopusk принимает существующее совпадающее значение, при расхождении возвращает `protected_account`.

**dopusk**

В настройках подключения системы входа укажите атрибут, а у каждой системы `yandex_mdb`, которая использует федерацию, — её ID:

```yaml
systems:
  - code: keycloak
    type: keycloak
    connection:
      personAttributes:
        federationNameId: yandexNameId
  - code: pg-mdb
    type: postgres
    connection:
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        federationId: bpf1234567890abcdef0
        # Необязательный HTTPS-адрес API (по умолчанию https://organization-manager.api.cloud.yandex.net):
        # organizationEndpoint: https://organization-manager.api.cloud.yandex.net
```

Если у системы `yandex_mdb` есть `federationId`, а у системы входа нет `federationNameId`, конфигурация отклоняется при запуске. В режиме федерации синхронизация выдач пропускает проверку атрибута `yandexIamSubjectId`. Человек без включённой учётки Keycloak получает `yandex_mdb_iam_subject_missing`. ID, под которым уже связана учётка другого человека, даёт `yandex_mdb_iam_subject_conflict`. Чтобы перейти на федерацию с атрибутного пути, см. [порядок миграции](./ADMIN.md#yandex-managed-postgresql-переход-на-федерацию-удостоверений).

**Пользователи**

После первой выдачи доступа каждый пользователь входит в Yandex Cloud командой:

```sh
yc init --federation-id=<federation-id>
```

Чтобы подключиться к базе, пользователь с установленным клиентом `psql` выполняет:

```sh
yc managed-postgresql connect --id <cluster-id> --db <database>
```

CLI хранит IAM-токен, полученный при входе, [не дольше 12 часов](https://yandex.cloud/en/docs/cli/operations/authentication/federated-user) и открывает локальный прокси к кластеру ([справочник команды](https://yandex.cloud/en/docs/managed-postgresql/cli-ref/connect)), поэтому не нужны ни SSL-сертификат, ни имя хоста, ни публичный доступ к хостам ([подключение с IAM-аутентификацией](https://yandex.cloud/en/docs/managed-postgresql/operations/connect/clients#iam)). Yandex Cloud не описывает прямое подключение через `psql` с IAM-токеном вместо пароля.

Если команда завершается ошибкой `could not list master hosts: rpc error: code = PermissionDenied desc = Permission denied`, проверьте, что пользователь может просматривать хосты кластера, например что у него есть роль `managed-postgresql.auditor` на кластере. Это сообщение означает, что в получении списка хостов кластера отказано, а эта роль [включает просмотр хостов](https://yandex.cloud/en/docs/managed-postgresql/security/).

## Подключение кластера Kubernetes

Настройте коннектор в `config.yaml` приложения при развёртывании, которое
управляет этим файлом напрямую. В этом выпуске Helm chart отклоняет
`type: kubernetes` в `systems`. Ниже описаны настройки приложения и передача
секретов в worker средствами развёртывания.

Каждый целевой кластер подключается отдельной системой `kubernetes` и требует Kubernetes 1.30 или новее. Настройте аутентификацию пользователей через тот же issuer, что у dopusk, и проверьте сопоставление имён до первой выдачи. См. раздел [«Доступ к Kubernetes»](./ADMIN.md#доступ-к-kubernetes).

1. В целевом кластере выберите управляемые пространства имён и при необходимости создайте пространство для служебной учётной записи коннектора. Настройте `deploy/kubernetes/rbac.yaml` и `deploy/kubernetes/fence.yaml` вместе. Имя и пространство учётной записи должны совпадать с субъектом в `fence.yaml`. Оставьте её пространство и пространства инфраструктуры за пределами управляемого набора. Создайте по одной RoleBinding в каждом управляемом пространстве, а в правиле `bind` перечислите конкретные ClusterRole.
2. Укажите те же пространства в `connection.scope.namespaces`, те же ClusterRole в порядке возрастания полномочий в `connection.levels` и тот же префикс, что в политике допуска и настройках OIDC API-сервера, в `connection.subject.prefix`. Зарезервируйте этот префикс для пользователей настроенного issuer. Проверьте фактические разрешения каждой ClusterRole с учётом агрегированных правил. Добавьте инфраструктурные пространства в `connection.denyNamespaces`, а имена аварийных учётных записей в `connection.protectedSubjects`.
3. От имени администратора целевого кластера примените политики допуска и их привязки, затем манифест RBAC. Политики используют действие `Deny` и проверяют операции записи этой служебной учётной записи. При удалении проверяется сохранённая привязка. Сохраните имена политик и привязок из примеров, чтобы проверка связи распознавала их отказы.
4. Запросите временный токен API выделенной учётной записи командой `kubectl create token dopusk-connector -n dopusk --duration=24h`. Направьте вывод напрямую в хранилище секретов. При планировании ротации учитывайте фактический срок, выданный API-сервером. Укажите `DOPUSK_KUBERNETES_TOKEN` в `systems[].secrets.tokenEnv` и передайте эту переменную только в окружение worker. После ротации перезапустите `worker`, чтобы он получил новый токен.
5. Укажите HTTPS-адрес API целевого кластера в `connection.server`. Для частного центра сертификации добавьте его PEM-сертификаты в `connection.caCert`. Разрешите исходящий трафик worker к адресу и порту API в сетевой политике инсталляции. Выполните `dopusk config print` для проверки конфигурации и `dopusk migrate` для синхронизации системы.

```yaml
systems:
  - code: k8s-prod
    name: Production Kubernetes
    type: kubernetes
    connection:
      server: https://k8s.example.com:6443
      subject:
        claim: sub
        prefix: "oidc:"
      levels: [view, edit, admin]
      scope:
        namespaces: [payments, billing]
      denyNamespaces: [kube-system, dopusk]
      protectedSubjects: ["oidc:break-glass"]
    secrets:
      tokenEnv: DOPUSK_KUBERNETES_TOKEN
    reconcileCeiling: observe
```

Ключ секрета (только в окружении `worker`): `DOPUSK_KUBERNETES_TOKEN` (`secrets.tokenEnv`).
6. В разделе **«Системы»** проверьте связь и устраните предупреждения о полномочиях. Обновите снимок и проверьте пространства имён, кластер при включённом кластерном доступе и их уровни доступа. Начните с `reconcileCeiling: observe` и следуйте [порядку настройки сверки](./ADMIN.md#сверка-и-drift) перед включением приведения.

### Включение доступа на уровне кластера

Установите `connection.scope.cluster: true`, чтобы открыть для позиций каталога
объект `cluster`. В `connection.clusterLevels` задайте упорядоченный список
ClusterRole, которые может выдать система. По умолчанию действует `[view]`.
Используйте этот же список в кластерной политике допуска и в
`resourceNames` правила `bind` в `dopusk-connector-clusterbindings`.
Разрешите `get` для ролей из обоих списков по имени в
`dopusk-connector-read`. Укажите одинаковый префикс OIDC в обеих политиках.

На уровне кластера встроенные роли `edit` и `admin`, как и любая роль с
правом читать Secret или создавать поды, равнозначны администрированию
кластера. Отнесите все позиции, через которые можно выдать любую из этих
ролей, к классу согласования для привилегированного доступа.

Отдельная кластерная роль разрешает `get`, `list`, `create` и `delete` для
ClusterRoleBinding. Перед выдачей этих полномочий примените обязательную
кластерную политику допуска и её привязку. Роль определена в примере RBAC.
После применения политики явно привяжите роль к служебной учётной записи
коннектора.

```sh
kubectl create clusterrolebinding dopusk-connector-clusterbindings \
  --clusterrole=dopusk-connector-clusterbindings \
  --serviceaccount=dopusk:dopusk-connector
```

При проверке связи допущенная пробная операция создания должна пройти,
а кластерная политика должна отклонить пробное создание привязки с чужим
именем. Перед пилотом выполните [проверку Kubernetes](#проверка-kubernetes)
на тестовом кластере.

Подробности см. в документации Kubernetes по [RBAC](https://kubernetes.io/docs/reference/access-authn-authz/rbac/) и [ValidatingAdmissionPolicy](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/).

## Подключение центра сертификации SSH

Создайте отдельную пару ключей Ed25519 для каждой зоны доверия и сохраните закрытый ключ в хранилище секретов инсталляции. Передайте полное значение незашифрованного ключа OpenSSH или PKCS#8 PEM только в окружение `worker`.

В этом выпуске для подписи используется Ed25519. Гибридный алгоритм `ssh-mldsa44-ed25519` пока недоступен. Для выбора Ed25519 оставьте `caAlgorithm` незаданным.

```bash
ssh-keygen -t ed25519 -N '' -f dopusk_user_ca
```

Добавьте систему в `systems` в Helm values или конфигурации приложения. Вставьте содержимое `dopusk_user_ca.pub` в `caPublicKey`. При установке через Helm положите закрытый ключ в Secret `secrets.worker.existingSecret` под именем из `caPrivateKeyEnv`.

```yaml
systems:
  - code: ssh-prod
    name: Production servers
    type: ssh-ca
    reconcileCeiling: "off"
    connection:
      caPublicKey: "<содержимое dopusk_user_ca.pub>"
      additionalTrustedKeys: []
      certTtl: 8h
      hostGroups:
        web-prod: [deploy, audit]
    secrets:
      caPrivateKeyEnv: DOPUSK_SSH_PROD_CA_KEY
```

Срок действия сертификата задан в целых часах, по умолчанию `8h`, максимум `24h`. У каждой SSH-системы свой набор открытых ключей, включая ключи ротации в `additionalTrustedKeys`. Значение `forbiddenLogins` по умолчанию — `[root]`.

Значение `connection.extensions` по умолчанию — `[permit-pty]`, оно позволяет SSH-сеансу открыть терминал. Явный список заменяет значение по умолчанию целиком. Для автоматизации без расширений сертификата задайте `extensions: []`. Допустимые значения — `permit-pty`, `permit-agent-forwarding`, `permit-port-forwarding`, `permit-X11-forwarding`, `permit-user-rc` и `no-touch-required`.

Проброс агента, портов и X11 по умолчанию отключён. При пробросе агента процессы с доступом к его сокету на удалённом сервере могут аутентифицироваться с помощью ключей, загруженных в локальный агент. Проброс портов может открыть из других сетей доступ к сервисам, доступным клиенту или серверу. Для подключения через промежуточный сервер используйте `ssh -J` вместо проброса агента. [Руководство клиента OpenSSH](https://man.openbsd.org/ssh.1)

Для зоны только с туннелями заведите отдельную систему `ssh-ca` с собственным центром сертификации и задайте `extensions: [permit-port-forwarding]`. Чтобы разрешить только локальный проброс к определённым адресам и портам, задайте `AllowTcpForwarding local` на машинах зоны и добавьте `permitopen` перед каждым разрешённым именем в `AuthorizedPrincipalsFile`, например `permitopen="192.0.2.10:5432" web-prod.deploy`. [Настройки сервера OpenSSH](https://man.openbsd.org/sshd_config.5) и [опции ключей](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)

Необязательный список `connection.sourceAddresses` принимает адреса IPv4 и IPv6 и диапазоны CIDR. Из него формируется критическая опция `source-address`, по которой `sshd` сверяет видимый ему адрес клиента со списком. При пустом списке по умолчанию адрес клиента не ограничен.

Выполните обычный шаг миграции, чтобы зарегистрировать систему. Откройте её в разделе **«Системы»**, нажмите **«Проверить связь»** и обновите снимок. Проверка сверяет закрытый ключ Ed25519 в окружении `worker` с `caPublicKey`. Импортируйте снимок в каталог, чтобы создать черновик для каждой пары «группа машин × локальный логин» из `hostGroups`. В примере это `web-prod.deploy` и `web-prod.audit`. Состав групп задаётся в конфигурации инфраструктуры.

Для настройки OpenSSH используйте блок **«Настройка серверов»** на странице системы. Возьмите конфигурацию и список разрешённых имён из `deploy/examples/ssh`. Разверните их через средства управления инфраструктурой на машинах зоны доверия, где `sshd` загружает файлы из `/etc/ssh/sshd_config.d/`.

```text
# /etc/ssh/sshd_config.d/40-dopusk.conf
TrustedUserCAKeys /etc/ssh/dopusk_user_ca.pub
AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u
```

Поместите `caPublicKey` и все `additionalTrustedKeys` в `/etc/ssh/dopusk_user_ca.pub`, по одному ключу на строку. Для каждой локальной учётной записи создайте файл разрешённых имён (principals) с владельцем `root:root` и режимом `0644`. Например, на машинах группы `web-prod` запишите `web-prod.deploy` в `/etc/ssh/auth_principals/deploy`. Создавайте локальные учётные записи и управляйте правилами `sudo` через конфигурацию инфраструктуры. Перед перезагрузкой конфигурации `sshd` проверьте синтаксис через `sshd -t` и наличие обеих настроек в выводе `sshd -T`. Храните аварийный ключ или учётную запись SSH вне dopusk, чтобы сохранить доступ при недоступности выпуска сертификатов.

При действующем доступе его держатель открывает **«Мои доступы» →
«Получить SSH-сертификат»**, передаёт открытый ключ и скачивает подписанный
сертификат. Администратор может посмотреть сертификаты сотрудника в разделе
**«Люди»**. О каталоге и аудите см. раздел [«Позиции для доступа по SSH»](./ADMIN.md#позиции-для-доступа-по-ssh).

Плановая ротация и экстренный отзыв доверия описаны в [ADR-0008](../adr/0008-ssh-certificate-authority.md) и [инструкции на случай компрометации](./runbooks/credential-compromise.md).

## Подключение Tailscale и Headscale

Создайте учётные данные и объявите группы по
[инструкции администратора](./ADMIN.md#tailscale-и-headscale). Добавьте
нужные записи в `systems`.

```yaml
systems:
  - code: tailscale
    name: Tailscale
    type: tailscale
    connection:
      tailnet: "-"
      oauthClientId: example-client
      scope:
        groups: [staff]
    secrets:
      oauthClientSecretEnv: DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET
    reconcileCeiling: observe
  - code: headscale
    name: Headscale
    type: headscale
    connection:
      baseUrl: https://headscale.example.com
      scope:
        groups: [staff]
    secrets:
      apiKeyEnv: DOPUSK_HEADSCALE_API_KEY
    reconcileCeiling: observe
```

`tailnet: "-"` выбирает tailnet OAuth-клиента. Разрешите `worker` исходящие
HTTPS-подключения к `api.tailscale.com` и к настроенному адресу Headscale по
необходимости. Для Headscale используйте HTTPS, а для локальной проверки
допускается HTTP на loopback.

При установке через Helm сохраните секреты в `secrets.worker.existingSecret`.
Имя ключа совпадает с именем переменной из `systems[].secrets`. Если
используется другой Secret или имя ключа, задайте переопределение в
`secrets.worker.connectorKeys`. При запуске без Helm задайте переменные в
окружении `worker`. Выполните штатный шаг миграции для регистрации систем,
затем проверьте связь и обновите снимок каждой системы в панели.

## Подключение Sentry

dopusk подключается к одной организации self-hosted Sentry (24.10 или новее) через REST API. При входе по SAML или OIDC Sentry добавляет участника с ролью `member` при первом входе; организационную роль и членства в командах таких участников с этого момента ведёт dopusk.

**Только членства в командах:** создайте **Custom Internal Integration** организации (**Settings → Developer Settings → Custom Integrations**) и скопируйте её токен ([документация Sentry](https://docs.sentry.io/integrations/integration-platform/internal-integration/)). Выдайте интеграции права:

| Право | Scope | Для чего |
| --- | --- | --- |
| **Organization: Read** | `org:read` | Проверка связи и ссылка на организацию |
| **Team: Read** | `team:read` | Снимок команд и их участников |
| **Team: Write** | `team:write` | Добавление и удаление участников команд |
| **Member: Read** | `member:read` | Снимок участников и ожидающих приглашений |
| **Member: Write** | `member:write` | Приглашение участников и смена роли в организации |
| **Member: Admin** | `member:admin` | Удаление участников из организации |

**Роли в организации (`orgRole`) и удаление участников из организации (отзыв отдельной выдачи `orgRole` или офбординг):** на Sentry 24.10 или новее служебный пользователь Internal Integration не является `OrganizationMember`, поэтому запросы `PUT /members/:id/` и `DELETE /members/:id/` могут быть отклонены с ошибкой `system_denied` («You do not have permission to set that org-level role»). Для этого сценария используйте **User Auth Token** выделенной сервисной учётной записи с ролью `owner` и укажите эту учётную запись в `connection.protectedAccounts` и в `connection.import.excludeAccounts`, так как её роль остаётся вне dopusk.

- **Organization Auth Token** несёт `org:ci` для CI и не управляет участниками. Токен Custom Internal Integration подходит только для членства в командах. Если Sentry отклоняет роль с `system_denied` («You do not have permission to set that org-level role»), токен не может её выдать: для ролей в организации и удаления участников из организации используйте **User Auth Token** выделенной сервисной учётной записи с ролью `owner`; укажите эту учётную запись в `connection.protectedAccounts` и в `connection.import.excludeAccounts`, так как её роль остаётся вне dopusk.
- `connection.baseUrl` — корень инстанса по HTTPS; HTTP-адрес loopback допускается для локальной проверки. Коннектор не следует за перенаправлениями. Для Sentry SaaS укажите хост региона (`https://us.sentry.io` или `https://de.sentry.io`). `connection.caCert` содержит PEM-пачку частного центра сертификации.
- Позиция каталога называет роль в организации (`object: "orgRole"`) или одну команду (`object: "team:<slug>"`). Для `orgRole` задаются `level` по умолчанию и необязательный `maxLevel` — от `member` через `admin` и `manager` до `owner`; без роли выдаётся `member`. Держите одну позицию каталога на объект, как для группы GitLab.
- Членство в команде требует базовой роли в организации. Выдача команды человеку вне организации сначала добавляет его как `member`: при `connection.createAccounts: true` — приглашением (`connection.sendInvite: false` создаёт приглашение без письма), иначе выдача завершается ошибкой `account_missing`. dopusk сопоставляет людей и участников по email в нижнем регистре. Ожидающее приглашение связывается так же, и dopusk не приглашает повторно участника, чьё приглашение уже ожидает.
- **Снятие и офбординг**: отзыв выдачи на `orgRole` понижает участника до `member`, пока он остаётся в команде, иначе удаляет его из организации. Отзыв последней команды оставляет базовую роль; позиция `orgRole` снимает её в режиме `enforce` или после **«Привести»** по отмеченному лишнему доступу. Если позиция `orgRole` не добавлена в каталог, эта остаточная роль `member` не видна и не отслеживается сверкой. Офбординг удаляет участника из организации вместе со всеми командами, включая команды без позиции каталога; `offboardingUnmanagedAccess: keep` их не сохраняет.
- **Защищённые учётные записи**: активные администраторы dopusk и `connection.protectedAccounts` (email или идентификаторы участников) не отключаются через dopusk; для `connection.protectedAccounts` коннектор дополнительно отклоняет любое изменение или снятие роли в организации с ошибкой `protected_account`; членства в командах им выдаются. Сверка эти учётные записи не пропускает. Перечислите в `connection.import.excludeAccounts` каждую учётную запись, чья роль ведётся вне dopusk, — например, сервисную учётную запись пользовательского токена или администратора без выдачи: иначе позиция `orgRole` покажет её как лишний доступ, а `enforce` на этой позиции понизит или удалит каждую показанную учётную запись, кроме входящих в `connection.protectedAccounts` (их элемент остаётся открытым с ошибкой `protected_account`). Коннектор никогда не понижает и не удаляет последнего `owner`, принявшего приглашение под активной учётной записью, в любом режиме сверки; такое изменение завершается ошибкой `protected_account`.
- `connection.import.excludeGroups` принимает объекты вида `team:backend-core`; `excludeAccounts`, `serviceAccounts`, `legacyAccounts` и `externalAccounts` работают как для GitLab.
- Токены внутренних интеграций не истекают сами. Укажите дату ротации в `secretExpiresAt`.

```yaml
systems:
  - code: sentry
    name: Sentry
    type: sentry
    connection:
      baseUrl: https://sentry.example.com
      organizationSlug: example-org
      createAccounts: true
      protectedAccounts:
        - dopusk-sentry@example.com
      import:
        excludeGroups: [team:backend-core]
        excludeAccounts: [dopusk-sentry@example.com]
    secrets:
      tokenEnv: DOPUSK_SENTRY_TOKEN
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```

Ключ в Secret `dopusk-worker-secrets` (`secrets.worker.existingSecret`, передаётся только в `worker`): `DOPUSK_SENTRY_TOKEN` (`secrets.tokenEnv`). Разрешите `worker` исходящий HTTPS к хосту из `connection.baseUrl` в `networkPolicy.worker.egress`.

В панели нажмите **«Проверить связь»**: проверка назовёт недостающее право. Обновите снимок и откройте **«Импорт»**. Импорт групп перечисляет команды и роль в организации; импортированная позиция `orgRole` начинается с роли `member`. Задайте `level` и `maxLevel` через admin API (`PATCH /api/admin/entitlements/:id`) до импорта участников: импорт сохраняет роль участника, только если она входит в этот диапазон, остальных перечисляет как несвязанные. Форма каталога пока не предлагает роли Sentry. Пути доступа мимо dopusk до включения `enforce` — в [ADOPTION.md, раздел «Sentry»](./ADOPTION.md#sentry).

## Подключение систем из панели

Администраторы могут подключить из панели ещё один GitLab, GitHub App, домен Google Workspace, tailnet или сервер Headscale без передеплоя. Keycloak, SSH CA, VPN-шлюз, Kubernetes, PostgreSQL и Sentry остаются в `systems[]`. Если код совпадает, побеждает конфигурация. См. [ADR-0016](../adr/0016-panel-systems.md).

1. **Включите путь панели.** С chart задайте `panelSystems` в values и обновите релиз. Chart записывает блок в конфигурацию, которую читают `api`, `worker` и `migrate`, и оба Deployment раскатываются заново. Без chart добавьте тот же блок в конфигурацию `api` и `worker` и перезапустите оба процесса:

```yaml
panelSystems:
  enabled: true
  secretsDir: /run/dopusk/panel-secrets
  allowedHosts:
    - gitlab.example.com
    - "*.example.com"
```

   Chart записывает блок, только когда `enabled` — `true` (по умолчанию `false`). Он отклоняет `enabled: true` без `secretsDir` или без хостов, относительный `secretsDir`, хост со схемой, портом или путём, хост из одной метки и IP-адрес.

   `allowedHosts` — граница доверия для учётных данных панельных систем: имена хостов или суффиксы `*.` не короче двух меток. API отказывает в сохранении системы с адресом вне списка, а worker отправляет учётные данные только на хост из списка. Подходят только HTTPS-адреса без учётных данных в адресе; IP-адреса и имена из одной метки отклоняются. Порт не проверяется: подходит любой порт хоста из списка. Worker не следует за редиректом с хоста из списка на другой хост. Пустой список не разрешает ни один хост. Добавьте фиксированные адреса API коннекторов, у которых нет своего адреса в подключении: `*.googleapis.com` для Google Workspace и `api.tailscale.com` для Tailscale. Подключение GitHub App без `baseUrl` использует `https://api.github.com`, поэтому добавьте для него `api.github.com`.
2. **Примонтируйте каталог с учётными данными в `worker`.** `secretsDir` — абсолютный путь внутри контейнера `worker`; `api` его не монтирует. Положите по одному файлу на каждые учётные данные: имя файла — строчные буквы, цифры, `.`, `_` или `-`, до 64 символов; содержимое — сами учётные данные без завершающих переводов строки. Worker читает файл в тот момент, когда он нужен задаче, и отвечает на имя файла только `found` или `missing`.

   С chart держите учётные данные в Secret namespace релиза, по одному ключу на файл, и монтируйте каждый ключ отдельным файлом через `worker.extraVolumes` и `worker.extraVolumeMounts` ([Дополнительные переменные и тома](#дополнительные-переменные-и-тома)). Ключ — это имя файла:

```yaml
worker:
  extraVolumes:
    - name: panel-secrets
      secret:
        secretName: dopusk-panel-secrets
  extraVolumeMounts:
    - name: panel-secrets
      mountPath: /run/dopusk/panel-secrets/gitlab-admin-token
      subPath: gitlab-admin-token
      readOnly: true
```

   Монтируйте каждый файл с `subPath`; не монтируйте весь Secret на `secretsDir`. Kubernetes отдаёт файлы смонтированного Secret как символические ссылки, а `worker` отказывается принимать символическую ссылку как файл с учётными данными. Добавленные позже учётные данные — это ещё одна запись в `worker.extraVolumeMounts` и раскатка `worker`. Файл, смонтированный с `subPath`, не следует за последующим изменением Secret: перезапустите `worker` после ротации учётных данных.

| Тип системы | Файл с учётными данными содержит |
|---|---|
| `gitlab` | Токен администратора |
| `github` | Приватный ключ GitHub App (PEM) |
| `google-workspace` | Ключ сервисного аккаунта (JSON) с делегированием на весь домен |
| `tailscale` | Секрет клиента OAuth |
| `headscale` | API-ключ |

3. **Подключите систему в панели.** Откройте **Системы → Подключить систему** и следуйте инструкции [Подключение системы из панели](./ADMIN.md#подключение-системы-из-панели): тип, подключение, охват, проверка подключения, затем включение с потолком `observe` или `off`. Панель спрашивает только имена файлов; поля для самих учётных данных нет.

При `enabled: false` панель отказывает в подключении, изменении и включении системы; чтение и отключение остаются доступны. Система, которая позже появится в `systems[]` с кодом панельной системы, станет конфигурационной при следующем `dopusk migrate`.

## Подключение VPN-шлюза (Compose)

В Helm chart поддержка VPN не включена: поле `systems[].type` в `deploy/chart/values.schema.json` по-прежнему отклоняет `vpn`. Разворачивайте dopusk с VPN-шлюзами (WireGuard, AmneziaWG и OpenVPN) через Docker Compose с файлами `deploy/compose/minimal/compose.vpn.yaml` и `deploy/compose/minimal/config.vpn.example.yaml` либо другим способом, который передаёт `config.yaml` и переменные окружения `worker` напрямую.

В каталоге `deploy/compose/minimal/`:

```sh
install -m 644 config.vpn.example.yaml config.yaml
# Задайте в .env DOPUSK_VPN_CLIENT_KEY, DOPUSK_SMTP_USER, DOPUSK_SMTP_PASSWORD,
# а для OpenVPN также DOPUSK_VPN_OPENVPN_CA_KEY и DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY
docker compose -f compose.yaml -f compose.vpn.yaml config -q
docker compose -f compose.yaml -f compose.vpn.yaml up -d
```

Файл `compose.vpn.yaml` передаёт переменные VPN и SMTP **только** в `worker` (`api` и `migrate` их не получают):

```yaml
systems:
  - code: vpn-eu
    name: VPN EU
    type: vpn
    reconcileCeiling: observe
    connection:
      agentUrl: https://vpn-eu.example.com:7443
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        <сертификат агента шлюза в PEM>
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        <клиентский сертификат worker в PEM>
        -----END CERTIFICATE-----
      endpoints:
        wg:
          protocol: wireguard
          addressPool: 198.51.100.0/24
          publicAddress: vpn-eu.example.com:51820
          routes: [203.0.113.0/24]
    secrets:
      agentClientKeyEnv: DOPUSK_VPN_CLIENT_KEY
      # Обязательно при наличии конечной точки openvpn:
      # openvpnCaKeyEnv: DOPUSK_VPN_OPENVPN_CA_KEY
      # openvpnTlsCryptKeyEnv: DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY
      # openvpnCaKeyPassphraseEnv: DOPUSK_VPN_OPENVPN_CA_PASSPHRASE
```

| Переменная окружения | Ключ в `systems[].secrets` | Обязательность | Содержимое |
|---|---|---|---|
| `DOPUSK_VPN_CLIENT_KEY` | `agentClientKeyEnv` | Всегда (`type: vpn`) | Закрытый ключ mTLS-клиента `worker` в PEM |
| `DOPUSK_VPN_OPENVPN_CA_KEY` | `openvpnCaKeyEnv` | При наличии точки `openvpn` | Закрытый ключ клиентского УЦ OpenVPN в PEM (`PKCS#1`, `PKCS#8` или `SEC1`; RSA, P-256 или P-384) |
| `DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY` | `openvpnTlsCryptKeyEnv` | При наличии точки `openvpn` | Статический ключ канала управления OpenVPN в PEM (`tls-crypt` или `tls-auth`) |
| `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE` | `openvpnCaKeyPassphraseEnv` | Только для зашифрованного принятого ключа УЦ | Парольная фраза к `openvpnCaKeyEnv` |
| `DOPUSK_SMTP_USER`, `DOPUSK_SMTP_PASSWORD` | — | Всегда в штатном `compose.vpn.yaml` (`:?`), см. ниже | Учётные данные SMTP-релея для писем с профилями |

Многострочные PEM-ключи в `.env` записываются одной строкой в двойных кавычках с экранированными переводами `\n` (например, `printf 'DOPUSK_VPN_CLIENT_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' worker-client.key)" >> .env`). Поле `openvpnCaKeyPassphraseEnv` в `config.yaml` оставляйте закомментированным, если ключ `openvpnCaKeyEnv` не зашифрован: `worker` требует, чтобы каждая переменная, перечисленная в `systems[].secrets`, была задана и не пуста при старте. В `compose.vpn.yaml` три переменные OpenVPN по умолчанию пусты (`:-`), чтобы установки только с WireGuard или AmneziaWG могли их не задавать. Штатный `compose.vpn.yaml` требует `DOPUSK_SMTP_USER` и `DOPUSK_SMTP_PASSWORD` через `:?`: Compose останавливается на подстановке переменных, если они не заданы или пусты. Для SMTP-релея без аутентификации уберите `userEnv` и `passwordEnv` в `config.yaml` и эти две строки из `compose.vpn.yaml`.

Загрузка, проверка и установка `dopusk-vpn-agent`, инициализация отдельного УЦ командой `dopusk vpn-ca init`, настройка `server.conf` и проверка описаны в [руководстве администратора](./ADMIN.md#подключение-vpn-шлюза). Принятие существующего шлюза OpenVPN описано в [руководстве по внедрению](./ADOPTION.md#внедрение-существующих-vpn-шлюзов).

## Публикация панели

Chart публикует Service `api` (`service.port`, по умолчанию 80). Встроены два способа, оба выключены по умолчанию и не зависят друг от друга: включите тот, что есть в кластере, или ни один, если инсталляция приносит свой объект.

**Ingress** (`ingress.enabled: true`): `ingress.className`, `ingress.hosts[]`, `ingress.tls[]`. TLS Secret находится в namespace релиза.

**Gateway API** (`httpRoute.enabled: true`): chart рендерит один `HTTPRoute` (`gateway.networking.k8s.io/v1`) в namespace релиза, который направляет `httpRoute.pathPrefix` (по умолчанию `/`) в Service `api`.

```yaml
httpRoute:
  enabled: true
  parentRefs:
    - name: shared-gateway
      namespace: gateway-system
      sectionName: https
  hostnames:
    - dopusk.example.com
```

- Chart не создаёт Gateway, GatewayClass и сертификат. `parentRefs` (обязателен) называет существующий Gateway; listener, его TLS и сертификат принадлежат этому Gateway.
- CRD Gateway API должны быть установлены, а listener должен допускать маршруты из namespace релиза (`allowedRoutes.namespaces`: значение по умолчанию `Same` допускает только namespace самого Gateway) и hostname маршрута.
- Gateway терминирует TLS и общается с `api` открытым HTTP. `app.baseUrl` остаётся публичным адресом `https://`: ссылки в уведомлениях и redirect URI OIDC строятся из него.
- NetworkPolicy `api` должна допускать поды data plane Gateway — именно они открывают соединения к `api`: укажите namespace, где они работают, в `networkPolicy.api.ingress.from`. Для Envoy Gateway это `envoy-gateway-system`, если инсталляция не запускает прокси в другом месте:

```yaml
networkPolicy:
  api:
    ingress:
      from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: envoy-gateway-system
```

`api` сжимает текстовые статические ресурсы веб-панели (`br` и `gzip`) в соответствии с `Accept-Encoding`. Обратному прокси, Ingress или Gateway перед `api` настраивать сжатие статики не нужно.

## Каналы уведомлений

Каналы — это values (`notify.channels`, `notify.routes`): chart рендерит их в секцию `notify` конфигурации и добавляет каждую переменную `webhookUrlEnv` только в `worker`. По умолчанию каналов нет: ничего не отправляется, и Secret `worker` не нуждается в webhook.

```yaml
notify:
  channels:
    - name: team-chat
      adapter: pachka            # pachka, webhook (универсальный JSON), log или none
      webhookUrlEnv: DOPUSK_NOTIFY_WEBHOOK_URL
  routes:
    "*": team-chat               # маршрут по умолчанию; имя события маршрутизирует это событие
    "drift.detected": team-chat
```

- URL webhook — секрет: положите его под ключ `webhookUrlEnv` в Secret `worker` (или укажите `secrets.worker.connectorKeys.<VARIABLE>` на другой Secret и ключ). `api` и `migrate` его никогда не получают.
- При ровно одном канале и отсутствии маршрутов каждое событие идёт в этот канал; с маршрутами событие без маршрута (и без `"*"`) не отправляется. Helm проверяет ссылки на каналы при рендере chart. Чтобы удалить унаследованный маршрут, задайте для него `null` в файле переопределений. Неизвестное имя события в `routes` останавливает `worker` на старте.
- `log` и `none` не требуют webhook. Добавление или удаление канала меняет конфигурацию, и поды перезапускаются при следующем обновлении; изменённый URL webhook требует перезапуска `worker` ([Операции](#операции)).

Допустимые имена событий для `notify.routes` (помимо `"*"`):

| Событие | Описание |
|---|---|
| `request.awaiting_approval` | Позиция заявки ждёт решения согласующего |
| `item.approved` | Позиция заявки согласована |
| `item.rejected` | Позиция заявки отклонена |
| `grant.active` | Доступ выдан и действует в целевой системе |
| `grant.level_change_failed` | Запрошенное изменение уровня доступа выдачи не удалось |
| `grant.failed` | Выдача доступа не удалась |
| `revoke.failed` | Отзыв доступа не удался |
| `grant.expiry_reminder` | Срок доступа подходит к концу |
| `grant.revoked` | Доступ отозван |
| `request.auto_cancelled` | Ожидающая заявка автоматически отменена по тайм-ауту |
| `offboarding.completed` | Оффбординг сотрудника завершён |
| `drift.detected` | Обнаружен drift между ожидаемым и фактическим доступом |
| `drift.extra_removed` | Лишний внешний доступ снят приведением (`enforce`) |
| `drift.regrant_failed` | Не удалось восстановить отсутствующий ожидаемый доступ при приведении (`enforce`) |
| `drift.account_enabled` | Привязанная учётная запись снова включена по записи расхождения состояния учётной записи |
| `drift.account_disabled` | Привязанная учётная запись отключена по записи расхождения состояния учётной записи |
| `drift.account_failed` | Включение или отключение привязанной учётной записи по записи расхождения состояния учётной записи завершилось окончательной ошибкой или исчерпало попытки |
| `secret.expiring` | Секрет коннектора системы скоро истечёт |
| `secret.rejected` | Секрет коннектора системы отклонён целевой системой |
| `vpn.device_created` | Устройство VPN создано для заказа профиля в браузере (только письмо; никогда не маршрутизируется в канал уведомлений) |
| `vpn.profile_failed` | Профиль VPN не доставлен по почте; недоставленное устройство отозвано |
| `role.granted` | Роль администратора выдана в панели |
| `role.removed` | Роль администратора снята в панели |
| `role.first_admin` | Первый администратор создан при входе |
| `cli.role_changed` | Роль пользователя изменена через CLI |
| `cli.person_reactivated` | Сотрудник повторно активирован через CLI |
| `account.linked` | Внешняя учётная запись привязана к сотруднику |
| `account.failed` | Создание учётной записи при онбординге не удалось |
| `drift.accepted` | Drift принят как ожидаемое состояние |
| `entitlement.apply_failed` | Не удалось применить изменения доступа к существующим выдачам |
| `entitlement.roles_changed` | Внешние роли доступа обновлены |
| `settings.changed` | Настройки администратора обновлены |
| `request.for_recipient` | Заявка на доступ подана от имени другого сотрудника |
| `item.cancelled_by_requester` | Позиция заявки отменена автором |
| `item.cancelled_retired` | Ожидающая позиция заявки отменена, потому что доступ выведен из оборота |
| `extension.cancelled_retired` | Ожидающее продление отменено, потому что доступ выведен из оборота |
| `extension.cancelled_grant_revoked` | Ожидающее продление отменено, потому что доступ отозван |
| `item.cancelled_grant_revoked` | Ожидающая позиция заявки отменена, потому что доступ отозван |
| `request.submitted` | Подтверждение отправки заявки (только письмо; никогда не маршрутизируется в канал уведомлений) |

## Почта

Участники (автор, получатель, согласующие) получают служебные письма на своём языке в дополнение к уведомлениям в канале. Почта по умолчанию выключена: при `notify.email.enabled: false` chart не рендерит ничего, связанного с SMTP. `api` никогда не общается с релеем; письма отправляет `worker`.

```yaml
notify:
  email:
    enabled: true
    from: "dopusk <noreply@example.com>"
    smtp:
      host: smtp.example.com
      port: 587
      security: starttls         # starttls, tls или none
      user: dopusk               # опустите для релея без аутентификации
secrets:
  worker:
    smtp:
      enabled: true              # передаёт пароль только в worker
networkPolicy:
  worker:
    egress:
      - ports:
          - 443
        ipBlock:
          cidr: 198.51.100.0/24
      - ports:                   # SMTP-релей
          - 587
        ipBlock:
          cidr: 203.0.113.25/32
```

- **Релей, порт и режим TLS.** Используйте релей инсталляции (или корпоративный), который принимает почту из кластера. Режим следует порту: `starttls` на 587, `tls` (неявный TLS) на 465, `none` — только для доверенного релея внутри сети на 25 или локальном порту. Сертификат релея должен быть доверенным для образа; для частного CA смонтируйте его через `worker.extraVolumes` и задайте `NODE_EXTRA_CA_CERTS` через `worker.extraEnv`, как в [Дополнительных переменных и томах](#дополнительные-переменные-и-тома).
- **Логин и пароль SMTP.** Укажите логин в `notify.email.smtp.user` или задайте `notify.email.smtp.userEnv: DOPUSK_SMTP_USER`, если логин хранится в Secret. Для передачи пароля включите `secrets.worker.smtp.enabled`. Оба значения берутся из `secrets.worker.smtp.existingSecret`, а если это поле пустое, из `secrets.worker.existingSecret`. По умолчанию ключ логина совпадает с именем переменной. Другой ключ можно задать через `secrets.worker.smtp.userKey`. Ключ и переменная пароля по умолчанию называются `DOPUSK_SMTP_PASSWORD`. Их можно переопределить полями `key` и `envName` в той же секции. Если настроенные учётные данные отсутствуют, `worker` останавливается при запуске и сообщает имя переменной. Для релея без аутентификации опустите `user` и `userEnv` и оставьте передачу пароля выключенной.
- **Отправитель.** `from` — адрес с необязательным отображаемым именем. Домен адреса принадлежит инсталляции: опубликуйте SPF-запись, разрешающую релей, подписывайте почту DKIM на релее и добавьте политику DMARC; без этого почтовые клиенты относят письма в спам. dopusk отправляет от адреса как есть и ставит `Auto-Submitted: auto-generated` и `Message-ID` вида `<notification.<id>@<domain of from>>`.
- **Исходящий трафик.** NetworkPolicy `worker` разрешает только перечисленных пиров: добавьте адрес и порт релея в `networkPolicy.worker.egress`. Без правила письма остаются в состоянии `failed` после окна повторов. NetworkPolicy не знает имён хостов: укажите CIDR адреса релея.
- **Язык.** Письмо следует языку получателя, а при его отсутствии — языку по умолчанию (**«Настройки»**).
- **Проверка.** После обновления подайте заявку от тестового пользователя; автор получает «Заявка подана». Если письмо не пришло, следуйте [emails-do-not-arrive](../runbooks/emails-do-not-arrive.md).

## Дополнительные переменные и тома

`api`, `worker` и `migrate` принимают `extraEnv`, `extraEnvFrom`, `extraVolumes` и `extraVolumeMounts` в формате Kubernetes (`EnvVar`, `EnvFromSource`, `Volume`, `VolumeMount`). То, что задано для одного процесса, попадает только в этот процесс: `extraEnvFrom` `api` никогда не доходит до `worker` или `migrate`, что разделяет секреты процессов.

```yaml
worker:
  extraEnv:
    - name: HTTPS_PROXY
      value: "http://proxy.example.com:3128"
    - name: NODE_EXTRA_CA_CERTS
      value: /etc/ssl/extra/ca.crt
  extraVolumes:
    - name: extra-ca
      configMap:
        name: corporate-ca
  extraVolumeMounts:
    - name: extra-ca
      mountPath: /etc/ssl/extra
      readOnly: true
```

- `extraEnvFrom` отдаёт каждый ключ указанного Secret или ConfigMap этому процессу как переменную. Называйте только объекты, ключи которых процесс может видеть: Secret с токенами коннекторов никогда не принадлежит `api`.
- Chart сам рендерит `DOPUSK_ENV`, `DOPUSK_CONFIG` и `DOPUSK_CLOCK_FILE` и отклоняет их в `extraEnv`: инсталляция всегда работает в продакшене без сдвига часов. Chart не видит ключи за `extraEnvFrom`; не помещайте эти три и туда.
- Имена томов `config` и `tmp` заняты chart.
- Переменная `DOPUSK_*` переопределяет ту же настройку файла конфигурации для процесса, который её получает. Такая переменная есть только у скалярных настроек; у списка `systems` её нет. Задавайте переменную каждому процессу, который читает настройку: `DOPUSK_APP_BASE_URL`, `DOPUSK_DB_MAX_CONNECTIONS`, `DOPUSK_AUTH_IDENTITY_SYSTEM`, `DOPUSK_AUTH_SESSION_LIFETIME`, `DOPUSK_LIFECYCLE_EXPIRY_EVERY`, `DOPUSK_SNAPSHOT_INTERVAL`, `DOPUSK_OTLP_ENDPOINT`, `DOPUSK_METRICS_PORT`, `DOPUSK_BOOTSTRAP_ADMIN`, `DOPUSK_RECONCILE_CEILING`. У большинства есть соответствующий ключ в values chart; предпочитайте его.
- Четыре runtime-переменные процесса настраивают привязку HTTP и статические файлы вне YAML-конфигурации: `DOPUSK_HOST` (адрес привязки, по умолчанию `0.0.0.0`, откатывается к `HOST`), `DOPUSK_PORT` (HTTP-порт `api`, по умолчанию `3000`, откатывается к `PORT`; образ контейнера задаёт `DOPUSK_PORT=3000`), `DOPUSK_WORKER_PORT` (HTTP-порт проб `worker`, по умолчанию `3001`, откатывается к `DOPUSK_PORT`, затем к `PORT` — задайте `DOPUSK_WORKER_PORT` явно, когда запускаете `worker` из образа контейнера, чтобы он не привязывался к `3000`) и `DOPUSK_STATIC_DIR` (каталог с собранными веб-файлами, которые отдаёт `api`; в образе контейнера задан `/app/apps/web/dist`).
- `extraVolumes` и `extraVolumeMounts` не проверяются дальше имён; ошибка в источнике тома проявится при допуске пода Kubernetes.

## Проверка коннекторов

До пилота один раз убедитесь, что служебный клиент Keycloak и токен GitLab делают то, что нужно dopusk, и ничего сверх: `bun run verify:connectors` прогоняет коннекторы против **тестового realm** Keycloak и **тестовой группы** GitLab и печатает таблицу «проверка → результат». Развёрнутый dopusk не нужен; команда запускается из checkout репозитория. Она отказывается запускаться и не делает ни одного вызова, пока realm не помечен как тестовый и в GitLab нет тестовой группы и префикса входа.

1. Установите зависимости checkout: `bun install`.
2. Напишите конфигурацию проверки, например `verify-connectors.yaml`, и храните её вне checkout: файл по умолчанию ищется в текущем каталоге, а Git его не игнорирует. В нём только имена; адреса и секреты приходят из окружения.

   ```yaml
   keycloak:
     realm: test          # только имя; адрес приходит из окружения
     clientId: dopusk-service
     testRealm: true      # набор отказывается от чего-либо иного
     group: dopusk-verify # группа верхнего уровня: создаётся, если её нет; существующая должна быть выделена под прогон
     role: app-viewer     # существующая роль realm, назначается тестовой группе
     checkPerms:
       protectedUsers: [dopusk-verify-protected] # только отключённая тестовая учётная запись
       unprotectedUser: dopusk-verify-unprotected # отключённая тестовая учётная запись без защиты
       privilegedGroup: dopusk-verify-privileged  # отдельная группа с запрещённой ролью
       forbiddenRealmRoles: [app-admin]            # привилегированные роли realm, которые должны остаться неназначаемыми
       forbiddenCompositeRoles: [ops-lead]         # составные роли, включающие одну из них
       benignCompositeRoles: [app-reader]          # составные роли без привилегий
   gitlab:
     testGroup: sandbox/dopusk-verify # существующая группа: единственная, которую меняет прогон
     usernamePrefix: dopusk-verify-   # единственные пользователи, которых прогон создаёт или блокирует
     oidcProvider: keycloak           # identity provider системы GitLab из values
   emailDomain: example.com           # тестовые учётные записи получают письмо "set password" на <login>@<domain>
   ```

   Каждое имя под `checkPerms` должно существовать в тестовом realm; проверка падает на отсутствующем.
3. Экспортируйте четыре переменные: `DOPUSK_VERIFY_KEYCLOAK_BASE_URL`, `DOPUSK_VERIFY_KEYCLOAK_CLIENT_SECRET`, `DOPUSK_VERIFY_GITLAB_BASE_URL`, `DOPUSK_VERIFY_GITLAB_TOKEN`. Файл конфигурации задаётся через `DOPUSK_VERIFY_CONFIG` (по умолчанию `verify-connectors.yaml` в текущем каталоге).
4. Сначала посмотрите план: `bun run verify:connectors --dry-run` печатает вызовы и ничего не меняет. Затем запустите `bun run verify:connectors`.

Выберите для прогона выделенную группу Keycloak: прогон оставляет группе ровно одну роль `keycloak.role`, заменяя остальные, и `kc:check-perms` назначает роли на ней. Существующая группа отклоняется, без изменений, если в ней есть участники, подгруппы или роль, отличная от `keycloak.role`.

Перед запуском создайте отключённую вымышленную учётную запись с префиксом `dopusk-verify-` в отдельной группе `privilegedGroup`, назначьте группе запрещённую роль и повторно запустите `keycloak-setup`. Учётная запись не должна состоять в обычной тестовой группе. `kc:check-perms` отказывает для других имён и включённых учётных записей. Он проверяет выдачу и снятие обычной группы, запрет членства в привилегированной группе и запрет изменений учётной записи с некорректными данными. Используйте только тестовый realm.

Создайте ещё одну отключённую учётную запись с этим префиксом для `unprotectedUser`: вне привилегированной группы и без ролей из `benignCompositeRoles`. `kc:check-perms` назначает ей каждую из этих ролей и снимает обратно и отказывается работать, пока у учётной записи уже есть одна из них. Назначения запрещённых ролей идут на учётную запись `dopusk-verify-probe-<id>`, которую проверка сама создаёт и удаляет; если строка `allow-delete-probe-account` упала, удалите эту учётную запись вручную.

Что остаётся после прогона: тестовая группа Keycloak с её ролью, одна отключённая учётная запись Keycloak и один заблокированный пользователь GitLab на прогон с именами `<prefix>kc-<id>` и `<prefix>gl-<id>`; членство отзывается, пользователи GitLab никогда не удаляются. Только неудачный `check` системы останавливает её изменяющие шаги: когда `read objects` падает, тестовая учётная запись этой системы всё равно создаётся. Вывод не содержит адресов и значений секретов, но называет realm, клиент, роли, группы и префикс входа: проверьте его перед вставкой в задачу. Код выхода `0` — все проверки пройдены, `1` — одна упала, `2` — набор отказался запускаться.

### Проверка Kubernetes

Запускайте эту цель вручную из checkout на выделенном тестовом кластере.
CI использует заглушку API. Подготовьте одно тестовое пространство имён
и служебную учётную запись коннектора с RBAC и обеими политиками допуска
по [руководству по подключению](#подключение-кластера-kubernetes). Укажите
тестовый префикс в обеих политиках и зарезервируйте его для тестовых
пользователей проверки.

```yaml
kubernetes:
  testNamespace: team-a
  prefix: dopusk-verify-
  levels: [view, edit, admin]
  clusterLevels: [view]
```

Передайте путь к файлу через `DOPUSK_VERIFY_CONFIG`, адрес тестового API
через `DOPUSK_VERIFY_KUBERNETES_SERVER` и токен служебной учётной записи
через `DOPUSK_VERIFY_KUBERNETES_TOKEN`. При необходимости добавьте пакет
PEM-сертификатов кластера в `kubernetes.caCert`. Список уровней пространства
имён должен включать `view`. Используйте списки из тестовых манифестов.

```sh
bun run verify:connectors kubernetes --dry-run
bun run verify:connectors kubernetes
```

Команда проверяет наличие тестового пространства имён и префикса
`dopusk-verify-` перед первым вызовом API. Она проверяет обязательные
полномочия и ожидаемые отказы, затем отправляет разрешённую и запрещённую
пробы создания с `dryRun=All` для обоих типов привязки. После прохождения
проверок она создаёт и удаляет одну RoleBinding для уровня `view`
в тестовом пространстве имён для вымышленного пользователя
`<prefix>verify-<runId>`. Если удаление не удалось, в отчёте указана эта
учётная запись для проверки.

## Аварийные команды

Команды выполняются в поде Deployment `api` (релиз `dopusk`), и каждая пишет событие аудита:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> admin
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> user
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin login-link <email-or-login> [--ttl <minutes>] [--origin <url>]
```

- `set-role` выдаёт или снимает роль администратора, когда сделать это в панели некому: первый администратор, когда вход невозможен, или когда администраторов не осталось.
- `reactivate` возвращает сотрудника, отключённого по ошибке: он снова активен, вход разблокирован, а задача включает каждую учётную запись, которую отключил dopusk, в Keycloak и GitLab. В системах, где коннектор не умеет включать учётные записи, снимается только отметка об отключении. Доступы не восстанавливаются: запросите доступ заново.
- `login-link` выпускает короткоживущую одноразовую ссылку для входа действующего незаблокированного пользователя с ролью `admin`, когда OIDC-провайдер недоступен: выполните команду, откройте напечатанный URL `/login#login-link=...` и нажмите **«Войти»**. Подробнее о `--ttl`, `--origin` и записях аудита см. в разделе [Первый администратор и аварийный CLI](./ADMIN.md#первый-администратор-и-аварийный-cli).

## Справочник настроек

Подключение VPN-шлюза и возможности агента этого выпуска описаны в разделе
[Подключение VPN-шлюза (Compose)](#подключение-vpn-шлюза-compose),
[руководстве администратора](./ADMIN.md#подключение-vpn-шлюза) и
[руководстве по внедрению](./ADOPTION.md#внедрение-существующих-vpn-шлюзов).

Поведение и ключи секретов `deploy/chart/values.yaml` со значениями по умолчанию; остальные ключи — в разделе **Values** файла `deploy/chart/README.md`. Длительности записываются как `30s`, `10m`, `12h`, `14d`.

### Поведение

| Ключ | По умолчанию | Задаёт |
|---|---|---|
| `app.baseUrl` | `https://dopusk.example.com` | Публичный URL панели: база ссылок в уведомлениях и redirect URI OIDC `{app.baseUrl}/api/auth/callback/{auth.providers[].id}` |
| `bootstrapAdmin` | пусто | Почта первого администратора; пусто или адрес почты |
| `reconcileCeiling` | пусто | Аварийный выключатель сверки: понижает каждую систему максимум до этого режима. `observe` или `off`; пусто сохраняет потолки систем. `enforce` отклоняется: он задаётся на систему |
| `telemetry.enabled` | `true` | Разрешает worker отправлять [анонимные отчёты](../TELEMETRY.md) (англ.) после того, как администратор выберет **«Отправлять анонимные отчёты»** в панели (пока ответ не выбран, ничего не отправляется). Чтобы отключить отправку для инсталляции без запроса, задайте `false` |
| `auth.providers[].issuer` | `https://idp.example.com/realms/main` | `type: oidc`: issuer для входа |
| `auth.providers[].baseUrl` | `https://api.github.com` | `type: github`: адрес API GitHub Enterprise Server |
| `auth.providers[].id` | `keycloak` | Постоянный идентификатор провайдера входа в callback URL и сохранённой привязке аккаунта |
| `auth.providers[].name` | `Keycloak` | Название провайдера входа на экране |
| `auth.providers[].type` | `oidc` | Протокол входа: `oidc` или `github` (OAuth GitHub) |
| `auth.providers[].system` | не задано | Необязательная система, чьи внешние аккаунты соответствуют идентификаторам пользователей провайдера |
| `auth.providers[].hostedDomain` | не задано | Если указан домен для входа, проверенный ID-токен должен содержать совпадающий claim `hd` |
| `auth.providers[].require` | не задано | Условие входа, проверяемое при каждом входе. `type: oidc`: `claim` (имя claim в проверенном ID-токене) и `anyOf` (допустимые строковые значения). `type: github`: `org` и `teams`. Без подходящего значения вход отклоняется с `membership_required` (см. [шаг 2](#2-realm-keycloak)) |
| `auth.providers[].scopes` | `[openid, profile, email]` | Области доступа, которые запрашиваются при входе; для провайдера `github` по умолчанию `[read:org, user:email]` |
| `auth.providers[].clientId` | `dopusk-web` | Клиент провайдера входа |
| `auth.providers[].clientSecretEnv` | `DOPUSK_OIDC_CLIENT_SECRET` | Имя переменной, которая держит секрет клиента входа |
| `auth.providers[].emailTrust` | `claim` | Считаются ли адреса почты провайдера подтверждёнными: `claim` (только при `email_verified: true`), `always` или `never` (см. [шаг 2](#2-realm-keycloak)). Провайдер `github` принимает только `never` |
| `auth.sessionSecretEnv` | `DOPUSK_AUTH_SECRET` | Имя переменной, которая держит секрет сессии |
| `auth.identitySystem` | `keycloak` | Основная система для онбординга; должна совпадать с одним из `systems[].code` |
| `auth.sessionLifetime` | `12h` | Время жизни сессии |
| `systems[].code` | — | Код системы, уникальный среди систем; не может быть `.` или `..` |
| `systems[].name` | — | Имя системы в панели |
| `systems[].type` | — | Chart принимает `keycloak`, `gitlab`, `google-workspace`, `github`, `postgres`, `tailscale`, `headscale`, `sentry` и `ssh-ca`. Chart по-прежнему не включает `vpn`; настраивайте `kubernetes` и `vpn` только в `config.yaml` вне этого chart (для VPN через Compose см. `deploy/compose/minimal/compose.vpn.yaml` и `deploy/compose/minimal/config.vpn.example.yaml`) |
| `systems[].connection` | — | Адрес и настройки системы, без секретов. Keycloak и GitLab принимают `protectedAccounts` (логины, почты или внешние ID, защищённые от отключения и повторного письма с паролем; членство в обычных группах продолжает сверяться). Keycloak: `baseUrl`, `realm`, `clientId` служебного клиента, `forbiddenRoles` (`realm`, `clients`) с ролями, которые коннектор никогда не назначает, сверх встроенного списка запретов (составные роли, которые их содержат, распознаются по снимку, см. раздел 2), `personAttributes` (`title`, `team`) с атрибутами пользователя, которые копируются в должность и команду сотрудника, `personAttributes.yandexIamSubjectId` с защищённым атрибутом для [Yandex IAM subject ID](#iam-subject-id-пользователя-yandex) и `personAttributes.federationNameId` с атрибутом для NameID [федерации Yandex Cloud](#через-федерацию-удостоверений) (оба без значения по умолчанию), `actionLifespanSeconds` (время жизни ссылки письма «set password» в секундах, по умолчанию `86400`), `nameFormat` (`lastFirst` по умолчанию или `firstLast`), `directRoles` (`mode`: `remove` по умолчанию или `ignore`; `keep`: идентификаторы ролей `realm:<имя>`, `client:<клиент>:<имя>`, которые не нужно снимать), `import` (`excludeGroups`, `excludeAccounts`, `serviceAccounts`, `legacyAccounts`, `externalAccounts`). GitLab: `baseUrl`, `oidcProvider` (имя identity provider в учётных записях GitLab; обязательно, когда `createAccounts` — `true` или задан `oidcUidField`), `oidcUidField` (`sub` по умолчанию или `login`: поле учётной записи Keycloak, которое GitLab хранит как `extern_uid` identity), `createAccounts` (`true` — создавать недостающие учётные записи GitLab), `scope` (`groups`, `projects`, `usernamePrefix`), `import` (`excludeGroups`, `excludeAccounts`, `serviceAccounts`, `legacyAccounts`, `externalAccounts`). Sentry: `baseUrl`, `organizationSlug`, `createAccounts`, `sendInvite`, `caCert`, `protectedAccounts` (коннектор отклоняет изменение и снятие роли в организации для этих учётных записей; сверка их по-прежнему показывает, `import.excludeAccounts` пропускает учётную запись), `import` (`excludeGroups`, `excludeAccounts`, `serviceAccounts`, `legacyAccounts`, `externalAccounts`) |
| `systems[].secrets` | — | Имена переменных окружения worker: Keycloak `clientSecretEnv`, GitLab `tokenEnv`, Google Workspace `serviceAccountKeyEnv`, GitHub `privateKeyEnv`, PostgreSQL `urlEnv` (плюс `awsAccessKeyIdEnv`, `awsSecretAccessKeyEnv` и необязательная `awsSessionTokenEnv`, когда `connection.auth.provider` — `aws_rds_iam`; либо `yandexSaKeyJsonEnv`, когда `connection.auth.provider` — `yandex_mdb`), Tailscale `oauthClientSecretEnv`, Headscale `apiKeyEnv`, Sentry `tokenEnv`, SSH CA `caPrivateKeyEnv`, а также (вне chart) VPN `agentClientKeyEnv`, плюс для OpenVPN `openvpnCaKeyEnv`, `openvpnTlsCryptKeyEnv` и необязательная `openvpnCaKeyPassphraseEnv` |
| `systems[].secretExpiresAt` | — | День истечения секретов; предупреждения за 30 и 7 дней |
| `systems[].mark` | — | Номер глифа системы, от 0 до 11; выбирается, если не задан |
| `systems[].reconcileCeiling` | `observe` | Потолок режима сверки системы: `off`, `observe` или `enforce` |
| `systems[].offboardingUnmanagedAccess` | `remove` | Снимать ли при оффбординге после отключения учётной записи неуправляемый доступ: членства из снимка в пределах области системы и, в Keycloak, прямые роли, кроме роли realm по умолчанию и `connection.directRoles.keep`: `remove` или `keep` |
| `systems[].reconcileRestoreDeletedAccounts` | `true` | При действующем `enforce` в не-identity системах, коннектор которых поддерживает создание учётных записей (`createAccounts` не `false`), автоматически отвязывать удалённые учётные записи активных необъединённых людей с действующими выдачами по `enforce`-позициям и пересоздавать их через `sync_grant` → `ensure_account`; задайте `false`, чтобы отключить для системы |
| `panelSystems.enabled` | `false` | Позволяет администраторам подключать системы из панели; см. [Подключение систем из панели](#подключение-систем-из-панели). Выключено — не рендерится ничего |
| `panelSystems.secretsDir` | пусто | Абсолютный путь каталога с учётными данными внутри контейнера `worker`; обязателен, когда включено. Монтируйте его только в `worker` |
| `panelSystems.allowedHosts` | `[]` | Имена хостов или суффиксы `*.` не короче двух меток, на которые можно отправлять учётные данные панельных систем; при включении нужен хотя бы один |
| `mcp.allowedOrigins` | `[]` | Точные origin (схема, хост и необязательный порт, без пути), которые могут отправлять заголовок `Origin` на MCP-эндпоинт `POST /mcp`. Агенты его не отправляют: запрос с `Origin` вне списка отклоняется, origin панели не подразумевается. Пусто — не рендерится ничего. См. [MCP-эндпоинт](../MCP.md#connect-an-agent) |
| `lifecycle.expiryEvery` | `5m` | Как часто отзываются доступы с истёкшим сроком; должен нацело делить минуту, час или день (`1s`–`30s`, `1m`–`30m`, `1h`–`12h`, `1d`) |
| `snapshot.interval` | `15m` | Как часто обновляется снимок внешних систем; сверка выполняется после него. Должен нацело делить минуту, час или день (`1s`–`30s`, `1m`–`30m`, `1h`–`12h`, `1d`) |
| `outbox.retryLimit` | `10` | Максимальное число попыток |
| `outbox.retryDelay` | `30s` | Задержка перед первым повтором |
| `outbox.retryDelayMax` | `10m` | Верхняя граница растущей задержки повтора |
| `notify.channels[]` | `[]` | Каналы уведомлений: `name`, `adapter` (`pachka`, `webhook`, `log`, `none`) и `webhookUrlEnv` — имя переменной, которая держит URL webhook (обязательно для `pachka` и `webhook`); см. [Каналы уведомлений](#каналы-уведомлений) |
| `notify.routes` | `{}` | Событие → имя канала; `"*"` — маршрут по умолчанию |
| `notify.email.enabled` | `false` | Письма участникам; см. [Почта](#почта). Выключено — не рендерится ничего, связанного с SMTP |
| `notify.email.from` | пусто | Отправитель с необязательным отображаемым именем; обязателен, когда включено |
| `notify.email.smtp.host`, `.port`, `.security`, `.user`, `.userEnv` | пусто, `587`, `starttls`, пусто, пусто | Хост SMTP-релея (обязателен, когда почта включена), порт, режим TLS (`starttls`, `tls` или `none`), логин или имя переменной логина. Для релея без аутентификации опустите оба поля логина |
| `observability.otlpEndpoint` | пусто | OTLP-эндпоинт для трейсов; пусто выключает экспорт |
| `observability.metricsPort` | `9464` | Порт `/metrics` на `api` и `worker` |

### Секреты

| Ключ | По умолчанию | Задаёт |
|---|---|---|
| `db.urlEnv` | `DOPUSK_DATABASE_URL` | Имя переменной, которая держит строку подключения |
| `db.maxConnections` | `10` | Размер пула приложения на процесс (`api` и `worker` открывают ещё отдельный пул `pg-boss` до 10 подключений) |
| `secrets.create` | `false` | Chart создаёт три Secret из `stringData`, только для пробы (шаг 4, способ B) |
| `secrets.api.existingSecret` | `dopusk-api-secrets` | Secret `api`; имя Secret, который chart создаёт с `secrets.create` |
| `secrets.api.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Ключ со строкой подключения роли приложения |
| `secrets.api.sessionSecretKey` | `DOPUSK_AUTH_SECRET` | Ключ с секретом сессии |
| Ключи Secret для API | `clientSecretEnv` провайдера | Имя переменной провайдера используется как ключ Secret |
| `secrets.api.stringData` | `{}` | Ключ → значение Secret `api`; только с `secrets.create: true` |
| `secrets.worker.existingSecret` | `dopusk-worker-secrets` | Secret `worker` |
| `secrets.worker.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Ключ со строкой подключения роли приложения |
| `secrets.worker.stringData` | `{}` | Ключ → значение Secret `worker`; только с `secrets.create: true` |
| `secrets.worker.connectorKeys` | `{}` | На переменную (`existingSecret`, `key`), когда секрет коннектора или webhook канала лежит в другом Secret или под другим ключом |
| `secrets.worker.smtp` | выключено | Из `existingSecret` читаются оба настроенных значения, при пустом поле используется Secret `worker`. `userKey` по умолчанию совпадает с именем переменной логина. `enabled` включает передачу пароля, его `key` и `envName` по умолчанию равны `DOPUSK_SMTP_PASSWORD` |
| `secrets.migrate.existingSecret` | `dopusk-migrate-secrets` | Secret `migrate` |
| `secrets.migrate.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Ключ со строкой подключения владельца схемы |
| `secrets.migrate.stringData` | `{}` | Ключ → значение Secret `migrate`; только с `secrets.create: true` |

### Образ, рабочие нагрузки, сеть и метрики

Ключи образа, ServiceAccount, рабочих нагрузок (реплики, порты, пробы, ресурсы, планирование, `extraEnv`), публикации (Service, Ingress, `HTTPRoute`), PodDisruptionBudget, NetworkPolicy и объектов метрик перечислены со значениями по умолчанию в разделе **Values** файла `deploy/chart/README.md`. Поведение заметных из них описано в разделах [Публикация панели](#публикация-панели) и [Дополнительные переменные и тома](#дополнительные-переменные-и-тома).

### Имена

| Ключ | По умолчанию | Задаёт |
|---|---|---|
| `nameOverride` | пусто | Заменяет имя chart в именах ресурсов |
| `fullnameOverride` | пусто | Заменяет полное имя ресурсов |

## Операции

### Обновление

Для перехода с 2026.12.3 на 2026.12.4 следуйте [порядку обновления](#обновление-с-2026123-до-2026124). При каждой смене версии проверяйте требования к обновлению и откату в примечаниях к целевому релизу.

1. **Сначала сделайте резервную копию базы.** Перед каждым обновлением снимайте копию PostgreSQL; ежедневные копии и проверенное восстановление обязательны ([runbooks](../runbooks/index.md#requirements)).
2. **Валидируйте values.** Проверьте в примечаниях к релизу удалённые и переименованные ключи (шаг 8) и отрендерите локально с целевой версией chart (`helm template ... -f values.yaml`, шаг 5).
3. **Обновите chart.** Поднимите версию chart (`helm upgrade dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> --namespace dopusk -f values.yaml` или обновите `targetRevision` в Argo CD и синхронизируйте). Job `migrate` выполняется первым как хук `pre-upgrade`. Новые поды `api` и `worker` раскатываются только после завершения `migrate`. Возможность оставить прежние поды на время миграции уточняйте в инструкции к релизу. Если `worker` запущен со схемой, в которой ещё отсутствуют нужные миграции, он завершает работу до обслуживания проб, а `/readyz` у `api` возвращает `503`. На работающем `worker` `/healthz` возвращает `503`, если очередь `pg-boss` остановилась.
4. **Проверьте.** Убедитесь, что Job `migrate` завершён, `kubectl -n dopusk rollout status deploy/dopusk-api deploy/dopusk-worker` выполняется успешно и `GET /readyz` возвращает `200`.

#### Docker Compose

Для установки на одном хосте (`deploy/compose/minimal/README.md`):

1. **Сначала сделайте резервную копию базы.** Перед обновлением снимите копию PostgreSQL (`pg_dump --no-unlogged-table-data`) и проверьте восстановление.
2. **Обновите `DOPUSK_VERSION` и `config.yaml`.** Задайте новую версию `DOPUSK_VERSION` в `.env` и внесите новые ключи конфигурации в `config.yaml`.
3. **Загрузите образ и перезапустите стек.** Выполните `docker compose pull && docker compose up -d` (добавив `-f compose.yaml -f compose.vpn.yaml`, если включён VPN-оверлей). Compose остановит `api` и `worker`, проверит `config.yaml` и выполнит `migrate` на новом образе, после чего запустит `api` и `worker` при коде выхода `0`.
4. **Проверьте.** Убедитесь, что `docker compose ps -a` показывает `postgres`, `api` и `worker` в статусе `healthy` и `migrate` в статусе `Exited (0)`, а `GET /readyz` возвращает `200`.

### Откат

- **Восстановите базу перед откатом.** Используйте резервную копию, сделанную до обновления, и следуйте [database-restore.md](../runbooks/database-restore.md). Установите `worker.replicas: 0` и `reconcileCeiling: observe`, восстановите PostgreSQL и откатите chart на версию со схемой из копии, пока `worker` остановлен. Проверьте незавершённые строки `outbox_task` и истёкшие доступы перед запуском `worker` в режиме `observe`. Просмотрите расхождения перед снятием ограничения.
- **Пропустите восстановление, только если в примечаниях к релизу есть явная отметка `Rollback without restore: yes` для предыдущего релиза.** Это возможно, если обновление не добавило миграций dopusk и сохранило схему pg-boss. Выполните `helm rollback dopusk <revision> --namespace dopusk` или верните `targetRevision` в Argo CD и синхронизируйте. Откат Helm не отменяет миграции базы данных и очереди.

### Обновление с 2026.12.3 до 2026.12.4

Обновление применяет миграции 007–019. Для установок с GitLab запланируйте окно простоя. Миграция 010 переименовывает поле `accessLevel` в `level` в JSON каталога и членств GitLab. Прежние `api` и `worker` ожидают старое имя поля. Для установки на одном хосте следуйте порядку в разделе обновления с 2026.12.3 до 2026.12.4 файла `deploy/compose/README.md`.

Выполняйте проверки PostgreSQL из этой процедуры от имени владельца схемы с учётными данными `migrate`.

1. **Подготовьте окно обновления.** Сохраните chart и образ 2026.12.3 с его дайджестом, values и ссылки на Secret для восстановления. Отрендерите chart 2026.12.4 со своими values и используйте образ той же версии. На время обновления задайте общий `reconcileCeiling: observe` и снизьте потолки отдельных систем с `enforce` до `observe`. Этот потолок ограничивает автоматическую сверку. Приостановите клиентов API и действия операторов на время окна, поскольку явные операции и задания в очереди по-прежнему могут менять доступ. Подготовьте клиентов GitLab API к отправке `externalRef.level` с необязательным `maxLevel` и чтению `level` у каждой выдачи.
2. **Проверьте обновление на копии.** Сделайте резервную копию PostgreSQL со схемами приложения и `pgboss`. Восстановите её в изолированную базу с требуемыми ролями и убедитесь, что есть история миграций 2026.12.3, записи аудита и задания в очереди. Перед репетицией выполните запрос ниже. Учтите, что миграция 007 блокирует `audit_event` на время построения цепочки хешей. Если в `kysely_migration` уже записана миграция 016 из сборки для разработки, сравните фактические ограничения и индексы VPN с `packages/db/schema.dump.sql`. Устраните различия перед обновлением этой базы.
3. **Остановите старые процессы и сделайте копию для отката.** Если настроен GitLab, до запуска Job миграции уменьшите число реплик обоих Deployment до нуля. Приостановите автоматическую синхронизацию и контроллеры, которые могут перезапустить старые поды. Пример для стандартных имени релиза и пространства имён:

   ```sh
   kubectl -n dopusk scale deploy/dopusk-api deploy/dopusk-worker --replicas=0
   kubectl -n dopusk get pods -l 'app.kubernetes.io/instance=dopusk,app.kubernetes.io/component in (api,worker)'
   ```

   Дождитесь удаления всех старых подов, в том числе завершающихся. В остальных установках приостановите запись на время снятия копии для отката. Зафиксируйте задания в очереди и, если применимо, наблюдаемые уровни членства GitLab. Перед миграцией сделайте итоговую резервную копию PostgreSQL и проверьте её восстановление.
4. **Проверьте условие миграции 014.** Повторите запрос к базе после остановки записи. Он должен вернуть ноль строк. Каждая найденная строка указывает на выдачу с несколькими открытыми позициями заявок. Разберите эти заявки и связанные задания очереди до продолжения.

   ```sql
   SELECT grant_id, count(*)
   FROM request_item
   WHERE grant_id IS NOT NULL AND status IN ('pending', 'approved')
   GROUP BY grant_id
   HAVING count(*) > 1;
   ```

5. **Обновите установку.** Выполните `helm upgrade dopusk oci://ghcr.io/nottoad/charts/dopusk --version 2026.12.4 --namespace dopusk -f values.yaml` или вручную синхронизируйте ревизию 2026.12.4 в Argo CD после остановки старых Deployment. Убедитесь, что Job `migrate` завершён до запуска новых процессов. При сбое оставьте старые процессы с GitLab остановленными, пока проверяете Job и выбираете между повтором и восстановлением.
6. **Проверьте установку перед возобновлением работы.** Проверьте раскатку Deployment, `GET /readyz` у `api` и `GET /healthz` у `worker` (оба возвращают `200`). Проверьте вход существующего пользователя. Из среды оператора с доступом к PostgreSQL выполните `dopusk audit verify` через CLI 2026.12.4 с конфигурацией `migrate` и учётными данными владельца схемы, на которые указывает `secrets.migrate`. Ожидается код выхода `0`. См. [проверку журнала аудита](./ADMIN.md#проверка-журнала-аудита). Сравните задания `queued` и `failed` с исходным состоянием и проверьте, что очередь обрабатывается и возвращается к обычному уровню. См. [инструкцию по проверке очереди](../runbooks/connector-failure-queue-backlog.md#2-inspect-the-outbox-queue-and-unrevoked-expired-grants). Проверьте связь с GitLab и Keycloak и обновите их снимки в режиме `observe`. Проверьте прямые и унаследованные уровни GitLab, область управления и защищённые роли. Затем верните обычные потолки сверки, автоматическую синхронизацию и запись.

**Rollback without restore: no.** Остановите `api` и `worker` и восстановите PostgreSQL из итоговой копии перед обновлением. Разверните соответствующие chart и образ 2026.12.3 с `worker.replicas: 0` и `reconcileCeiling: observe`. Проверьте задания в очереди, истёкшие выдачи и изменения в подключённых системах после снятия копии. Затем запустите `worker` в режиме `observe`. Отдельно разберите внешние выдачи, SSH-сертификаты и VPN-пиры. Проверьте пробы и расхождения перед возвратом обычных потолков. Следуйте [инструкции по восстановлению базы](../runbooks/database-restore.md).

### Регулярное обслуживание

- **Ротация секрета**: измените значение в хранилище секретов и перезапустите `api` и `worker`, например через изменение `podAnnotations`: работающие поды сохраняют окружение, с которым стартовали. С `secrets.create` изменённый `stringData` перезапускает их сам при обновлении. Запишите новый день истечения в `secretExpiresAt`.
- **Резервные копии**: обязательны ежедневные копии базы и проверенное восстановление; см. [runbooks](../runbooks/index.md#requirements).
- **Восстановление из копии**: следуйте [database-restore.md](../runbooks/database-restore.md).

[//]: # (dopusk-en-source: 402e6f7c455bb3eec1ccc09080557f859bdaf6c212a88cc6f4b7e4965e92a54f)
