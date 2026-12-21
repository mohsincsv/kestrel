// Each crew member's shape, shared by the swarm graph's 3D units and the 2D faces (AgentFace), so an agent looks the
// same on the stage, in the composer's Crew control and as the empty chat's hero.

export type Silhouette = "squircle" | "hex" | "shield" | "capsule" | "octagon" | "drop" | "diamond" | "circle";
const SILHOUETTES: Silhouette[] = ["squircle", "hex", "shield", "capsule", "octagon", "drop", "diamond", "circle"];

/** Kestrel's crew each get a silhouette; anyone else is hashed onto one. */
const CREW_SILHOUETTE: Record<string, Silhouette> = {
  main: "squircle",
  claude: "squircle",
  critic: "hex",
  planner: "shield",
  engineer: "capsule",
  analyst: "octagon",
  scout: "drop",
};

export function silhouetteOf(identity: string): Silhouette {
  return CREW_SILHOUETTE[identity] ?? SILHOUETTES[Math.floor(hash(identity) * SILHOUETTES.length)];
}

/** A stable number in [0, 1) for a string. */
export function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return (h % 10_000) / 10_000;
}
