# Kestrel

**Autonomous research swarms for long-horizon scientific and engineering discovery.**

<p align="center">
  <img src="./assets/kestrel-swarm-loop.gif" alt="Kestrel Autonomous Research Swarm" width="100%" />
</p>

---

## The Problem

Individual models, no matter how capable, hit a structural ceiling on hard, open-ended research and optimization problems.

Left running as a single agent, a model generates most of its genuinely novel ideas early, commits to its first plausible direction, and then burns compute polishing a local optimum. Even with massive context windows, long single-agent sessions suffer from behavioral lock-in: once a trajectory fills with self-reinforcing reasoning, the agent rarely steps back to invalidate its own core hypothesis.

Conventional multi-agent setups fail in the opposite direction. Chatty peer-to-peer loops drown in coordination overhead, pass unverified assumptions across turns, and burn orders of magnitude more tokens while compounding errors faster than they compound insight.

---

## How Kestrel Works

Kestrel is built around a single architectural premise: **breakthrough performance on hard problems emerges from coordinated relay swarms governed by strict verifiers - not from longer single-agent chains.**

Rather than treating discovery as one continuous conversation, Kestrel executes discovery as a sequence of **verified relay cycles** that monotonically advance a shared frontier.

### 1. Problem Framing and the Verified Frontier
A run begins with an open-ended objective - a scientific research question, a hard systems or algorithmic optimization target, or a multi-stage engineering problem - paired with a baseline state and explicit verification criteria.

Instead of accumulating an ever-growing transcript, Kestrel maintains a single versioned **Verified Frontier**. The frontier stores only what has actually been proven: the strongest verified artifact or hypothesis reached so far, the quantitative or logical evidence backing it, and a compact record of dead ends already ruled out. Every cycle starts from this frontier and can advance it only through verified progress.

### 2. Relay Wave Dispatch (Breaking Lock-In)
At the start of each cycle, Kestrel dispatches a parallel wave of short-lived worker agents initialized cleanly from the current frontier.

Because each agent begins with a fresh context anchored strictly to verified state - rather than a bloated history of prior trial-and-error - it does not inherit the cognitive tunnel vision of earlier attempts. Workers in the same wave are intentionally diversified across hypothesis angles, search strategies, and underlying model families so the swarm explores genuinely distinct regions of the search space instead of generating correlated variations of the same guess.

### 3. Isolated Execution and Concrete Evidence
Every trajectory runs inside an isolated execution environment equipped with the tools the domain requires - code execution, simulations, test harnesses, or structured retrieval.

Kestrel does not treat fluent prose as progress. Each candidate trajectory must emit concrete, inspectable artifacts - executable patches, experimental measurements, formal derivations, or falsifiable claims - that stand on their own outside the narrative the proposing agent wrote to defend them.

### 4. Out-of-Band Verification and Ruthless Pruning
Generating candidate trajectories is cheap; knowing which trajectories represent real progress is the true bottleneck.

Every candidate exits its execution sandbox into an **out-of-band Verifier Gate** completely decoupled from the agent that produced it. Domain-specific verifiers - deterministic test suites, benchmark harnesses, constraint solvers, invariant checkers, and targeted adversarial audits where ground truth is partial - score each candidate against the current frontier.

Trajectories that regress, fail constraints, or produce unsubstantiated claims are pruned immediately. Their failure modes are distilled into brief negative constraints so subsequent waves do not burn compute revisiting already-falsified paths.

### 5. Frontier Promotion and Minimal State Handoffs
Only candidates that clear the verifier gate and strictly improve on the baseline earn promotion onto the Verified Frontier. When multiple parallel branches uncover complementary breakthroughs within the same wave, a dedicated synthesis pass merges them and re-runs verification on the combined result before advancing state.

Crucially, Kestrel never forwards raw multi-agent chat logs across cycles. The next relay wave receives a minimal, high-signal handoff: the promoted frontier artifact, its verified measurements, and concise eliminated-path constraints. Noise is stripped at every cycle boundary so collective signal compounds rather than decaying over long horizons.

### 6. Heterogeneous Intelligence Allocation
Different stages of autonomous discovery have radically different intelligence economics. Paying frontier-model costs for every exploratory rollout limits swarm breadth; using weak models everywhere misses non-obvious breakthroughs and subtle verification bugs.

Kestrel routes roles across a heterogeneous pool of models: fast, lower-cost, and open-weight models power wide parallel exploration and high-throughput experimentation, while frontier reasoning models focus on high-leverage steps - reframing stuck search spaces, synthesizing discoveries across winning branches, and scrutinizing edge cases at the verifier boundary.

---

## Focus

Kestrel is designed for institutional-grade, long-horizon problem classes that exceed single-model reliability:

- **Multi-stage scientific and engineering discovery** requiring iterative hypothesis generation, isolated experimentation, and verified synthesis across many cycles.
- **Hard optimization problems** where escaping local optima through structured parallel exploration matters more than single-pass fluency.
- **Self-hosted, inspectable execution** running on compute and model providers you control, with bounded cycle budgets and full provenance from initial baseline to final frontier.

---

*Active research and engineering by **Mohsin Iqbal**.*
