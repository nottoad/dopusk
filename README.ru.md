[English](README.md) | Русский | [简体中文](README.zh.md) | [日本語](README.ja.md)

<div align="center">

<img alt="dopusk" src="docs/design/logo/wordmark.svg#gh-light-mode-only" width="190">
<img alt="dopusk" src="docs/design/logo/wordmark-dark.svg#gh-dark-mode-only" width="190">

**Доступы, которые запрашивают, согласуют, выдают и отзывают вовремя.**

Self-hosted управление жизненным циклом доступов для инженерных команд:
заявка → согласование → автоматическая выдача → истечение срока или продление → отзыв → оффбординг.

<img alt="Жизненный цикл доступа dopusk в виде циферблата: заявка, согласование, выдача, срок, который заканчивается вовремя, сверка" src="docs/screens/readme/dial-ru-light.svg#gh-light-mode-only" width="560">
<img alt="Жизненный цикл доступа dopusk в виде циферблата: заявка, согласование, выдача, срок, который заканчивается вовремя, сверка" src="docs/screens/readme/dial-ru-dark.svg#gh-dark-mode-only" width="560">

[![CI](https://github.com/nottoad/dopusk/actions/workflows/ci.yml/badge.svg)](https://github.com/nottoad/dopusk/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Релиз](https://img.shields.io/github/v/release/Nottoad/dopusk)](https://github.com/nottoad/dopusk/releases)
[![DCO](https://img.shields.io/badge/DCO-required-brightgreen.svg)](https://developercertificate.org/)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg?logo=conventionalcommits&logoColor=white)](https://www.conventionalcommits.org/)
<br>
[![Bun](https://img.shields.io/badge/Bun-1.4-000000.svg?logo=bun&logoColor=white)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178c6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169e1.svg?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![React](https://img.shields.io/badge/React-19-61dafb.svg?logo=react&logoColor=black)](https://react.dev/)

[Возможности](#возможности) · [Коннекторы](#коннекторы) · [Архитектура](#архитектура) · [Быстрый старт](#быстрый-старт) · [Документация](#документация) · [Участие](#участие)

[![Попробовать живое демо](https://img.shields.io/badge/Try_the_live_demo-dopusk.dev%2Fdemo-0969da?style=for-the-badge)](https://dopusk.dev/demo/)
[![Открыть в GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/Nottoad/dopusk?quickstart=1)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens/readme/hero-ru-dark.png">
  <img alt="Веб-панель dopusk: заявка на доступ, ожидающая согласования, каталог доступов и отчёт сверки" src="docs/screens/readme/hero-ru-light.png" width="100%">
</picture>

<sub>Скриншоты на русском в <a href="docs/screens/ru/light/">светлой</a> и <a href="docs/screens/ru/dark/">тёмной</a> темах и на английском в <a href="docs/screens/en/light/">светлой</a> и <a href="docs/screens/en/dark/">тёмной</a> темах. Картинку панели пересобирает <code>bun run screens:readme</code>, циферблат — <code>bun run --cwd apps/site readme-dial</code>.</sub>

</div>

---

## Зачем

В командах из нескольких десятков человек доступы обычно раздают вручную: сообщением в чате, группой в IdP, добавленным участником в проект — и никто не вспоминает их забрать. dopusk хранит один источник правды о том, у кого какой доступ должен быть, до какого срока и кто его согласовал, и приводит целевые системы к этому состоянию через коннекторы.

dopusk никогда не стоит на пути входа в ваши инструменты: если он недоступен, выданные доступы продолжают работать.

## Возможности

- **Главная** — рабочие ресурсы со ссылками из действующих доступов в одном месте, закрепление плиток в браузере и блок **«Что сейчас»** для ожидающих согласований и истекающих сроков.
- **Каталог доступов и заявки** — системы, владельцы, приложения, пакеты доступа, теги, классы согласования, связи покрытия и правила срока; в одну заявку можно добавить несколько позиций или запросить составной пакет одним шагом — для себя или другого человека.
- **Согласование и автоодобрение** — один или два шага без согласования своей заявки, с уведомлениями в почте и мессенджере; опциональное автосогласование первого шага, когда владелец запрашивает свой обычный доступ для другого.
- **Сроки и отзыв** — напоминания о продлении, досрочный отказ и смена уровня; по истечении срока отзыв во внешней системе запускается в эффективном `enforce`, а в `observe` и `off` доступ закрывается локально; онбординг и оффбординг выполняются одной операцией.
- **Сверка расхождений** — dopusk — источник правды; регулярная проверка находит лишние и отсутствующие права, а также настройки групп Keycloak, фиксируя их в `observe` или исправляя в `enforce`.
- **Импорт каталога и участников** — импорт существующих групп, команд и ролей из снимков в черновики каталога и запись текущих участников как действующих доступов без разрыва работы, с переходом от `observe` к `enforce`.
- **Хеш-цепочка аудита** — каждая заявка, решение, выдача и отзыв записываются в журнал аудита в той же транзакции, что и само изменение; роли БД и триггер защищают журнал от изменения, а `dopusk audit verify` проверяет целостность хеш-цепочки.
- **Служебные идентичности и ключи агентов** — создавайте неперсональные идентичности с владельцем для пайплайнов и ботов с обычным согласованием, сроком, выводом из работы и аудитом, а также выпускайте в профиле одноразовые scoped-ключи MCP для агентов.
- **MCP-эндпоинт** — `POST /mcp` на адресе панели, со scoped-токенами для агентов: чтение доступов, заявки, согласование обычных позиций и разбор расхождений с теми же правилами и аудитом ([MCP-эндпоинт](docs/MCP.md)).
- **Вне контура SSO** — если dopusk недоступен, выданные доступы продолжают работать; секреты коннекторов изолированы в `worker` и не попадают в базу данных.

## Коннекторы

Коннекторы идемпотентны и изолированы внутри `worker`, поэтому новые целевые системы добавляются через connector kit без изменения логики заявок, согласования и аудита. Для входа настраивается список провайдеров: Keycloak, Google Workspace или другая система с OIDC, а также GitHub через OAuth ([ADR-0013](docs/adr/0013-oidc-provider-list.md), [ADR-0014](docs/adr/0014-oidc-email-trust-and-linking.md), [Установка](docs/ru/INSTALL.md)). Человек привязывает дополнительный способ входа в профиле; последний способ отвязать нельзя.

- **Keycloak** — группы, роли групп (realm и client), членство, учётные записи, сверка настроек групп и вход по OIDC.
- **GitHub** — членство в командах и опционально напрямую в организации через GitHub App, уровни в командах и импорт в каталог; вход через OAuth для команд, которые живут в GitHub.
- **GitLab** — членство в группах и проектах с уровнем доступа на выдаче и сроком, импорт дерева групп и опциональное управление учётными записями.
- **Kubernetes** — `RoleBinding` в выделенных namespace по настроенной лестнице `ClusterRole` для пользователей OIDC, с ограничением через RBAC и `ValidatingAdmissionPolicy`.
- **Tailscale** — членство в выделенных группах политики tailnet через OAuth, с проверкой ETag и импортом связанных пользователей.
- **Headscale** — членство в выделенных группах политики self-hosted Headscale по API-ключу, с проверкой версий и импортом связанных пользователей.
- **PostgreSQL** — членство в настроенных групповых ролях с беспарольными личными или JIT-учётками; для JIT вход отключается и сессии завершаются после отзыва последнего управляемого доступа. С SAML-федерацией Keycloak dopusk также управляет учётными записями сотрудников в Yandex Cloud для временного доступа к Managed PostgreSQL.
- **SSH-сертификаты** — короткоживущие пользовательские сертификаты OpenSSH, подписанные ключом Ed25519 CA в `worker`, для действующих доступов к группам хостов.
- **WireGuard / AmneziaWG** — управление пирами через отдельный агент на шлюзе: отправка `.conf` и QR-кода по почте или одноразовое получение в браузере, чтобы скачать `.conf` или показать QR-код.
- **Google Workspace** — вход через Google OIDC и прямое членство в выделенных группах Google через Directory API.
- **Sentry** — роль в организации и членство в командах через внутреннюю интеграцию, с приглашением и удалением при оффбординге; self-hosted Sentry 24.10 и новее или sentry.io.
- **Connector kit** — расширяемый интерфейс (`packages/connector-kit`) для добавления других систем.

## Архитектура

Один образ, одна база данных PostgreSQL, одна точка входа `dopusk <command>`:

| Процесс | Ответственность |
|---|---|
| `dopusk api` | HTTP API, вход через OIDC и GitHub, отдача веб-панели |
| `dopusk worker` | очередь заданий, расписания, сверка, уведомления, вызовы коннекторов |
| `dopusk migrate` | миграции, очереди, первый администратор |
| `dopusk admin` | аварийные команды |

```
 browser ──HTTPS──> api ──SQL──> PostgreSQL <──SQL── worker ──> целевые системы (через коннекторы)
                     │                                 └──────> уведомления (почта, мессенджер)
                     └─вход──> IdP, GitHub (только вход)
```

- `api` и `worker` общаются только через базу.
- Только `worker` достаёт до внешних систем и держит секреты коннекторов; база не хранит секретов.
- Изменение состояния, запись аудита и задание пишутся в одной транзакции (transactional outbox на pg-boss).

Подробности: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Технологический стек

| Слой | Выбор |
|---|---|
| Runtime | Bun, TypeScript, Bun workspaces |
| API | Elysia + Eden Treaty, zod |
| Данные | PostgreSQL 18, Kysely, pg-boss |
| Аутентификация | better-auth (OIDC и OAuth GitHub, плагин admin) |
| Веб | React 19, Vite, TanStack Router / Query / Form / Table, Base UI, Tailwind CSS 4 |
| Наблюдаемость | LogTape, OpenTelemetry, метрики Prometheus |
| Доставка | образ контейнера на GHCR, Helm chart, Docker Compose |

Точные версии: [docs/STACK.md](docs/STACK.md).

## Статус

dopusk готов к работе в проде у небольших и средних инженерных команд; одна инсталляция уже работает в проде. Релизы выходят регулярно. Версии в формате CalVer `YYYY.M.MICRO` и заметки к релизам опубликованы в [GitHub Releases](https://github.com/nottoad/dopusk/releases).

- **Обновление.** Релизы можно пропускать: `migrate` применяет все неприменённые миграции базы по порядку. Прочитайте заметки каждого пропущенного релиза и делайте резервную копию базы перед каждым обновлением ([Обновление](docs/ru/INSTALL.md#обновление)).
- **Поддержка.** Исправления, в том числе исправления безопасности, выходят только в последнем релизе.
- **Сопровождение.** Один мейнтейнер проверяет и вливает каждое изменение.

Текущие задачи — в [GitHub Issues](https://github.com/nottoad/dopusk/issues), крупные идеи — в вехе [Later](https://github.com/nottoad/dopusk/milestone/1).

## Быстрый старт

Сначала можно попробовать [живое демо](https://dopusk.dev/demo/) прямо в браузере: панель на вымышленных данных, ничего не нужно устанавливать, и ничего не сохраняется. [Откройте в Codespaces](https://codespaces.new/Nottoad/dopusk?quickstart=1), чтобы запустить последний релиз с демонстрационными данными. Когда откроется панель, пройдите шаги входа и подачи заявки ниже по [перенаправленным адресам](docs/ru/INSTALL.md#попробовать-в-github-codespaces).

Локальный стенд поднимает PostgreSQL, тестовый realm Keycloak, Mailpit, стаб GitLab, `api` и `worker` в Docker Compose. Шаги ниже проведут от клона репозитория до доступа, который dopusk запросил, согласовал и выдал.

**Перед началом**

- Bun 1.4 и Docker с Compose v2 (`docker compose version`); демон Docker запущен.
- Свободные порты на `127.0.0.1` (стенд не публикуется на другие машины): `3000` панель, `8080` Keycloak, `8025` Mailpit, `1025` SMTP, `5432` PostgreSQL, `8089` стаб GitLab, `9464` метрики. Если порт занят, задайте его переменную `DOPUSK_STAND_*_PORT` ([список](deploy/compose/README.md#urls)).
- Браузер, в котором открываются приватные окна.

```sh
git clone https://github.com/nottoad/dopusk.git && cd dopusk
bun install
bun run stand:up     # собирает образ, запускает сервисы, настраивает Keycloak; в конце печатает адреса и тестовые учётные записи
bun run stand:seed   # примерный каталог, владельцы систем и вход для @example.com
```

Первый `stand:up` собирает образ и занимает дольше всего. Запустите и `stand:seed`: до него войти может только администратор.

### Попробуйте: `carol` получает доступ к Dev Team

У каждой тестовой учётной записи пароль `test-user-password`. Выход из dopusk сохраняет сессию Keycloak, а приватные окна одного профиля браузера обычно делят общие cookie, поэтому второе окно снова войдёт как `carol`. Дайте каждой учётной записи свою сессию: другой браузер, отдельный профиль браузера или завершите сессию Keycloak между учётными записями по адресу <http://localhost:8080/realms/dopusk-test/protocol/openid-connect/logout> (подтвердите выход). Адреса ниже используют порты по умолчанию; если вы их переопределили, берите те, что напечатал `stand:up`.

1. В приватном окне первого браузера откройте <http://localhost:3000>, выберите **«Войти через SSO»** и войдите как `carol`.
2. Откройте **«Каталог»**, нажмите **«Запросить»** у *Dev Team*, выберите срок, добавьте обоснование и нажмите **«Отправить заявку»**.
3. Во втором браузере (или профиле) войдите как `alice`, владелец системы. Откройте **«На согласование»** (*«Ждут меня»*) и согласуйте заявку.
4. Вернувшись в окно `carol`, откройте **«Мои доступы»**: *Dev Team* появится как действующий, как только worker его выдаст. Mailpit на <http://localhost:8025> хранит письма, которые dopusk отправил по пути.
5. Откройте консоль Keycloak на <http://localhost:8080/admin/master/console/#/dopusk-test/groups> и войдите как `admin` с паролем `test-bootstrap-admin-password` (администратор Keycloak стенда, а не учётная запись dopusk). В **dev-team** → **Members** теперь есть `carol`, которая в начале была только в `/qa-team`.

Остановите стенд командой `bun run stand:down`; `bun run stand:reset` пересоздаёт его из фикстура. Порты, учётные записи, Mailpit и сдвиг часов: [deploy/compose/README.md](deploy/compose/README.md). Работа с панелью: [Руководство пользователя](docs/ru/USER.md).

Требования: Bun и Docker. О развёртывании — [Установка](docs/ru/INSTALL.md) (Kubernetes, Helm chart), [deploy/compose/minimal/README.md](deploy/compose/minimal/README.md) (Docker Compose на одном хосте) или [deploy/compose/full/README.md](deploy/compose/full/README.md) (весь стек с Keycloak, Mailpit, Prometheus и Grafana на одном хосте: демо, не для продакшена).

## Документация

Полный указатель документации по аудиториям: [docs/index.md](docs/index.md) (англ.) и его карта русских документов [docs/ru/index.md](docs/ru/index.md). Документы без русского перевода ниже помечены «англ.».

**Использование и эксплуатация**

| Документ | Для кого |
|---|---|
| [Руководство пользователя](docs/ru/USER.md) | запрос, продление и согласование доступов; мои доступы; люди |
| [Руководство администратора](docs/ru/ADMIN.md) | роли, настройки, каталог, импорт, drift, ротация секретов |
| [Adoption](docs/ADOPTION.md) (англ.) | блоки `removed` Terraform, импорт и постепенный переход `observe` → `enforce` |
| [Установка](docs/ru/INSTALL.md) | Kubernetes, values Helm chart, секреты, проверка коннекторов; [Docker Compose на одном хосте](deploy/compose/minimal/README.md); [весь стек на одном хосте](deploy/compose/full/README.md) (демо) |
| [Runbooks](docs/runbooks/index.md) (англ.) | сбои, ошибки коннекторов, компрометация учётных данных, восстановление |
| [Локальный стенд](deploy/compose/README.md) (англ.) | стенд в Docker Compose, тестовые учётные записи, сдвиг часов |

**Разработка**

| Документ | Содержание |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) (англ.) | архитектура системы, модель данных, машины состояний, надёжность, коннекторы, риски |
| [adr/](docs/adr/) (англ.) | записи архитектурных решений |
| [API.md](docs/API.md) (англ.) | канонические HTTP-маршруты и конверт ошибок |
| [MCP.md](docs/MCP.md) (англ.) | MCP-эндпоинт `/mcp`, scoped-токены и инструменты |
| [STACK.md](docs/STACK.md) (англ.) | стек и зафиксированные версии |
| [TESTING.md](docs/TESTING.md) (англ.) | политика тестирования и минимальный объём автоматических тестов |
| [UI.md](docs/UI.md) (англ.) | токены веб-панели, поверхности, компоненты, шаблоны страниц, поведение экранов, графика |
| [apps/site/](apps/site/README.md) (англ.) | лендинг `dopusk.dev`: статичные страницы на английском, русском, упрощённом китайском и японском в стилях панели |
| [apps/telemetry/](apps/telemetry/README.md) (англ.) | приёмник отчётов об использовании, хранение данных, локальные тесты и развёртывание |
| [WRITING.md](docs/WRITING.md) (англ.) | правила текстов интерфейса, шаблоны, каталог причин и таблица терминов RU → EN |
| [design/logo/](docs/design/logo/index.md) (англ.) | словесный знак и логотипы dopusk |

**Стенд:** [Быстрый старт](#быстрый-старт) · **Участие:** [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md)

## Участие

Issues и pull requests приветствуются; мейнтейнер проверяет и вливает каждое изменение.
Вопросы и идеи — в [GitHub Discussions](https://github.com/nottoad/dopusk/discussions).
Начните с [CONTRIBUTING.md](CONTRIBUTING.md): правила, локальные проверки, Conventional Commits и
sign-off DCO (`git commit -s`, без CLA). Чтобы поднять рабочее окружение, следуйте [Быстрому старту](#быстрый-старт).
Правила для людей и AI-агентов: [AGENTS.md](AGENTS.md).

Участие регулируется [Кодексом поведения](CODE_OF_CONDUCT.md). Об уязвимостях безопасности
сообщайте приватно через GitHub private vulnerability reporting, как описано в
[SECURITY.md](SECURITY.md); не открывайте по ним публичный issue.

## Лицензия

[Apache License 2.0](LICENSE).

[//]: # (dopusk-en-source: 01c37960c0f731ba3369b99da74ece99fe1bba210de6914f92ec7198cc1a5163)
