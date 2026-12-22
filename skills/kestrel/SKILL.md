---
name: kestrel
description: Improve code that a program can score by running waves of short-lived agents against a verifier you write, keeping only what measures better. Use when the user wants something made faster, smaller, cheaper or more accurate, tests can say whether it is still right, and one attempt is unlikely to find the best version. Not for work with no score, or a fix you can already see.
license: MIT
compatibility: Needs the kestrel command from https://github.com/mohsincsv/kestrel, Node 22.18 or newer, and a model provider the user has connected. Runs on macOS; the Linux jail is untested.
---

# Kestrel

You write a program folder: the files to improve, and a verifier that judges them. Kestrel sends waves of agents that each change their own copy. The verifier scores every change where the agents cannot see or touch it, and a change is kept only when it beats the best version in a head-to-head measurement.

Every operation is a command and an MCP tool of the same name (`kestrel mcp`). Use whichever you have. `result` with `wait_seconds` is the tool for `kestrel wait`.

## Decide first

Use Kestrel when all three hold:

- A program can tell right from wrong without a person looking.
- A program can measure better as one number, the same way every time.
- The gain is worth some minutes and up to a couple of dollars, which is the cap on a run unless the user changed it.

Otherwise do the work yourself and say why. Try the obvious fix first: put it in the seed, so the run starts from your best attempt.

Candidates run in a jail with no network, as one process. JavaScript or Python with its files beside it works, up to 2,000 files and 20 MB. Code that has to be compiled, or needs a service, does not.

## Steps

1. **Look.** `kestrel status` shows the models, today's spend and the caps, and says `not connected` when a run would be refused for want of a model. You can still do steps 2 to 4. If the command is missing or a model is not connected, ask the user to set it up. Never ask for a key.
2. **Start from the starter.** `kestrel init <new folder>` writes a complete small program. Read `verifier/lib.mjs` before you change anything.
3. **Make it yours.** Copy the files to improve into `seed/`. If they are a library, add a small script beside them that reads cases from stdin, calls the library and prints the answers, and list it in `protectedPaths`. Write the objective in plain words, with what must not change. Rewrite the rungs (rules below).
4. **Check.** `kestrel check <folder>` tries the program and calls no model. Fix every problem. Read every warning and either fix it or be able to say why it is fine.
   Then prove that it rejects wrong answers, which `check` cannot do for you. Copy the folder, break the copy's seed the way a careless speedup would, and `check` has to say that the seed fails a rung. Do this for a few different mistakes, one of them wrong only on large inputs.
5. **Agree on the money.** `run` spends the user's money. It tries up to waves times wave size candidates and stops early at `--cap`, so the cap is the most it can cost. Tell them both and wait for a yes, unless they already gave you a budget.
6. **Run.** `kestrel run <folder> --cap <usd> --detach`. The run goes on without you. `kestrel wait <run> --timeout 50` exits 3 while it is still going, so call it again. `kestrel stop <run>` ends it and keeps what it proved.
7. **Bring it back.** `kestrel result <run> --out <new folder>` writes the best version. Read the diff against the seed, copy it into the project, and run the project's own tests. The verifier is something you wrote, so it can have missed something.

The same folder, unchanged, carries on from its best version in the next run. If you change the verifier, it is a new program and starts over.

## Write a verifier that cannot be fooled

The swarm optimizes what you measure and will find any gap between that and what you meant.

- Rung 0 is a quick smoke test. An agent hears its result while it works, so keep hidden cases out of it.
- Rung 1 decides whether the answer is right. Cover the edges: empty, one, many, duplicates, the wrong type, the order of the output. What passes here is trusted.
- Rung 2 prints the `score` that decides, on cases from `holdout/`. Check the answers here too.
- Never import or evaluate the candidate in the verifier. Run it with `runJailed`, send inputs over stdin and read only its output.
- Work out the right answers in the verifier. The easiest source is an untouched copy of the original code, kept in `verifier/`.
- JSON loses `NaN`, `undefined`, `-0` and which objects were the same one. If your answers can hold them, encode them on both sides.
- Never use a number the candidate reports about itself. For speed, use `run.cpu`, which is measured outside the jail and does not move with machine load. Make the work large enough to outweigh starting the process, and take the median of three.
- Keep rung 2 to a few seconds on the seed. Every promotion runs it six times.
- Set `minImprovement` to at least twice the noise that `check` reports.
- Set `protectedPaths` for files inside `seed/` that no agent may change.

```js
const { runJailed } = await import(pathToFileURL(process.env.KESTREL_JAIL).href);
const root = process.env.KESTREL_CANDIDATE; // the hidden cases are in process.env.KESTREL_HOLDOUT
const run = runJailed({ root, argv: [process.execPath, join(root, "solve.mjs")], input, timeoutMs: 15000 });
// run.status, run.stdout, run.stderr, run.timedOut, run.cpu?.cycles (macOS), run.ms
console.log(JSON.stringify({ pass: true, score: 12.7 })); // or { pass: false, note: "why" }: the last line decides
```

There are two time limits: `timeoutMs` here is for one run of the candidate, and `timeoutMs` in `program.json` is for the whole rung, so it has to cover all of them.

Full reference: `docs/swarm-engine.md`, "Writing a program", in the Kestrel repository.

## Report

Say what was measured. Take the numbers from `result`:

- The score before and after, with its unit, and the two readings behind the last promotion.
- What changed, in a sentence or two you wrote after reading the diff.
- What it cost, and how many candidates were tried.
- What you ran afterwards in the project itself, and what came of it.

"Nothing beat the start" is a result. Report it as one, with what was tried. A gain on the verifier's cases is a gain on those cases: say what they were, and do not turn it into a claim about the whole project.

## When it does not work

| You see | Do |
|---|---|
| `check` says the seed fails a rung | The verifier and the code disagree. Find out which is wrong before you change either. |
| `check` says the score is noisy | Use larger cases, or CPU in place of time. Raising `minImprovement` hides small gains. |
| `check` says an empty candidate passes | A rung is not looking at the output. Fix it before you spend anything. |
| A run is refused for its model | No connected provider offers it. The user connects one in the workbench, under Settings, Providers. |
| Nothing is promoted | `result` lists how the workers ended. If most failed at rung 1, say in the objective what they get wrong. If most did not gain enough, the seed may be close to the best there is. |
| A gain that looks too good | Read the diff for special cases and skipped work. Add the case that catches it and run again. |
