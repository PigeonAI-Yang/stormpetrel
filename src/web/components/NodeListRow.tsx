import type { NodeProbeResult, PilotPublicModel, PilotPublicNode, UpdatePilotNodeRequest } from "../../shared/pilot";
import { formatDateTime } from "../format";

interface NodeListRowProps {
  readonly model: PilotPublicModel;
  readonly node: PilotPublicNode;
  readonly probe: NodeProbeResult | undefined;
  readonly pending: boolean;
  readonly checkingAll: boolean;
  readonly mutating: boolean;
  readonly onCheckNode: (nodeId: string) => void;
  readonly onUpdateNode: (nodeId: string, input: UpdatePilotNodeRequest) => void;
}

function chainNote(model: PilotPublicModel, node: PilotPublicNode): string {
  const chain = model.config.chains.find((candidate) => candidate.landingNodeId === node.id);
  if (chain !== undefined) {
    const relay = model.config.nodes.find((candidate) => candidate.id === chain.relayNodeId);
    return `经 ${relay?.name ?? "未知中转"} 中转`;
  }
  if (node.role === "relay") {
    return "中转机器";
  }
  if (node.role === "landing") {
    return "落地机器";
  }
  return "直连机器";
}

function latencyClass(probe: NodeProbeResult | undefined): string {
  if (probe?.alive !== true || probe.delayMs === null) {
    return "latency-value latency-bad";
  }
  if (probe.delayMs < 120) {
    return "latency-value latency-good";
  }
  if (probe.delayMs < 300) {
    return "latency-value latency-warn";
  }
  return "latency-value latency-bad";
}

function statusText(probe: NodeProbeResult | undefined, pending: boolean): string {
  if (pending) {
    return "测速中";
  }
  if (probe === undefined) {
    return "未测速";
  }
  return probe.alive ? "在线" : "离线";
}

export function NodeListRow({
  model,
  node,
  probe,
  pending,
  checkingAll,
  mutating,
  onCheckNode,
  onUpdateNode
}: NodeListRowProps) {
  const online = probe?.alive === true;
  const latency = online && probe.delayMs !== null ? `${probe.delayMs} ms` : "—";
  return (
    <div className="node-list-row">
      <div className="node-identity">
        <span className={online ? "state-dot status-dot-ok" : probe === undefined ? "state-dot status-dot-idle" : "state-dot status-dot-bad"} />
        <div>
          <strong>{node.name}</strong>
          <small>{chainNote(model, node)} · {node.type}</small>
        </div>
      </div>
      <div className="node-status-cell">
        <span>{statusText(probe, pending)}</span>
        <small title={probe === undefined ? "尚未检查" : formatDateTime(probe.checkedAt)}>
          {probe === undefined ? "等待巡检" : formatDateTime(probe.checkedAt)}
        </small>
      </div>
      <div className={latencyClass(probe)}>{latency}</div>
      <div className="node-ip-cell">{probe?.exitIp ?? "未知"}</div>
      <div><span className="region-tag">{probe?.exitCountry ?? "未知"}</span></div>
      <div>
        <select
          className="role-select"
          value={node.role}
          disabled={mutating}
          aria-label={`${node.name} 用途`}
          onChange={(event) => onUpdateNode(node.id, { role: event.target.value as PilotPublicNode["role"] })}
        >
          <option value="direct">直连</option>
          <option value="relay">中转</option>
          <option value="landing">落地</option>
        </select>
      </div>
      <div>
        <button type="button" className="row-action" disabled={pending || checkingAll} onClick={() => onCheckNode(node.id)}>
          {pending ? "测速中…" : "测速"}
        </button>
      </div>
    </div>
  );
}
