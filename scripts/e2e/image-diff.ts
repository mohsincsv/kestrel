// Pixel comparison of two PNG folders on a canvas in headless Chromium, no dependencies. A pixel differs when any colour
// channel is off by more than 3. `tsx scripts/e2e/image-diff.ts <before> <after> <diffOut>` prints one row per image.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPlaywright } from "./harness.js";

export interface ImageDiff {
  name: string;
  pct: number;
  diff: number;
  sameSize: boolean;
}

const COMPARE = `async ([a, b]) => {
  const load = (data) => new Promise((ok, bad) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = () => bad(new Error("image failed"));
    img.src = "data:image/png;base64," + data;
  });
  const [x, y] = await Promise.all([load(a), load(b)]);
  const w = Math.max(x.width, y.width);
  const h = Math.max(x.height, y.height);
  const grab = (img) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    return g.getImageData(0, 0, w, h);
  };
  const da = grab(x);
  const db = grab(y);
  const out = new ImageData(w, h);
  let diff = 0;
  for (let i = 0; i < da.data.length; i += 4) {
    const d = Math.max(Math.abs(da.data[i] - db.data[i]), Math.abs(da.data[i + 1] - db.data[i + 1]), Math.abs(da.data[i + 2] - db.data[i + 2]));
    if (d > 3) {
      diff++;
      out.data.set([255, 0, 80, 255], i);
    } else out.data.set([da.data[i], da.data[i + 1], da.data[i + 2], 90], i);
  }
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  c.getContext("2d").putImageData(out, 0, 0);
  return { diff, total: w * h, png: c.toDataURL("image/png").split(",")[1], sameSize: x.width === y.width && x.height === y.height };
}`;

/** Compares every PNG name in `names` between two folders; writes red-marked diffs to `diffOut`. */
export async function diffImages(page: any, before: string, after: string, diffOut: string, names: string[]): Promise<ImageDiff[]> {
  mkdirSync(diffOut, { recursive: true });
  const rows: ImageDiff[] = [];
  for (const name of names) {
    if (!existsSync(join(before, name)) || !existsSync(join(after, name))) {
      rows.push({ name, pct: 100, diff: -1, sameSize: false });
      continue;
    }
    const res = await page.evaluate(`(${COMPARE})(${JSON.stringify([readFileSync(join(before, name)).toString("base64"), readFileSync(join(after, name)).toString("base64")])})`);
    writeFileSync(join(diffOut, name), Buffer.from(res.png, "base64"));
    rows.push({ name, pct: (res.diff / res.total) * 100, diff: res.diff, sameSize: res.sameSize });
  }
  return rows;
}

if (process.argv[1]?.endsWith("image-diff.ts")) {
  const [before, after, out] = process.argv.slice(2);
  const pw = await loadPlaywright();
  if (typeof pw === "string") throw new Error(pw);
  const browser = await pw.chromium.launch({ executablePath: pw.executablePath });
  const page = await (await browser.newContext()).newPage();
  const names = readdirSync(after).filter((f) => f.endsWith(".png"));
  for (const r of await diffImages(page, before, after, out, names)) console.log(`${r.name.padEnd(34)} ${r.pct.toFixed(4)}%  (${r.diff} px)${r.sameSize ? "" : "  SIZE DIFFERS"}`);
  await browser.close();
}
