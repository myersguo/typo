import type { RootContent } from "mdast";
import {
  Fragment,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { MarkdownDocument, MarkdownRequest, MarkdownResponse, OutlineItem } from "./markdown";
import { Formula, HighlightedCode, MermaidDiagram, useDiagramTheme } from "./markdown-rendering";

export interface PreviewAnchor {
  offset: number;
  fraction: number;
}

export interface PreviewHandle {
  getAnchor(): PreviewAnchor | null;
  scrollToAnchor(anchor: PreviewAnchor): void;
  findHeading(fragment: string): number | undefined;
  find(query: string, backwards?: boolean, restart?: boolean): { index: number; total: number };
  focus(): void;
  refresh(): void;
}

interface PreviewProps extends MarkdownRequest {
  active: boolean;
  language?: "en" | "zh";
  onScroll?: () => void;
  onOutline?: (items: OutlineItem[]) => void;
  onCommit?: (revision: number) => void;
  onLayoutChange?: () => void;
  getImage: (reference: string) => Promise<Blob>;
  openExternal: (url: string) => void | Promise<void>;
  openDocumentLink: (reference: string, fragment?: string) => void | Promise<void>;
}

const previewPhrases = {
  en: {
    unavailable: "Image unavailable", loading: "Loading image", completed: "Completed", incomplete: "Incomplete",
    table: "Scrollable table", area: "Markdown preview", error: "Preview could not update",
    large: "Large document", refresh: "Refresh preview",
    diagram: "Mermaid diagram", diagramLoading: "Rendering diagram", diagramError: "Mermaid diagram could not be rendered",
    formulaError: "Formula could not be rendered",
  },
  zh: {
    unavailable: "图片不可用", loading: "正在加载图片", completed: "已完成", incomplete: "未完成",
    table: "可滚动表格", area: "Markdown 预览", error: "无法更新预览",
    large: "文档较大", refresh: "更新预览",
    diagram: "Mermaid 图", diagramLoading: "正在渲染图表", diagramError: "无法渲染 Mermaid 图",
    formulaError: "无法渲染公式",
  },
};

type PreviewPhrases = typeof previewPhrases.en;

const largeDocumentLength = 650_000;
const anchorSelector = "[data-md-from]";

function sourceRange(node: RootContent) {
  const { start, end } = node.position ?? {};
  if (start?.offset === undefined || end?.offset === undefined) return {};
  return { "data-md-from": start.offset, "data-md-to": end.offset };
}

function isRelativeImage(reference: string): boolean {
  return !/^(?:[a-z][a-z0-9+.-]*:|[/\\#])/i.test(reference.trim()) && !!reference.trim();
}

function LocalImage({ reference, alt, title, load, words }: {
  reference: string;
  alt: string;
  title?: string | null;
  load: PreviewProps["getImage"];
  words: PreviewPhrases;
}) {
  const target = useRef<HTMLSpanElement>(null);
  const [result, setResult] = useState<{ reference: string; url?: string }>();

  useEffect(() => {
    if (!isRelativeImage(reference)) return;
    let url: string | undefined;
    let live = true;
    let observer: IntersectionObserver | undefined;

    function fetchImage() {
      observer?.disconnect();
      void load(reference)
        .then((blob) => {
          if (!live) return;
          url = URL.createObjectURL(blob);
          setResult({ reference, url });
        })
        .catch(() => {
          if (live) setResult({ reference });
        });
    }

    if (typeof IntersectionObserver === "function" && target.current) {
      observer = new IntersectionObserver(([entry]) => {
        if (entry?.isIntersecting) fetchImage();
      }, { root: target.current.closest(".preview-scroll"), rootMargin: "240px" });
      observer.observe(target.current);
    } else {
      fetchImage();
    }

    return () => {
      live = false;
      observer?.disconnect();
      if (url) URL.revokeObjectURL(url);
    };
  }, [reference, load]);

  const url = result?.reference === reference ? result.url : undefined;
  if (url) return <img src={url} alt={alt} title={title ?? undefined} onError={() => {
    URL.revokeObjectURL(url);
    setResult({ reference });
  }} />;
  const unavailable = !isRelativeImage(reference) || result?.reference === reference;
  const label = alt || (unavailable ? words.unavailable : words.loading);
  return (
    <span ref={target} className="markdown-image-placeholder" role="img" aria-label={label} title={reference}>
      <span aria-hidden="true">{label}</span>
    </span>
  );
}

interface RenderContext extends MarkdownDocument {
  text: string;
  words: PreviewPhrases;
  theme: "light" | "dark";
  getImage: PreviewProps["getImage"];
  openExternal: PreviewProps["openExternal"];
  openDocumentLink: PreviewProps["openDocumentLink"];
  jumpTo: (offset: number) => void;
}

type LinkDestination =
  | { kind: "heading"; fragment: string }
  | { kind: "external"; url: string }
  | { kind: "document"; reference: string; fragment?: string };

function decodeFragment(fragment: string) {
  try { return decodeURIComponent(fragment); } catch { return fragment; }
}

export function linkDestination(href: string): LinkDestination | undefined {
  if (href.startsWith("#")) return { kind: "heading", fragment: decodeFragment(href.slice(1)) };
  if (/^(?:https?:\/\/|mailto:)/i.test(href)) return { kind: "external", url: href };
  if (!href || /^[\/\\]|^[a-z][a-z\d+.-]*:/i.test(href)) return;
  const hash = href.indexOf("#");
  const reference = (hash < 0 ? href : href.slice(0, hash)).split("?", 1)[0];
  if (!reference) return;
  return { kind: "document", reference, fragment: hash < 0 ? undefined : decodeFragment(href.slice(hash + 1)) };
}

function renderLink(href: string, title: string | null | undefined, content: ReactNode, context: RenderContext) {
  const destination = linkDestination(href);
  if (destination?.kind === "heading") {
    const { fragment } = destination;
    const offset = fragment ? context.headings.get(fragment) : 0;
    if (offset !== undefined) {
      return <a href={href} title={title ?? undefined} onClick={(event) => {
        event.preventDefault();
        context.jumpTo(offset);
      }}>{content}</a>;
    }
  }
  if (destination?.kind === "external" || destination?.kind === "document") {
    const follow = () => destination.kind === "external"
      ? context.openExternal(destination.url)
      : context.openDocumentLink(destination.reference, destination.fragment);
    return <a href="#" title={title ?? href}
      onClick={(event) => {
        event.preventDefault();
        void follow();
      }}
      onAuxClick={(event) => {
        event.preventDefault();
        if (event.button === 1) void follow();
      }}>{content}</a>;
  }
  return <span title={title ?? href}>{content}</span>;
}

function renderNodes(nodes: RootContent[], context: RenderContext, inline = false) {
  return nodes.map((node, index) => (
    <Fragment key={index}>{renderNode(node, context, inline)}</Fragment>
  ));
}

function renderNode(node: RootContent, context: RenderContext, inline: boolean): ReactNode {
  const range = sourceRange(node);
  const children = (nodes: RootContent[]) => renderNodes(nodes, context, true);
  switch (node.type) {
    case "paragraph": {
      const [item] = node.children;
      if (node.children.length === 1 && item.type === "inlineMath" &&
        context.text.slice(item.position?.start.offset, item.position?.end.offset).startsWith("$$")) {
        return <div {...range} className="markdown-math-display">
          <Formula value={item.value} display errorLabel={context.words.formulaError} />
        </div>;
      }
      return <p {...range}>{children(node.children)}</p>;
    }
    case "heading": {
      const Heading = `h${node.depth}` as const;
      return <Heading {...range}>{children(node.children)}</Heading>;
    }
    case "text": return node.value;
    case "emphasis": return <em>{children(node.children)}</em>;
    case "strong": return <strong>{children(node.children)}</strong>;
    case "delete": return <del>{children(node.children)}</del>;
    case "inlineCode": return <code>{node.value}</code>;
    case "break": return <br />;
    case "thematicBreak": return <hr {...range} />;
    case "code": {
      const language = node.lang?.trim().toLowerCase() ?? "";
      if (language === "mermaid") return <div {...range}>
        <MermaidDiagram source={node.value} theme={context.theme} alt={context.words.diagram}
          loading={context.words.diagramLoading} errorLabel={context.words.diagramError} />
      </div>;
      return <div {...range} className="markdown-code-scroll">
        <HighlightedCode source={node.value} language={language} />
      </div>;
    }
    case "inlineMath":
      return <span className="markdown-math-inline"><Formula value={node.value} display={false} errorLabel={context.words.formulaError} /></span>;
    case "math":
      return <div {...range} className="markdown-math-display"><Formula value={node.value} display errorLabel={context.words.formulaError} /></div>;
    case "blockquote":
      return <blockquote>{renderNodes(node.children, context)}</blockquote>;
    case "list": {
      const entries = renderNodes(node.children, context);
      return node.ordered ? <ol start={node.start ?? undefined}>{entries}</ol> : <ul>{entries}</ul>;
    }
    case "listItem": {
      const task = typeof node.checked === "boolean";
      return <li className={task ? "markdown-task" : undefined} {...(node.children.length === 0 ? range : {})}>
        {task && <input type="checkbox" checked={!!node.checked} disabled aria-label={node.checked ? context.words.completed : context.words.incomplete} />}
        {renderNodes(node.children, context)}
      </li>;
    }
    case "table": {
      const [head, ...rows] = node.children;
      return <div {...range} className="markdown-table-scroll" tabIndex={0} aria-label={context.words.table}>
        <table>
          {head && <thead><tr>{head.children.map((cell, index) => (
            <th key={index} scope="col" style={{ textAlign: node.align?.[index] ?? undefined }}>{children(cell.children)}</th>
          ))}</tr></thead>}
          <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.children.map((cell, index) => (
            <td key={index} style={{ textAlign: node.align?.[index] ?? undefined }}>{children(cell.children)}</td>
          ))}</tr>)}</tbody>
        </table>
      </div>;
    }
    case "link": return renderLink(node.url, node.title, children(node.children), context);
    case "linkReference": {
      const definition = context.definitions.get(node.identifier);
      return definition ? renderLink(definition.url, definition.title, children(node.children), context) : children(node.children);
    }
    case "image":
      return <LocalImage reference={node.url} title={node.title} alt={node.alt ?? ""} load={context.getImage} words={context.words} />;
    case "imageReference": {
      const definition = context.definitions.get(node.identifier);
      return definition
        ? <LocalImage reference={definition.url} title={definition.title} alt={node.alt ?? ""} load={context.getImage} words={context.words} />
        : node.alt;
    }
    case "definition": return null;
    default: {
      const from = range["data-md-from"];
      const to = range["data-md-to"];
      const value = node.type === "html" ? node.value : context.text.slice(from, to);
      return inline ? <span className="markdown-literal">{value}</span> : <pre className="markdown-literal" {...range}>{value}</pre>;
    }
  }
}

interface ParsedSnapshot {
  request: MarkdownRequest;
  result: MarkdownDocument;
}

interface ParseController {
  request(snapshot: MarkdownRequest, options: { enabled: boolean; immediate: boolean; force?: boolean }): void;
}

function useMarkdownSnapshot(request: MarkdownRequest, active: boolean) {
  const controller = useRef<ParseController>(null);
  const latest = useRef(request);
  const wasActive = useRef(false);
  latest.current = request;
  const [parsed, setParsed] = useState<ParsedSnapshot>();
  const [failure, setFailure] = useState<{ documentId: string; revision: number }>();
  const manual = request.text.length > largeDocumentLength;

  useEffect(() => {
    let live = true;
    let worker: Worker | undefined;
    let pending: MarkdownRequest | undefined;
    let running: MarkdownRequest | undefined;
    let wanted: MarkdownRequest | undefined;
    let complete: MarkdownRequest | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let burstStarted: number | undefined;

    function isSame(a: MarkdownRequest | undefined, b: MarkdownRequest | undefined) {
      return !!a && !!b && a.documentId === b.documentId && a.revision === b.revision;
    }

    function deliver(response: MarkdownResponse) {
      const sent = running;
      running = undefined;
      if (!live || !sent) return;
      if (isSame(sent, wanted) && isSame(sent, latest.current) &&
        sent.documentId === response.documentId && sent.revision === response.revision) {
        if ("result" in response) {
          complete = sent;
          setParsed({ request: sent, result: response.result });
          setFailure(undefined);
        } else {
          setFailure(sent);
        }
      }
      if (pending && !timer) dispatch();
    }

    async function parseInWindow(snapshot: MarkdownRequest) {
      const { documentId, revision, text } = snapshot;
      try {
        const { parseMarkdown } = await import("./markdown");
        if (live) deliver({ documentId, revision, result: parseMarkdown(text) });
      } catch {
        if (live) deliver({ documentId, revision, error: "Preview unavailable" });
      }
    }

    function dispatch() {
      if (running || !pending) return;
      running = pending;
      pending = undefined;
      burstStarted = undefined;
      if (worker) worker.postMessage(running);
      else void parseInWindow(running);
    }

    try {
      worker = new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<MarkdownResponse>) => deliver(data);
      worker.onerror = (event) => {
        event.preventDefault();
        worker?.terminate();
        worker = undefined;
        if (running) void parseInWindow(running);
      };
    } catch {
      // Some browser test environments do not support workers.
    }

    controller.current = {
      request(snapshot, { enabled, immediate, force }) {
        if (timer) clearTimeout(timer);
        timer = undefined;
        wanted = snapshot;
        if (!enabled || (!force && (isSame(snapshot, running) || isSame(snapshot, complete)))) {
          pending = undefined;
          burstStarted = undefined;
          return;
        }
        pending = snapshot;
        if (immediate) {
          dispatch();
        } else {
          const now = performance.now();
          burstStarted ??= now;
          timer = setTimeout(() => {
            timer = undefined;
            dispatch();
          }, Math.max(0, Math.min(40, burstStarted + 120 - now)));
        }
      },
    };

    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      worker?.terminate();
      controller.current = null;
    };
  }, []);

  useEffect(() => {
    controller.current?.request(request, { enabled: !manual, immediate: active && (!wasActive.current || !parsed) });
    wasActive.current = active;
  }, [request.documentId, request.revision, request.text, active, manual]);

  return {
    parsed: parsed?.request.documentId === request.documentId ? parsed : undefined,
    failed: failure?.documentId === request.documentId && failure.revision === request.revision,
    manual,
    refresh() { controller.current?.request(request, { enabled: true, immediate: true, force: true }); },
  };
}

interface PreviewBlock {
  from: number;
  to: number;
  top: number;
  bottom: number;
}
export interface PreviewGeometry {
  blocks: PreviewBlock[];
  starts: number[];
  textLength: number;
}

function floorIndex<T>(list: T[], value: number, key: (entry: T) => number): number {
  let start = 0;
  let end = list.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (key(list[middle]) <= value) start = middle + 1;
    else end = middle;
  }
  return Math.max(0, start - 1);
}

export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return starts;
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

function measurePreview(pane: HTMLElement, body: HTMLElement, text: string, starts: number[]): PreviewGeometry {
  const origin = pane.getBoundingClientRect().top - pane.scrollTop;
  const blocks = Array.from(body.querySelectorAll<HTMLElement>(anchorSelector), (element) => {
    const rect = element.getBoundingClientRect();
    return {
      from: Number(element.dataset.mdFrom),
      to: Number(element.dataset.mdTo),
      top: rect.top - origin,
      bottom: rect.bottom - origin,
    };
  }).filter(({ top, bottom }) => bottom > top);
  return { blocks, starts, textLength: text.length };
}

export function anchorAt(geometry: PreviewGeometry, top: number, scrollEnd: number): PreviewAnchor {
  const { blocks, starts, textLength } = geometry;
  if (!blocks.length || top < 1) return { offset: 0, fraction: 0 };
  if (scrollEnd > 1 && top >= scrollEnd - 1) return { offset: textLength, fraction: 1 };
  const index = floorIndex(blocks, top, (block) => block.top);
  const block = blocks[index];
  const next = blocks[index + 1];
  const ordinate = Math.min(top, block.bottom);
  const source = next && top > block.bottom && top - block.bottom > next.top - top
    ? next.from
    : block.from + (block.to - block.from) * clamp((ordinate - block.top) / (block.bottom - block.top), 0, 1);
  const line = floorIndex(starts, source, (offset) => offset);
  const offset = starts[line];
  const end = starts[line + 1] ?? textLength;
  return { offset, fraction: clamp((source - offset) / Math.max(1, end - offset), 0, 1) };
}

export function topFor(geometry: PreviewGeometry, anchor: PreviewAnchor, scrollEnd: number): number {
  const { blocks, starts, textLength } = geometry;
  if (!blocks.length || (anchor.offset <= 0 && anchor.fraction <= 0)) return 0;
  if (anchor.offset >= textLength && anchor.fraction >= 1) return scrollEnd;
  const line = floorIndex(starts, anchor.offset, (offset) => offset);
  const nextLine = starts[line + 1] ?? textLength;
  const offset = anchor.offset + Math.max(0, nextLine - anchor.offset) * clamp(anchor.fraction, 0, 1);
  const index = floorIndex(blocks, offset, (block) => block.from);
  const block = blocks[index];
  const next = blocks[index + 1];
  if (next && offset > block.to && offset - block.to > next.from - offset) {
    return clamp(next.top, 0, scrollEnd);
  }
  const progress = clamp((offset - block.from) / Math.max(1, block.to - block.from), 0, 1);
  return clamp(block.top + progress * (block.bottom - block.top), 0, scrollEnd);
}

interface SearchMatch {
  start: Text;
  startOffset: number;
  end: Text;
  endOffset: number;
}

function findMatches(body: HTMLElement, query: string): SearchMatch[] {
  const sections: { string: string; nodes: { node: Text; from: number; to: number }[] }[] = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let currentBlock: Element | null = null;
  let section: (typeof sections)[number] | undefined;
  for (let entry = walker.nextNode(); entry; entry = walker.nextNode()) {
    const node = entry as Text;
    if (!node.data || node.parentElement?.closest(".katex-mathml")) continue;
    const block = node.parentElement?.closest("p,h1,h2,h3,h4,h5,h6,pre,td,th,li") ?? body;
    if (!section || block !== currentBlock) {
      section = { string: "", nodes: [] };
      sections.push(section);
      currentBlock = block;
    }
    const from = section.string.length;
    section.string += node.data;
    section.nodes.push({ node, from, to: section.string.length });
  }

  const matches: SearchMatch[] = [];
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  for (const { string, nodes } of sections) {
    for (const match of string.matchAll(expression)) {
      const beginning = match.index;
      const ending = beginning + match[0].length;
      const first = nodes[floorIndex(nodes, beginning, (part) => part.from)];
      const last = nodes[floorIndex(nodes, ending - 1, (part) => part.from)];
      matches.push({
        start: first.node,
        startOffset: beginning - first.from,
        end: last.node,
        endOffset: ending - last.from,
      });
    }
  }
  return matches;
}

interface SearchState {
  query: string;
  matches: SearchMatch[];
  index: number;
  selected?: Range;
}

export const Preview = forwardRef<PreviewHandle, PreviewProps>(function Preview(props, ref) {
  const { documentId, revision, text, active, getImage, openExternal, openDocumentLink } = props;
  const words = previewPhrases[props.language ?? "en"];
  const theme = useDiagramTheme();
  const { parsed, failed, manual, refresh } = useMarkdownSnapshot({ documentId, revision, text }, active);
  const pane = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLElement>(null);
  const callbacks = useRef(props);
  const layout = useRef<PreviewGeometry | null>(null);
  const search = useRef<SearchState | null>(null);
  const programmaticTop = useRef<number | null>(null);
  const scrollSequence = useRef(0);
  const starts = useMemo(() => lineStarts(parsed?.request.text ?? ""), [parsed]);
  callbacks.current = props;

  const getGeometry = useCallback(() => {
    if (!active || !pane.current || !body.current || !parsed) return null;
    layout.current ??= measurePreview(pane.current, body.current, parsed.request.text, starts);
    return layout.current;
  }, [active, parsed, starts]);

  const moveTo = useCallback((top: number, notify: boolean) => {
    const scroller = pane.current;
    if (!scroller || Math.abs(scroller.scrollTop - top) < 1) return;
    scrollSequence.current += 1;
    scroller.scrollTop = top;
    programmaticTop.current = notify ? null : scroller.scrollTop;
  }, []);

  const scrollToAnchor = useCallback((anchor: PreviewAnchor, notify = false) => {
    const scroller = pane.current;
    const geometry = getGeometry();
    if (!scroller || !geometry) return;
    moveTo(topFor(geometry, anchor, scroller.scrollHeight - scroller.clientHeight), notify);
  }, [getGeometry, moveTo]);

  const jumpTo = useCallback((offset: number) => {
    scrollToAnchor({ offset, fraction: 0 }, true);
  }, [scrollToAnchor]);

  const rendered = useMemo(() => {
    if (!parsed) return null;
    return renderNodes(parsed.result.tree.children, {
      ...parsed.result, text: parsed.request.text, getImage, openExternal, openDocumentLink, jumpTo, words, theme,
    });
  }, [parsed, getImage, openExternal, openDocumentLink, jumpTo, words, theme]);

  useLayoutEffect(() => {
    layout.current = null;
    search.current = null;
    if (!parsed) return;
    callbacks.current.onOutline?.(parsed.result.outline);
    callbacks.current.onCommit?.(parsed.request.revision);
  }, [parsed]);

  useLayoutEffect(() => {
    if (!active || !pane.current || !body.current || typeof ResizeObserver !== "function") return;
    const scroller = pane.current;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      const priorLayout = layout.current;
      const priorTop = scroller.scrollTop;
      const priorSequence = scrollSequence.current;
      const priorAnchor = priorLayout && anchorAt(priorLayout, priorTop, Number.POSITIVE_INFINITY);
      layout.current = null;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (priorAnchor && scrollSequence.current === priorSequence && Math.abs(scroller.scrollTop - priorTop) < 1) {
          scrollToAnchor(priorAnchor);
        }
        callbacks.current.onLayoutChange?.();
      });
    });
    observer.observe(scroller);
    observer.observe(body.current);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      layout.current = null;
    };
  }, [active, scrollToAnchor]);

  useImperativeHandle(ref, () => ({
    getAnchor() {
      const scroller = pane.current;
      const geometry = getGeometry();
      return scroller && geometry ? anchorAt(geometry, scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight) : null;
    },
    scrollToAnchor,
    findHeading(fragment) {
      if (parsed?.request.revision !== revision) return;
      return fragment ? parsed.result.headings.get(fragment) : 0;
    },
    focus() { pane.current?.focus({ preventScroll: true }); },
    refresh,
    find(query, backwards = false, restart = false) {
      if (!body.current || !pane.current || !active) return { index: -1, total: 0 };
      const selection = window.getSelection();
      if (
        search.current?.selected &&
        selection?.rangeCount &&
        selection.getRangeAt(0) === search.current.selected
      ) {
        selection.removeAllRanges();
      }
      if (!query) {
        search.current = null;
        return { index: -1, total: 0 };
      }
      if (!search.current || search.current.query !== query || restart) {
        const matches = findMatches(body.current, query);
        search.current = { query, matches, index: backwards ? 0 : -1 };
      }
      const state = search.current;
      const total = state.matches.length;
      if (!total) return { index: -1, total: 0 };
      state.index = (state.index + (backwards ? -1 : 1) + total) % total;
      const hit = state.matches[state.index];
      const range = document.createRange();
      range.setStart(hit.start, hit.startOffset);
      range.setEnd(hit.end, hit.endOffset);
      selection?.removeAllRanges();
      selection?.addRange(range);
      state.selected = range;
      const scroller = pane.current;
      const bounds = scroller.getBoundingClientRect();
      const found = range.getBoundingClientRect();
      const delta = found.top - bounds.top;
      if (delta < 0 || found.bottom > bounds.bottom) {
        moveTo(clamp(scroller.scrollTop + delta - scroller.clientHeight / 3, 0, scroller.scrollHeight - scroller.clientHeight), true);
      }
      return { index: state.index, total };
    },
  }));

  return (
    <div ref={pane} className="preview-scroll" aria-label={words.area} tabIndex={0}
      onScroll={(event) => {
        if (!active) return;
        const top = event.currentTarget.scrollTop;
        const expected = programmaticTop.current;
        programmaticTop.current = null;
        if (expected !== null && Math.abs(top - expected) < 1) return;
        scrollSequence.current += 1;
        callbacks.current.onScroll?.();
      }}>
      {(failed || (manual && parsed?.request.revision !== revision)) && (
        <div className="preview-notice" role="status">
          <span>{failed ? words.error : words.large}</span>{" "}
          <button type="button" onClick={refresh}>{words.refresh}</button>
        </div>
      )}
      <article ref={body} className="markdown-body">{rendered}</article>
    </div>
  );
});

export default Preview;
