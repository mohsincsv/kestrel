import type { ReactNode } from "react";
import { useApp } from "../../store/app.js";
import { useDocTitle } from "../../store/docs.js";

// A document's work-area tab: the shell's own Tab with a file icon and the document's live title.

interface TabProps {
  title: string;
  active: boolean;
  icon?: string;
  onSelect: () => void;
  onClose?: () => void;
}

export function DocTab({ path, active, onSelect, onClose, render: Tab }: { path: string; active: boolean; onSelect: () => void; onClose: () => void; render: (p: TabProps) => ReactNode }) {
  const wsId = useApp((s) => s.activeWorkspaceId);
  const title = useDocTitle(wsId, path);
  return <Tab title={title} icon="file-text" active={active} onSelect={onSelect} onClose={onClose} />;
}
