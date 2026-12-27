import { workspaceTabDefinition, type WorkspaceTab } from "../navigation";

interface WorkspaceHeaderProps {
  readonly tab: WorkspaceTab;
  readonly canPreview: boolean;
  readonly busy: boolean;
  readonly busyAction: string | null;
  readonly rollbackAvailable: boolean;
  readonly onPreview: () => void;
  readonly onRollback: () => void;
}

export function WorkspaceHeader({
  tab,
  canPreview,
  busy,
  busyAction,
  rollbackAvailable,
  onPreview,
  onRollback
}: WorkspaceHeaderProps) {
  const definition = workspaceTabDefinition(tab);
  return (
    <header className="workspace-header">
      <div className="workspace-title">
        <h1>{definition.label}</h1>
        <p>{definition.subtitle}</p>
      </div>
      <div className="workspace-actions">
        {rollbackAvailable ? (
          <button type="button" className="button-danger" disabled={busy} onClick={onRollback}>
            {busyAction === "rollback" ? "正在回退…" : "一键回退"}
          </button>
        ) : null}
        <button type="button" className="button-primary" disabled={!canPreview || busy} onClick={onPreview}>
          {busyAction === "preview" ? "正在预览…" : "预览变更"}
        </button>
      </div>
    </header>
  );
}
