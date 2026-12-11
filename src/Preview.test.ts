import { describe, expect, it } from "vitest";
import { anchorAt, lineStarts, linkDestination, topFor, type PreviewGeometry } from "./Preview";
import { parseMarkdown } from "./markdown";

describe("preview source coordinates", () => {
  it("uses UTF-16 offsets and distinguishes repeated headings", () => {
    const source = "# 一段😀\n\n前言 😀\n\n## 相同\n\n## 相同\n";
    const markdown = parseMarkdown(source);
    expect(markdown.outline).toEqual([
      { depth: 1, offset: 0, text: "一段😀" },
      { depth: 2, offset: source.indexOf("## 相同"), text: "相同" },
      { depth: 2, offset: source.lastIndexOf("## 相同"), text: "相同" },
    ]);
    expect(markdown.headings.get("相同")).toBe(source.indexOf("## 相同"));
    expect(markdown.headings.get("相同-1")).toBe(source.lastIndexOf("## 相同"));
  });

  it("keeps Markdown references and GFM nodes, with raw HTML as inert AST text", () => {
    const markdown = parseMarkdown(
      "- [x] done\n\n| a | b |\n| - | - |\n| a | b |\n\n<script>alert(1)</script>\n\n[alias]: ./image.png\n",
    );
    expect(markdown.tree.children.map((node) => node.type)).toEqual(["list", "table", "html", "definition"]);
    expect(markdown.tree.children[0]).toMatchObject({ children: [{ checked: true }] });
    expect(markdown.tree.children[2]).toMatchObject({ value: "<script>alert(1)</script>" });
    expect(markdown.definitions.get("alias")).toMatchObject({ url: "./image.png" });
  });

  it("maps top, interior and bottom anchors across different block heights", () => {
    const text = "# intro\n\nalpha\nbeta\ngamma\n\nlast";
    const geometry: PreviewGeometry = {
      starts: lineStarts(text),
      textLength: text.length,
      blocks: [
        { from: 0, to: 7, top: 14, bottom: 46 },
        { from: text.indexOf("alpha"), to: text.indexOf("\n\nlast"), top: 74, bottom: 374 },
        { from: text.indexOf("last"), to: text.length, top: 414, bottom: 430 },
      ],
    };
    expect(anchorAt(geometry, 0, 300)).toEqual({ offset: 0, fraction: 0 });
    const middle = anchorAt(geometry, 175, 300);
    expect(middle.offset).toBe(text.indexOf("alpha"));
    expect(topFor(geometry, middle, 300)).toBeCloseTo(175);
    expect(anchorAt(geometry, 300, 300)).toEqual({ offset: text.length, fraction: 1 });
    expect(topFor(geometry, { offset: text.length, fraction: 1 }, 240)).toBe(240);
  });
});

describe("preview link routing", () => {
  it("routes relative Markdown paths and their headings through the authorized document opener", () => {
    expect(linkDestination("../docs/User%20Guide.md?view=1#%E5%85%A5%E9%97%A8")).toEqual({
      kind: "document", reference: "../docs/User%20Guide.md", fragment: "入门",
    });
    expect(linkDestination("README.md")).toEqual({ kind: "document", reference: "README.md", fragment: undefined });
  });

  it("keeps in-document headings and existing external schemes separate", () => {
    expect(linkDestination("#%E9%A1%B9%E7%9B%AE")).toEqual({ kind: "heading", fragment: "项目" });
    expect(linkDestination("https://example.com/#example")).toEqual({ kind: "external", url: "https://example.com/#example" });
    expect(linkDestination("mailto:editor@example.com")).toEqual({ kind: "external", url: "mailto:editor@example.com" });
  });

  it("leaves absolute paths, network-relative URLs, and unhandled schemes inert", () => {
    for (const target of ["/usr/file.md", "//example.com/readme.md", "file:///usr/file.md", "custom:reference", "?view=1"]) {
      expect(linkDestination(target)).toBeUndefined();
    }
  });
});
