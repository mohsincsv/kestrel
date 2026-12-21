# Kestrel extension tools (MCP)

A stdio MCP server the `claude` CLI loads for every Kestrel chat. Launch: `node_modules/.bin/tsx server/extensions/kestrel-mcp.ts`

Env: `KESTREL_API` (e.g. `http://127.0.0.1:4177`), `KESTREL_CHAT_ID`, `KESTREL_WORKSPACE` (chat folder), `KESTREL_HOME` (default `~/.kestrel`).

| Tool | What it does |
| --- | --- |
| `memory` | `write`/`forget`/`recall` durable owner facts in `$KESTREL_HOME/memory/` (`profile.md`, `notes.md`, `log/YYYY-MM-DD.md`) |
| `board` | `read`/`update` sections of `$KESTREL_WORKSPACE/.kestrel/BOARD.md` |
| `workspace_init` | copy `templates/research` or `templates/product` into `.kestrel/` without overwriting |
| `goal` | `POST /api/ext/goal` (`set`/`status`/`complete`/`drop`) |
| `ask_user` | `POST /api/ext/question`, shows an option card |
| `notify` | `POST /api/ext/notify`, toast + sound |

Test: `node scripts/test-mcp.mjs` (uses a temp dir and a local stub API on 127.0.0.1).
