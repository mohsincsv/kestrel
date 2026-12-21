# Working on Kestrel

This file is for anyone, person or agent, changing this repository. Read [`README.md`](README.md) for what Kestrel
is, [`docs/architecture.md`](docs/architecture.md) for where everything lives, and
[`docs/swarm-engine.md`](docs/swarm-engine.md) before touching `server/swarm/`.

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Dependencies. Node 22.18 or newer, pnpm 10. |
| `pnpm dev` | The supervisor with live reload: kestrel-api on 127.0.0.1:4177, the bridge on :4178, Vite on :5177. |
| `pnpm start` | The same in production mode; kestrel-api serves the built UI. |
| `pnpm build` | Vite build, then `tsc --noEmit`. |
| `pnpm typecheck` | `tsc --noEmit` over `src`, `server`, `shared` and `scripts/e2e`. |
| `pnpm test:e2e` | Every suite in `scripts/e2e/u*.ts`, in order. |
| `node_modules/.bin/tsx scripts/e2e/u21-swarm-engine.ts` | One suite. Start here while iterating. |
| `node scripts/fetch-fonts.mjs --check` | Verifies the bundled fonts against their upstream hashes. |

## Running cheaply

- Suites start their own stack on ports 4187, 4188 and 8099; override with `E2E_API_PORT`, `E2E_BRIDGE_PORT` and
  `FAKE_LLM_PORT` to run two at once.
- Each suite sets `KESTREL_HOME` to a temp folder and talks to the scripted model in
  `scripts/e2e/fake-llm-rules.ts`, so tests never spend money or touch real data.
- Run the one suite you are changing; run the whole set before a commit that touches shared code. `u21` takes about
  three minutes.

## Rules that keep the system honest

1. Only the promotion queue writes the frontier, and every write names the epoch it verified against.
2. A worker sees only its handoff and its own root. Verifiers and holdouts never enter it. An agent worker's session has no built-in tool; its only tool, `candidate`, goes through the sandbox, and every model call of the session is reserved through the cascade first.
3. A verifier never runs candidate code in its own process; it calls `runJailed` and measures from outside.
4. Every model call goes through the cascade and the ledger, and spend caps are hard.
5. Servers bind to 127.0.0.1.
6. New behavior comes with an end-to-end check that fails without it.

## Words

Use the same words in code, routes, UI, logs and docs: program, artifact, frontier, epoch, island, run, wave,
trajectory, lease, handoff, candidate, rung, gate, promotion queue, synthesis, tabu, cascade, ledger, notebook,
feed, crew, swarm monitor, swarm graph. `shared/swarm.ts` defines the engine's terms.

## Conventions

- UI: build from the tokens and `k-` utilities in `src/styles/`; one folder per surface in `src/components/`.
- Comments explain a non-obvious why. Nothing in the code refers to notes outside the repository.
- Errors say what happened and what to do next, in the vocabulary above.
- A commit is one coherent, verified unit, and its message says what changed and why.
