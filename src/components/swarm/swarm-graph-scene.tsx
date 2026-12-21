import { Html } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { cn } from "../../lib/utils.js";
import type { SwarmGraphLink, SwarmGraphNode, SwarmGraphStatus, Vec3 } from "./swarm-graph-model.js";
import { hash, type Silhouette, silhouetteOf } from "./identity.js";

// What the swarm graph draws: Kestrel's own grey crew units on pads, dashed floor links
// with a dot travelling along live ones, and HTML labels whose detail follows the camera's distance.

export interface Palette {
  background: string;
  foreground: string;
  gridMajor: string;
  gridMinor: string;
  pad: string;
  ink: string;
  unitLight: string;
  unitDark: string;
  file: string;
  status: Record<SwarmGraphStatus, string>;
}

const DARK: Palette = {
  background: "#16181c",
  foreground: "#e8e4da",
  gridMajor: "#272b32",
  gridMinor: "#1e2126",
  pad: "#20242a",
  ink: "#16181c",
  unitLight: "#e8e4da",
  unitDark: "#9a968c",
  file: "#7f93b3",
  status: { running: "#10b981", paused: "#d97706", failed: "#e5484d", done: "#8b8f98", idle: "#767a83", leased: "#d97706", verifying: "#5b8bd0", passed: "#10b981", pruned: "#6b6f78", rejected: "#e5484d", promoted: "#f59e0b" },
};

const LIGHT: Palette = {
  background: "#fbfaf8",
  foreground: "#17150f",
  gridMajor: "#e2ded3",
  gridMinor: "#edeae2",
  pad: "#f1eee6",
  ink: "#2a2720",
  unitLight: "#e6e1d4",
  unitDark: "#9a9486",
  file: "#3d5a86",
  status: { running: "#047857", paused: "#b45309", failed: "#b91c1c", done: "#57534a", idle: "#78746a", leased: "#b45309", verifying: "#3d6aa6", passed: "#047857", pruned: "#8a867c", rejected: "#b91c1c", promoted: "#b45309" },
};

/** A CSS colour expression (theme variables, color-mix) as #rrggbb, through a 1-pixel canvas; the fallback when it can't resolve. */
function resolveColor(expr: string, fallback: string): string {
  try {
    const probe = document.createElement("span");
    probe.style.color = expr;
    document.body.appendChild(probe);
    const computed = getComputedStyle(probe).color;
    probe.remove();
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!ctx || !computed) return fallback;
    ctx.fillStyle = computed;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (a === 0) return fallback;
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  } catch {
    return fallback;
  }
}

/** The stage's colours from the current theme: background and greys follow Kestrel's surface and foreground. */
export function readPalette(): Palette {
  const background = resolveColor("var(--surface-1)", DARK.background);
  const light = new THREE.Color(background).getHSL({ h: 0, s: 0, l: 0 }).l > 0.5;
  const base = light ? LIGHT : DARK;
  const mix = (pct: number) => resolveColor(`color-mix(in srgb, var(--foreground) ${pct}%, var(--surface-1))`, base.pad);
  return {
    ...base,
    background,
    foreground: resolveColor("var(--foreground)", base.foreground),
    gridMajor: mix(light ? 13 : 9),
    gridMinor: mix(light ? 7 : 5),
    pad: mix(light ? 5 : 4),
  };
}

/** A closed polygon whose corners are rounded with radius r, drawn as a Shape. */
function roundedPolygon(points: Array<[number, number]>, r: number): THREE.Shape {
  const shape = new THREE.Shape();
  const n = points.length;
  points.forEach((p, i) => {
    const prev = points[(i - 1 + n) % n];
    const next = points[(i + 1) % n];
    const toward = (q: [number, number]): [number, number] => {
      const dx = q[0] - p[0];
      const dy = q[1] - p[1];
      const d = Math.hypot(dx, dy);
      const k = Math.min(r, d / 2) / d;
      return [p[0] + dx * k, p[1] + dy * k];
    };
    const a = toward(prev);
    const b = toward(next);
    if (i === 0) shape.moveTo(a[0], a[1]);
    else shape.lineTo(a[0], a[1]);
    shape.quadraticCurveTo(p[0], p[1], b[0], b[1]);
  });
  shape.closePath();
  return shape;
}

function roundedRect(w: number, h: number, r: number): THREE.Shape {
  return roundedPolygon([[-w / 2, 0], [w / 2, 0], [w / 2, h], [-w / 2, h]], r);
}

function silhouetteShape(kind: Silhouette): THREE.Shape {
  const ring = (count: number, rx: number, ry: number, cy: number, turn: number): Array<[number, number]> =>
    Array.from({ length: count }, (_, i) => {
      const a = turn + (i / count) * Math.PI * 2;
      return [Math.cos(a) * rx, cy + Math.sin(a) * ry];
    });
  switch (kind) {
    case "squircle":
      return roundedRect(1, 1.02, 0.34);
    case "capsule":
      return roundedRect(0.78, 1.16, 0.38);
    case "hex":
      return roundedPolygon(ring(6, 0.58, 0.6, 0.56, Math.PI / 2), 0.12);
    case "octagon":
      return roundedPolygon(ring(8, 0.56, 0.56, 0.54, Math.PI / 8), 0.08);
    case "diamond":
      return roundedPolygon([[0, 0], [0.56, 0.6], [0, 1.2], [-0.56, 0.6]], 0.16);
    case "shield":
      return roundedPolygon([[-0.52, 1.08], [0.52, 1.08], [0.5, 0.48], [0, 0], [-0.5, 0.48]], 0.16);
    case "drop": {
      const s = new THREE.Shape();
      s.moveTo(0, 1.18);
      s.bezierCurveTo(0.18, 0.95, 0.52, 0.72, 0.52, 0.44);
      s.absarc(0, 0.44, 0.52, 0, Math.PI, true);
      s.bezierCurveTo(-0.52, 0.72, -0.18, 0.95, 0, 1.18);
      return s;
    }
    default: {
      const s = new THREE.Shape();
      s.absarc(0, 0.52, 0.52, 0, Math.PI * 2, false);
      return s;
    }
  }
}

interface UnitGeometry {
  geometry: THREE.ExtrudeGeometry;
  height: number;
  front: number;
}

const DEPTH = 0.3;
const BEVEL = 0.08;
const geometries = new Map<Silhouette, UnitGeometry>();

function unitGeometry(kind: Silhouette): UnitGeometry {
  const cached = geometries.get(kind);
  if (cached) return cached;
  const geometry = new THREE.ExtrudeGeometry(silhouetteShape(kind), { depth: DEPTH, bevelEnabled: true, bevelThickness: BEVEL, bevelSize: 0.06, bevelSegments: 4, curveSegments: 28 });
  geometry.translate(0, 0, -DEPTH / 2);
  geometry.computeBoundingBox();
  const box = geometry.boundingBox as THREE.Box3;
  geometry.translate(0, -box.min.y, 0);
  const made = { geometry, height: box.max.y - box.min.y, front: DEPTH / 2 + BEVEL + 0.004 };
  geometries.set(kind, made);
  return made;
}

let shadowTexture: THREE.CanvasTexture | null = null;
function softShadow(): THREE.CanvasTexture {
  if (shadowTexture) return shadowTexture;
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, "rgba(0,0,0,0.55)");
  g.addColorStop(0.55, "rgba(0,0,0,0.25)");
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  shadowTexture = new THREE.CanvasTexture(canvas);
  return shadowTexture;
}

const FLAT: [number, number, number] = [-Math.PI / 2, 0, 0];

function Unit({ node, palette, hovered }: { node: SwarmGraphNode; palette: Palette; hovered: boolean }) {
  const { geometry, height, front } = unitGeometry(silhouetteOf(node.identity));
  const body = useRef<THREE.Group>(null);
  const eyes = useRef<THREE.Group>(null);
  const beacon = useRef<THREE.Mesh>(null);
  const phase = hash(node.key) * 10;
  const color = useMemo(() => {
    const c = new THREE.Color(palette.unitDark).lerp(new THREE.Color(palette.unitLight), 0.35 + hash(node.identity) * 0.65);
    if (node.status === "done") c.lerp(new THREE.Color(palette.pad), 0.18);
    return c;
  }, [palette, node.identity, node.status]);
  const status = node.status;

  useFrame(({ clock }) => {
    const t = clock.elapsedTime + phase;
    const g = body.current;
    if (!g) return;
    const s = hovered ? 1.06 : 1;
    if (status === "running") {
      g.position.y = Math.abs(Math.sin(t * 3.1)) * 0.16 + 0.06;
      g.rotation.set(0, Math.sin(t * 0.7) * 0.25, Math.sin(t * 1.55) * 0.06);
      g.scale.setScalar(s);
    } else if (status === "failed") {
      g.position.y = 0;
      g.rotation.set(0.12, 0, 0.24);
      g.scale.setScalar(s);
    } else {
      const amp = status === "paused" ? 0.012 : 0.028;
      const breathe = 1 + Math.sin(t * 1.4) * amp;
      g.position.y = 0;
      g.rotation.set(0, Math.sin(t * 0.35) * 0.12, 0);
      g.scale.set(s, s * breathe, s);
    }
    if (eyes.current) {
      const blink = (t % 4.2) < 0.12 && status !== "failed";
      eyes.current.scale.y = status === "failed" ? 0.3 : blink ? 0.12 : 1;
    }
    if (beacon.current) {
      const m = beacon.current.material as THREE.MeshStandardMaterial;
      m.emissiveIntensity = status === "running" ? 0.9 + Math.sin(t * 6) * 0.5 : 0.35;
    }
  });

  return (
    <group ref={body}>
      <mesh geometry={geometry}>
        <meshPhysicalMaterial
          color={color}
          roughness={0.38}
          metalness={0}
          clearcoat={0.8}
          clearcoatRoughness={0.25}
          emissive={status === "failed" ? "#7f1d1d" : "#000000"}
          emissiveIntensity={status === "failed" ? 0.35 : 0}
        />
      </mesh>
      <group ref={eyes} position={[0, height * 0.6, front]}>
        {[-0.16, 0.16].map((x) => (
          <mesh key={x} position={[x, 0, 0]}>
            <boxGeometry args={[0.12, 0.2, 0.04]} />
            <meshStandardMaterial color={status === "failed" ? palette.status.failed : palette.ink} roughness={0.4} />
          </mesh>
        ))}
      </group>
      <mesh ref={beacon} position={[0, height + 0.13, 0]}>
        <sphereGeometry args={[0.07, 16, 16]} />
        <meshStandardMaterial color={palette.status[status]} emissive={palette.status[status]} emissiveIntensity={0.35} />
      </mesh>
    </group>
  );
}

function FileMark({ palette }: { palette: Palette }) {
  const ref = useRef<THREE.Mesh>(null);
  useFrame((_, dt) => {
    if (ref.current) ref.current.rotation.y += dt * 0.6;
  });
  return (
    <mesh ref={ref} position={[0, 0.34, 0]}>
      <octahedronGeometry args={[0.2]} />
      <meshStandardMaterial color={palette.file} emissive={palette.file} emissiveIntensity={0.3} roughness={0.35} />
    </mesh>
  );
}

function RunningArc({ radius, color }: { radius: number; color: string }) {
  const ref = useRef<THREE.Group>(null);
  useFrame((_, dt) => {
    if (ref.current) ref.current.rotation.y -= dt * 2.4;
  });
  return (
    <group ref={ref}>
      <mesh rotation={FLAT} position={[0, 0.006, 0]}>
        <ringGeometry args={[radius + 0.06, radius + 0.13, 64, 1, 0, Math.PI * 1.25]} />
        <meshBasicMaterial color={color} transparent opacity={0.85} depthWrite={false} side={THREE.DoubleSide} />
      </mesh>
    </group>
  );
}

type Detail = "full" | "mini" | "hidden";

export interface SwarmGraphNodeViewProps {
  node: SwarmGraphNode;
  palette: Palette;
  /** The layer labels render into. Fixed from the first frame: drei's default container changes once r3f connects its events, which empties labels mounted before that. */
  labels: RefObject<HTMLDivElement | null>;
  onOpen: (node: SwarmGraphNode) => void;
  onHover: (key: string | null) => void;
}

export function SwarmGraphNodeView({ node, palette, labels, onOpen, onHover }: SwarmGraphNodeViewProps) {
  const [hovered, setHovered] = useState(false);
  const [detail, setDetail] = useState<Detail>("full");
  const frame = useRef(0);
  const [x, , z] = node.position;
  const at = useMemo(() => new THREE.Vector3(x, 0, z), [x, z]);
  const isFile = node.kind === "file";
  const radius = isFile ? 0.42 : 1;
  const tone = palette.status[node.status];
  const height = isFile ? 0.55 : unitHeight(node);
  const opens = Boolean(node.sessionId);

  useFrame(({ camera }) => {
    frame.current = (frame.current + 1) % 10;
    if (frame.current) return;
    const d = camera.position.distanceTo(at);
    const keep = node.kind === "lead" || node.kind === "task";
    const next: Detail = d < 36 ? "full" : d < 66 || keep ? "mini" : "hidden";
    setDetail((prev) => (prev === next ? prev : next));
  });
  useEffect(() => () => onHover(null), [onHover]);

  const shown = hovered ? "full" : detail;
  return (
    <group position={node.position}>
      <mesh rotation={FLAT} position={[0, 0.002, 0]}>
        <planeGeometry args={[radius * 2.6, radius * 2.6]} />
        <meshBasicMaterial map={softShadow()} transparent depthWrite={false} />
      </mesh>
      <mesh rotation={FLAT} position={[0, 0.003, 0]}>
        <circleGeometry args={[radius, 64]} />
        <meshBasicMaterial color={palette.pad} depthWrite={false} />
      </mesh>
      <mesh rotation={FLAT} position={[0, 0.004, 0]}>
        <ringGeometry args={[radius - 0.04, radius, 96]} />
        <meshBasicMaterial color={hovered ? palette.foreground : tone} transparent opacity={hovered ? 0.8 : 0.5} depthWrite={false} />
      </mesh>
      {node.status === "running" && !isFile && <RunningArc radius={radius} color={tone} />}
      {isFile ? <FileMark palette={palette} /> : <Unit node={node} palette={palette} hovered={hovered} />}
      <mesh
        visible={false}
        position={[0, height / 2, 0]}
        onPointerOver={(e) => {
          e.stopPropagation();
          setHovered(true);
          onHover(node.key);
          if (opens) document.body.style.cursor = "pointer";
        }}
        onPointerOut={() => {
          setHovered(false);
          onHover(null);
          document.body.style.cursor = "";
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (node.sessionId) onOpen(node);
        }}
      >
        <boxGeometry args={[radius * 1.6, height + 0.4, radius * 1.6]} />
      </mesh>
      {shown !== "hidden" && (
        <Html portal={labels as RefObject<HTMLElement>} center position={[0, height + (isFile ? 0.45 : 0.75), 0]} zIndexRange={[20, 0]} style={{ pointerEvents: opens ? "auto" : "none", userSelect: "none" }}>
          <NodeLabel node={node} detail={shown} tone={tone} onOpen={node.sessionId ? () => onOpen(node) : undefined} />
        </Html>
      )}
    </group>
  );
}

function unitHeight(node: SwarmGraphNode): number {
  return unitGeometry(silhouetteOf(node.identity)).height + 0.2;
}

/** The label over a node; a button that opens the transcript when the node has one, so the keyboard can reach it too. */
function NodeLabel({ node, detail, tone, onOpen }: { node: SwarmGraphNode; detail: Exclude<Detail, "hidden">; tone: string; onOpen?: () => void }) {
  const Root = onOpen ? "button" : "div";
  const common = {
    "data-swarm-node": node.key,
    "data-status": node.status,
    "data-kind": node.kind,
    ...(onOpen ? { type: "button" as const, onClick: onOpen, "aria-label": `${node.label}: ${node.statusWord}. Open the transcript` } : {}),
  };
  if (node.kind === "file") {
    return (
      <div {...common} className="k-wash w-max rounded-chip px-1.5 py-px font-mono text-micro text-muted-foreground">
        {node.label}
      </div>
    );
  }
  if (detail === "mini") {
    return (
      <Root {...common} className={cn("k-wash flex h-5 w-max items-center gap-1.5 rounded-chip px-2", onOpen && "cursor-pointer")}>
        <span className="size-1.5 shrink-0 rounded-full" style={{ background: tone }} />
        <span className="max-w-[120px] truncate text-micro font-medium text-foreground/80">{node.label}</span>
      </Root>
    );
  }
  return (
    <Root {...common} className={cn("k-wash block w-[168px] overflow-hidden rounded-overlay text-left", onOpen && "cursor-pointer")}>
      <span className="block truncate px-3 pt-2 text-note font-medium text-foreground">{node.label}</span>
      {node.sublabel && <span className="block truncate px-3 text-micro text-muted-foreground">{node.sublabel}</span>}
      <span className="flex items-center gap-1.5 px-3 pb-2 pt-1">
        <span className={cn("size-1.5 shrink-0 rounded-full", node.status === "running" && "animate-pulse")} style={{ background: tone }} />
        <span className="text-micro font-medium text-foreground/70">{node.statusWord}</span>
      </span>
    </Root>
  );
}

function polylineAt(points: Vec3[], lengths: number[], total: number, f: number): Vec3 {
  let left = f * total;
  for (let i = 0; i < lengths.length; i++) {
    if (left <= lengths[i] || i === lengths.length - 1) {
      const k = lengths[i] === 0 ? 0 : Math.min(left / lengths[i], 1);
      const [a, b] = [points[i], points[i + 1]];
      return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
    }
    left -= lengths[i];
  }
  return points[points.length - 1];
}

export function SwarmGraphLinkView({ link, palette, lit }: { link: SwarmGraphLink; palette: Palette; lit: boolean }) {
  const dot = useRef<THREE.Mesh>(null);
  const shape = link.points.map((p) => p.join(",")).join(";");
  const { line, lengths, total } = useMemo(() => {
    const geometry = new THREE.BufferGeometry().setFromPoints(link.points.map((p) => new THREE.Vector3(...p)));
    const promotion = link.tone === "promotion";
    const material = new THREE.LineDashedMaterial({ dashSize: promotion ? 1 : 0.14, gapSize: promotion ? 0 : 0.22, transparent: true });
    const made = new THREE.Line(geometry, material);
    made.computeLineDistances();
    const segs = link.points.slice(0, -1).map((p, i) => Math.hypot(link.points[i + 1][0] - p[0], link.points[i + 1][2] - p[2]));
    return { line: made, lengths: segs, total: segs.reduce((a, b) => a + b, 0) };
  }, [shape, link.tone]);
  useEffect(() => {
    const m = line.material as THREE.LineDashedMaterial;
    m.color.set(link.tone === "promotion" ? palette.status.promoted : link.live ? palette.status.running : palette.foreground);
    m.opacity = lit ? 0.9 : link.tone === "promotion" ? 0.95 : link.live ? 0.6 : 0.28;
  }, [line, link.live, lit, palette]);
  useEffect(
    () => () => {
      line.geometry.dispose();
      (line.material as THREE.Material).dispose();
    },
    [line],
  );
  useFrame(({ clock }) => {
    if (!dot.current || !link.live || total === 0) return;
    const p = polylineAt(link.points, lengths, total, (clock.elapsedTime * 0.4 + hash(link.key)) % 1);
    dot.current.position.set(p[0], p[1] + 0.04, p[2]);
  });
  return (
    <group>
      <primitive object={line} />
      {link.live && (
        <mesh ref={dot}>
          <sphereGeometry args={[0.06, 10, 10]} />
          <meshBasicMaterial color={link.tone === "promotion" ? palette.status.promoted : palette.status.running} />
        </mesh>
      )}
    </group>
  );
}
