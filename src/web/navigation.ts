export type WorkspaceTab = "overview" | "routing" | "nodes" | "settings";

export interface WorkspaceTabDefinition {
  readonly id: WorkspaceTab;
  readonly label: string;
  readonly subtitle: string;
}

export const workspaceTabs: readonly WorkspaceTabDefinition[] = [
  {
    id: "overview",
    label: "概览",
    subtitle: "一眼确认内核、出口与 AI 锁区状态"
  },
  {
    id: "routing",
    label: "中转与锁区",
    subtitle: "搭建中转链，锁定 AI 出口并配置自动备援"
  },
  {
    id: "nodes",
    label: "节点",
    subtitle: "巡检节点延迟、出口地区与用途分工"
  },
  {
    id: "settings",
    label: "设置与诊断",
    subtitle: "管理内核运行方式、系统接管与高级诊断"
  }
];

export function workspaceTabDefinition(tab: WorkspaceTab): WorkspaceTabDefinition {
  const fallback = workspaceTabs[0];
  if (fallback === undefined) {
    throw new Error("workspace tab definitions are missing");
  }
  return workspaceTabs.find((candidate) => candidate.id === tab) ?? fallback;
}
