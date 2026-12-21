import { Type } from "typebox";

/** A plain `{type: "string", enum}` schema, which every provider accepts (TypeBox unions become anyOf). */
export function stringEnum<const T extends readonly string[]>(values: T, description?: string) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...(description ? { description } : {}) });
}

export function reply(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], details: {}, ...(isError ? { isError: true } : {}) };
}

export const now = () => new Date().toISOString();

/** The kinds of line the steer backbone carries from crew work; a unit that sends a new kind adds it here. */
export type UpdateType = "agent-update" | "task-update";

/** One steer-backbone line: the type, then `key=value` fields in order, values quoted when they hold spaces or quotes. Empty fields are left out. */
export function updateLine(type: UpdateType, fields: Record<string, string | undefined>): string {
  const parts = Object.entries(fields).flatMap(([key, value]) => {
    const clean = value?.replace(/\s+/g, " ").trim();
    if (!clean) return [];
    return [`${key}=${/^[^\s"]+$/.test(clean) ? clean : JSON.stringify(clean)}`];
  });
  return [type, ...parts].join(" ");
}
