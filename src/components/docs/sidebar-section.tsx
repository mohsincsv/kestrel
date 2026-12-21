import { motion } from "motion/react";
import { useState } from "react";
import { toast } from "sonner";
import type { DocSummary } from "../../../shared/docs.js";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { useDocs } from "../../store/docs.js";
import { usePoll } from "../channels/people.js";
import { Icon } from "../ui/icon.js";
import { NAV_SPRING, Tooltip } from "../ui/primitives.js";

// Sidebar "Recent notebooks" section: one row per Markdown document in the workspace, newest first, with the same row look as
// Section rows and a "New notebook" action that opens the new page as a tab.

const NO_DOCS: DocSummary[] = [];
const SHOWN = 8;

function DocRow({ doc, active }: { doc: DocSummary; active: boolean }) {
  const openDoc = useApp((s) => s.openDoc);
  const live = useDocs((s) => s.liveTitles[doc.path]);
  return (
    <div className="group/row relative flex animate-fade-in items-center" data-doc-row={doc.path}>
      {active ? (
        <motion.span layoutId="nav-pill" className="k-plate-soft pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap" transition={NAV_SPRING} />
      ) : (
        <span className="pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap transition-colors duration-150 group-hover/row:bg-foreground/[0.04]" />
      )}
      <button
        type="button"
        onClick={() => openDoc(doc.path)}
        title={doc.path}
        aria-current={active ? "page" : undefined}
        className="relative flex k-row min-w-0 flex-1 cursor-pointer items-center gap-2 pl-4.5 pr-4.5 text-left outline-none"
      >
        <Icon
          name="file-text"
          className={cn("size-4 shrink-0 transition-[color,transform] duration-200 group-hover/row:scale-110 group-hover/row:text-foreground/80", active ? "text-foreground" : "text-muted-foreground")}
        />
        <span className={cn("min-w-0 flex-1 truncate font-sans text-body transition-colors group-hover/row:text-foreground", active ? "font-medium text-foreground" : "text-foreground/80")}>
          {live ?? doc.title}
        </span>
      </button>
    </div>
  );
}

export function NewDocButton({ workspaceId }: { workspaceId: string }) {
  const create = useDocs((s) => s.create);
  const openDoc = useApp((s) => s.openDoc);
  return (
    <Tooltip content="New notebook">
      <button
        type="button"
        aria-label="New notebook"
        onClick={() =>
          void create(workspaceId).then(openDoc, (err: unknown) => toast.error("Document not created", { description: err instanceof Error ? err.message : String(err) }))
        }
        className="group/add flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.05] hover:text-foreground"
      >
        <Icon name="plus" className="size-[13px] transition-transform duration-200 group-hover/add:rotate-90" />
      </button>
    </Tooltip>
  );
}

export function DocRows({ workspaceId }: { workspaceId: string }) {
  const docs = useDocs((s) => s.docs[workspaceId]) ?? NO_DOCS;
  const refresh = useDocs((s) => s.refresh);
  const view = useApp((s) => s.view);
  const [all, setAll] = useState(false);
  usePoll(() => refresh(workspaceId), 4000);
  if (!docs.length) return <p className="mx-2 px-2.5 py-1.5 text-body text-muted-foreground">No notebooks yet.</p>;
  const shown = all ? docs : docs.slice(0, SHOWN);
  return (
    <>
      {shown.map((d) => (
        <DocRow key={d.path} doc={d} active={view.kind === "doc" && view.path === d.path} />
      ))}
      {docs.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="mx-2 flex k-row items-center px-2.5 text-left text-body text-muted-foreground hover:text-foreground">
          Show {docs.length - shown.length} more
        </button>
      )}
    </>
  );
}
