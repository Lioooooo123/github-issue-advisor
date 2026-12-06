import { AnalysisResultSchema, type AnalysisResult } from "./types.js";

function collectObjects(rawText: string) {
  const trimmed = rawText.trim();
  const objects = new Map<number, unknown>();
  let lastFenced: unknown;
  function add(offset: number, text: string) {
    if (!text.startsWith("{")) return;
    try {
      const object: unknown = JSON.parse(text);
      objects.set(offset, object);
      return object;
    } catch { /* Ignore prose and incomplete objects. */ }
  }
  if (add(0, trimmed)) return { candidates: [...objects.values()], lastFenced };
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const body = match[1]!.trim();
    const value = add(match.index! + match[0].indexOf(body), body);
    if (value) lastFenced = value;
  }
  // Track offsets so fenced and unfenced answers retain their original order.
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

    if (depth > 0 && ch === '"') {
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
          add(start, trimmed.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  const candidates = [...objects].sort(([a], [b]) => a - b).map(([, value]) => value);
  return { candidates, lastFenced };
}

export function extractJsonCandidates(rawText: string): unknown[] {
  return collectObjects(rawText).candidates;
}

function extractionError(rawText: string): string {
  return rawText.trim() ? "No valid JSON object found in model output" : "Empty model output";
}

export function extractJsonObject(rawText: string): unknown {
  const { candidates, lastFenced } = collectObjects(rawText);
  if (!candidates.length) throw new Error(extractionError(rawText));
  return lastFenced ?? candidates.at(-1);
}

export function parseAnalysisResult(rawText: string): { ok: true; data: AnalysisResult } | { ok: false; error: string } {
  let error: string | undefined;
  for (const candidate of extractJsonCandidates(rawText).reverse()) {
    const parsed = AnalysisResultSchema.safeParse(candidate);
    if (parsed.success) return { ok: true, data: parsed.data };
    error ??= "Schema validation failed: " + parsed.error.issues
      .map(issue => (issue.path.join(".") || "(root)") + ": " + issue.message).join("; ");
  }
  return { ok: false, error: error ?? extractionError(rawText) };
}
