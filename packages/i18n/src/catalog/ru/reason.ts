export const reason = {
  "reason.auth.last_group_owner":
    "Единственный владелец корневой группы: сначала добавьте в GitLab ещё одного владельца",
  "reason.auth.yandex_mdb_iam_subject_missing":
    "У\u00a0держателя нет пригодного ID субъекта IAM: заполните его в\u00a0системе входа и\u00a0обновите её снимок, затем повторите",
  "reason.auth.yandex_mdb_iam_subject_conflict":
    "ID субъекта IAM держателя расходится с\u00a0привязанной учёткой кластера или тот же ID указан у\u00a0другой учётной записи в\u00a0снимке системы входа: проверьте владельца ID субъекта IAM и\u00a0пользователя кластера с\u00a0этим именем, перенесите старую учётную запись, затем повторите",
  "reason.connector.last_group_owner": "единственный владелец корневой группы",
  "reason.connector.last_group_owner.action":
    "Добавьте в GitLab ещё одного владельца и обновите снимок, затем повторите",
  "reason.auth.archive_not_allowed": "Архивировать может автор, получатель или администратор",
  "reason.auth.not_archivable": "Эту заявку нельзя архивировать",
  "reason.approval.no_other_owner": "нет другого владельца ресурса для решения",
  "reason.approval.owner_request_auto_approved": "согласовано автоматически: заявка владельца",
  // Каталог системных причин, раздел 4 (docs/WRITING.md)
  "reason.cancel.author_cancelled": "отменена автором",
  "reason.cancel.retired": "доступ выведен из\u00a0оборота",
  "reason.cancel.auto_cancel_timeout": "нет решения за\u00a0{days}",
  "reason.cancel.auto_cancel_timeout.action": "Подайте заявку снова",
  "reason.cancel.offboarding": "сотрудник отключён",
  "reason.cancel.term_passed": "запрошенный срок уже прошёл",
  "reason.cancel.term_passed.action": "Подайте заявку с\u00a0новым сроком",
  "reason.cancel.already_granted": "доступ уже выдан",
  "reason.cancel.grant_revoked": "доступ уже отозван",
  "reason.cancel.grant_revoked.action": "Запросите доступ заново",
  "reason.cancel.bundle_closed": "заявка на\u00a0пакет закрыта",

  "reason.retire.retired": "доступ выведен из\u00a0оборота",
  "reason.retire.retired.full":
    "Позиция отменена: доступ «{resource}» выведен из\u00a0оборота {date}. Новые заявки на\u00a0него не\u00a0принимаются.",
  "reason.retire.retired.status": "Выведен из\u00a0оборота\u00a0· {date}",
  "reason.retire.retired.cart": "доступ выведен из\u00a0оборота\u00a0· Убрать",

  "reason.hierarchy.no_match": "Ни\u00a0один шаблон не\u00a0подошёл",
  "reason.hierarchy.unknown_role": "Роли нет в\u00a0словаре",
  "reason.hierarchy.has_levels": "Уровни этой позиции задаёт система",
  "reason.hierarchy.no_naming": "Связи по\u00a0названию недоступны",
  "reason.hierarchy.app_and_role_required":
    "Укажите части приложения и\u00a0роли по\u00a0одному разу",
  "reason.hierarchy.part_repeated": "Укажите каждую часть не\u00a0более одного раза",
  "reason.hierarchy.unknown_part": "Используйте только поддерживаемые части",
  "reason.hierarchy.parts_need_separator": "Добавьте разделитель между частями",
  "reason.hierarchy.empty_segment": "Добавьте текст или часть между косыми чертами",
  "reason.hierarchy.invalid_literal": "Удалите управляющие символы из\u00a0шаблона",
  "reason.hierarchy.too_short": "Введите хотя бы три символа",
  "reason.hierarchy.too_long": "Введите не\u00a0больше 64\u00a0символов",
  "reason.hierarchy.too_few": "Добавьте обязательные значения",
  "reason.hierarchy.too_many": "Уберите часть значений",
  "reason.hierarchy.duplicate": "Это значение уже есть в\u00a0списке",
  "reason.hierarchy.invalid_word": "Введите 1–32\u00a0буквы или цифры",
  "reason.hierarchy.unknown_system": "Системы нет в\u00a0конфигурации",

  "reason.revoke.expired": "срок истёк",
  "reason.revoke.manual": "отозван вручную",
  "reason.revoke.given_up": "держатель отказался",
  "reason.revoke.given_up.self": "Вы отказались",
  "reason.revoke.offboarding": "сотрудник отключён",

  "reason.connector.account_missing": "в\u00a0системе нет учётной записи",
  "reason.connector.account_missing.action":
    "Создайте учётную запись или привяжите существующую, затем повторите",
  "reason.connector.group_missing": "в\u00a0системе нет группы",
  "reason.connector.group_missing.action": "Исправьте ресурс в\u00a0каталоге, затем повторите",
  "reason.connector.role_missing": "в\u00a0системе нет роли или клиента",
  "reason.connector.role_missing.action": "Исправьте роли ресурса в\u00a0каталоге, затем повторите",
  "reason.connector.level_not_allowed": "уровень вне допустимого диапазона",
  "reason.connector.level_not_allowed.action":
    "Проверьте диапазон уровней позиции каталога, затем повторите",
  "reason.connector.system_denied": "система отклонила операцию",
  "reason.connector.system_denied.action":
    "Проверьте права служебной учётной записи, затем повторите",
  "reason.connector.protected_account": "учётная запись защищена",
  "reason.connector.unmanaged_access": "доступ также выдан вне dopusk",
  "reason.connector.unmanaged_access.action": "Снимите доступ в\u00a0системе, затем повторите",
  "reason.connector.email_missing": "у\u00a0сотрудника нет почты",
  "reason.connector.email_missing.action": "Укажите почту сотрудника, затем повторите",
  "reason.connector.email_mismatch": "у\u00a0учётной записи с\u00a0этим логином другая почта",
  "reason.connector.email_mismatch.action": "Проверьте логин и\u00a0почту",
  "reason.connector.mail_not_configured": "в\u00a0системе входа не\u00a0настроена почта",
  "reason.connector.mail_not_configured.action": "Настройте отправку почты, затем повторите",
  "reason.connector.account_ldap_blocked": "учётная запись заблокирована через\u00a0LDAP",
  "reason.connector.account_ldap_blocked.action":
    "Разблокируйте её в\u00a0каталоге, затем повторите",
  "reason.connector.account_banned": "учётная запись забанена в\u00a0системе",
  "reason.connector.account_banned.action": "Снимите бан в\u00a0системе, затем повторите",
  "reason.connector.smtp_unavailable": "SMTP-сервер недоступен",
  "reason.connector.smtp_rejected": "SMTP-сервер отклонил письмо",
  "reason.connector.smtp_auth_failed": "SMTP-сервер отклонил учётные данные",
  "reason.connector.smtp_not_configured":
    "отправка через SMTP отключена или настроена с\u00a0ошибкой",
  "reason.connector.recipient_unavailable": "у\u00a0получателя нет действительного адреса почты",
  "reason.connector.vpn_endpoint_unknown": "точка VPN отсутствует или настроена не\u00a0полностью",
  "reason.connector.vpn_address_pool_exhausted": "в\u00a0пуле VPN нет свободных адресов",
  "reason.connector.vpn_device_limit": "достигнут лимит устройств VPN",
  "reason.connector.vpn_key_in_use": "открытый ключ VPN уже используется",
  "reason.connector.vpn_account_unsupported": "учётная запись не\u00a0подходит для OpenVPN",
  "reason.connector.vpn_account_unsupported.action":
    "Укажите учётную запись длиной 1–44\u00a0символа из\u00a0латиницы, цифр, точек, дефисов и\u00a0подчёркиваний, начиная с\u00a0буквы или цифры, и\u00a0повторите",
  "reason.connector.yandex_mdb_connection_budget_exceeded": "исчерпан лимит подключений",
  "reason.connector.yandex_mdb_connection_budget_exceeded.action":
    "Проверьте сумму лимитов подключений пользователей и\u00a0max_connections, освободите резерв или уменьшите connLimit, затем повторите",
  "reason.connector.yandex_mdb_iam_subject_missing": "нет идентификатора IAM",
  "reason.connector.yandex_mdb_iam_subject_missing.action":
    "Заполните ID субъекта IAM человека или, при федерации, включите его учётную запись в\u00a0системе входа, обновите снимок этой системы, затем повторите",
  "reason.connector.yandex_mdb_iam_subject_conflict": "привязка IAM расходится",
  "reason.connector.yandex_mdb_iam_subject_conflict.action":
    "Проверьте владельца ID субъекта IAM и\u00a0пользователя кластера с\u00a0этим именем, перенесите старую учётную запись, затем повторите",
  "reason.connector.yandex_mdb_user_conflict":
    "не\u00a0удалось подтвердить принадлежность пользователя кластера",
  "reason.connector.yandex_mdb_user_conflict.action":
    "Попросите администратора кластера проверить пользователя, затем повторите",
  "reason.connector.yandex_mdb_auth_method_mismatch":
    "у\u00a0пользователя кластера другой способ входа",
  "reason.connector.yandex_mdb_auth_method_mismatch.action":
    "Перенесите человека в\u00a0систему с\u00a0подходящим способом входа",
  "reason.connector.yandex_mdb_user_name_invalid":
    "логин не\u00a0подходит для имени пользователя кластера",
  "reason.connector.yandex_mdb_user_name_invalid.action":
    "Укажите логин длиной до\u00a056\u00a0символов из\u00a0латинских букв, цифр, точек, дефисов, подчёркиваний или @, затем повторите",
  "reason.connector.system_unavailable": "система недоступна",
  "reason.connector.system_unavailable.action": "Повторите позже",
  "reason.connector.ssh_grant_inactive": "выбранный SSH-доступ больше не\u00a0действует",
  "reason.connector.ssh_grant_inactive.action": "Выберите действующий SSH-доступ и\u00a0повторите",
  "reason.connector.ssh_key_unsupported": "открытый SSH-ключ неверен или не\u00a0поддерживается",
  "reason.connector.ssh_key_unsupported.action":
    "Выберите поддерживаемый открытый SSH-ключ и\u00a0повторите",
  "reason.connector.ssh_ca_algorithm_unavailable": "алгоритм подписи SSH CA недоступен",
  "reason.connector.ssh_ca_algorithm_unavailable.action": "Проверьте настройки SSH CA",
  "reason.connector.credential_inactive": "токен доступа больше не\u00a0действует в\u00a0системе",
  "reason.connector.service_credential_exists":
    "у\u00a0этой служебной идентичности уже есть действующий токен доступа в\u00a0системе",
  "reason.connector.owner_changed":
    "владелец служебной идентичности сменился до\u00a0ротации токена",
  "reason.connector.unknown": "причина не\u00a0определена",
  "reason.connector.unknown.action": "Подробности\u00a0— в\u00a0журнале аудита",
  "reason.check.invalidResult": "Не\u00a0удалось прочитать результат проверки связи",
  "reason.check.missingPermissions": "Недостающие права ({details})",
  "reason.checkPermission.authentication": "действующие учётные данные служебной учётной записи",
  "reason.checkPermission.api": "область действия api у токена",
  "reason.checkPermission.admin_mode": "область действия admin_mode у токена",
  "reason.checkPermission.admin": "права администратора у учётной записи токена",
  "reason.checkPermission.realm_view": "просмотр настроек области (realm)",
  "reason.checkPermission.groups_view": "просмотр групп",
  "reason.checkPermission.groups_view_members": "просмотр участников групп",
  "reason.checkPermission.groups_manage_memberships": "управление участниками групп",
  "reason.checkPermission.roles_view": "просмотр ролей",
  "reason.checkPermission.roles_bind": "привязка ролей",
  "reason.checkPermission.clients_view": "просмотр клиентов",
  "reason.checkPermission.delegated_admin":
    "доступ через отдельную учётную запись с пользовательской ролью",
  "reason.checkPermission.users_view": "просмотр пользователей",
  "reason.checkPermission.postgres_create_role":
    "отдельная роль PostgreSQL с CREATEROLE и без SUPERUSER",
  "reason.checkPermission.postgres_signal_backend": "наследуемое членство в pg_signal_backend",
  "reason.checkPermission.postgres_sql_role_management": "управление ролями PostgreSQL через SQL",
  "reason.checkPermission.postgres_group_role":
    "существующие непривилегированные роли с NOLOGIN для всех настроенных групп",
  "reason.checkPermission.postgres_role_admin_option":
    "ADMIN OPTION для всех настроенных групповых ролей PostgreSQL",
  "reason.checkPermission.postgres_role_isolation":
    "INHERIT FALSE и SET FALSE для всех настроенных групповых ролей PostgreSQL",
  "reason.checkPermission.policy_view": "просмотр политики сети",
  "reason.checkPermission.policy_manage": "изменение политики сети",
  "reason.checkPermission.users_manage": "управление пользователями",
  "reason.checkPermission.users_map_roles": "управление ролями пользователей",
  "reason.checkWarning.server_error": "система не обработала запрос",
  "reason.checkWarning.response_forbidden": "система отклонила запрос служебной учётной записи",
  "reason.checkWarning.unexpected_response": "система вернула нестандартный ответ",
  "reason.checkWarning.credentials_rejected":
    "система не приняла учётные данные служебной учётной записи",
  "reason.checkWarning.no_response": "система не отвечает",
  "reason.checkWarning.realm_not_found": "область (realm) не найдена в системе входа",
  "reason.checkWarning.version_unsupported": "версия системы ниже минимально поддерживаемой",
  "reason.checkWarning.fine_grained_permissions_disabled":
    "в системе входа отключены мелкозернистые права администратора",
  "reason.checkWarning.admin_permissions_disabled":
    "для области (realm) не включены права администрирования",
  "reason.checkWarning.delegated_admin_unsafe":
    "укажите учётную запись без прав суперадминистратора",
  "reason.checkWarning.nested_groups": "в некоторых группах есть непрямые участники",
  "reason.checkWarning.permissions_excessive":
    "у служебной учётной записи больше прав, чем требуется",
  "reason.checkWarning.level_roles_missing":
    "в системе отсутствуют некоторые роли из настроенных уровней доступа",
  "reason.checkWarning.postgres_provider_connector_required":
    "для Yandex Managed PostgreSQL требуется коннектор провайдера",
  "reason.checkWarning.postgres_role_writable":
    "у некоторых настроенных ролей PostgreSQL есть права записи в этой базе",
  "reason.checkWarning.policy_read_only": "политика сети доступна только для чтения",
  "reason.checkWarning.policy_externally_managed": "политикой сети управляет внешний инструмент",
  "reason.checkWarning.policy_group_missing":
    "в политике сети отсутствуют некоторые настроенные группы",
  "reason.checkWarning.vpn_endpoint_missing":
    "настроенная точка VPN отсутствует или использует другой протокол",
  "reason.checkWarning.vpn_endpoint_read_only": "точка VPN работает в режиме только чтения",
  "reason.checkWarning.vpn_revocation_dir_missing": "каталог отзыва OpenVPN отсутствует",
  "reason.checkWarning.vpn_management_unavailable": "сокет управления OpenVPN недоступен",
  "reason.checkWarning.vpn_agent_version_mismatch":
    "версия агента VPN-шлюза отличается от поддерживаемых выпусков",
  "reason.checkWarning.token_details_unavailable": "система не отдаёт сведения о токене",

  "reason.drift.extra": "лишнее право",
  "reason.drift.missing": "отсутствующее право",
  "reason.drift.object": "настройки группы",
  "reason.drift.account": "состояние учётной записи",
  "reason.drift.level_differs": "уровень {actual}, ожидается {expected}",
  "reason.drift.roles_differ":
    "Роли отличаются от\u00a0каталога. Отсутствуют: {missing}. Лишние: {extra}.",
  "reason.drift.account_missing": "в\u00a0системе нет учётной записи",
  "reason.drift.group_missing": "в\u00a0системе нет группы",
  "reason.drift.will_remove": "будет снято при следующем прогоне",
  "reason.drift.will_grant": "будет выдано при следующем прогоне",
  "reason.drift.will_restore": "будут восстановлены при следующем прогоне",
  "reason.drift.reconcile_enforced": "снято сверкой",
  "reason.drift.reconcile_regranted": "выдано заново",
  "reason.drift.settings_restored": "настройки группы восстановлены по\u00a0каталогу",
  "reason.drift.level_restored": "уровень возвращён к\u00a0{expected}",
  "reason.drift.accepted": "принято: создан доступ, происхождение\u00a0— импорт",
  "reason.drift.level_accepted": "принято: уровень доступа\u00a0— {level}",
  "reason.drift.disappeared": "исчезло само",

  "reason.auth.person_disabled": "Учётная запись отключена. Обратитесь к\u00a0администратору.",
  "reason.auth.sign_in_blocked": "Вход заблокирован. Обратитесь к\u00a0администратору.",
  "reason.auth.registration_closed":
    "Вход открыт только заведённым сотрудникам. Обратитесь к\u00a0администратору.",
  "reason.auth.domain_not_allowed":
    "Почта не\u00a0из\u00a0разрешённого домена или не\u00a0подтверждена.",
  "reason.auth.account_not_linked":
    "Учётная запись входа не\u00a0привязана к\u00a0профилю. Обратитесь к\u00a0администратору.",
  "reason.auth.membership_required":
    "У\u00a0учётной записи входа нет нужного членства. Обратитесь к\u00a0администратору.",
  "reason.auth.login_link_invalid":
    "Эта ссылка для входа устарела или уже использована. Выпустите новую ссылку через CLI на\u00a0сервере.",
  "reason.auth.rate_limited": "Слишком много попыток. Подождите минуту и\u00a0повторите.",
  "reason.auth.own_request":
    "Свою заявку нельзя ни\u00a0согласовать, ни\u00a0отклонить: решает другой согласующий",
  "reason.auth.own_role": "Свою роль изменить нельзя",
  "reason.auth.last_admin": "Администратор один: назначьте второго",
  "reason.auth.own_account": "Своя учётная запись: решает другой администратор",
  "reason.auth.author_only": "Отменить может автор",
  "reason.auth.already_decided": "Уже решил {person}",
  "reason.auth.stale_revision":
    "Запись изменил другой администратор. Перечитайте и\u00a0повторите правку.",
  "reason.auth.visibility": "Нет доступа: раздел скрыт настройкой видимости",
  "reason.auth.admin_required": "Доступно только администратору",
  "reason.auth.owner_required": "Доступно только владельцу ресурса",
  "reason.auth.owner_or_admin_required": "Доступно владельцам ресурсов и\u00a0администраторам",
  "reason.auth.session_required": "Действие доступно только из\u00a0сессии сотрудника",
  "reason.auth.current_session": "Чтобы завершить текущую сессию, выйдите из\u00a0аккаунта",
  "reason.auth.session_user_changed": "Вошёл другой пользователь. Перечитайте страницу.",
  "reason.auth.previous_step_approver": "Вы уже решили предыдущий шаг: решает другой согласующий",
  "reason.auth.not_eligible": "Эту позицию решают другие согласующие",
  "reason.auth.holder_only": "Продлить может только держатель",
  "reason.auth.vpn_download_holder_only": "Скачать профиль VPN может только держатель доступа",
  "reason.auth.revoke_not_allowed":
    "Отозвать доступ могут держатель, владелец и\u00a0администратор",
  "reason.auth.give_up_only": "Свой доступ можно отозвать только действием «Отказаться»",
  "reason.auth.request_for_others_off": "Заявки для других сотрудников отключены настройкой",
  "reason.auth.request_for_others_closed":
    "Пока заявки видны только участникам, заявку можно подать только для\u00a0себя",
  "reason.auth.task_requester_only":
    "Статус действия виден администратору и\u00a0тому, кто его запустил",
  "reason.auth.item_not_pending": "Позиция уже не\u00a0ожидает решения",
  "reason.auth.no_pending_step": "Шаг согласования этой позиции уже закрыт",
  "reason.auth.snapshot_missing": "Снимка системы ещё нет: обновите его и\u00a0повторите",
  "reason.auth.external_object_taken": "Этот объект уже используется другим доступом",
  "reason.auth.nested_groups": "В группе есть непрямые участники. Выберите наблюдение.",
  "reason.auth.managed_by_leads":
    "Доступ ведут руководители. Выберите наблюдение или отключите сверку.",
  "reason.auth.group_membership_unverified":
    "Обновите снимок, чтобы проверить состав группы перед включением приведения.",
  "reason.auth.external_object_locked": "Объект нельзя менять, когда доступ уже выдан",
  "reason.auth.leads_management_disabled":
    "Сначала разрешите руководителям вести доступ в\u00a0настройках.",
  "reason.auth.leads_management_in_use":
    "Перед отключением переведите оставшиеся позиции каталога ({count}) на\u00a0управление через dopusk.",
  "reason.auth.invalid_catalog_tag":
    "От 1 до 32 символов на тег. Начните с буквы или цифры. Используйте буквы, цифры, дефис и подчёркивание.",
  "reason.auth.too_many_catalog_tags": "Добавьте не больше 10 тегов.",
  "reason.auth.invalid_link":
    "Введите ссылку HTTP или HTTPS без логина и пароля, до 2048 символов.",
  "reason.auth.link_required": "Введите ссылку.",
  "reason.auth.invalid_application_slug":
    "Используйте 1–64 строчные латинские буквы, цифры и дефисы. Начните и закончите буквой или цифрой.",
  "reason.auth.invalid_application_name": "Введите название длиной 1–120 знаков в одну строку.",
  "reason.auth.invalid_application_mark":
    "Используйте 1–32 строчные латинские буквы, цифры и дефисы.",
  "reason.auth.invalid_application_description":
    "Используйте до 1000 знаков без управляющих символов.",
  "reason.auth.application_update_empty": "Измените хотя бы одно поле.",
  "reason.auth.entitlements_required": "Выберите хотя бы один доступ.",
  "reason.auth.application_slug_taken": "Такой слаг уже занят.",
  "reason.auth.invalid_application_id": "Выберите приложение из списка.",
  "reason.auth.confirmation_required":
    "Подтвердите снятие ролей группы: у\u00a0доступа есть держатели",
  "reason.auth.already_retired": "Доступ уже выведен из\u00a0оборота",
  "reason.auth.not_retired": "Доступ не\u00a0выведен из\u00a0оборота",
  "reason.auth.governance_separate_change":
    "Сначала отправьте изменение сверки на\u00a0согласование, затем сохраните остальные изменения.",
  "reason.auth.governance_pending":
    "Нельзя удалить, пока есть ожидающий запрос на\u00a0согласование. Сначала примите решение.",
  "reason.auth.has_history":
    "Удалить нельзя: у\u00a0доступа есть выдачи, заявки или расхождения. Выведите его из\u00a0оборота.",
  "reason.auth.apply_running":
    "Удалить нельзя: изменения доступа ещё применяются. Повторите позже.",
  "reason.auth.already_resolved": "Расхождение уже закрыто",
  "reason.auth.missing_not_acceptable": "Принять можно только лишнее право или расхождение уровня",
  "reason.auth.object_not_acceptable":
    "Приведите настройки группы или измените их в\u00a0каталоге.",
  "reason.auth.account_not_acceptable": "Расхождение состояния учётной записи нельзя принять.",
  "reason.auth.direct_role_not_acceptable": "Расхождение по\u00a0прямым ролям нельзя принять.",
  "reason.auth.apply_not_supported":
    "Система не\u00a0поддерживает применение настроек из\u00a0каталога.",
  "reason.auth.account_action_not_supported":
    "Система не\u00a0поддерживает это действие с\u00a0учётной записью.",
  "reason.auth.level_not_allowed": "Этот уровень доступа вне допустимого диапазона.",
  "reason.auth.level_changed":
    "Уровень доступа изменился с\u00a0момента обнаружения. Перечитайте список.",
  "reason.auth.level_below_inherited": "Уровень ниже унаследованного от\u00a0родительской группы.",
  "reason.auth.cover_self": "Позиция не\u00a0может включать саму себя.",
  "reason.auth.cover_other_system": "Выберите позицию в\u00a0той же системе.",
  "reason.auth.cover_has_levels": "Позиции с\u00a0уровнями нельзя связывать вручную.",
  "reason.auth.cover_reverse_link": "Выбранная позиция уже включает эту.",
  "reason.auth.open_grant_exists": "У\u00a0сотрудника уже есть этот доступ",
  "reason.auth.protected_account": "Защищённую учётную запись менять нельзя",
  "reason.auth.no_external_account": "У\u00a0расхождения нет учётной записи в\u00a0системе",
  "reason.auth.grant_not_active": "Доступ уже не\u00a0действует",
  "reason.connector.grant_not_active": "доступ уже не\u00a0действует",
  "reason.auth.password_reissue_off": "Пароль уже выдан в\u00a0этом периоде доступа",
  "reason.auth.password_order_pending": "Заказ пароля уже выполняется",
  "reason.auth.mail_not_configured": "Отправка писем не\u00a0настроена",
  "reason.auth.email_missing": "Для учётной записи не\u00a0указан подходящий адрес почты",
  "reason.auth.yandex_mdb_user_conflict": "Не\u00a0удалось подтвердить учётную запись базы данных",
  "reason.auth.yandex_mdb_auth_method_mismatch":
    "В\u00a0базе данных используется другой способ входа",
  "reason.audit.password_first": "Первый пароль в\u00a0этом периоде доступа",
  "reason.audit.password_reissue": "Повторная выдача пароля",
  "reason.auth.vpn_endpoint_unknown": "Для этой точки VPN отправка профиля недоступна",
  "reason.auth.vpn_device_limit": "Удалите устройство VPN, чтобы отправить новый профиль",
  "reason.auth.account_linked": "Учётная запись уже привязана к\u00a0сотруднику",
  "reason.auth.account_not_disabled": "Учётная запись не\u00a0отключена",
  "reason.auth.email_mismatch": "Почта учётной записи не\u00a0совпадает с\u00a0почтой сотрудника",
  "reason.auth.account_login_ambiguous":
    "В\u00a0системе несколько учётных записей с\u00a0этим логином",
  "reason.auth.account_link_not_manual":
    "У\u00a0человека нет ручной привязки к\u00a0этой учётной записи",
  "reason.auth.identity_system_manual_link":
    "В\u00a0системе входа ручная привязка учётных записей недоступна",
  "reason.auth.person_has_account": "У\u00a0сотрудника уже есть учётная запись в\u00a0этой системе",
  "reason.auth.level_change_pending": "Заявка на\u00a0изменение уровня уже рассматривается",
  "reason.auth.level_unchanged": "Выберите другой уровень доступа",
  "reason.auth.extension_pending": "Продление уже на\u00a0рассмотрении",
  "reason.auth.bundle_managed": "Доступ выдан пакетом доступа: меняйте пакет",
  "reason.auth.bundle_component_busy": "Этот доступ уже меняется. Повторите позже.",
  "reason.auth.bundle_already_granted": "У\u00a0сотрудника уже есть этот пакет доступа",
  "reason.auth.bundle_grant_not_active": "Пакет доступа уже не\u00a0действует",
  "reason.auth.bundle_has_history":
    "Удалить нельзя: у\u00a0пакета есть заявки или выдачи. Выведите его из\u00a0оборота.",
  "reason.auth.bundle_level_conflict":
    "Уровень ниже уровня родительской группы в\u00a0этом пакете.",
  "reason.auth.bundle_not_requestable": "Этот пакет доступа нельзя запросить",
  "reason.auth.bundle_request_item": "Заявку на\u00a0пакет отменяют целиком",
  "reason.auth.entitlement_in_bundle":
    "Удалить нельзя: доступ входит в\u00a0пакет доступа. Сначала уберите его из\u00a0пакета.",
  "reason.auth.not_retryable":
    "Повторить можно только доступ, который не\u00a0удалось выдать или отозвать",
  "reason.auth.not_failed": "Закрыть можно только доступ, который не\u00a0удалось выдать",
  "reason.auth.not_offboarded": "Сотрудник не\u00a0отключён",
  "reason.auth.offboarding_already_open":
    "Отключение сотрудника уже ждёт согласования или назначенной даты",
  "reason.auth.offboarding_not_open":
    "Нет отключения сотрудника, которое ждёт согласования или назначенной даты",
  "reason.auth.offboarding_not_pending": "Отключение уже согласовано",
  "reason.auth.offboarding_not_scheduled": "Отключение ещё не\u00a0согласовано",
  "reason.auth.admin_target": "Администратора отключают только в\u00a0панели",
  "reason.auth.service_identity_target":
    "Служебную идентичность выводят из\u00a0работы, а\u00a0не\u00a0отключают",
  "reason.auth.idempotency_conflict":
    "Этот ключ повтора уже использован с\u00a0другими данными: возьмите новый ключ",
  "reason.auth.account_exists": "У\u00a0сотрудника уже есть учётная запись",
  "reason.auth.no_approved_item": "Ни\u00a0одна позиция ещё не\u00a0согласована",
  "reason.auth.account_not_failed": "Повторить создание учётной записи можно только после неудачи",
  "reason.auth.already_requested": "Этот доступ уже запрошен для получателя",
  "reason.auth.not_requestable": "Этот доступ больше нельзя запросить. Уберите его из\u00a0заявки.",
  "reason.auth.nothing_to_cancel": "Отменять нечего: позиции уже не\u00a0ожидают решения",
  "reason.auth.login_taken": "Логин уже занят",
  "reason.auth.email_taken": "Почта уже занята",
  "reason.auth.enqueue_failed":
    "Не\u00a0удалось поставить действие в\u00a0очередь. Повторите позже.",
  "reason.auth.request_unavailable": "Заявку для этого сотрудника отправить нельзя",
  "reason.auth.cross_origin_request":
    "Запрос пришёл не\u00a0из\u00a0панели. Откройте панель по\u00a0её адресу и\u00a0повторите.",
  "reason.auth.merge_blocked":
    "Объединить этих сотрудников нельзя. Устраните перечисленные причины и\u00a0повторите.",
  "reason.auth.merge_same_system_account":
    "У\u00a0обоих сотрудников есть учётная запись в\u00a0одной системе",
  "reason.auth.merge_open_grant_conflict":
    "У\u00a0обоих сотрудников есть один и\u00a0тот же доступ",
  "reason.auth.merge_open_bundle_conflict":
    "У\u00a0обоих сотрудников есть один и\u00a0тот же пакет доступа",
  "reason.auth.merge_source_has_sign_in": "У\u00a0объединяемого сотрудника есть вход. Оставьте его",
  "reason.auth.merge_in_progress":
    "Изменения доступа объединяемого сотрудника ещё выполняются. Повторите позже.",
  "reason.auth.merge_open_request": "У\u00a0объединяемого сотрудника есть открытая заявка",
  "reason.auth.merge_open_offboarding":
    "У\u00a0одного из\u00a0двух сотрудников есть отключение, которое ждёт согласования или назначенной даты",
  "reason.auth.merge_same_item_decision": "Оба сотрудника решили одну и\u00a0ту же позицию заявки",
  "reason.auth.merge_derived_account_grant":
    "У\u00a0объединяемого сотрудника есть доступ, привязанный к\u00a0человеку, а\u00a0не\u00a0к\u00a0учётной записи",
  "reason.auth.merge_derived_account_row":
    "У\u00a0объединяемого сотрудника есть учётная запись в\u00a0системе с\u00a0именем от\u00a0человека",
  "reason.auth.merge_owner_request_conflict":
    "Объединяемый сотрудник владеет ресурсом из\u00a0заявки оставляемого сотрудника",
  "reason.auth.merge_identity_link_untrusted":
    "Объединение сделало бы доверенной неподтверждённую привязку учётной записи входа",
  "reason.auth.merge_person_disabled": "Один из\u00a0двух сотрудников отключён",
  "reason.auth.merge_service_identity":
    "Служебную идентичность с\u00a0владельцем нельзя объединять",
  "reason.auth.sign_in_method_in_use": "Этот способ входа уже используется",
  "reason.auth.last_sign_in_method": "Оставьте хотя бы один способ входа",
  "reason.auth.panel_systems_disabled": "Системы панели отключены в\u00a0конфигурации установки",
  "reason.auth.panel_system_unchecked": "Перед включением пройдите проверку подключения",
  "reason.auth.system_code_taken": "Код системы уже занят",
  "reason.auth.recertification_disabled": "Пересертификация отключена в\u00a0настройках",
  "reason.auth.recertification_own_access": "Ваш собственный доступ: решает другой владелец",
  "reason.auth.recertification_campaign_not_open": "Кампания уже закрыта",
  "reason.auth.recertification_peer_approval_required":
    "Доступ совладельца отзывается через запрос другому владельцу или администратору",
  "reason.auth.agents_disabled": "Доступ агентов выключен в\u00a0настройках",
  "reason.auth.scope_beyond_role": "Права токена шире вашей роли",
  "reason.auth.service_identities_disabled": "Служебные идентичности выключены в\u00a0настройках",
  "reason.auth.service_identity_has_sign_in":
    "У\u00a0этой служебной идентичности есть учётная запись входа, ей нельзя назначить владельца",
  "reason.auth.owner_not_eligible": "Владельцем может быть только активный сотрудник или гость",
  "reason.auth.service_account_missing":
    "У\u00a0служебной идентичности нет привязанной учётной записи в\u00a0этой системе",
  "reason.auth.service_identity": "Служебная идентичность не\u00a0может входить в\u00a0панель",
  "reason.auth.person_merged":
    "Сотрудник объединён с\u00a0другим и\u00a0не\u00a0может быть восстановлен",
} as const;
