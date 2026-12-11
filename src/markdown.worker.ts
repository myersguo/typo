import { parseMarkdown, type MarkdownRequest, type MarkdownResponse } from "./markdown";

self.onmessage = ({ data }: MessageEvent<MarkdownRequest>) => {
  const { documentId, revision, text } = data;
  let response: MarkdownResponse;
  try {
    response = { documentId, revision, result: parseMarkdown(text) };
  } catch (error) {
    response = {
      documentId,
      revision,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  self.postMessage(response);
};
