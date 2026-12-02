import { AnalysisResultSchema, type AnalysisResult } from "./types.js";

/**
 * Extracts the outermost valid JSON object from raw LLM/Agent output.
 * Handles fenced ```json blocks, leading prose, or trailing notes.
 */
export function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Empty model output");
  }

  // 1. Try direct parse first
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // fall through to fenced / balanced brace scan
    }
  }

  // 2. Try fenced ```json ... ``` blocks (prefer the last valid block in case agent reasoned earlier)
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fencedCandidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]) fencedCandidates.push(match[1].trim());
  }
  for (let i = fencedCandidates.length - 1; i >= 0; i--) {
    const candidate = fencedCandidates[i]!;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // continue
    }
  }

  // 3. Balanced top-level `{ ... }` scan (collect valid JSON objects, return last valid one)
  const validObjects: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          const slice = trimmed.slice(start, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              validObjects.push(parsed);
            }
          } catch {
            // ignore non-JSON braces
          }
          start = -1;
        }
      }
    }
  }

  if (validObjects.length > 0) {
    return validObjects[validObjects.length - 1];
  }

  throw new Error("No valid JSON object found in model output");
}

export function parseAnalysisResult(rawText: string): {
  ok: true;
  data: AnalysisResult;
} | {
  ok: false;
  error: string;
} {
  try {
    const obj = extractJsonObject(rawText);
    const parsed = AnalysisResultSchema.safeParse(obj);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((iss) => `${iss.path.join(".") || "(root)"}: ${iss.message}`)
        .join("; ");
      return { ok: false, error: `Schema validation failed: ${issues}` };
    }
    return { ok: true, data: parsed.data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
