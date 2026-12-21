// Crew cues for the swarm graph. The stage is silent by default, so these are Kestrel's own,
// synthesized here rather than taken from any file, and off until the owner turns them on in Settings → Notifications.

export type SwarmCue = "deploy" | "complete" | "fault";

const LS_KEY = "kestrel:swarm-sounds";

export function swarmSoundsOn(): boolean {
  try {
    return localStorage.getItem(LS_KEY) === "on";
  } catch {
    return false;
  }
}

export function setSwarmSounds(on: boolean): void {
  try {
    localStorage.setItem(LS_KEY, on ? "on" : "off");
  } catch {
    // a preference that can't be saved stays off
  }
}

interface Tone {
  freq: number;
  to?: number;
  at: number;
  len: number;
  type: OscillatorType;
  gain: number;
}

const CUES: Record<SwarmCue, Tone[]> = {
  deploy: [
    { freq: 660, at: 0, len: 0.09, type: "sine", gain: 0.07 },
    { freq: 990, at: 0.08, len: 0.12, type: "sine", gain: 0.06 },
  ],
  complete: [
    { freq: 784, at: 0, len: 0.5, type: "triangle", gain: 0.06 },
    { freq: 988, at: 0.07, len: 0.55, type: "triangle", gain: 0.05 },
    { freq: 1319, at: 0.14, len: 0.6, type: "sine", gain: 0.03 },
  ],
  fault: [
    { freq: 330, to: 300, at: 0, len: 0.16, type: "square", gain: 0.035 },
    { freq: 247, to: 220, at: 0.18, len: 0.24, type: "square", gain: 0.035 },
  ],
};

let context: AudioContext | null = null;

/** Plays a cue when the owner turned crew sounds on; otherwise does nothing and creates no audio context. */
export function playSwarmCue(cue: SwarmCue): void {
  if (!swarmSoundsOn()) return;
  try {
    context ??= new AudioContext();
    if (context.state === "suspended") void context.resume();
    const t0 = context.currentTime + 0.01;
    const out = context.createBiquadFilter();
    out.type = "lowpass";
    out.frequency.value = 3200;
    out.connect(context.destination);
    for (const tone of CUES[cue]) {
      const osc = context.createOscillator();
      const env = context.createGain();
      osc.type = tone.type;
      osc.frequency.setValueAtTime(tone.freq, t0 + tone.at);
      if (tone.to) osc.frequency.exponentialRampToValueAtTime(tone.to, t0 + tone.at + tone.len);
      env.gain.setValueAtTime(0, t0 + tone.at);
      env.gain.linearRampToValueAtTime(tone.gain, t0 + tone.at + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0001, t0 + tone.at + tone.len);
      osc.connect(env).connect(out);
      osc.start(t0 + tone.at);
      osc.stop(t0 + tone.at + tone.len + 0.02);
    }
  } catch {
    // sound is a nicety; a browser without Web Audio stays quiet
  }
}
