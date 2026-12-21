import { motion } from "motion/react";
import { useState } from "react";
import { cn } from "../../lib/utils.js";
import { useApp } from "../../store/app.js";
import { ActorAvatar, usePeople } from "../channels/people.js";
import { NAV_SPRING } from "../ui/primitives.js";

// Sidebar "Agents" section: the crew, four at a time, each opening its profile, where the Heartbeat tab lives.

const PAGE = 4;

export function AgentRows() {
  const { crew } = usePeople();
  const view = useApp((s) => s.view);
  const openAgent = useApp((s) => s.openAgent);
  const [shown, setShown] = useState(PAGE);
  const activeId = view.kind === "agent" ? view.agentId : null;
  return (
    <>
      {crew.slice(0, shown).map((agent) => {
        const active = agent.id === activeId;
        return (
          <div key={agent.id} className="group/row relative flex animate-fade-in items-center" data-agent-row={agent.id}>
            {active ? (
              <motion.span layoutId="nav-pill" className="k-plate-soft pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap" transition={NAV_SPRING} />
            ) : (
              <span className="pointer-events-none absolute inset-x-2 inset-y-0 rounded-keycap transition-colors duration-150 group-hover/row:bg-foreground/[0.04]" />
            )}
            <button
              type="button"
              onClick={() => openAgent(agent.id)}
              title={agent.description || agent.name}
              aria-label={`Open ${agent.name} profile`}
              aria-current={active ? "page" : undefined}
              className="relative flex k-row min-w-0 flex-1 cursor-pointer items-center gap-2 pl-4.5 pr-4.5 text-left outline-none"
            >
              <ActorAvatar kind="agent" id={agent.id} name={agent.name} size={20} className="-mx-px shrink-0" />
              <span className={cn("min-w-0 flex-1 truncate font-sans text-body transition-colors group-hover/row:text-foreground", active ? "font-medium text-foreground" : "text-foreground/80")}>
                {agent.name}
              </span>
            </button>
          </div>
        );
      })}
      {crew.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="mx-2 flex k-row items-center px-2.5 text-left text-body text-muted-foreground hover:text-foreground">
          Show {crew.length - shown} more
        </button>
      )}
    </>
  );
}
