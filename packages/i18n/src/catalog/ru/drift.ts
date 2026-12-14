export const drift = {
  // Сверка (/drift)
  "drift.title": "Сверка",
  "drift.lead": "Прогоны сверки и\u00a0расхождения между dopusk и\u00a0целевыми системами.",
  "drift.summary.unit": "открыто",
  "drift.summary.aria": "Сводка открытых расхождений",
  "drift.summary.extra": "лишних",
  "drift.summary.missing": "отсутствующих",
  "drift.summary.object": "настройки группы",
  "drift.summary.account": "учётные записи",
  "drift.summary.directRole": "прямые роли",
  "drift.tabs.aria": "Разделы сверки",
  "drift.tabs.drift": "Расхождения",
  "drift.tabs.closed": "Закрытые",
  "drift.tabs.runs": "Прогоны",

  "drift.banner.globalObserve":
    "Сверка ограничена: все системы\u00a0— в\u00a0наблюдении. Расхождения записываются, автоматического приведения нет. Снять ограничение можно только в\u00a0конфигурации установки.",
  "drift.banner.globalOff":
    "Сверка выключена для всех систем. Расхождения не\u00a0записываются. Снять ограничение можно только в\u00a0конфигурации установки.",

  "drift.systems.title": "Режим по\u00a0системам",
  "drift.systems.subtitle": "потолок для всех доступов системы",
  "drift.systems.empty": "Системы для сверки не\u00a0настроены.",
  "drift.systems.errorTitle": "Не\u00a0удалось загрузить сводку сверки",
  "drift.systems.badgeObserve": "Наблюдение",
  "drift.systems.badgeEnforce": "Авто",
  "drift.systems.badgeOff": "Выкл",
  "drift.systems.footerNote":
    "Наблюдение\u00a0— только запись расхождений; Авто\u00a0— снятие лишнего и\u00a0повторная выдача; Выкл\u00a0— сверка остановлена.",
  "drift.systems.lastRun": "Последний прогон: {time}",
  "drift.systems.noRuns": "Прогонов ещё не\u00a0было",
  "drift.systems.runFailed": "Прогон с\u00a0ошибкой",
  "drift.systems.runRunning": "Идёт прогон",
  "drift.systems.noDrift": "Расхождений нет",
  "drift.systems.openOne": "{count}\u00a0расхождение",
  "drift.systems.openFew": "{count}\u00a0расхождения",
  "drift.systems.openOther": "{count}\u00a0расхождений",
  "drift.systems.defaultRoleCatalogWarning":
    "{system}: роль по\u00a0умолчанию в\u00a0области включает роли каталога ({roles}). Новые пользователи получают их\u00a0мимо dopusk\u00a0— уберите эти роли из\u00a0роли по\u00a0умолчанию в\u00a0{system}.",

  "drift.searchPlaceholder": "Доступ, учётка или сотрудник",
  "drift.searchAria": "Поиск расхождений и\u00a0прогонов",
  "drift.filterAllSystems": "Все системы",
  "drift.filterAllManagement": "Любой режим ведения",
  "drift.filterAllKinds": "Все",
  "drift.filterExtra": "Лишние",
  "drift.filterMissing": "Отсутствующие",
  "drift.filterObject": "Настройки группы",
  "drift.filterAccount": "Учётные записи",
  "drift.filterDirectRole": "Прямые роли",

  "drift.filterGroupDirection": "Направление",
  "drift.filterGroupDiffers": "Что расходится",
  "drift.managedByDopuskShort": "dopusk",
  "drift.managedByLeadsShort": "Руководители",
  "drift.col.access": "Доступ",
  "drift.col.mode": "Режим",
  "drift.col.account": "Учётная запись и\u00a0сотрудник",
  "drift.col.kind": "Вид",
  "drift.col.detected": "Замечено",
  "drift.col.resolution": "Решение",
  "drift.col.actions": "Действия",

  "drift.kind.extra": "лишнее",
  "drift.kind.missing": "отсутствующее",
  "drift.kind.object": "настройки группы",
  "drift.kind.account": "состояние учётной записи",
  "drift.kind.direct_role": "прямые роли",
  "drift.kind.differentLevel": "другой уровень",
  "drift.directRoles.catalog": "Роли каталога: {roles}",
  "drift.directRoles.viaComposite": "Через композит {role}: {catalogRoles}",
  "drift.note.noSuchAccess": "в\u00a0dopusk такого доступа нет",
  "drift.note.accountDisabledInSystem": "Учётная запись отключена в\u00a0{system}",
  "drift.note.accountEnabledOutside": "Учётная запись включена вне\u00a0dopusk",
  "drift.note.accountActionUnsupported":
    "Измените состояние учётной записи в\u00a0{system} вручную",
  "drift.nextRun.enableAccount": "будет включена при следующем прогоне",
  "drift.nextRun.disableAccount": "будет отключена при следующем прогоне",
  "drift.nextRun.account": "будет приведено при следующем прогоне",
  "drift.unlinkedAccount": "Учётка без человека",
  "drift.unlinkedHint": "сначала привяжите к\u00a0сотруднику",
  "drift.accountState.disabledInSource": "Отключена в\u00a0{system}",
  "drift.accountState.disabledByDopusk": "Отключена dopusk",
  "drift.accountState.notInSystem": "Нет в\u00a0системе",
  "drift.observeNoAutoRemove": "В\u00a0режиме наблюдения dopusk сам не\u00a0снимает доступ",
  "drift.ownAccountCaption": "решает другой администратор",
  "drift.status.inProgress": "Выполняется",
  "drift.status.notEnforced": "не\u00a0приведено",
  "drift.fixInCatalog": "Открыть в\u00a0каталоге",
  "drift.resolvedAt": "Закрыто: {time}",

  "drift.resolution.enforced": "приведено",
  "drift.resolution.accepted": "принято",
  "drift.resolution.disappeared": "исчезло само",
  "drift.resolution.accountEnabled": "учётная запись включена",
  "drift.resolution.accountDisabled": "учётная запись отключена",
  "drift.resolution.accountEnforced": "состояние учётной записи приведено",
  "drift.resolution.directRoleRemoved": "прямые роли сняты",

  "drift.action.accept": "Принять",
  "drift.action.enforce": "Привести",
  "drift.action.removeAllAccess": "Снять все доступы ({count})",
  "drift.action.removeAllAccountAccess": "Снять все доступы",
  "drift.action.grantAgain": "Выдать снова",
  "drift.action.enableAccount": "Включить учётку",
  "drift.action.disableAccount": "Отключить учётку",
  "drift.action.link": "Привязать к\u00a0сотруднику",

  "drift.accept.title": "Принять {access} у\u00a0{person}?",
  "drift.accept.description":
    "Право {code} останется в\u00a0{system} для {account}. В\u00a0dopusk появится доступ: происхождение «импорт», срок\u00a0— по\u00a0умолчанию. Расхождение закроется.",
  "drift.accept.confirm": "Принять и\u00a0создать доступ",
  "drift.accept.toast": "Принято: доступ создан",
  "drift.acceptLevel.title": "Принять уровень «{actual}» в\u00a0{access} у\u00a0{person}?",
  "drift.acceptLevel.description":
    "Уровень доступа в\u00a0dopusk изменится с\u00a0«{expected}» на\u00a0«{actual}», как у\u00a0{account} в\u00a0{system}. Расхождение закроется.",
  "drift.acceptLevel.confirm": "Принять уровень",
  "drift.acceptLevel.toast": "Принято: уровень доступа\u00a0— {actual}",

  "drift.enforceExtra.title": "Снять {access} у\u00a0{target}?",
  "drift.enforceExtra.description":
    "У\u00a0{account} в\u00a0{system} будет снято право. В\u00a0dopusk такого доступа нет\u00a0— если он нужен, сотрудник подаст заявку.",
  "drift.enforceExtra.confirm": "Снять право",
  "drift.enforceExtra.toast": "Приведено: {resource}",

  "drift.enforceDirectRole.title": "Снять прямые роли у\u00a0{target}?",
  "drift.enforceDirectRole.description":
    "Прямые роли каталога будут сняты у\u00a0{account} в\u00a0{system}. Исключённые роли и\u00a0роль по\u00a0умолчанию останутся.",
  "drift.enforceDirectRole.confirm": "Снять прямые роли",
  "drift.enforceDirectRole.toast": "Приведено: {target}",

  "drift.enforceAccount.title": "Снять все лишние доступы у\u00a0{account}?",
  "drift.enforceAccount.descriptionOne":
    "У\u00a0{account} в\u00a0{system} будет снят {count} открытый лишний доступ. Привязка к\u00a0сотруднику не\u00a0требуется.",
  "drift.enforceAccount.descriptionFew":
    "У\u00a0{account} в\u00a0{system} будут сняты все {count} открытых лишних доступа. Привязка к\u00a0сотруднику не\u00a0требуется.",
  "drift.enforceAccount.descriptionOther":
    "У\u00a0{account} в\u00a0{system} будут сняты все {count} открытых лишних доступов. Привязка к\u00a0сотруднику не\u00a0требуется.",
  "drift.enforceAccount.toast": "Снятие поставлено в\u00a0очередь для {account} ({count})",

  "drift.removeAccountAccess.title": "Снять все доступы у\u00a0{account}?",
  "drift.removeAccountAccess.description":
    "У\u00a0{account} в\u00a0{system} будут сняты все членства в\u00a0области снимка, включая доступы вне\u00a0каталога. Привязка к\u00a0сотруднику не\u00a0требуется.",
  "drift.removeAccountAccess.confirm": "Снять все доступы",
  "drift.removeAccountAccess.queuedToast":
    "Снятие всех доступов поставлено в\u00a0очередь для {account}",
  "drift.removeAccountAccess.toast": "Все доступы сняты для {account}",

  "drift.enforceMissing.title": "Выдать {access} снова для {target}?",
  "drift.enforceMissing.description": "Право будет выдано повторно в\u00a0{system} для {account}.",
  "drift.enforceMissing.levelNote":
    "{levelText}. Возврат уровня может понизить текущие права в\u00a0{system}.",
  "drift.enforceMissing.confirm": "Выдать снова",
  "drift.enforceMissing.toast": "Выдано заново: {resource}",
  "drift.enforceObject.title": "Привести настройки группы для {access}?",
  "drift.enforceObject.description":
    "dopusk применит роли из\u00a0каталога в\u00a0{system} и\u00a0удалит лишние. Если группы нет, dopusk её создаст.",
  "drift.enforceObject.toast": "Настройки группы применены для {resource}",

  "drift.enforceAccountState.enableTitle": "Включить учётную запись {target}?",
  "drift.enforceAccountState.enableDescription":
    "Учётная запись {account} будет включена в\u00a0{system}.",
  "drift.enforceAccountState.enableToast": "Учётная запись включена: {account}",
  "drift.enforceAccountState.disableTitle": "Отключить учётную запись {target}?",
  "drift.enforceAccountState.disableDescription":
    "Учётная запись {account} будет отключена в\u00a0{system}. Сотрудник уже отключён в\u00a0dopusk.",
  "drift.enforceAccountState.disableToast": "Учётная запись отключена: {account}",

  "drift.link.title": "Привязать учётку {account} к\u00a0сотруднику",
  "drift.link.description":
    "Привязать можно только к\u00a0сотруднику с\u00a0той\u00a0же почтой ({email}).",
  "drift.link.noEmailDescription":
    "У\u00a0этой учётной записи в\u00a0снимке нет почты\u00a0— привязать по\u00a0почте нельзя.",
  "drift.link.fieldLabel": "Сотрудники с\u00a0той\u00a0же почтой",
  "drift.link.noMatchesTitle": "Привязать не\u00a0к\u00a0кому",
  "drift.link.noMatchesBody":
    "Сотрудника с\u00a0почтой {email} в\u00a0dopusk нет. Заведите его через онбординг или исправьте почту учётной записи в\u00a0{system}.",
  "drift.link.noEmailBody":
    "Укажите почту учётной записи в\u00a0{system} и\u00a0обновите снимок либо заведите сотрудника через онбординг.",
  "drift.link.openOnboarding": "Открыть онбординг",
  "drift.link.selectError": "Выберите сотрудника",
  "drift.link.confirm": "Привязать",
  "drift.link.toast": "Учётная запись привязана к\u00a0{person}",

  "drift.runs.colSystem": "Система",
  "drift.runs.colCeiling": "Потолок системы",
  "drift.runs.colChecked": "Проверено",
  "drift.runs.colExtra": "Лишних",
  "drift.runs.colMissing": "Отсутствующих",
  "drift.runs.colObject": "Объекты",
  "drift.runs.colEnforced": "Приведено",
  "drift.runs.colStatus": "Статус",
  "drift.runs.statusDone": "Завершён",
  "drift.runs.statusRunning": "Выполняется",
  "drift.runs.statusFailed": "С\u00a0ошибкой",

  "drift.empty.title": "Расхождений нет",
  "drift.empty.lastRun": "Последний прогон: {time}, проверено систем: {count}.",
  "drift.empty.noRuns": "Завершённых прогонов сверки пока нет.",
  "drift.closedEmpty.title": "Закрытых расхождений нет",
  "drift.closedEmpty.body":
    "Принятые, приведённые и\u00a0исчезнувшие сами расхождения появятся здесь.",
  "drift.runsEmpty.title": "Прогонов пока нет",
  "drift.runsEmpty.body": "Плановые и\u00a0ручные прогоны сверки появятся здесь.",
  "drift.errorTitle": "Не\u00a0удалось загрузить расхождения",
  "drift.runsErrorTitle": "Не\u00a0удалось загрузить прогоны сверки",

  "drift.footerCountOne": "{count}\u00a0строка",
  "drift.footerCountFew": "{count}\u00a0строки",
  "drift.footerCountOther": "{count}\u00a0строк",
  "drift.footerCountMore": "Показано: {count}",
  "drift.footerNotePrefix":
    "Лишнее право: «Принять» оставляет его и\u00a0создаёт доступ с\u00a0пометкой «импорт», «Привести»\u00a0— снимает. Отсутствующее: «Выдать снова» возвращает право. Доступ больше не\u00a0нужен? Отзовите его в\u00a0разделе ",
  "drift.footerPersonLink": "людей",
  "drift.footerOr": " или ",
  "drift.footerCatalogLink": "каталоге",
  "drift.footerNoteMiddle": ". Режим сверки задаётся в\u00a0",
  "drift.footerCatalogAdminLink": "управлении каталогом",
  "drift.footerNoteSuffix": ".",
  "drift.missingHeldBy": "Держат пакеты: {bundles}",
} as const;
