import { useMemo, useState } from "react";
import type { PilotModelResponse, PilotPublicModel, UpdatePilotNodeRequest } from "../../shared/pilot";
import type { QueryResult } from "../hooks";
import { NodeListRow } from "./NodeListRow";

interface MachineStatusPanelProps {
  readonly state: QueryResult<PilotModelResponse>;
  readonly controllerConnected: boolean | null;
  readonly importing: boolean;
  readonly checkingAll: boolean;
  readonly mutating: boolean;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly onImport: () => void;
  readonly onCheckAll: () => void;
  readonly onCheckNode: (nodeId: string) => void;
  readonly onUpdateNode: (nodeId: string, input: UpdatePilotNodeRequest) => void;
}

type RoleFilter = "all" | "relay" | "landing" | "direct";

const roleFilters: readonly { readonly id: RoleFilter; readonly label: string }[] = [
  { id: "all", label: "全部" },
  { id: "relay", label: "中转" },
  { id: "landing", label: "落地" },
  { id: "direct", label: "直连" }
];

function UnsupportedList({ model }: { readonly model: PilotPublicModel }) {
  if (model.unsupported.length === 0) {
    return null;
  }
  const visible = model.unsupported.slice(0, 3);
  return (
    <div className="inline-warning" role="status">
      <strong>{model.unsupported.length} 条配置没有导入。</strong>
      <span>{visible.map((entry) => `${entry.name}：${entry.reason}`).join("；")}</span>
    </div>
  );
}

export function MachineStatusPanel({
  state,
  controllerConnected,
  importing,
  checkingAll,
  mutating,
  pendingNodeIds,
  onImport,
  onCheckAll,
  onCheckNode,
  onUpdateNode
}: MachineStatusPanelProps) {
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const model = state.data?.model ?? null;

  const filteredNodes = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return (model?.config.nodes ?? []).filter((node) => {
      const matchesRole = roleFilter === "all" || node.role === roleFilter;
      const matchesQuery = normalizedQuery === ""
        || node.name.toLowerCase().includes(normalizedQuery)
        || node.server.toLowerCase().includes(normalizedQuery);
      return matchesRole && matchesQuery;
    });
  }, [model, query, roleFilter]);

  if (state.status === "loading" && state.data === null) {
    return (
      <section className="panel-section node-panel" aria-label="节点列表">
        <div className="table-skeleton" />
      </section>
    );
  }

  if (model === null) {
    return (
      <section className="empty-state empty-state-large">
        <div>
          <h2>还没有导入节点</h2>
          <p>读取 Clash Verge 当前配置来建立节点清单。导入只读，不会修改 Clash Verge 或当前网络路线。</p>
          {state.error === null ? null : <p className="inline-error">{state.error}</p>}
          <button type="button" className="button-primary" disabled={importing} onClick={onImport}>
            {importing ? "正在导入…" : "从 Clash 导入"}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="panel-section node-panel" aria-label="节点列表">
      <div className="node-toolbar">
        <input
          className="node-search"
          value={query}
          placeholder="搜索节点或服务器"
          aria-label="搜索节点"
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="filter-pills" role="group" aria-label="按用途筛选">
          {roleFilters.map((filter) => (
            <button
              type="button"
              key={filter.id}
              className={filter.id === roleFilter ? "filter-pill filter-pill-active" : "filter-pill"}
              onClick={() => setRoleFilter(filter.id)}
            >
              {filter.label}
            </button>
          ))}
        </div>
        <div className="toolbar-actions">
          <button type="button" className="button-secondary" disabled={importing} onClick={onImport}>
            {importing ? "正在导入…" : "从 Clash 导入"}
          </button>
          <button type="button" className="button-primary" disabled={checkingAll || model.config.nodes.length === 0} onClick={onCheckAll}>
            {checkingAll ? "正在测速…" : "全部测速"}
          </button>
        </div>
      </div>

      {controllerConnected === false ? (
        <div className="inline-warning" role="alert">当前连不到控制器；下面仍显示已保存的巡检结果。</div>
      ) : null}
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
      <UnsupportedList model={model} />

      <div className="node-list-header" aria-hidden="true">
        <span>节点</span><span>状态</span><span>延迟</span><span>出口 IP</span><span>地区</span><span>用途</span><span>操作</span>
      </div>
      <div className="node-list" aria-live="polite">
        {filteredNodes.length === 0 ? <div className="empty-inline">没有符合筛选条件的节点。</div> : null}
        {filteredNodes.map((node) => (
          <NodeListRow
            key={node.id}
            model={model}
            node={node}
            probe={model.statuses[node.id]}
            pending={pendingNodeIds.has(node.id)}
            checkingAll={checkingAll}
            mutating={mutating}
            onCheckNode={onCheckNode}
            onUpdateNode={onUpdateNode}
          />
        ))}
      </div>
      <p className="muted-line privacy-note">密码、UUID 和密钥不会发送到浏览器；出口 IP 仅来自只读巡检。</p>
    </section>
  );
}
