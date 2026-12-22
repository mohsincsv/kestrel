# The command line

`kestrel` runs the swarm engine from a terminal, for a person or for a coding agent. After `pnpm install`, `pnpm kestrel <command>` works inside the checkout. To have it everywhere, link the script into a folder on your PATH:

```
ln -s "$(pwd)/bin/kestrel.mjs" ~/.local/bin/kestrel
kestrel             # lists the commands
```

Results go to stdout and progress goes to stderr, so `--json` output can be piped. The exit code is 0 when the command did its job, 1 when the answer is no or something failed, 2 when the command itself was wrong, and 3 when a run is still going.

## Start a program

```
kestrel init <folder>
```

It writes a small program that already works: count primes with less CPU. It passes `check` as it is. Replace it piece by piece with your own problem.

| File | What it is | Make it yours |
|---|---|---|
| `program.json` | The objective, which way the score goes, the rungs | Say what the workers should achieve, in plain words. |
| `seed/` | What the workers improve | Put your code here. |
| `verifier/lib.mjs` | Runs the candidate in the jail, compares its answers, measures its cost | Change how it calls your code and what counts as right. |
| `verifier/rung0.mjs` | Smoke test: cheap, nothing hidden | An agent worker hears its result while it works. |
| `verifier/rung1.mjs` | Correctness | Cover every way an answer could be wrong. |
| `verifier/rung2.mjs`, `holdout/` | The score that decides, on cases no worker sees | Use cases large enough that the work outweighs starting the process. |

The rules a verifier has to keep are in [Writing a program](swarm-engine.md#writing-a-program).

## Check a program

```
kestrel check <folder> [--json]
```

A swarm optimizes whatever the verifier measures, so a weak verifier is the usual way to waste a run. `check` tries the folder the way a run would, with no worker and no model call:

| It tries | It tells you |
|---|---|
| `program.json` and the folders beside it | Every mistake at once. |
| The unchanged seed on rungs 0, 1 and 2 | Which rung it fails, in the verifier's own words, and how long each takes. |
| Rung 2 six times on the unchanged seed | How much better the same files can look by luck, compared the way a promotion compares. More than `minImprovement` is a problem. |
| Rung 0 with the holdout out of reach | Whether an agent worker will be able to score its own copy. |
| A candidate with every unprotected file empty | Whether something that does no work gets through, and whether it would be promoted. |

Problems make it exit 1. Warnings do not. It works in a temporary folder and never opens Kestrel's home.

`check` runs the folder's rung scripts as you, outside the jail, as a run does. Only the candidate's code is jailed. Read the scripts of a program you did not write before you check it.

## Run it

```
kestrel run <folder|program> [--waves n] [--wave-size n] [--concurrency n] [--cap usd] [--detach] [--json]
kestrel wait <run> [--timeout seconds] [--json]
kestrel stop <run>
```

`run` follows the run and ends with what it proved. The run belongs to the engine and not to your terminal, so it goes on when the command is interrupted or its shell times out; `wait` picks it up again. `--detach` returns as soon as the run has started.

- **The same folder carries on.** A folder Kestrel has seen before, unchanged, is the same program, and a new run starts from the best version so far. Change any file in it and it is a new program, because scores from another verifier do not compare. `run` also takes a program's id.
- **Your caps hold.** `--cap` lowers the most a run may spend. It cannot raise the limits set in the workbench under Models and budget, which are $2 a run and $10 a day until you change them.
- **Your files are left alone.** Kestrel copies the folder and works on its copy.

## Read the result

```
kestrel result <run> [--out folder] [--json]
```

```
run-d3616536 on Numbers: every planned wave ran
  score   0 to 4
  proof   v2 read 2 beside the old head's 0 (worker 1.2)
          v4 read 4 beside the old head's 2, 100% better (worker 2.2)
  others  2 conflicted with the head
  files   changed a.txt (against the seed)
  spent   $0.0004 in 1 s, 2 of 2 waves, 4 candidates tried, 4 passed every rung
  next    kestrel result run-d3616536 --out <new folder> writes the best version
```

Each line of proof is two medians of three readings, taken in turns on the new version and the one it replaced. `others` is how the rest of the workers ended, grouped, with the verifier's own words when they failed a rung:

```
run-071c8c5e on Full: every planned wave ran
  score   nothing beat v1 at 900
  others  4 failed at rung 1, the latest with "over budget"
  spent   <$0.0001 in 0 s, 2 of 2 waves, 4 candidates tried, 0 passed every rung
```

`--out` writes the best version to a new or empty folder, and you copy what you want from there.

## See what is set up

```
kestrel status [--json]
```

It shows the jail, the model behind each job, today's spend against the caps, the programs and the latest runs. A run is refused when no connected provider offers a model it would explore on, and `status` says `not connected` with its name. Connect providers in the workbench under Settings, Providers.

## From a coding agent

`kestrel mcp` serves the same operations as [MCP](https://modelcontextprotocol.io) tools over stdio, so an agent can start a swarm on a problem and bring back what it proved. Most clients take a config like this one:

```json
{ "mcpServers": { "kestrel": { "command": "/absolute/path/to/kestrel/bin/kestrel.mjs", "args": ["mcp"] } } }
```

| Tool | Same as |
|---|---|
| `status` | `kestrel status` |
| `init` | `kestrel init` |
| `check` | `kestrel check`, with progress when the client asks for it |
| `run` | `kestrel run --detach`. It returns at once with the run's id. |
| `result` | `kestrel result`. `wait_seconds`, up to 50, holds the call until the run stops, and `save_to` writes the best version to a new folder. |
| `stop` | `kestrel stop` |

An agent gets no more reach than the command line has. It can lower a run's spending cap and not raise it, it cannot change providers or models, and nothing it calls writes into a project: it copies what it wants from the folder it saved to.

[`skills/kestrel/SKILL.md`](../skills/kestrel/SKILL.md) teaches an agent when a swarm is worth it, how to write a verifier that cannot be fooled, and how to report what came back. It follows the [Agent Skills](https://agentskills.io) format, so an agent that reads skills needs only the folder: copy or link `skills/kestrel` into the place it looks.

`run` spends your money. If your client asks before it calls a tool, keep that on for `run`.

## Where the engine runs

With the workbench open, the command uses its engine, and the run shows up there as it goes. With the workbench closed, the first command starts the engine on its own in the background. That engine has no agents, triggers or channels, so only a run you start can spend money. It leaves after ten idle minutes. Its log is `~/.kestrel/logs/engine.log`.

The workbench takes the place of an idle engine when it starts. It does not start while the engine has a run going, and says which run to wait for or stop.
