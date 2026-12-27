import type { ApplyResponse, PilotPreviewResponse } from "../../shared/pilot";
import { PreviewDrawer } from "./PreviewDrawer";

interface PreviewHostProps {
  readonly open: boolean;
  readonly preview: PilotPreviewResponse | null;
  readonly applying: boolean;
  readonly applyResult: ApplyResponse | null;
  readonly applyError: string | null;
  readonly onClose: () => void;
  readonly onApply: () => void;
}

export function PreviewHost({ open, preview, applying, applyResult, applyError, onClose, onApply }: PreviewHostProps) {
  if (!open || preview === null) {
    return null;
  }
  return (
    <>
      <button type="button" className="preview-backdrop" aria-label="关闭预览" onClick={onClose} />
      <PreviewDrawer
        preview={preview}
        applying={applying}
        applyResult={applyResult}
        applyError={applyError}
        onClose={onClose}
        onApply={onApply}
      />
    </>
  );
}
