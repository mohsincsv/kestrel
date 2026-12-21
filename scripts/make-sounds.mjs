// Writes Kestrel's nine notification sounds to public/sounds/ as small 16-bit mono WAVs, synthesized from sine partials
// and short noise bursts. Run with `node scripts/make-sounds.mjs`; the output is deterministic.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RATE = 44100;
const PEAK = 0.4;
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "sounds");

let seed = 7;
const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 31) - 1;

/** A buffer of `seconds` silence to add voices into. */
const buffer = (seconds) => new Float64Array(Math.round(seconds * RATE));

/** Adds a decaying sine partial: `freq` (Hz, or [from, to] for a sweep) starting at `at` seconds, fading with time constant `tau`. */
function tone(buf, { freq, at = 0, len, tau, gain = 1, attack = 0.004 }) {
  const [f0, f1] = Array.isArray(freq) ? freq : [freq, freq];
  const start = Math.round(at * RATE);
  const n = Math.round(len * RATE);
  let phase = 0;
  for (let i = 0; i < n && start + i < buf.length; i++) {
    const t = i / RATE;
    const f = f0 + ((f1 - f0) * i) / n;
    phase += (2 * Math.PI * f) / RATE;
    const env = Math.min(1, t / attack) * Math.exp(-t / tau);
    buf[start + i] += Math.sin(phase) * env * gain;
  }
}

/** A struck bell: a fundamental plus inharmonic partials, the upper ones dying faster. */
function bell(buf, freq, at, tau, gain = 1) {
  for (const [ratio, amp, fade] of [[1, 1, 1], [2.32, 0.4, 0.6], [4.15, 0.18, 0.28], [6.7, 0.08, 0.16]]) {
    tone(buf, { freq: freq * ratio, at, len: tau * 6, tau: tau * fade, gain: gain * amp });
  }
}

/** A glassy chime: near-harmonic partials, so it rings clean instead of clanging like a bell. */
function chime(buf, freq, at, tau, gain = 1) {
  for (const [ratio, amp, fade] of [[1, 1, 1], [2.005, 0.35, 0.5], [3.01, 0.16, 0.3]]) {
    tone(buf, { freq: freq * ratio, at, len: tau * 6, tau: tau * fade, gain: gain * amp });
  }
}

/** A burst of low-passed noise for a click or pop. */
function burst(buf, { at = 0, len, tau, gain = 1, smooth = 0.5 }) {
  const start = Math.round(at * RATE);
  const n = Math.round(len * RATE);
  let last = 0;
  for (let i = 0; i < n && start + i < buf.length; i++) {
    last += (noise() - last) * smooth;
    buf[start + i] += last * Math.exp(-(i / RATE) / tau) * gain;
  }
}

const sounds = {
  // A trajectory takes its lease: two light ticks, the second a little lower.
  "lease-tick": () => {
    const b = buffer(0.3);
    tone(b, { freq: 1850, len: 0.05, tau: 0.009 });
    tone(b, { freq: 1480, at: 0.07, len: 0.05, tau: 0.009, gain: 0.8 });
    burst(b, { len: 0.012, tau: 0.003, gain: 0.25, smooth: 0.7 });
    return b;
  },
  // A candidate is pruned at a rung: a short muted knock.
  "prune-tap": () => {
    const b = buffer(0.25);
    tone(b, { freq: 150, len: 0.1, tau: 0.028, gain: 0.9 });
    tone(b, { freq: 330, len: 0.06, tau: 0.012, gain: 0.35 });
    burst(b, { len: 0.03, tau: 0.008, gain: 0.45, smooth: 0.2 });
    return b;
  },
  // A new line in the feed: a soft two-note marimba figure.
  "feed-note": () => {
    const b = buffer(0.9);
    for (const [freq, at, gain] of [[660, 0, 0.8], [990, 0.09, 0.6]]) {
      tone(b, { freq, at, len: 0.6, tau: 0.09, gain });
      tone(b, { freq: freq * 4, at, len: 0.12, tau: 0.018, gain: gain * 0.25 });
    }
    return b;
  },
  // A menu choice lands: one dry click.
  "select-click": () => {
    const b = buffer(0.2);
    tone(b, { freq: 1760, len: 0.04, tau: 0.007 });
    burst(b, { len: 0.015, tau: 0.003, gain: 0.35, smooth: 0.85 });
    return b;
  },
  // The frontier moves up: three rising chime notes.
  "frontier-chime": () => {
    const b = buffer(1.5);
    chime(b, 659, 0, 0.3, 0.8);
    chime(b, 988, 0.11, 0.3, 0.8);
    chime(b, 1319, 0.22, 0.4);
    return b;
  },
  // A run needs steering: a falling two-note bell, ding then dong.
  "steer-bell": () => {
    const b = buffer(1.1);
    bell(b, 988, 0, 0.26);
    bell(b, 740, 0.2, 0.3, 0.9);
    return b;
  },
  // A candidate clears a gate: a rising fifth with a quiet octave on top.
  "gate-pass": () => {
    const b = buffer(1.0);
    tone(b, { freq: 523, len: 0.7, tau: 0.16, gain: 0.8 });
    tone(b, { freq: 784, at: 0.1, len: 0.8, tau: 0.22 });
    tone(b, { freq: 1568, at: 0.1, len: 0.5, tau: 0.08, gain: 0.18 });
    return b;
  },
  // A run finishes: a slow A-major arpeggio that settles.
  "run-done": () => {
    const b = buffer(1.5);
    [440, 554, 659, 880].forEach((f, i) => tone(b, { freq: f, at: i * 0.12, len: 1.2, tau: 0.32, gain: 0.65 }));
    tone(b, { freq: 220, len: 1.2, tau: 0.4, gain: 0.3 });
    return b;
  },
  // The bench opens: a rising sweep into a two-note pad.
  "bench-open": () => {
    const b = buffer(1.0);
    tone(b, { freq: [220, 440], len: 0.22, tau: 0.1, gain: 0.7 });
    tone(b, { freq: 587, at: 0.18, len: 0.8, tau: 0.2, gain: 0.55 });
    tone(b, { freq: 740, at: 0.22, len: 0.8, tau: 0.2, gain: 0.4 });
    return b;
  },
};

function wav(samples) {
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const scale = peak > 0 ? PEAK / peak : 0;
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(36 + samples.length * 2, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(RATE, 24);
  bytes.writeUInt32LE(RATE * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => bytes.writeInt16LE(Math.round(s * scale * 32767), 44 + i * 2));
  return bytes;
}

mkdirSync(out, { recursive: true });
for (const [name, make] of Object.entries(sounds)) writeFileSync(join(out, `${name}.wav`), wav(make()));
console.log(`wrote ${Object.keys(sounds).length} sounds to ${out}`);
