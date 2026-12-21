import "katex/dist/katex.min.css";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { apply } from "./lib/appearance-runtime.js";
import { SWARM_MONITOR_HASH, SwarmMonitorWindow } from "./components/swarm/swarm-monitor.js";

// Paint the saved theme before React mounts, then reveal the page (index.html hides it until now).
apply();
document.getElementById("boot-hide")?.remove();

// The floating swarm monitor window loads the app at /#swarm-monitor and shows only the panel.
createRoot(document.getElementById("root")!).render(<StrictMode>{location.hash === SWARM_MONITOR_HASH ? <SwarmMonitorWindow /> : <App />}</StrictMode>);
