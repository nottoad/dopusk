import type { TranslationKey } from "./en";

import { app } from "./ru/app";
import { applications } from "./ru/applications";
import { approvals } from "./ru/approvals";
import { audit } from "./ru/audit";
import { auth } from "./ru/auth";
import { bundles } from "./ru/bundles";
import { cart } from "./ru/cart";
import { catalog } from "./ru/catalog";
import { catalogAdmin } from "./ru/catalogAdmin";
import { catalogImport } from "./ru/catalogImport";
import { common } from "./ru/common";
import { coverage } from "./ru/coverage";
import { demo } from "./ru/demo";
import { drift } from "./ru/drift";
import { email } from "./ru/email";
import { github } from "./ru/github";
import { hierarchy } from "./ru/hierarchy";
import { home } from "./ru/home";
import { kit } from "./ru/kit";
import { metrics } from "./ru/metrics";
import { myAccess } from "./ru/myAccess";
import { nav } from "./ru/nav";
import { notify } from "./ru/notify";
import { offboarding } from "./ru/offboarding";
import { onboarding } from "./ru/onboarding";
import { panelSystems } from "./ru/panelSystems";
import { people } from "./ru/people";
import { peopleImport } from "./ru/peopleImport";
import { reason } from "./ru/reason";
import { recertification } from "./ru/recertification";
import { requestForm } from "./ru/requestForm";
import { requests } from "./ru/requests";
import { resourceCard } from "./ru/resourceCard";
import { serviceIdentities } from "./ru/serviceIdentities";
import { settings } from "./ru/settings";
import { setup } from "./ru/setup";
import { shell } from "./ru/shell";
import { ssh } from "./ru/ssh";
import { state } from "./ru/state";
import { status } from "./ru/status";
import { systemDetail } from "./ru/systemDetail";
import { systems } from "./ru/systems";
import { users } from "./ru/users";
import { vpn } from "./ru/vpn";

export const ru = {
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
