import type { PilotRuntimeResponse, SupervisorHealth } from "../../shared/pilot";
import type { QueryResult } from "../hooks";

interface RuntimeStatusPanelProps {
  readonly state: QueryResult<PilotRuntimeResponse>;
}

function healthText(health: SupervisorHealth): string {
  switch (health) {
    case "running":
      return "运行中";
    case "starting":
      return "启动中";
    case "backing-off":
      return "等待自动重启";
    case "rolling-back":
      return "正在回滚";
    case "degraded":
      return "异常停止";
    case "disabled":
      return "已关闭";
    case "stopped":
      return "已停止";
  }
}

function healthClass(health: SupervisorHealth): string {
  if (health === "running") {
    return "state-pill state-ok";
  }
  if (health === "degraded") {
    return "state-pill state-bad";
  }
  return "state-pill state-idle";
}

export function RuntimeStatusPanel({ state }: RuntimeStatusPanelProps) {
  const runtime = state.data;
  if (runtime === null) {
    return (
      <section className="panel-section runtime-panel" aria-label="托管内核状态">
        <div className="panel-heading"><h2>托管内核</h2></div>
        {state.error === null ? <div className="empty-inline">正在读取托管内核状态…</div> : <p className="inline-error">{state.error}</p>}
      </section>
    );
  }

  const supervisor = runtime.supervisor;
  return (
    <section className="panel-section runtime-panel" aria-label="托管内核状态">
      <div className="panel-heading runtime-heading">
        <div>
          <p className="section-kicker">独立内核</p>
          <h2>托管内核</h2>
          <p className="muted-line">
            控制器 {supervisor.controllerUrl} · 混合端口 {supervisor.mixedPort} · 自动重启 {supervisor.restartCount} 次 · 环境恢复 {supervisor.recoveryCount} 次
          </p>
        </div>
        <span className={healthClass(supervisor.health)}>{healthText(supervisor.health)}</span>
      </div>

      {runtime.notices.map((notice) => (
        <div className="inline-warning" role="status" key={notice}>{notice}</div>
      ))}
      {supervisor.lastExitReason === null ? null : (
        <p className="muted-line runtime-detail">最后退出原因：{supervisor.lastExitReason}</p>
      )}
      {supervisor.lastRecoveryReason === null ? null : (
        <p className="muted-line runtime-detail">
          最后环境恢复：{supervisor.lastRecoveryReason === "sleep-wake" ? "休眠/唤醒时间跳变" : "网络接口变化"} · {supervisor.lastRecoveryAt ?? "时间未知"}
        </p>
      )}
      {supervisor.rollbackActive ? (
        <p className="muted-line runtime-detail">当前运行的是最近可用配置（last-known-good.yaml）。</p>
      ) : null}
      {state.error === null ? null : <p className="inline-error">{state.error}</p>}
    </section>
  );
}
