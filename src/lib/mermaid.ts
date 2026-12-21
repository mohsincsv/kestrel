// Mermaid, loaded on first use and run one diagram at a time (mermaid keeps global state while it renders).

let chain: Promise<unknown> = Promise.resolve();
let counter = 0;

export function renderMermaid(code: string): Promise<string> {
  const job = chain.then(async () => {
    const { default: mermaid } = await import("mermaid");
    const dark = document.documentElement.classList.contains("dark");
    mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "neutral", securityLevel: "strict" });
    return (await mermaid.render(`kestrel-mermaid-${++counter}`, code)).svg;
  });
  chain = job.catch(() => {});
  return job;
}
