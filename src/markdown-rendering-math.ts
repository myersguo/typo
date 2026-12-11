import katex from "katex";
import "katex/dist/katex.min.css";

export function renderMath(value: string, display: boolean): string {
  if (value.length > 16_000) throw new Error("Formula exceeds the preview size limit");
  // Each render uses a fresh macro scope. Trusted extensions and URLs are disabled.
  return katex.renderToString(value, {
    displayMode: display,
    trust: false,
    maxExpand: 500,
    maxSize: 20,
    throwOnError: true,
  });
}
