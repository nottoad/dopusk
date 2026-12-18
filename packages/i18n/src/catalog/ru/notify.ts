export const notify = {
  // Уведомления в канал (docs/WRITING.md, разделы 3.3 и 4.2)
  "notify.term.perpetual": "бессрочно",
  "notify.term.until": "до\u00a0{date}",

  "notify.link.openRequest": "Открыть заявку",
  "notify.link.openMyAccess": "Открыть мои доступы",
  "notify.link.openDrift": "Открыть расхождение",
  "notify.link.openReconciliation": "Открыть сверку",
  "notify.link.openPerson": "Открыть карточку сотрудника",
  "notify.link.openCatalog": "Открыть каталог",
  "notify.link.openUsers": "Открыть пользователей",
  "notify.link.openSettings": "Открыть настройки",
  "notify.link.openSystems": "Открыть системы",
  "notify.link.openSecretRunbook": "Открыть инструкцию",

  "notify.request.awaiting_approval.title": "Заявка ждёт согласования: {resource}",
  "notify.request.awaiting_approval.body":
    "Автор: {person}, срок: {term}. Шаг {step}\u00a0из\u00a0{total}.",

  "notify.item.approved.title": "Позиция согласована: {resource}",
  "notify.item.approved.body": "Согласующий: {person}, {date}. Выдача запустится автоматически.",

  "notify.item.rejected.title": "Позиция отклонена: {resource}",
  "notify.item.rejected.body": "Согласующий: {person}, {date}. Комментарий: «{comment}».",

  "notify.grant.active.title": "Доступ выдан: {resource}",
  "notify.grant.active.body":
    "Получатель: {person}, срок: {term}. Проверьте в\u00a0«Моих доступах».",

  "notify.grant.level_change_failed.title": "Не\u00a0удалось изменить уровень доступа: {resource}",
  "notify.grant.level_change_failed.body": "Уровень доступа остался прежним. {reason}.",
  "notify.item.cancelled_grant_revoked.title": "Изменение доступа отменено: {resource}",
  "notify.item.cancelled_grant_revoked.body": "{reason}.",
  "notify.grant.failed.title": "Доступ не\u00a0выдан: {resource}",
  "notify.grant.failed.body": "Получатель: {person}, {date}: {reason}. {action}.",

  "notify.revoke.failed.title": "Доступ не\u00a0отозван: {resource}",
  "notify.revoke.failed.body": "Держатель: {person}, {date}: {reason}. {action}.",

  "notify.grant.expiry_reminder.title": "Срок доступа истекает через {days}: {resource}",
  "notify.grant.expiry_reminder.body":
    "Держатель: {person}, дата окончания\u00a0— {date}. Продлите доступ, если он нужен.",

  "notify.grant.revoked.title": "Доступ отозван: {resource}",
  "notify.grant.revoked.body":
    "Держатель: {person}, {date}: {reason}. Подайте новую заявку, если доступ снова нужен.",

  "notify.request.auto_cancelled.title": "Заявка отменена: №\u00a0{request}",
  "notify.request.auto_cancelled.body": "Автор: {person}, {date}: {reason}. {action}.",

  "notify.offboarding.completed.title": "Сотрудник отключён: {person}",
  "notify.offboarding.completed.body":
    "Завершено {date}: отозвано доступов: {revokedCount}, с\u00a0ошибкой: {failedCount}.",

  "notify.drift.detected.title": "Найдены расхождения: {system}",
  "notify.drift.detected.body":
    "Прогон {date}: лишних прав: {extraCount}, отсутствующих: {missingCount}, расхождений в\u00a0настройках групп: {objectCount}, учётных записей: {accountCount}. Проверьте в\u00a0разделе «Сверка».",

  "notify.drift.extra_removed.title": "Лишнее право снято: {resource}",
  "notify.drift.extra_removed.body":
    "Сверка {date} сняла лишнее право у\u00a0{person} в\u00a0системе {system}.",

  "notify.drift.regrant_failed.title": "Доступ не\u00a0выдан: {resource}",
  "notify.drift.regrant_failed.body":
    "Сверка {date}: {reason} ({system}). Доступ остаётся действующим, автоповтора нет. {action}.",

  "notify.drift.account_enabled.title": "Учётная запись включена: {person}",
  "notify.drift.account_enabled.body":
    "Сверка {date} включила учётную запись в\u00a0системе {system}.",

  "notify.drift.account_disabled.title": "Учётная запись отключена: {person}",
  "notify.drift.account_disabled.body":
    "Сверка {date} отключила учётную запись в\u00a0системе {system}.",

  "notify.drift.account_failed.title": "Состояние учётной записи не\u00a0изменено: {person}",
  "notify.drift.account_failed.body":
    "Сверка {date}: {reason} ({system}). Автоповтора нет. {action}.",

  "notify.secret.expiring.title": "Срок секрета истекает через {days}: {system}",
  "notify.secret.expiring.body":
    "Секрет {credentialName} действует до\u00a0{date}. Обновите его до\u00a0истечения срока.",

  "notify.secret.rejected.title": "Секрет не\u00a0принят: {system}",
  "notify.secret.rejected.body":
    "Система {system} отклонила {credentialName} {date}. Обновите секрет и\u00a0повторите.",

  "notify.vpn.device_created.title": "Создано устройство VPN: {resource}",
  "notify.database_password.issued.title": "Выдан пароль базы данных: {system}",
  "notify.database_password.issued.body":
    "Для {username} выдан пароль: {date}. Если вы\u00a0его не\u00a0заказывали, обратитесь к\u00a0администратору.",
  "notify.vpn.device_created.body":
    "Устройство «{deviceName}» добавлено {date}. Если вы его не\u00a0узнаёте, отзовите его в\u00a0разделе «Мои доступы».",

  "notify.vpn.profile_failed.title": "Профиль VPN не\u00a0отправлен: {resource}",
  "notify.vpn.profile_failed.body": "Письмо не\u00a0доставлено {date}: {reason}. {action}.",

  "notify.role.granted.title": "Назначен администратор: {person}",
  "notify.role.granted.body":
    "Назначил: {actor}, {date}. Роль бессрочная; проверьте раздел «Пользователи и\u00a0роли».",

  "notify.role.removed.title": "Снята роль администратора: {person}",
  "notify.role.removed.body": "Снял: {actor}, {date}. Проверьте раздел «Пользователи и\u00a0роли».",

  "notify.role.first_admin.title": "Создан первый администратор: {person}",
  "notify.role.first_admin.body":
    "Назначен при запуске {date}. Добавьте второго администратора для согласования привилегированных заявок.",

  "notify.cli.role_changed.title": "Роль изменена через CLI: {person}",
  "notify.cli.role_changed.body":
    "Установлена роль {role}, {date}. Проверьте раздел «Пользователи и\u00a0роли».",

  "notify.cli.person_reactivated.title": "Сотрудник восстановлен через CLI: {person}",
  "notify.cli.person_reactivated.body":
    "Выполнено {date}. Гранты не\u00a0возвращены. dopusk включает отключённые им учётные записи, где это возможно; в\u00a0остальных системах включите их по\u00a0инструкции.",

  "notify.account.linked.title": "Учётная запись привязана к\u00a0сотруднику: {person}",
  "notify.account.linked.body":
    "{actor} привязал учётную запись {account} в\u00a0системе {system}, {date}.",

  "notify.account.failed.title": "Учётная запись не\u00a0создана: {person}",
  "notify.account.failed.body": "Онбординг в\u00a0системе {system}, {date}: {reason}. {action}.",

  "notify.drift.accepted.title": "Расхождение принято: {resource}",
  "notify.drift.accepted.body":
    "{actor} принял лишнее право у\u00a0{person}, {date}. Создан импортированный доступ.",

  "notify.entitlement.apply_failed.title": "Доступ не\u00a0применён: {resource}",
  "notify.entitlement.apply_failed.body": "Система {system}, {date}: {reason}. {action}.",

  "notify.entitlement.roles_changed.title": "Изменены роли группы: {resource}",
  "notify.entitlement.roles_changed.body":
    "{actor} изменил роли в\u00a0системе {system}, {date}. Изменения применяются автоматически.",

  "notify.settings.changed.title": "Настройки изменены: {actor}",
  "notify.settings.changed.body":
    "Правила обновлены {date} (изменений: {count}). Проверьте страницу «Настройки».",

  "notify.request.for_recipient.title": "Для Вас запрошен доступ: {resource}",
  "notify.request.for_recipient.body":
    "Автор: {person}, срок: {term}, {date}. Согласовать заявку не\u00a0сможете ни\u00a0Вы, ни\u00a0автор.",

  "notify.item.cancelled_by_requester.title": "Позиция отменена: {resource}",
  "notify.item.cancelled_by_requester.body":
    "Заявка №\u00a0{request} отменена автором ({person}), {date}.",

  "notify.item.cancelled_retired.title": "Позиция отменена: {resource}",
  "notify.item.cancelled_retired.body":
    "Доступ выведен из\u00a0оборота {date}, новые заявки на\u00a0него не\u00a0принимаются. Заявка №\u00a0{request}: остальные позиции рассматриваются как обычно.",

  "notify.extension.cancelled_retired.title": "Продление отменено: {resource}",
  "notify.extension.cancelled_retired.body":
    "Доступ выведен из\u00a0оборота {date}. Действующий доступ остаётся до\u00a0{expires}, продлить его нельзя.",

  "notify.extension.cancelled_grant_revoked.title": "Продление отменено: {resource}",
  "notify.extension.cancelled_grant_revoked.body":
    "Заявка №\u00a0{request}, {date}: {reason}. {action}.",

  "notify.request.submitted.title": "Заявка подана: №\u00a0{request}",
  "notify.request.submitted.body":
    "Получатель: {person}, {date}. Доступы: {resources}. О\u00a0решении по\u00a0каждой позиции придёт письмо.",

  "notify.email.footer":
    "Письмо отправлено автоматически: Вы\u00a0участник заявки или держатель доступа в\u00a0dopusk. Отвечать на\u00a0него не\u00a0нужно.",
} as const;
