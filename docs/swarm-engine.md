# The swarm engine

Kestrel's engine lives in `server/swarm/`. It runs a research or engineering problem as a sequence of verified relay waves. Many short-lived workers each try to improve the best verified result. A verifier the workers cannot see decides which attempts count. Only verified progress moves the frontier.

Read this page, then `shared/swarm.ts` (every data shape), then the module you care about.

## The loop

1. **Program.** A folder with an objective, a seed artifact, a verifier ladder and a holdout. The engine copies it under `KESTREL_HOME/programs/<id>/`.
2. **Run.** One execution of the loop on a program, wave after wave, until a stop reason.
3. **Wave.** `waveSize` trajectories, at most `concurrency` at a time. Each is claimed with a **lease**: a parent artifact picked from an island, an expiry, and a fencing token that only grows.
4. **Worker.** A stateless attempt. It gets a handoff (objective, parent files, the parent's verified score and metrics, its own **brief**, the tabu list) and an **execroot**, a fresh temp directory holding only the parent artifact. It edits files there and returns. It never sees earlier chats. A program picks its worker: the **patch** worker makes one model completion that returns whole-file edits, and the **agent** worker runs a short pi session that edits the execroot through one confined tool (see "The agent worker").
5. **Submit.** The scheduler accepts the candidate only if the submission carries the trajectory's current, unexpired token. A hung worker's lease expires and is re-granted at a higher token, so its late submission is refused.
6. **Gate.** The candidate is stored as a content-addressed artifact, then checked on a frozen copy through rungs 0 (smoke), 1 (deterministic tests and invariants) and 2 (full benchmark). A program can opt in to an adversarial audit after rung 2's command passes (see below). A change to a protected path is rejected before rung 0. Rungs use asynchronous successive halving: a failed rung prunes at once, and a candidate climbs only while it ranks in the top `max(1, floor(n / eta))` of what that rung has seen from its own island this wave. When the wave ends, candidates still waiting are pruned.
7. **Promotion queue.** Winners go through one at a time, best first. Each is merged onto the current head with a file-level three-way merge, the whole ladder runs again on the merged artifact, and only a green result that beats the head is promoted. Before every promotion rung 2 is read for the head and for the merged candidate, alternately, three times each, and the candidate's median must beat the head's median by the `minImprovement` margin. The write names the epoch it verified against. A regression is rejected and its change fingerprinted into tabu.
   - **The whole candidate.** When the merge does not make it but the winner scored better than the head, the winner is read beside the head as it stands, under the same three readings and the same margin. If it wins, it replaces the head whole.
   - **A place on its island.** A verified winner that still loses is kept as an elite of its own island when it beats the design it was made from by the same margin, and there is room or it beats the island's weakest. One that does not beat its parent can only fill an empty or weaker niche cell, so near copies cannot crowd out designs that differ. Later workers on that island can build on what was kept. The head does not move.
8. **Synthesis.** If a wave has two or more winners and some cannot be promoted on their own (they conflict, fail after merging, or regress), the top-tier model is asked to combine them into one change to the head. That change goes through the same queue and ladder. It is the dearest call of a wave, so when the cap has no room for it, it is skipped and the workers go on.
9. **Between waves.** Island migration and culling run in line with promotions. The cascade counts a wave without a promotion toward stagnation and may move exploration to a stronger model tier.

## Modules

| File | Job |
|---|---|
| `shared/swarm.ts` | Every shape the server and UI share. Trajectories are a union on `status`, events a union on `type`. |
| `clock.ts` | `SystemClock` and `ManualClock`, so leases and spend days are testable. |
| `spec.ts` | Validates `program.json` and run settings, reporting every problem at once. |
| `program-store.ts` | Program directories, content-addressed artifacts, atomic JSON writes, per-run event logs. |
| `change-set.ts` | Diffs, fingerprints and the three-way file merge. |
| `frontier-archive.ts` | `FrontierArchive`: the head and the epoch; every write is a compare-and-swap on `frontierEpoch`. `IslandPool`: the rules for elites on 3 to 5 islands, optional MAP-Elites niches, ring migration, culling and parent choice. |
| `tabu-memory.ts` | Fingerprinted failures with a bound, a TTL in waves, in-wave duplicate detection and the aspiration rule. |
| `briefs.ts` | What each worker of a wave is asked to do differently: its strategy, its angle and the score to aim for. Also which model does it, when the owner added some to explore with. |
| `tries.ts` | What a worker may try on its own copy before it submits: a check on rung 0 and code of its own, with their limits. |
| `scheduler.ts` | Leases, fencing tokens, renewal, reclaim, handoffs and the legal trajectory moves. |
| `paths.ts` | Path rules shared by artifacts, execroots and the protected-path check: scratch dir, case and Unicode folding, and the limits on a name's length and characters. |
| `sandbox.ts`, `jail-cli.ts` | Execroots, path confinement, stripped environment, wall-clock kill, the OS jail with its resource limits, the sweep of work directories a dead process left, and `runJailed` for verifier scripts. |
| `instance-lock.ts`, `settings.ts` | One engine per home, and the owner's safety switches. |
| `verifier-gate.ts` | The rung ladder, frozen copies, tamper check and successive halving. |
| `promotion-queue.ts` | The only writer of the frontier. |
| `model-cascade.ts` | Purpose to tier routing, escalation, the spend ledger and its caps. |
| `workers.ts` | The `WorkerDriver` interface, the patch format, and the model-backed patch worker, synthesizer and auditor. |
| `agent-worker.ts`, `agent-session.ts` | The agent worker, the access a trajectory's session has to its execroot (the `candidate` actions), its handoff prompt and the per-call spend meter. |
| `cost-book.ts` | Where each trajectory's time went, joined with the ledger's tokens and money. |
| `run-loop.ts` | One run's wave loop. |
| `index.ts` | `SwarmService`: programs, runs, stop reasons, interrupted-run recovery, the event stream. |
| `program-check.ts` | The dry run behind `kestrel check`: what a program's own verifier says about the unchanged seed and an empty candidate. |
| `http.ts` | The router the bridge mounts at `/api/swarm`. |
| `engine-main.ts` | The engine as a process of its own, for runs started from the [command line](command-line.md) while the workbench is closed. |
| `bridge-client.ts` | Connects the cascade to the bridge's model tiers, so any connected provider works, and to Claude Code. |
| `claude-code-client.ts` | One completion on the owner's Claude subscription, as one process of the official Claude Code app. |

## Invariants

1. Only the promotion queue writes the frontier, one item at a time, and every write names the epoch it was verified against. A stale epoch changes nothing.
2. A submission counts only with the trajectory's current, unexpired token. A lease timer that fires early re-arms, and a worker that ignores its abort is given up on after a grace period, so neither can hold a wave.
3. A worker sees its handoff, its own execroot and what its own tries print, and nothing else. The handoff names which changes were ruled out, at which rung and where, and never the verifier's note, which can quote hidden cases. The jail denies everything it does not name, so the rest of the disk, including the rung scripts, the holdout, Kestrel's home, the temp dir and the owner's home, cannot be read or listed. Writes outside the root, absolute paths, `..` and symlinks are refused, and files are opened without following a final symlink or blocking on a named pipe and re-checked, so a link swapped in under a running command is refused. A file name is at most 160 characters in parts of at most 64, made of letters, digits and `. _ @ + -`, because workers' names reach later prompts. Child processes get an allowlisted environment.
4. A candidate that changes a protected path is rejected before rung 0. Paths are compared ignoring case and Unicode form, because a case-insensitive disk would treat `Tests/x` and `tests/x` as one file. An artifact that holds two names for one file is refused.
5. Verification runs on a frozen copy of the candidate, never the worker's root. A rung command is trusted code, so it runs with an empty HOME and TMPDIR and a neutral working directory outside the candidate, and with the interpreters' per-user import hooks off. Candidate code runs only through the jail, which runs a rung's command as one process that may not start others, with the candidate directory read-only and a fresh scratch directory each time, and kills whatever is left when it returns.
6. A candidate reaches rung r+1 only after passing rung r and ranking in the top 1/eta of its island there, so an island whose designs trail the others still gets its best one judged. An elite is only ever a candidate that passed the whole ladder on its own.
7. A winner is promoted only if it beats the head, either merged onto it and through the whole ladder again, or as it stands when it already passed the ladder. For every promotion, with or without `minImprovement`, rung 2 is read for the head and for the merged candidate three times each, alternating, and the medians are compared. The scores recorded earlier under other load are never the evidence. A median inside the margin is not a promotion and is not remembered as a failure.
8. A tabu change proceeds only if its rung 0 score beats the best rung 0 score seen in the run. Both are rung 0 scores, so the units match.
9. A model call reserves an upper bound first: input tokens never exceed the prompt's UTF-8 bytes plus a fixed overhead, and output is capped by `maxTokens`. An agent session reserves each of its calls the same way, from the request pi is about to send. It is refused if that could pass the per-run or daily cap. A call that errors or is aborted is charged what it reported using, or its whole reservation. A call that bills more than it reserved is recorded as billed, flagged, and stops the run's model calls. The price is the higher of the owner's price table and what the model lists for a request of that size, counting every input token at the dearest rate it can be billed at. The caps hold as long as one of the two is at or above what the provider charges.
10. Exploration starts on the cheapest tier and moves up one tier after `stagnationWaves` waves without a promotion. Audit and synthesis use the top tier, and every call is in the ledger. Models the owner adds to explore beside the tier's own are reserved at their own prices, never audit or synthesize, and are fixed when the run starts.
11. A run starts only on a machine with an OS jail, unless the owner turns on `allowUnjailed`. A saved state file that cannot be read stops the run that needs it, with the file named, and never resets to defaults.
12. One engine owns a Kestrel home at a time. A lock names its owner, and a lock whose owner is gone, or whose pid now belongs to another process, is taken over by one starter at a time. Starting the engine also removes the work directories (`kestrel-exec-<pid>-`, `kestrel-verify-<pid>-`, `kestrel-jail-<pid>-`) of processes that no longer run.
13. A jailed command runs under limits: CPU seconds, file size, open files, a number of processes relative to what the user already runs, resident memory and scratch disk. macOS cannot set a memory rlimit, so a supervisor outside the jail polls memory and disk and kills the command that passes its cap.

## On disk

```
KESTREL_HOME/
  programs/<programId>/
    program.json        the spec you wrote
    seed/               the starting artifact
    verifier/           rung scripts. Never in an execroot.
    holdout/            hidden data for rung 2. Never in an execroot.
    state/
      meta.json         id, creation time, the seed's artifact
      frontier.json     epoch, head, islands (written atomically)
      artifacts/<sha256>/   every artifact, content-addressed
      runs/<runId>.json     the run record
      runs/<runId>.jsonl    its events, one per line
  swarm/
    ledger.jsonl        every settled model call
    cascade.json        model source, routing rules, caps, price table, extra explore models
    settings.json       the owner's safety switches
    engine.lock         the process that owns this home
```

## What a run says about itself

Every trajectory in a run record has a `cost`, and waves and runs add them up:

| Field | What it holds |
|---|---|
| `queueMs` | From the start of the wave until a worker slot was free. |
| `workMs` | The worker, over every attempt. |
| `verifyWaitMs`, `verifyMs` | Waiting in the gate (for a slot, the rung's ranking or the audit), and the rung commands themselves. |
| `promoteMs` | The promotion queue's own work on the candidate: the merge, its re-check and the readings beside the head. |
| `handoffBytes` | The parent text the worker was shown. |
| `calls`, `inputTokens`, `outputTokens`, `usd` | The model calls made for it, its audit included. These come from the spend ledger, where every line names its trajectory. |

`wastedUsd` on a wave or a run is what went on trajectories that failed, were abandoned or were pruned. A synthesis pass belongs to no trajectory, so `spendUsd` can be larger than `cost.usd`.

`coverage` sits beside the best score, because a run can stop improving while it is still finding new ground, or the other way round. It counts the distinct candidates the verifier has run (`tried`), those that passed every rung (`verified`) and, for a program with niches, how much of the grid is filled. Each wave also records `spendUsd` so far, so both curves can be drawn against time or against money.

`GET /runs/:id/report` puts this together for whoever has to act on it. Each promotion comes with the two medians behind it, what the worker was asked to do, the version it worked from, whether it was merged onto the head or replaced it, and how the new head differs from the old one. The version is a head, by its epoch, or a design an island had kept to itself. `endings` groups everyone else by why and at which rung they stopped, with the verifier's latest words. Those words can quote a hidden case or what a candidate printed, so they are for the owner and never reach a worker.

## Briefs

Workers that all read the same prompt tend to make the same change. So each trajectory gets a brief, and the engine hands briefs out to keep a wave apart.

| Strategy | What the worker is asked |
|---|---|
| `refine` | Keep the parent's approach and improve its weakest part. |
| `rethink` | Replace the parent's approach with a different one. |
| `simplify` | Find work the objective does not need, and remove it. |
| `question` | Drop one thing the parent assumes that the objective does not state. |

- No strategy repeats in a wave until every one has been given out. After that each goes where its island, then the run, has seen it least.
- `angles` are the program's own ideas of where to look. They are spread the same way against the strategies, so a long run works through the pairs.
- `explorers` in the cascade config are up to 4 models that explore beside the explore tier's own, each with its price per million tokens. A wave is spread over all of them, again against the strategies, and the brief on a trajectory's record names the model that did the work. The worker is not told. The list is empty by default. Escalation moves only the tier's own model. A model is refused when no connected provider offers it, both when the config is saved and when a run starts. Whether a second model helps depends on the program, so compare runs with and without it.
- The goal is a verified score to aim for. `refine` is asked for a small step and `rethink` for a large one, and every goal clears `minImprovement`. A goal needs an end to aim at: the program's `target`, or zero for a score that should fall. A rising score with no `target` gets no goal, because it may have a ceiling nobody named.
- A brief is only advice. The verifier judges every candidate the same way, whatever its worker was asked.

The brief is on the trajectory's record, so a finished run shows which strategies earned its promotions.

## Where the models come from

`source` in the cascade config says what the three tiers run on. Models and budget calls it "Runs use".

- `connected` (the default) uses the tiers in Settings: any provider with a key or a sign-in, or a local server.
- `claude-code` uses the owner's Claude subscription, with Haiku on economy, Sonnet on balanced and Opus on frontier. Kestrel starts the official Claude Code app signed in as the owner, and never holds or sees the login.

A call on the subscription is one `claude` process with no tools, no settings, no MCP servers, no saved session and an empty folder to stand in. The prompt goes in on stdin. Anthropic and Claude variables in Kestrel's own environment are taken out first, so a key that happens to be set cannot be billed by accident.

- **Limits.** Runs count toward the plan's limits, which are meant for one person's ordinary use, so keep waves small. When the plan's limit is reached, or Claude Code is signed out, the run ends in that wave as `model-unavailable`, says why, and is charged nothing for the refused call. Every other worker would have met the same answer.
- **Spend.** The plan is not billed per call, so the ledger records what each call would have cost at API prices. The caps work on that figure. A reservation counts input at twice its list price, because Claude Code writes its prompts to a cache that costs that much.
- **Length.** Claude Code asks for more when an answer passes the output limit, up to three times, and returns only the last piece. Kestrel ends the process at the first limit and keeps what was written, as it does for every other provider.
- **Agent workers** need a pi session, so a program with `"worker": "agent"` is refused on this source.

`maxOutputTokens` caps one answer, thinking included, at 16,384 tokens unless the config says otherwise. A model with a lower ceiling keeps its own.

## Writing a program

A program folder holds `program.json`, `seed/`, `verifier/` and, optionally, `holdout/`. `examples/programs/faster-dedupe/` is a complete one: make a JavaScript function faster without changing what it returns. To start your own, [`kestrel init`](command-line.md) writes a smaller one to a new folder. Before you spend money on it, run `kestrel check`.

Two more examples are search problems other people have published results for, so a run on them can be compared with something:

| Example | Starts at | Published result with one agent |
|---|---|---|
| `circle-packing`: 26 circles in a unit square, largest sum of radii | 2.1667 | 2.6294 after 128 attempts |
| `factory-scheduling`: 40 jobs on 20 machines, earliest finish | 3,438 | 2,545 after 100 attempts |

Both results are from [local-autoresearch](https://github.com/conglu1997/local-autoresearch), which gives a candidate the same 15 seconds. The factory is the same one, made from the published seed. The verifiers are Kestrel's own and also try hidden sizes, so a stored answer fails.

```json
{
  "name": "Faster dedupe",
  "objective": "What the worker is trying to do, in plain words.",
  "direction": "minimize",
  "rungs": [
    { "command": ["{node}", "{verifier}/rung0.mjs"], "timeoutMs": 20000 },
    { "command": ["{node}", "{verifier}/rung1.mjs"], "timeoutMs": 30000 },
    { "command": ["{node}", "{verifier}/rung2.mjs"], "timeoutMs": 60000 }
  ],
  "protectedPaths": ["tests"],
  "islands": 3,
  "slotsPerIsland": 4,
  "run": { "waves": 3, "waveSize": 4, "concurrency": 2 }
}
```

- `worker` (optional, `"patch"` or `"agent"`, default `"patch"`) picks who does a trajectory's work. The bundled example uses the patch worker, which costs one call per trajectory. `"agent"` costs several, so use it for a program whose change needs reading and trying more than one file.
- `direction` says whether a higher or lower score is better. `unit` (optional, up to 24 characters) names what the score is measured in, and the workbench writes it after every score. `target` is optional and ends a run early. Set it when a rising score has a ceiling, so workers get a score to aim for.
- `protectedPaths` lists artifact paths workers may not change. Put any tests that ship inside the artifact here.
- `minImprovement` (optional, 0 to 1) is the smallest relative gain over the head that counts. Set it above the noise left after the median of three paired readings. At 0 any better median is a promotion.
- `audit` (optional, `true` or `{ "maxBytes": n }`) opts in to the audit described below.
- `angles` (optional) are up to 16 one-line places to look, spread over a wave's workers. Workers read them, so never name anything the holdout hides. `strategies` (optional) limits which strategies a wave uses, all four by default.
- `niches` (optional) are up to three metric axes the archive bins into MAP-Elites cells.
- `run` sets defaults for the run settings (`waves`, `waveSize`, `concurrency`, `eta`, `leaseMs`, `maxAttempts`, `stopAfterStagnantWaves`, `migrateEvery`, `cullEvery`, `tabuTtlWaves`, `tabuMaxEntries`, `runCapUsd`). Out-of-range values and unknown keys are rejected with a message naming the setting.

### Rung scripts

Each rung is a command run in a frozen copy of the candidate. The placeholders `{node}`, `{candidate}`, `{verifier}` and `{holdout}` are replaced before it starts, and the same paths arrive as `KESTREL_CANDIDATE`, `KESTREL_VERIFIER` and `KESTREL_HOLDOUT`. The last JSON line on stdout is the result:

```json
{ "pass": true, "score": 12.7, "metrics": { "ms": 12.7 }, "note": "optional" }
```

A rung passes only if the script exits 0 and prints `"pass": true`. Rungs 0 and 1 should print a cheap `score` so halving can rank candidates. Rung 2 must print the `score` that decides promotion.

Agent workers can try rung 0 on their own copy and hear whether it passed and its score, so keep hidden cases for rungs 1 and 2. A check hides the holdout, but a rung 0 script that reaches it by any path other than the two above would still use it.

Rung scripts are trusted, so they run outside the jail, and they must never run the candidate's code in their own process. A candidate that is imported, required or evaluated inside the verifier can read the holdout, print its own result line, exit early or patch the clock. Run it as a separate command through `runJailed`, which the gate lets you import from `KESTREL_JAIL`:

```js
const { runJailed } = await import(pathToFileURL(process.env.KESTREL_JAIL).href);
const run = runJailed({ root: process.env.KESTREL_CANDIDATE, argv: [process.execPath, "runner.mjs"], input: JSON.stringify(cases), timeoutMs: 15000 });
// run.stdout is what the candidate printed, run.ms is how long the command took, measured here,
// run.cpu holds the CPU cycles and instructions the supervisor read from the kernel (macOS)
```

The rule for a verifier is: send the inputs in over stdin, read only the output back, compute the expected answers in your own process from data the candidate never sees, and take every cost from a reading the candidate cannot touch. Anything the candidate reports about itself, such as a score, a time, a count or a flag, is a claim and not a measurement. Never put expected outputs where the candidate can read them.

`runJailed` gives the command its root read-only and a fresh scratch directory, which is its working directory, HOME and TMPDIR and is deleted afterwards, so nothing a command writes reaches the next one. The command may not start other processes unless the verifier passes `processes: true`. A cost measured around a command that can hand its work to another process would not be a cost. Leave it off for any benchmark. When the command returns, anything it left running is killed.

`examples/programs/faster-dedupe/verifier/` does this. Each rung writes a request, runs `runner.mjs` in the jail and compares the output with its own reference. The runner captures the built-ins it needs before the candidate's code loads, so that code cannot change how results are collected. Rung 2 sends lists as seeds, new for every spawn, sizes a batch so the work is well above the cost of starting Node, and reads the CPU cycles the supervisor measured around the command, outside the jail, three times and takes the median. The score is millions of cycles per list, which its `unit` says. It includes the fixed cost of starting Node, so only a large gain shows, and it does not move with machine load the way a wall-clock reading does: one artifact read eight times stays within a few percent, where wall time spread by sixty. On a machine where the supervisor cannot read the CPU (anything but macOS), the example falls back to wall time and its scores are noisy, so raise `minImprovement` there. A cost that the candidate cannot report and that is stable is always better than a clock.

An environment variable `KESTREL_JAIL_SPEC` carries the deny list and the detected jail as JSON, so a path with a colon in it cannot break it. The command inside the jail gets only `PATH`, `LANG`, `LC_ALL`, `TZ`, a HOME and TMPDIR inside the root. It gets no `KESTREL_` variable.

### The audit

A program that sets `"audit": true` gets an adversarial review after rung 2's command passes. The audit-tier model reads the candidate's change set against the objective and the protected paths, never the holdout, the verifier or any rung note, and answers with a verdict line, `VERDICT: PASS` or `VERDICT: FAIL`, then a reason. Looking for: special-cased inputs, hardcoded outputs, reading hidden data, timing or scores the code reports about itself, and weakened checks. A failed audit fails rung 2 with `audit failed: <reason>`, and the owner sees the reason on the trajectory, in the event stream and in the tabu list. Anything other than a clean verdict, a change set over `maxBytes` and a model error all count as a failed audit or a verifier error, never as a pass. The change set is wrapped in random markers and the model is told it is untrusted data, but a model can still be talked round, so the audit is a second net under the jail and the verifier and not a replacement for either. Each audit call is a model call charged to the ledger like any other.

## The agent worker

A program with `"worker": "agent"` runs each trajectory as a short pi session taken from the bridge's `PiManagerPool`. The built-in tools of a pi session (read, write, edit, bash, grep, find, ls) act on a directory by absolute path, so none of them can be confined to an execroot. The agent worker therefore gives its session none of them.

**Hermetic by construction.**

- The `trajectory` session kind (`server/bridge/kinds.ts`) lists one tool, `candidate`, and no hook. The pool starts a session only if pi enabled exactly the kind's tools, no fewer and no more, so a built-in cannot arrive by default.
- `candidate` (`server/bridge/extensions/candidate.ts`) has six actions. `check` and `run` are described below. The other four are `list`, `read`, `write` and `delete`, and each goes through the trajectory's `Sandbox`, the same confined file API the patch worker uses: relative paths only, no `..`, no symlinks, files opened with `O_NOFOLLOW` and `O_NONBLOCK` and re-checked. It never touches `fs` itself. A path the sandbox refuses comes back to the model as an error, and an OS error is reduced to the relative path so the execroot's location is not disclosed.
- The session's system prompt is the handoff and nothing else: objective, the parent's score and metrics, protected paths, the active tabu reasons with their paths, and the parent's file names and sizes. It is set whole by a `before_agent_start` handler, because pi otherwise adds the working folder to any prompt it builds. The one user message is a fixed line. The session's working folder is an empty directory under `KESTREL_HOME/swarm/`, never a workspace. No chat, note, environment value, holdout or verifier file can enter it, because nothing the session can call reads any of them.
- The session reaches its sandbox through a registry keyed by session id. The worker registers it before the session opens and removes it when the session ends, and every action first checks the trajectory's abort signal, so a session that outlives its lease can write nothing. Protected paths are not refused in the tool. The gate rejects a candidate that changes one, as it does for any worker.

**Trying a change.** A session can test an idea before it submits. Nothing it learns this way is evidence: the gate judges the submission from scratch.

- `check` runs rung 0 on a frozen copy of the worker's files and answers pass or fail, the score, and the parent's score on the same rung. It never passes on the verifier's note, which can quote a hidden case. `{holdout}` and `KESTREL_HOLDOUT` point at an empty folder during a check, and a program whose parent fails rung 0 that way cannot be checked, which the worker is told. A check stores no artifact and does not affect halving. A session gets 5.
- `run` runs code the worker writes, a JavaScript module or a Python script, in the jail. It starts in the worker's folder, which it can read and not change. It is one process with no network that can start no other, limited to 10 seconds and 512 MB, and its scratch folder is removed when it ends. A measurement that matters has to be repeated by the verifier, and no script is left behind for a later worker. A session gets 10. On a machine with no jail it is refused.

Both wait for the same slots rung commands use, so a wave full of workers trying things never runs more than `concurrency` commands at once, and both keep the lease alive while they wait. The run's costs count them as `checks` and `probes`, and each check is an event in the run's log.

**Ending.** The session stops at the first of: the model finishing, the turn cap (12 model calls), lease expiry, the owner stopping the run, or a 5 minute wall clock. Each model call renews the lease, so the wall clock is what bounds a slow session. The worker then returns the execroot as the candidate. A session that changed no file fails the trajectory. The worker always closes the session in the pool and deletes its projection and session file, so the pool never keeps one.

**Spend.** A session reserves per call, not per session. Before pi sends a request, `before_provider_request` hands the worker the request body: its UTF-8 bytes bound the input tokens, and the model's output ceiling bounds the output. The ceiling is the cascade's `maxOutputTokens`, which the pool applies to the session's model, and a model with a higher ceiling cannot be priced and is refused. The call reserves that bound at the tier's table price through the cascade's ledger. If a cap would be passed, the session is aborted before the request is sent, and the trajectory fails with the cap as its reason, which stops the run. When pi finishes the call, its reported usage is settled; a call that failed without reporting usage is charged its whole reservation. A session whose first call could not be afforded never opens. A single reservation for the whole session would have to assume the largest context on every turn, which is far looser than what each call can cost.

## The jail

`detectJail()` tries `sandbox-exec` on macOS and `bwrap` on Linux and falls back to `none`. The profile for a command, in `jail-cli.ts`, is written from scratch and starts from `(deny default)`:

- Reads are allowed only on the command's root, its scratch directory, the toolchain (the prefix of the running Node and of `python3`, found at run time) and a short list of system paths the interpreters need to start. Metadata is allowed only on the directories above those, which is what path resolution needs. Nothing else on the disk can be read, listed or probed: not another account's name under `/Users`, not `/Volumes`, `/private/tmp`, the temp dir, the owner's home or a verifier's other work directories. A toolchain prefix that is the home or contains it (a Node at `~/bin/node` gives `~`) is refused.
- Writes go to the scratch directory and `/dev/null`. For code a worker runs beside its files, the root is read-only and the scratch directory is a separate one that is thrown away. The only devices it can open are null, zero, random, urandom and dtracehelper, so no terminal, pty or console.
- It may run only the programs on a short allowlist of system tools, the toolchain, and the command it was asked to run. Nothing in the root or scratch can be executed, so a copy of a system tool cannot be started from there. `launchctl`, `osascript`, `ioreg`, `ps` and `codesign` are not on the list. The sandbox cannot stop a program that is allowed to run from using the connection it inherited to launchd, which is why they are kept off the list and not just denied.
- sysctl reads are limited to a list of harmless names, so the process list and the hardware serial cannot be read. Mach lookups are limited to the few the C library needs. The network is cut, and signals reach only the command's own sandbox.
- A command that may not start processes also has no fork. A rung's command is one of these.
- On Linux, `bwrap` mounts everything read-only, hides the home with an empty filesystem, re-binds the toolchain, binds the root and scratch, and unshares network, pid and ipc. It gets the limits below. It is written to the same rules and has not been run on this machine, and its reads are still the whole system outside the home.

Every jailed command is started through a short supervisor script that runs outside the jail. It sets rlimits, hard so the command cannot raise them: no core file, a file size of 64 MB, 512 open files, CPU seconds equal to the wall limit plus one, and a process count of what the user already runs plus 128, because macOS counts every process of the user against that limit. That last limit is on the command and not on the supervisor, so other work on the machine cannot end a measurement. macOS refuses to set a memory limit, so every 100 ms the supervisor adds up the resident memory of the command and everything under it (1 GB) and the size of the scratch directory (256 MB), and kills the lot with a message when either passes its cap. `limits` on a command overrides these. On macOS the supervisor also writes the command's CPU report to a file outside the jail, which is where `run.cpu` comes from.

`none` still gives path confinement, the stripped environment and the wall-clock limit, but candidate code could read the holdout by absolute path. A run therefore refuses to start with `none` unless the owner has turned on `allowUnjailed` (`PUT /api/swarm/settings`, off by default, shown in `GET /api/swarm/cascade`).

Every command has a wall-clock limit. The result arrives when the command exits, not when its output pipes close, and the process group plus any descendant that left it is killed. Live commands are tracked and killed on shutdown and at process exit. Rung commands and the supervisor of every jailed command carry the guardian's process tag, so a crash cannot leave them unclaimed.

What the jail does not stop: a command that is allowed to start processes can start one that calls `setsid` and loses its parent, which the group kill and the descendant walk cannot see. It stays under the process, memory and disk limits and inside the jail, but it can outlive its command until the guardian or the owner stops it. Python's `ctypes` cannot be imported in the jail, because `uname` and the host name are refused, which closes the easy route to launchd and IOKit from Python. A verifier that must not allow a stray process runs its command with `processes` off, which has no fork.

Two smaller limits. Removing a run's directories opens each directory without following links and changes its mode through that open handle. The one exception is a directory with no permissions at all, which is changed by path once the command that made it is dead. Reading a tree back checks each directory's real path before and after it is read, but opens its files by path in between, so a link swapped in and swapped back inside that window is not seen. Closing either needs `openat`, which Node does not offer.

## HTTP

Mounted by the bridge at `/api/swarm` and proxied by `kestrel-api`. With the workbench closed, the engine on its own (`engine-main.ts`) answers the same routes on the bridge's port.

| Route | Does |
|---|---|
| `GET /programs`, `POST /programs {path, reuse?}` | List programs, create one from a folder. With `reuse`, a folder that is already a program, file for file, gives back that program and its frontier. |
| `GET /examples` | The programs bundled in `examples/programs/`, each with the absolute path to create it from. |
| `GET /programs/:id` | Spec, frontier and runs. |
| `GET /programs/:id/artifacts/:artifactId` | An artifact's files and text. |
| `POST /programs/:id/runs {settings?, workspaceId?}` | Start a run. One run per program at a time. With a `workspaceId`, the run's start, each promotion and its stop are posted to that workspace's #general. |
| `GET /runs`, `GET /runs/:id` | Run summaries and a run's waves, queue and tabu. |
| `GET /runs/:id/report` | What a run proved: each promotion with its two readings, how the other workers ended, the head it ended on, and how that differs from the seed. Read from the run's own record, so later runs do not change it. |
| `POST /runs/:id/stop` | Stop a run. |
| `GET /runs/:id/events` | Server-sent events with replay. `Last-Event-ID` or `?after=` resumes. Ends when the run stops. |
| `GET /cascade`, `PUT /cascade {config}` | Routing rules, tier to model mapping, spend against the caps, the jail in use and the settings. |
| `GET /settings`, `PUT /settings {settings}` | The owner's safety switches. `allowUnjailed` lets a run start on a machine with no jail. |

## Steering from chat

The lead agent has a `swarm` tool (`server/bridge/extensions/swarm.ts`) to list programs, add a bundled example, read a frontier, list runs with what each one tried and spent, start a run and stop one. A run it starts carries the chat's workspace, so the owner sees its milestones in #general. `milestones.ts` turns three events into one plain line each (run started, promoted to a new epoch, run stopped with its reason and spend), and the bridge posts them through `POST /api/workspaces/:id/feed-notes` on `kestrel-api`. That route writes the line as the lead and wakes no agent, so a long run does not buy a model call per milestone. A failed post is logged and dropped.

## Comparing shapes

Whether a swarm helps, and which shape of it, depends on the problem. `scripts/bench/compare.ts` measures it: every arm runs the same program from the same seed with the same cap, several times.

```
node_modules/.bin/tsx scripts/bench/compare.ts <program folder> --out <new folder> --cap 0.25 --repeats 5 --spend 5
```

- **It asks first.** It will not start until `--spend` covers arms times repeats times the cap, and it says what that comes to.
- **Only money ends a run.** Waves are set to the maximum, stopping for stagnation is off, and so is moving to a dearer model. A program with a `target` still ends when it gets there.
- **Rounds are interleaved**, each starting with a different arm, so a slow afternoon does not land on one of them.
- **It claims little.** Two arms differ only when every repeat of one beats every repeat of the other, and it says how often luck alone would do that: one time in ten with three repeats each, less than one in a hundred with five. Every further arm gives luck another chance, and it adds those up: with the four default arms, up to 30% at three repeats and 2.4% at five. When repeats overlap it says there is no difference to show.
- **It names an unequal comparison**, when an arm spent well under the cap.

`scripts/bench/arms.json` holds the default arms: one worker a wave, four, four that may only refine, and eight. An arm can change any run setting and any field of `program.json`. One worker a wave is still a relay, with a fresh worker each time; it is not one long session. The results folder keeps the table, every run's score against its spending, and the runs themselves, and nothing is added to your workbench.

## Tests

`scripts/e2e/u21-swarm-engine.ts` runs the engine in process with a manual clock, a mock model and mock workers, against the real sandbox, gate and rung scripts. Its `hardening` sections each reproduce one failure an adversarial review found and check that it no longer works. `scripts/e2e/u22-swarm-stack.ts` runs the whole stack over HTTP with the scripted fake model, including the lead's `swarm` tool and the feed milestones. `scripts/e2e/u24-agent-worker.ts` checks the agent worker in process (the candidate tool's confinement, the lease, the wall clock, the spend meter) and then through real pi sessions on the pool with scripted tool calls. `scripts/e2e/u25-run-costs.ts` checks that a run's costs add up to its ledger. `scripts/e2e/u26-islands.ts` checks that islands keep and build on their own designs. `scripts/e2e/u28-briefs.ts` checks that a wave's workers get different briefs. `scripts/e2e/u30-explorers.ts` checks that a wave is spread over the explore models and that each is charged at its own price. `scripts/e2e/u29-worker-tries.ts` checks what a worker can try on its copy and what that code cannot reach. `scripts/e2e/u27-example-noise.ts` times the bundled example for real, so it takes a few minutes. `scripts/e2e/u23-workbench.ts` drives the workbench in a browser.

## Limits to know

- Worker concurrency and spend are bounded. The agent worker can try its change, but only on rung 0 and with code that is a single process and cannot start others, so it cannot run a build or a test runner that forks. The patch worker makes one completion and tries nothing. An agent session's request body bound is only as tight as the byte count, so a session reserves several times what it will probably spend, and spend settles at pi's reported usage.
- Child-process time limits use real time even when tests move the engine's clock.
- The memory limit counts resident memory. On a machine that is already swapping, what macOS has compressed or moved out for a command is not counted, so a command can hold more than its limit there.
- Tabu memory belongs to a run. The frontier, islands and artifacts persist across runs, and no artifact is ever deleted.
- The caps rely on known prices. If a provider charges more than both the price table and the price in Kestrel's model catalogue, the call that shows it is recorded, flagged and ends the run's model calls, after the money is spent. A custom model with no listed price has only the table.
- A process that starts in a new session after its parent has gone can outlive a command. The engine kills what it can see in the process tree at the limit, and the guardian reaps tagged orphans.
- A symlink swapped in under a running command is refused by re-checking after the open, but the check is not an atomic `openat` walk, which Node does not offer.
- The audit is a model's opinion and can be wrong in both directions.
