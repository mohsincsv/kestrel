import katex from "katex";
import { memo, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { cn } from "../../lib/utils.js";

// The markdown renderer. Element classes as in the design system.
// No syntax highlighting.

type HastNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] };

function hastText(n: HastNode | undefined): string {
  if (!n) return "";
  if (n.type === "text") return n.value ?? "";
  return (n.children ?? []).map(hastText).join("");
}

function langOf(className: unknown): string | null {
  const list = Array.isArray(className) ? className.map(String) : typeof className === "string" ? className.split(" ") : [];
  for (const c of list) {
    const m = /^language-([\w+-]+)/.exec(c);
    if (m) return m[1];
  }
  return null;
}

/** `\( \)` / `\[ \]` → remark-math delimiters, skipping fenced and inline code. */
function normalizeMath(src: string): string {
  const parts = src.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((p, i) =>
      i % 2 === 1
        ? p
        : p
            .replace(/\\\[([\s\S]+?)\\\]/g, (_m, e: string) => `\n$$\n${e.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_m, e: string) => `$${e.trim()}$`),
    )
    .join("");
}

function InlineMath({ expr }: { expr: string }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(expr, { displayMode: false, throwOnError: true, trust: false });
    } catch {
      return null;
    }
  }, [expr]);
  if (!html)
    return (
      <code className="font-mono text-[0.88em]" title="Math source">
        {expr}
      </code>
    );
  return <span className="inline-block max-w-full overflow-x-auto align-baseline" dangerouslySetInnerHTML={{ __html: html }} />;
}

function CardShell({ label, tag, actions, children, rounded = "rounded-plate" }: { label: string; tag?: string; actions?: ReactNode; children: ReactNode; rounded?: string }) {
  return (
    <div
      className={cn(
        "relative my-4 min-w-0 overflow-hidden border border-border bg-surface-2 shadow-[inset_0_1px_0_rgb(255_255_255/0.05)]",
        rounded,
      )}
    >
      <div className="flex h-10 min-w-0 items-center justify-between gap-3 border-b border-border/60 px-4 text-note text-muted-foreground">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{label}</span>
          {tag && <span className="k-kicker">{tag}</span>}
        </span>
        {actions && <span className="flex shrink-0 items-center gap-1">{actions}</span>}
      </div>
      {children}
    </div>
  );
}

function MathBlock({ code }: { code: string }) {
  const html = useMemo(() => {
    if (!code.trim()) return null;
    try {
      return katex.renderToString(code, { displayMode: true, throwOnError: true, trust: false });
    } catch {
      return null;
    }
  }, [code]);
  return (
    <CardShell label="Math" tag="latex">
      {html ? (
        <div className="overflow-x-auto px-4 py-4 text-foreground/75 [&>.katex-display]:min-w-max" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="overflow-x-auto whitespace-pre px-4 py-3.5 leading-6">{code || "Empty expression"}</pre>
      )}
    </CardShell>
  );
}

const headerBtn =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-keycap px-2 text-note font-medium text-muted-foreground transition-[color,background-color,transform] duration-150 ease-out-soft hover:bg-foreground/[0.04] hover:text-foreground active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

let mermaidChain: Promise<unknown> = Promise.resolve();

function MermaidBlock({ code, streaming }: { code: string; streaming: boolean }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  useEffect(() => {
    if (streaming) return;
    let cancelled = false;
    const dark = document.documentElement.classList.contains("dark");
    mermaidChain = mermaidChain.then(async () => {
      try {
        const { default: mermaid } = await import("mermaid");
        mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "neutral", securityLevel: "strict" });
        const out = await mermaid.render(`mermaid-${id}`, code);
        if (!cancelled) setSvg(out.svg);
      } catch (e) {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [code, streaming, id]);
  return (
    <div className="relative my-4 min-w-0 overflow-hidden rounded-overlay k-wash">
      <div className="flex h-10 min-w-0 items-center justify-between gap-3 border-b border-border/60 px-4 text-note text-muted-foreground">
        <span className="truncate">Diagram</span>
        <button type="button" className={headerBtn} onClick={() => setShowSource((v) => !v)}>
          {showSource ? "Preview" : "Source"}
        </button>
      </div>
      {showSource || err || !svg ? (
        <pre className="overflow-x-auto px-4 py-3.5 font-mono text-note leading-6 text-foreground/85">{code}</pre>
      ) : (
        <div className="flex justify-center overflow-x-auto px-4 py-4 [&_svg]:max-w-full" dangerouslySetInnerHTML={{ __html: svg }} />
      )}
    </div>
  );
}

function CodeBlock({ lang, code }: { lang: string | null; code: string }) {
  return (
    <div className="my-3 max-w-full overflow-hidden rounded-plate border border-border bg-foreground/[0.03]">
      <div className="flex items-center border-b border-border/60 px-4 py-2">
        <span className="k-kicker">{lang || "code"}</span>
      </div>
      <pre className="overflow-x-auto px-4 py-3.5 font-mono text-note leading-6 text-foreground/85 [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-inherit">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const sanitizeSchema = {
  ...defaultSchema,
  clobberPrefix: "chat-",
};

function buildComponents(streaming: boolean): Components {
  return {
    h1: ({ node: _n, ...p }) => <h1 className="k-heading-lg mb-2 mt-5 text-foreground first:mt-0" {...p} />,
    h2: ({ node: _n, ...p }) => <h2 className="k-heading-sm mb-2 mt-4 text-foreground first:mt-0" {...p} />,
    h3: ({ node: _n, ...p }) => <h3 className="mb-1.5 mt-3 text-lead font-semibold text-foreground first:mt-0" {...p} />,
    h4: ({ node: _n, ...p }) => <h4 className="mb-1 mt-3 font-semibold text-foreground/85 first:mt-0" {...p} />,
    h5: ({ node: _n, ...p }) => <h5 className="mb-1 mt-3 text-body font-semibold text-foreground/75 first:mt-0" {...p} />,
    h6: ({ node: _n, ...p }) => <h6 className="mb-1 mt-3 text-note font-medium text-muted-foreground first:mt-0" {...p} />,
    p: ({ node: _n, ...p }) => <p className="mb-2 last:mb-0" {...p} />,
    a: ({ node: _n, href, ...p }) =>
      href?.startsWith("#") ? (
        <a href={href} className="underline underline-offset-2" {...p} />
      ) : (
        <a
          href={href}
          target="_blank"
          rel="noreferrer noopener"
          className="select-text text-foreground underline decoration-foreground/20 underline-offset-2 transition-colors hover:text-foreground/80 hover:decoration-foreground/50"
          {...p}
        />
      ),
    strong: ({ node: _n, ...p }) => <strong className="font-semibold text-foreground/95" {...p} />,
    em: ({ node: _n, ...p }) => <em className="italic text-foreground/90" {...p} />,
    del: ({ node: _n, ...p }) => <del className="text-foreground/50 decoration-foreground/40" {...p} />,
    blockquote: ({ node: _n, ...p }) => (
      <blockquote className="my-3 border-l-2 border-border-strong py-0.5 pl-3 pr-2 text-muted-foreground [&>p]:mb-1" {...p} />
    ),
    hr: () => <hr className="my-4 border-border/60" />,
    ul: ({ node: _n, ...p }) => <ul className="mb-2 ml-5 list-outside list-disc space-y-1 marker:text-foreground/35" {...p} />,
    ol: ({ node: _n, ...p }) => <ol className="mb-2 ml-5 list-outside list-decimal space-y-1 marker:text-foreground/45" {...p} />,
    li: ({ node: _n, ...p }) => <li className="pl-1 [&>ol]:mt-1 [&>p]:mb-0 [&>ul]:mt-1" {...p} />,
    input: ({ node: _n, ...p }) =>
      p.type === "checkbox" ? (
        <input {...p} disabled readOnly className="mr-1.5 h-3.5 w-3.5 accent-foreground/70" />
      ) : (
        <input {...p} />
      ),
    img: ({ node: _n, src, alt }) =>
      typeof src === "string" ? (
        <a href={src} target="_blank" rel="noreferrer" className="block max-w-full cursor-zoom-in rounded-plate outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
          <img src={src} alt={alt ?? ""} loading="lazy" className="block max-h-[40rem] max-w-full rounded-plate border border-border" />
        </a>
      ) : null,
    details: ({ node: _n, ...p }) => <details className="k-wash my-3 rounded-overlay px-3.5 py-3" {...p} />,
    summary: ({ node: _n, ...p }) => <summary className="cursor-pointer font-medium" {...p} />,
    table: ({ node: _n, ...p }) => (
      <figure className="relative my-3 w-full min-w-0 max-w-full overflow-hidden rounded-overlay k-wash">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-body leading-5 @min-[40rem]:min-w-[36rem]" {...p} />
        </div>
      </figure>
    ),
    tr: ({ node: _n, ...p }) => (
      <tr className="transition-colors duration-150 hover:bg-foreground/[0.02] [&:last-child>td]:border-b-0" {...p} />
    ),
    th: ({ node: _n, ...p }) => (
      <th
        className="whitespace-nowrap border-b border-r border-foreground/[0.05] px-4 py-2.5 text-left text-note font-medium text-muted-foreground first:min-w-[10rem] last:border-r-0 @min-[40rem]:first:min-w-[14rem]"
        {...p}
      />
    ),
    td: ({ node: _n, ...p }) => (
      <td
        className="min-w-[7rem] border-b border-r border-foreground/[0.05] px-4 py-2.5 align-top text-foreground/80 tabular-nums first:min-w-[10rem] last:border-r-0 @min-[40rem]:first:min-w-[14rem]"
        {...p}
      />
    ),
    pre: ({ node }) => {
      const codeEl = (node as unknown as HastNode)?.children?.find((c) => c.tagName === "code");
      const lang = langOf(codeEl?.properties?.className);
      const code = hastText(codeEl).replace(/\n$/, "");
      if (lang === "math" || lang === "latex" || lang === "tex") return <MathBlock code={code} />;
      if (lang === "mermaid") return <MermaidBlock code={code} streaming={streaming} />;
      return <CodeBlock lang={lang} code={code} />;
    },
    code: ({ node, className, children }) => {
      const lang = langOf(className);
      if (lang === "math") return <InlineMath expr={hastText(node as unknown as HastNode)} />;
      return (
        <code className="rounded-chip border border-border bg-surface-1 px-1.5 py-px font-mono text-note text-foreground">{children}</code>
      );
    },
  };
}

export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const components = useMemo(() => buildComponents(streaming), [streaming]);
  const source = useMemo(() => normalizeMath(text), [text]);
  return (
    <div className="min-w-0 break-words [&_img]:my-3 [&_img]:max-w-full [&_img]:rounded-plate [&_img]:border [&_img]:border-border">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, sanitizeSchema]]}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
