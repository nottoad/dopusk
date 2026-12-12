import type { TranslationKey } from "./en";

import { app } from "./ja/app";
import { applications } from "./ja/applications";
import { approvals } from "./ja/approvals";
import { audit } from "./ja/audit";
import { auth } from "./ja/auth";
import { bundles } from "./ja/bundles";
import { cart } from "./ja/cart";
import { catalog } from "./ja/catalog";
import { catalogAdmin } from "./ja/catalogAdmin";
import { catalogImport } from "./ja/catalogImport";
import { common } from "./ja/common";
import { coverage } from "./ja/coverage";
import { demo } from "./ja/demo";
import { drift } from "./ja/drift";
import { email } from "./ja/email";
import { github } from "./ja/github";
import { hierarchy } from "./ja/hierarchy";
import { home } from "./ja/home";
import { kit } from "./ja/kit";
import { metrics } from "./ja/metrics";
import { myAccess } from "./ja/myAccess";
import { nav } from "./ja/nav";
import { notify } from "./ja/notify";
import { offboarding } from "./ja/offboarding";
import { onboarding } from "./ja/onboarding";
import { panelSystems } from "./ja/panelSystems";
import { people } from "./ja/people";
import { peopleImport } from "./ja/peopleImport";
import { reason } from "./ja/reason";
import { recertification } from "./ja/recertification";
import { requestForm } from "./ja/requestForm";
import { requests } from "./ja/requests";
import { resourceCard } from "./ja/resourceCard";
import { serviceIdentities } from "./ja/serviceIdentities";
import { settings } from "./ja/settings";
import { setup } from "./ja/setup";
import { shell } from "./ja/shell";
import { ssh } from "./ja/ssh";
import { state } from "./ja/state";
import { status } from "./ja/status";
import { systemDetail } from "./ja/systemDetail";
import { systems } from "./ja/systems";
import { users } from "./ja/users";
import { vpn } from "./ja/vpn";

export const ja = {
  ...app,
  ...applications,
  ...approvals,
  ...audit,
  ...auth,
  ...bundles,
  ...cart,
  ...catalog,
  ...catalogAdmin,
  ...catalogImport,
  ...common,
  ...coverage,
  ...demo,
  ...drift,
  ...email,
  ...github,
  ...hierarchy,
  ...home,
  ...kit,
  ...metrics,
  ...myAccess,
  ...nav,
  ...notify,
  ...panelSystems,
  ...offboarding,
  ...onboarding,
  ...people,
  ...peopleImport,
  ...reason,
  ...recertification,
  ...requestForm,
  ...requests,
  ...resourceCard,
  ...serviceIdentities,
  ...settings,
  ...setup,
  ...shell,
  ...ssh,
  ...state,
  ...status,
  ...systemDetail,
  ...systems,
  ...users,
  ...vpn,
} as const satisfies Record<TranslationKey, string>;
