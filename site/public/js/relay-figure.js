// The centerpiece: seven relay cycles drawn on a canvas.
// Rings are cycles. In each cycle a wave of candidate lines leaves the current frontier node,
// most are pruned, and the one that clears the gate becomes the next verified frontier node.
// draw() is a pure function of time, so a still frame and an animated frame are the same code.

const TAU = Math.PI * 2;
export const CYCLES = 7;
const T_START = 0.35;
const T_CYCLE = 1.25;
const T_HOLD = 4.5;
const T_FADE = 1.1;
export const T_BUILD_END = T_START + CYCLES * T_CYCLE + 0.45;
export const T_LOOP = T_BUILD_END + T_HOLD + T_FADE;

const FRONTIER_ANGLES = [-1.86, -1.12, -0.38, 0.36, 1.1, 1.84, 2.58];
const OFFSETS = [-1.3, -1.08, -0.9, -0.74, -0.58, -0.44, -0.3, 0.3, 0.44, 0.58, 0.74, 0.9, 1.08, 1.3];
const MERGE_SPLIT = 0.2;
const MERGE_CYCLE = 3;

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const outCubic = (u) => 1 - Math.pow(1 - u, 3);
const outBack = (u) => 1 + 2.2 * Math.pow(u - 1, 3) + 1.2 * Math.pow(u - 1, 2);
const polar = (cx, cy, r, a) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];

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

function buildPlan() {
  const rand = rng(11);
  return FRONTIER_ANGLES.map((a, k) => {
    const merge = k === MERGE_CYCLE;
    const winners = merge ? [-MERGE_SPLIT, MERGE_SPLIT] : [0];
    const candidates = OFFSETS.filter((o) => !merge || Math.abs(o) > 0.4).map((off, i) => ({
      off,
      family: i % 3,
      delay: rand() * 0.2,
      dur: 0.5 + rand() * 0.28,
      reachesGate: rand() < 0.38,
      stop: 0.42 + rand() * 0.45,
    }));
    for (const w of winners) candidates.push({ off: w, win: true, family: 0, delay: rand() * 0.08, dur: 0.62, reachesGate: true, stop: 1 });
    return { k, a, merge, candidates };
  });
}
const PLAN = buildPlan();

export const PALETTES = {
  light: { ink: [22, 21, 19], accent: [181, 48, 27], gate: [185, 138, 46] },
  dark: { ink: [246, 243, 234], accent: [226, 120, 96], gate: [214, 170, 86] },
};
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const lerpC = (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
const DASH = [[], [5, 4], [1.2, 3.4]];

export function draw(ctx, g, t, pal, opts = {}) {
  const { cx, cy, R } = g;
  const rot = opts.still ? 0 : t * 0.012;
  const inkA = opts.inkAlpha ?? 1;
  const fadeStart = T_BUILD_END + T_HOLD;
  const master = opts.still ? 1 : t > fadeStart ? 1 - clamp((t - fadeStart) / T_FADE) : 1;
  ctx.save();
  ctx.clearRect(0, 0, g.w, g.h);
  ctx.globalAlpha = master * inkA;
  ctx.lineCap = "round";
  ctx.lineWidth = 1;

  const ring = (k) => (R * k) / CYCLES;
  const ringProgress = (k) => (opts.still ? 1 : outCubic(clamp((t - 0.07 * k) / 1.5)));

  for (let k = CYCLES + 1; k <= CYCLES + 8; k++) {
    const p = ringProgress(Math.min(k - CYCLES, CYCLES));
    ctx.strokeStyle = rgba(pal.ink, 0.045);
    ctx.beginPath();
    ctx.arc(cx, cy, ring(k), -Math.PI / 2, -Math.PI / 2 + TAU * p);
    ctx.stroke();
  }

  const spokeA = opts.still ? 1 : clamp(t / 1.3);
  ctx.strokeStyle = rgba(pal.ink, 0.07 * spokeA);
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * TAU;
    const [x1, y1] = polar(cx, cy, ring(1) * 0.4, a);
    const [x2, y2] = polar(cx, cy, R * 1.075 * Math.max(spokeA, 0.001), a);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  for (let k = 1; k <= CYCLES; k++) {
    const p = ringProgress(k);
    ctx.strokeStyle = rgba(pal.ink, k === CYCLES ? 0.4 : 0.22);
    ctx.beginPath();
    ctx.arc(cx, cy, ring(k), -Math.PI / 2, -Math.PI / 2 + TAU * p);
    ctx.stroke();
  }

  ctx.strokeStyle = rgba(pal.ink, 0.38 * spokeA);
  for (let i = 0; i < 120; i++) {
    const a = (i / 120) * TAU + rot;
    const major = i % 5 === 0;
    const [x1, y1] = polar(cx, cy, R + 7, a);
    const [x2, y2] = polar(cx, cy, R + (major ? 15 : 11), a);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  ctx.strokeStyle = rgba(pal.ink, 0.1 * spokeA);
  ctx.beginPath();
  ctx.moveTo(g.axisLeft, cy);
  ctx.lineTo(g.axisRight, cy);
  ctx.stroke();
  ctx.strokeStyle = rgba(pal.ink, 0.22 * spokeA);
  ctx.beginPath();
  ctx.moveTo(cx, cy + ring(1) * 0.35);
  ctx.lineTo(cx, cy + R + 26);
  ctx.stroke();
  ctx.font = `10px "Geist Mono", ui-monospace, monospace`;
  ctx.fillStyle = rgba(pal.ink, 0.55 * spokeA);
  ctx.textBaseline = "middle";
  for (let k = 1; k <= CYCLES; k++) {
    const y = cy + ring(k);
    ctx.beginPath();
    ctx.moveTo(cx - 3, y);
    ctx.lineTo(cx + 3, y);
    ctx.stroke();
    ctx.fillText(String(k).padStart(2, "0"), cx + 8, y);
  }

  const node = (k) => (k === 0 ? [cx, cy] : polar(cx, cy, ring(k), FRONTIER_ANGLES[k - 1]));
  const tNow = opts.still ? T_BUILD_END + 1 : t;

  const frontier = [];
  for (const c of PLAN) {
    const s = tNow - (T_START + c.k * T_CYCLE);
    if (s < 0) continue;
    const P = node(c.k);
    const nextR = ring(c.k + 1);
    const tips = [];

    for (const cand of c.candidates) {
      const ang = c.a + cand.off;
      const E = polar(cx, cy, nextR, ang);
      const u = clamp((s - cand.delay) / cand.dur);
      const reach = cand.win || cand.reachesGate ? 1 : cand.stop;
      const e = outCubic(u) * reach;
      const H = [P[0] + (E[0] - P[0]) * e, P[1] + (E[1] - P[1]) * e];
      if (cand.win) {
        tips.push({ E, ang, q: clamp((s - 0.88) / 0.3), u });
        continue;
      }
      const settle = clamp((s - (cand.delay + cand.dur)) / 0.55);
      const alpha = 0.5 - 0.33 * settle;
      ctx.strokeStyle = rgba(pal.ink, alpha);
      ctx.setLineDash(DASH[cand.family]);
      ctx.beginPath();
      ctx.moveTo(P[0], P[1]);
      ctx.lineTo(H[0], H[1]);
      ctx.stroke();
      ctx.setLineDash([]);
      if (u >= 1) {
        const dx = E[0] - P[0];
        const dy = E[1] - P[1];
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const m = cand.reachesGate ? 5 : 3.5;
        ctx.strokeStyle = rgba(pal.ink, 0.2 + 0.3 * (1 - settle));
        ctx.beginPath();
        ctx.moveTo(H[0] - nx * m, H[1] - ny * m);
        ctx.lineTo(H[0] + nx * m, H[1] + ny * m);
        ctx.stroke();
      }
    }

    const flash = Math.sin(Math.PI * clamp((s - 0.82) / 0.5));
    const gateA = 0.34 * clamp((s - 0.85) / 0.45) + 0.6 * Math.max(flash, 0);
    if (gateA > 0) {
      ctx.strokeStyle = rgba(pal.gate, gateA);
      ctx.lineWidth = 1.3 + 0.6 * Math.max(flash, 0);
      ctx.beginPath();
      ctx.arc(cx, cy, nextR, c.a - 1.38, c.a + 1.38);
      ctx.stroke();
      ctx.lineWidth = 1;
    }

    for (const w of tips) {
      const e = outCubic(w.u);
      const H = [P[0] + (w.E[0] - P[0]) * e, P[1] + (w.E[1] - P[1]) * e];
      const col = lerpC(pal.ink, pal.accent, w.q);
      ctx.strokeStyle = rgba(col, 0.62 + 0.38 * w.q);
      ctx.lineWidth = 1 + 0.8 * w.q;
      ctx.beginPath();
      ctx.moveTo(P[0], P[1]);
      ctx.lineTo(H[0], H[1]);
      ctx.stroke();
      ctx.lineWidth = 1;
    }

    if (c.merge) {
      const m = clamp((s - 1.0) / 0.22);
      if (m > 0) {
        ctx.strokeStyle = rgba(pal.accent, 1);
        ctx.lineWidth = 1.8;
        for (const w of [-MERGE_SPLIT, MERGE_SPLIT]) {
          ctx.beginPath();
          ctx.arc(cx, cy, nextR, c.a + w, c.a + w * (1 - m), w > 0);
          ctx.stroke();
        }
        ctx.lineWidth = 1;
      }
    }
    frontier.push({ k: c.k, s });
  }

  const nodeAt = (k) => (k === 0 ? [cx, cy] : polar(cx, cy, ring(k), FRONTIER_ANGLES[k - 1]));
  ctx.fillStyle = rgba(pal.accent, 1);
  ctx.beginPath();
  ctx.arc(cx, cy, 3.4, 0, TAU);
  ctx.fill();
  for (const f of frontier) {
    const k = f.k + 1;
    const q = clamp((f.s - (PLAN[f.k].merge ? 1.1 : 0.95)) / 0.3);
    if (q <= 0) continue;
    const N = nodeAt(k);
    const prev = nodeAt(k - 1);
    if (!PLAN[f.k].merge) {
      ctx.strokeStyle = rgba(pal.accent, 1);
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(prev[0], prev[1]);
      ctx.lineTo(N[0], N[1]);
      ctx.stroke();
      ctx.lineWidth = 1;
    } else {
      ctx.strokeStyle = rgba(pal.accent, 1);
      ctx.lineWidth = 1.8;
      for (const w of [-MERGE_SPLIT, MERGE_SPLIT]) {
        const E = polar(cx, cy, ring(k), PLAN[f.k].a + w);
        ctx.beginPath();
        ctx.moveTo(prev[0], prev[1]);
        ctx.lineTo(E[0], E[1]);
        ctx.stroke();
      }
      ctx.lineWidth = 1;
    }
    const sc = Math.max(0, outBack(q));
    ctx.fillStyle = rgba(pal.accent, 1);
    ctx.beginPath();
    ctx.arc(N[0], N[1], 3.6 * sc, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = rgba(pal.accent, 0.4 * (1 - q));
    ctx.beginPath();
    ctx.arc(N[0], N[1], 4 + 14 * q, 0, TAU);
    ctx.stroke();
  }

  const last = frontier.find((f) => f.k === CYCLES - 1);
  if (last && clamp((last.s - 0.95) / 0.3) >= 1) {
    const N = nodeAt(CYCLES);
    const pulse = opts.still ? 0 : ((tNow * 0.55) % 1);
    ctx.strokeStyle = rgba(pal.accent, 0.5 * (1 - pulse));
    ctx.beginPath();
    ctx.arc(N[0], N[1], 6 + 12 * pulse, 0, TAU);
    ctx.stroke();
    ctx.font = `10px "Geist Mono", ui-monospace, monospace`;
    ctx.fillStyle = rgba(pal.accent, 1);
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText("FRONTIER", N[0], N[1] + 14);
    ctx.textAlign = "start";
  }
  ctx.restore();
}

// Fits the figure to a stage element and runs it. `still` draws the finished frame once.
export function mount(canvas, stage, { palette = PALETTES.light, still = false, inkAlpha = 1 } = {}) {
  const ctx = canvas.getContext("2d");
  let g = null;
  let dpr = 1;
  let visible = true;
  let raf = 0;
  let t0 = 0;

  function layout() {
    const cr = canvas.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.round(cr.width * dpr);
    canvas.height = Math.round(cr.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const R = Math.min(sr.height * 0.5 - 34, sr.width * 0.5 - 40);
    g = { w: cr.width, h: cr.height, cx: sr.left - cr.left + sr.width / 2, cy: sr.top - cr.top + sr.height / 2 - 4, R: Math.max(R, 60), axisLeft: 0, axisRight: cr.width };
  }

  function frame(now) {
    raf = 0;
    if (!visible) return;
    if (!t0) t0 = now;
    draw(ctx, g, ((now - t0) / 1000) % T_LOOP, palette, { inkAlpha });
    raf = requestAnimationFrame(frame);
  }

  function renderStill() {
    layout();
    draw(ctx, g, T_BUILD_END + 1, palette, { still: true, inkAlpha });
  }

  function start() {
    layout();
    if (still) return renderStill();
    if (!raf) raf = requestAnimationFrame(frame);
  }

  const ro = new ResizeObserver(() => (still ? renderStill() : layout()));
  ro.observe(canvas);
  ro.observe(stage);
  if (!still) {
    new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible && !raf) raf = requestAnimationFrame(frame);
    }).observe(canvas);
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => still && renderStill());
  start();
  return { redraw: renderStill };
}
