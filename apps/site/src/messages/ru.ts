import type { Messages } from "./types.ts";

export const ru = {
  locale: "ru",
  path: "/ru/",
  ogLocale: "ru_RU",
  ogImage: "og-ru.png",
  languageName: "Русский",
  languageLabel: "Язык",
  meta: {
    title: "dopusk\u00a0— self-hosted управление доступами (open source IGA)",
    description:
      "Self-hosted жизненный цикл доступов в\u00a0IdP, Git, БД, Kubernetes, SSH и\u00a0VPN: заявки, согласование, отзыв по\u00a0сроку, сверка расхождений и\u00a0журнал аудита.",
  },
  skip: "Перейти к\u00a0содержимому",
  theme: { label: "Тема", system: "Системная тема", light: "Светлая тема", dark: "Тёмная тема" },
  nav: {
    label: "Разделы",
    screens: "Панель",
    features: "Возможности",
    connectors: "Коннекторы",
    runs: "Архитектура",
    install: "Установка",
    setup: "Настройка",
    docs: "Документация",
    star: "Поставить звезду на\u00a0GitHub",
  },
  hero: {
    eyebrow: "Self-hosted · Apache-2.0",
    title: "Доступы, которые выдают и\u00a0отзывают вовремя",
    lead: "Self-hosted управление доступами для инженерных команд: запросить, согласовать, выдать и\u00a0отозвать вовремя, с\u00a0неизменяемым журналом аудита.",
    primary: "Развернуть dopusk",
    secondary: "Открыть на\u00a0GitHub",
    demo: "Демо",
    status: "Open source · Apache-2.0 · анонимная статистика только с\u00a0согласия",
    artLabel:
      "Жизненный цикл доступа dopusk в\u00a0виде циферблата: заявка, согласование, выдача, срок, который заканчивается вовремя, и\u00a0сверка, которая держит подключённые системы в\u00a0согласии с\u00a0каталогом.",
    imageAlt:
      "dopusk: Доступы, которые выдают и\u00a0отзывают вовремя. Веб-панель: заявка на\u00a0два доступа ждёт согласования",
    stations: ["Заявка", "Согласование", "Выдача", "Отзыв", "Сверка"],
  },
  panel: {
    eyebrow: "Веб-панель",
    title: "Все сценарии в\u00a0одном интерфейсе",
    lead: "Переключайте экраны, чтобы посмотреть каталог, согласования, оффбординг, сверку drift и\u00a0журнал аудита.",
    switcherLabel: "Кто работает в\u00a0панели",
    groups: [
      {
        id: "employees",
        icon: "key",
        label: "Сотрудники",
        hint: "Запросить доступ и\u00a0следить за\u00a0сроком",
        screens: [
          {
            id: "catalog",
            label: "Каталог доступов",
            caption:
              "Доступы с\u00a0владельцами и\u00a0сроками; в\u00a0одной заявке\u00a0— несколько позиций.",
            file: "catalog.png",
            alt: "Веб-панель dopusk: каталог доступов с\u00a0фильтрами систем и\u00a0списком доступов",
          },
          {
            id: "my-access",
            label: "Мои доступы",
            caption:
              "Активные права и\u00a0их\u00a0сроки: продлить или отказаться до\u00a0окончания.",
            file: "my-access.png",
            alt: "Веб-панель dopusk: экран «Мои доступы» со\u00a0списком активных прав и\u00a0шкалой срока",
          },
        ],
      },
      {
        id: "owners",
        icon: "checkSquare",
        label: "Владельцы",
        hint: "Согласовать заявки и\u00a0видеть держателей",
        screens: [
          {
            id: "approvals",
            label: "Согласования",
            caption: "Очередь по\u00a0авторам, пакетное решение и\u00a0запрет согласовать себе.",
            file: "approvals.png",
            alt: "Веб-панель dopusk: очередь согласований с\u00a0позициями, ожидающими решения",
          },
          {
            id: "request",
            label: "Карточка заявки",
            caption: "Шаг согласования, ход выдачи и\u00a0события по\u00a0каждой позиции.",
            file: "request.png",
            alt: "Веб-панель dopusk: карточка заявки с\u00a0шагами согласования, прогрессом и\u00a0лентой событий",
          },
          {
            id: "resource",
            label: "Карточка доступа",
            caption: "Держатели, правила согласования, владельцы и\u00a0режим сверки.",
            file: "resource.png",
            alt: "Веб-панель dopusk: карточка доступа со\u00a0списком держателей, свойствами и\u00a0владельцами",
          },
        ],
      },
      {
        id: "admins",
        icon: "settings",
        label: "Админы",
        hint: "Сверка, аудит и\u00a0оффбординг",
        screens: [
          {
            id: "drift",
            label: "Сверка drift",
            caption:
              "Лишние и\u00a0недостающие права в\u00a0системах: принять, связать или привести.",
            file: "drift.png",
            alt: "Веб-панель dopusk: экран сверки drift с\u00a0найденными расхождениями и\u00a0режимом системы",
          },
          {
            id: "audit",
            label: "Журнал аудита",
            caption:
              "Заявки, решения, выдачи, отзывы и\u00a0настройки в\u00a0неизменяемом audit log.",
            file: "audit.png",
            alt: "Веб-панель dopusk: неизменяемый журнал аудита с\u00a0фильтрами по\u00a0действиям и\u00a0участникам",
          },
          {
            id: "person",
            label: "Люди и\u00a0оффбординг",
            caption: "Права и\u00a0история сотрудника; оффбординг отзывает всё одним действием.",
            file: "person.png",
            alt: "Веб-панель dopusk: карточка сотрудника с\u00a0активными доступами, историей и\u00a0кнопкой оффбординга",
          },
        ],
      },
    ],
  },
  features: {
    eyebrow: "Возможности",
    title: "Сделано для ежедневной эксплуатации",
    lead: "Держит целевые системы в\u00a0порядке и\u00a0не\u00a0стоит на\u00a0пути SSO в\u00a0ваши инструменты.",
    cards: [
      {
        icon: "grid",
        title: "Главная",
        text: "Рабочие ресурсы со\u00a0ссылками из\u00a0действующих доступов в\u00a0одном месте, закрепление плиток в\u00a0браузере и\u00a0блок «Что сейчас» для ожидающих согласований и\u00a0истекающих сроков.",
      },
      {
        art: "catalog",
        title: "Каталог доступов и\u00a0заявки",
        text: "Системы, владельцы, приложения, теги, классы согласования, связи покрытия и\u00a0правила срока. В\u00a0одну заявку можно добавить несколько позиций\u00a0— для себя или другого человека.",
      },
      {
        art: "approvals",
        title: "Согласование и\u00a0автоодобрение",
        text: "Один или два шага без согласования себе, с\u00a0уведомлениями в\u00a0почте и\u00a0мессенджере. Опционально\u00a0— автосогласование первого шага, когда владелец запрашивает свой обычный доступ для другого.",
      },
      {
        art: "expiry",
        title: "Сроки и\u00a0отзыв",
        text: "Напоминания о\u00a0продлении, досрочный отказ и\u00a0смена уровня. По\u00a0истечении срока отзыв во\u00a0внешней системе запускается в\u00a0эффективном `enforce`, а\u00a0в\u00a0`observe` и\u00a0`off` доступ закрывается локально; онбординг и\u00a0оффбординг идут одной операцией.",
      },
      {
        art: "drift",
        title: "Сверка расхождений",
        text: "Регулярная проверка сравнивает целевые системы с\u00a0dopusk: фиксирует лишние и\u00a0отсутствующие права, а\u00a0также настройки групп Keycloak в\u00a0режиме `observe` или исправляет в\u00a0`enforce`.",
      },
      {
        icon: "inbox",
        title: "Импорт каталога и\u00a0участников",
        text: "Импорт существующих групп, команд и\u00a0ролей из\u00a0снимков в\u00a0черновики каталога и\u00a0запись текущих участников как действующих доступов без разрыва работы, с\u00a0переходом от\u00a0`observe` к\u00a0`enforce`.",
      },
      {
        art: "audit",
        title: "Хеш-цепочка аудита",
        text: "Каждая заявка, решение, выдача и\u00a0отзыв записываются в\u00a0журнал аудита в\u00a0той\u00a0же транзакции, что и\u00a0само изменение; роли БД и\u00a0триггер защищают журнал от\u00a0изменения, а\u00a0`dopusk audit verify` проверяет целостность хеш-цепочки.",
      },
      {
        icon: "terminal",
        title: "MCP-эндпоинт",
        text: "`api` отдаёт `https://<panel>/mcp` со\u00a0scoped-токенами для агентов: чтение доступов, заявки, согласование обычных позиций и\u00a0разбор расхождений с\u00a0теми\u00a0же правилами и\u00a0аудитом. Отдельного процесса нет.",
      },
      {
        art: "isolated",
        title: "Вне контура SSO",
        text: "Если dopusk недоступен, выданные доступы продолжают работать. Секреты коннекторов изолированы в\u00a0`worker` и\u00a0не\u00a0попадают в\u00a0базу данных.",
      },
    ],
  },
  connectors: {
    eyebrow: "Коннекторы",
    title: "Десять готовых коннекторов и\u00a0connector kit",
    lead: "Идемпотентные коннекторы для IdP, Git, БД, кластеров, SSH и\u00a0VPN; connector kit позволяет добавлять новые системы без правки ядра.",
    items: [
      {
        kind: "keycloak",
        title: "Keycloak",
        badge: "Доступен",
        text: "Группы, роли групп (realm и\u00a0client), членство, учётные записи, сверка настроек групп и\u00a0вход по\u00a0OIDC.",
        link: { label: "Руководство", docs: "ru/INSTALL#2-realm-keycloak" },
      },
      {
        kind: "gitlab",
        title: "GitLab",
        badge: "Доступен",
        text: "Членство в\u00a0группах и\u00a0проектах с\u00a0уровнем доступа на\u00a0выдаче и\u00a0сроком, импорт дерева групп и\u00a0опциональное управление учётными записями.",
        link: { label: "Руководство", docs: "ru/INSTALL#3-токен-gitlab" },
      },
      {
        id: "github",
        icon: "gitCompare",
        title: "GitHub",
        badge: "Доступен",
        text: "Членство в\u00a0командах и\u00a0опционально напрямую в\u00a0организации через GitHub App, уровни в\u00a0командах и\u00a0импорт в\u00a0каталог.",
        link: { label: "Руководство", docs: "ru/INSTALL#github" },
      },
      {
        id: "google-workspace",
        icon: "users",
        title: "Google Workspace",
        badge: "Доступен",
        text: "Вход через Google OIDC и\u00a0прямое членство в\u00a0выделенных группах Google через Directory API.",
        link: { label: "Руководство", docs: "ru/INSTALL#google-workspace" },
      },
      {
        id: "postgres",
        icon: "database",
        title: "PostgreSQL",
        badge: "Доступен",
        text: "Членство в\u00a0настроенных групповых ролях PostgreSQL с\u00a0беспарольными личными или JIT-учётками; для JIT вход отключается и\u00a0сессии завершаются после отзыва последнего управляемого доступа.",
        link: { label: "Руководство", docs: "ru/INSTALL#подключение-целевой-базы-postgresql" },
      },
      {
        id: "kubernetes",
        icon: "server",
        title: "Kubernetes",
        badge: "Доступен",
        text: "`RoleBinding` в\u00a0выделенных namespace по\u00a0лестнице `ClusterRole` для пользователей OIDC, с\u00a0ограничением через RBAC и\u00a0политику допуска.",
        link: { label: "Руководство", docs: "ru/INSTALL#подключение-кластера-kubernetes" },
      },
      {
        id: "tailscale",
        icon: "globe",
        title: "Tailscale",
        badge: "Доступен",
        text: "Членство в\u00a0выделенных группах политики tailnet через OAuth, с\u00a0проверкой ETag и\u00a0импортом связанных пользователей.",
        link: { label: "Руководство", docs: "ru/INSTALL#подключение-tailscale-и-headscale" },
      },
      {
        id: "headscale",
        icon: "settings",
        title: "Headscale",
        badge: "Доступен",
        text: "Членство в\u00a0выделенных группах политики self-hosted Headscale по\u00a0API-ключу с\u00a0проверкой версий и\u00a0импортом связанных пользователей.",
        link: { label: "Руководство", docs: "ru/INSTALL#подключение-tailscale-и-headscale" },
      },
      {
        id: "ssh-ca",
        icon: "key",
        title: "SSH-сертификаты",
        badge: "Доступен",
        text: "Короткоживущие пользовательские сертификаты OpenSSH, подписанные ключом Ed25519 CA в\u00a0`worker`, для действующих доступов к\u00a0группам хостов.",
        link: { label: "Руководство", docs: "ru/INSTALL#подключение-центра-сертификации-ssh" },
      },
      {
        id: "vpn",
        icon: "plug",
        title: "WireGuard / AmneziaWG",
        badge: "Доступен",
        text: "Управление пирами через отдельный агент на\u00a0шлюзе: отправка `.conf` и\u00a0QR-кода по\u00a0почте или одноразовое получение в\u00a0браузере, чтобы скачать `.conf` или показать QR-код.",
        link: { label: "Руководство", docs: "ru/INSTALL#подключение-vpn-шлюза-compose" },
      },
      {
        kind: "kit",
        title: "Connector kit",
        badge: "Расширяемый",
        text: "Идемпотентный интерфейс для новых систем: логика заявок, согласований и\u00a0аудита остаётся общей.",
        link: { label: "Архитектура", docs: "ARCHITECTURE#5-connectors-and-the-connector-kit" },
      },
    ],
  },
  runs: {
    eyebrow: "Архитектура",
    title: "Один образ, одна база PostgreSQL",
    lead: "Процессы `api`, `worker` и\u00a0`migrate` запускаются из\u00a0одного образа со\u00a0строгой изоляцией секретов.",
    arch: {
      ariaLabel:
        "Схема архитектуры: браузер обращается к\u00a0dopusk api по\u00a0HTTPS. dopusk api использует IdP по\u00a0OIDC только для SSO и\u00a0подключается к\u00a0PostgreSQL по\u00a0SQL. dopusk worker подключается к\u00a0PostgreSQL по\u00a0SQL, хранит секреты коннекторов, управляет целевыми системами через коннекторы (IdP, Git, БД, Kubernetes, SSH, VPN) и\u00a0отправляет уведомления в\u00a0почту и\u00a0мессенджер.",
      https: "HTTPS",
      sql: "SQL",
      oidc: "OIDC",
      browser: "Браузер",
      browserSub: "веб-панель",
      api: "dopusk api",
      apiSub: "API и\u00a0панель",
      idp: "IdP",
      idpSub: "только SSO",
      db: "PostgreSQL",
      dbSub: "данные · audit · очередь",
      dbNote: "без секретов",
      worker: "dopusk worker",
      workerSub: "хранит секреты",
      systems: "Целевые системы",
      systemsSub: "через коннекторы",
      systemsExamples: "IdP, Git, БД, SSH, VPN",
      notify: "Уведомления",
      notifySub: "почта, мессенджер",
    },
    facts: [
      "`api` и\u00a0`worker` общаются только через PostgreSQL.",
      "Во\u00a0внешние системы ходит только `worker`, и\u00a0только у\u00a0него есть секреты; в\u00a0базе секретов нет.",
      "Изменение состояния, запись в\u00a0audit log и\u00a0задача в\u00a0очереди фиксируются в\u00a0одной транзакции.",
      "Статистика использования не\u00a0отправляется, пока администратор не\u00a0выберет отправку в\u00a0мастере настройки или в\u00a0настройках; после согласия `worker` раз в\u00a0сутки отправляет анонимный отчёт с\u00a0версией и\u00a0диапазонами размеров, а\u00a0`DOPUSK_TELEMETRY=off` выключает её без запроса.",
    ],
    link: { label: "Подробная архитектура", docs: "ARCHITECTURE" },
  },
  install: {
    eyebrow: "Запуск",
    title: "Попробуйте dopusk или разверните у\u00a0себя",
    lead: "Откройте демо в\u00a0браузере или выберите, где запустить dopusk.",
    switcherLabel: "Варианты быстрого старта",
    methods: [
      {
        id: "demo",
        icon: "browser",
        label: "Демо",
        summary:
          "Посмотрите заявки и\u00a0согласования в\u00a0браузере на\u00a0демонстрационных данных",
        link: { label: "Открыть демо", href: "/demo/" },
      },
      {
        id: "codespaces",
        icon: "terminal",
        label: "Codespaces",
        summary:
          "Запустите последний релиз с\u00a0демонстрационными данными в\u00a0GitHub Codespaces",
        link: {
          label: "Открыть в\u00a0Codespaces",
          href: "https://codespaces.new/Nottoad/dopusk?quickstart=1",
        },
      },
      {
        id: "compose",
        icon: "server",
        label: "Docker Compose",
        summary: "Запустите демо на\u00a0одном хосте с\u00a0PostgreSQL, Keycloak и\u00a0Mailpit",
        commands: [
          "git clone https://github.com/nottoad/dopusk.git",
          "cd dopusk/deploy/compose/full",
          "[ -e .env ] || install -m 600 .env.example .env",
          "# Укажите в .env тег релиза без v в DOPUSK_VERSION",
          "docker compose config -q && docker compose up -d",
        ],
        link: {
          label: "Смотреть руководство",
          path: "deploy/compose/full/README.md",
        },
      },
      {
        id: "k8s",
        icon: "settings",
        label: "Kubernetes",
        summary: "Разверните через Helm со\u00a0своей базой PostgreSQL и\u00a0OIDC-провайдером",
        commands: [
          "helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk \\",
          "  --namespace dopusk --create-namespace \\",
          "  --version <version> \\",
          "  -f values.yaml",
        ],
        link: { label: "Установка в\u00a0Kubernetes", docs: "ru/INSTALL" },
      },
    ],
  },
  setup: {
    eyebrow: "Первая настройка",
    title: "Четыре шага от\u00a0установки до\u00a0первой заявки",
    lead: "Мастер в\u00a0панели проводит первого админа по\u00a0настройке. После выбора по\u00a0статистике любой шаг можно пропустить и\u00a0вернуться к\u00a0нему позже.",
    steps: [
      {
        title: "Вход и\u00a0язык",
        text: "Кто может войти впервые, какой язык по\u00a0умолчанию и\u00a0отправлять ли\u00a0анонимные отчёты об\u00a0использовании.",
      },
      {
        title: "Системы",
        text: "Проверка подключения и\u00a0первый снимок каждой системы. Сами системы не\u00a0меняются.",
      },
      {
        title: "Импорт",
        text: "Группы из\u00a0снимка становятся доступами в\u00a0каталоге, их\u00a0участники входят по\u00a0приглашению.",
      },
      {
        title: "Люди и\u00a0владельцы",
        text: "Второй админ, чтобы никто не\u00a0согласовал свою заявку, и\u00a0владельцы систем.",
      },
    ],
    result: {
      title: "Дальше\u00a0— первая заявка",
      text: "Итог показывает, что ещё не\u00a0сделано. Сотрудник выбирает доступ в\u00a0каталоге, владелец согласует, dopusk выдаёт доступ в\u00a0системе и\u00a0снимает по\u00a0сроку.",
    },
    screen: {
      label: "Первая настройка",
      alt: "Веб-панель dopusk: мастер первой настройки с\u00a0четырьмя пройденными шагами и\u00a0итогом",
    },
    link: { label: "Первая настройка в\u00a0руководстве", docs: "ru/ADMIN#первая-настройка" },
  },
  docs: {
    title: "Документация",
    note: "Руководства пользователя, администратора и\u00a0установки\u00a0— на\u00a0русском; спецификации архитектуры и\u00a0API\u00a0— на\u00a0английском.",
    groups: [
      {
        title: "Пользователям",
        links: [{ label: "Руководство пользователя", docs: "ru/USER" }],
      },
      {
        title: "Эксплуатация",
        links: [
          { label: "Руководство администратора", docs: "ru/ADMIN" },
          { label: "Установка", docs: "ru/INSTALL" },
          { label: "Статистика использования", docs: "TELEMETRY" },
          { label: "Внедрение", docs: "ru/ADOPTION" },
          { label: "Runbooks", docs: "runbooks" },
        ],
      },
      {
        title: "Разработка",
        links: [
          { label: "Архитектура", docs: "ARCHITECTURE" },
          { label: "API", docs: "API" },
          { label: "MCP-эндпоинт", docs: "MCP" },
          { label: "Как участвовать", path: "CONTRIBUTING.md" },
        ],
      },
    ],
  },
  footer: {
    license: "Apache License 2.0",
    copyright: "©\u00a0{year}\u00a0Nikolai Markov, участники и\u00a0Nottoad",
    github: "GitHub",
    security: "Безопасность",
    privacy:
      "Без cookies, идентификаторов посетителей и\u00a0сторонних запросов\u00a0— только анонимные счётчики загрузок страниц (/, /ru/, /zh/, /demo/) и\u00a0открытых экранов демо",
  },
  notFound: {
    title: "Страница не\u00a0найдена",
    text: "По\u00a0этому адресу ничего нет.",
    home: "На\u00a0главную",
  },
} satisfies Messages;
