import { useMemo } from "react";
import type { PilotPublicModel } from "../../shared/pilot";
import { buildSimpleNodeEntries, exitCountryLabel, type SimpleNodeEntry } from "../../shared/simple-mode";

interface SimpleNodeListProps {
  readonly model: PilotPublicModel;
  readonly selectedNodeId: string | null;
  readonly checkingAll: boolean;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly busy: boolean;
  readonly onSelect: (nodeId: string) => void;
}

function probeText(entry: SimpleNodeEntry, pending: boolean): string {
  if (pending) {
    return "测速中";
  }
  if (entry.probe === undefined) {
    return "还没测";
  }
  if (!entry.probe.alive) {
    return "连不上";
  }
  return entry.latencyMs === null ? "在线" : `${entry.latencyMs} ms`;
}

function probeClass(entry: SimpleNodeEntry, pending: boolean): string {
  if (pending || entry.probe === undefined) {
    return "simple-node-latency simple-latency-idle";
  }
  if (!entry.probe.alive) {
    return "simple-node-latency simple-latency-bad";
  }
  if (entry.latencyMs !== null && entry.latencyMs < 180) {
    return "simple-node-latency simple-latency-good";
  }
  return "simple-node-latency simple-latency-warn";
}

export function SimpleNodeList({
  model,
  selectedNodeId,
  checkingAll,
  pendingNodeIds,
  busy,
  onSelect
}: SimpleNodeListProps) {
  const entries = useMemo(
    () => buildSimpleNodeEntries(model.config.nodes, model.statuses),
    [model.config.nodes, model.statuses]
  );

  if (entries.length === 0) {
    return (
      <div className="simple-empty-inline" role="status">
        这次导入里没有找到能直接使用的节点。请检查 Clash Verge 配置后重新导入。
      </div>
    );
  }

  return (
    <div className="simple-node-list" aria-live="polite">
      {entries.map((entry) => {
        const pending = checkingAll || pendingNodeIds.has(entry.node.id);
        const selected = selectedNodeId === entry.node.id;
        const actualCountry = exitCountryLabel(entry.probe?.exitCountry ?? null) ?? "未知";
        return (
          <button
            type="button"
            key={entry.node.id}
            className={selected ? "simple-node-row simple-node-row-selected" : "simple-node-row"}
            disabled={busy}
            aria-pressed={selected}
            onClick={() => onSelect(entry.node.id)}
          >
            <span className="simple-node-main">
              <span className="simple-node-title-line">
                <strong>{entry.node.name}</strong>
                {entry.recommended ? <span className="simple-badge simple-badge-recommend">推荐</span> : null}
                {selected ? <span className="simple-badge">正在用</span> : null}
              </span>
              <span className="simple-node-subtitle">
                写着：{entry.regionLabel ?? "未知"} · 实际：{actualCountry}
                {entry.probe?.exitIp === null || entry.probe?.exitIp === undefined ? "" : ` · ${entry.probe.exitIp}`}
              </span>
            </span>
            <span className={probeClass(entry, pending)}>{probeText(entry, pending)}</span>
          </button>
        );
      })}
    </div>
  );
}
