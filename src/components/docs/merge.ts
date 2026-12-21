// Merging a document that changed on disk into the one being edited, block by block. `base` is the text the page last read or wrote, `next` is the file now, `current` is the editor.
// Blocks match by content. What `next` removed from `base` is removed from `current` if it is still there, and what
// `next` added is inserted after the nearest block both sides still share. A block both sides changed ends up twice,
// so nothing either side wrote is lost.

export type BlockOp<B> = { type: "remove"; at: number } | { type: "insert"; at: number; blocks: B[] };

const MAX_CELLS = 4_000_000;

/** For each index of `a`, the index of its partner in `b` along one longest common subsequence, or -1. */
function lcsPartners(a: string[], b: string[]): number[] | null {
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_CELLS) return null;
  const len: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) len[i][j] = a[i] === b[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  }
  const partner = new Array<number>(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i] === b[j]) partner[i++] = j++;
    else if (len[i + 1][j] >= len[i][j + 1]) i++;
    else j++;
  }
  return partner;
}

/**
 * The operations that carry base → next over to current, in the order to apply them (highest index first, so every
 * index refers to `current` as it was). Falls back to replacing everything when the documents are too large to match.
 */
export function mergeBlocks<B>(base: B[], next: B[], current: B[], key: (block: B) => string): BlockOp<B>[] {
  const baseKeys = base.map(key);
  const toNext = lcsPartners(baseKeys, next.map(key));
  const toCurrent = lcsPartners(baseKeys, current.map(key));
  if (!toNext || !toCurrent) return [...current.map((_, i) => ({ type: "remove" as const, at: current.length - 1 - i })), { type: "insert", at: 0, blocks: next }];

  const fromBase = new Array<number>(next.length).fill(-1);
  toNext.forEach((j, i) => j >= 0 && (fromBase[j] = i));

  const ops: Array<BlockOp<B> & { order: number }> = [];
  toNext.forEach((j, i) => {
    if (j === -1 && toCurrent[i] !== -1) ops.push({ type: "remove", at: toCurrent[i], order: 0 });
  });

  /** Where in `current` a block that follows next[j] goes: after the closest earlier shared block, else at the top. */
  const slotAfter = (j: number) => {
    for (let k = j; k >= 0; k--) {
      const i = fromBase[k];
      if (i !== -1 && toCurrent[i] !== -1) return toCurrent[i] + 1;
    }
    return 0;
  };
  for (let j = 0; j < next.length; ) {
    if (fromBase[j] !== -1) {
      j++;
      continue;
    }
    const start = j;
    while (j < next.length && fromBase[j] === -1) j++;
    ops.push({ type: "insert", at: slotAfter(start - 1), blocks: next.slice(start, j), order: start });
  }

  // Highest index first; at one index, the removal before the insertions, and later insertions before earlier ones,
  // so each insertion lands in front of the ones that follow it in `next`.
  ops.sort((x, y) => y.at - x.at || (x.type === y.type ? y.order - x.order : x.type === "remove" ? -1 : 1));
  return ops.map(({ order: _order, ...op }) => op as BlockOp<B>);
}
