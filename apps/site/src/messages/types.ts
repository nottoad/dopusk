import type { ConnectorKind, FeatureArtKind } from "@dopusk/ui/art";
import type { IconName } from "../icons.ts";

export type Locale = "en" | "ru" | "zh-Hans" | "ja";

/** A file or, with a trailing slash, a directory of the repository. */
interface RepoLink {
  label: string;
  path: string;
}

/** A documentation page (and optional heading fragment) on docs.dopusk.dev. */
interface DocsLink {
  label: string;
  docs: string;
}

export type ExternalLink = RepoLink | DocsLink | { label: string; href: string };

type FeatureCard = ({ art: FeatureArtKind } | { icon: IconName }) & {
  title: string;
  text: string;
};

type ConnectorCard = ({ kind: ConnectorKind } | { id: string; icon: IconName }) & {
  title: string;
  badge: string;
  text: string;
  link: DocsLink;
};

interface Screen {
  id: string;
  label: string;
  caption: string;
  file: string;
  alt: string;
}

/** Screens one audience works with; the first one opens by default. */
interface ScreenGroup {
  id: string;
  icon: IconName;
  label: string;
  hint: string;
  screens: Screen[];
}

interface SetupStep {
  title: string;
  text: string;
}

export interface ArchLabels {
  ariaLabel: string;
  https: string;
  sql: string;
  oidc: string;
  browser: string;
  browserSub: string;
  api: string;
  apiSub: string;
  idp: string;
  idpSub: string;
  db: string;
  dbSub: string;
  dbNote: string;
  worker: string;
  workerSub: string;
  systems: string;
  systemsSub: string;
  systemsExamples: string;
  notify: string;
  notifySub: string;
}

interface InstallMethod {
  id: string;
  icon: IconName;
  label: string;
  summary: string;
  commands?: string[];
  link: ExternalLink;
}

/** Copy of one locale. Inline `code` in backticks is rendered in mono; everything else is text. */
export interface Messages {
  locale: Locale;
  path: string;
  ogLocale: string;
  /** Link preview in `public/`, built by `scripts/social.ts`. */
  ogImage: string;
  languageName: string;
  languageLabel: string;
  meta: { title: string; description: string };
  skip: string;
  theme: { label: string; system: string; light: string; dark: string };
  nav: {
    label: string;
    screens: string;
    features: string;
    connectors: string;
    runs: string;
    install: string;
    setup: string;
    docs: string;
    star: string;
  };
  hero: {
    eyebrow: string;
    title: string;
    lead: string;
    primary: string;
    secondary: string;
    demo: string;
    status: string;
    artLabel: string;
    imageAlt: string;
    stations: readonly [string, string, string, string, string];
  };
  panel: {
    eyebrow: string;
    title: string;
    lead: string;
    switcherLabel: string;
    groups: ScreenGroup[];
  };
  features: {
    eyebrow: string;
    title: string;
    lead: string;
    cards: FeatureCard[];
  };
  connectors: {
    eyebrow: string;
    title: string;
    lead: string;
    items: ConnectorCard[];
  };
  runs: {
    eyebrow: string;
    title: string;
    lead: string;
    arch: ArchLabels;
    facts: string[];
    link: RepoLink | DocsLink;
  };
  install: {
    eyebrow: string;
    title: string;
    lead: string;
    switcherLabel: string;
    methods: InstallMethod[];
  };
  setup: {
    eyebrow: string;
    title: string;
    lead: string;
    steps: readonly [SetupStep, SetupStep, SetupStep, SetupStep];
    result: { title: string; text: string };
    screen: { label: string; alt: string };
    link: RepoLink | DocsLink;
  };
  docs: {
    title: string;
    note?: string;
    groups: { title: string; links: (RepoLink | DocsLink)[] }[];
  };
  footer: {
    license: string;
    copyright: string;
    github: string;
    security: string;
    privacy: string;
  };
  notFound: { title: string; text: string; home: string };
}
