// What the shell opens on demand is loaded through this module: a lazy `import("@dopusk/ui")`
// would pull the whole UI kit into the entry bundle.
export { SearchModal, SlideDrawer } from "@dopusk/ui";
export { MyAgentCredentialsPanel } from "../sessions/MyAgentCredentialsPanel";
export { MySessionsPanel } from "../sessions/MySessionsPanel";
export { UsageStatisticsNotice } from "../settings/UsageStatisticsNotice";
