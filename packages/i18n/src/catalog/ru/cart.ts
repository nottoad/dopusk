export const cart = {
  // Корзина и выбор получателя
  "cart.title": "Заявка",
  "cart.subtitle": "шаг 1\u00a0из\u00a03\u00a0· для кого и\u00a0что",
  "cart.requestForLabel": "Для кого",
  "cart.requestForMeLine": "Для кого: Вы\u00a0— {person}",
  "cart.requestForRestrictedHint":
    "За\u00a0другого сотрудника заявку подаёт владелец доступа или администратор.",
  "cart.recipientResetNotice":
    "Подавать заявки за\u00a0других теперь могут только владельцы доступов и\u00a0администраторы. Получатель теперь Вы, позиции сохранены.",
  "cart.recipientHint":
    "{person} получит уведомление. Согласовать эту заявку не\u00a0сможете ни\u00a0Вы, ни\u00a0{person}.",
  "cart.personSearchLabel": "Сотрудник: имя или логин",
  "cart.personSearchPlaceholder": "Имя или логин",
  "cart.personSearchHint":
    "От\u00a0двух знаков: имя или логин. Отключённые сотрудники не\u00a0показываются.",
  "cart.personSearchNavHint": "↑ ↓\u00a0— перейти, Enter\u00a0— выбрать",
  "cart.personSearchEmpty": "Никого не\u00a0нашлось. Отключённых сотрудников выбрать нельзя.",
  "cart.personSearchOnboarding": "Нового человека заводит администратор\u00a0— Онбординг",
  "cart.personSelfNote": "это Вы\u00a0— переключить на\u00a0«Для себя»",
  "cart.personKindEmployee": "сотрудник",
  "cart.personKindGuest": "гость",
  "cart.personKindService": "служебная учётная запись",
  "cart.personKindLegacy": "устаревшая",
  "cart.personOverlapGranted": "{granted}\u00a0из\u00a0{total} уже есть",
  "cart.personOverlapPending": "{pending} на\u00a0рассмотрении",
  "cart.emptyTitle": "Пока ничего не\u00a0выбрано",
  "cart.emptyBody": "Нажмите «Добавить» у\u00a0нужного доступа в\u00a0таблице.",
  "cart.privilegedNote": "согласует только администратор",
  "cart.excludedAlreadyGranted":
    "{person} уже имеет доступ до\u00a0{date}\u00a0· в\u00a0заявку не\u00a0войдёт",
  "cart.excludedAlreadyGrantedNoDate":
    "{person} уже имеет доступ\u00a0· в\u00a0заявку не\u00a0войдёт",
  "cart.excludedPending": "на\u00a0рассмотрении\u00a0· в\u00a0заявку не\u00a0войдёт",
  "cart.excludedUnavailable": "доступ недоступен\u00a0· в\u00a0заявку не\u00a0войдёт",
  "cart.summaryWillSend": "Будет отправлено {sendable}\u00a0из\u00a0{total}",
  "cart.noSendableItems": "Все выбранные позиции недоступны или уже есть у\u00a0получателя.",
  "cart.nextStep": "Далее: срок и\u00a0обоснование",
  "cart.draftFootnote": "Черновик хранится в\u00a0этом браузере.",
  "cart.changeRecipient": "Изменить",
} as const;
