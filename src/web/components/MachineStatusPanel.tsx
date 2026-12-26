import type { NodeProbeResult, PilotModelResponse, PilotPublicModel, PilotPublicNode } from "../../shared/pilot";
import { formatDateTime } from "../format";
import type { QueryResult } from "../hooks";

interface MachineStatusPanelProps {
  readonly state: QueryResult<PilotModelResponse>;
  readonly controllerConnected: boolean | null;
  readonly importing: boolean;
  readonly checkingAll: boolean;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly onImport: () => void;
  readonly onCheckAll: () => void;
  readonly onCheckNode: (nodeId: string) => void;
}

function probeStatus(probe: NodeProbeResult | undefined): { label: string; className: string } {
  if (probe === undefined) {
    return { label: "未检查", className: "state-pill state-idle" };
  }
  return probe.alive
    ? { label: "可连接", className: "state-pill state-ok" }
    : { label: "连不上", className: "state-pill state-bad" };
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
  return "普通机器";
}

function latencyText(probe: NodeProbeResult | undefined): string {
  return probe?.alive === true && probe.delayMs !== null ? `${probe.delayMs} 毫秒` : "—";
}

function UnsupportedList({ model }: { readonly model: PilotPublicModel }) {
  if (model.unsupported.length === 0) {
    return null;
  }
  const visible = model.unsupported.slice(0, 5);
  return (
    <div className="inline-warning" role="status">
      <strong>{model.unsupported.length} 条配置没有导入。</strong>
      <ul>
        {visible.map((entry, index) => <li key={`${entry.name}-${index}`}>{entry.name}：{entry.reason}</li>)}
      </ul>
      {model.unsupported.length > visible.length ? <span>其余条目已记录在本地模型中。</span> : null}
    </div>
  );
}

export function MachineStatusPanel({
  state,
  controllerConnected,
  importing,
  checkingAll,
  pendingNodeIds,
  onImport,
  onCheckAll,
  onCheckNode
}: MachineStatusPanelProps) {
  const model = state.data?.model ?? null;

  if (state.status === "loading" && state.data === null) {
    return (
      <section className="panel-section" aria-label="机器状态">
        <div className="panel-heading"><h2>我的机器</h2></div>
        <div className="table-skeleton" />
      </section>
    );
  }

  if (model === null) {
    return (
      <section className="empty-state empty-state-large">
        <div className="status-orb status-orb-idle" aria-hidden="true" />
        <div>
          <h1>还没有导入机器</h1>
          <p>点击下方按钮读取 Clash Verge 正在使用的配置。导入只读取文件，不会改动它，也不会改变当前上网路线。</p>
          {state.error === null ? null : <p className="inline-error">{state.error}</p>}
          <button type="button" className="button-primary" disabled={importing} onClick={onImport}>
            {importing ? "正在导入…" : "导入 Clash 节点"}
          </button>
        </div>
      </section>
    );
  }

  const nodes = model.config.nodes;
  return (
    <section className="panel-section machine-panel" aria-label="机器状态">
      <div className="panel-heading machine-heading">
        <div>
          <p className="section-kicker">第一屏</p>
          <h1>我的机器</h1>
          <p className="muted-line">共 {nodes.length} 台机器，{model.config.chains.length} 条已有中转链路。检查只读，不会切换路线。</p>
        </div>
        <div className="heading-actions">
          <button type="button" className="button-secondary" disabled={importing} onClick={onImport}>
            {importing ? "正在导入…" : "重新导入"}
          </button>
          <button type="button" className="button-primary" disabled={checkingAll || nodes.length === 0} onClick={onCheckAll}>
            {checkingAll ? "正在检查…" : "全部重新检查"}
          </button>
        </div>
      </div>

      {controllerConnected === false ? (
        <div className="inline-warning" role="alert">
          现在连不到本机 Clash Verge 控制器。请确认 Clash Verge 正在运行；已有检查结果仍显示在下面。
        </div>
      ) : null}
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
      <UnsupportedList model={model} />

      {nodes.length === 0 ? (
        <div className="empty-inline">这份配置里没有可导入的机器。</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>机器</th>
                <th>状态</th>
                <th className="numeric">延迟</th>
                <th>出口 IP</th>
                <th>国家/地区</th>
                <th>上次检查</th>
                <th><span className="visually-hidden">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((node) => {
                const probe = model.statuses[node.id];
                const status = probeStatus(probe);
                const pending = pendingNodeIds.has(node.id);
                return (
                  <tr key={node.id}>
                    <td>
                      <div className="primary-cell">{node.name}</div>
                      <div className="secondary-cell">{chainNote(model, node)} · {node.type}</div>
                    </td>
                    <td>
                      <span className={status.className}>{pending ? "检查中" : status.label}</span>
                      {probe?.alive === false && probe.error !== null ? <div className="secondary-cell error-note">{probe.error}</div> : null}
                    </td>
                    <td className="numeric">{latencyText(probe)}</td>
                    <td>{probe?.exitIp ?? "未知"}</td>
                    <td>{probe?.exitCountry ?? "未知"}</td>
                    <td>{probe === undefined ? "尚未检查" : formatDateTime(probe.checkedAt)}</td>
                    <td>
                      <button type="button" className="row-action" disabled={pending || checkingAll} onClick={() => onCheckNode(node.id)}>
                        {pending ? "检查中…" : "重新检查"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted-line privacy-note">出口 IP 只有在不改动当前路线、且能按单台机器测量时才会显示；否则明确显示“未知”。密码、UUID 和密钥不会发送到浏览器。</p>
    </section>
  );
}
