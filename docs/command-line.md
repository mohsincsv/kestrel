# The command line

`kestrel` runs the swarm engine from a terminal, for a person or for a coding agent. After `pnpm install`, `pnpm kestrel <command>` works inside the checkout. To have it everywhere, link the script into a folder on your PATH:

```
ln -s "$(pwd)/bin/kestrel.mjs" ~/.local/bin/kestrel
kestrel             # lists the commands
```

Results go to stdout and progress goes to stderr, so `--json` output can be piped. The exit code is 0 when the command did its job, 1 when the answer is no or something failed, and 2 when the command itself was wrong.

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
