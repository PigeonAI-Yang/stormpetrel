import type { NodeProbeResult, PilotPublicModel } from "../../shared/pilot";
import { exitCountryLabel, simpleNodeRegion } from "../../shared/simple-mode";
import { targetName } from "../workflow-targets";

function currentTarget(model: PilotPublicModel): { readonly name: string; readonly probe: NodeProbeResult | undefined } {
  const targetId = model.config.dailyFailover.primaryId;
  const node = model.config.nodes.find((candidate) => candidate.id === targetId);
  if (node !== undefined) {
    return { name: node.name, probe: model.statuses[node.id] };
  }
  const chain = model.config.chains.find((candidate) => candidate.id === targetId);
  if (chain !== undefined) {
    return { name: chain.name, probe: model.statuses[chain.landingNodeId] };
  }
  return { name: targetName(model.config, targetId), probe: undefined };
}

export function SimpleCurrentExit({ model, checking }: { readonly model: PilotPublicModel; readonly checking: boolean }) {
  const target = currentTarget(model);
  const actualCountry = exitCountryLabel(target.probe?.exitCountry ?? null) ?? "未知";
  const latency = target.probe?.alive === true && target.probe.delayMs !== null ? `${target.probe.delayMs} ms` : checking ? "测速中" : "未知";
  return (
    <dl className="simple-exit-grid">
      <div><dt>当前出口</dt><dd>{target.name}</dd></div>
      <div><dt>节点写着</dt><dd>{simpleNodeRegion(target.name) ?? "未知"}</dd></div>
      <div><dt>实际归属</dt><dd>{actualCountry}{target.probe?.exitIp == null ? "" : ` · ${target.probe.exitIp}`}</dd></div>
      <div><dt>当前延迟</dt><dd>{latency}</dd></div>
    </dl>
  );
}
