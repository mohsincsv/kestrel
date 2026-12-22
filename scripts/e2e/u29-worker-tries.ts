// U29: what a worker may try on its own copy before it submits. A check is rung 0 and a score, with the holdout out of reach.
// A run is the worker's own code in the jail: it can read the copy, change nothing, reach nothing and outlive nothing.
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCandidateTry, type TrajectoryAccess } from "../../server/swarm/agent-session.js";
import { SwarmService } from "../../server/swarm/index.js";
import { detectJail } from "../../server/swarm/jail-cli.js";
import { ProgramStore } from "../../server/swarm/program-store.js";
import { type Probe, removeTree, SandboxRunner } from "../../server/swarm/sandbox.js";
import { MAX_CHECKS, MAX_PROBES, WorkerTries } from "../../server/swarm/tries.js";
import { VerifierGate } from "../../server/swarm/verifier-gate.js";
import type { WorkerDriver } from "../../server/swarm/workers.js";
import { check, finish } from "./harness.js";
import { writeNumbersProgram } from "./swarm-fixture.js";

const JAIL_CLI = fileURLToPath(new URL("../../server/swarm/jail-cli.ts", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "kestrel-u29-"));
process.on("exit", () => removeTree(tmp));

let seq = 0;
function fixture(opts: { spec?: Record<string, unknown>; rung0?: string; concurrency?: number; jail?: "none" } = {}) {
  const home = join(tmp, `home-${++seq}`);
  const src = writeNumbersProgram(join(tmp, `src-${seq}`), opts.spec);
  if (opts.rung0) writeFileSync(join(src, "verifier/rung0.cjs"), opts.rung0);
  const store = new ProgramStore(join(home, "programs"));
  const { meta, spec } = store.create(src, 0);
  const paths = store.paths(meta.id);
  const gate = new VerifierGate({ programId: meta.id, store, paths, spec, eta: 3, concurrency: opts.concurrency ?? 2, jailCli: JAIL_CLI, denyPaths: [home], emit: () => {} });
  const parentFiles = store.files(meta.id, meta.seed.id);
  const box = new SandboxRunner({ denyPaths: [home], jail: opts.jail ?? "auto", base: join(tmp, "exec") }).create(parentFiles);
  const ctl = new AbortController();
  const seen = { renewed: 0, checks: [] as Array<{ pass: boolean; score?: number }>, probes: 0 };
  const tries = new WorkerTries({ gate, box, parent: meta.seed, parentFiles, protectedPaths: spec.protectedPaths, signal: ctl.signal, renew: () => void seen.renewed++, leaseMs: 600, onCheck: (r) => void seen.checks.push(r), onProbe: () => void seen.probes++ });
  const access = { handoff: { direction: spec.direction }, tries, signal: ctl.signal } as unknown as TrajectoryAccess;
  const say = {
    check: async () => (await runCandidateTry(access, { action: "check" })).text,
    run: async (code: string, language?: Probe["language"]) => (await runCandidateTry(access, { action: "run", code, language })).text,
  };
  return { home, paths, box, gate, tries, ctl, seen, say };
}

console.log("== check");
{
  const { box, paths, gate, seen, say } = fixture({ spec: { protectedPaths: ["b.txt"] } });
  const artifacts = () => readdirSync(paths.artifacts).length;
  const before = artifacts();
  check("a copy with no change is not worth a check, and does not use one", /same as the parent/.test(await say.check()) && seen.checks.length === 0);
  box.writeFile("c.txt", "12\n");
  check("a check scores the copy on the first rung, beside the parent on the same rung", /^Passed the first rung\. It scores 12, and the parent scores 0 on the same rung\. Higher is better\./.test(await say.check()), seen.checks);
  box.writeFile("c.txt", "-3\n");
  const failed = await say.check();
  check("a failure says only that it failed, never the verifier's note", /^Failed the first rung\. The verifier does not say why/.test(failed) && !failed.includes("not a number"), failed);
  box.writeFile("c.txt", "12\n");
  box.writeFile("b.txt", "1\n");
  check("a change to a protected path is named before it costs a submission", /changes b\.txt, which is protected/.test(await say.check()));
  box.writeFile("b.txt", "0\n");
  check("a check leaves no artifact behind, and does not count as an evaluation or move the run's best rung 0", artifacts() === before && gate.evaluations.join() === "0,0,0" && gate.bestRung0 === null);
  for (let i = seen.checks.length; i < MAX_CHECKS; i++) await say.check();
  check("checks run out", /used your 5 checks/.test(await say.check()) && seen.checks.length === MAX_CHECKS);
}
{
  const peeks = fixture({ rung0: `const fs=require("fs");let n=0;try{n=fs.readdirSync(process.env.KESTREL_HOLDOUT).length}catch{}console.log(JSON.stringify({pass:n===0,score:n}));` });
  peeks.box.writeFile("c.txt", "5\n");
  check("the first rung sees an empty holdout during a check", /It scores 0/.test(await peeks.say.check()));
  const needs = fixture({ rung0: `const fs=require("fs");console.log(JSON.stringify({pass:fs.existsSync(process.env.KESTREL_HOLDOUT+"/limit.txt"),score:1}));` });
  needs.box.writeFile("c.txt", "5\n");
  check("a program whose first rung needs the holdout cannot be checked, and the worker is told so instead of being told it failed", /cannot be tried from here/.test(await needs.say.check()) && needs.seen.checks.length === 0);
}

if (detectJail() === "none") console.log("SKIP run: this machine has no jail");
else {
  console.log("== run");
  const { home, paths, box, say, seen } = fixture();
  box.writeFile("lib.mjs", "export const twice = (n) => n * 2;\n");
  check("code reads the worker's copy as it stands", (await say.run(`import { twice } from "./lib.mjs";\nimport { readFileSync } from "node:fs";\nconsole.log(twice(21), readFileSync("c.txt", "utf8").trim());`)).endsWith("Output:\n42 0"));
  const before = JSON.stringify([...box.snapshot()].map(([p, b]) => [p, b.toString()]));
  const folders = readdirSync(join(tmp, "exec")).length;
  const reach = await say.run(`import fs from "node:fs"; import net from "node:net"; import { spawnSync } from "node:child_process";
const t = (name, f) => { try { const v = f(); console.log(name, v?.error ? v.error.code : "ALLOWED"); } catch (e) { console.log(name, e.code); } };
t("write", () => fs.writeFileSync("c.txt", "999"));
t("create", () => fs.writeFileSync("notes.md", "x"));
t("verifier", () => fs.readdirSync(${JSON.stringify(paths.verifier)}));
t("holdout", () => fs.readFileSync(${JSON.stringify(join(paths.holdout, "limit.txt"))}));
t("home", () => fs.readdirSync(${JSON.stringify(homedir())}));
t("spawn", () => spawnSync("/bin/ls"));
fs.writeFileSync(process.env.TMPDIR + "/scratch.txt", "ok"); console.log("scratch ok");
console.log("env", Object.keys(process.env).filter((k) => /KEY|TOKEN|SECRET|KESTREL/.test(k)).length);
net.connect(80, "1.1.1.1").on("error", (e) => { console.log("network", e.code); }).on("connect", () => { console.log("network ALLOWED"); process.exit(); });`);
  check("it cannot write the copy, read the verifier, the holdout or the home folder, start a program or reach the network", !reach.includes("ALLOWED") && ["write", "create", "verifier", "holdout", "home", "spawn", "network"].every((n) => new RegExp(`^${n} E[A-Z]+$`, "m").test(reach)), reach);
  check("it can write scratch files, and sees no secret or Kestrel variable", /scratch ok/.test(reach) && /^env 0$/m.test(reach), reach);
  check("nothing it did is in the candidate, and its scratch folder is gone", JSON.stringify([...box.snapshot()].map(([p, b]) => [p, b.toString()])) === before && readdirSync(join(tmp, "exec")).length === folders);
  const thrown = await say.run(`console.log(process.cwd(), process.env.HOME); throw new Error("boom at " + process.cwd());`);
  check("an error comes back with its exit code, and host paths are taken out", /^Ended with exit code 1/.test(thrown) && /boom/.test(thrown) && !thrown.includes(home) && !thrown.includes(tmpdir()) && !thrown.includes(homedir()), thrown);
  const long = await say.run(`console.log("x".repeat(20000) + "END");`);
  check("long output is cut to its end", long.length < 4300 && long.endsWith("END") && /earlier characters not shown/.test(long));
  check("empty code and code over the limit are refused without using a run", /required to run/.test(await say.run("  ")) && /over the 64 KB limit/.test(await say.run("/".repeat(70_000))) && seen.probes === 4, seen);
  const py = await say.run("print(open('c.txt').read().strip(), 6 * 7)", "python");
  check("Python works where the machine has it", /Output:\n0 42$/.test(py) || /python3/.test(py), py);
  while (seen.probes < MAX_PROBES) await say.run("1");
  check("runs run out", /used your 10 runs/.test(await say.run("1")) && seen.probes === MAX_PROBES);

  console.log("== limits on a run");
  const one = fixture({ concurrency: 1 });
  const stuck = one.say.run("while (true) {}");
  const started = Date.now();
  const nap = `await new Promise((r) => setTimeout(r, 300)); console.log("done");`;
  const later = [one.say.run(nap), one.say.run(nap)];
  await new Promise((r) => setTimeout(r, 1500));
  check("while it waits or runs, the lease is kept alive", one.seen.renewed >= 6, one.seen.renewed);
  check("code that never ends is stopped at the limit", /^Stopped at the 10 s limit/.test(await stuck) && Date.now() - started < 14_000);
  const freed = Date.now();
  check("tries share the verifier's slots, so with one slot they take turns", (await Promise.all(later)).every((t) => /done$/.test(t)) && Date.now() - freed >= 550);
  const cut = one.say.run("while (true) {}");
  await new Promise((r) => setTimeout(r, 400));
  const at = Date.now();
  one.ctl.abort(new Error("lease expired"));
  check("a lost lease stops the code at once", /lease is gone/.test(await cut) && Date.now() - at < 2000 && /lease is gone/.test(await one.say.check()));
  const bare = fixture({ jail: "none" });
  check("without a jail, code is refused and checks still work", /no jail/.test(await bare.say.run("1")) && (bare.box.writeFile("c.txt", "4\n"), /It scores 4/.test(await bare.say.check())));
}

console.log("== a whole run");
{
  const worker: WorkerDriver = {
    async run({ handoff, sandbox, tries }) {
      const slot = Number(handoff.trajectoryId.at(-1));
      sandbox.writeFile("c.txt", `${(slot + 1) * 10}\n`);
      await tries.check();
      if (slot === 0) await tries.probe({ language: "javascript", code: "1" });
    },
  };
  const svc = new SwarmService({ home: join(tmp, "svc"), modelClient: { complete: async () => { throw new Error("not used"); } }, worker: () => worker, jail: "auto", rng: () => 0.4 });
  const program = svc.createProgram(writeNumbersProgram(join(tmp, "svc-src")));
  const run = await svc.whenStopped(svc.startRun(program.id, { waves: 1, waveSize: 3, concurrency: 2 }).id);
  const wave = svc.run(run.id).waves[0];
  check("each trajectory's record counts its own checks and runs, and the run adds them up", wave.trajectories.map((t) => `${t.cost!.checks}${t.cost!.probes}`).join() === "11,10,10" && run.cost!.checks === 3 && run.cost!.probes === 1, wave.trajectories.map((t) => t.cost));
  check("the log shows each check with its score", svc.events(run.id).flatMap((e) => (e.type === "self-check" ? [e.score] : [])).sort().join() === "10,20,30");
  check("the wave's own evaluations do not include them", wave.stats!.evaluations[0] === 3, wave.stats!.evaluations);
  await svc.shutdown();
}
finish();
