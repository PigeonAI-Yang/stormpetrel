import { useCallback, useMemo, useState } from "react";
import type { ControllerSettings } from "../shared/control-plane";
import type { UpdatePilotRuntimeSettingsRequest } from "../shared/pilot";
import type { InterfaceMode } from "../shared/simple-mode";
import { createPilotClient, loadControllerSettings, loadInterfaceMode, saveControllerSettings, saveInterfaceMode } from "./api";
import { NodesPage } from "./components/NodesPage";
import { OverviewPage } from "./components/OverviewPage";
import { PreviewHost } from "./components/PreviewHost";
import { RoutingPage } from "./components/RoutingPage";
import { SettingsPage } from "./components/SettingsPage";
import { SimpleModePage } from "./components/SimpleModePage";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceHeader } from "./components/WorkspaceHeader";
import { usePolling } from "./hooks";
import type { WorkspaceTab } from "./navigation";
import { useNodeChecks } from "./useNodeChecks";
import { usePilotWorkflow } from "./usePilotWorkflow";
import { useTheme } from "./useTheme";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("overview");
  const [interfaceMode, setInterfaceModeState] = useState<InterfaceMode>(() => loadInterfaceMode());
  const [settings, setSettings] = useState<ControllerSettings>(() => loadControllerSettings());
  const theme = useTheme();
  const client = useMemo(() => createPilotClient(settings), [settings]);
  const health = usePolling(useCallback(() => client.health(), [client]), 3000);
  const model = usePolling(useCallback(() => client.pilotModel(), [client]), 10000);
  const runtime = usePolling(useCallback(() => client.pilotRuntime(), [client]), 3000);
  const reloadModel = model.reload;
  const reloadRuntime = runtime.reload;
  const workflow = usePilotWorkflow({ client, onModelChanged: reloadModel, onRuntimeChanged: reloadRuntime });
  const nodeChecks = useNodeChecks({
    client,
    modelData: model.state.data,
    reloadModel,
    autoCheckEnabled: interfaceMode !== "simple"
  });
  const checkNodes = nodeChecks.checkNodes;
  const checkAllNodes = useCallback(() => checkNodes(), [checkNodes]);
  const switchInterfaceMode = useCallback((mode: InterfaceMode) => {
    saveInterfaceMode(mode);
    setInterfaceModeState(mode);
  }, []);

  function saveSettings(nextSettings: ControllerSettings): void {
    saveControllerSettings(nextSettings);
    setSettings(nextSettings);
  }

  const saveRuntimeSettings = useCallback((input: UpdatePilotRuntimeSettingsRequest) => {
    nodeChecks.setActionError(null);
    void client.updatePilotSettings(input)
      .then(() => reloadRuntime())
      .catch((error: unknown) => nodeChecks.setActionError(errorMessage(error)));
  }, [client, nodeChecks, reloadRuntime]);

  const controller = health.state.data?.controller;
  const controllerConnected = controller === undefined ? null : controller.connected;
  const pilotModel = model.state.data?.model ?? null;
  const previewHost = (
    <PreviewHost
      open={workflow.previewOpen}
      preview={workflow.preview}
      applying={workflow.applying}
      applyResult={workflow.applyResult}
      applyError={workflow.applyError}
      onClose={workflow.closePreview}
      onApply={workflow.applyPreview}
    />
  );

  if (interfaceMode === "simple") {
    return (
      <>
        <SimpleModePage
          client={client}
          modelState={model.state}
          runtime={runtime.state.data}
          importing={nodeChecks.importing}
          checkingAll={nodeChecks.checkingAll}
          pendingNodeIds={nodeChecks.pendingNodeIds}
          refreshError={nodeChecks.actionError}
          onImport={nodeChecks.importClash}
          onRefresh={checkAllNodes}
          onModelChanged={reloadModel}
          onRuntimeChanged={reloadRuntime}
          onProfessionalMode={() => switchInterfaceMode("professional")}
        />
        {previewHost}
      </>
    );
  }

  return (
    <div className="app-shell">
      <Sidebar
        activeTab={activeTab}
        controllerConnected={controllerConnected}
        runtime={runtime.state.data}
        themePreference={theme.preference}
        onTabChange={setActiveTab}
        onThemeChange={theme.setPreference}
      />
      <main className="main-workspace">
        <WorkspaceHeader
          tab={activeTab}
          canPreview={pilotModel !== null}
          busy={workflow.busy}
          busyAction={workflow.busyAction}
          rollbackAvailable={workflow.rollbackAvailable}
          onPreview={workflow.showPreview}
          onRollback={workflow.rollback}
          onSimpleMode={() => switchInterfaceMode("simple")}
        />
        <div className="content-viewport">
          <div className="page-container">
            {nodeChecks.actionError === null ? null : <div className="action-error page-action-error" role="alert">{nodeChecks.actionError}</div>}
            {workflow.error === null ? null : <div className="action-error page-action-error" role="alert">{workflow.error}</div>}
            {workflow.notice === null ? null : <div className="workflow-notice page-notice" role="status">{workflow.notice}</div>}

            {activeTab === "overview" ? (
              <OverviewPage
                model={pilotModel}
                runtime={runtime.state.data}
                controller={controller}
                importing={nodeChecks.importing}
                checkingAll={nodeChecks.checkingAll}
                busy={workflow.busy}
                onNavigate={setActiveTab}
                onImport={nodeChecks.importClash}
                onCheckAll={() => nodeChecks.checkNodes()}
                onPreview={workflow.showPreview}
                onToggleAiLock={(enabled) => workflow.updateAiLock({ enabled })}
              />
            ) : null}
            {activeTab === "routing" ? (
              <RoutingPage
                model={pilotModel}
                runtime={runtime.state.data}
                busy={workflow.busy}
                importing={nodeChecks.importing}
                onImport={nodeChecks.importClash}
                onCreateChain={workflow.createChain}
                onUpdateChain={workflow.updateChain}
                onDeleteChain={workflow.deleteChain}
                onUpdateNode={workflow.updateNode}
                onUpdateAiLock={workflow.updateAiLock}
                onUpdateDailyFailover={workflow.updateDailyFailover}
              />
            ) : null}
            {activeTab === "nodes" ? (
              <NodesPage
                state={model.state}
                controllerConnected={controllerConnected}
                importing={nodeChecks.importing}
                checkingAll={nodeChecks.checkingAll}
                mutating={workflow.busy}
                pendingNodeIds={nodeChecks.pendingNodeIds}
                onImport={nodeChecks.importClash}
                onCheckAll={() => nodeChecks.checkNodes()}
                onCheckNode={(nodeId) => nodeChecks.checkNodes([nodeId])}
                onUpdateNode={workflow.updateNode}
              />
            ) : null}
            {activeTab === "settings" ? (
              <SettingsPage
                client={client}
                initialSettings={settings}
                runtimeState={runtime.state}
                onSave={saveSettings}
                onSaveRuntime={saveRuntimeSettings}
              />
            ) : null}
          </div>
        </div>
      </main>
      {previewHost}
    </div>
  );
}
