// The list generator. The runner and the verifier both use this exact source, so a case can be sent as a seed instead of as data.
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` integers below `range`, the same every time for one seed. */
export function randomList(rand, n, range) {
  return Array.from({ length: n }, () => Math.floor(rand() * range));
}

/** A case is either `{ input }` or `{ gen: { seed, n, range } }`. */
export function expand(c) {
  return c.gen ? randomList(seeded(c.gen.seed), c.gen.n, c.gen.range) : c.input;
}
