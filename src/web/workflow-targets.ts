import { aiServicePresets, type PilotPublicConfig } from "../shared/pilot";

export interface WorkflowTargetOption {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "chain" | "node";
  readonly enabled: boolean;
}

export const aiDomainPresets = aiServicePresets;

export function workflowTargets(config: PilotPublicConfig): readonly WorkflowTargetOption[] {
  const chainTargets = config.chains.map((chain) => ({
    id: chain.id,
    label: chain.name,
    detail: chain.relayNodeId === undefined ? "直连落地链" : "中转 → 落地链",
    kind: "chain" as const,
    enabled: chain.enabled
  }));
  const nodeTargets = config.nodes
    .filter((node) => node.role === "landing" || node.role === "direct")
    .map((node) => ({
      id: node.id,
      label: node.name,
      detail: node.role === "landing" ? "落地机" : "直连节点",
      kind: "node" as const,
      enabled: node.enabled
    }));
  return [...chainTargets, ...nodeTargets];
}

export function targetName(config: PilotPublicConfig, targetId: string): string {
  const chain = config.chains.find((entry) => entry.id === targetId);
  if (chain !== undefined) {
    return chain.name;
  }
  return config.nodes.find((entry) => entry.id === targetId)?.name ?? targetId;
}

export function nodeName(config: PilotPublicConfig, nodeId: string | null): string {
  if (nodeId === null) {
    return "无中转";
  }
  return config.nodes.find((entry) => entry.id === nodeId)?.name ?? nodeId;
}

export function isPresetSelected(preset: (typeof aiDomainPresets)[number], domains: readonly string[]): boolean {
  return preset.domains.every((domain) => domains.includes(domain));
}

export function togglePresetDomains(
  preset: (typeof aiDomainPresets)[number],
  domains: readonly string[],
  selected: boolean
): string[] {
  const next = new Set(domains);
  for (const domain of preset.domains) {
    if (selected) {
      next.add(domain);
    } else {
      next.delete(domain);
    }
  }
  return [...next];
}
