// A wide field of small workers funnelling into a few high-leverage steps.

const NS = "http://www.w3.org/2000/svg";

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const f1 = (n) => n.toFixed(1);

export function mount(host) {
  const rand = rng(23);
  const W = 600;
  const H = 580;
  const roles = [
    { x: 100, name: ["Reframe", "stalled search"] },
    { x: 300, name: ["Synthesize", "winning branches"] },
    { x: 500, name: ["Scrutinize", "verifier edges"] },
  ];
  const cy = 440;
  const R = 30;
  const dots = [];
  const cols = 24;
  const rows = 11;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = 28 + ((W - 56) * (c + 0.5 + (rand() - 0.5) * 0.7)) / cols;
      const y = 56 + (250 * (r + 0.5 + (rand() - 0.5) * 0.7)) / rows;
      dots.push({ x, y, kind: Math.floor(rand() * 3), i: r * cols + c });
    }
  }

  let lines = "";
  for (const role of roles) {
    const near = dots
      .map((d) => ({ d, k: Math.abs(d.x - role.x) + rand() * 120 }))
      .sort((a, b) => a.k - b.k)
      .slice(0, 22);
    for (const { d } of near) lines += `M${f1(d.x)} ${f1(d.y)}L${role.x} ${cy - R}`;
  }

  let marks = "";
  for (const d of dots) {
    const delay = f1((d.i % 37) * 0.018);
    const style = `transition-delay:${delay}s`;
    if (d.kind === 0) marks += `<circle class="dot" style="${style}" cx="${f1(d.x)}" cy="${f1(d.y)}" r="2.3" fill="currentColor" fill-opacity=".62"/>`;
    else if (d.kind === 1) marks += `<circle class="dot" style="${style}" cx="${f1(d.x)}" cy="${f1(d.y)}" r="2.7" fill="none" stroke="currentColor" stroke-opacity=".62"/>`;
    else marks += `<path class="dot" style="${style}" d="M${f1(d.x - 3.2)} ${f1(d.y)}h6.4" stroke="currentColor" stroke-opacity=".62" stroke-width="1.2" stroke-linecap="round"/>`;
  }

  const big = roles
    .map(
      (r) => `<g><circle cx="${r.x}" cy="${cy}" r="${R}" fill="var(--paper)" stroke="var(--accent)" stroke-width="1.5"/><circle cx="${r.x}" cy="${cy}" r="${R - 7}" fill="none" stroke="var(--accent)" stroke-opacity=".35"/><circle cx="${r.x}" cy="${cy}" r="3.4" fill="var(--accent)"/>` +
        `<text class="pf-role" x="${r.x}" y="${cy + R + 30}" text-anchor="middle">${r.name[0]}</text><text x="${r.x}" y="${cy + R + 50}" text-anchor="middle">${r.name[1]}</text></g>`,
    )
    .join("");

  host.innerHTML =
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="A wide field of many small marks, standing for fast and low-cost workers, narrowing to three large circles, standing for the few steps given to frontier reasoning models" style="color:var(--ink)">` +
    `<text x="28" y="26">Wide exploration</text><text x="${W - 28}" y="26" text-anchor="end">Fast, lower-cost, open-weight</text>` +
    `<path d="${lines}" fill="none" stroke="currentColor" stroke-opacity=".07" stroke-width=".6"/>` +
    marks +
    `<path d="M28 336H${W - 28}" stroke="currentColor" stroke-opacity=".28" stroke-dasharray="1 4"/>` +
    `<text x="28" y="360">Frontier reasoning</text>` +
    big +
    `</svg>`;
}
