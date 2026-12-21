// A small program for engine checks that run whole waves: three numbers to raise. Rung 2 takes 100 off when a and b are both set,
// so two winners of one wave can fail to combine, and it reads a hidden limit on a from the holdout.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeNumbersProgram(dir: string, spec: Record<string, unknown> = {}): string {
  for (const sub of ["seed", "verifier", "holdout"]) mkdirSync(join(dir, sub), { recursive: true });
  const prelude = `const fs=require("fs");const root=process.env.KESTREL_CANDIDATE;const [a,b,c]=["a.txt","b.txt","c.txt"].map((f)=>Number(fs.readFileSync(root+"/"+f,"utf8").trim()));const metrics={a,b,c};const out=(o)=>console.log(JSON.stringify(o));`;
  writeFileSync(join(dir, "verifier/rung0.cjs"), `${prelude}out([a,b,c].every((x)=>Number.isFinite(x)&&x>=0)?{pass:true,score:a+b+c}:{pass:false,note:"not a number"});`);
  writeFileSync(join(dir, "verifier/rung1.cjs"), `${prelude}out(a+b+c<=900?{pass:true,score:a+b+c}:{pass:false,note:"over budget"});`);
  writeFileSync(join(dir, "verifier/rung2.cjs"), `${prelude}const limit=Number(fs.readFileSync(process.env.KESTREL_HOLDOUT+"/limit.txt","utf8"));out(a>limit?{pass:false,note:"a is over the hidden limit"}:{pass:true,score:a+b+c-(a>0&&b>0?100:0),metrics});`);
  writeFileSync(join(dir, "holdout/limit.txt"), "500\n");
  for (const f of ["a", "b", "c"]) writeFileSync(join(dir, `seed/${f}.txt`), "0\n");
  const rung = (n: number) => ({ command: ["{node}", `{verifier}/rung${n}.cjs`], timeoutMs: 20000 });
  writeFileSync(join(dir, "program.json"), JSON.stringify({ name: "Numbers", objective: "Raise the total of a, b and c.", direction: "maximize", rungs: [rung(0), rung(1), rung(2)], islands: 3, slotsPerIsland: 3, ...spec }));
  return dir;
}

export const patchOf = (path: string, content: string): string => `<<<<FILE ${path}\n${content}\n>>>>`;

/** The wave and slot a worker prompt was written for. */
export const slotOf = (prompt: string): { wave: number; index: number } => {
  const m = prompt.match(/Trajectory: run-[0-9a-f]+-w(\d+)-t(\d+)/)!;
  return { wave: Number(m[1]), index: Number(m[2]) };
};
