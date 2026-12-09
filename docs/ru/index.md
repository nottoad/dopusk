---
title: "dopusk: документация"
description: "Карта документов по аудиториям: пользователи и владельцы ресурсов, администраторы и операторы, разработчики."
---

Карта документов по аудиториям: пользователи и владельцы ресурсов, администраторы и операторы, разработчики. Английская документация — источник правды; руководства для пользователей и администраторов имеют русские версии, остальные документы приведены здесь на английском (помечены «англ.»). Полный английский указатель — [docs/index.md](../index.md); о самом проекте — [README.ru.md](https://github.com/nottoad/dopusk/blob/main/README.ru.md).

---

## Пользователи и владельцы ресурсов

| Документ | Содержание |
|---|---|
| [USER.md](./USER.md) | Вход, язык и тема интерфейса, **«Мои доступы»** (срок, продление, отказ от доступа), запрос доступа, отслеживание и отмена заявок, **«Люди»** и согласование заявок владельцем ресурса |

---

## Администраторы и операторы

| Документ | Содержание |
|---|---|
| [ADMIN.md](./ADMIN.md) | Роли и управление доступом, мастер первой настройки, режимы регистрации, настройки администратора, ведение каталога, импорт, онбординг, оффбординг, сверка и drift, ротация секретов коннекторов, резервные копии |
| [ADOPTION.md](../ADOPTION.md) (англ.) | Граница с infrastructure-as-code (блоки `removed` Terraform) и постепенный переход `import` → `observe` → `enforce` |
| [INSTALL.md](./INSTALL.md) | Установка через Helm и Compose, настройка коннекторов, секреты, уведомления, статистика использования, проверка коннекторов и аварийный CLI |
| [SECURITY-HARDENING.md](./SECURITY-HARDENING.md) | Гибридный TLS 1.3 для PostgreSQL, прокси, Keycloak и SMTP-релея; проверка каждой точки подключения; зависимости от поставщиков |
| [MCP.md](../MCP.md) (англ.) | Транспорты MCP, делегированные учётные данные, инструменты и аудит действий агента |
| [TELEMETRY.md](../TELEMETRY.md) (англ.) | Анонимная статистика использования, поля отчёта, предпросмотр и отключение |
| [Runbooks](../runbooks/index.md) (англ.) | Инциденты, восстановление базы и работы сервиса. [Компрометация учётных данных и центра сертификации SSH](./runbooks/credential-compromise.md) описана по-русски |
| [Локальный стенд](https://github.com/nottoad/dopusk/blob/main/deploy/compose/README.md) (англ.) | Стенд в Docker Compose для локального тестирования, тестовые учётные записи, Mailpit и сдвиг часов; [минимальный compose](https://github.com/nottoad/dopusk/blob/main/deploy/compose/minimal/README.md) на один хост и [полный демо-стек](https://github.com/nottoad/dopusk/blob/main/deploy/compose/full/README.md) |

---

## Разработчикам

| Документ | Содержание |
|---|---|
| [ARCHITECTURE.md](../ARCHITECTURE.md) (англ.) | Процессы, границы доверия, слои пакетов, модель данных, машины состояний, гарантии надёжности, коннекторы, значения по умолчанию для sizing и остаточные риски |
| [adr/](../adr/) (англ.) | [Аутентификация и transactional outbox](../adr/0001-better-auth-and-pg-boss.md), [Служебный клиент Keycloak](../adr/0002-keycloak-service-client.md), [Токен администратора GitLab](../adr/0003-gitlab-admin-token.md), [Целевые базы PostgreSQL](../adr/0004-database-access.md), [Google Workspace](../adr/0005-google-workspace-service-account.md), [GitHub App](../adr/0006-github-app.md), [Kubernetes RBAC](../adr/0007-kubernetes-rbac.md), [Центр сертификации SSH](../adr/0008-ssh-certificate-authority.md), [Модуль VPN и план доставки профилей](../adr/0009-vpn-module.md), [Tailscale и Headscale](../adr/0010-tailscale-connector.md), [Агент VPN-шлюза](../adr/0011-vpn-agent-on-gateway.md), [Статический лендинг на Astro](../adr/0012-static-landing-page.md), [Список провайдеров OIDC](../adr/0013-oidc-provider-list.md), [Доверие почте OIDC и связывание учётных записей входа](../adr/0014-oidc-email-trust-and-linking.md) |
| [API.md](../API.md) (англ.) | Каноническая таблица HTTP-маршрутов, правила доступа, защита от чужих origin и конверт ошибок |
| [STACK.md](../STACK.md) (англ.) | Зафиксированные версии runtime, базы и библиотек и правило «одна задача — одна библиотека» |
| [TESTING.md](../TESTING.md) (англ.) | Каноническая политика «Tests — minimum», уровни тестов, локальные команды проверки и нецели |
| [UI.md](../UI.md) (англ.) | Токены цветов веб-панели, поверхности, типографика, компоненты `@dopusk/ui`, шаблоны страниц, поведение экранов и графика `dopusk-art` |
| [apps/site/](https://github.com/nottoad/dopusk/blob/main/apps/site/README.md) (англ.) | Лендинг `dopusk.dev` на английском, русском, упрощённом китайском и японском: сборка, тексты, стили из `@dopusk/ui` и проверка ссылок |
| [apps/telemetry/](https://github.com/nottoad/dopusk/blob/main/apps/telemetry/README.md) (англ.) | Приёмник отчётов, хранение, локальные тесты и развёртывание |
| [WRITING.md](../WRITING.md) (англ.) | Принципы текстов интерфейса, шаблоны, системный каталог причин и таблица терминов RU → EN |
| [design/logo/](../design/logo/index.md) (англ.) | Словесный знак, SVG-логотипы, иконки приложения и PNG-экспорты |
| [screens/](https://github.com/nottoad/dopusk/tree/main/docs/screens) | Эталонные скриншоты веб-панели, используемые в документации |
| [RELEASING.md](../RELEASING.md) (англ.) | Версии CalVer, workflow **Release**, заметки к выпуску, исправление прошлой серии, публикация сайта, настройка Mintlify (`docs.dopusk.dev`) и проверка выпущенных образа и чарта. [Заметки к выпуску, Cloudflare и Mintlify](./RELEASING.md) описаны по-русски |

Сайт документации `https://docs.dopusk.dev` описан в [`docs/docs.json`](https://github.com/nottoad/dopusk/blob/main/docs/docs.json) (корневой каталог Mintlify — `/docs`, публикация с ветки `main` без копирования Markdown для версий; подключение Mintlify GitHub App и DNS-запись `docs` выполняются мейнтейнером, см. [ru/RELEASING.md](./RELEASING.md#сайт-документации-docs-dopusk-dev)). Рабочий процесс контрибьютора и правила для агентов — в корне репозитория: [CONTRIBUTING.md](https://github.com/nottoad/dopusk/blob/main/CONTRIBUTING.md) и [AGENTS.md](https://github.com/nottoad/dopusk/blob/main/AGENTS.md) (англ.).

[//]: # (dopusk-en-source: 6f0776334f33f3713e4db12a3567a152e153bec92b7b435756080d40fad9cec1)
