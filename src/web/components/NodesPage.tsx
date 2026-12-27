import type { PilotModelResponse, UpdatePilotNodeRequest } from "../../shared/pilot";
import type { QueryResult } from "../hooks";
import { MachineStatusPanel } from "./MachineStatusPanel";

interface NodesPageProps {
  readonly state: QueryResult<PilotModelResponse>;
  readonly controllerConnected: boolean | null;
  readonly importing: boolean;
  readonly checkingAll: boolean;
  readonly mutating: boolean;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly onImport: () => void;
  readonly onCheckAll: () => void;
  readonly onCheckNode: (nodeId: string) => void;
  readonly onUpdateNode: (nodeId: string, input: UpdatePilotNodeRequest) => void;
}

export function NodesPage(props: NodesPageProps) {
  return <MachineStatusPanel {...props} />;
}
