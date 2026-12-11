export type DiagramTheme = "light" | "dark";

export function assertSupportedDiagram(source: string) {
  if (source.length > 24_000) throw new Error("Diagram exceeds the preview size limit");
  // Per-diagram configuration is intentionally unavailable in this local viewer.
  if (/^\s*---[\t ]*\r?\n/.test(source) || /%%\s*\{/.test(source)) {
    throw new Error("Diagram configuration directives are disabled");
  }
}

const svgNamespace = "http://www.w3.org/2000/svg";
const excludedElements = new Set([
  "a", "animate", "animatecolor", "animatemotion", "animatetransform", "discard",
  "feimage", "foreignobject", "iframe", "image", "mpath", "script", "set",
]);

function fragmentUrl(value: string) {
  return /^#[\w.:-]+$/.test(value.trim());
}

function safeCss(value: string) {
  if (/@import\b|\\/i.test(value)) return false;
  for (const match of value.matchAll(/url\s*\(\s*(['"]?)(.*?)\1\s*\)/gi)) {
    if (!fragmentUrl(match[2])) return false;
  }
  return true;
}

export function sanitizeDiagramSvg(value: string): string {
  const document = new DOMParser().parseFromString(value, "image/svg+xml");
  const root = document.documentElement;
  if (root.localName !== "svg" || root.namespaceURI !== svgNamespace || document.doctype) {
    throw new Error("Diagram did not produce a static SVG");
  }
  for (const element of [root, ...root.querySelectorAll("*")]) {
    const name = element.localName.toLowerCase();
    if (element.namespaceURI !== svgNamespace || excludedElements.has(name) ||
      (name === "style" && !safeCss(element.textContent ?? ""))) {
      element.remove();
      continue;
    }
    for (const attribute of [...element.attributes]) {
      const local = attribute.localName.toLowerCase();
      if (local.startsWith("on") || local === "src" || local === "base" ||
        (local === "href" && !fragmentUrl(attribute.value)) ||
        !safeCss(attribute.value)) element.removeAttributeNode(attribute);
    }
  }
  const viewBox = root.getAttribute("viewBox")?.trim().split(/\s+/).map(Number);
  if (viewBox?.length === 4 && viewBox[2] > 0 && viewBox[3] > 0 &&
    viewBox.every(Number.isFinite)) {
    root.setAttribute("width", String(viewBox[2]));
    root.setAttribute("height", String(viewBox[3]));
  }
  return new XMLSerializer().serializeToString(root);
}

// Mermaid's site configuration is global, so theme selection and rendering must stay in order.
let nextDiagram = 0;
let queue = Promise.resolve();

export function renderDiagram(source: string, theme: DiagramTheme, signal: AbortSignal): Promise<string> {
  const result = queue.then(async () => {
    signal.throwIfAborted();
    assertSupportedDiagram(source);
    const { default: mermaid } = await import("mermaid");
    signal.throwIfAborted();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      suppressErrorRendering: true,
      maxTextSize: 24_000,
      maxEdges: 200,
      theme: theme === "dark" ? "dark" : "neutral",
      flowchart: { htmlLabels: false },
    });
    const host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    Object.assign(host.style, { position: "fixed", top: "0", left: "-10000px", visibility: "hidden" });
    document.body.append(host);
    try {
      const { svg } = await mermaid.render(`typo-diagram-${++nextDiagram}`, source, host);
      signal.throwIfAborted();
      return sanitizeDiagramSvg(svg);
    } finally {
      host.remove();
    }
  });
  queue = result.then(() => {}, () => {});
  return result;
}
