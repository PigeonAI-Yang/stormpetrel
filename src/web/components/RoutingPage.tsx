import type {
  CreatePilotChainRequest,
  PilotPublicModel,
  PilotRuntimeResponse,
  UpdateAiLockRequest,
  UpdateDailyFailoverRequest,
  UpdatePilotChainRequest,
  UpdatePilotNodeRequest
} from "../../shared/pilot";
import { AiLockPanel } from "./AiLockPanel";
import { ChainBuilder } from "./ChainBuilder";
import { FailoverPanel } from "./FailoverPanel";

interface RoutingPageProps {
  readonly model: PilotPublicModel | null;
  readonly runtime: PilotRuntimeResponse | null;
  readonly busy: boolean;
  readonly importing: boolean;
  readonly onImport: () => void;
  readonly onCreateChain: (input: CreatePilotChainRequest) => void;
  readonly onUpdateChain: (chainId: string, input: UpdatePilotChainRequest) => void;
  readonly onDeleteChain: (chainId: string) => void;
  readonly onUpdateNode: (nodeId: string, input: UpdatePilotNodeRequest) => void;
  readonly onUpdateAiLock: (input: UpdateAiLockRequest) => void;
  readonly onUpdateDailyFailover: (input: UpdateDailyFailoverRequest) => void;
}

export function RoutingPage({
  model,
  runtime,
  busy,
  importing,
  onImport,
  onCreateChain,
  onUpdateChain,
  onDeleteChain,
  onUpdateNode,
  onUpdateAiLock,
  onUpdateDailyFailover
}: RoutingPageProps) {
  if (model === null) {
    return (
      <section className="empty-state empty-state-large">
        <div>
          <h2>先导入节点，再配置中转与锁区</h2>
          <p>导入只读取 Clash 配置，不会改动原文件，也不会切换当前网络路线。</p>
          <button type="button" className="button-primary" disabled={importing} onClick={onImport}>
            {importing ? "正在导入…" : "从 Clash 导入"}
          </button>
        </div>
      </section>
    );
  }

  return (
    <div className="page-stack routing-stack">
      <ChainBuilder
        config={model.config}
        busy={busy}
        onCreateChain={onCreateChain}
        onUpdateChain={onUpdateChain}
        onDeleteChain={onDeleteChain}
        onUpdateNode={onUpdateNode}
      />
      <AiLockPanel config={model.config} runtime={runtime} busy={busy} onUpdate={onUpdateAiLock} />
      <FailoverPanel config={model.config} runtime={runtime} busy={busy} onUpdate={onUpdateDailyFailover} />
    </div>
  );
}
