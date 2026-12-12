---
title: "Публикация сайта dopusk"
description: "Заметки к выпуску, разовая настройка Cloudflare и публикация сайта документации на Mintlify."
---

Порядок выпуска версий описан в [английском руководстве](../RELEASING.md). Перед слиянием pull request, который готовит выпуск, выполните `bun run docs:translations`, чтобы получить отчёт о переводах (`README.ru.md`, `README.zh.md`, `docs/ru/`, `docs/zh/` и будущих зеркалах `docs/<lang>/`), которые отстали от английского оригинала.

## Заметки к выпуску

Добавьте в pull request, который готовит выпуск, файл `docs/releases/<version>.md` и зарегистрируйте его в начале группы **Release Notes** в `docs/docs.json` (от нового к старому). Ориентир по объёму — **300–700 слов** (до ~900 для крупного релиза; для патч-выпуска без шагов обновления достаточно 1–3 пунктов в `## What's new` и 3 строк в `## Upgrade notes`), по 1–3 коротких предложения на пункт. Заметки к выпуску ведутся только на английском.

Файл начинается с YAML frontmatter со строками `title: "dopusk <version>"` и `description: "<одно предложение>"` для сайта документации; workflow **Release** убирает frontmatter перед публикацией в GitHub Releases. Используйте следующую структуру:

```markdown
---
title: "dopusk YYYY.M.MICRO"
description: "One-sentence summary of the main user and operator changes."
---

> [!IMPORTANT]
> *(Необязательно; только при обязательных шагах до обновления или несовместимостях.)* Summary of required action, linking to `#upgrade-notes`.

## What's new

### For users and resource owners
- **Feature name:** What users or owners can now do and why it helps. [Guide](../USER.md#...)

### For administrators and operators
- **Feature or connector change:** Operational capability and constraints in plain language. [Guide](../ADMIN.md#...)

## Upgrade notes

> [!WARNING]
> *(Необязательно; только при реальных операционных рисках или непроверенном поведении в облаке.)*

### Before upgrading
*(Необязательно; только реальные действия до обновления, удалённые ключи или несовместимости. Не повторяйте `What's new` и не перечисляйте таблицы миграций.)*

### New options and defaults
*(Необязательно; новые ключи конфигурации, Helm или настроек администратора со значениями по умолчанию.)*

### API changes
*(Необязательно; 1–2 строки о несовместимых изменениях контракта и краткая сводка новых маршрутов и событий аудита со ссылкой на [API reference](../API.md). Не переписывайте поля каждого DTO.)*

### Migrations and rollback
- **Migrations:** `037`–`041` *(или `none`)*
- **Rollback without restore:** `no` *(или `yes` по правилу ниже)*
- **Procedure:** Follow the [upgrade guide](../INSTALL.md#upgrade) and [database restore runbook](../runbooks/database-restore.md) *(и 1–3 уникальных шага этого выпуска, если они есть; общий порядок не копировать)*.
```

Не включайте в `docs/releases/<version>.md` внутреннюю кухню разработки (`Documentation and maintenance`, правки тестов, линтера, демо-моков, имена тест-фикстур) и внутренние детали БД (перечни таблиц и столбцов, имена индексов, check-ограничений и режимы блокировок) — для них есть свёрнутый список **All changes since vX**. Правки документации упоминайте только при выходе нового перевода или крупного руководства, а миграции — диапазоном номеров и указанием, блокирует/перезаписывает ли миграция данные или останавливается при конфликте.

Используйте относительные ссылки `.md` от `docs/releases/` (`../ADMIN.md#...`, `../INSTALL.md#upgrade`, `../API.md`, `../runbooks/database-restore.md`) и обратные кавычки для файлов репозитория вне `docs/`. Ссылки `github.com/nottoad/dopusk` с `blob/` или `tree/` в заметках запрещены (`scripts/release/body.ts` переписывает относительные `.md`-ссылки в `https://docs.dopusk.dev/...` при сборке GitHub Release). Полный пример см. в [заметках для 2026.12.11](../releases/2026.12.11.md).

Задача **Plan the release** читает файл из коммита выпуска. Она указывает путь к файлу в сообщении об ошибке и останавливается до одобрения и публикации, если отсутствует файл, отсутствует обязательный заголовок `## What's new` или `## Upgrade notes`, найдена ссылка `github.com/nottoad/dopusk/(blob|tree)/`, в конце открыт блок Markdown или HTML, не закрыт frontmatter либо теги `<details>` несбалансированы.

На странице GitHub Release последовательно публикуются: написанные разделы `## What's new` и `## Upgrade notes` со ссылками на `https://docs.dopusk.dev/...`, **Artifacts** с образом, чартом, бинарными файлами VPN-агента, дайджестами и командами проверки, свёрнутый список коммитов **All changes since vX** и ссылка **Full changelog** на сравнение с предыдущим выпуском. Первый выпуск заканчивается строкой «First public release.»

Сводка **Plan the release** показывает страницу выпуска. Вместо дайджеста чарта в списке артефактов и команде проверки указано `pending`, пока Helm не опубликует чарт после одобрения.

**Container Image** собирает и проверяет бинарные файлы VPN-агента для обеих архитектур Linux, а **Plan the release** сохраняет проверенные файлы и заметки семь дней. После одобрения workflow проверяет файлы и их происхождение, загружает три файла в черновик выпуска, сверяет их и только затем публикует выпуск. При сбое после создания тега используйте **Re-run failed jobs** в течение семи дней: черновик того же запуска продолжает работу с сохранёнными файлами, совпавшие файлы используются повторно, пустые записи `starter` после сбоя загрузки удаляются и загружаются заново, а отличающиеся или неожиданные останавливают публикацию.

## Разовая настройка Cloudflare

1. В аккаунте Cloudflare с активной зоной `dopusk.dev` откройте **Manage account → Account API tokens → Create Token**. Создайте отдельный токен сайта с правом **Account → Workers Scripts → Edit** для этого аккаунта. См. [документацию по токенам](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/).
2. До слияния изменений workflow откройте **GitHub → Settings → Environments → cloudflare**. В разделе **Deployment branches and tags** выберите **Selected branches and tags** и добавьте правило для ветки `main` и отдельное правило для тегов `v*`. Сохраните токен сайта в секрете окружения `CLOUDFLARE_SITE_API_TOKEN` и сохраните действующий `CLOUDFLARE_ACCOUNT_ID` того же аккаунта. Приёмник телеметрии использует отдельный токен в этом окружении.
3. Когда workflow появится в `main`, запустите **Actions → Site → Run workflow** из `main` и проверьте, что задача **Deploy site to Cloudflare** прошла. Первый [`wrangler deploy`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deploy) создаст Worker `dopusk-site`.
4. Оставьте GitHub Pages включённым на время переноса. В Cloudflare в разделе **DNS → Records** запишите тип, имя, значение, TTL и режим проксирования записей GitHub Pages для `dopusk.dev`, затем удалите эти записи. Откройте **Workers & Pages → dopusk-site → Settings → Domains & Routes → Add → Custom Domain**, введите `dopusk.dev` и нажмите **Add Custom Domain**. Cloudflare создаст запись DNS и выпустит сертификат. См. [документацию по Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
5. Проверьте, что по HTTPS пути `/`, `/ru/` и `/demo/` на `dopusk.dev` возвращают HTTP 200, а неизвестный путь возвращает HTTP 404 со страницей ошибки сайта. Если перенос не удался, отвяжите Custom Domain от Worker, восстановите сохранённые записи DNS и проверьте, что GitHub Pages снова обслуживает `dopusk.dev` по HTTPS.
6. После проверки откройте **GitHub → Settings → Pages** и в меню рядом с **Your site is live at** выберите **Unpublish site**. См. [документацию GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/unpublishing-a-github-pages-site).

## Сайт документации (docs.dopusk.dev)

Документация на `https://docs.dopusk.dev` собирается через Mintlify напрямую из каталога `docs/` по конфигурации `docs/docs.json`: английская версия по корневым путям, русская под `/ru/`, упрощённый китайский под `/zh/` и японская под `/ja/`, с поиском и боковой навигацией, без копирования Markdown-файлов.

### Проверка в pull request

На текущем тарифе Mintlify у pull request нет превью, поэтому статус **Mintlify Deployment** в pull request остаётся **skipped**. Вместо превью задача **docs** workflow **CI** запускает `mint validate` в `docs/` с зафиксированной версией Mintlify CLI ([docs/STACK.md](../STACK.md)), когда pull request меняет `docs/` или `ci.yml`. Обязательная проверка **Check, typecheck, and test** падает, если команда падает, поэтому страница, которая не собирается, обнаруживается до слияния. Команда проверяет содержание, навигацию и конфигурацию, но не ссылки: ссылки проверяются после выкладки.

### Выкладка

Push в `main`, который меняет `docs/`, публикует сайт из `main`, поэтому `docs.dopusk.dev` показывает ветку, включая ещё не выпущенные изменения. Эту выкладку делает приложение Mintlify GitHub App, оно же задаёт имя её окружения в GitHub — `staging - docs`. Имя ставит приложение, и слово «staging» не делает выкладку промежуточной: это продакшен-выкладка документации, без шага одобрения. В GitHub у выкладки статус **success**, когда сайт опубликован.

После выкладки проверьте сайт:

- Стартовые страницы четырёх языков отвечают HTTP 200: `/`, `/ru`, `/zh` и `/ja`.
- Поиск находит страницу, например ту, которую изменила выкладка.
- Ссылки на изменённых страницах открываются.

### Разовая настройка Mintlify и DNS (maintainer-only)

1. **Подключите Mintlify GitHub App.** Установите приложение Mintlify GitHub App на репозиторий `Nottoad/dopusk` один раз.
2. **Укажите подкаталог репозитория.** В Mintlify Dashboard → **Git Settings** включите режим подкаталога (`docs.json` в подкаталоге), задайте путь `/docs` (без завершающего слэша) и единственную ветку публикации `main` (репозиторий подключается к проекту Mintlify один раз и отслеживает одну ветку).
3. **Настройте домен `docs.dopusk.dev`.** В Mintlify Dashboard → **Settings → Custom Domain** добавьте `docs.dopusk.dev`. В Cloudflare → **DNS → Records** для зоны `dopusk.dev` добавьте проверочные `TXT`-записи из Mintlify (`_acme-challenge` / `_cf-custom-hostname`), а после их подтверждения создайте запись `CNAME` с именем `docs` на `cname.mintlify.builders` в режиме **DNS only** (без Cloudflare Proxy), чтобы проксирование и `Always Use HTTPS` не блокировали выпуск TLS-сертификата.
4. **Версионирование по релизным тегам.** Не копируйте Markdown в отдельные каталоги версий внутри `docs/` и не привязывайте ветки `release/YYYY.M` в **Git Settings** Mintlify (репозиторий `Nottoad/dopusk` подключается только один раз к ветке `main`, а ветки `release/YYYY.M` создаются исключительно для бэкпортов в прошлые серии и не создаются при обычных выпусках `vYYYY.M.MICRO`). Если позже понадобится переключатель версий по релизным тегам `vYYYY.M.MICRO`, в Mintlify он настраивается через `navigation.versions` в `docs.json` (или отдельным автоматическим контуром публикации из релизных тегов без дублирования Markdown в исходном дереве `docs/`).

[//]: # (dopusk-en-source: 4aa2cc53695a7a8c7974dcc3e9ba9beca43550dc7d9a029ebd906ca1f2ae07a0)
