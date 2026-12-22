#!/usr/bin/env node
// The `kestrel` command. The source is TypeScript, so tsx is registered before anything of ours is loaded. It runs in other people's
// folders, so it never reads the tsconfig.json it is started beside.
import { register } from "tsx/esm/api";

register({ tsconfig: false });
await import("../server/cli/main.ts");
