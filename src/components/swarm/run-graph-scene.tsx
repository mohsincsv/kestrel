import { Html } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { cn } from "../../lib/utils.js";
import { hash } from "./identity.js";
import type { SwarmGraphNode } from "./swarm-graph-model.js";
import { ISLAND_RADIUS } from "./run-graph-model.js";
import type { Palette } from "./swarm-graph-scene.js";

const FLAT: [number, number, number] = [-Math.PI / 2, 0, 0];

export interface RunNodeViewProps {
  node: SwarmGraphNode;
  palette: Palette;
  labels: RefObject<HTMLDivElement | null>;
  onOpen: (node: SwarmGraphNode) => void;
  onHover: (key: string | null) => void;
}

const GRAY = "#6b6f78";

function TrajectoryMark({ node, palette }: { node: SwarmGraphNode; palette: Palette }) {
  const group = useRef<THREE.Group>(null);
  const phase = hash(node.key) * 10;
  const color = palette.status[node.status];
  const faded = node.status === "pruned";
  useFrame(({ clock }) => {
    const g = group.current;
    if (!g) return;
    const t = clock.elapsedTime + phase;
    if (node.status === "leased") {
      g.position.y = 0.45 + Math.sin(t * 3) * 0.05;
      g.scale.setScalar(1 + Math.sin(t * 5) * 0.12);
    } else if (node.status === "verifying") {
      g.position.y = 0.5;
      g.rotation.y = t * 1.6;
      g.scale.setScalar(1);
    } else {
      g.position.y = node.status === "promoted" ? 0.55 : 0.4;
      g.scale.setScalar(1);
    }
  });
  const ticks = node.ticks ?? 0;
  return (
    <group ref={group} position={[0, 0.4, 0]}>
      {node.status === "verifying" ? (
        <mesh>
          <octahedronGeometry args={[0.3]} />
          <meshStandardMaterial color={color} emissive={color} emissiveIntensity={0.45} roughness={0.35} />
        </mesh>
      ) : node.status === "rejected" ? (
        <group>
          {[Math.PI / 4, -Math.PI / 4].map((r) => (
            <mesh key={r} rotation={[0, 0, r]}>
              <boxGeometry args={[0.7, 0.1, 0.1]} />
              <meshStandardMaterial color={color} emissive={color} emissiveIntensity={0.35} />
            </mesh>
          ))}
        </group>
      ) : (
        <mesh>
          <sphereGeometry args={[node.status === "promoted" ? 0.34 : 0.26, 20, 20]} />
          <meshStandardMaterial color={faded ? GRAY : color} emissive={faded ? "#000000" : color} emissiveIntensity={node.status === "leased" ? 0.7 : 0.3} roughness={0.4} transparent={faded} opacity={faded ? 0.45 : 1} />
        </mesh>
      )}
      {Array.from({ length: ticks }, (_, i) => (
        <mesh key={i} position={[(i - (ticks - 1) / 2) * 0.16, 0.5, 0]}>
          <boxGeometry args={[0.08, 0.22, 0.08]} />
          <meshStandardMaterial color={palette.status.passed} emissive={palette.status.passed} emissiveIntensity={0.5} />
        </mesh>
      ))}
    </group>
  );
}

function EliteMark({ palette, hovered }: { palette: Palette; hovered: boolean }) {
  return (
    <mesh position={[0, 0.17, 0]} scale={hovered ? 1.08 : 1}>
      <cylinderGeometry args={[0.46, 0.5, 0.34, 32]} />
      <meshPhysicalMaterial color={palette.unitLight} roughness={0.4} clearcoat={0.6} emissive={palette.file} emissiveIntensity={0.12} />
    </mesh>
  );
}

function HeadMark({ palette }: { palette: Palette }) {
  const ring = useRef<THREE.Mesh>(null);
  useFrame(({ clock }) => {
    if (ring.current) ring.current.scale.setScalar(1 + Math.sin(clock.elapsedTime * 1.6) * 0.03);
  });
  const amber = palette.status.promoted;
  return (
    <group>
      <mesh position={[0, 0.3, 0]}>
        <cylinderGeometry args={[0.95, 1.05, 0.6, 48]} />
        <meshPhysicalMaterial color={palette.unitLight} roughness={0.32} clearcoat={0.8} emissive={amber} emissiveIntensity={0.12} />
      </mesh>
      <mesh ref={ring} rotation={FLAT} position={[0, 0.01, 0]}>
        <ringGeometry args={[1.45, 1.62, 72]} />
        <meshBasicMaterial color={amber} transparent opacity={0.9} depthWrite={false} side={THREE.DoubleSide} />
      </mesh>
      <mesh position={[0, 0.74, 0]}>
        <octahedronGeometry args={[0.16]} />
        <meshStandardMaterial color={amber} emissive={amber} emissiveIntensity={0.8} />
      </mesh>
    </group>
  );
}

function IslandFloor({ palette, radius }: { palette: Palette; radius: number }) {
  return (
    <group>
      <mesh rotation={FLAT} position={[0, 0.003, 0]}>
        <circleGeometry args={[radius, 72]} />
        <meshBasicMaterial color={palette.pad} depthWrite={false} transparent opacity={0.75} />
      </mesh>
      <mesh rotation={FLAT} position={[0, 0.004, 0]}>
        <ringGeometry args={[radius - 0.05, radius, 96]} />
        <meshBasicMaterial color={palette.file} transparent opacity={0.35} depthWrite={false} />
      </mesh>
    </group>
  );
}

export function RunNodeView({ node, palette, labels, onOpen, onHover }: RunNodeViewProps) {
  const [hovered, setHovered] = useState(false);
  const [x, , z] = node.position;
  const tone = palette.status[node.status];
  const height = node.kind === "head" ? 1.1 : node.kind === "island" ? 0.1 : node.kind === "elite" ? 0.5 : 0.9;
  const labelY = node.kind === "head" ? 1.6 : node.kind === "island" ? 0.3 : node.kind === "elite" ? 0.9 : 1.2;
  // An island's name sits on its far edge, away from the head, where nothing else is drawn.
  const reach = Math.hypot(x, z) || 1;
  const labelAt: [number, number, number] = node.kind === "island" ? [(x / reach) * ISLAND_RADIUS * 0.85, labelY, (z / reach) * ISLAND_RADIUS * 0.85] : [0, labelY, 0];
  useEffect(() => () => onHover(null), [onHover]);
  const position = useMemo(() => new THREE.Vector3(x, 0, z), [x, z]);
  return (
    <group position={position}>
      {node.kind === "island" && <IslandFloor palette={palette} radius={ISLAND_RADIUS} />}
      {node.kind === "head" && <HeadMark palette={palette} />}
      {node.kind === "elite" && <EliteMark palette={palette} hovered={hovered} />}
      {node.kind === "trajectory" && <TrajectoryMark node={node} palette={palette} />}
      {node.kind !== "island" && (
        <mesh
          visible={false}
          position={[0, height / 2, 0]}
          onPointerOver={(e) => {
            e.stopPropagation();
            setHovered(true);
            onHover(node.key);
          }}
          onPointerOut={() => {
            setHovered(false);
            onHover(null);
          }}
          onClick={(e) => {
            e.stopPropagation();
            onOpen(node);
          }}
        >
          <boxGeometry args={[1.3, height + 0.3, 1.3]} />
        </mesh>
      )}
      <Html portal={labels as RefObject<HTMLElement>} center position={labelAt} zIndexRange={[20, 0]} style={{ pointerEvents: node.kind === "trajectory" ? "auto" : "none", userSelect: "none" }}>
        <RunLabel node={node} tone={tone} hovered={hovered} onOpen={() => onOpen(node)} />
      </Html>
    </group>
  );
}

function RunLabel({ node, tone, hovered, onOpen }: { node: SwarmGraphNode; tone: string; hovered: boolean; onOpen: () => void }) {
  const common = { "data-swarm-node": node.key, "data-status": node.status, "data-kind": node.kind };
  if (node.kind === "island") {
    return (
      <div {...common} className="k-kicker w-max rounded-chip px-1.5 py-px text-foreground/60">
        {node.label}
      </div>
    );
  }
  if (node.kind === "head") {
    return (
      <div {...common} className="k-wash flex w-max items-center gap-2 rounded-overlay px-2.5 py-1.5">
        <span className="k-epoch">{node.label}</span>
        <span className="k-num text-note font-medium text-foreground">{node.sublabel}</span>
      </div>
    );
  }
  if (node.kind === "elite") {
    return (
      <div {...common} className="k-wash k-num w-max rounded-chip px-1.5 py-px text-micro text-muted-foreground">
        {node.label}
      </div>
    );
  }
  return (
    <button type="button" {...common} onClick={onOpen} aria-label={`Worker ${node.label}: ${node.statusWord}. Show its rung results`} className={cn("k-wash flex h-5 w-max cursor-pointer items-center gap-1.5 rounded-chip px-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/40", node.status === "pruned" && "opacity-60")}>
      <span className={cn("size-1.5 shrink-0 rounded-full", node.status === "leased" && "animate-pulse")} style={{ background: tone }} />
      <span className="k-num text-micro font-medium text-foreground/80">{node.label}</span>
      {hovered && <span className="k-meta text-micro">{node.statusWord}</span>}
    </button>
  );
}
