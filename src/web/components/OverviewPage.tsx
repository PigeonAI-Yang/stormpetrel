import type { ControllerHealth } from "../../shared/control-plane";
import type { PilotPublicModel, PilotRuntimeResponse } from "../../shared/pilot";
import type { WorkspaceTab } from "../navigation";
import { targetName } from "../workflow-targets";

interface OverviewPageProps {
  readonly model: PilotPublicModel | null;
  readonly runtime: PilotRuntimeResponse | null;
  readonly controller: ControllerHealth | undefined;
  readonly importing: boolean;
  readonly checkingAll: boolean;
  readonly busy: boolean;
  readonly onNavigate: (tab: WorkspaceTab) => void;
  readonly onImport: () => void;
  readonly onCheckAll: () => void;
  readonly onPreview: () => void;
  readonly onToggleAiLock: (enabled: boolean) => void;
}

function kernelStatus(runtime: PilotRuntimeResponse | null): string {
  const health = runtime?.supervisor.health;
  if (health === "running") {
    return "托管内核运行中";
  }
  if (health === "starting") {
    return "托管内核启动中";
  }
  if (health === "degraded") {
    return "托管内核异常停止";
  }
  if (health === "disabled") {
    return "托管内核未开启";
  }
  return "托管内核待机";
}

function metricValue(value: number | null, suffix = ""): string {
  return value === null ? "—" : `${value}${suffix}`;
}

export function OverviewPage({
  model,
  runtime,
  controller,
  importing,
  checkingAll,
  busy,
  onNavigate,
  onImport,
  onCheckAll,
  onPreview,
  onToggleAiLock
}: OverviewPageProps) {
  const nodes = model?.config.nodes ?? [];
  const probes = Object.values(model?.statuses ?? {});
  const onlineNodes = probes.filter((probe) => probe.alive).length;
  const latencies = probes.flatMap((probe) => probe.alive && probe.delayMs !== null ? [probe.delayMs] : []);
  const bestLatency = latencies.length === 0 ? null : Math.min(...latencies);
  const activeChains = model?.config.chains.filter((chain) => chain.enabled).length ?? 0;
  const aiLock = model?.config.aiLock;
  const aiDriftMessage = model?.config.aiLockExitIpDriftMessage ?? null;
  const aiDrifted = aiDriftMessage !== null;
  const primaryTarget = model === null ? "尚未配置" : targetName(model.config, model.config.dailyFailover.primaryId);
  const backupCount = model?.config.dailyFailover.backupIds.length ?? 0;
  const aiGroup = runtime?.proxyGroups.find((group) => group.name === "AI-LOCK");

  return (
    <div className="overview-page page-stack">
      {runtime?.clashVerge.running === true ? (
        <div className="conflict-banner" role="status">
          <strong>检测到 Clash Verge 正在运行</strong>
          <span>Stormpetrel 使用独立端口与配置；请不要同时开启两套系统代理。</span>
        </div>
      ) : null}

      <div className="hero-grid">
        <section className="hero-card" aria-labelledby="kernel-card-title">
          <div className="card-heading">
            <div>
              <p className="section-kicker">内核与连接</p>
              <h2 id="kernel-card-title">{kernelStatus(runtime)}</h2>
            </div>
            <span className={controller?.connected === true ? "state-dot status-dot-ok" : "state-dot status-dot-idle"} />
          </div>
          <dl className="hero-facts">
            <div>
              <dt>控制器</dt>
              <dd>{controller?.connected === true ? `已连接 · ${controller.mode}` : "未连接"}</dd>
            </div>
            <div>
              <dt>后台模式</dt>
              <dd>{runtime?.serviceMode === "managed-sidecar" ? "本地随行后台" : "Windows 常驻服务"}</dd>
            </div>
            <div>
              <dt>TUN 接管</dt>
              <dd>{runtime?.settings.tun.enabled === true ? "已开启" : "默认关闭"}</dd>
            </div>
            <div>
              <dt>当前默认出口</dt>
              <dd>{primaryTarget}</dd>
            </div>
            <div>
              <dt>主备策略</dt>
              <dd>{backupCount === 0 ? "仅主出口，无备用" : `主出口 + ${backupCount} 个备用`}</dd>
            </div>
          </dl>
          <button type="button" className="text-action" onClick={() => onNavigate("routing")}>去配置中转链</button>
        </section>

        <section className="hero-card" aria-labelledby="ai-lock-card-title">
          <div className="card-heading">
            <div>
              <p className="section-kicker">AI 锁区保护</p>
              <h2 id="ai-lock-card-title">{aiLock?.enabled === true ? "保护已开启" : "保护未开启"}</h2>
            </div>
            <span className={aiDrifted ? "state-pill state-bad" : aiLock?.enabled === true ? "state-pill state-ok" : "state-pill state-idle"}>
              {aiDrifted ? "出口 IP 漂移 · 已熔断" : aiLock?.enabled === true ? "已锁定 · 熔断保护开启" : "未开启"}
            </span>
          </div>
          <dl className="hero-facts">
            <div>
              <dt>当前锁定出口</dt>
              <dd>{model === null || aiLock === undefined ? "尚未配置" : targetName(model.config, aiLock.targetId)}</dd>
            </div>
            <div>
              <dt>内核实际选择</dt>
              <dd>{aiGroup?.now ?? "等待内核同步"}</dd>
            </div>
          </dl>
          {aiDrifted ? <p className="inline-error">{aiDriftMessage}</p> : null}
          <button
            type="button"
            className={aiLock?.enabled === true ? "button-danger" : "button-primary"}
            disabled={busy || model === null}
            onClick={() => onToggleAiLock(aiLock?.enabled !== true)}
          >
            {aiLock?.enabled === true ? "关闭锁区保护" : "一键开启锁区保护"}
          </button>
        </section>
      </div>

      <div className="metric-grid" aria-label="关键指标">
        <div className="metric-tile"><span>在线节点</span><strong>{metricValue(model === null ? null : onlineNodes)}</strong></div>
        <div className="metric-tile"><span>最低延迟</span><strong>{metricValue(bestLatency, " ms")}</strong></div>
        <div className="metric-tile"><span>中转落地链</span><strong>{metricValue(model === null ? null : activeChains)}</strong></div>
        <div className="metric-tile"><span>AI 锁区域名</span><strong>{metricValue(aiLock?.domains.length ?? null)}</strong></div>
      </div>

      <div className="quick-actions" aria-label="快捷操作">
        <button type="button" className="button-secondary" disabled={checkingAll || nodes.length === 0} onClick={onCheckAll}>
          {checkingAll ? "正在巡检…" : "一键巡检节点"}
        </button>
        <button type="button" className="button-secondary" disabled={importing} onClick={onImport}>
          {importing ? "正在导入…" : "从 Clash 导入"}
        </button>
        <button type="button" className="button-primary" disabled={busy || model === null} onClick={onPreview}>预览并应用</button>
      </div>
    </div>
  );
}
