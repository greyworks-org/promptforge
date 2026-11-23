import { z } from 'zod';

const MAX_ITEM_LENGTH = 360;
const MAX_ITEMS_PER_LIST = 16;
export const MAX_TASK_STATE_CHARS = 6000;

const textSchema = z.string().max(MAX_ITEM_LENGTH);

export const verificationEvidenceSchema = z.object({
  fact: z.string().min(1).max(MAX_ITEM_LENGTH),
  evidence: z.string().min(1).max(MAX_ITEM_LENGTH),
}).strict();
export type VerificationEvidence = z.infer<typeof verificationEvidenceSchema>;

export const taskStateSchema = z.object({
  currentGoal: textSchema,
  verifiedFacts: z.array(textSchema),
  decisionsMade: z.array(textSchema),
  filesChanged: z.array(textSchema),
  failedApproaches: z.array(textSchema),
  currentBlocker: textSchema.nullable(),
  nextStep: textSchema,
  verificationEvidence: z.array(verificationEvidenceSchema),
}).strict();
export type TaskState = z.infer<typeof taskStateSchema>;

export interface VerifiedFactUpdate {
  fact: string;
  evidence: string;
}

export interface TaskStateUpdate {
  currentGoal?: string;
  verifiedFacts?: VerifiedFactUpdate[];
  decisionsMade?: string[];
  filesChanged?: string[];
  failedApproaches?: string[];
  currentBlocker?: string | null;
  nextStep?: string;
  verificationEvidence?: VerificationEvidence[];
}

function clean(value: string | null | undefined, max = MAX_ITEM_LENGTH): string {
  return (value ?? '').trim().slice(0, max);
}

function unique(items: string[]): string[] {
  return [...new Set(items.map((item) => clean(item)).filter((item) => item.length > 0))];
}

function uniqueEvidence(items: VerificationEvidence[]): VerificationEvidence[] {
  const seen = new Set<string>();
  const result: VerificationEvidence[] = [];
  for (const item of items) {
    const fact = clean(item.fact);
    const evidence = clean(item.evidence);
    if (fact === '' || evidence === '') continue;
    const key = `${fact}\u0000${evidence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ fact, evidence });
  }
  return result;
}

function lastItems(items: string[]): string[] {
  return items.slice(-MAX_ITEMS_PER_LIST);
}

function removeOldest(state: TaskState, field: 'failedApproaches' | 'filesChanged' | 'decisionsMade' | 'verificationEvidence' | 'verifiedFacts'): TaskState {
  if (state[field].length === 0) return state;
  const next = { ...state, [field]: state[field].slice(1) } as TaskState;
  if (field === 'verificationEvidence') {
    const factsWithEvidence = new Set(next.verificationEvidence.map((item) => item.fact));
    next.verifiedFacts = next.verifiedFacts.filter((fact) => factsWithEvidence.has(fact));
  }
  if (field === 'verifiedFacts') {
    next.verificationEvidence = next.verificationEvidence.filter((item) => next.verifiedFacts.includes(item.fact));
  }
  return next;
}

function bounded(state: TaskState): TaskState {
  let result: TaskState = {
    currentGoal: clean(state.currentGoal),
    verifiedFacts: lastItems(unique(state.verifiedFacts)),
    decisionsMade: lastItems(unique(state.decisionsMade)),
    filesChanged: lastItems(unique(state.filesChanged)),
    failedApproaches: lastItems(unique(state.failedApproaches)),
    currentBlocker: state.currentBlocker === null ? null : clean(state.currentBlocker),
    nextStep: clean(state.nextStep),
    verificationEvidence: uniqueEvidence(state.verificationEvidence).slice(-MAX_ITEMS_PER_LIST),
  };

  const factsWithEvidence = new Set(result.verificationEvidence.map((item) => item.fact));
  result.verifiedFacts = result.verifiedFacts.filter((fact) => factsWithEvidence.has(fact));
  result.verificationEvidence = result.verificationEvidence.filter((item) => result.verifiedFacts.includes(item.fact));

  const pruneOrder: Array<'failedApproaches' | 'filesChanged' | 'decisionsMade' | 'verificationEvidence' | 'verifiedFacts'> = [
    'failedApproaches', 'filesChanged', 'decisionsMade', 'verificationEvidence', 'verifiedFacts',
  ];
  let index = 0;
  while (JSON.stringify(result).length > MAX_TASK_STATE_CHARS && index < pruneOrder.length) {
    const field = pruneOrder[index];
    if (result[field].length === 0) {
      index += 1;
      continue;
    }
    result = removeOldest(result, field);
  }
  return result;
}

export function createTaskState(input: Partial<TaskState> = {}): TaskState {
  return bounded({
    currentGoal: input.currentGoal ?? '',
    verifiedFacts: input.verifiedFacts ?? [],
    decisionsMade: input.decisionsMade ?? [],
    filesChanged: input.filesChanged ?? [],
    failedApproaches: input.failedApproaches ?? [],
    currentBlocker: input.currentBlocker ?? null,
    nextStep: input.nextStep ?? '',
    verificationEvidence: input.verificationEvidence ?? [],
  });
}

/** Merge deterministic progress into the bounded state. Verified facts require evidence in the same update. */
export function updateTaskState(current: TaskState | undefined, update: TaskStateUpdate): TaskState {
  const base = createTaskState(current);
  const next: TaskState = {
    ...base,
    verifiedFacts: [...base.verifiedFacts],
    decisionsMade: [...base.decisionsMade],
    filesChanged: [...base.filesChanged],
    failedApproaches: [...base.failedApproaches],
    verificationEvidence: [...base.verificationEvidence],
  };

  if (update.currentGoal !== undefined) next.currentGoal = clean(update.currentGoal);
  if (update.decisionsMade !== undefined) next.decisionsMade = [...next.decisionsMade, ...update.decisionsMade];
  if (update.filesChanged !== undefined) next.filesChanged = [...next.filesChanged, ...update.filesChanged];
  if (update.failedApproaches !== undefined) next.failedApproaches = [...next.failedApproaches, ...update.failedApproaches];
  if (update.currentBlocker !== undefined) next.currentBlocker = update.currentBlocker === null ? null : clean(update.currentBlocker);
  if (update.nextStep !== undefined) next.nextStep = clean(update.nextStep);
  if (update.verificationEvidence !== undefined) next.verificationEvidence = [...next.verificationEvidence, ...update.verificationEvidence];
  if (update.verifiedFacts !== undefined) {
    for (const item of update.verifiedFacts) {
      const fact = clean(item.fact);
      const evidence = clean(item.evidence);
      if (fact === '' || evidence === '') throw new Error('Verified facts require actual verification evidence.');
      next.verifiedFacts.push(fact);
      next.verificationEvidence.push({ fact, evidence });
    }
  }

  return bounded(next);
}

/** Convert structured execution events into state updates without an LLM call. */
export function taskStateUpdateFromEvent(input: {
  kind: string;
  content: string;
  metadata: Record<string, string>;
}): TaskStateUpdate {
  const content = clean(input.content);
  if (input.kind === 'runtime_failure' && content !== '') {
    return { failedApproaches: [content], currentBlocker: content, nextStep: 'Resolve the blocker, then resume from compact task state.' };
  }
  if (input.kind === 'runtime_fallback') {
    const primary = clean(input.metadata.primary_model);
    const fallback = clean(input.metadata.fallback_model);
    const finalModel = clean(input.metadata.final_model) || fallback;
    const reason = clean(input.metadata.failure_reason) || 'runtime failure';
    if (primary === '' || fallback === '') return {};
    return {
      decisionsMade: [`Fallback used: ${primary} → ${fallback} (${reason}).`],
      currentBlocker: null,
      nextStep: `Continue and verify with ${finalModel}.`,
    };
  }
  if (input.kind !== 'tool_observation' || content === '') return {};

  let verifiedItems: unknown;
  try { verifiedItems = JSON.parse(input.metadata.verified_items ?? '[]'); } catch { verifiedItems = []; }
  if (!Array.isArray(verifiedItems)) return {};
  const verifiedFacts = verifiedItems
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((fact) => ({ fact, evidence: content }));
  return verifiedFacts.length > 0 ? { verifiedFacts, nextStep: 'Continue from the remaining unresolved task state.' } : {};
}

export function taskStateSize(state: TaskState): number {
  return JSON.stringify(state).length;
}

export function renderTaskState(state: TaskState): string[] {
  const list = (label: string, items: string[]): string[] => [
    `${label}:`,
    ...(items.length > 0 ? items.map((item) => `- ${item}`) : ['- None recorded.']),
  ];
  return [
    '## Compact task state',
    `Current goal: ${state.currentGoal || 'Not recorded.'}`,
    ...list('Verified facts', state.verifiedFacts),
    ...list('Decisions', state.decisionsMade),
    ...list('Relevant changed files', state.filesChanged),
    ...list('Failed approaches', state.failedApproaches),
    `Current blocker: ${state.currentBlocker ?? 'None recorded.'}`,
    `Next step: ${state.nextStep || 'Not recorded.'}`,
    'Verification evidence:',
    ...(state.verificationEvidence.length > 0
      ? state.verificationEvidence.map((item) => `- ${item.fact}: ${item.evidence}`)
      : ['- None recorded.']),
  ];
}
