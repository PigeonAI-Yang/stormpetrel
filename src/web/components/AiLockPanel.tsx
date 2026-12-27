import type { PilotPublicConfig, PilotRuntimeResponse, UpdateAiLockRequest } from "../../shared/pilot";
import { targetName, workflowTargets } from "../workflow-targets";
import { AiDomainPicker } from "./AiDomainPicker";

interface AiLockPanelProps {
  readonly config: PilotPublicConfig;
  readonly runtime: PilotRuntimeResponse | null;
  readonly busy: boolean;
  readonly onUpdate: (input: UpdateAiLockRequest) => void;
}

function lockBadge(config: PilotPublicConfig, runtime: PilotRuntimeResponse | null): {
  readonly className: string;
  readonly text: string;
} {
  if (!config.aiLock.enabled) {
    return { className: "state-pill state-idle", text: "未开启锁区保护" };
  }
  const aiGroup = runtime?.proxyGroups.find((group) => group.name === "AI-LOCK");
  if (aiGroup?.now === "REJECT") {
    return { className: "state-pill state-bad", text: "熔断已触发" };
  }
  return {
    className: "state-pill state-ok",
    text: "已锁定 · 熔断保护开启：落地机断线时自动拦截，绝不串区漏 IP"
  };
}

export function AiLockPanel({ config, runtime, busy, onUpdate }: AiLockPanelProps) {
  const badge = lockBadge(config, runtime);
  const targets = workflowTargets(config);
  const currentTargetExists = targets.some((target) => target.id === config.aiLock.targetId);
  const aiGroup = runtime?.proxyGroups.find((group) => group.name === "AI-LOCK");

  return (
    <section className="workflow-card" aria-labelledby="ai-lock-title">
      <div className="workflow-card-heading ai-lock-heading">
        <div>
          <p className="section-kicker">核心能力 2</p>
          <h3 id="ai-lock-title">AI 锁区保护（防串区熔断）</h3>
          <p>把 ChatGPT、Claude 等 AI 域名固定到指定出口；出口异常时直接拦截，绝不允许误入其他区域。</p>
        </div>
        <span className={badge.className}>{badge.text}</span>
      </div>

      <div className="lock-control-row">
        <button
          type="button"
          className={config.aiLock.enabled ? "button-danger" : "button-primary"}
          disabled={busy}
          onClick={() => onUpdate({ enabled: !config.aiLock.enabled })}
        >
          {config.aiLock.enabled ? "关闭锁区保护" : "一键开启锁区保护"}
        </button>
        <label className="target-select-label">
          <span>锁定出口</span>
          <select
            value={config.aiLock.targetId}
            disabled={busy}
            onChange={(event) => onUpdate({ targetId: event.target.value })}
          >
            {currentTargetExists ? null : <option value={config.aiLock.targetId}>{config.aiLock.targetId}（当前目标不可用）</option>}
            {targets.map((target) => (
              <option key={target.id} value={target.id} disabled={!target.enabled && target.id !== config.aiLock.targetId}>
                {target.label}（{target.detail}）
              </option>
            ))}
          </select>
        </label>
      </div>

      <AiDomainPicker
        domains={config.aiLock.domains}
        busy={busy}
        onChange={(domains) => onUpdate({ domains: [...domains] })}
      />

      <div className="lock-status-grid">
        <div>
          <span>当前锁定目标</span>
          <strong>{targetName(config, config.aiLock.targetId)}</strong>
        </div>
        <div>
          <span>内核实际选择</span>
          <strong>{aiGroup?.now ?? "等待内核同步"}</strong>
        </div>
        <div>
          <span>锁定域名</span>
          <strong>{config.aiLock.domains.length} 个</strong>
        </div>
      </div>
      <p className="workflow-hint">
        熔断策略固定为 REJECT：只要锁定出口不可用，AI 流量就会被拦截，而不会回落到其他节点造成串区或泄露真实 IP。
      </p>
    </section>
  );
}
