import { describe, expect, it } from "vitest";
import { tokenizeInlineMarkdown } from "../inline-markdown.js";

describe("tokenizeInlineMarkdown", () => {
  it("parses inline code and bold segments safely without interpreting HTML", () => {
    const tokens = tokenizeInlineMarkdown(
      "检查 `from-json-schema.ts:634` 中的 **required: null** 与 <script>alert(1)</script>",
    );
    expect(tokens).toEqual([
      { kind: "text", value: "检查 " },
      { kind: "code", value: "from-json-schema.ts:634" },
      { kind: "text", value: " 中的 " },
      { kind: "bold", value: "required: null" },
      { kind: "text", value: " 与 <script>alert(1)</script>" },
    ]);
  });

  it("handles unmatched delimiters as plain text", () => {
    const tokens = tokenizeInlineMarkdown("unclosed `backtick and **bold");
    expect(tokens).toEqual([{ kind: "text", value: "unclosed `backtick and **bold" }]);
  });
});
