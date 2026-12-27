import { useCallback, useState } from "react";
import type {
  CutoverPhase,
  CutoverStatus,
  PilotRuntimeResponse,
  UpdatePilotRuntimeSettingsRequest
} from "../../shared/pilot";
import type { PilotClient } from "../api";
import { usePolling } from "../hooks";

interface TunCutoverPanelProps {
  readonly client: PilotClient;
  readonly runtime: PilotRuntimeResponse | null;
  readonly onSaveRuntime: (settings: UpdatePilotRuntimeSettingsRequest) => void;
}

function phaseText(phase: CutoverPhase): string {
  const labels: Record<CutoverPhase, string> = {
    idle: "未开始",
    preflight: "预检配置",
    "backing-up": "备份当前状态",
    "stopping-clash-verge": "停止 Clash Verge",
    "applying-tun": "启用 TUN",
    "self-checking": "限时自检",
    "awaiting-confirmation": "等待确认",
    committing: "正在提交",
    committed: "接管完成",
    "rolling-back": "正在回滚",
    "rolled-back": "已自动还原",
    failed: "失败，需检查"
  };
  return labels[phase];
}

function phaseClass(status: CutoverStatus | null): string {
  if (status?.phase === "committed") {
    return "state-pill state-ok";
  }
  if (status?.phase === "failed") {
    return "state-pill state-bad";
  }
  return "state-pill state-idle";
}

function serviceModeText(runtime: PilotRuntimeResponse | null): string {
  return runtime?.serviceMode === "managed-sidecar" ? "本地随行后台" : "Windows 常驻服务";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

export function TunCutoverPanel({ client, runtime, onSaveRuntime }: TunCutoverPanelProps) {
  const cutoverQuery = usePolling(useCallback(() => client.cutoverStatus(), [client]), 1500);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const cutover = cutoverQuery.state.data;
  const tun = runtime?.settings.tun ?? null;
  const managedMode = runtime?.settings.managedMode === true;
  const awaitingConfirmation = cutover?.phase === "awaiting-confirmation";
  const rollbackAvailable = cutover !== null
    && cutover.phase !== "idle"
    && cutover.phase !== "rolled-back"
    && cutover.phase !== "failed";

  async function runAction(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setActionError(null);
    try {
      await action();
      cutoverQuery.reload();
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  function toggleTun(enabled: boolean): void {
    if (tun === null || busy) {
      return;
    }
    if (!enabled) {
      onSaveRuntime({ tun: { ...tun, enabled: false } });
      return;
    }
    void runAction(() => client.startCutover({ timeoutSec: 30, autoConfirm: false }));
  }

  return (
    <section className="panel-section" aria-labelledby="tun-cutover-title">
      <div className="panel-heading runtime-heading">
        <div>
          <p className="section-kicker">TUN 接管</p>
          <h2 id="tun-cutover-title">安全切换与自动回滚</h2>
          <p className="muted-line">
            后台模式：{serviceModeText(runtime)} · 切换前会备份配置、停止 Clash Verge、启用 TUN 并限时自检。
          </p>
        </div>
        <span className={phaseClass(cutover)}>{phaseText(cutover?.phase ?? "idle")}</span>
      </div>

      <label className="setting-row">
        <span className="setting-copy">
          <strong>TUN 接管开关</strong>
          <small>默认关闭；仅在就绪且本人在电脑前时切换。开启后会先进入安全切换流程，确认后才持久生效。</small>
        </span>
        <input
          className="toggle-switch"
          type="checkbox"
          checked={tun?.enabled === true}
          disabled={!managedMode || busy || awaitingConfirmation}
          onChange={(event) => toggleTun(event.target.checked)}
        />
      </label>
      {!managedMode ? <p className="muted-line">请先开启 Stormpetrel 托管内核，TUN 接管只作用于托管内核。</p> : null}

      {cutover === null ? (
        <div className="empty-inline">{cutoverQuery.state.error ?? "正在读取切换状态…"}</div>
      ) : (
        <div className="settings-group">
          <h3>切换进度</h3>
          <p className="muted-line">
            当前步骤：{phaseText(cutover.phase)}
            {cutover.confirmationDeadlineAt === null ? "" : ` · 确认截止 ${cutover.confirmationDeadlineAt}`}
          </p>
          {cutover.selfCheck === null ? null : (
            <p className="muted-line">
              自检：内核{cutover.selfCheck.kernelHealthy ? "正常" : "异常"} · 控制器{cutover.selfCheck.controllerReachable ? "可达" : "不可达"} · 出口{cutover.selfCheck.exitIpProbe ? "通过" : "未通过"}
            </p>
          )}
          {cutover.failureReason === null ? null : <p className="inline-error">{cutover.failureReason}</p>}
          <div className="settings-footer">
            <span role="status">{busy ? "正在执行…" : cutover.backupDir === null ? "尚无备份" : "备份已完成"}</span>
            <div className="quick-actions">
              {awaitingConfirmation ? (
                <button
                  type="button"
                  className="button-primary"
                  disabled={busy}
                  onClick={() => void runAction(() => client.confirmCutover())}
                >
                  确认保留 TUN
                </button>
              ) : null}
              <button
                type="button"
                className="button-danger"
                disabled={busy || !rollbackAvailable}
                onClick={() => void runAction(() => client.rollbackCutover())}
              >
                一键回滚
              </button>
            </div>
          </div>
          {cutover.audit.slice(-4).map((entry) => (
            <p className="muted-line runtime-detail" key={`${entry.at}-${entry.step}-${entry.message}`}>
              {entry.step}：{entry.message}
            </p>
          ))}
        </div>
      )}
      {actionError === null ? null : <p className="inline-error">{actionError}</p>}
      {cutoverQuery.state.error === null ? null : <p className="inline-error">{cutoverQuery.state.error}</p>}
    </section>
  );
}
