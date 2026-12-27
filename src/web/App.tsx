import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ControllerSettings } from "../shared/control-plane";
import type { UpdatePilotRuntimeSettingsRequest } from "../shared/pilot";
import {
  createPilotClient,
  loadControllerSettings,
  saveControllerSettings
} from "./api";
import { AdvancedView } from "./components/AdvancedView";
import { MachineStatusPanel } from "./components/MachineStatusPanel";
import { PilotControlCenter } from "./components/PilotControlCenter";
import { RuntimeStatusPanel } from "./components/RuntimeStatusPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { usePolling } from "./hooks";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

export default function App() {
  const [settings, setSettings] = useState<ControllerSettings>(() => loadControllerSettings());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [checkingAll, setCheckingAll] = useState(false);
  const [pendingNodeIds, setPendingNodeIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const autoCheckStarted = useRef(false);

  const client = useMemo(() => createPilotClient(settings), [settings]);
  const health = usePolling(useCallback(() => client.health(), [client]), 3000);
  const model = usePolling(useCallback(() => client.pilotModel(), [client]), 10000);
  const runtime = usePolling(useCallback(() => client.pilotRuntime(), [client]), 3000);
  const reloadModel = model.reload;
  const reloadRuntime = runtime.reload;

  const finishNodeChecks = useCallback((nodeIds: readonly string[] | undefined) => {
    if (nodeIds === undefined) {
      setCheckingAll(false);
      return;
    }
    setPendingNodeIds((previous) => {
      const next = new Set(previous);
      for (const nodeId of nodeIds) {
        next.delete(nodeId);
      }
      return next;
    });
  }, []);

  const checkNodes = useCallback((nodeIds?: readonly string[]) => {
    setActionError(null);
    if (nodeIds === undefined) {
      setCheckingAll(true);
    } else {
      setPendingNodeIds((previous) => {
        const next = new Set(previous);
        for (const nodeId of nodeIds) {
          next.add(nodeId);
        }
        return next;
      });
    }
    void client.checkPilotNodes(nodeIds)
      .then(() => reloadModel())
      .catch((error: unknown) => setActionError(errorMessage(error)))
      .finally(() => finishNodeChecks(nodeIds));
  }, [client, finishNodeChecks, reloadModel]);

  useEffect(() => {
    const currentModel = model.state.data?.model;
    if (currentModel == null || autoCheckStarted.current) {
      return;
    }
    autoCheckStarted.current = true;
    const hasUncheckedNode = currentModel.config.nodes.some((node) => currentModel.statuses[node.id] === undefined);
    if (hasUncheckedNode) {
      checkNodes();
    }
  }, [checkNodes, model.state.data]);

  const importClash = useCallback(() => {
    setActionError(null);
    setImporting(true);
    void client.importClash()
      .then(() => {
        autoCheckStarted.current = false;
        reloadModel();
      })
      .catch((error: unknown) => setActionError(errorMessage(error)))
      .finally(() => setImporting(false));
  }, [client, reloadModel]);

  function saveSettings(nextSettings: ControllerSettings): void {
    saveControllerSettings(nextSettings);
    setSettings(nextSettings);
    setSettingsOpen(false);
  }

  const saveRuntimeSettings = useCallback((input: UpdatePilotRuntimeSettingsRequest) => {
    setActionError(null);
    void client.updatePilotSettings(input)
      .then(() => reloadRuntime())
      .catch((error: unknown) => setActionError(errorMessage(error)));
  }, [client, reloadRuntime]);

  const controller = health.state.data?.controller;
  const controllerConnected = controller === undefined
    ? null
    : controller.connected
      ? true
      : false;
  const controllerText = controller?.connected === true
    ? `控制器已连接 · ${controller.mode}`
    : controllerConnected === false
      ? "控制器离线"
      : "正在连接控制器";

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true">SP</div>
          <div>
            <strong>Stormpetrel 暴风海燕</strong>
            <span>简单中文代理面板</span>
          </div>
        </div>
        <div className="topbar-status">
          <span className={controllerConnected === true ? "connection-pill connection-ok" : "connection-pill connection-bad"}>
            {controllerText}
          </span>
          <button type="button" className="button-secondary" onClick={() => setAdvancedOpen((open) => !open)}>
            {advancedOpen ? "返回机器状态" : "高级视图"}
          </button>
          <button type="button" className="button-secondary" onClick={() => setSettingsOpen(true)}>控制器设置</button>
        </div>
      </header>

      {settingsOpen ? (
        <SettingsPanel
          initialSettings={settings}
          runtimeSettings={runtime.state.data?.settings ?? null}
          onSave={saveSettings}
          onSaveRuntime={saveRuntimeSettings}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
      {actionError === null ? null : <div className="action-error page-action-error" role="alert">{actionError}</div>}

      {advancedOpen ? (
        <AdvancedView client={client} />
      ) : (
        <main className="dashboard-grid">
          <RuntimeStatusPanel state={runtime.state} />
          {model.state.data?.model == null ? null : (
            <PilotControlCenter
              client={client}
              model={model.state.data.model}
              runtime={runtime.state.data}
              onModelChanged={reloadModel}
              onRuntimeChanged={reloadRuntime}
            />
          )}
          <MachineStatusPanel
            state={model.state}
            controllerConnected={controllerConnected}
            importing={importing}
            checkingAll={checkingAll}
            pendingNodeIds={pendingNodeIds}
            onImport={importClash}
            onCheckAll={() => checkNodes()}
            onCheckNode={(nodeId) => checkNodes([nodeId])}
          />
        </main>
      )}
    </div>
  );
}
