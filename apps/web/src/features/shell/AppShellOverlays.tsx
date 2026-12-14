// One chunk for everything the shell opens on demand: importing each from its own module,
// or `@dopusk/ui` lazily, splits the bundle into many small chunks.
export { SearchModal, SlideDrawer } from "@dopusk/ui";
export { MyAgentCredentialsPanel } from "../sessions/MyAgentCredentialsPanel";
export { MySessionsPanel } from "../sessions/MySessionsPanel";
export { UsageStatisticsNotice } from "../settings/UsageStatisticsNotice";
