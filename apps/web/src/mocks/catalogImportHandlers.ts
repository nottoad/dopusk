import type { ApprovalClass, ImportGroupPreviewItem } from "@dopusk/contract";

export interface SnapshotImportGroupDef extends Omit<ImportGroupPreviewItem, "state"> {
  excluded?: boolean;
  approvalClass?: ApprovalClass;
  perpetual?: boolean;
  defaultDays?: number;
}

export const gitLabImportSnapshotGroups: readonly SnapshotImportGroupDef[] = [
  {
    path: "group:engineering",
    name: "Engineering",
    roles: [],
    members: 8,
    parentPath: null,
    covered: 0,
    elevated: 0,
    onlyHere: 8,
    recommended: true,
    suggestedAccessLevel: "developer",
    suggestedMaxLevel: "maintainer",
  },
  {
    path: "group:engineering/core",
    name: "Core Repository",
    roles: ["maintainer"],
    members: 4,
    parentPath: "group:engineering",
    covered: 2,
    elevated: 1,
    onlyHere: 1,
    recommended: true,
    suggestedAccessLevel: "maintainer",
    suggestedMaxLevel: "maintainer",
    approvalClass: "privileged",
    perpetual: false,
    defaultDays: 30,
  },
  {
    path: "group:engineering/frontend",
    name: "Frontend Engineering",
    roles: ["developer"],
    members: 6,
    parentPath: "group:engineering",
    covered: 6,
    elevated: 0,
    onlyHere: 0,
    recommended: false,
    suggestedAccessLevel: null,
    suggestedMaxLevel: null,
    approvalClass: "standard",
    perpetual: true,
  },
  {
    path: "project:engineering/frontend/portal",
    name: "Portal",
    roles: [],
    members: 5,
    parentPath: "group:engineering/frontend",
    covered: 2,
    elevated: 1,
    onlyHere: 2,
    recommended: true,
    suggestedAccessLevel: "developer",
    suggestedMaxLevel: "maintainer",
  },
  {
    path: "project:platform/infra",
    name: "Platform Infrastructure",
    roles: ["developer"],
    members: 2,
    parentPath: null,
    covered: 0,
    elevated: 0,
    onlyHere: 2,
    recommended: true,
    suggestedAccessLevel: "developer",
    suggestedMaxLevel: "developer",
    approvalClass: "privileged",
    perpetual: false,
    defaultDays: 30,
  },
];
