import { useEffect, useRef, useState } from "react";
import type { DiagramTheme } from "./markdown-rendering-mermaid";

export function HighlightedCode({ source, language }: { source: string; language: string }) {
  const [result, setResult] = useState<{ source: string; language: string; html?: string }>();
  useEffect(() => {
    if (!language || /^(?:text|plaintext|plain|nohighlight|none)$/.test(language)) return;
    let live = true;
    void import("./markdown-rendering-highlight").then(({ highlightCode }) => {
      if (live) setResult({ source, language, html: highlightCode(source, language) });
    }).catch(() => {
      // A missing grammar or renderer still leaves the original code readable.
    });
    return () => { live = false; };
  }, [source, language]);
  const html = result?.source === source && result.language === language ? result.html : undefined;
  return html
    ? <pre><code className="hljs" data-language={language} dangerouslySetInnerHTML={{ __html: html }} /></pre>
    : <pre><code data-language={language || undefined}>{source}</code></pre>;
}

export function Formula({ value, display, errorLabel }: { value: string; display: boolean; errorLabel: string }) {
  const [result, setResult] = useState<{ value: string; display: boolean; html?: string }>();
  useEffect(() => {
    let live = true;
    void import("./markdown-rendering-math").then(({ renderMath }) => {
      if (live) setResult({ value, display, html: renderMath(value, display) });
    }).catch(() => {
      if (live) setResult({ value, display });
    });
    return () => { live = false; };
  }, [value, display]);
  const current = result?.value === value && result.display === display ? result : undefined;
  return current?.html
    ? <span dangerouslySetInnerHTML={{ __html: current.html }} />
    : <code className={current ? "katex-error" : undefined} title={current ? errorLabel : undefined}>{value}</code>;
}

function readTheme(): DiagramTheme {
  const choice = document.documentElement.dataset.theme;
  return choice === "dark" || (choice !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches)
    ? "dark" : "light";
}

export function useDiagramTheme(): DiagramTheme {
  const [theme, setTheme] = useState<DiagramTheme>(readTheme);
  useEffect(() => {
    const update = () => setTheme(readTheme());
    const observer = new MutationObserver(update);
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    system.addEventListener("change", update);
    update();
    return () => {
      observer.disconnect();
      system.removeEventListener("change", update);
    };
  }, []);
  return theme;
}

interface DiagramResult {
  source: string;
  theme: DiagramTheme;
  url?: string;
}

export function MermaidDiagram({ source, theme, alt, loading, errorLabel }: {
  source: string;
  theme: DiagramTheme;
  alt: string;
  loading: string;
  errorLabel: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<DiagramResult>();
  useEffect(() => {
    const node = container.current;
    if (!node || visible) return;
    if (typeof IntersectionObserver !== "function") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    }, { root: node.closest(".preview-scroll"), rootMargin: "240px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let url: string | undefined;
    void import("./markdown-rendering-mermaid")
      .then(({ renderDiagram }) => renderDiagram(source, theme, controller.signal))
      .then((svg) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
        setResult({ source, theme, url });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ source, theme });
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, theme, visible]);

  const current = result?.source === source && result.theme === theme ? result : undefined;
  return <div className="markdown-mermaid" ref={container}>
    {current?.url
      ? <img src={current.url} alt={alt} onError={() => setResult({ source, theme })} />
      : <>
        <span className={current ? "markdown-mermaid-error" : "markdown-mermaid-status"} role="status">
          {current ? errorLabel : loading}
        </span>
        <pre><code data-language="mermaid">{source}</code></pre>
      </>}
  </div>;
}
