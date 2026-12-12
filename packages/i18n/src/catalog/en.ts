import { app } from "./en/app";
import { applications } from "./en/applications";
import { approvals } from "./en/approvals";
import { audit } from "./en/audit";
import { auth } from "./en/auth";
import { bundles } from "./en/bundles";
import { cart } from "./en/cart";
import { catalog } from "./en/catalog";
import { catalogAdmin } from "./en/catalogAdmin";
import { catalogImport } from "./en/catalogImport";
import { common } from "./en/common";
import { coverage } from "./en/coverage";
import { demo } from "./en/demo";
import { drift } from "./en/drift";
import { email } from "./en/email";
import { github } from "./en/github";
import { hierarchy } from "./en/hierarchy";
import { home } from "./en/home";
import { kit } from "./en/kit";
import { metrics } from "./en/metrics";
import { myAccess } from "./en/myAccess";
import { nav } from "./en/nav";
import { notify } from "./en/notify";
import { offboarding } from "./en/offboarding";
import { onboarding } from "./en/onboarding";
import { panelSystems } from "./en/panelSystems";
import { people } from "./en/people";
import { peopleImport } from "./en/peopleImport";
import { reason } from "./en/reason";
import { recertification } from "./en/recertification";
import { requestForm } from "./en/requestForm";
import { requests } from "./en/requests";
import { resourceCard } from "./en/resourceCard";
import { serviceIdentities } from "./en/serviceIdentities";
import { settings } from "./en/settings";
import { setup } from "./en/setup";
import { shell } from "./en/shell";
import { ssh } from "./en/ssh";
import { state } from "./en/state";
import { status } from "./en/status";
import { systemDetail } from "./en/systemDetail";
import { systems } from "./en/systems";
import { users } from "./en/users";
import { vpn } from "./en/vpn";

export const en = {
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
} as const;

export type TranslationKey = keyof typeof en;
