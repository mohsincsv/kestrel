# Kestrel site

A static site. Everything served lives in `public/`: plain HTML, CSS, vanilla JS and canvas drawings. There is no build step and nothing here depends on the root packages.

Cloudflare Pages settings: root directory `site`, build command blank, build output directory `public`.

Preview locally from `site/`:

```
python3 -m http.server 4791 --bind 127.0.0.1 --directory public
```

## Where things are

| Path | What it holds |
|---|---|
| `public/index.html` | All copy and structure. Edit text here. |
| `public/css/site.css` | Colours and type are tokens at the top of the file. |
| `public/js/config.js` | `SOURCE_URL`. Set it once the repository is public and every source link appears. |
| `public/js/relay-figure.js` | The hero drawing, also reused as the footer watermark. |
| `public/js/gate-strip.js` | The scroll-driven verifier gate strip. |
| `public/js/pool-figure.js` | The mixed-model pool drawing. |
| `public/js/main.js` | Reveal on scroll, top bar, relay steps. |
| `public/fonts/` | Cormorant, Geist and Geist Mono, each with its `OFL.txt`. `SOURCES.md` lists origins and SHA-256 hashes. |

Every claim on the page comes from the root `README.md`. Check new copy against it.
