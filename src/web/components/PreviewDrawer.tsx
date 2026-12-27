import type { ApplyResponse, PilotPreviewResponse } from "../../shared/pilot";

interface PreviewDrawerProps {
  readonly preview: PilotPreviewResponse;
  readonly applying: boolean;
  readonly applyResult: ApplyResponse | null;
  readonly applyError: string | null;
  readonly onClose: () => void;
  readonly onApply: () => void;
}

export function PreviewDrawer({
  preview,
  applying,
  applyResult,
  applyError,
  onClose,
  onApply
}: PreviewDrawerProps) {
  const valid = preview.validation.valid;
  return (
    <aside className="preview-drawer" aria-labelledby="preview-title">
      <div className="preview-header">
        <div>
          <p className="section-kicker">应用前检查</p>
          <h2 id="preview-title">配置变更预览</h2>
        </div>
        <span className={valid ? "validation-badge validation-ok" : "validation-badge validation-bad"}>
          {valid ? "mihomo -t 通过" : "mihomo -t 失败"}
        </span>
      </div>

      <div className="preview-drawer-body">
        <div className={valid ? "validation-note validation-ok" : "validation-note validation-bad"}>
          <strong>{valid ? "校验通过" : "校验失败"}</strong>
          <span>{valid ? "配置已通过内核预检；确认后才会写入并热重载。" : "请先修正配置；校验失败时不能确认应用。"}</span>
        </div>

        <section className="preview-section">
          <h3>变更摘要</h3>
          <div className="preview-summary-grid">
            <div><span>启用中转链</span><strong>{preview.summary.activeChains.length} 条</strong></div>
            <div><span>AI 锁定域名</span><strong>{preview.summary.pinnedAiDomains.length} 个</strong></div>
            <div><span>备用切换目标</span><strong>{preview.summary.fallbackOrder.length} 个</strong></div>
          </div>
          {preview.summary.activeChains.length === 0 ? <p className="workflow-hint">当前没有启用的中转链。</p> : null}
          {preview.summary.activeChains.map((chain) => (
            <p className="preview-chain-line" key={chain.id}>
              {chain.name}：{chain.relayName ?? "直连"} → {chain.landingName}
            </p>
          ))}
          <p className="preview-chain-line">
            日常自动切换顺序：{preview.summary.fallbackOrder.map((target) => `${target.primary ? "主" : "备"}·${target.targetName}`).join(" → ")}
          </p>
        </section>

        {preview.summary.validationErrors.length === 0 ? null : (
          <section className="preview-section">
            <h3>校验错误</h3>
            <ul className="preview-error-list">
              {preview.summary.validationErrors.map((error) => <li key={error}>{error}</li>)}
            </ul>
          </section>
        )}

        <section className="preview-section">
          <h3>脱敏 YAML</h3>
          <p className="workflow-hint">密码、UUID 与密钥已替换为 &lt;redacted&gt;。</p>
          <pre className="yaml-preview"><code>{preview.redactedYamlPreview}</code></pre>
          <details className="diff-details" open>
            <summary>查看与当前运行配置的脱敏差异</summary>
            <pre className="yaml-preview diff-preview"><code>{preview.yamlDiff.unified || "没有可显示的文本差异"}</code></pre>
          </details>
        </section>

        {applyResult === null ? null : (
          <div className={applyResult.applied ? "validation-note validation-ok" : "validation-note validation-bad"}>
            <strong>{applyResult.applied ? "已应用并热重载" : "应用未完成"}</strong>
            <span>
              {applyResult.rolledBack
                ? "新配置导致内核异常，系统已自动回退到最近可用配置。"
                : applyResult.diagnostics.map((entry) => entry.message).join("；") || "配置应用流程已结束。"}
            </span>
          </div>
        )}
        {applyError === null ? null : <div className="inline-error" role="alert">{applyError}</div>}
      </div>

      <div className="preview-actions">
        <button type="button" className="button-secondary" onClick={onClose}>关闭</button>
        <button type="button" className="button-primary" disabled={!valid || applying} onClick={onApply}>
          {applying ? "正在应用…" : "确认应用"}
        </button>
      </div>
    </aside>
  );
}
