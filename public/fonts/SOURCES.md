# Font sources

Kestrel ships five families, all under the SIL Open Font License 1.1. Each folder holds the family's `OFL.txt`
next to its files. The files are byte-for-byte what each upstream publishes in the release listed here.
`node scripts/fetch-fonts.mjs` re-downloads every archive and verifies the hashes below; add `--check` to compare
against the files on disk without writing.

| Family | Release | Archive (SHA-256) |
|---|---|---|
| Geist, Geist Mono | [v1.10.0](https://github.com/vercel/geist-font/releases/tag/v1.10.0) | `d1d0044f445342e257e83689207d38c0ebb027906b37f353d31ffb773af13232` |
| Inter | [v4.1](https://github.com/rsms/inter/releases/tag/v4.1) | `9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e` |
| JetBrains Mono | [v2.304](https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304) | `6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf` |
| Space Grotesk | [2.0.0](https://github.com/floriankarsten/space-grotesk/releases/tag/2.0.0) | `53b415577d4139248555300710bea0d268c7a5be67b93de53b716a9736cabffd` |

Archive URLs:

- https://github.com/vercel/geist-font/releases/download/v1.10.0/geist-font-v1.10.0.zip
- https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip
- https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip
- https://github.com/floriankarsten/space-grotesk/releases/download/2.0.0/SpaceGrotesk-2.0.0.zip

## Files

Geist, Geist Mono, Inter and Space Grotesk each ship one variable woff2, used as is. JetBrains Mono publishes no
variable woff2 (only variable TTFs), so the four static woff2 weights the app uses are shipped instead.

| File in `public/fonts/` | Path inside the archive | SHA-256 |
|---|---|---|
| `geist/Geist-wght.woff2` | `geist-font/Geist/webfonts/Geist[wght].woff2` | `67bf41ef6cef0fc7d3e1e5abe1e04e1e1d4ba0792ae2da13658b72c1b6b7c2ef` |
| `geist/OFL.txt` | `geist-font/OFL.txt` | `021caa749f89fecd7c2e40a50499de29e84d2bc19251659b47d499c2fbfffc17` |
| `geist-mono/GeistMono-wght.woff2` | `geist-font/GeistMono/webfonts/GeistMono[wght].woff2` | `a3046bc79f8898944237f1a313717eb814d269de934e00f8ab9501d473f84c6e` |
| `geist-mono/OFL.txt` | `geist-font/OFL.txt` | `021caa749f89fecd7c2e40a50499de29e84d2bc19251659b47d499c2fbfffc17` |
| `inter/InterVariable.woff2` | `web/InterVariable.woff2` | `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3` |
| `inter/OFL.txt` | `LICENSE.txt` | `262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a` |
| `jetbrains-mono/JetBrainsMono-Regular.woff2` | `fonts/webfonts/JetBrainsMono-Regular.woff2` | `a9cb1cd82332b23a47e3a1239d25d13c86d16c4220695e34b243effa999f45f2` |
| `jetbrains-mono/JetBrainsMono-Medium.woff2` | `fonts/webfonts/JetBrainsMono-Medium.woff2` | `086c48dfbea9ddaff1320f7e09399b8e2924e88ce67453721255db3bdbb5a353` |
| `jetbrains-mono/JetBrainsMono-SemiBold.woff2` | `fonts/webfonts/JetBrainsMono-SemiBold.woff2` | `918edad542a1da608fd2ba8daebaff9ac802309103fe760eed465b8b4e47faf1` |
| `jetbrains-mono/JetBrainsMono-Bold.woff2` | `fonts/webfonts/JetBrainsMono-Bold.woff2` | `c503cc5ec5f8b2c7666b7ecda1adf44bd45f2e6579b2eba0fc292150416588a2` |
| `jetbrains-mono/OFL.txt` | `OFL.txt` | `30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad` |
| `space-grotesk/SpaceGrotesk-wght.woff2` | `SpaceGrotesk-2.0.0/woff2/SpaceGrotesk[wght].woff2` | `8e085aa438094f11487a836652edd5c054fa6a96f63fc7c282105ee3a4b08c07` |
| `space-grotesk/OFL.txt` | `SpaceGrotesk-2.0.0/OFL.txt` | `564ce565c371c5e5bbf286006565a7c9aa55a9f56e7ca58d56e05d649dd61a72` |

Files are renamed only to drop the square brackets from their paths; the bytes are unchanged. `fonts.css` declares
each family under the names the appearance settings use (`Geist Variable`, `Geist Mono Variable`, `Inter Variable`,
`JetBrains Mono Variable`, `Space Grotesk Variable`).
