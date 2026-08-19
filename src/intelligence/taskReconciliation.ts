import type { SemanticSnapshot } from '../db/repos/projectMemory';
import type { TaskSpec } from '../schemas/taskspec';
import type { GitSnapshot } from '../services/gitState';
import { commitsAfterObservedHead, taskVocabulary, tokenize } from '../handoff/wipReconciliation';

export interface RepositoryTaskReconciliation {
  implementationPresent: boolean;
  evidence: string[];
}

function matchesTask(task: TaskSpec, statement: string, minimumShared: number): boolean {
  const taskTokens = taskVocabulary(task);
  const evidenceTokens = new Set(tokenize(statement));
  if (evidenceTokens.size === 0) return false;
  let shared = 0;
  for (const token of evidenceTokens) {
    if (taskTokens.has(token)) shared += 1;
  }
  return shared >= minimumShared
    && (shared / evidenceTokens.size >= 0.35 || shared / Math.max(taskTokens.size, 1) >= 0.2);
}

const IMPLEMENTATION_COMMIT = /^(?:feat|fix|perf)(?:\([^)]*\))?[!:]\s|\b(?:implement|implemented|add|added|render|rendered|show|display|persist|support)(?:s|ed|ing)?\b/i;
const NON_IMPLEMENTATION_COMMIT = /^(?:docs?|test|chore)(?:\([^)]*\))?[!:]\s/i;

function isCurrentSemanticSnapshot(
  snapshot: SemanticSnapshot | null | undefined,
  projectId: string,
  task: TaskSpec,
  git: GitSnapshot,
): snapshot is SemanticSnapshot {
  return snapshot !== null
    && snapshot !== undefined
    && snapshot.project_id === projectId
    && snapshot.current_task_id === task.task_id
    && snapshot.head_commit !== null
    && snapshot.head_commit === (git.head?.hash ?? null);
}

/**
 * Detect implementation evidence without claiming completion. A matching
 * current semantic observation or commit newer than the task/session baseline
 * proves only that implementation is present; PromptForge verification still
 * decides whether the task is complete.
 */
export function reconcileRepositoryTask(
  projectId: string,
  task: TaskSpec,
  git: GitSnapshot,
  observedHead: string | null,
  semanticSnapshot?: SemanticSnapshot | null,
): RepositoryTaskReconciliation {
  const evidence: string[] = [];
  for (const commit of commitsAfterObservedHead(git, observedHead)) {
    if (IMPLEMENTATION_COMMIT.test(commit.subject)
      && !NON_IMPLEMENTATION_COMMIT.test(commit.subject)
      && matchesTask(task, commit.subject, 3)) {
      evidence.push(`commit ${commit.hash.slice(0, 12)}: ${commit.subject}`);
    }
  }
  if (isCurrentSemanticSnapshot(semanticSnapshot, projectId, task, git)) {
    for (const statement of semanticSnapshot.observed_completed) {
      if (matchesTask(task, statement, 2)) {
        evidence.push(`current repository observation at ${semanticSnapshot.head_commit}: ${statement}`);
      }
    }
  }
  return { implementationPresent: evidence.length > 0, evidence: [...new Set(evidence)].slice(0, 8) };
}
