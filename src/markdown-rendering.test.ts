import { describe, expect, it } from "vitest";
import { parseMarkdown } from "./markdown";
import { highlightCode } from "./markdown-rendering-highlight";
import { renderMath } from "./markdown-rendering-math";
import { assertSupportedDiagram } from "./markdown-rendering-mermaid";

describe("Markdown rendering extensions", () => {
  it("recognizes inline math, display math and diagram fences without losing source offsets", () => {
    const source = "Value $x^2$ 😀\n\n$$\n\\frac{1}{2}\n$$\n\n```mermaid\nclassDiagram\nA <|-- B\n```";
    const { tree } = parseMarkdown(source);
    expect(tree.children).toMatchObject([
      { type: "paragraph", children: [{ type: "text" }, { type: "inlineMath", value: "x^2" }, { type: "text" }] },
      { type: "math", value: "\\frac{1}{2}", position: { start: { offset: source.indexOf("$$") } } },
      { type: "code", lang: "mermaid", position: { start: { offset: source.indexOf("```") } } },
    ]);
  });

  it("highlights a language alias, escapes source markup and leaves unknown languages as plain text", () => {
    const code = 'const value = "<script>";';
    const html = highlightCode(code, "js");
    expect(html).toContain('class="hljs-keyword"');
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(highlightCode(code, "unrecognized")).toBeUndefined();
  });

  it("renders accessible math and treats invalid and untrusted formula syntax safely", () => {
    const html = renderMath("\\frac{a}{b}", true);
    expect(html).toContain('class="katex-display"');
    expect(html).toContain("<math");
    expect(() => renderMath("\\frac{1}", false)).toThrow();
    expect(renderMath("\\href{https://example.invalid}{link}", false)).not.toContain("href=");
  });

  it("accepts diagrams while rejecting directives and oversized graphs before rendering", () => {
    expect(() => assertSupportedDiagram("classDiagram\nA <|-- B")).not.toThrow();
    expect(() => assertSupportedDiagram("---\n config: {}\n---\nclassDiagram")).toThrow();
    expect(() => assertSupportedDiagram("%% {init: {}} %%\nclassDiagram")).toThrow();
    expect(() => assertSupportedDiagram("x".repeat(24_001))).toThrow();
  });
});
