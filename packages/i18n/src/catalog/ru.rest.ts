import { applications } from "./ru/applications";
import { approvals } from "./ru/approvals";
import { audit } from "./ru/audit";
import { bundles } from "./ru/bundles";
import { cart } from "./ru/cart";
import { catalog } from "./ru/catalog";
import { catalogAdmin } from "./ru/catalogAdmin";
import { catalogImport } from "./ru/catalogImport";
import { coverage } from "./ru/coverage";
import { drift } from "./ru/drift";
import { github } from "./ru/github";
import { hierarchy } from "./ru/hierarchy";
import { kit } from "./ru/kit";
import { metrics } from "./ru/metrics";
import { myAccess } from "./ru/myAccess";
import { offboarding } from "./ru/offboarding";
import { onboarding } from "./ru/onboarding";
import { panelSystems } from "./ru/panelSystems";
import { people } from "./ru/people";
import { peopleImport } from "./ru/peopleImport";
import { recertification } from "./ru/recertification";
import { requestForm } from "./ru/requestForm";
import { requests } from "./ru/requests";
import { resourceCard } from "./ru/resourceCard";
import { serviceIdentities } from "./ru/serviceIdentities";
import { settings } from "./ru/settings";
import { setup } from "./ru/setup";
import { ssh } from "./ru/ssh";
import { systemDetail } from "./ru/systemDetail";
import { systems } from "./ru/systems";
import { users } from "./ru/users";
import { vpn } from "./ru/vpn";

// The keys copied into the core catalog stay out of this one.
const {
  "catalog.systemFilterAll": _systemFilterAll,
  "catalog.systemFilterLabel": _systemFilterLabel,
  ...catalogRest
} = catalog;
const {
  "kit.state.forbiddenTitle": _stateForbiddenTitle,
  "kit.state.notfoundTitle": _stateNotfoundTitle,
  ...kitRest
} = kit;
const {
  "myAccess.emptyAction": _emptyAction,
  "myAccess.emptyTitle": _emptyTitle,
  "myAccess.now.expiringFew": _nowExpiringFew,
  "myAccess.now.expiringOne": _nowExpiringOne,
  "myAccess.now.expiringOther": _nowExpiringOther,
  "myAccess.now.title": _nowTitle,
  ...myAccessRest
} = myAccess;
const { "requests.requestAccess": _requestAccess, ...requestsRest } = requests;
const {
  "settings.language.en": _languageEn,
  "settings.language.ja": _languageJa,
  "settings.language.ru": _languageRu,
  "settings.language.zh": _languageZh,
  ...settingsRest
} = settings;
const {
  "systems.allApplications": _allApplications,
  "systems.kind.code": _kindCode,
  "systems.kind.database": _kindDatabase,
  "systems.kind.identity": _kindIdentity,
  "systems.kind.infrastructure": _kindInfrastructure,
  "systems.kind.network": _kindNetwork,
  "systems.kind.other": _kindOther,
  ...systemsRest
} = systems;

export const ruRest = {
  ...applications,
  ...approvals,
  ...audit,
  ...bundles,
  ...cart,
  ...catalogRest,
  ...catalogAdmin,
  ...catalogImport,
  ...coverage,
  ...drift,
  ...github,
  ...hierarchy,
  ...kitRest,
  ...metrics,
  ...myAccessRest,
  ...offboarding,
  ...onboarding,
  ...panelSystems,
  ...people,
  ...peopleImport,
  ...recertification,
  ...requestForm,
  ...requestsRest,
  ...resourceCard,
  ...serviceIdentities,
  ...settingsRest,
  ...setup,
  ...ssh,
  ...systemDetail,
  ...systemsRest,
  ...users,
  ...vpn,
} as const;
