// Reads the steer backbone's update lines, the inverse of `updateLine` in
// server/bridge/extensions/util.ts: the type, then `key=value` fields, a value quoted as JSON when it holds spaces or
// quotes. The backbone cuts a line at 600 characters, which can leave the last quoted value without its closing quote.

export interface UpdateLine {
  type: string;
  fields: Record<string, string>;
}

const FIELD = /\s*([a-z_]+)=("(?:[^"\\]|\\.)*"?|[^\s"]+)/y;

function unquote(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const backslashesAtEnd = (s: string) => s.length - s.replace(/\\+$/, "").length;
  const closed = raw.length > 1 && raw.endsWith('"') && backslashesAtEnd(raw.slice(0, -1)) % 2 === 0;
  try {
    return JSON.parse(closed ? raw : `${raw}"`) as string;
  } catch {
    return raw.slice(1, closed ? -1 : undefined);
  }
}

/** One update line, or null when it is not `<type>-update key=value…`. */
export function parseUpdateLine(line: string): UpdateLine | null {
  const head = /^([a-z]+-update)(?=\s|$)/.exec(line.trim());
  if (!head) return null;
  const rest = line.trim().slice(head[1].length);
  const fields: Record<string, string> = {};
  FIELD.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FIELD.exec(rest))) fields[m[1]] = unquote(m[2]);
  return { type: head[1], fields };
}
