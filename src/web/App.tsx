import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { ControllerSettings, Mode } from "../shared/control-plane";
import {
  createPilotClient,
  hasStoredControllerSettings,
  loadControllerSettings,
  saveControllerSettings,
  type PilotClient
} from "./api";
import { ConnectionsTable } from "./components/ConnectionsTable";
import { Overview } from "./components/Overview";
import { ProxyGroups, type DelayMeasurement } from "./components/ProxyGroups";
import { RulesTable } from "./components/RulesTable";
import { SettingsPanel } from "./components/SettingsPanel";
import { usePolling } from "./hooks";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

interface DashboardProps {
  readonly client: PilotClient;
  readonly onOpenSettings: () => void;
  readonly settingsSlot: ReactNode;
}

function Dashboard({ client, onOpenSettings, settingsSlot }: DashboardProps) {
  const health = usePolling(useCallback(() => client.health(), [client]), 3000);
  const overview = usePolling(useCallback(() => client.overview(), [client]), 2500);
  const proxies = usePolling(useCallback(() => client.proxies(), [client]), 5000);
  const connections = usePolling(useCallback(() => client.connections(), [client]), 2000);
  const rules = usePolling(useCallback(() => client.rules(), [client]), 7000);

  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingMode, setPendingMode] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<string | null>(null);
  const [pendingRuleIndexes, setPendingRuleIndexes] = useState<ReadonlySet<number>>(new Set());
  const [pendingDelayNames, setPendingDelayNames] = useState<ReadonlySet<string>>(new Set());
  const [delayMeasurements, setDelayMeasurements] = useState<Readonly<Record<string, DelayMeasurement>>>({});

  const runAction = useCallback((action: () => Promise<void>, after?: () => void) => {
    setActionError(null);
    void action()
      .then(() => after?.())
      .catch((error: unknown) => setActionError(errorMessage(error)));
  }, []);

  const handleModeChange = useCallback((mode: Mode) => {
    setPendingMode(true);
    runAction(
      () => client.updateMode(mode).finally(() => setPendingMode(false)),
      () => overview.reload()
    );
  }, [client, overview, runAction]);

  const handleSelectProxy = useCallback((groupName: string, proxyName: string) => {
    const selectionKey = `${groupName}\u0000${proxyName}`;
    setPendingSelection(selectionKey);
    runAction(
      () => client.selectProxy(groupName, proxyName).finally(() => setPendingSelection(null)),
      () => proxies.reload()
    );
  }, [client, proxies, runAction]);

  const handleTestDelay = useCallback((proxyName: string) => {
    setPendingDelayNames((previous) => {
      const next = new Set(previous);
      next.add(proxyName);
      return next;
    });
    void client.testDelay(proxyName)
      .then((result) => {
        setDelayMeasurements((previous) => ({
          ...previous,
          [proxyName]: { status: "success", delay: result.delay }
        }));
      })
      .catch((error: unknown) => {
        setDelayMeasurements((previous) => ({
          ...previous,
          [proxyName]: { status: "error", error: errorMessage(error) }
        }));
      })
      .finally(() => {
        setPendingDelayNames((previous) => {
          const next = new Set(previous);
          next.delete(proxyName);
          return next;
        });
      });
  }, [client]);

  const handleToggleRule = useCallback((index: number, disabled: boolean) => {
    setPendingRuleIndexes((previous) => {
      const next = new Set(previous);
      next.add(index);
      return next;
    });
    runAction(
      () => client.setRuleDisabled(index, disabled).finally(() => {
        setPendingRuleIndexes((previous) => {
          const next = new Set(previous);
          next.delete(index);
          return next;
        });
      }),
      () => rules.reload()
    );
  }, [client, rules, runAction]);

  const handleCloseConnection = useCallback((id: string) => {
    runAction(() => client.closeConnection(id), () => connections.reload());
  }, [client, connections, runAction]);

  const handleCloseAllConnections = useCallback(() => {
    if (!window.confirm("Close every active mihomo connection?")) {
      return;
    }
    runAction(() => client.closeAllConnections(), () => connections.reload());
  }, [client, connections, runAction]);

  const controller = health.state.data?.controller;
  const connected = controller?.connected === true;

  return (
    <>
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true">MP</div>
          <div>
            <strong>Mihomo Pilot</strong>
            <span>local control plane</span>
          </div>
        </div>
        <div className="topbar-status">
          <span className={connected ? "connection-pill connection-ok" : "connection-pill connection-bad"}>
            {connected ? `connected · ${controller.mode}` : "controller offline"}
          </span>
          <button type="button" className="button-secondary" onClick={onOpenSettings}>Configure controller</button>
        </div>
      </header>
      {settingsSlot}

      <main className="dashboard-grid">
        <Overview state={overview.state} healthState={health.state} pendingMode={pendingMode} onModeChange={handleModeChange} />
        {actionError === null ? null : <div className="action-error" role="alert">{actionError}</div>}
        <ProxyGroups
          state={proxies.state}
          delayMeasurements={delayMeasurements}
          pendingDelayNames={pendingDelayNames}
          pendingSelection={pendingSelection}
          onSelect={handleSelectProxy}
          onTestDelay={handleTestDelay}
        />
        <ConnectionsTable state={connections.state} onCloseConnection={handleCloseConnection} onCloseAll={handleCloseAllConnections} />
        <RulesTable state={rules.state} pendingRuleIndexes={pendingRuleIndexes} onToggleRule={handleToggleRule} />
      </main>
    </>
  );
}

export default function App() {
  const [settings, setSettings] = useState<ControllerSettings>(() => loadControllerSettings());
  const [settingsOpen, setSettingsOpen] = useState(() => !hasStoredControllerSettings());
  const client = useMemo(() => createPilotClient(settings), [settings]);

  function saveSettings(nextSettings: ControllerSettings): void {
    saveControllerSettings(nextSettings);
    setSettings(nextSettings);
    setSettingsOpen(false);
  }

  return (
    <div className="app-shell">
      <Dashboard
        client={client}
        onOpenSettings={() => setSettingsOpen(true)}
        settingsSlot={settingsOpen ? (
          <SettingsPanel initialSettings={settings} onSave={saveSettings} onClose={() => setSettingsOpen(false)} />
        ) : null}
      />
    </div>
  );
}
