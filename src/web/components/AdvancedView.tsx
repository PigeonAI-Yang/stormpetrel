import { useCallback, useState } from "react";
import type { Mode } from "../../shared/control-plane";
import type { PilotClient } from "../api";
import { usePolling } from "../hooks";
import { ConnectionsTable } from "./ConnectionsTable";
import { Overview } from "./Overview";
import { ProxyGroups, type DelayMeasurement } from "./ProxyGroups";
import { RulesTable } from "./RulesTable";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

export function AdvancedView({ client }: { readonly client: PilotClient }) {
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
    if (!window.confirm("确定关闭所有活动连接吗？正在下载或同步的内容可能会中断。")) {
      return;
    }
    runAction(() => client.closeAllConnections(), () => connections.reload());
  }, [client, connections, runAction]);

  return (
    <main className="dashboard-grid" aria-label="高级视图">
      <div className="inline-warning advanced-warning">
        高级视图直接显示并操作当前 mihomo 控制器。切换模式、代理或关闭连接会立即影响本机网络，请只在清楚后果时使用。
      </div>
      {actionError === null ? null : <div className="action-error" role="alert">{actionError}</div>}
      <Overview state={overview.state} healthState={health.state} pendingMode={pendingMode} onModeChange={handleModeChange} />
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
  );
}
