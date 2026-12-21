import { mount as mountRelay, PALETTES } from "./relay-figure.js";
import { mount as mountGate } from "./gate-strip.js";
import { mount as mountPool } from "./pool-figure.js";

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

function wireSourceLinks() {
  const url = (window.KESTREL && window.KESTREL.SOURCE_URL) || "";
  if (!url) return;
  for (const a of document.querySelectorAll("[data-source-link]")) {
    a.href = url;
    a.hidden = false;
    if (a.closest(".colophon")) a.rel = "noopener";
  }
  for (const el of document.querySelectorAll("[data-source-pending]")) el.hidden = true;
}

function wireReveal() {
  const items = document.querySelectorAll(".reveal");
  if (reduced || !("IntersectionObserver" in window)) {
    for (const el of items) el.classList.add("in");
    return;
  }
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add("in");
      io.unobserve(e.target);
    }
  }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
  for (const el of items) io.observe(el);
}

function wireTopbar() {
  const bar = document.getElementById("topbar");
  const hero = document.getElementById("top");
  const links = [...bar.querySelectorAll(".topbar__nav a:not([data-source-link])")];
  const show = new IntersectionObserver(([e]) => {
    const on = !e.isIntersecting;
    bar.classList.toggle("show", on);
    bar.setAttribute("aria-hidden", String(!on));
    for (const a of bar.querySelectorAll("a")) a.tabIndex = on ? 0 : -1;
  }, { rootMargin: "-120px 0px 0px 0px" });
  show.observe(hero);

  const sections = links.map((a) => document.querySelector(a.getAttribute("href"))).filter(Boolean);
  const spy = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      for (const a of links) a.classList.toggle("on", a.getAttribute("href") === "#" + e.target.id);
    }
  }, { rootMargin: "-45% 0px -50% 0px" });
  for (const s of sections) spy.observe(s);
}

function wireRelaySteps() {
  const steps = [...document.querySelectorAll(".step")];
  const stations = [...document.querySelectorAll(".station")];
  const marker = document.getElementById("cycle-marker");
  if (!steps.length || !marker) return;
  const set = (i) => {
    steps.forEach((s, n) => s.classList.toggle("is-active", n === i));
    stations.forEach((s, n) => s.classList.toggle("is-active", n === i));
    marker.style.transform = `rotate(${i * 72}deg)`;
  };
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) set(Number(e.target.dataset.i));
  }, { rootMargin: "-42% 0px -42% 0px" });
  for (const s of steps) io.observe(s);
  set(0);
}

wireSourceLinks();
wireReveal();
wireTopbar();
wireRelaySteps();

mountRelay(document.getElementById("relay-canvas"), document.getElementById("stage"), { still: reduced });
mountGate(document.getElementById("gate-canvas"), { still: reduced });
mountPool(document.getElementById("pool-figure"));
mountRelay(document.getElementById("colophon-canvas"), document.getElementById("colophon"), { palette: PALETTES.dark, still: true, inkAlpha: 0.2 });
