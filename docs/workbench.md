# The workbench

The desktop UI is organised around the swarm. The sidebar's top block lists six surfaces, in this order, and each opens as a tab. Read this page, then `src/store/app.ts` (views and tab keys) and the folder of the surface you want.

| Surface | What it is for | Folder |
|---|---|---|
| Programs (home) | A card per program with its epoch, head score, gain against the seed, score history and islands. New program and the one-click example. A program page holds the score chart, islands and elites, artifacts, the spec and recent runs, and the Start run dialog. | `src/components/programs/` |
| Swarm runs | Every run with status, wave, epoch and spend against its cap, the swarm monitor, and a run page with the live swarm graph, a plain-words event log and Stop run. Under them, from the run's own record: how the head got here, where the time and money went, and the best score against changes tried. | `src/components/runs/` |
| Gates | For one run: the three rungs with entered, passed, pruned and failed counts, the evaluations the ladder saved, the promotion queue, the tabu list and aspiration events. | `src/components/gates/` |
| Notebooks | The folder's documents with their Python kernels, and a read-only viewer of each program's head, elites and seed. | `src/components/notebooks/` |
| Feed | Channels, chats and the crew, where the lead posts run milestones to #general. | `src/components/feed/` |
| Models and budget | Whether runs use connected models or a Claude subscription, the cascade (job to tier to provider and model), extra models to explore with and their prices, the stagnation setting, per-run and daily caps, spend meters, the jail and the unjailed switch, recent ledger lines. | `src/components/budget/` |

Settings stays at the bottom of the sidebar. Under the six surfaces the sidebar keeps quick lists: recent notebooks, Issues, Channels, Crew and Chats.

## Data

The server is the source of truth. `src/lib/swarm-api.ts` wraps `/api/swarm`, and `src/store/swarm.ts` holds the last programs, runs and cascade the server reported, plus why a read failed. Surfaces poll the store while they are on screen. A run page also opens the run's event stream (`useRunLive`), re-reads the run a moment after each event and closes the stream when the run stops. The panels under the graph read `GET /runs/:id/report`, the same report `kestrel result` prints, whenever a wave ends or the head moves.

A program's score by epoch, each island's best score and the unit of its score come from the server with the program summary. The UI never reconstructs them.

## The swarm graph

`src/components/swarm/` draws two graphs on one stage. `graph-canvas.tsx` is the stage: camera, lights, floor grid, nodes and links. `swarm-graph-model.ts` builds a chat's crew graph, and `run-graph-model.ts` builds a run's graph from the run record and the program's frontier:

- the head in the middle, ringed in amber, labelled with its epoch and score;
- an island floor for each island of the archive, with its elites on it;
- the newest three waves of trajectories around the island they were leased from: leased pulsing amber, verifying ink blue, passed rungs as emerald ticks, pruned fading grey, rejected marked red;
- lineage edges from a parent elite to each child, and an amber edge from a promoted trajectory to the head.

Both stages load on demand, so three.js stays out of the main bundle.

## Tabs and keys

`View` in `src/store/app.ts` has one kind per surface. A surface's tab key is `surface:<name>`; a program is `program:<id>` and a swarm run `swarm-run:<id>`. Programs is the home view and always the first tab. `Cmd+1` to `Cmd+9` open tabs in order, and every surface, program and recent run is in the command palette (`Cmd+K`).

## Adding a surface

1. Add its kind to `SURFACES` in `src/store/app.ts`.
2. Add its page under `src/components/<surface>/` and route it in `Body` in `src/components/shell/workspace-shell.tsx`, with a title and icon in `SURFACE_TAB`.
3. Add a row to `SURFACE_ROWS` in the sidebar and an item to the palette in `src/components/shell/overlays.tsx`.
4. Use the shared frame in `src/components/ui/page.tsx` and the `k-` utilities, and say what to do next in every empty, loading and error state.

The browser checks are in `scripts/e2e/u23-workbench.ts`.
