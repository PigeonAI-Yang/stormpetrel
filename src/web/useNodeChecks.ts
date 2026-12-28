import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { PilotModelResponse } from "../shared/pilot";
import type { PilotClient } from "./api";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

interface UseNodeChecksInput {
  readonly client: PilotClient;
  readonly modelData: PilotModelResponse | null;
  readonly reloadModel: () => void;
  readonly autoCheckEnabled?: boolean;
}

export function useNodeChecks({ client, modelData, reloadModel, autoCheckEnabled = true }: UseNodeChecksInput): {
  readonly importing: boolean;
  readonly checkingAll: boolean;
  readonly pendingNodeIds: ReadonlySet<string>;
  readonly actionError: string | null;
  readonly setActionError: Dispatch<SetStateAction<string | null>>;
  readonly checkNodes: (nodeIds?: readonly string[]) => void;
  readonly importClash: () => void;
} {
  const [importing, setImporting] = useState(false);
  const [checkingAll, setCheckingAll] = useState(false);
  const [pendingNodeIds, setPendingNodeIds] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const autoCheckStarted = useRef(false);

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
    const currentModel = modelData?.model;
    if (!autoCheckEnabled || currentModel == null || autoCheckStarted.current) {
      return;
    }
    autoCheckStarted.current = true;
    const hasUncheckedNode = currentModel.config.nodes.some((node) => currentModel.statuses[node.id] === undefined);
    if (hasUncheckedNode) {
      checkNodes();
    }
  }, [autoCheckEnabled, checkNodes, modelData]);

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

  return { importing, checkingAll, pendingNodeIds, actionError, setActionError, checkNodes, importClash };
}
