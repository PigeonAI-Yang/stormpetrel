import { useState } from "react";
import type { ControllerSettings } from "../../shared/control-plane";
import type { PilotRuntimeResponse, UpdatePilotRuntimeSettingsRequest } from "../../shared/pilot";
import type { PilotClient } from "../api";
import type { QueryResult } from "../hooks";
import { AdvancedView } from "./AdvancedView";
import { RuntimeStatusPanel } from "./RuntimeStatusPanel";
import { SettingsPanel } from "./SettingsPanel";
import { TunCutoverPanel } from "./TunCutoverPanel";

interface SettingsPageProps {
  readonly client: PilotClient;
  readonly initialSettings: ControllerSettings;
  readonly runtimeState: QueryResult<PilotRuntimeResponse>;
  readonly onSave: (settings: ControllerSettings) => void;
  readonly onSaveRuntime: (settings: UpdatePilotRuntimeSettingsRequest) => void;
}

export function SettingsPage({ client, initialSettings, runtimeState, onSave, onSaveRuntime }: SettingsPageProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  return (
    <div className="page-stack">
      <SettingsPanel
        initialSettings={initialSettings}
        runtimeSettings={runtimeState.data?.settings ?? null}
        onSave={onSave}
        onSaveRuntime={onSaveRuntime}
      />
      <RuntimeStatusPanel state={runtimeState} />
      <TunCutoverPanel
        client={client}
        runtime={runtimeState.data}
        onSaveRuntime={onSaveRuntime}
      />
      <section className="panel-section advanced-section" aria-labelledby="advanced-title">
        <div className="panel-heading advanced-heading">
          <div>
            <p className="section-kicker">高级诊断</p>
            <h2 id="advanced-title">代理组 / 规则 / 连接表</h2>
            <p className="muted-line">只在你明确展开时连接实时诊断数据；操作会立即影响当前内核。</p>
          </div>
          <button type="button" className="button-secondary" onClick={() => setAdvancedOpen((open) => !open)}>
            {advancedOpen ? "收起诊断" : "展开诊断"}
          </button>
        </div>
        {advancedOpen ? <AdvancedView client={client} /> : null}
      </section>
    </div>
  );
}
