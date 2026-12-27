import { useCallback, useState } from "react";
import type {
  ApplyResponse,
  CreatePilotChainRequest,
  PilotPreviewResponse,
  UpdateAiLockRequest,
  UpdateDailyFailoverRequest,
  UpdatePilotChainRequest,
  UpdatePilotNodeRequest
} from "../shared/pilot";
import type { PilotClient } from "./api";
import { usePolling } from "./hooks";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

interface UsePilotWorkflowInput {
  readonly client: PilotClient;
  readonly onModelChanged: () => void;
  readonly onRuntimeChanged: () => void;
}

export interface PilotWorkflow {
  readonly busy: boolean;
  readonly busyAction: string | null;
  readonly error: string | null;
  readonly notice: string | null;
  readonly preview: PilotPreviewResponse | null;
  readonly previewOpen: boolean;
  readonly applying: boolean;
  readonly applyResult: ApplyResponse | null;
  readonly applyError: string | null;
  readonly rollbackAvailable: boolean;
  readonly showPreview: () => void;
  readonly closePreview: () => void;
  readonly applyPreview: () => void;
  readonly rollback: () => void;
  readonly createChain: (input: CreatePilotChainRequest) => void;
  readonly updateChain: (chainId: string, input: UpdatePilotChainRequest) => void;
  readonly deleteChain: (chainId: string) => void;
  readonly updateNode: (nodeId: string, input: UpdatePilotNodeRequest) => void;
  readonly updateAiLock: (input: UpdateAiLockRequest) => void;
  readonly updateDailyFailover: (input: UpdateDailyFailoverRequest) => void;
}

export function usePilotWorkflow({ client, onModelChanged, onRuntimeChanged }: UsePilotWorkflowInput): PilotWorkflow {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<PilotPreviewResponse | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<ApplyResponse | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const rollbackStatus = usePolling(useCallback(() => client.rollbackStatus(), [client]), 5000);
  const reloadRollbackStatus = rollbackStatus.reload;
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

  const closePreview = useCallback(() => {
    setPreviewOpen(false);
  }, []);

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
        reloadRollbackStatus();
      })
      .catch((applyFailure: unknown) => setApplyError(errorMessage(applyFailure)))
      .finally(() => setApplying(false));
  }, [client, onRuntimeChanged, preview, reloadRollbackStatus]);

  const rollback = useCallback(() => {
    setBusyAction("rollback");
    setError(null);
    setNotice(null);
    void client.rollbackPilot()
      .then((result) => {
        setNotice(result.rolledBack ? "已回退到上次可用配置。" : "没有找到可回退的备份，当前配置未被修改。");
        onRuntimeChanged();
        reloadRollbackStatus();
      })
      .catch((rollbackError: unknown) => setError(errorMessage(rollbackError)))
      .finally(() => setBusyAction(null));
  }, [client, onRuntimeChanged, reloadRollbackStatus]);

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

  return {
    busy,
    busyAction,
    error,
    notice,
    preview,
    previewOpen,
    applying,
    applyResult,
    applyError,
    rollbackAvailable: rollbackStatus.state.data?.available === true,
    showPreview,
    closePreview,
    applyPreview,
    rollback,
    createChain,
    updateChain,
    deleteChain,
    updateNode,
    updateAiLock,
    updateDailyFailover
  };
}
