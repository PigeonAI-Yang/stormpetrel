import { useMemo, useState } from "react";
import type {
  CreatePilotChainRequest,
  PilotPublicConfig,
  PilotPublicNode,
  UpdatePilotChainRequest,
  UpdatePilotNodeRequest
} from "../../shared/pilot";
import { nodeName } from "../workflow-targets";

interface ChainBuilderProps {
  readonly config: PilotPublicConfig;
  readonly busy: boolean;
  readonly onCreateChain: (input: CreatePilotChainRequest) => void;
  readonly onUpdateChain: (chainId: string, input: UpdatePilotChainRequest) => void;
  readonly onDeleteChain: (chainId: string) => void;
  readonly onUpdateNode: (nodeId: string, input: UpdatePilotNodeRequest) => void;
}

function roleLabel(role: PilotPublicNode["role"]): string {
  if (role === "relay") {
    return "中转机";
  }
  if (role === "landing") {
    return "落地机";
  }
  return "普通节点";
}

function firstNodeId(nodes: readonly PilotPublicNode[], role: PilotPublicNode["role"], excludeId?: string): string {
  return nodes.find((node) => node.enabled && node.role === role && node.id !== excludeId)?.id
    ?? nodes.find((node) => node.enabled && node.id !== excludeId)?.id
    ?? "";
}

export function ChainBuilder({
  config,
  busy,
  onCreateChain,
  onUpdateChain,
  onDeleteChain,
  onUpdateNode
}: ChainBuilderProps) {
  const enabledNodes = useMemo(() => config.nodes.filter((node) => node.enabled), [config.nodes]);
  const initialRelayNodeId = firstNodeId(config.nodes, "relay");
  const [relayNodeId, setRelayNodeId] = useState(initialRelayNodeId);
  const [landingNodeId, setLandingNodeId] = useState(() => firstNodeId(config.nodes, "landing", initialRelayNodeId));
  const [customName, setCustomName] = useState("");
  const selectedRelay = enabledNodes.find((node) => node.id === relayNodeId);
  const selectedLanding = enabledNodes.find((node) => node.id === landingNodeId);
  const canCreate = selectedRelay !== undefined
    && selectedLanding !== undefined
    && selectedRelay.id !== selectedLanding.id
    && !busy;

  function createChain(): void {
    if (!canCreate) {
      return;
    }
    const name = customName.trim();
    onCreateChain({
      relayNodeId: selectedRelay.id,
      landingNodeId: selectedLanding.id,
      enabled: true,
      ...(name === "" ? {} : { name })
    });
    setCustomName("");
  }

  return (
    <section className="workflow-card" aria-labelledby="chain-builder-title">
      <div className="workflow-card-heading">
        <div>
          <p className="section-kicker">核心能力 1</p>
          <h3 id="chain-builder-title">中转 → 落地链搭建</h3>
          <p>选一台中转机先接住流量，再从落地机出海。保存后先预览，确认无误再应用。</p>
        </div>
      </div>

      <div className="chain-form">
        <label>
          <span>中转机</span>
          <select value={relayNodeId} disabled={busy} onChange={(event) => setRelayNodeId(event.target.value)}>
            <option value="">请选择中转机</option>
            {enabledNodes.map((node) => (
              <option key={`relay-${node.id}`} value={node.id} disabled={node.id === landingNodeId}>
                {node.name}（{roleLabel(node.role)}）
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>落地机</span>
          <select value={landingNodeId} disabled={busy} onChange={(event) => setLandingNodeId(event.target.value)}>
            <option value="">请选择落地机</option>
            {enabledNodes.map((node) => (
              <option key={`landing-${node.id}`} value={node.id} disabled={node.id === relayNodeId}>
                {node.name}（{roleLabel(node.role)}）
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>链路名称（可留空自动命名）</span>
          <input
            value={customName}
            disabled={busy}
            placeholder="例如：上海中转 → 美国落地"
            onChange={(event) => setCustomName(event.target.value)}
          />
        </label>
        <button type="button" className="button-primary" disabled={!canCreate} onClick={createChain}>
          添加中转链
        </button>
      </div>
      {selectedRelay?.id === landingNodeId ? (
        <p className="workflow-hint">中转机和落地机不能是同一台机器。</p>
      ) : null}

      <div className="chain-list" aria-label="当前中转链">
        {config.chains.length === 0 ? <p className="workflow-hint">还没有中转链。先选择两台机器创建第一条。</p> : null}
        {config.chains.map((chain) => (
          <article className="chain-row" key={chain.id}>
            <div className="chain-route">
              <strong>{chain.name}</strong>
              <span>{nodeName(config, chain.relayNodeId ?? null)} → {nodeName(config, chain.landingNodeId)}</span>
            </div>
            <label className="switch-line">
              <input
                type="checkbox"
                checked={chain.enabled}
                disabled={busy}
                onChange={(event) => onUpdateChain(chain.id, { enabled: event.target.checked })}
              />
              启用
            </label>
            <button type="button" className="button-danger" disabled={busy} onClick={() => onDeleteChain(chain.id)}>
              删除
            </button>
          </article>
        ))}
      </div>

      <details className="role-editor">
        <summary>节点用途设置</summary>
        <div className="role-grid">
          {config.nodes.map((node) => (
            <label key={`role-${node.id}`}>
              <span>{node.name}</span>
              <select
                value={node.role}
                disabled={busy}
                onChange={(event) => onUpdateNode(node.id, { role: event.target.value as PilotPublicNode["role"] })}
              >
                <option value="direct">普通节点</option>
                <option value="relay">中转机</option>
                <option value="landing">落地机</option>
              </select>
            </label>
          ))}
        </div>
      </details>
    </section>
  );
}
