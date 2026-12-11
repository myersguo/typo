import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkMath from "remark-math";
import { unified } from "unified";

export interface OutlineItem {
  offset: number;
  depth: number;
  text: string;
}

export interface MarkdownRequest {
  documentId: string;
  revision: number;
  text: string;
}

export interface MarkdownDocument {
  tree: Root;
  outline: OutlineItem[];
  definitions: Map<string, { url: string; title?: string | null }>;
  headings: Map<string, number>;
}

export type MarkdownResponse =
  | { documentId: string; revision: number; result: MarkdownDocument }
  | { documentId: string; revision: number; error: string };

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

function inlineText(node: RootContent): string {
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break") return " ";
  if ("value" in node) return node.value;
  if ("children" in node) return node.children.map(inlineText).join("");
  return "";
}

function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replace(/\s/g, "-");
}

export function parseMarkdown(text: string): MarkdownDocument {
  const tree = parser.parse(text);
  const outline: OutlineItem[] = [];
  const definitions: MarkdownDocument["definitions"] = new Map();
  const headings: MarkdownDocument["headings"] = new Map();
  const nextSuffix = new Map<string, number>();

  function visit(node: Root | RootContent) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, { url: node.url, title: node.title });
    }
    if (node.type === "heading") {
      const offset = node.position?.start.offset ?? 0;
      const text = inlineText(node).trim();
      const base = headingSlug(text);
      let suffix = nextSuffix.get(base) ?? 0;
      let slug = suffix ? `${base}-${suffix}` : base;
      while (headings.has(slug)) {
        suffix += 1;
        slug = `${base}-${suffix}`;
      }
      nextSuffix.set(base, suffix + 1);
      headings.set(slug, offset);
      outline.push({ offset, depth: node.depth, text });
    }
    // Footnotes are displayed as source in this release.
    if ("children" in node && node.type !== "footnoteDefinition") {
      node.children.forEach(visit);
    }
  }

  visit(tree);
  return { tree, outline, definitions, headings };
}
