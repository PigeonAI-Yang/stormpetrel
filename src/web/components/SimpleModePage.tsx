import { useCallback, useEffect, useRef, useState } from "react";
import { clashVergeConflictMessage, type PilotModelResponse, type PilotRuntimeResponse } from "../../shared/pilot";
import { isSimpleConnectableNode } from "../../shared/simple-mode";
import type { PilotClient } from "../api";
import type { QueryResult } from "../hooks";
import { LogoMark } from "./Icons";
import { SimpleCurrentExit } from "./SimpleCurrentExit";
import { SimpleNodeList } from "./SimpleNodeList";

interface SimpleModePageProps {
  readonly client: PilotClient;
  readonly modelState: QueryResult<PilotModelResponse>;
  readonly runtime: PilotRuntimeResponse | null;
  readonly importing: boolean;
  readonly checkingAll: boolean;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly refreshError: string | null;
  readonly onImport: () => void;
  readonly onRefresh: () => void;
  readonly onModelChanged: () => void;
  readonly onRuntimeChanged: () => void;
  readonly onProfessionalMode: () => void;
}

type BusyAction = "connect" | "disconnect" | "select" | null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

function friendlyError(error: unknown): string {
  return errorMessage(error)
    .replaceAll(/TUN 接管|TUN/g, "网络连接")
    .replaceAll(/mihomo|托管内核|内核/g, "连接服务")
    .replaceAll("系统代理", "电脑代理")
    .replaceAll("备援", "备用")
    .replaceAll("锁区", "地区保护")
    .replaceAll("中转", "接力");
}

export function SimpleModePage({
  client,
  modelState,
  runtime,
  importing,
  checkingAll,
  pendingNodeIds,
  refreshError,
  onImport,
  onRefresh,
  onModelChanged,
  onRuntimeChanged,
  onProfessionalMode
}: SimpleModePageProps) {
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refreshRef = useRef(onRefresh);
  const checkingRef = useRef(checkingAll);
  const autoChecked = useRef(false);
  const model = modelState.data?.model ?? null;
  const busy = busyAction !== null;
  const connected = runtime !== null && runtime.settings.tun.enabled && runtime.supervisor.running;
  const connectableCount = model?.config.nodes.filter((node) => isSimpleConnectableNode(node)).length ?? 0;

  useEffect(() => {
    refreshRef.current = onRefresh;
    checkingRef.current = checkingAll;
  }, [checkingAll, onRefresh]);

  useEffect(() => {
    if (autoChecked.current || modelState.status !== "success" || modelState.data.model === null) {
      return;
    }
    autoChecked.current = true;
    refreshRef.current();
  }, [modelState]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (!checkingRef.current) {
        refreshRef.current();
      }
    }, 10 * 60 * 1000);
    return () => window.clearInterval(interval);
  }, []);

  const runAction = useCallback((action: BusyAction, successText: string, operation: () => Promise<unknown>) => {
    if (action === null) {
      return;
    }
    setBusyAction(action);
    setActionError(null);
    setNotice(null);
    void operation()
      .then(() => {
        setNotice(successText);
        onModelChanged();
        onRuntimeChanged();
      })
      .catch((error: unknown) => setActionError(friendlyError(error)))
      .finally(() => setBusyAction(null));
  }, [onModelChanged, onRuntimeChanged]);

  function toggleConnection(): void {
    if (connected) {
      runAction("disconnect", "已断开，电脑恢复直接上网。", () => client.simpleDisconnect());
    } else {
      runAction("connect", "已连接。", () => client.simpleConnect());
    }
  }

  function selectNode(nodeId: string): void {
    runAction("select", "已切换，马上生效。", () => client.simpleSelectNode(nodeId));
  }

  const switchText = busyAction === "connect" ? "正在连接…" : busyAction === "disconnect" ? "正在断开…" : connected ? "已连接" : "未连接";
  const switchHint = connected ? "点一下断开，恢复直接上网" : checkingAll ? "正在测速，请稍等" : "点一下连接最快节点";

  return (
    <div className="simple-shell">
      <header className="simple-topbar">
        <div className="simple-brand">
          <span className="brand-mark"><LogoMark size={22} /></span>
          <div>
            <strong>Stormpetrel</strong>
            <span>暴风海燕</span>
          </div>
        </div>
        <button type="button" className="button-secondary" onClick={onProfessionalMode}>专业模式</button>
      </header>

      <main className="simple-main">
        {runtime?.clashVerge.running !== true ? null : <div className="action-error" role="alert">{clashVergeConflictMessage}</div>}
        {actionError === null ? null : <div className="action-error" role="alert">{actionError}</div>}
        {refreshError === null ? null : <div className="action-error" role="alert">{friendlyError(refreshError)}</div>}
        {notice === null ? null : <div className="workflow-notice" role="status">{notice}</div>}

        {model === null ? (
          <section className="simple-connect-card simple-empty-card">
            <button type="button" className="simple-power-button" disabled={importing} onClick={onImport}>
              <span className="simple-power-orb" aria-hidden="true" />
              <strong>{importing ? "正在导入…" : "导入 Clash Verge 配置"}</strong>
              <small>点一下，把现在用的节点带进来</small>
            </button>
            {modelState.error === null ? null : <p className="inline-error">{modelState.error}</p>}
          </section>
        ) : (
          <>
            <section className="simple-connect-card" aria-labelledby="simple-connect-title">
              <button
                type="button"
                className={connected ? "simple-power-button simple-power-connected" : "simple-power-button"}
                disabled={busy || checkingAll || connectableCount === 0}
                aria-pressed={connected}
                onClick={toggleConnection}
              >
                <span className="simple-power-orb" aria-hidden="true" />
                <strong id="simple-connect-title">{switchText}</strong>
                <small>{switchHint}</small>
              </button>
              <SimpleCurrentExit model={model} checking={checkingAll} />
            </section>

            <section className="simple-list-section" aria-labelledby="simple-node-list-title">
              <div className="simple-list-heading">
                <div>
                  <h2 id="simple-node-list-title">节点列表</h2>
                  <p>快的排前面，点一下马上换。</p>
                </div>
                <button type="button" className="button-secondary" disabled={checkingAll} onClick={onRefresh}>
                  {checkingAll ? "正在刷新…" : "刷新"}
                </button>
              </div>
              <SimpleNodeList
                model={model}
                selectedNodeId={model.config.dailyFailover.primaryId}
                checkingAll={checkingAll}
                pendingNodeIds={pendingNodeIds}
                busy={busy}
                onSelect={selectNode}
              />
            </section>
          </>
        )}
      </main>
    </div>
  );
}
