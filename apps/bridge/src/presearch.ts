import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  IssueSnapshot,
  PresearchCandidate,
  PresearchMatchLine,
  PresearchResult,
} from "@issue-advisor/shared";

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
function extractSearchTermsFromText(combined: string): string[] {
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

export function extractSearchTerms(issue: IssueSnapshot): string[] {
  return extractSearchTermsFromText([issue.title, issue.body, ...issue.comments.map(c => c.body)].join("\n"));
}

/**
 * Cheap 1-2 second pre-search on the isolated git snapshot to seed the ACP agent
 * and give immediate candidate feedback in the Side Panel.
 */
export async function runPresearch(
  snapshotPath: string,
  issue: IssueSnapshot,
  cliSupplements?: string[],
): Promise<PresearchResult> {
  const addedTerms = (cliSupplements ?? []).flatMap(extractSearchTermsFromText);
  const terms = [...new Set([...addedTerms, ...extractSearchTerms(issue)])].slice(0, 12);

  const [topLevelEntries, readmeExcerpt] = await Promise.all([
    readTopLevelEntries(snapshotPath),
    readReadmeExcerpt(snapshotPath),
  ]);

  const fileMatches = new Map<
    string,
    { terms: Set<string>; lines: Map<number, string> }
  >();

  // A file mentioned by name need not contain its own path.
  const paths = terms.filter((term) => term.includes("/") && !path.isAbsolute(term) && !term.split("/").includes(".."));
  const namedFiles = new Set<string>();
  if (paths.length) {
    const { stdout } = await execFileAsync("git", [
      "-c", "core.fsmonitor=false", "-C", snapshotPath, "--literal-pathspecs",
      "ls-files", "-z", "--", ...paths,
    ], { timeout: 2500, maxBuffer: 2 * 1024 * 1024 }).catch(() => ({ stdout: "" }));
    for (const file of stdout.split("\0")) {
      if (!paths.includes(file)) continue;
      namedFiles.add(file);
      fileMatches.set(file, { terms: new Set([file]), lines: new Map() });
    }
  }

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
            "-n",
            "-z",
            "-F",
            "-I",
            "--max-count=3",
            "--",
            term,
          ],
          { timeout: 2500, maxBuffer: 2 * 1024 * 1024 },
        );
        for (const rawLine of stdout.split(/\r?\n/)) {
          if (!rawLine) continue;
          const parts = rawLine.split("\0");
          if (parts.length < 3) continue;
          const filePath = parts[0]?.trim();
          const lineNum = Number.parseInt(parts[1] ?? "", 10);
          const snippet = parts.slice(2).join("\0").trim().slice(0, 140);
          if (!filePath) continue;
          let entry = fileMatches.get(filePath);
          if (!entry) {
            entry = { terms: new Set<string>(), lines: new Map<number, string>() };
            fileMatches.set(filePath, entry);
          }
          entry.terms.add(term);
          if (Number.isInteger(lineNum) && lineNum > 0 && snippet && entry.lines.size < 4) {
            if (!entry.lines.has(lineNum)) {
              entry.lines.set(lineNum, snippet);
            }
          }
        }
      } catch {
        // git grep exits 1 when no matches; ignore
      }
    }),
  );

  if (cliSupplements) {
    await Promise.all([...namedFiles].map(async file => {
      const entry = fileMatches.get(file)!;
      if (entry.lines.size) return;
      const prefix = await readSnapshotPrefix(snapshotPath, file);
      for (const [i, line] of (prefix ?? "").split(/\r?\n/).entries()) {
        if (line.trim()) entry.lines.set(i + 1, line.trim().slice(0, 140));
        if (entry.lines.size === 3) break;
      }
    }));
  }

  const candidates: PresearchCandidate[] = Array.from(fileMatches.entries())
    .sort(([pathA, a], [pathB, b]) =>
      Number(namedFiles.has(pathB)) - Number(namedFiles.has(pathA)) ||
      b.terms.size - a.terms.size || pathA.localeCompare(pathB))
    .slice(0, 15)
    .map(([filePath, info]) => {
      const sampleLines: PresearchMatchLine[] = Array.from(info.lines.entries())
        .sort((a, b) => a[0] - b[0])
        .slice(0, 3)
        .map(([line, text]) => ({ line, text }));
      return {
        path: filePath,
        matchedTerms: Array.from(info.terms),
        sampleLines,
      };
    });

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

// Read bounded text from a regular file inside the snapshot. README and named files may be symlinks.
async function readSnapshotPrefix(root: string, file: string): Promise<string | null> {
  try {
    const [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(path.join(root, file))]);
    if (!realFile.startsWith(realRoot + path.sep)) return null;
    if (!(await fs.stat(realFile)).isFile()) return null;
    const handle = await fs.open(realFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(8192);
      const { bytesRead } = await handle.read(buffer);
      const bytes = buffer.subarray(0, bytesRead);
      return bytes.includes(0) ? null : bytes.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function readReadmeExcerpt(snapshotPath: string): Promise<string | null> {
  for (const name of ["README.md", "readme.md", "README.MD", "README"]) {
    const text = (await readSnapshotPrefix(snapshotPath, name))?.trim();
    if (text) return text.length > 2000 ? text.slice(0, 2000) + "\n...[截断]" : text;
  }
  return null;
}
