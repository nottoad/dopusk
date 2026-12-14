import { applications } from "./zh/applications";
import { approvals } from "./zh/approvals";
import { audit } from "./zh/audit";
import { bundles } from "./zh/bundles";
import { cart } from "./zh/cart";
import { catalog } from "./zh/catalog";
import { catalogAdmin } from "./zh/catalogAdmin";
import { catalogImport } from "./zh/catalogImport";
import { coverage } from "./zh/coverage";
import { drift } from "./zh/drift";
import { github } from "./zh/github";
import { hierarchy } from "./zh/hierarchy";
import { kit } from "./zh/kit";
import { metrics } from "./zh/metrics";
import { myAccess } from "./zh/myAccess";
import { offboarding } from "./zh/offboarding";
import { onboarding } from "./zh/onboarding";
import { panelSystems } from "./zh/panelSystems";
import { people } from "./zh/people";
import { peopleImport } from "./zh/peopleImport";
import { recertification } from "./zh/recertification";
import { requestForm } from "./zh/requestForm";
import { requests } from "./zh/requests";
import { resourceCard } from "./zh/resourceCard";
import { serviceIdentities } from "./zh/serviceIdentities";
import { settings } from "./zh/settings";
import { setup } from "./zh/setup";
import { ssh } from "./zh/ssh";
import { systemDetail } from "./zh/systemDetail";
import { systems } from "./zh/systems";
import { users } from "./zh/users";
import { vpn } from "./zh/vpn";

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

export const zhRest = {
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
