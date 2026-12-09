---
title: "Ошибочное отключение сотрудника"
description: "Как вернуть сотрудника, которого отключили по ошибке: статус, вход и внешние учётные записи."
---

## Признаки

- Сотрудник отключён по ошибке.
- В его карточке на странице **«Люди»** статус — **«Отключён»** (`person.status = 'disabled'`), **«Вход»** показывает **«Заблокирован»** (`auth_user.banned = true`), привязанные внешние учётные записи помечены как отключённые (`external_account.disabled_at` заполнено), ожидающие заявки отменены, действующие доступы отозваны или находятся в `revoking`.
- В Keycloak ролей, назначенных учётной записи напрямую, больше нет: остались только роль realm по умолчанию и роли из `connection.directRoles.keep`.
- Кнопки отмены в веб-панели нет.

## Порядок действий

### 1. Уточните `login` сотрудника

Откройте **«Люди»** (включите **«Показывать отключённых»**) и скопируйте **логин** сотрудника либо выведите список пользователей из пода `api`:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
```

Если задания офбординга ещё выполняются, дождитесь их завершения (`worker` обрабатывает `disable_account` и отзывы `sync_grant` в первую очередь) и только потом возвращайте сотрудника, чтобы незавершённые задания не столкнулись с задачами включения.

### 2. Верните сотрудника в dopusk через CLI

Выполните `dopusk admin reactivate <login>` в поде `api`:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
```

Команда выполняется в одной транзакции: ставит `person.status` в `active` (`disabled_at = null`), разблокирует `auth_user` (`banned = false`, `ban_reason = null`, `ban_expires = null`), записывает `person.reactivated` и `cli.command` в `audit_event` и ставит задачу `enable_account` на каждую учётную запись, которую отключил dopusk, в системе, где коннектор умеет включать учётные записи (Keycloak, GitLab). В системах без такой возможности отметка `external_account.disabled_at` снимается сразу.

Отозванные доступы и прямые роли, снятые при отключении, не восстанавливаются: доступ вернётся через новые заявки (см. шаг 4).

### 3. Проверьте, что учётные записи включены

`worker` выполняет задачи `enable_account` и включает каждую учётную запись в её системе. Keycloak ставит **Enabled** в `ON`. GitLab разблокирует пользователя, и только из состояния `blocked`. Когда задача выполнена, dopusk снимает `external_account.disabled_at`. Если сотрудника отключили повторно до запуска задачи, задача пропускается, и учётная запись остаётся отключённой.

1. Дождитесь статуса `done` у задач `enable_account` сотрудника. Попросите сотрудника проверить вход через SSO (отключение завершило его активные сессии).

   ```sql
   SELECT t.system_id, t.status, t.attempts, t.last_error
   FROM outbox_task t
   WHERE t.operation = 'enable_account' AND t.person_id = <person id>;
   ```

2. Если задача завершилась ошибкой, прочитайте её `last_error` (очередь описана в инструкции [Connector failure and job queue growth](../../runbooks/connector-failure-queue-backlog.md), англ.). Защищённую учётную запись dopusk не меняет: разберитесь с ней в самой системе. Пользователя GitLab, заблокированного через LDAP (`account_ldap_blocked`) или забаненного (`account_banned`), dopusk не разблокирует: исправьте это в GitLab. После исправления снова выполните `dopusk admin reactivate <login>`: команда поставит задачи на учётные записи, которые всё ещё помечены как отключённые.
3. **Tailscale**. dopusk не может вернуть пользователя: в консоли администратора на странице **Users** найдите приостановленную учётную запись и выберите **Restore user**. Проверьте существующие устройства и учётные данные сотрудника. Восстановление может снова сделать действительными неистёкшие API-токены и ключи авторизации. Перевыпустите учётные данные, которые должны остаться отозванными. См. [Restoring users](https://tailscale.com/docs/features/sharing/how-to/remove-team-members#restoring-users).
4. **Headscale**. dopusk не может вернуть пользователя: снова разрешите вход у провайдера идентификации, если он был заблокирован, затем попросите сотрудника заново авторизовать его устройства. Создавайте новые ключи предварительной авторизации только при необходимости. Запись пользователя Headscale сохраняется, а истёкшие ключи предварительной авторизации остаются истёкшими.

### 4. Верните нужные доступы новыми заявками

1. Убедитесь, что сотрудник входит в dopusk и отображается как действующий на странице **«Люди»**.
2. Подайте новые заявки в **«Каталоге»** (сам сотрудник или через заявку за него) на нужные позиции доступа.
3. Владельцы или администраторы согласовывают новые заявки, после чего `worker` выдаёт членства с новыми записями `access_grant` и `audit_event`.

## Ожидаемый результат

- `dopusk admin reactivate <login>` выводит `Reactivated <login> (status: disabled -> active, user unblocked: true, accounts re-enabled: <N>)`, где `<N>` — число обработанных отключённых учётных записей, включая поставленные в очередь задачи.
- Сотрудник входит в dopusk и пользуется восстановленными целевыми системами в рамках своих текущих прав.
- Новые заявки согласованы и выданы, карточка сотрудника показывает действующий статус и действующие доступы.

## Прямые роли, снятые в Keycloak

При отключении снимаются все роли, назначенные учётной записи сотрудника в Keycloak напрямую, realm и клиентов, кроме роли realm по умолчанию и ролей из `connection.directRoles.keep`. Возвращение сотрудника их не восстанавливает. Прямые роли dopusk не выдаёт: доступ, который приложение получало через такую роль, нужно запросить через позицию каталога. Роли записываются как `realm:<имя>` и `client:<клиент>:<имя>`.

Перечень снятых ролей хранится в трёх местах:

1. **Шаг отключения.** Откройте `/people/<id>?tab=offboarding`: шаг каждой учётной записи Keycloak показывает, сколько прямых ролей снято, и перечисляет роли, которые не удалось снять, с причиной.
2. **Журнал аудита.** Каждый шаг учётной записи записывает одно событие `connector.service_account` для `external_account` с `details.operation = 'disable_account'`, `details.removedDirectRoles` и, если какие-то роли остались, `details.remainingDirectRoles`:

   ```sql
   SELECT a.occurred_at,
          a.details ->> 'systemCode' AS system,
          a.details -> 'removedDirectRoles' AS removed_direct_roles,
          a.details -> 'remainingDirectRoles' AS remaining_direct_roles
   FROM audit_event a
   WHERE a.action = 'connector.service_account'
     AND a.object_type = 'external_account'
     AND a.details ->> 'operation' = 'disable_account'
     AND a.details ->> 'personId' = '<person id>'
   ORDER BY a.id;
   ```

3. **Журнал worker.** Логгер `connector-keycloak` записывает `Removed direct Keycloak roles on offboarding` с `userId` и `removedDirectRoles` при каждом успешном снятии.

Задача, завершившаяся ошибкой, перечисляет роли, снятые до ошибки, тем же способом в `outbox_task.result`:

```sql
SELECT t.id, t.status, t.finished_at, t.result -> 'removedDirectRoles' AS removed_direct_roles
FROM outbox_task t
WHERE t.operation = 'disable_account'
  AND t.person_id = <person id>
  AND t.result -> 'removedDirectRoles' IS NOT NULL
ORDER BY t.id;
```

Чтобы вернуть роль, которая должна оставаться назначенной напрямую, назначьте её в Keycloak и добавьте в `connection.directRoles.keep`, чтобы следующее отключение её не тронуло.

[//]: # (dopusk-en-source: 982a365488f14b0c48f6de7e08f224da9c249ae6319ba95321b6672f3813c7ed)
