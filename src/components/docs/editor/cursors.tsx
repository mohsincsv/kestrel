import { type CursorOverlayData, useRemoteCursorOverlayPositions } from "@slate-yjs/react";
import { createPlatePlugin } from "platejs/react";
import { createContext, type RefObject, useContext } from "react";

// Collaborators' carets and selections over the editor: a 2 px bar in their
// colour with their name above it, and their selection tinted at a quarter strength. Positions come from the cursor
// data each page already publishes through the room's awareness. The overlay renders after the editable (inside Slate's
// context) and measures against the box around the editor, which the editor hands down through CursorBox.

export const CursorBox = createContext<RefObject<HTMLDivElement | null> | null>(null);

type CursorData = { name?: string; color?: string };

/** Black or white text, whichever reads better on the label's colour. */
function labelText(color: string): string | undefined {
  if (!/^#[\da-f]{6}$/i.test(color)) return undefined;
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
  return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? "rgb(0 0 0 / 0.8)" : "#fff";
}

function RemoteCursor({ caretPosition, data, selectionRects }: CursorOverlayData<CursorData>) {
  if (!data?.color) return null;
  return (
    <>
      {selectionRects.map((rect, i) => (
        <div key={i} className="pointer-events-none absolute rounded-[2px] opacity-25" style={{ ...rect, backgroundColor: data.color }} />
      ))}
      {caretPosition && (
        <div
          data-remote-caret={data.name}
          className="pointer-events-none absolute top-0 left-0 z-10 w-0.5 rounded-full transition-transform duration-120 ease-out-soft"
          style={{ height: caretPosition.height, transform: `translate(${caretPosition.left}px, ${caretPosition.top}px)`, backgroundColor: data.color }}
        >
          <span
            className="absolute bottom-full left-0 mb-px select-none whitespace-nowrap rounded-chip rounded-bl-[2px] px-1.5 py-px font-sans text-micro leading-4 font-medium shadow-elev-1 animate-[editor-pop_120ms_var(--ease-out-soft)_both]"
            style={{ backgroundColor: data.color, color: labelText(data.color) ?? "rgb(0 0 0 / 0.8)" }}
          >
            {data.name}
          </span>
        </div>
      )}
    </>
  );
}

function RemoteCursors({ containerRef }: { containerRef: RefObject<HTMLDivElement | null> }) {
  const [cursors] = useRemoteCursorOverlayPositions<CursorData>({ containerRef: containerRef as RefObject<HTMLDivElement> });
  return (
    <>
      {cursors.map((c) => (
        <RemoteCursor key={c.clientId} {...c} />
      ))}
    </>
  );
}

function CursorOverlay() {
  const box = useContext(CursorBox);
  return box ? <RemoteCursors containerRef={box} /> : null;
}

export const RemoteCursorsPlugin = createPlatePlugin({ key: "remote-cursors", render: { afterEditable: () => <CursorOverlay /> } });
