import type { TranslationKey } from "./en";

import { app } from "./zh/app";
import { applications } from "./zh/applications";
import { approvals } from "./zh/approvals";
import { audit } from "./zh/audit";
import { auth } from "./zh/auth";
import { bundles } from "./zh/bundles";
import { cart } from "./zh/cart";
import { catalog } from "./zh/catalog";
import { catalogAdmin } from "./zh/catalogAdmin";
import { catalogImport } from "./zh/catalogImport";
import { common } from "./zh/common";
import { coverage } from "./zh/coverage";
import { demo } from "./zh/demo";
import { drift } from "./zh/drift";
import { email } from "./zh/email";
import { github } from "./zh/github";
import { hierarchy } from "./zh/hierarchy";
import { home } from "./zh/home";
import { kit } from "./zh/kit";
import { metrics } from "./zh/metrics";
import { myAccess } from "./zh/myAccess";
import { nav } from "./zh/nav";
import { notify } from "./zh/notify";
import { offboarding } from "./zh/offboarding";
import { onboarding } from "./zh/onboarding";
import { panelSystems } from "./zh/panelSystems";
import { people } from "./zh/people";
import { peopleImport } from "./zh/peopleImport";
import { reason } from "./zh/reason";
import { recertification } from "./zh/recertification";
import { requestForm } from "./zh/requestForm";
import { requests } from "./zh/requests";
import { resourceCard } from "./zh/resourceCard";
import { serviceIdentities } from "./zh/serviceIdentities";
import { settings } from "./zh/settings";
import { setup } from "./zh/setup";
import { shell } from "./zh/shell";
import { ssh } from "./zh/ssh";
import { state } from "./zh/state";
import { status } from "./zh/status";
import { systemDetail } from "./zh/systemDetail";
import { systems } from "./zh/systems";
import { users } from "./zh/users";
import { vpn } from "./zh/vpn";

export const zh = {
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
