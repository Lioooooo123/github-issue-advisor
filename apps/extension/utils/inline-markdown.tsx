import React from "react";

export type InlineToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "bold"; value: string };

/**
 * Minimal, XSS-safe inline markdown tokenizer supporting `code` and **bold** spans.
 * Never parses HTML; all output is rendered as plain React text nodes.
 */
export function tokenizeInlineMarkdown(input: string): InlineToken[] {
  if (!input) return [];
  const tokens: InlineToken[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(input)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ kind: "text", value: input.slice(lastIdx, match.index) });
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: "code", value: match[1] });
    } else if (match[2] !== undefined) {
      tokens.push({ kind: "bold", value: match[2] });
    }
    lastIdx = pattern.lastIndex;
  }

  if (lastIdx < input.length) {
    tokens.push({ kind: "text", value: input.slice(lastIdx) });
  }

  return tokens;
}

export const InlineMarkdown: React.FC<{ text: string }> = ({ text }) => {
  const tokens = tokenizeInlineMarkdown(text);
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.kind === "code") {
          return (
            <code key={i} className="inline-code">
              {tok.value}
            </code>
          );
        }
        if (tok.kind === "bold") {
          return <strong key={i}>{tok.value}</strong>;
        }
        return <React.Fragment key={i}>{tok.value}</React.Fragment>;
      })}
    </>
  );
};
