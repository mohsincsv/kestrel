import { Grid, OrbitControls, PerspectiveCamera } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import type { SwarmGraph, SwarmGraphNode } from "./swarm-graph-model.js";
import { type Palette, readPalette, SwarmGraphLinkView, SwarmGraphNodeView } from "./swarm-graph-scene.js";
import { RunNodeView } from "./run-graph-scene.js";

export function usePalette(): Palette {
  const [palette, setPalette] = useState(readPalette);
  useEffect(() => {
    let frame = 0;
    const reread = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setPalette(readPalette()));
    };
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    window.addEventListener("kestrel:appearance-applied", reread);
    scheme.addEventListener("change", reread);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("kestrel:appearance-applied", reread);
      scheme.removeEventListener("change", reread);
    };
  }, []);
  return palette;
}

/** "always" while the page is visible, "demand" while it is hidden, so a background tab draws nothing. */
function useFrameloop(): "always" | "demand" {
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const on = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return hidden ? "demand" : "always";
}

/** Where the camera sits to frame a graph of this extent, and the point it looks at, a little toward the viewer because the composer covers the bottom of the stage. */
function framing(extent: number): { position: THREE.Vector3; target: THREE.Vector3 } {
  const p = Math.max(14, extent * 1.9 + 6);
  return { position: new THREE.Vector3(p * 0.42, p * 0.55, p), target: new THREE.Vector3(0, 0.6, extent * 0.22) };
}

interface Controls {
  target: THREE.Vector3;
  addEventListener(type: "start", fn: () => void): void;
  removeEventListener(type: "start", fn: () => void): void;
}

/** Eases the camera out as the graph grows, until the owner orbits or zooms; from then on the view is theirs. */
function CameraRig({ extent }: { extent: number }) {
  const camera = useThree((s) => s.camera);
  const controls = useThree((s) => s.controls) as unknown as Controls | null;
  const owned = useRef(false);
  useEffect(() => {
    if (!controls) return;
    const take = () => {
      owned.current = true;
    };
    controls.addEventListener("start", take);
    return () => controls.removeEventListener("start", take);
  }, [controls]);
  useFrame((_, dt) => {
    if (owned.current || !controls) return;
    const goal = framing(extent);
    const k = 1 - Math.exp(-dt * 3.5);
    camera.position.lerp(goal.position, k);
    controls.target.lerp(goal.target, k);
  });
  return null;
}

const RUN_KINDS = new Set<SwarmGraphNode["kind"]>(["head", "island", "elite", "trajectory"]);

export function GraphCanvas({ graph, graphId, onOpen, children }: { graph: SwarmGraph; graphId: string; onOpen: (node: SwarmGraphNode) => void; children?: ReactNode }) {
  const palette = usePalette();
  const frameloop = useFrameloop();
  const [hovered, setHovered] = useState<string | null>(null);
  const [glKey, setGlKey] = useState(0);
  const labels = useRef<HTMLDivElement>(null);
  const onHover = useCallback((key: string | null) => setHovered(key), []);
  const [start] = useState(() => framing(graph.extent));
  return (
    <div data-swarm-graph={graphId} className="relative h-full min-h-0 w-full overflow-hidden">
      <Canvas
        key={glKey}
        frameloop={frameloop}
        flat
        dpr={[1, 1.5]}
        gl={{ antialias: true, powerPreference: "high-performance", failIfMajorPerformanceCaveat: false }}
        onCreated={({ gl }) => {
          gl.domElement.addEventListener("webglcontextlost", (e) => e.preventDefault());
          gl.domElement.addEventListener("webglcontextrestored", () => setGlKey((k) => k + 1));
        }}
        style={{ background: palette.background }}
      >
        <PerspectiveCamera makeDefault fov={38} near={0.1} far={330} position={start.position} />
        <OrbitControls makeDefault enableDamping dampingFactor={0.08} target={start.target} maxPolarAngle={1.36} minDistance={6} maxDistance={140} />
        <CameraRig extent={graph.extent} />
        <color attach="background" args={[palette.background]} />
        <fog attach="fog" args={[palette.background, 90, 220]} />
        <hemisphereLight args={["#ffffff", "#55555c", 1.15]} />
        <directionalLight position={[-4, 9, 7]} intensity={1.6} />
        <directionalLight position={[6, 5, -7]} intensity={0.6} />
        <Grid infiniteGrid position={[0, -0.01, 0]} cellSize={1} cellThickness={0.5} cellColor={palette.gridMinor} sectionSize={5} sectionThickness={0.6} sectionColor={palette.gridMajor} fadeDistance={110} fadeStrength={1.6} fadeFrom={0} />
        {graph.links.map((link) => (
          <SwarmGraphLinkView key={link.key} link={link} palette={palette} lit={hovered !== null && (link.from === hovered || link.to === hovered)} />
        ))}
        {graph.nodes.map((node) =>
          RUN_KINDS.has(node.kind) ? (
            <RunNodeView key={node.key} node={node} palette={palette} labels={labels} onOpen={onOpen} onHover={onHover} />
          ) : (
            <SwarmGraphNodeView key={node.key} node={node} palette={palette} labels={labels} onOpen={onOpen} onHover={onHover} />
          ),
        )}
      </Canvas>
      <div ref={labels} className="pointer-events-none absolute inset-0 overflow-hidden" />
      {children}
    </div>
  );
}
