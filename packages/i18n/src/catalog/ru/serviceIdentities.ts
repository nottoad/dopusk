export const serviceIdentities = {
  // Служебные идентичности и ключи агентов
  "serviceIdentities.title": "Мои служебные идентичности",
  "serviceIdentities.lead":
    "Нечеловеческие идентичности, которыми Вы владеете для конвейеров, ботов и\u00a0скриптов. Доступ для них запрашивается и\u00a0согласуется как обычно.",
  "serviceIdentities.leadDisabled":
    "Создание новых служебных идентичностей выключено в\u00a0настройках. Существующие можно просматривать и\u00a0выводить из\u00a0работы.",
  "serviceIdentities.summary.unit": "активных",
  "serviceIdentities.summary.active": "активные",
  "serviceIdentities.summary.retired": "выведены",
  "serviceIdentities.createAction": "Создать идентичность",
  "serviceIdentities.colIdentity": "Идентичность",
  "serviceIdentities.colLogin": "Логин",
  "serviceIdentities.colPurpose": "Назначение",
  "serviceIdentities.colStatus": "Статус",
  "serviceIdentities.colActions": "Действия",
  "serviceIdentities.statusActive": "Активна",
  "serviceIdentities.statusRetired": "Выведена",
  "serviceIdentities.emptyTitle": "Служебных идентичностей пока нет",
  "serviceIdentities.emptyBody":
    "Создайте служебную идентичность, чтобы запрашивать доступ для задачи CI, бота или скрипта.",
  "serviceIdentities.emptyDisabledBody":
    "Создание служебных идентичностей выключено в\u00a0настройках.",
  "serviceIdentities.footerCount": "Показано идентичностей: {count}",
  "serviceIdentities.footerNote":
    "Выведенные из\u00a0работы идентичности остаются видны для истории.",
  "serviceIdentities.disabledTitle": "Служебные идентичности выключены",
  "serviceIdentities.disabledBody":
    "Администратор может включить служебные идентичности в\u00a0настройках.",

  "serviceIdentities.create.title": "Создать служебную идентичность",
  "serviceIdentities.create.description":
    "Новая идентичность создаётся без доступов. Запросите их в\u00a0каталоге.",
  "serviceIdentities.create.nameLabel": "Имя",
  "serviceIdentities.create.namePlaceholder": "Бот релизного конвейера",
  "serviceIdentities.create.loginLabel": "Логин",
  "serviceIdentities.create.loginPlaceholder": "svc-release-bot",
  "serviceIdentities.create.loginHint":
    "Латинские буквы, цифры, точки, подчёркивания и\u00a0дефисы. Логин должен быть уникальным.",
  "serviceIdentities.create.purposeLabel": "Назначение",
  "serviceIdentities.create.purposePlaceholder": "Выкладка релизных артефактов из\u00a0CI",
  "serviceIdentities.create.purposeHint":
    "Опишите, что использует эту идентичность и\u00a0зачем (до\u00a0500\u00a0символов).",
  "serviceIdentities.create.nameRequired": "Введите имя",
  "serviceIdentities.create.loginRequired": "Введите логин",
  "serviceIdentities.create.loginInvalid":
    "Используйте только латинские буквы, цифры, точки, подчёркивания и\u00a0дефисы",
  "serviceIdentities.create.purposeRequired": "Укажите назначение",
  "serviceIdentities.create.confirm": "Создать",
  "serviceIdentities.create.busy": "Создаём…",
  "serviceIdentities.create.toast": "Служебная идентичность создана\u00a0· {name}",

  "serviceIdentities.retire.action": "Вывести из\u00a0работы",
  "serviceIdentities.retire.title": "Вывести {name} из\u00a0работы?",
  "serviceIdentities.retire.description":
    "Идентичность будет отключена, а\u00a0все её действующие доступы отозваны.",
  "serviceIdentities.retire.justificationLabel": "Причина (необязательно)",
  "serviceIdentities.retire.justificationPlaceholder": "Конвейер заменён другим процессом",
  "serviceIdentities.retire.confirm": "Вывести из\u00a0работы",
  "serviceIdentities.retire.busy": "Выводим…",
  "serviceIdentities.retire.toast": "Идентичность выведена из\u00a0работы\u00a0· {name}",

  "serviceIdentities.owner.changeAction": "Сменить владельца",
  "serviceIdentities.owner.assignAction": "Назначить владельца",
  "serviceIdentities.owner.title": "Сменить владельца {name}",
  "serviceIdentities.owner.assignTitle": "Назначить владельца {name}",
  "serviceIdentities.owner.description":
    "Выберите активного сотрудника или гостя, который станет владельцем этой служебной идентичности.",
  "serviceIdentities.owner.searchLabel": "Новый владелец",
  "serviceIdentities.owner.searchPlaceholder": "Имя или логин",
  "serviceIdentities.owner.searchHint":
    "Введите от\u00a02\u00a0символов для поиска среди активных сотрудников и\u00a0гостей.",
  "serviceIdentities.owner.searchEmpty": "Подходящие люди не\u00a0найдены.",
  "serviceIdentities.owner.selected": "Выбранный владелец",
  "serviceIdentities.owner.required": "Выберите нового владельца",
  "serviceIdentities.owner.confirm": "Сохранить владельца",
  "serviceIdentities.owner.busy": "Сохраняем…",
  "serviceIdentities.owner.toast": "Владелец обновлён\u00a0· {name}",

  "serviceIdentities.agents.title": "Ключи агентов",
  "serviceIdentities.agents.subtitle":
    "Ключи с\u00a0ограниченными правами для MCP-агентов от\u00a0Вашего имени",
  "serviceIdentities.agents.issueAction": "Выпустить ключ",
  "serviceIdentities.agents.disabledNote":
    "Доступ агентов выключен в\u00a0настройках. Существующие ключи не\u00a0работают, но\u00a0их можно отозвать.",
  "serviceIdentities.agents.emptyTitle": "Ключей агентов нет",
  "serviceIdentities.agents.emptyBody":
    "Выпустите ключ, чтобы MCP-агент мог действовать с\u00a0выбранными правами.",
  "serviceIdentities.agents.unlabeled": "Ключ без метки",
  "serviceIdentities.agents.created": "Выпущен: {date}",
  "serviceIdentities.agents.expires": "Истекает: {date}",
  "serviceIdentities.agents.revokedAt": "Отозван: {date}",
  "serviceIdentities.agents.statusActive": "Активен",
  "serviceIdentities.agents.statusExpired": "Истёк",
  "serviceIdentities.agents.statusRevoked": "Отозван",
  "serviceIdentities.agents.revokeAction": "Отозвать",
  "serviceIdentities.agents.revokeConfirmTitle": "Отозвать этот ключ агента?",
  "serviceIdentities.agents.revokeConfirmBody":
    "Агент с\u00a0ключом «{label}» сразу потеряет доступ.",
  "serviceIdentities.agents.revokeBusy": "Отзываем…",
  "serviceIdentities.agents.revokedToast": "Ключ агента отозван",
  "serviceIdentities.agents.scope.read": "Чтение доступов и\u00a0каталога (mcp:read)",
  "serviceIdentities.agents.scope.request": "Подача заявок на\u00a0доступ (mcp:request)",
  "serviceIdentities.agents.scope.approve": "Решения по\u00a0обычным заявкам (mcp:approve)",
  "serviceIdentities.agents.scope.drift": "Чтение и\u00a0разбор дрейфа (mcp:drift)",
  "serviceIdentities.agents.scope.offboard":
    "Проверка и\u00a0отключение сотрудников (mcp:offboard)",
  "serviceIdentities.agents.issue.title": "Выпустить ключ агента",
  "serviceIdentities.agents.issue.description":
    "Ключ показывается один раз после выпуска. Храните его в\u00a0тайне.",
  "serviceIdentities.agents.issue.labelField": "Метка (необязательно)",
  "serviceIdentities.agents.issue.labelPlaceholder": "Ассистент в\u00a0IDE",
  "serviceIdentities.agents.issue.labelHint": "До\u00a064\u00a0символов, чтобы отличать этот ключ.",
  "serviceIdentities.agents.issue.scopesLabel": "Права",
  "serviceIdentities.agents.issue.scopesRequired": "Выберите хотя бы одно право",
  "serviceIdentities.agents.issue.ttlLabel": "Срок действия (дней)",
  "serviceIdentities.agents.issue.ttlHint": "От\u00a01\u00a0до\u00a090\u00a0дней.",
  "serviceIdentities.agents.issue.ttlInvalid": "Введите целое число от\u00a01\u00a0до\u00a090",
  "serviceIdentities.agents.issue.confirm": "Выпустить ключ",
  "serviceIdentities.agents.issue.busy": "Выпускаем…",
  "serviceIdentities.agents.reveal.title": "Сохраните ключ агента",
  "serviceIdentities.agents.reveal.warning":
    "Ключ показывается только один раз. Скопируйте его до\u00a0закрытия окна.",
  "serviceIdentities.agents.reveal.copy": "Скопировать ключ",
  "serviceIdentities.agents.reveal.copied": "Скопировано",
  "serviceIdentities.agents.reveal.done": "Готово",

  "serviceIdentities.credentials.title": "Токены доступа",
  "serviceIdentities.credentials.colResource": "Ресурс",
  "serviceIdentities.credentials.colTokenId": "ID токена",
  "serviceIdentities.credentials.colExpires": "Истекает",
  "serviceIdentities.credentials.colStatus": "Статус",
  "serviceIdentities.credentials.statusActive": "Активен",
  "serviceIdentities.credentials.statusRevoked": "Отозван",
  "serviceIdentities.credentials.deliveredAt": "Получен: {date}",
  "serviceIdentities.credentials.notPickedUp": "Ещё не\u00a0забран",
  "serviceIdentities.credentials.issueAction": "Выпустить токен",
  "serviceIdentities.credentials.issue.title": "Выпустить токен доступа",
  "serviceIdentities.credentials.issue.description":
    "Ротация и\u00a0одноразовая выдача токена доступа для ресурса {resource} ({system}).",
  "serviceIdentities.credentials.issue.rotationWarning":
    "Выпуск нового токена сразу отключает прежний токен в\u00a0целевой системе. Сервисы со\u00a0старым токеном перестанут работать немедленно.",
  "serviceIdentities.credentials.issue.unsupportedBrowser":
    "Этот браузер не\u00a0поддерживает запечатанный забор токена (ML-KEM-768). Откройте dopusk в\u00a0актуальном браузере.",
  "serviceIdentities.credentials.issue.confirm": "Выпустить токен",
  "serviceIdentities.credentials.issue.busy": "Выпускаем…",
  "serviceIdentities.credentials.issue.error":
    "Не\u00a0удалось выпустить токен доступа. Повторите попытку.",
  "serviceIdentities.credentials.issue.pickupError":
    "Токен обновлён, но\u00a0запечатанный забор не\u00a0удался или истёк. Выпустите токен заново.",
  "serviceIdentities.credentials.reveal.title": "Сохраните токен доступа",
  "serviceIdentities.credentials.reveal.warning":
    "Токен показывается один раз и\u00a0не\u00a0хранится в\u00a0dopusk. Скопируйте его до\u00a0закрытия окна.",
  "serviceIdentities.credentials.reveal.copy": "Скопировать токен",
  "serviceIdentities.credentials.reveal.copied": "Скопировано",
  "serviceIdentities.credentials.reveal.copiedToast": "Токен скопирован",
  "serviceIdentities.credentials.reveal.done": "Готово",
} as const;
