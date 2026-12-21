import { dirname } from "node:path";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SessionRecord } from "../../../shared/types.js";
import type { SessionHost } from "../host.js";
import type { KernelResult, KernelSessionSpec, KernelStatus } from "../kernel-manager.js";
import { outputsDir } from "./output-store.js";

// The python tool: one persistent kernel per session, started on the
// first call, with the workspace's saved tool results as `outputs` and `rlm.ask` routed back through the bridge.

/** How much of a running cell's output each live update carries; the final result carries all of it. */
const LIVE_TAIL = 4_000;

/** The kernel runs in the workspace, and its state dir is the one whose outputs/ the output store writes. */
export function kernelSession(record: SessionRecord): KernelSessionSpec {
  return { stateDir: dirname(outputsDir(record.workspaceId)), cwd: record.cwd };
}

type CellDetails = { status: KernelStatus | "running"; executionCount: number | null; resetRequired: boolean };

const STOP_NOTE: Partial<Record<KernelStatus, (r: KernelResult, timeoutS: number) => string>> = {
  error: (r) => (r.error ? `${r.error.ename}: ${r.error.evalue}` : "the cell raised an error"),
  timeout: (_r, timeoutS) => `stopped after ${timeoutS} s`,
  cancelled: () => "stopped before it finished",
  transport_error: (r) => (r.error ? `${r.error.ename}: ${r.error.evalue}` : "the kernel stopped responding"),
};

/** The status line comes first so it survives the output store's 1200-character preview of a long result. */
export function formatCell(r: KernelResult, timeoutS: number): string {
  const head = [`status: ${r.status}`];
  if (r.executionCount !== null) head.push(`cell ${r.executionCount}`);
  const note = STOP_NOTE[r.status]?.(r, timeoutS);
  if (note) head.push(note);
  if (r.resetRequired) head.push("the kernel restarted, so every variable is gone (board is kept)");
  else if (r.status === "timeout" || r.status === "cancelled") head.push("variables set before the stop are kept");
  const output = r.content.map((c) => c.text).join("");
  return output ? `${head.join(" · ")}\n${output}` : `${head.join(" · ")} · no output`;
}

function cellReply(r: KernelResult, timeoutS: number) {
  const details: CellDetails = { status: r.status, executionCount: r.executionCount, resetRequired: r.resetRequired };
  return { content: [{ type: "text" as const, text: formatCell(r, timeoutS) }], details, ...(r.status === "success" ? {} : { isError: true }) };
}

const NOT_STARTED: KernelResult = { status: "cancelled", executionCount: null, error: null, resetRequired: false, content: [] };

const DESCRIPTION = [
  "Run Python in this conversation's own kernel. Variables, imports and functions stay between calls until the kernel restarts (after 10 idle minutes or a crash).",
  "The working directory is the workspace. Print values, or end the cell with an expression to see its value.",
  'When a tool result says [Saved as outputs["out_…"] …], open the full text with outputs["out_…"] and its .head(), .tail(), .grep(pattern), .slice(a, b), .chunks(), .json_lines() and .text; outputs.recent() and outputs.find(tool=…) list saved results.',
  "rlm.ask(prompt) sends one prompt to a fast, cheap model and returns its reply as a string, up to 40 times per cell.",
  "board is a dict saved to disk that survives kernel restarts (it is not the board tool).",
  "Calls run one at a time. A cell still running after `timeout` seconds is interrupted and keeps its variables.",
].join(" ");

export function pythonTool(host: SessionHost): ExtensionFactory {
  return (pi) => {
    pi.registerTool(
      defineTool({
        name: "python",
        label: "Python",
        description: DESCRIPTION,
        executionMode: "sequential",
        parameters: Type.Object({
          code: Type.String({ minLength: 1, description: "The Python source of one cell. Top-level await works." }),
          timeout: Type.Number({ exclusiveMinimum: 0, description: "Seconds the cell may run before it is interrupted." }),
        }),
        async execute(_id, { code, timeout }, signal, onUpdate) {
          if (signal?.aborted) return cellReply(NOT_STARTED, timeout);
          const sessionId = host.record.id;
          const stop = () => host.kernels.interrupt(sessionId);
          signal?.addEventListener("abort", stop, { once: true });
          let live = "";
          try {
            const result = await host.kernels.execute(sessionId, code, timeout * 1000, (frame) => {
              if (frame.type !== "stream") return;
              live = (live + frame.text).slice(-LIVE_TAIL);
              const details: CellDetails = { status: "running", executionCount: null, resetRequired: false };
              onUpdate?.({ content: [{ type: "text", text: `status: running\n${live}` }], details });
            });
            return cellReply(result, timeout);
          } finally {
            signal?.removeEventListener("abort", stop);
          }
        },
      }),
    );
  };
}
