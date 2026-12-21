// The verifier gate as a strip. A wave leaves the frontier at the left, most candidates stop short
// or fail at the gate, three pass and merge. Scroll position sets the progress; reduced motion shows the end.

const TAU = Math.PI * 2;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const outCubic = (u) => 1 - Math.pow(1 - u, 3);
const INK = [22, 21, 19];
const ACCENT = [181, 48, 27];
const GATE = [185, 138, 46];
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const DASH = [[], [5, 4], [1.2, 3.4]];
const SURVIVORS = new Set([7, 15, 23]);
const N = 31;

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

const rand = rng(5);
const CANDS = Array.from({ length: N }, (_, i) => ({
  y: 0.06 + (0.88 * (i + (rand() - 0.5) * 0.5)) / (N - 1),
  family: i % 3,
  delay: rand() * 0.1,
  stop: SURVIVORS.has(i) ? 1 : rand() < 0.45 ? 1 : 0.35 + rand() * 0.5,
}));

function draw(ctx, w, h, p) {
  ctx.clearRect(0, 0, w, h);
  ctx.lineCap = "round";
  ctx.lineWidth = 1;
  const x0 = w * 0.07;
  const xg = w * 0.6;
  const xm = w * 0.82;
  const x1 = w * 0.94;
  const y0 = h / 2;
  const mono = `10px "Geist Mono", ui-monospace, monospace`;

  ctx.strokeStyle = rgba(INK, 0.05);
  for (let i = 1; i < 12; i++) {
    const x = (w * i) / 12;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  ctx.strokeStyle = rgba(INK, 0.1);
  ctx.beginPath();
  ctx.moveTo(0, y0);
  ctx.lineTo(w, y0);
  ctx.stroke();

  const extend = clamp(p / 0.5);
  const verdict = clamp((p - 0.5) / 0.12);
  const pass = clamp((p - 0.6) / 0.2);
  const promote = clamp((p - 0.8) / 0.2);

  for (let i = 0; i < N; i++) {
    const c = CANDS[i];
    const yt = c.y * h;
    const u = outCubic(clamp((extend - c.delay) / (1 - 0.1)));
    const e = u * c.stop;
    const hx = x0 + (xg - x0) * e;
    const hy = y0 + (yt - y0) * e;
    const survivor = SURVIVORS.has(i);
    const dim = survivor ? 1 : 1 - 0.7 * verdict;
    const col = survivor ? [INK[0] + (ACCENT[0] - INK[0]) * verdict, INK[1] + (ACCENT[1] - INK[1]) * verdict, INK[2] + (ACCENT[2] - INK[2]) * verdict] : INK;
    ctx.strokeStyle = rgba(col, (survivor ? 0.6 + 0.4 * verdict : 0.5) * (survivor ? 1 : dim));
    ctx.lineWidth = survivor ? 1 + 0.8 * verdict : 1;
    ctx.setLineDash(survivor && verdict > 0.5 ? [] : DASH[c.family]);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(hx, hy);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    if (u > 0.98 && !survivor) {
      ctx.strokeStyle = rgba(INK, 0.5 * dim);
      ctx.beginPath();
      ctx.moveTo(hx, hy - 4);
      ctx.lineTo(hx, hy + 4);
      ctx.stroke();
    }
    if (survivor && pass > 0) {
      const mx = xg + (xm - xg) * outCubic(pass);
      const my = yt + (y0 - yt) * outCubic(pass);
      ctx.strokeStyle = rgba(ACCENT, 1);
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(xg, yt);
      ctx.lineTo(mx, my);
      ctx.stroke();
      ctx.lineWidth = 1;
    }
  }

  const flash = Math.sin(Math.PI * verdict);
  ctx.strokeStyle = rgba(GATE, 0.55 + 0.4 * flash);
  ctx.lineWidth = 1.4 + flash;
  ctx.beginPath();
  ctx.moveTo(xg, h * 0.015);
  ctx.lineTo(xg, h * 0.985);
  ctx.stroke();
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgba(GATE, 0.5);
  for (const c of CANDS) {
    ctx.beginPath();
    ctx.moveTo(xg - 3, c.y * h);
    ctx.lineTo(xg + 3, c.y * h);
    ctx.stroke();
  }

  if (promote > 0) {
    const ex = xm + (x1 - xm) * outCubic(promote);
    ctx.strokeStyle = rgba(ACCENT, 1);
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(xm, y0);
    ctx.lineTo(ex, y0);
    ctx.stroke();
    ctx.lineWidth = 1;
  }
  if (pass > 0.9) {
    ctx.fillStyle = rgba(ACCENT, 1);
    ctx.beginPath();
    ctx.arc(xm, y0, 3.6, 0, TAU);
    ctx.fill();
  }
  ctx.fillStyle = rgba(ACCENT, 1);
  ctx.beginPath();
  ctx.arc(x0, y0, 3.8, 0, TAU);
  ctx.fill();
  if (promote >= 1) {
    ctx.beginPath();
    ctx.arc(x1, y0, 4.2, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = rgba(ACCENT, 0.4);
    ctx.beginPath();
    ctx.arc(x1, y0, 11, 0, TAU);
    ctx.stroke();
  }

  ctx.font = mono;
  ctx.textBaseline = "alphabetic";
  const label = (txt, x, y, col, a, align = "center") => {
    ctx.textAlign = align;
    ctx.fillStyle = rgba(col, a);
    ctx.fillText(txt, x, y);
  };
  const lh = h - 12;
  label("FRONTIER", x0, y0 - 14, ACCENT, 1);
  label("VERIFIER GATE", xg, 16, GATE, 1);
  label("SYNTHESIS", xm, y0 - 14, ACCENT, pass > 0.9 ? 1 : 0);
  label("NEW FRONTIER", x1, y0 - 20, ACCENT, promote >= 1 ? 1 : 0);
  label("WAVE", (x0 + xg) / 2, lh, INK, 0.5);
  label("CLEARED", (xg + x1) / 2, lh, INK, 0.5);
  ctx.textAlign = "start";
}

export function mount(canvas, { still = false } = {}) {
  const ctx = canvas.getContext("2d");
  let w = 0;
  let h = 0;
  let cur = still ? 1 : 0;
  let target = still ? 1 : 0;
  let raf = 0;

  const render = () => draw(ctx, w, h, cur);

  function size() {
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    w = r.width;
    h = r.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render();
  }

  function tick() {
    raf = 0;
    cur += (target - cur) * 0.14;
    if (Math.abs(target - cur) < 0.0008) cur = target;
    render();
    if (cur !== target) raf = requestAnimationFrame(tick);
  }

  function onScroll() {
    if (still) return;
    const r = canvas.getBoundingClientRect();
    const vh = window.innerHeight;
    target = clamp((vh * 0.88 - r.top) / (vh * 0.62));
    if (!raf) raf = requestAnimationFrame(tick);
  }

  size();
  new ResizeObserver(size).observe(canvas);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(render);
  addEventListener("scroll", onScroll, { passive: true });
  onScroll();
}
