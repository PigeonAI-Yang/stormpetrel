import { modeSchema, type HealthResponse, type Mode, type OverviewResponse } from "../../shared/control-plane";
import { formatBytes } from "../format";
import type { QueryResult } from "../hooks";

interface OverviewProps {
  readonly state: QueryResult<OverviewResponse>;
  readonly healthState: QueryResult<HealthResponse>;
  readonly pendingMode: boolean;
  readonly onModeChange: (mode: Mode) => void;
}

function controllerLabel(health: HealthResponse | null): string {
  if (health?.controller.connected === true) {
    return `mihomo ${health.controller.version}`;
  }
  if (health?.controller.connected === false) {
    return health.controller.error;
  }
  return "正在检查控制器";
}

export function Overview({ state, healthState, pendingMode, onModeChange }: OverviewProps) {
  const overview = state.data;
  const health = healthState.data;
  const connected = health?.controller.connected === true;

  if (overview === null && state.status === "loading") {
    return (
      <section className="overview-grid" aria-label="控制器概览">
        {Array.from({ length: 4 }, (_, index) => <div className="metric-skeleton" key={index} />)}
      </section>
    );
  }

  if (overview === null) {
    return (
      <section className="empty-state">
        <div className="status-orb status-orb-error" aria-hidden="true" />
        <div>
          <h2>控制器没有回应</h2>
          <p>{state.error ?? controllerLabel(health)}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="overview-panel" aria-label="控制器概览">
      <div className="core-identity">
        <div className={`status-orb ${connected ? "status-orb-ok" : "status-orb-error"}`} aria-hidden="true" />
        <div>
          <p className="section-kicker">内核</p>
          <h1>{controllerLabel(health)}</h1>
          <p className="muted-line">
            {overview.meta ? "Meta 内核" : "mihomo 内核"} · {overview.allowLan ? "允许局域网连接" : "仅本机连接"} · 日志 {overview.logLevel}
          </p>
        </div>
      </div>

      <div className="overview-controls">
        <label className="mode-control">
          模式
          <select
            value={overview.mode}
            disabled={pendingMode || !connected}
            onChange={(event) => {
              const parsed = modeSchema.safeParse(event.target.value);
              if (parsed.success) {
                onModeChange(parsed.data);
              }
            }}
          >
            <option value="rule">规则</option>
            <option value="global">全局</option>
            <option value="direct">直连</option>
          </select>
        </label>
      </div>

      <dl className="metrics-row">
        <div>
          <dt>当前连接</dt>
          <dd>{overview.activeConnections}</dd>
        </div>
        <div>
          <dt>已上传</dt>
          <dd>{formatBytes(overview.uploadTotal)}</dd>
        </div>
        <div>
          <dt>已下载</dt>
          <dd>{formatBytes(overview.downloadTotal)}</dd>
        </div>
        <div>
          <dt>内核内存</dt>
          <dd>{formatBytes(overview.memory)}</dd>
        </div>
      </dl>
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
    </section>
  );
}
