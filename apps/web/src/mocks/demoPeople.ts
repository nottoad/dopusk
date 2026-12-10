import type { PersonDirectoryItem } from "@dopusk/contract";
import type { Locale } from "@dopusk/i18n";
import { readMockLocale } from "../features/demo/demo";

// The demo staff has English and Russian names; the other panel languages show the English ones.
type DemoLanguage = "en" | "ru";
type LocalizedText = Record<DemoLanguage, string>;

function demoLanguage(locale: Locale): DemoLanguage {
  return locale === "ru" ? "ru" : "en";
}

interface DemoPerson {
  id: number;
  login: string;
  name: string;
  english: { login: string; name: string };
  russian: { login?: string; name: string };
  title: LocalizedText;
  team: LocalizedText;
}

const PLATFORM = { en: "Platform", ru: "Платформа" };
const INFRASTRUCTURE = { en: "Infrastructure", ru: "Инфраструктура" };
const SECURITY = { en: "Security", ru: "Безопасность" };
const PRODUCT = { en: "Product Engineering", ru: "Продуктовая разработка" };
const ENGINEER = { en: "Engineer", ru: "Инженер" };

const PEOPLE: readonly DemoPerson[] = [
  {
    id: 1,
    login: "elena.sokolova",
    name: "Elena Sokolova",
    english: { login: "leni.christofi", name: "Leni Christofi" },
    russian: { name: "Елена Соколова" },
    title: { en: "Staff Engineer", ru: "Ведущий инженер" },
    team: PLATFORM,
  },
  {
    id: 2,
    login: "oleg.kuznetsov",
    name: "Oleg Kuznetsov",
    english: { login: "theo.georgiou", name: "Theo Georgiou" },
    russian: { name: "Олег Кузнецов" },
    title: { en: "Engineering Manager", ru: "Руководитель разработки" },
    team: PLATFORM,
  },
  {
    id: 3,
    login: "alex.contractor",
    name: "Alex Miller",
    english: { login: "luc.moreau", name: "Luc Moreau" },
    russian: { login: "alexey.melnikov", name: "Алексей Мельников" },
    title: { en: "Security Consultant", ru: "Консультант по безопасности" },
    team: { en: "External Partners", ru: "Внешние партнёры" },
  },
  {
    id: 4,
    login: "roman.grigoryev",
    name: "Roman Grigoryev",
    english: { login: "luca.ferretti", name: "Luca Ferretti" },
    russian: { name: "Роман Григорьев" },
    title: { en: "Backend Developer", ru: "Бэкенд-разработчик" },
    team: PRODUCT,
  },
  {
    id: 5,
    login: "svc-gitlab-runner",
    name: "GitLab CI Runner",
    english: { login: "svc-gitlab-runner", name: "GitLab CI Runner" },
    russian: { name: "GitLab CI Runner" },
    title: { en: "CI Job Runner", ru: "Исполнитель задач CI" },
    team: INFRASTRUCTURE,
  },
  {
    id: 6,
    login: "timur.akhmetov",
    name: "Timur Akhmetov",
    english: { login: "emil.lindberg", name: "Emil Lindberg" },
    russian: { login: "timur.abramov", name: "Тимур Абрамов" },
    title: { en: "QA Engineer", ru: "Инженер по тестированию" },
    team: { en: "Quality Engineering", ru: "Контроль качества" },
  },
  {
    id: 7,
    login: "maria.orlova",
    name: "Maria Orlova",
    english: { login: "maria.ioannou", name: "Maria Ioannou" },
    russian: { name: "Мария Орлова" },
    title: { en: "SRE Lead", ru: "Руководитель SRE" },
    team: INFRASTRUCTURE,
  },
  {
    id: 8,
    login: "dmitry.volkov",
    name: "Dmitry Volkov",
    english: { login: "nikos.andreou", name: "Nikos Andreou" },
    russian: { name: "Дмитрий Волков" },
    title: { en: "Product Engineer", ru: "Продуктовый инженер" },
    team: PRODUCT,
  },
  {
    id: 9,
    login: "svetlana.lebedeva",
    name: "Svetlana Lebedeva",
    english: { login: "ines.duarte", name: "Inês Duarte" },
    russian: { name: "Светлана Лебедева" },
    title: { en: "Data Analyst", ru: "Аналитик данных" },
    team: { en: "Analytics", ru: "Аналитика" },
  },
  {
    id: 10,
    login: "kira.novikova",
    name: "Kira Novikova",
    english: { login: "klara.weber", name: "Klara Weber" },
    russian: { name: "Кира Новикова" },
    title: { en: "Frontend Engineer", ru: "Фронтенд-разработчик" },
    team: PRODUCT,
  },
  {
    id: 11,
    login: "pavel.morozov",
    name: "Pavel Morozov",
    english: { login: "paolo.riva", name: "Paolo Riva" },
    russian: { name: "Павел Морозов" },
    title: { en: "Security Auditor", ru: "Аудитор безопасности" },
    team: SECURITY,
  },
  {
    id: 12,
    login: "anna.smirnova",
    name: "Anna Smirnova",
    english: { login: "anna.charalambous", name: "Anna Charalambous" },
    russian: { name: "Анна Смирнова" },
    title: { en: "Security Lead", ru: "Руководитель безопасности" },
    team: SECURITY,
  },
  {
    id: 13,
    login: "kirill.morozov",
    name: "Kirill Morozov",
    english: { login: "felix.hartmann", name: "Felix Hartmann" },
    russian: { name: "Кирилл Морозов" },
    title: { en: "Site Reliability Engineer", ru: "Инженер по надёжности" },
    team: INFRASTRUCTURE,
  },
  {
    id: 14,
    login: "pavel.zaitsev",
    name: "Pavel Zaitsev",
    english: { login: "mikkel.larsen", name: "Mikkel Larsen" },
    russian: { name: "Павел Зайцев" },
    title: { en: "Backend Engineer", ru: "Бэкенд-инженер" },
    team: PRODUCT,
  },
  {
    id: 15,
    login: "ivan.petrov",
    name: "Ivan Petrov",
    english: { login: "jan.novak", name: "Jan Novák" },
    russian: { name: "Иван Петров" },
    title: { en: "Quality Analyst", ru: "Аналитик качества" },
    team: { en: "Quality Engineering", ru: "Контроль качества" },
  },
  {
    id: 16,
    login: "oleg.kuznetsov.old",
    name: "Oleg Kuznetsov (legacy)",
    english: { login: "theo.georgiou.old", name: "Theo Georgiou (legacy)" },
    russian: { name: "Олег Кузнецов (архив)" },
    title: { en: "Engineering Manager", ru: "Руководитель разработки" },
    team: PLATFORM,
  },
];

const FIRST_NAMES = [
  ["Ada", "Алла", "alla"],
  ["Iris", "Вера", "vera"],
  ["Sofia", "Софья", "sofia"],
  ["Marta", "Марта", "marta"],
  ["Clara", "Дарья", "daria"],
  ["Vera", "Лидия", "lidia"],
  ["Eva", "Ева", "eva"],
  ["Nina", "Нина", "nina"],
] as const;

const LAST_NAMES = [
  ["Pavlou", "Павлова", "pavlova"],
  ["Kyriakou", "Сидорова", "sidorova"],
  ["Lambert", "Белова", "belova"],
  ["Rossi", "Семенова", "semenova"],
  ["Lopes", "Жукова", "zhukova"],
  ["Meyer", "Макарова", "makarova"],
  ["Keller", "Кудрявцева", "kudryavtseva"],
  ["Costa", "Соловьёва", "solovyova"],
  ["Eriksen", "Калинина", "kalinina"],
  ["Jensen", "Осипова", "osipova"],
  ["König", "Тихонова", "tikhonova"],
  ["Fischer", "Громова", "gromova"],
  ["Marin", "Лапина", "lapina"],
] as const;

const HOLDER_COUNT = 53;
const USER_COUNT = 51;

const GENERATED_PEOPLE = Array.from({ length: HOLDER_COUNT + USER_COUNT }, (_, index) => {
  const [first, russianFirst, firstLogin] =
    FIRST_NAMES[index % FIRST_NAMES.length] ?? FIRST_NAMES[0];
  const [last, russianLast, lastLogin] =
    LAST_NAMES[Math.floor(index / FIRST_NAMES.length)] ?? LAST_NAMES[0];
  const holder = index < HOLDER_COUNT;
  const number = holder ? index + 1 : index - HOLDER_COUNT + 9;
  return {
    id: 1000 + index,
    login: `${holder ? "holder" : "user"}.${number}`,
    name: `${holder ? "Holder" : "User"} ${number}`,
    english: {
      name: `${first} ${last}`,
      login: `${first}.${last.normalize("NFD").replace(/\p{M}/gu, "")}`.toLowerCase(),
    },
    russian: { name: `${russianFirst} ${russianLast}`, login: `${firstLogin}.${lastLogin}` },
    title: ENGINEER,
    team: PLATFORM,
  };
});

const PEOPLE_BY_ID = new Map([...PEOPLE, ...GENERATED_PEOPLE].map((person) => [person.id, person]));
const PEOPLE_BY_LOGIN = new Map(
  [...PEOPLE_BY_ID.values()].flatMap((person) =>
    [person.login, person.english.login, person.russian.login ?? person.login].map((login) => [
      login,
      person,
    ]),
  ),
);
const PEOPLE_BY_NAME = new Map([...PEOPLE_BY_ID.values()].map((person) => [person.name, person]));
const LOGIN_ALIASES = new Map([
  ["alex.miller", "alex.contractor"],
  ["dmitry.contractor", "dmitry.volkov"],
  ["maria.owner", "maria.orlova"],
  ["roman.grigoriev", "roman.grigoryev"],
  ["s.lebedeva", "svetlana.lebedeva"],
]);
const NAME_ALIASES = new Map([
  ["Alex Contractor", "Alex Miller"],
  ["Roman Grigoriev", "Roman Grigoryev"],
]);

function demoPerson(login: string): DemoPerson | undefined {
  return PEOPLE_BY_LOGIN.get(LOGIN_ALIASES.get(login) ?? login);
}

function getIdentity(person: DemoPerson, language: DemoLanguage): { login: string; name: string } {
  return language === "en"
    ? person.english
    : { login: person.russian.login ?? person.login, name: person.russian.name };
}

export function getDemoPersonById(id: number): PersonDirectoryItem | undefined {
  if (import.meta.env.MODE !== "demo") return undefined;
  const person = PEOPLE_BY_ID.get(id);
  if (!person) return undefined;
  return {
    id,
    kind: id === 11 ? "guest" : "employee",
    status: id === 10 || id === 11 ? "pending" : "active",
    login: person.login,
    fullName: person.name,
    email: `${person.login}@example.com`,
    title: person.title.en,
    team: person.team.en,
  };
}

export function withDemoDirectory(
  directory: readonly PersonDirectoryItem[],
): readonly PersonDirectoryItem[] {
  if (import.meta.env.MODE !== "demo") return directory;
  const existingIds = new Set(directory.map((person) => person.id));
  return [
    ...directory,
    ...PEOPLE.filter((person) => person.id > 9 && !existingIds.has(person.id)).flatMap(
      ({ id }) => getDemoPersonById(id) ?? [],
    ),
  ];
}

export function demoPersonId(login: string, defaultId: number): number {
  return import.meta.env.MODE === "demo" ? (demoPerson(login)?.id ?? defaultId) : defaultId;
}

const LOGIN_FIELDS = new Set(["login", "actorLogin", "personLogin", "targetLogin"]);
const NAME_FIELDS = new Set([
  "fullName",
  "name",
  "actorName",
  "personName",
  "targetName",
  "approvedBy",
  "person",
]);

function localizeField(key: string, value: string, language: DemoLanguage): string {
  if (LOGIN_FIELDS.has(key)) {
    const person = demoPerson(value);
    return person ? getIdentity(person, language).login : value;
  }
  if (NAME_FIELDS.has(key)) {
    const person = PEOPLE_BY_NAME.get(NAME_ALIASES.get(value) ?? value);
    return person ? getIdentity(person, language).name : value;
  }
  if (key === "email") {
    const [login, domain] = value.split("@");
    const person = login && demoPerson(login);
    if (person && domain) return `${getIdentity(person, language).login}@${domain}`;
  }
  return value;
}

export function localizeDemoPerson(record: Record<string, unknown>, locale: Locale): void {
  const login = record.login ?? record.personLogin;
  const person = typeof login === "string" ? demoPerson(login) : undefined;
  const language = demoLanguage(locale);
  if (person) {
    if (typeof record.id === "number" && typeof record.fullName === "string") record.id = person.id;
    if (typeof record.personId === "number") record.personId = person.id;
    if (typeof record.title === "string") record.title = person.title[language];
    if (typeof record.team === "string") record.team = person.team[language];
  }
  if (typeof record.actorId === "number" && typeof record.actorLogin === "string") {
    record.actorId = demoPerson(record.actorLogin)?.id ?? record.actorId;
  }
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") record[key] = localizeField(key, value, language);
  }
}

export function matchesMockPersonSearch(
  query: string,
  fields: {
    fullName?: string;
    login?: string;
    email?: string;
    name?: string;
    actorLogin?: string;
    actorName?: string;
  },
): boolean {
  const language = getDemoLanguage();
  const { fullName, login, email, name, actorLogin, actorName } = fields;
  const values = { fullName, login, email, name, actorLogin, actorName };
  return Object.entries(values)
    .map(([key, value]) => (language && value ? localizeField(key, value, language) : value))
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(query);
}

export function mockPersonLogin(login: string): string {
  const language = getDemoLanguage();
  return language ? localizeField("login", login, language) : login;
}

export function mockPersonEmail(email: string | undefined): string | undefined {
  const language = getDemoLanguage();
  return language && email ? localizeField("email", email, language) : email;
}

function getDemoLanguage(): DemoLanguage | undefined {
  return import.meta.env.MODE === "demo" ? demoLanguage(readMockLocale() ?? "en") : undefined;
}
