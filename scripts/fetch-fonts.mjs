// Re-downloads Kestrel's fonts from each upstream's official release and verifies every SHA-256 listed in
// public/fonts/SOURCES.md. `node scripts/fetch-fonts.mjs` writes the files; `--check` downloads and compares them
// with what is on disk without writing. Any mismatch exits non-zero, so a swapped or corrupted file cannot pass.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "fonts");
const check = process.argv.includes("--check");

const RELEASES = [
  {
    family: "Geist and Geist Mono",
    version: "v1.10.0",
    url: "https://github.com/vercel/geist-font/releases/download/v1.10.0/geist-font-v1.10.0.zip",
    sha256: "d1d0044f445342e257e83689207d38c0ebb027906b37f353d31ffb773af13232",
    files: [
      { entry: "geist-font/Geist/webfonts/Geist[wght].woff2", to: "geist/Geist-wght.woff2", sha256: "67bf41ef6cef0fc7d3e1e5abe1e04e1e1d4ba0792ae2da13658b72c1b6b7c2ef" },
      { entry: "geist-font/GeistMono/webfonts/GeistMono[wght].woff2", to: "geist-mono/GeistMono-wght.woff2", sha256: "a3046bc79f8898944237f1a313717eb814d269de934e00f8ab9501d473f84c6e" },
      { entry: "geist-font/OFL.txt", to: "geist/OFL.txt", sha256: "021caa749f89fecd7c2e40a50499de29e84d2bc19251659b47d499c2fbfffc17" },
      { entry: "geist-font/OFL.txt", to: "geist-mono/OFL.txt", sha256: "021caa749f89fecd7c2e40a50499de29e84d2bc19251659b47d499c2fbfffc17" },
    ],
  },
  {
    family: "Inter",
    version: "v4.1",
    url: "https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip",
    sha256: "9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e",
    files: [
      { entry: "web/InterVariable.woff2", to: "inter/InterVariable.woff2", sha256: "693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3" },
      { entry: "LICENSE.txt", to: "inter/OFL.txt", sha256: "262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a" },
    ],
  },
  {
    family: "JetBrains Mono",
    version: "v2.304",
    url: "https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip",
    sha256: "6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf",
    files: [
      { entry: "fonts/webfonts/JetBrainsMono-Regular.woff2", to: "jetbrains-mono/JetBrainsMono-Regular.woff2", sha256: "a9cb1cd82332b23a47e3a1239d25d13c86d16c4220695e34b243effa999f45f2" },
      { entry: "fonts/webfonts/JetBrainsMono-Medium.woff2", to: "jetbrains-mono/JetBrainsMono-Medium.woff2", sha256: "086c48dfbea9ddaff1320f7e09399b8e2924e88ce67453721255db3bdbb5a353" },
      { entry: "fonts/webfonts/JetBrainsMono-SemiBold.woff2", to: "jetbrains-mono/JetBrainsMono-SemiBold.woff2", sha256: "918edad542a1da608fd2ba8daebaff9ac802309103fe760eed465b8b4e47faf1" },
      { entry: "fonts/webfonts/JetBrainsMono-Bold.woff2", to: "jetbrains-mono/JetBrainsMono-Bold.woff2", sha256: "c503cc5ec5f8b2c7666b7ecda1adf44bd45f2e6579b2eba0fc292150416588a2" },
      { entry: "OFL.txt", to: "jetbrains-mono/OFL.txt", sha256: "30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad" },
    ],
  },
  {
    family: "Space Grotesk",
    version: "2.0.0",
    url: "https://github.com/floriankarsten/space-grotesk/releases/download/2.0.0/SpaceGrotesk-2.0.0.zip",
    sha256: "53b415577d4139248555300710bea0d268c7a5be67b93de53b716a9736cabffd",
    files: [
      { entry: "SpaceGrotesk-2.0.0/woff2/SpaceGrotesk[wght].woff2", to: "space-grotesk/SpaceGrotesk-wght.woff2", sha256: "8e085aa438094f11487a836652edd5c054fa6a96f63fc7c282105ee3a4b08c07" },
      { entry: "SpaceGrotesk-2.0.0/OFL.txt", to: "space-grotesk/OFL.txt", sha256: "564ce565c371c5e5bbf286006565a7c9aa55a9f56e7ca58d56e05d649dd61a72" },
    ],
  },
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Reads one entry out of a zip held in memory: finds the central directory, then inflates the entry's data. */
function unzipEntry(zip, name) {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("not a zip file");
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const entry = zip.toString("utf8", at + 46, at + 46 + nameLen);
    if (entry === name) {
      const dataAt = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const raw = zip.subarray(dataAt, dataAt + size);
      if (method === 0) return Buffer.from(raw);
      if (method === 8) return inflateRawSync(raw);
      throw new Error(`${name}: unsupported compression method ${method}`);
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`${name}: not in the archive`);
}

let failed = 0;
for (const release of RELEASES) {
  console.log(`${release.family} ${release.version}: ${release.url}`);
  const res = await fetch(release.url, { redirect: "follow" });
  if (!res.ok) throw new Error(`${release.url}: HTTP ${res.status}`);
  const zip = Buffer.from(await res.arrayBuffer());
  if (sha256(zip) !== release.sha256) {
    console.error(`  archive hash differs: ${sha256(zip)}`);
    failed++;
    continue;
  }
  for (const file of release.files) {
    const data = unzipEntry(zip, file.entry);
    const target = join(root, file.to);
    if (sha256(data) !== file.sha256) {
      console.error(`  ${file.to}: upstream bytes differ from the recorded hash`);
      failed++;
    } else if (check) {
      let local = null;
      try {
        local = readFileSync(target);
      } catch {}
      const same = local !== null && sha256(local) === file.sha256;
      console.log(`  ${same ? "ok  " : "DIFF"} ${file.to}`);
      if (!same) failed++;
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
      console.log(`  wrote ${file.to}`);
    }
  }
}
if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log(check ? "all fonts match" : "all fonts written and verified");
