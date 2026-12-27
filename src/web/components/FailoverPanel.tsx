import type { PilotPublicConfig, PilotRuntimeResponse, UpdateDailyFailoverRequest } from "../../shared/pilot";
import { targetName, workflowTargets } from "../workflow-targets";

interface FailoverPanelProps {
  readonly config: PilotPublicConfig;
  readonly runtime: PilotRuntimeResponse | null;
  readonly busy: boolean;
  readonly onUpdate: (input: UpdateDailyFailoverRequest) => void;
}

function moveItem(items: readonly string[], index: number, direction: -1 | 1): string[] {
  const next = [...items];
  const targetIndex = index + direction;
  if (targetIndex < 0 || targetIndex >= next.length) {
    return next;
  }
  const [item] = next.splice(index, 1);
  if (item === undefined) {
    return next;
  }
  next.splice(targetIndex, 0, item);
  return next;
}

export function FailoverPanel({ config, runtime, busy, onUpdate }: FailoverPanelProps) {
  const failover = config.dailyFailover;
  const targets = workflowTargets(config);
  const primaryExists = targets.some((target) => target.id === failover.primaryId);
  const backupTargets = targets.filter((target) => target.id !== failover.primaryId);
  const dailyGroup = runtime?.proxyGroups.find((group) => group.name === "DAILY-AUTO");

  function setPrimary(primaryId: string): void {
    onUpdate({
      primaryId,
      backupIds: failover.backupIds.filter((targetId) => targetId !== primaryId)
    });
  }

  function toggleBackup(targetId: string, checked: boolean): void {
    onUpdate({
      backupIds: checked
        ? [...failover.backupIds, targetId]
        : failover.backupIds.filter((entry) => entry !== targetId)
    });
  }

  return (
    <section className="workflow-card" aria-labelledby="daily-failover-title">
      <div className="workflow-card-heading">
        <div>
          <p className="section-kicker">核心能力 2</p>
          <h3 id="daily-failover-title">日常流量自动切备用</h3>
          <p>主节点挂掉时，mihomo 会按下面的顺序自动切到备用节点，日常上网不断网。</p>
        </div>
        <span className="state-pill state-ok">当前出口：{dailyGroup?.now ?? "等待内核同步"}</span>
      </div>

      <div className="failover-layout">
        <label className="target-select-label primary-target">
          <span>主节点 / 主链路</span>
          <select value={failover.primaryId} disabled={busy} onChange={(event) => setPrimary(event.target.value)}>
            {primaryExists ? null : <option value={failover.primaryId}>{failover.primaryId}（当前目标不可用）</option>}
            {targets.map((target) => (
              <option key={`primary-${target.id}`} value={target.id} disabled={!target.enabled && target.id !== failover.primaryId}>
                {target.label}（{target.detail}）
              </option>
            ))}
          </select>
        </label>

        <div className="backup-picker">
          <span className="field-label">备用节点（勾选后加入自动切换）</span>
          <div className="backup-check-grid">
            {backupTargets.map((target) => (
              <label className="check-card compact" key={`backup-check-${target.id}`}>
                <input
                  type="checkbox"
                  checked={failover.backupIds.includes(target.id)}
                  disabled={busy || !target.enabled}
                  onChange={(event) => toggleBackup(target.id, event.target.checked)}
                />
                <span>
                  <strong>{target.label}</strong>
                  <small>{target.detail}{target.enabled ? "" : " · 已停用"}</small>
                </span>
              </label>
            ))}
          </div>
        </div>
      </div>

      <div className="backup-order" aria-label="备用切换顺序">
        <span className="field-label">自动切换顺序</span>
        {failover.backupIds.length === 0 ? (
          <p className="workflow-hint">还没有备用节点。建议至少勾选一个，主节点故障时才不会断网。</p>
        ) : null}
        {failover.backupIds.map((targetId, index) => (
          <div className="backup-order-row" key={`ordered-${targetId}`}>
            <span className="order-number">{index + 1}</span>
            <strong>{targetName(config, targetId)}</strong>
            <div className="order-actions">
              <button
                type="button"
                className="button-secondary"
                disabled={busy || index === 0}
                onClick={() => onUpdate({ backupIds: moveItem(failover.backupIds, index, -1) })}
              >
                上移
              </button>
              <button
                type="button"
                className="button-secondary"
                disabled={busy || index === failover.backupIds.length - 1}
                onClick={() => onUpdate({ backupIds: moveItem(failover.backupIds, index, 1) })}
              >
                下移
              </button>
            </div>
          </div>
        ))}
      </div>

      <p className="workflow-hint">
        健康检查每 {failover.intervalSec} 秒执行一次，容差 {failover.toleranceMs} 毫秒；检查地址：{failover.healthCheckUrl}
      </p>
    </section>
  );
}
