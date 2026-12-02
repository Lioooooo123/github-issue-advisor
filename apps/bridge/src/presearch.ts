import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { IssueSnapshot, PresearchCandidate, PresearchResult } from "@issue-advisor/shared";

const execFileAsync = promisify(execFile);

const STOP_WORDS = new Set([
  "error",
  "issue",
  "bug",
  "feature",
  "true",
  "false",
  "null",
  "undefined",
  "return",
  "const",
  "function",
  "class",
  "async",
  "await",
  "import",
  "export",
  "string",
  "number",
  "object",
  "array",
  "https",
  "http",
  "github",
  "version",
  "default",
  "config",
  "index",
  "test",
  "tests",
]);

/**
 * Extracts high-signal code identifiers, file paths, and error symbols from issue text.
 */
export function extractSearchTerms(issue: IssueSnapshot): string[] {
  const combined = [
    issue.title,
    issue.body,
    ...issue.comments.map((c) => c.body),
  ].join("\n");

  const ranked = new Map<string, number>();
  const addTerm = (term: string, weight: number) => {
    const clean = term.trim().replace(/^['"`(]+|['"`),.:;]+$/g, "");
    if (clean.length < 3 || clean.length > 80) return;
    if (/^\d+$/.test(clean)) return;
    if (STOP_WORDS.has(clean.toLowerCase())) return;
    ranked.set(clean, (ranked.get(clean) ?? 0) + weight);
  };

  // 1. Explicit file paths (e.g. src/auth/session.ts)
  for (const m of combined.matchAll(/\b(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8}\b/g)) {
    addTerm(m[0], 5);
  }

  // 2. Backtick inline code tokens
  for (const m of combined.matchAll(/`([^`\n]{3,60})`/g)) {
    const inner = m[1]?.trim();
    if (!inner) continue;
    if (!inner.includes(" ")) {
      addTerm(inner, 4);
    } else {
      for (const token of inner.split(/\s+/)) {
        if (/^[A-Za-z_][A-Za-z0-9_.-]{3,}$/.test(token)) {
          addTerm(token, 2);
        }
      }
    }
  }

  // 3. CamelCase / PascalCase / snake_case identifiers and Error names
  for (const m of combined.matchAll(/\b(?:[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+|[a-z]+(?:[A-Z][a-z0-9]+)+|[a-z0-9]+_[a-z0-9_]+)\b/g)) {
    addTerm(m[0], 3);
  }

  return Array.from(ranked.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([term]) => term);
}

/**
 * Cheap 1-2 second pre-search on the isolated git snapshot to seed the ACP agent
 * and give immediate candidate feedback in the Side Panel.
 */
export async function runPresearch(
  snapshotPath: string,
  issue: IssueSnapshot,
): Promise<PresearchResult> {
  const terms = extractSearchTerms(issue);

  const [topLevelEntries, readmeExcerpt] = await Promise.all([
    readTopLevelEntries(snapshotPath),
    readReadmeExcerpt(snapshotPath),
  ]);

  const fileMatches = new Map<string, Set<string>>();

  await Promise.all(
    terms.map(async (term) => {
      try {
        const { stdout } = await execFileAsync(
          "git",
          [
            "-c",
            "core.fsmonitor=false",
            "-C",
            snapshotPath,
            "grep",
            "-l",
            "-F",
            "-I",
            "--max-count=1",
            "--",
            term,
          ],
          { timeout: 2000, maxBuffer: 2 * 1024 * 1024 },
        );
        for (const rawLine of stdout.split(/\r?\n/)) {
          const filePath = rawLine.trim();
          if (!filePath) continue;
          const set = fileMatches.get(filePath) ?? new Set<string>();
          set.add(term);
          fileMatches.set(filePath, set);
        }
      } catch {
        // git grep exits 1 when no matches; ignore
      }
    }),
  );

  const candidates: PresearchCandidate[] = Array.from(fileMatches.entries())
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .slice(0, 15)
    .map(([filePath, matched]) => ({
      path: filePath,
      matchedTerms: Array.from(matched),
    }));

  return {
    terms,
    candidates,
    topLevelEntries,
    readmeExcerpt,
  };
}

async function readTopLevelEntries(snapshotPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(snapshotPath, { withFileTypes: true });
    return entries
      .filter((e) => e.name !== ".git")
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort()
      .slice(0, 40);
  } catch {
    return [];
  }
}

async function readReadmeExcerpt(snapshotPath: string): Promise<string | null> {
  const names = ["README.md", "readme.md", "README.MD", "README"];
  for (const name of names) {
    try {
      const text = await fs.readFile(path.join(snapshotPath, name), "utf8");
      const trimmed = text.trim();
      if (trimmed) {
        return trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}\n...[截断]` : trimmed;
      }
    } catch {
      // try next
    }
  }
  return null;
}
