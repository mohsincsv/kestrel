# Architecture

Kestrel is a local desktop workbench for autonomous research swarms. A program states an objective, a seed
artifact and a ladder of verifiers. A run sends waves of short-lived workers to improve the verified frontier; every
candidate is checked out of band, pruned early when it fails, and promoted only after it is merged onto the current
best and verified again. The owner steers from a tabbed desktop UI. Everything runs on the owner's machine and talks
to model providers only through the accounts the owner connects.

Read this page first, then [`swarm-engine.md`](swarm-engine.md) for the engine, [`workbench.md`](workbench.md)
for the UI and [`command-line.md`](command-line.md) for the `kestrel` command.

## Processes

```
owner ── browser window ── kestrel-api (127.0.0.1:4177) ──proxy──> kestrel-bridge (127.0.0.1:4178) ──> model providers
                              │  REST, SQLite, built UI              │  agent sessions, kernels,           (connected accounts,
                              │                                      │  the swarm engine                    or the local model)
                              └──────────── kestrel-supervisor starts, watches and restarts both ─────┘
```

| Process | Entry | Job |
|---|---|---|
| kestrel-supervisor | `server/supervisor.ts` | Starts both services, restarts a crashed one within a budget, rotates logs, runs the guardian, hosts the on-demand local model. `pnpm start` / `pnpm dev`. |
| kestrel-api | `server/index.ts` | Serves the UI and the REST API (workspaces, channels, conversations, issues, documents, triggers) over SQLite, and proxies agent and swarm routes to the bridge. |
| kestrel-engine | `server/swarm/engine-main.ts` | The swarm engine alone, on the bridge's port, while the workbench is closed. The [`kestrel` command](command-line.md) starts it through the supervisor (`--engine`). It leaves after ten idle minutes, or when the workbench starts and it has no run going. |
| kestrel-bridge | `server/bridge/main.ts` | Owns everything that runs: agent sessions on pi, the crew, triggers, Python kernels, providers and models, and the swarm engine under `/api/swarm`. |

Both servers bind to 127.0.0.1, and `server/loopback-guard.ts` refuses requests with a foreign Host header or a
cross-site write, so a web page the owner visits cannot drive agents that run code.

## Where everything lives

| Path | Responsibility |
|---|---|
| `server/swarm/` | The swarm engine: programs, frontier archive and islands, tabu memory, scheduler with leases, sandbox and jail, verifier gate, promotion queue, model cascade and spend ledger. |
| `server/bridge/` | Agent sessions (`pool.ts`, `pi-manager.ts`, the session kinds in `kinds.ts`), crew runs (`crew-runs.ts`), triggers, providers and model tiers (`providers.ts`, `models.ts`), kernels (`kernel-manager.ts`), the swarm monitor, and `extensions/`: the tools agents call, including `swarm` for the lead and `candidate` for an agent trajectory. |
| `bin/`, `server/cli/` | The [`kestrel` command](command-line.md). `operations.ts` is what it can do, `main.ts` offers that to a terminal and `mcp.ts` to a coding agent. |
| `server/api/` | REST routes and SQLite for channels, conversations, issues, deliveries, documents and triggers. Workspaces are in `server/workspaces.ts`. |
| `server/kernel/` | The Python kernel each agent session can start. |
| `server/claude-bridge.ts` | Chats that run on the official Claude Code CLI under the owner's own login. Swarm workers use it through `server/swarm/claude-code-client.ts`. |
| `shared/` | Types shared by server and UI, and the words and number formats for a run that the UI and the command line share (`swarm-words.ts`, `swarm-format.ts`). `swarm.ts` is the engine's data model; read it next to the engine doc. |
| `src/components/<surface>/` | One folder per workbench surface: `programs`, `runs`, `gates`, `notebooks`, `feed`, `budget`, plus `swarm` (graph stage and monitor), `chat`, `channels`, `docs`, `agents`, `settings`, `shell`, `ui`. |
| `src/store/`, `src/lib/` | Client state and API clients; `src/lib/swarm-api.ts` is the engine's client. |
| `src/styles/` | Design tokens and the `k-` utilities every surface is built from. |
| `agents/` | The crew's personas: the lead and five specialists. |
| `examples/` | `programs/` holds the programs a new user can run in one click, and `template/` is the starter that `kestrel init` copies. |
| `skills/kestrel/` | The [skill](../skills/kestrel/SKILL.md) that tells a coding agent when to use Kestrel, how to write a verifier and how to report a result. |
| `scripts/bench/` | `compare.ts` runs a program under several shapes of swarm for the same money. See [Comparing shapes](swarm-engine.md#comparing-shapes). |
| `scripts/e2e/` | End-to-end suites, the scripted fake model and the shared harness. |

## A run, end to end

1. The owner starts a run from Programs (or asks the lead in chat, which calls the `swarm` tool).
   `SwarmService` (`server/swarm/index.ts`) takes the program's lock and starts the run loop (`run-loop.ts`).
2. Each wave, the scheduler (`scheduler.ts`) picks parents from the frontier's islands and leases N trajectories,
   each with a fencing token and an expiry.
3. Each worker gets only a handoff: the parent artifact, its verified metrics and the active tabu list. It edits files
   inside its own execroot (`sandbox.ts`) and submits a candidate. A late or stale submission is refused by token. The
   program's `worker` picks the driver: `workers.ts` makes one completion that returns edits, and `agent-worker.ts`
   runs a short pi session from the pool whose only tool, `candidate`, goes through the same sandbox.
4. The gate (`verifier-gate.ts`) rejects tampering with protected paths, then runs the program's rungs on a frozen
   copy: 0 smoke, 1 tests, 2 benchmark and optional model audit. Candidate code runs only inside the jail
   (`jail-cli.ts`). Successive halving prunes all but the top slice at each rung.
5. Winners enter the promotion queue (`promotion-queue.ts`), one at a time: merge onto the current head, run the
   ladder again with paired readings against the head, promote only if better by the program's margin. Every write to
   the frontier (`FrontierArchive` in `frontier-archive.ts`, with its `IslandPool`) is compare-and-swap on its epoch. Regressions go to tabu (`tabu-memory.ts`).
6. Every model call goes through the cascade (`model-cascade.ts`), which picks a tier by purpose, escalates after
   stagnation, and reserves spend against hard per-run and daily caps before calling. An agent session reserves each
   of its calls the same way, from the request pi is about to send.
7. Events stream to the UI over SSE (`/api/swarm/runs/:id/events`); milestones post to the workspace's `#general`.

## Data on disk

| Where | What |
|---|---|
| `KESTREL_HOME` (default `~/.kestrel`) | `config.json`; `pi/` (provider auth and `models.json`, which maps the economy, balanced and frontier tiers to models); `runs/` (crew runs); `programs/<id>/` (spec, seed, verifier, holdout, artifacts, runs, events); `swarm/` (settings, ledger, engine lock). |
| A workspace folder | `.kestrel/` for pages, attachments and triggers, kept out of `git status` through the repo's private exclude file. |

Writes that must survive a crash use a temp file plus rename. Append-only logs skip a torn last line instead of
failing to boot.

## Security model

- Network: loopback only, guarded against DNS rebinding and cross-site writes.
- Chats: Plan mode lets agents read and propose; Act mode lets them edit and run commands in the workspace folder.
- Swarm workers: a deny-by-default macOS sandbox profile, a stripped environment, resource limits, read-only roots
  for verifier spawns, and no network. Verifiers and holdouts never enter a worker's root. An agent worker's pi
  session has no built-in tool, only `candidate`, which acts through the sandbox's confined file API. `docs/swarm-engine.md`
  lists what the jail does not cover, including the untested Linux path.
- Secrets: provider credentials stay in `KESTREL_HOME/pi/auth.json` and never reach a worker's environment or prompt.

## Tests

`pnpm test:e2e` runs every suite in `scripts/e2e/` against a scripted fake model, each in its own temp
`KESTREL_HOME`, so no suite spends money or touches the owner's data.

| Suites | Cover |
|---|---|
| u1, u2, u13 | Chats on pi and on Claude Code, tools, steering, restarts |
| u3, u6b, u17 | The crew: dispatch, tasks, runs, their UI |
| u4a, u4b, u6a | Channels, conversations, their UI |
| u5a, u5b | Python kernels |
| u8, u10, u11, u12 | Supervisor, models, providers, connecting accounts |
| u9 | Triggers |
| u14, u16 | Documents and their blocks |
| u15, u18, u19 | Swarm graph and monitor, composer, faces |
| u21 | The swarm engine in process: sandbox, gate, queue, fencing, tabu, ledger, cascade, jail |
| u22 | The swarm engine over HTTP and SSE, the `swarm` tool, milestones |
| u24 | The agent worker: the `candidate` tool's confinement, per-call spend reservation, lease and wall clock, on real pi sessions |
| u25 | What a run cost: time, tokens and money per trajectory, and that they add up to the ledger |
| u26 | Islands that keep their own verified designs, and a better design that conflicts with the head |
| u27 | The bundled example, timed for real: noise promotes nothing, a true speedup gets through |
| u28 | Briefs: no two workers side by side are asked for the same thing |
| u29 | What a worker can try on its own copy before it submits, and what its code cannot reach |
| u30 | A wave spread over several models, each reserved and charged at its own price |
| u31 | `kestrel check`: the dry run of a program, and what it says about a verifier that is unsound |
| u32 | The rest of the `kestrel` command: the engine on its own, a run that outlives its command, reports, and taking turns with the workbench |
| u33 | `kestrel mcp`: a coding agent takes the starter program from a new folder to a saved result, through a real MCP client |
| u34 | The skill and the site's `llms.txt`: every command, flag, tool, file and link they name exists |
| u35 | The comparison script: what it may conclude from its repeats, and that it keeps to the money and to its own folder |
| u36 | Runs on a Claude subscription: what each call sends, every way it can end, and whole runs, against a stand-in for the app |
| u37 | The circle packing and factory examples: their starting scores, and the wrong and stored answers they turn down |
| u23 | The six workbench surfaces |
