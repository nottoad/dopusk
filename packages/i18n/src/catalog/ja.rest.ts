import { applications } from "./ja/applications";
import { approvals } from "./ja/approvals";
import { audit } from "./ja/audit";
import { bundles } from "./ja/bundles";
import { cart } from "./ja/cart";
import { catalog } from "./ja/catalog";
import { catalogAdmin } from "./ja/catalogAdmin";
import { catalogImport } from "./ja/catalogImport";
import { coverage } from "./ja/coverage";
import { drift } from "./ja/drift";
import { github } from "./ja/github";
import { hierarchy } from "./ja/hierarchy";
import { kit } from "./ja/kit";
import { metrics } from "./ja/metrics";
import { myAccess } from "./ja/myAccess";
import { offboarding } from "./ja/offboarding";
import { onboarding } from "./ja/onboarding";
import { panelSystems } from "./ja/panelSystems";
import { people } from "./ja/people";
import { peopleImport } from "./ja/peopleImport";
import { recertification } from "./ja/recertification";
import { requestForm } from "./ja/requestForm";
import { requests } from "./ja/requests";
import { resourceCard } from "./ja/resourceCard";
import { serviceIdentities } from "./ja/serviceIdentities";
import { settings } from "./ja/settings";
import { setup } from "./ja/setup";
import { ssh } from "./ja/ssh";
import { systemDetail } from "./ja/systemDetail";
import { systems } from "./ja/systems";
import { users } from "./ja/users";
import { vpn } from "./ja/vpn";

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

export const jaRest = {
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
