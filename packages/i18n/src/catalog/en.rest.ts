import { applications } from "./en/applications";
import { approvals } from "./en/approvals";
import { audit } from "./en/audit";
import { bundles } from "./en/bundles";
import { cart } from "./en/cart";
import { catalog } from "./en/catalog";
import { catalogAdmin } from "./en/catalogAdmin";
import { catalogImport } from "./en/catalogImport";
import { coverage } from "./en/coverage";
import { drift } from "./en/drift";
import { github } from "./en/github";
import { hierarchy } from "./en/hierarchy";
import { kit } from "./en/kit";
import { metrics } from "./en/metrics";
import { myAccess } from "./en/myAccess";
import { offboarding } from "./en/offboarding";
import { onboarding } from "./en/onboarding";
import { panelSystems } from "./en/panelSystems";
import { people } from "./en/people";
import { peopleImport } from "./en/peopleImport";
import { recertification } from "./en/recertification";
import { requestForm } from "./en/requestForm";
import { requests } from "./en/requests";
import { resourceCard } from "./en/resourceCard";
import { serviceIdentities } from "./en/serviceIdentities";
import { settings } from "./en/settings";
import { setup } from "./en/setup";
import { ssh } from "./en/ssh";
import { systemDetail } from "./en/systemDetail";
import { systems } from "./en/systems";
import { users } from "./en/users";
import { vpn } from "./en/vpn";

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

export const enRest = {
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
