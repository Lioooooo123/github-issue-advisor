import type {
  AnalysisResult,
  AnalysisStep,
  IssueSnapshot,
  OpenQuestion,
  RemovedStep,
  RepoContext,
} from "./types.js";

/**
 * Deterministic diff normalizer between previous and next AnalysisResult.
 *
 * Rules (designed to eliminate wording-churn noise):
 * 1. For initial run (previous === null): assign clean canonical IDs, clear change metadata.
 * 2. For follow-up run:
 *    - If a step carries an existing ID and `change === "unchanged"`, ALWAYS reuse the
 *      exact previous `text` (and preserve `codeRefs` if empty) so minor model paraphrasing
 *      never creates false diff noise.
 *    - If a step carries an existing ID and `change === "modified"`, attach `previousText`
 *      for expandable before/after inspection, and ensure a non-empty `reason`.
 *    - If a step's ID did not exist in `previous`, force `change = "added"` and allocate
 *      a fresh deterministic ID (`step-N`) so the model cannot recycle old IDs.
 *    - Any previous step ID missing from the new `steps` list and missing from `removedSteps`
 *      is automatically appended to `removedSteps`.
 */
export function normalizeAndVerifyDiff(
  previous: AnalysisResult | null,
  next: AnalysisResult,
  supplement: string | null,
): AnalysisResult {
  if (!previous) {
    const steps: AnalysisStep[] = next.steps.map((step, idx) => ({
      id: `step-${idx + 1}`,
      text: step.text.trim(),
      codeRefs: step.codeRefs ?? [],
      reason: null,
      previousText: null,
    }));

    const openQuestions: OpenQuestion[] = next.openQuestions.map((q, idx) => ({
      id: `q-${idx + 1}`,
      question: q.question.trim(),
      whyItMatters: q.whyItMatters.trim(),
      status: q.status === "resolved" ? "resolved" : "open",
      resolvedBy: q.status === "resolved" ? (q.resolvedBy ?? null) : null,
    }));

    return {
      ...next,
      summary: next.summary.trim(),
      steps,
      removedSteps: [],
      openQuestions,
      changeNote: null,
    };
  }

  const prevStepMap = new Map<string, AnalysisStep>();
  let maxStepNum = 0;
  for (const s of previous.steps) {
    prevStepMap.set(s.id, s);
    const m = s.id.match(/^step-(\d+)$/);
    if (m?.[1]) {
      maxStepNum = Math.max(maxStepNum, Number.parseInt(m[1], 10));
    }
  }
  for (const r of previous.removedSteps ?? []) {
    const m = r.id.match(/^step-(\d+)$/);
    if (m?.[1]) {
      maxStepNum = Math.max(maxStepNum, Number.parseInt(m[1], 10));
    }
  }

  const seenPrevStepIds = new Set<string>();
  const usedNewStepIds = new Set<string>();
  const normalizedSteps: AnalysisStep[] = [];

  for (const rawStep of next.steps) {
    const prev = prevStepMap.get(rawStep.id);

    if (prev && !seenPrevStepIds.has(prev.id)) {
      seenPrevStepIds.add(prev.id);
      usedNewStepIds.add(prev.id);

      const declaredChange = rawStep.change ?? "unchanged";
      if (declaredChange === "unchanged") {
        // Trust the flag and preserve exact previous wording to prevent churn noise.
        normalizedSteps.push({
          id: prev.id,
          text: prev.text,
          codeRefs: rawStep.codeRefs.length > 0 ? rawStep.codeRefs : prev.codeRefs,
          change: "unchanged",
          previousText: null,
          reason: null,
        });
      } else {
        const nextText = rawStep.text.trim();
        const isActuallyIdentical = nextText === prev.text.trim();
        normalizedSteps.push({
          id: prev.id,
          text: nextText,
          codeRefs: rawStep.codeRefs,
          change: isActuallyIdentical ? "unchanged" : "modified",
          previousText: isActuallyIdentical ? null : prev.text,
          reason: isActuallyIdentical
            ? null
            : rawStep.reason?.trim() || (supplement ? `根据补充背景「${supplement}」调整` : "根据补充背景调整"),
        });
      }
    } else {
      // Unseen ID or duplicate ID -> allocate a brand new deterministic ID and mark as added.
      let allocatedId: string;
      do {
        maxStepNum++;
        allocatedId = `step-${maxStepNum}`;
      } while (usedNewStepIds.has(allocatedId) || prevStepMap.has(allocatedId));
      usedNewStepIds.add(allocatedId);

      normalizedSteps.push({
        id: allocatedId,
        text: rawStep.text.trim(),
        codeRefs: rawStep.codeRefs,
        change: "added",
        previousText: null,
        reason:
          rawStep.reason?.trim() ||
          (supplement ? `根据补充背景「${supplement}」新增` : "根据补充背景新增"),
      });
    }
  }

  // Reconcile removed steps: keep explicitly reported ones that existed previously,
  // and backfill any missing previous step IDs automatically.
  const removedMap = new Map<string, RemovedStep>();
  for (const rem of next.removedSteps ?? []) {
    const prev = prevStepMap.get(rem.id);
    if (prev && !seenPrevStepIds.has(prev.id) && !removedMap.has(prev.id)) {
      removedMap.set(prev.id, {
        id: prev.id,
        text: prev.text,
        reason:
          rem.reason?.trim() ||
          (supplement ? `因补充背景「${supplement}」不再需要` : "因补充背景移除"),
      });
    }
  }

  for (const prev of previous.steps) {
    if (!seenPrevStepIds.has(prev.id) && !removedMap.has(prev.id)) {
      removedMap.set(prev.id, {
        id: prev.id,
        text: prev.text,
        reason: supplement
          ? `因补充背景「${supplement}」已从方案中移除`
          : "已从更新后的方案中移除",
      });
    }
  }

  // Normalize open questions, preserving previous IDs when matched.
  const prevQuestionMap = new Map<string, OpenQuestion>();
  let maxQNum = 0;
  for (const q of previous.openQuestions) {
    prevQuestionMap.set(q.id, q);
    const m = q.id.match(/^q-(\d+)$/);
    if (m?.[1]) {
      maxQNum = Math.max(maxQNum, Number.parseInt(m[1], 10));
    }
  }

  const seenQIds = new Set<string>();
  const normalizedQuestions: OpenQuestion[] = [];
  for (const rawQ of next.openQuestions) {
    const prevQ = prevQuestionMap.get(rawQ.id);
    let qId: string;
    if (prevQ && !seenQIds.has(prevQ.id)) {
      qId = prevQ.id;
      seenQIds.add(qId);
    } else {
      do {
        maxQNum++;
        qId = `q-${maxQNum}`;
      } while (seenQIds.has(qId) || prevQuestionMap.has(qId));
      seenQIds.add(qId);
    }

    normalizedQuestions.push({
      id: qId,
      question: rawQ.question.trim(),
      whyItMatters: rawQ.whyItMatters.trim() || prevQ?.whyItMatters || "",
      status: rawQ.status === "resolved" ? "resolved" : "open",
      resolvedBy:
        rawQ.status === "resolved"
          ? rawQ.resolvedBy?.trim() || (supplement ? `已由补充背景「${supplement}」澄清` : "已由补充背景澄清")
          : null,
    });
  }

  // Preserve previously resolved questions even if the model omits them in later rounds (M9)
  for (const prevQ of previous.openQuestions) {
    if (prevQ.status === "resolved" && !seenQIds.has(prevQ.id)) {
      normalizedQuestions.push({ ...prevQ });
      seenQIds.add(prevQ.id);
    }
  }

  const changeNote =
    next.changeNote?.trim() ||
    (supplement ? `已结合补充背景「${supplement}」更新处理建议。` : "已更新处理建议。");

  return {
    ...next,
    summary: next.summary.trim(),
    steps: normalizedSteps,
    removedSteps: Array.from(removedMap.values()),
    openQuestions: normalizedQuestions,
    changeNote,
  };
}

export function formatAnalysisAsMarkdown(
  issue: IssueSnapshot,
  result: AnalysisResult,
  repoContext: RepoContext,
  version: number,
  supplements: string[],
): string {
  const lines: string[] = [];
  lines.push(`## Issue 处理建议（v${version}）`);
  lines.push("");
  lines.push(`- **Issue**: [${issue.title}](${issue.url}) (\`${issue.key}\`)`);
  if (repoContext.mode !== "issue_only" && repoContext.commitShort) {
    lines.push(
      `- **代码快照**: \`${repoContext.branch ?? "HEAD"}@${repoContext.commitShort}\` (${repoContext.mode === "local_snapshot" ? "本地快照" : "缓存浅克隆"})`,
    );
  } else {
    lines.push(`- **代码上下文**: 仅基于 Issue 内容`);
  }
  if (supplements.length > 0) {
    lines.push(`- **已补充背景**: ${supplements.map((s, i) => `(${i + 1}) ${s}`).join("；")}`);
  }
  lines.push("");

  if (result.changeNote) {
    lines.push(`> **本次调整**: ${result.changeNote}`);
    lines.push("");
  }

  lines.push("### 问题摘要");
  lines.push(result.summary);
  lines.push("");

  lines.push("### 建议处理步骤");
  result.steps.forEach((step, idx) => {
    const badge =
      step.change === "added"
        ? " `[新增]`"
        : step.change === "modified"
          ? " `[已调整]`"
          : "";
    const refs =
      step.codeRefs.length > 0
        ? " " +
          step.codeRefs
            .map((ref) => {
              const label = ref.line ? `${ref.path}:${ref.line}` : ref.path;
              return ref.githubUrl && ref.verified !== false
                ? `[\`${label}\`](${ref.githubUrl})`
                : `\`${label}\``;
            })
            .join(", ")
        : "";
    lines.push(`${idx + 1}. ${step.text}${badge}${refs}`);
    if (step.reason && (step.change === "added" || step.change === "modified")) {
      lines.push(`   - 原因：${step.reason}`);
    }
  });

  if (result.removedSteps.length > 0) {
    lines.push("");
    lines.push("#### 已移除步骤");
    for (const rem of result.removedSteps) {
      lines.push(`- ~~${rem.text}~~（${rem.reason}）`);
    }
  }

  const openQs = result.openQuestions.filter((q) => q.status === "open");
  const resolvedQs = result.openQuestions.filter((q) => q.status === "resolved");

  lines.push("");
  lines.push("### 待澄清信息");
  if (openQs.length === 0) {
    lines.push("- 暂无待澄清项。");
  } else {
    for (const q of openQs) {
      lines.push(`- **${q.question}**${q.whyItMatters ? ` — ${q.whyItMatters}` : ""}`);
    }
  }

  if (resolvedQs.length > 0) {
    lines.push("");
    lines.push("#### 已澄清");
    for (const q of resolvedQs) {
      lines.push(`- ~~${q.question}~~（${q.resolvedBy ?? "已由补充背景澄清"}）`);
    }
  }

  if (result.referencedFiles.length > 0) {
    lines.push("");
    lines.push("### 参考代码文件");
    for (const f of result.referencedFiles) {
      const link = f.githubUrl && f.verified !== false ? `[\`${f.path}\`](${f.githubUrl})` : `\`${f.path}\``;
      lines.push(`- ${link}${f.note ? `：${f.note}` : ""}`);
    }
  }

  return lines.join("\n");
}

/**
 * Generates an actionable, scope-bounded implementation brief ready to paste into a
 * local Coding Agent (Claude Code / Codex / Devin / Cursor / T3 Code).
 */
export function formatCodingAgentPrompt(
  issue: IssueSnapshot,
  result: AnalysisResult,
  repoContext: RepoContext,
  supplements: string[],
): string {
  const lines: string[] = [];
  lines.push(`请协助修复 GitHub Issue \`${issue.key}\`：${issue.title}`);
  lines.push(`Issue 链接：${issue.url}`);
  if (repoContext.mode !== "issue_only" && repoContext.commitShort) {
    lines.push(
      `参考基线：\`${repoContext.branch ?? "HEAD"}@${repoContext.commitShort}\``,
    );
  }
  lines.push("");
  if (result.untrustedWarning) {
    lines.push(result.untrustedWarning, "");
  }
  lines.push("## 分析摘要与待验证的判断");
  lines.push(result.summary);

  if (supplements.length > 0) {
    lines.push("");
    lines.push("## 开发者确认的约束与范围");
    supplements.forEach((s, idx) => {
      lines.push(`${idx + 1}. ${s}`);
    });
  }

  lines.push("");
  lines.push("## 建议改动步骤");
  result.steps.forEach((step, idx) => {
    const refs = step.codeRefs
      .filter((r) => r.verified === true)
      .map((r) => (r.line ? `\`${r.path}:${r.line}\`` : `\`${r.path}\``))
      .join(", ");
    lines.push(`${idx + 1}. ${step.text}${refs ? `（参考：${refs}）` : ""}`);
  });

  if (result.removedSteps.length > 0) {
    lines.push("");
    lines.push("## 明确不做（超出本次范围）");
    for (const rem of result.removedSteps) {
      lines.push(`- 不做：${rem.text}${rem.reason ? `（${rem.reason}）` : ""}`);
    }
  }

  const openQs = result.openQuestions.filter((q) => q.status === "open");
  if (openQs.length > 0) {
    lines.push("");
    lines.push("## 仍待确认项（动手前如遇歧义请先确认）");
    for (const q of openQs) {
      lines.push(`- ${q.question}`);
    }
  }

  lines.push("");
  lines.push("请先写复现/回归测试，再做最小改动并跑通相关单测与类型检查。");
  return lines.join("\n");
}

/**
 * Generates a concise, polite GitHub Issue comment asking only the remaining
 * unresolved clarification questions.
 */
export function formatClarificationComment(
  issue: IssueSnapshot,
  result: AnalysisResult,
): string {
  const openQs = result.openQuestions.filter((q) => q.status === "open");
  if (openQs.length === 0) {
    return `感谢反馈 #${issue.number}！当前信息已较充分，我们会按现有上下文继续推进排查与修复。`;
  }

  const lines: string[] = [];
  lines.push(`感谢反馈 #${issue.number}！为了给出更精准的修复方案，有 ${openQs.length} 个细节想先确认一下：`);
  lines.push("");
  openQs.forEach((q, idx) => {
    lines.push(`${idx + 1}. **${q.question}**`);
    if (q.whyItMatters) {
      lines.push(`   - 背景：${q.whyItMatters}`);
    }
  });
  lines.push("");
  lines.push("方便补充一下上述信息吗？确认后我们可以立即推进修复。");
  return lines.join("\n");
}
