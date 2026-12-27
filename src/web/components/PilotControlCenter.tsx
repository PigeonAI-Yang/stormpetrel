import { useCallback, useState } from "react";
import type {
  ApplyResponse,
  CreatePilotChainRequest,
  PilotPreviewResponse,
  PilotPublicModel,
  PilotRuntimeResponse,
  UpdateAiLockRequest,
  UpdateDailyFailoverRequest,
  UpdatePilotChainRequest,
  UpdatePilotNodeRequest
} from "../../shared/pilot";
import type { PilotClient } from "../api";
import { usePolling } from "../hooks";
import { AiLockPanel } from "./AiLockPanel";
import { ChainBuilder } from "./ChainBuilder";
import { FailoverPanel } from "./FailoverPanel";
import { PreviewDrawer } from "./PreviewDrawer";

interface PilotControlCenterProps {
  readonly client: PilotClient;
  readonly model: PilotPublicModel;
  readonly runtime: PilotRuntimeResponse | null;
  readonly onModelChanged: () => void;
  readonly onRuntimeChanged: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

export function PilotControlCenter({
  client,
  model,
  runtime,
  onModelChanged,
  onRuntimeChanged
}: PilotControlCenterProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<PilotPreviewResponse | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<ApplyResponse | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const rollbackStatus = usePolling(useCallback(() => client.rollbackStatus(), [client]), 5000);
  const busy = busyAction !== null || applying;

  const invalidatePreview = useCallback(() => {
    setPreview(null);
    setPreviewOpen(false);
    setApplyResult(null);
    setApplyError(null);
  }, []);

  const mutate = useCallback((key: string, successText: string, operation: () => Promise<unknown>) => {
    setBusyAction(key);
    setError(null);
    setNotice(null);
    invalidatePreview();
    void operation()
      .then(() => {
        setNotice(successText);
        onModelChanged();
      })
      .catch((mutationError: unknown) => setError(errorMessage(mutationError)))
      .finally(() => setBusyAction(null));
  }, [invalidatePreview, onModelChanged]);

  const showPreview = useCallback(() => {
    setBusyAction("preview");
    setError(null);
    setNotice(null);
    setApplyResult(null);
    setApplyError(null);
    void client.previewPilot()
      .then((result) => {
        setPreview(result);
        setPreviewOpen(true);
      })
      .catch((previewError: unknown) => setError(errorMessage(previewError)))
      .finally(() => setBusyAction(null));
  }, [client]);

  const applyPreview = useCallback(() => {
    if (!preview?.validation.valid) {
      return;
    }
    setApplying(true);
    setApplyError(null);
    setApplyResult(null);
    void client.applyPilot()
      .then((result) => {
        setApplyResult(result);
        setNotice(result.applied ? "配置已应用并热重载。" : "配置应用未完成，请查看预览中的诊断。");
        onRuntimeChanged();
        rollbackStatus.reload();
      })
      .catch((applyFailure: unknown) => setApplyError(errorMessage(applyFailure)))
      .finally(() => setApplying(false));
  }, [client, onRuntimeChanged, preview, rollbackStatus]);

  const rollback = useCallback(() => {
    setBusyAction("rollback");
    setError(null);
    setNotice(null);
    void client.rollbackPilot()
      .then((result) => {
        setNotice(result.rolledBack ? "已回退到上次可用配置。" : "没有找到可回退的备份，当前配置未被修改。");
        onRuntimeChanged();
        rollbackStatus.reload();
      })
      .catch((rollbackError: unknown) => setError(errorMessage(rollbackError)))
      .finally(() => setBusyAction(null));
  }, [client, onRuntimeChanged, rollbackStatus]);

  const createChain = useCallback((input: CreatePilotChainRequest) => {
    mutate("create-chain", "中转链已保存。请先生成预览，再确认应用到内核。", () => client.createChain(input));
  }, [client, mutate]);
  const updateChain = useCallback((chainId: string, input: UpdatePilotChainRequest) => {
    mutate("update-chain", "中转链设置已保存。", () => client.updateChain(chainId, input));
  }, [client, mutate]);
  const deleteChain = useCallback((chainId: string) => {
    mutate("delete-chain", "中转链已删除。", () => client.deleteChain(chainId));
  }, [client, mutate]);
  const updateNode = useCallback((nodeId: string, input: UpdatePilotNodeRequest) => {
    mutate("update-node", "节点用途已保存。", () => client.updateNode(nodeId, input));
  }, [client, mutate]);
  const updateAiLock = useCallback((input: UpdateAiLockRequest) => {
    mutate("ai-lock", "AI 锁区保护设置已保存。", () => client.updateAiLock(input));
  }, [client, mutate]);
  const updateDailyFailover = useCallback((input: UpdateDailyFailoverRequest) => {
    mutate("daily-failover", "日常自动切备用设置已保存。", () => client.updateDailyFailover(input));
  }, [client, mutate]);

  const rollbackAvailable = rollbackStatus.state.data?.available === true;
  return (
    <section className="panel-section workflow-center" aria-labelledby="workflow-center-title">
      <div className="panel-heading workflow-heading">
        <div>
          <p className="section-kicker">中文控制工作台</p>
          <h2 id="workflow-center-title">链路、锁区与自动切换</h2>
          <p className="muted-line">所有修改先保存为候选配置；点“预览变更”确认无密钥泄露且通过 mihomo 校验后才应用。</p>
        </div>
        <div className="heading-actions">
          {rollbackAvailable ? (
            <button type="button" className="button-danger" disabled={busy} onClick={rollback}>
              {busyAction === "rollback" ? "正在回退…" : "一键回退到上次可用配置"}
            </button>
          ) : null}
          <button type="button" className="button-primary" disabled={busy} onClick={showPreview}>
            {busyAction === "preview" ? "正在生成预览…" : "预览变更"}
          </button>
        </div>
      </div>

      {error === null ? null : <div className="inline-error" role="alert">{error}</div>}
      {notice === null ? null : <div className="workflow-notice" role="status">{notice}</div>}

      <div className="workflow-grid">
        <ChainBuilder
          config={model.config}
          busy={busy}
          onCreateChain={createChain}
          onUpdateChain={updateChain}
          onDeleteChain={deleteChain}
          onUpdateNode={updateNode}
        />
        <div className="workflow-side">
          <AiLockPanel config={model.config} runtime={runtime} busy={busy} onUpdate={updateAiLock} />
          <FailoverPanel config={model.config} runtime={runtime} busy={busy} onUpdate={updateDailyFailover} />
        </div>
      </div>

      {previewOpen && preview !== null ? (
        <>
          <button type="button" className="preview-backdrop" aria-label="关闭预览" onClick={() => setPreviewOpen(false)} />
          <PreviewDrawer
            preview={preview}
            applying={applying}
            applyResult={applyResult}
            applyError={applyError}
            onClose={() => setPreviewOpen(false)}
            onApply={applyPreview}
          />
        </>
      ) : null}
    </section>
  );
}
