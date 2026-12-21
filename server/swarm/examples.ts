import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ExampleProgram {
  id: string;
  name: string;
  objective: string;
  path: string;
}

const ROOT = fileURLToPath(new URL("../../examples/programs", import.meta.url));

export function listExamples(root = ROOT): ExampleProgram[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    try {
      const spec = JSON.parse(readFileSync(join(root, entry.name, "program.json"), "utf8")) as { name?: unknown; objective?: unknown };
      if (typeof spec.name !== "string" || typeof spec.objective !== "string") return [];
      return [{ id: entry.name, name: spec.name, objective: spec.objective, path: join(root, entry.name) }];
    } catch {
      return [];
    }
  });
}
