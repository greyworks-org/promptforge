import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { runMigrations } from '../db/migrate';
import { createBetterSqliteRunner } from '../db/betterSqliteRunner';
import { createExecutionSessionsRepository } from '../db/repos/executionSessions';
import type { QueryRunner } from '../db/runner';
import { MODEL_CATALOG } from '../models/catalog';
import { classifyTask } from './classify';
import { recommendExecutionPlan, selectPreExecutionModel } from './route';
import { performanceOutcomeMetadata, type HistoricalExecutionOutcome } from './performance';
import { listModelPerformanceHistory } from '../services/performanceHistory';
import { setDbForTests } from '../sessions/executionSessionService';
import { emptyRuntimeBinding, emptySessionState } from '../sessions/types';

const projectId = 'project-performance-verification';
const instruction = 'Fix the checkout bug and add tests.';

let runner: QueryRunner;

function outcome(modelId: string, taskType: HistoricalExecutionOutcome['taskType'], success: boolean, index: number): HistoricalExecutionOutcome {
  return {
    modelId,
    taskType,
    complexity: 'medium',
    success,
    verificationSuccess: success,
    fallbackUsed: false,
    latencyMs: 1000,
    failureCode: success ? null : 'PROVIDER_UNAVAILABLE',
    recordedAt: `2026-08-${String(20 - index).padStart(2, '0')}T00:00:00.000Z`,
  };
}

async function addControlledOutcome(row: HistoricalExecutionOutcome, index: number): Promise<void> {
  const sessions = createExecutionSessionsRepository(runner);
  const sessionId = `controlled-performance-${index}`;
  await sessions.create({
    id: sessionId,
    projectId,
    runtime: 'opencode',
    binding: { ...emptyRuntimeBinding(), modelId: row.modelId },
    userInstruction: '',
    state: emptySessionState(),
    status: row.success ? 'completed' : 'failed',
  });
  await sessions.appendEvent({
    id: `${sessionId}-outcome`,
    projectId,
    sessionId,
    kind: 'performance_outcome',
    runtime: 'opencode',
    content: 'Controlled development performance outcome.',
    metadata: performanceOutcomeMetadata(row),
  });
}

beforeEach(async () => {
  runner = createBetterSqliteRunner(new BetterSqlite3(':memory:'));
  await runMigrations(runner);
  await runner.execute(
    `INSERT INTO projects (id, name, repo_path, settings_json, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)`,
    [projectId, 'Performance verification', '/tmp/performance-verification', '2026-08-26', '2026-08-26'],
  );
  setDbForTests(runner);
});

afterEach(async () => {
  setDbForTests(null);
  await runner.close();
});

describe('stored performance history affects the next bounded route', () => {
  it('records controlled outcomes, promotes an approved model, and preserves insufficient history/manual override rules', async () => {
    const rows = [
      ...Array.from({ length: 5 }, (_, index) => outcome('luna-5.6-high', 'bug_fix', false, index)),
      ...Array.from({ length: 5 }, (_, index) => outcome('qwen-3.8-max', 'bug_fix', true, index + 5)),
    ];
    for (const [index, row] of rows.entries()) await addControlledOutcome(row, index);

    const stored = await listModelPerformanceHistory(projectId);
    expect(stored).toHaveLength(10);
    expect(stored.every((row) => row.modelId && row.taskType && row.recordedAt)).toBe(true);
    expect(stored.every((row) => !JSON.stringify(row).includes(instruction))).toBe(true);

    const classification = classifyTask(instruction);
    const recommendation = recommendExecutionPlan(instruction, MODEL_CATALOG.map((model) => model.id)).recommendation;
    expect(recommendation?.primaryModel).toBe('luna-5.6-high');
    const selected = selectPreExecutionModel({
      explicit: null,
      recommendation,
      classification,
      availability: [],
      configuredModelIds: MODEL_CATALOG.map((model) => model.id),
      historicalOutcomes: stored,
    });
    expect(selected?.modelId).toBe('qwen-3.8-max');
    expect(selected?.metadata.candidateModels).toEqual([
      'luna-5.6-high', 'qwen-3.8-max', 'deepseek-v4-flash', 'gemini-3.1-pro-preview',
    ]);
    expect(selected?.metadata.historyAdjusted).toBe(true);
    expect(selected?.metadata.historyReason).toContain('5 recent bug_fix tasks');

    const unrelated = selectPreExecutionModel({
      explicit: null,
      recommendation,
      classification: classifyTask('Build a frontend landing page'),
      availability: [],
      configuredModelIds: MODEL_CATALOG.map((model) => model.id),
      historicalOutcomes: stored,
    });
    expect(unrelated?.modelId).toBe('luna-5.6-high');
    expect(unrelated?.metadata.historyAdjusted).toBe(false);

    const manual = selectPreExecutionModel({
      explicit: { modelId: 'luna-5.6-high' },
      recommendation,
      classification,
      availability: [],
      configuredModelIds: MODEL_CATALOG.map((model) => model.id),
      historicalOutcomes: stored,
    });
    expect(manual?.modelId).toBe('luna-5.6-high');
    expect(manual?.source).toBe('explicit');
  });
});
