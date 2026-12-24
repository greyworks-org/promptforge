import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { createBetterSqliteRunner } from '../db/betterSqliteRunner';
import { runMigrations } from '../db/migrate';
import type { QueryRunner } from '../db/runner';
import type { MemoryRecord } from '../db/repos/projectMemory';
import type { TaskSpec } from '../schemas/taskspec';
import { emptyRuntimeBinding } from './types';
import { setDbForTests as setProjectDb } from '../services/projectsService';
import { setDbForTests as setHistoryDb, recordCompilation } from '../services/historyService';
import { setDbForTests as setMemoryDb, updateMemory } from '../services/memoryService';
import * as gitStateService from '../services/gitState';
import {
  appendSessionEvent,
  deriveExecutionSessionControls,
  executeSessionWithApprovedFallback,
  ensureExecutionSession,
  finishExecutionSession,
  getExecutionSession,
  launchExecutionSessionThroughOpenCode,
  listSessionEvents,
  listExecutionSessions,
  isExecutionSessionHeadStale,
  reconcileProjectSessions,
  renderSessionContinuation,
  renderSessionTask,
  saveSessionCheckpoint,
  selectOpenCodeModel,
  switchSessionModel,
  startExecutionSession,
  switchSessionRuntime,
  updateSessionInstruction,
  setDbForTests,
} from './executionSessionService';
import * as runtimeService from '../services/runtimeService';
import { getOpenCodeModelDiscovery } from '../services/opencodeModels';

vi.mock('../services/opencodeModels', () => ({ getOpenCodeModelDiscovery: vi.fn() }));

let runner: QueryRunner;

const task: TaskSpec = {
  schema_version: '1.1.0',
  task_id: 'TASK-2026-1001',
  project_id: 'project-session',
  task_type: 'feature',
  execution_mode: 'standard',
  target_model: 'deepseek-v4-pro',
  agent_runtime: 'claude-code',
  execution_profile: 'deepseek-v4-pro-claude-code',
  objective: 'Persist the execution session across a restart.',
  current_state: [],
  relevant_context: [],
  assumptions: [],
  blocking_questions: [],
  scope: ['Persist session state'],
  out_of_scope: [],
  requirements: { functional: [], frontend: [], backend: [], data: [], security: [], accessibility: [], performance: [] },
  edge_cases: [],
  acceptance_criteria: ['The session survives a restart.'],
  execution_plan: [],
  test_plan: [],
  stop_conditions: [],
  final_report: [],
  risk_level: 'low',
};

const memory: MemoryRecord = {
  projectId: 'project-session',
  stack: ['TypeScript'],
  currentPhase: 'session core',
  lastValidatedTaskId: null,
  currentTaskId: 'comp-1',
  nextTask: null,
  decisions: [{ text: 'Keep runtime state provider-neutral.', at: '2026-08-11T00:00:00Z' }],
  blockers: [],
  relevantFiles: ['src/sessions'],
  lastTest: null,
  baseCommit: 'abc123',
  semanticContext: null,
  updatedAt: '2026-08-11T00:00:00Z',
};

const git = {
  isRepo: true,
  head: { hash: 'def456', subject: 'session work', committedAt: '2026-08-11T00:00:00Z' },
  uncommitted: { staged: [], unstaged: [], untracked: [], diffStat: '' },
  branch: 'main',
};

beforeEach(async () => {
  runner = createBetterSqliteRunner(new BetterSqlite3(':memory:'));
  await runMigrations(runner);
  await runner.execute(
    `INSERT INTO projects (id, name, repo_path, settings_json, created_at, updated_at) VALUES (?,?,?,'{}',?,?)`,
    ['project-session', 'Session project', '/tmp/session-project', 'now', 'now'],
  );
  await runner.execute(
    `INSERT INTO projects (id, name, repo_path, settings_json, created_at, updated_at) VALUES (?,?,?,'{}',?,?)`,
    ['project-other', 'Other project', '/tmp/other-project', 'now', 'now'],
  );
  await runner.execute(
    `INSERT INTO projects (id, name, repo_path, settings_json, created_at, updated_at) VALUES (?,?,?,'{}',?,?)`,
    ['project-promptforge', 'PromptForge', '/Users/utku/Desktop/PromptForge', 'now', 'now'],
  );
  await runner.execute(
    `INSERT INTO projects (id, name, repo_path, settings_json, created_at, updated_at) VALUES (?,?,?,'{}',?,?)`,
    ['project-offerpath', 'Offerpath', '/Users/utku/projects/offerpath', 'now', 'now'],
  );
  setDbForTests(runner);
  setProjectDb(runner);
  setHistoryDb(runner);
  setMemoryDb(runner);
  vi.spyOn(runtimeService, 'validateRuntimeProject').mockResolvedValue('/tmp/session-project');
  vi.mocked(getOpenCodeModelDiscovery).mockImplementation(async (_projectId, selectedModelRef) => ({
    runtime: 'opencode',
    models: selectedModelRef ? [{
      runtime: 'opencode', providerId: selectedModelRef.split('/')[0], modelId: selectedModelRef.split('/').slice(1).join('/'),
      modelRef: selectedModelRef, displayName: selectedModelRef, available: true, configured: true, availability: 'available',
    }] : [],
    source: 'opencode-cli', warning: null,
  }));
});

afterEach(async () => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  setDbForTests(null);
  setProjectDb(null);
  setHistoryDb(null);
  setMemoryDb(null);
  await runner.close();
});

describe('execution session continuity', () => {
  it('persists approved runtime fallback metadata, final model, and task state', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'codex', task, memory, git,
      binding: {
        ...emptyRuntimeBinding(), providerId: 'openai', modelId: 'luna-5.6-high', modelRef: 'openai/luna',
      },
    });
    const result = await executeSessionWithApprovedFallback({
      projectId: 'project-session', sessionId: created.id,
      primary: {
        modelId: 'luna-5.6-high', runtime: 'codex', providerId: 'openai', modelRef: 'openai/luna',
        approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'], gateway: 'direct', executionRef: 'exec-session-1',
      },
      approvedFallbacks: [{
        modelId: 'qwen-3.8-max', runtime: 'qwen-code', providerId: 'qwen', modelRef: 'qwen/qwen-3.8-max',
        approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'], gateway: 'direct', executionRef: 'exec-session-1',
      }],
      execute: async (candidate) => {
        if (candidate.modelId === 'luna-5.6-high') throw new Error('QUOTA_EXHAUSTED');
        return candidate.modelId;
      },
    });

    expect(result).toBe('qwen-3.8-max');
    const session = await getExecutionSession('project-session', created.id);
    expect(session?.runtime).toBe('qwen-code');
    expect(session?.binding).toMatchObject({ providerId: 'qwen', modelId: 'qwen-3.8-max', modelRef: 'qwen/qwen-3.8-max' });
    expect(session?.state.taskState?.decisionsMade).toContain('Fallback used: luna-5.6-high → qwen-3.8-max (quota exhausted).');
    expect(session?.state.taskState?.nextStep).toBe('Continue and verify with qwen-3.8-max.');
    const fallback = (await listSessionEvents('project-session', created.id)).find((event) => event.kind === 'runtime_fallback');
    expect(fallback?.metadata).toMatchObject({
      primary_model: 'luna-5.6-high', fallback_model: 'qwen-3.8-max', failure_code: 'QUOTA_EXHAUSTED',
      failure_reason: 'quota exhausted', gateway: 'direct', execution_ref: 'exec-session-1', final_model: 'qwen-3.8-max',
    });
  });

  it('does not persist a fallback event when the primary execution succeeds', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'codex', task, memory, git,
      binding: { ...emptyRuntimeBinding(), providerId: 'openai', modelId: 'luna-5.6-high', modelRef: 'openai/luna' },
    });
    await expect(executeSessionWithApprovedFallback({
      projectId: 'project-session', sessionId: created.id,
      primary: { modelId: 'luna-5.6-high', runtime: 'codex', approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'], gateway: 'direct', executionRef: 'exec-primary' },
      approvedFallbacks: [{ modelId: 'qwen-3.8-max', runtime: 'qwen-code', approvedModelIds: ['luna-5.6-high', 'qwen-3.8-max'], gateway: 'direct', executionRef: 'exec-primary' }],
      execute: async (candidate) => candidate.modelId,
    })).resolves.toBe('luna-5.6-high');
    expect((await listSessionEvents('project-session', created.id)).some((event) => event.kind === 'runtime_fallback')).toBe(false);
  });

  it('records pre-execution routing evidence on the session start event', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
      preExecutionSelection: {
        routerPrimary: 'luna-5.6-high',
        candidateModels: ['luna-5.6-high', 'qwen-3.8-max'],
        availability: { 'luna-5.6-high': 'quota_exhausted', qwen: 'available' },
        finalModel: 'qwen-3.8-max',
        primarySkipped: true,
        reason: 'Luna 5.6 High skipped: quota unavailable. Qwen 3.8 Max selected.',
      },
    });
    const started = (await listSessionEvents('project-session', created.id))[0];
    expect(started.metadata).toMatchObject({
      router_primary: 'luna-5.6-high',
      final_model: 'qwen-3.8-max',
      primary_skipped: 'true',
    });
    expect(JSON.parse(started.metadata.candidate_models)).toEqual(['luna-5.6-high', 'qwen-3.8-max']);
    expect(JSON.parse(started.metadata.availability)).toEqual({ 'luna-5.6-high': 'quota_exhausted', qwen: 'available' });
  });

  it('exposes safe OpenCode control eligibility from canonical state and events', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
    });
    expect(deriveExecutionSessionControls(created, []).canStart).toBe(true);
    const launch = {
      id: 'event-launch',
      sessionId: created.id,
      projectId: created.projectId,
      kind: 'runtime_launch' as const,
      runtime: 'opencode' as const,
      content: 'OpenCode start requested.',
      metadata: {},
      createdAt: '2026-08-11T00:00:00Z',
    };
    expect(deriveExecutionSessionControls(created, [launch]).canStart).toBe(false);
    expect(deriveExecutionSessionControls({ ...created, status: 'paused' }, [launch]).canResume).toBe(true);
    expect(deriveExecutionSessionControls({ ...created, status: 'external' }, [launch]).canResume).toBe(false);
    expect(deriveExecutionSessionControls({ ...created, status: 'completed' }, [launch]).canCheckpoint).toBe(true);
  });

  it('persists canonical state and transcript across runtime switching', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'claude-code', task, memory, git,
    });
    await appendSessionEvent('project-session', created.id, 'assistant_note', 'Implemented the first safe slice.');
    const switched = await switchSessionRuntime('project-session', created.id, 'codex');

    expect(switched.runtime).toBe('codex');
    expect(switched.state.objective).toBe(task.objective);
    const events = await listSessionEvents('project-session', created.id);
    expect(events.map((event) => event.kind)).toEqual(['started', 'assistant_note', 'runtime_switch']);
    expect(await getExecutionSession('project-session', created.id)).not.toBeNull();
  });

  it('renders the same persisted knowledge for the next runtime without a provider call', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'claude-code', task, memory, git,
    });
    await appendSessionEvent('project-session', created.id, 'checkpoint', 'Typecheck passed.');
    const prompt = await renderSessionContinuation('project-session', created.id);

    expect(prompt).toContain(task.objective);
    expect(prompt).toContain('Typecheck passed.');
    expect(prompt).toContain('AGENTS.md and CLAUDE.md');
  });

  it('supports OpenCode as a runtime without replacing canonical session state', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'claude-code', task, memory, git,
    });
    const switched = await switchSessionRuntime('project-session', created.id, 'opencode');
    const prompt = await renderSessionContinuation('project-session', created.id);

    expect(switched.runtime).toBe('opencode');
    expect(switched.binding.modelId).toBe(task.target_model);
    expect(prompt).toContain('# PromptForge continuation · OpenCode');
    expect(prompt).toContain(task.objective);
  });

  it('persists the selected OpenCode model and forwards its opaque reference on launch', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
    });
    const model = {
      runtime: 'opencode' as const,
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-v4-pro',
      modelRef: 'openrouter/deepseek/deepseek-v4-pro',
      displayName: 'OpenRouter DeepSeek V4 Pro',
      available: true,
      configured: true,
      availability: 'available' as const,
    };
    const selected = await selectOpenCodeModel('project-session', created.id, model);
    expect(selected.binding).toMatchObject({
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-v4-pro',
      modelRef: 'openrouter/deepseek/deepseek-v4-pro',
    });

    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      runtime: 'opencode',
      binary: 'opencode',
      installed: true,
      canLaunch: true,
      supportsResume: true,
      supportsModelRouting: true,
      version: '1.15.10',
      capabilities: ['model-routing'],
      error: null,
    });
    const launch = vi.spyOn(runtimeService, 'launchRuntimeProcess').mockResolvedValue({
      started: true,
      pid: 1234,
      exitCode: null,
      stderr: null,
    });

    await launchExecutionSessionThroughOpenCode('project-session', created.id, 'resume');

    expect(launch).toHaveBeenCalledWith(expect.objectContaining({
      runtime: 'opencode',
      projectRoot: '/tmp/session-project',
      resume: true,
      externalSessionId: null,
      modelRef: 'openrouter/deepseek/deepseek-v4-pro',
      continuationPrompt: null,
    }));
  });

  it('switches Luna, Qwen and DeepSeek on one session without changing canonical state', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
      binding: {
        providerId: 'openai', modelId: 'luna-api-id', modelRef: 'openai/luna-runtime-id', variant: null,
        runtimeSessionId: 'opencode-session', detectedVersion: '1.15.10', capabilities: ['model-routing'],
      },
    });
    await saveSessionCheckpoint('project-session', created.id, 'Checkpoint survives model switches.');
    const original = await getExecutionSession('project-session', created.id);
    const qwen = await switchSessionModel('project-session', created.id, {
      providerId: 'qwen', modelId: 'configured-qwen-id', modelRef: 'qwen/configured-qwen-runtime', available: true, configured: true,
    });
    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
      supportsResume: true, supportsModelRouting: true, version: '1.15.10', capabilities: ['model-routing'], error: null,
    });
    const launch = vi.spyOn(runtimeService, 'launchRuntimeProcess').mockResolvedValue({
      started: true, pid: 4321, exitCode: null, stderr: null,
    });
    await launchExecutionSessionThroughOpenCode('project-session', created.id, 'resume');
    expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ modelRef: 'qwen/configured-qwen-runtime' }));
    const deepseek = await switchSessionModel('project-session', created.id, {
      providerId: 'deepseek', modelId: 'configured-deepseek-id', modelRef: 'deepseek/configured-deepseek-runtime', available: true, configured: true,
    });
    await launchExecutionSessionThroughOpenCode('project-session', created.id, 'resume');
    expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ modelRef: 'deepseek/configured-deepseek-runtime' }));
    const luna = await switchSessionModel('project-session', created.id, {
      providerId: 'openai', modelId: 'luna-api-id', modelRef: 'openai/luna-runtime-id', available: true, configured: true,
    });
    await launchExecutionSessionThroughOpenCode('project-session', created.id, 'resume');
    expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ modelRef: 'openai/luna-runtime-id' }));
    expect(qwen.id).toBe(created.id);
    expect(deepseek.id).toBe(created.id);
    expect(luna.id).toBe(created.id);
    expect(luna.taskId).toBe(original?.taskId);
    expect(luna.compilationId).toBe(original?.compilationId);
    expect(luna.state).toEqual(original?.state);
    expect(luna.runtimeCwd).toBe(original?.runtimeCwd);
    expect((await listSessionEvents('project-session', created.id)).some((event) => event.content.includes('Checkpoint survives'))).toBe(true);
  });

  it('blocks an unavailable OpenCode model without falling back', async () => {
    const created = await startExecutionSession({ projectId: 'project-session', runtime: 'opencode', task, memory, git });
    await expect(selectOpenCodeModel('project-session', created.id, {
      runtime: 'opencode', providerId: 'qwen', modelId: 'missing', modelRef: 'qwen/missing', displayName: 'Qwen 3.8 Max',
      available: false, configured: false, availability: 'unknown',
    })).rejects.toThrow(`Provider/model not available: qwen/missing`);
    expect((await getExecutionSession('project-session', created.id))?.binding.modelRef).toBeNull();
  });

  it('binds separate projects to separate persisted OpenCode cwd values', async () => {
    const first = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
    });
    const second = await startExecutionSession({
      projectId: 'project-other', runtime: 'opencode', task: { ...task, project_id: 'project-other' },
      memory: { ...memory, projectId: 'project-other' }, git,
    });
    expect(first.runtimeCwd).toBe('/tmp/session-project');
    expect(second.runtimeCwd).toBe('/tmp/other-project');
    expect((await getExecutionSession('project-session', first.id))?.runtimeCwd).toBe('/tmp/session-project');
    expect((await getExecutionSession('project-other', second.id))?.runtimeCwd).toBe('/tmp/other-project');

    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
      supportsResume: true, supportsModelRouting: true, version: '1.15.10',
      capabilities: ['model-routing'], error: null,
    });
    vi.spyOn(runtimeService, 'validateRuntimeProject').mockImplementation(async (projectId, boundRoot) => {
      const expected = projectId === 'project-session' ? '/tmp/session-project' : '/tmp/other-project';
      expect(boundRoot).toBe(expected);
      return expected;
    });
    const launch = vi.spyOn(runtimeService, 'launchRuntimeProcess').mockResolvedValue({
      started: true, pid: 1234, exitCode: null, stderr: null,
    });

    await launchExecutionSessionThroughOpenCode('project-session', first.id, 'start');
    await launchExecutionSessionThroughOpenCode('project-other', second.id, 'start');

    expect(launch.mock.calls.map(([input]) => input.projectRoot)).toEqual([
      '/tmp/session-project',
      '/tmp/other-project',
    ]);
  });

  it('binds PromptForge and Offerpath identities independently through OpenCode launch', async () => {
    const promptforge = await startExecutionSession({
      projectId: 'project-promptforge', runtime: 'opencode',
      task: { ...task, project_id: 'project-promptforge' },
      memory: { ...memory, projectId: 'project-promptforge' }, git,
    });
    const offerpath = await startExecutionSession({
      projectId: 'project-offerpath', runtime: 'opencode',
      task: { ...task, project_id: 'project-offerpath' },
      memory: { ...memory, projectId: 'project-offerpath' }, git,
    });

    expect(promptforge.projectId).toBe('project-promptforge');
    expect(promptforge.runtimeCwd).toBe('/Users/utku/Desktop/PromptForge');
    expect(offerpath.projectId).toBe('project-offerpath');
    expect(offerpath.runtimeCwd).toBe('/Users/utku/projects/offerpath');
    expect((await getExecutionSession('project-offerpath', offerpath.id))?.runtimeCwd)
      .toBe('/Users/utku/projects/offerpath');

    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
      supportsResume: true, supportsModelRouting: true, version: '1.15.10',
      capabilities: ['model-routing'], error: null,
    });
    vi.spyOn(runtimeService, 'validateRuntimeProject').mockImplementation(async (projectId, boundRoot) => {
      expect(projectId).toBe('project-offerpath');
      expect(boundRoot).toBe('/Users/utku/projects/offerpath');
      return '/Users/utku/projects/offerpath';
    });
    const launch = vi.spyOn(runtimeService, 'launchRuntimeProcess').mockResolvedValue({
      started: true, pid: 1234, exitCode: null, stderr: null,
    });

    await launchExecutionSessionThroughOpenCode('project-offerpath', offerpath.id, 'start');

    expect(launch).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-offerpath',
      projectRoot: '/Users/utku/projects/offerpath',
    }));
    expect(launch).not.toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-promptforge',
      projectRoot: '/Users/utku/Desktop/PromptForge',
    }));
  });

  it('creates a new uncompiled session instead of reusing a recovered null-compilation session', async () => {
    const recovered = await startExecutionSession({
      projectId: 'project-offerpath', runtime: 'opencode', task: null,
      memory: { ...memory, projectId: 'project-offerpath' }, git,
    });
    const fresh = await ensureExecutionSession({
      projectId: 'project-offerpath', runtime: 'opencode', task: null,
      memory: { ...memory, projectId: 'project-offerpath' }, git,
    });

    expect(fresh.id).not.toBe(recovered.id);
    expect(await listExecutionSessions('project-offerpath')).toHaveLength(2);
  });

  it('detects a stale session HEAD without treating another project as its authority', () => {
    const stale = {
      id: 'session-stale', projectId: 'project-session', compilationId: 'comp-1', taskId: task.task_id,
      runtime: 'opencode' as const, binding: emptyRuntimeBinding(), userInstruction: '', status: 'active' as const,
      runtimeCwd: '/tmp/session-project', state: { objective: task.objective, taskId: task.task_id, completed: [], pending: task.acceptance_criteria, decisions: [], blockers: [], relevantFiles: [], lastAction: null, lastValidation: null },
      baseCommit: 'old-head', lastKnownHead: 'old-head', recoveryReason: null,
      startedAt: 'now', lastActiveAt: 'now', endedAt: null,
    };
    expect(isExecutionSessionHeadStale(stale, 'new-head')).toBe(true);
    expect(isExecutionSessionHeadStale({ ...stale, projectId: 'project-other' }, 'old-head')).toBe(false);
  });

  it('supersedes a stale session at the current HEAD while preserving its history and project scope', async () => {
    const compilation = await recordCompilation({
      projectId: 'project-session',
      rawRequest: task.objective,
      taskType: task.task_type,
      executionMode: task.execution_mode,
      targetModel: task.target_model,
      agentRuntime: task.agent_runtime,
      executionProfile: task.execution_profile,
      providerLabel: 'Provider',
      modelId: 'model',
      contextDocIds: [],
      contextSent: '',
      status: 'done',
      taskspecJson: JSON.stringify(task),
    });
    const currentMemory = await updateMemory('project-session', {
      ...memory,
      currentTaskId: compilation.id,
      baseCommit: '1111111',
    });
    const oldGit = {
      ...git,
      head: { ...git.head, hash: '1111111' },
      diff: '',
      recentCommits: [],
    };
    const stale = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, compilation, memory: currentMemory, git: oldGit,
    });
    await saveSessionCheckpoint('project-session', stale.id, 'Historical checkpoint remains attached to the old HEAD.');
    const other = await startExecutionSession({
      projectId: 'project-other', runtime: 'opencode', task: { ...task, project_id: 'project-other' },
      memory: { ...memory, projectId: 'project-other', currentTaskId: null }, git: oldGit,
    });
    const currentGit = {
      ...oldGit,
      head: { ...oldGit.head, hash: '2222222', subject: 'implemented current task' },
      recentCommits: [{
        hash: '2222222',
        subject: 'feat: persist execution session across restart',
        committedAt: '2026-08-12T00:00:00Z',
      }],
    };
    vi.spyOn(gitStateService, 'getGitSnapshot').mockResolvedValue(currentGit);

    const reconciled = await reconcileProjectSessions('project-session');
    const historical = reconciled.find((session) => session.id === stale.id)!;
    const replacement = reconciled.find((session) => session.id !== stale.id && session.compilationId === compilation.id)!;

    expect(historical.status).toBe('external');
    expect(historical.lastKnownHead).toBe('1111111');
    expect(historical.state).toEqual(stale.state);
    expect(replacement.lastKnownHead).toBe('2222222');
    expect(replacement.id).not.toBe(stale.id);
    expect((await listSessionEvents('project-session', stale.id)).map((event) => event.content).join('\n'))
      .toContain('Historical checkpoint remains attached to the old HEAD.');
    expect((await getExecutionSession('project-other', other.id))?.status).toBe('active');

    const continuation = await renderSessionContinuation('project-session', stale.id);
    expect(continuation).toContain('HEAD: 2222222');
    expect(continuation).toContain('Verification only: The session survives a restart.');
    expect(continuation).toContain('do not reimplement it');
  });

  it('keeps normal same-HEAD session reuse and reconciliation unchanged', async () => {
    const sameHeadGit = { ...git, diff: '', recentCommits: [] };
    vi.spyOn(gitStateService, 'getGitSnapshot').mockResolvedValue(sameHeadGit);
    const compilation = await recordCompilation({
      projectId: 'project-session', rawRequest: task.objective, taskType: task.task_type,
      executionMode: task.execution_mode, targetModel: task.target_model, agentRuntime: task.agent_runtime,
      executionProfile: task.execution_profile, providerLabel: 'Provider', modelId: 'model', contextDocIds: [],
      contextSent: '', status: 'done', taskspecJson: JSON.stringify(task),
    });
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, compilation, memory, git: sameHeadGit,
    });
    const reused = await ensureExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task,
      compilation,
      memory, git: sameHeadGit,
    });

    expect(reused.id).toBe(created.id);
    expect(reused.lastKnownHead).toBe('def456');
    const reconciled = await reconcileProjectSessions('project-session');
    expect(reconciled.filter((session) => session.id === created.id)).toHaveLength(1);
    expect((await getExecutionSession('project-session', created.id))?.status).toBe('reconciled');
  });

  it('rejects cross-project TaskSpec and memory inputs before persistence', async () => {
    await expect(startExecutionSession({
      projectId: 'project-offerpath', runtime: 'opencode', task,
      memory: { ...memory, projectId: 'project-offerpath' }, git,
    })).rejects.toThrow("TaskSpec belongs to project 'project-session'");

    await expect(startExecutionSession({
      projectId: 'project-offerpath', runtime: 'opencode', task: { ...task, project_id: 'project-offerpath' },
      memory, git,
    })).rejects.toThrow("memory belongs to project 'project-session'");
  });

  it('blocks a session cwd mismatch before OpenCode execution', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
    });
    await runner.execute('UPDATE execution_sessions SET runtime_cwd = ? WHERE id = ?', ['/Users/utku/Desktop/PromptForge', created.id]);
    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
      supportsResume: true, supportsModelRouting: true, version: '1.15.10',
      capabilities: [], error: null,
    });
    const launch = vi.spyOn(runtimeService, 'launchRuntimeProcess');

    await expect(launchExecutionSessionThroughOpenCode('project-session', created.id, 'resume'))
      .rejects.toThrow('/Users/utku/Desktop/PromptForge differs from registered project root /tmp/session-project');
    expect(launch).not.toHaveBeenCalled();
  });

  it('persists a new instruction and composes it after canonical context', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
    });
    await runner.execute(
      'INSERT INTO project_context_documents (project_id, rel_path, selected_at) VALUES (?, ?, ?)',
      ['project-session', 'docs/offerpath-v2/offerpath-source-of-truth.md', 'now'],
    );
    const saved = await updateSessionInstruction('project-session', created.id, 'Implement the next safe slice.');
    const composed = await renderSessionTask('project-session', created.id, saved.userInstruction);

    expect(saved.userInstruction).toBe('Implement the next safe slice.');
    expect(composed).toContain('docs/offerpath-v2/offerpath-source-of-truth.md');
    expect(composed).toContain('## New user instruction\nImplement the next safe slice.');
    expect(await renderSessionContinuation('project-session', created.id)).not.toContain('New user instruction');
  });

  it('persists the OpenCode runtime session discovered during captured execution', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
    });
    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
      supportsResume: true, supportsModelRouting: true, version: '1.18.21',
      capabilities: ['structured-run-events'], error: null,
    });
    vi.spyOn(runtimeService, 'runRuntimeProcess').mockResolvedValue({
      completed: true,
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'text', sessionID: 'ses_promptforge123', part: { text: 'promptforge-local' },
      }),
      stderr: null,
      runtimeSessionId: 'ses_promptforge123',
    });

    await launchExecutionSessionThroughOpenCode('project-session', created.id, 'start', 'finish', true);

    expect((await getExecutionSession('project-session', created.id))?.binding.runtimeSessionId)
      .toBe('ses_promptforge123');
  });

  it('persists checkpoint knowledge for the current project/session and reads it back', async () => {
    const created = await startExecutionSession({
      projectId: 'project-offerpath', runtime: 'opencode',
      task: { ...task, project_id: 'project-offerpath' },
      memory: { ...memory, projectId: 'project-offerpath' }, git,
    });

    await saveSessionCheckpoint('project-offerpath', created.id, 'Offerpath checkpoint persisted.');
    const events = await listSessionEvents('project-offerpath', created.id);
    expect(events.at(-1)).toMatchObject({ kind: 'user_note', content: 'Offerpath checkpoint persisted.' });
    expect((await renderSessionContinuation('project-offerpath', created.id))
      .includes('Offerpath checkpoint persisted.')).toBe(true);
    const other = await startExecutionSession({
      projectId: 'project-other', runtime: 'codex',
      task: { ...task, project_id: 'project-other' },
      memory: { ...memory, projectId: 'project-other' }, git,
    });
    expect((await listSessionEvents('project-other', other.id))
      .some((event) => event.content === 'Offerpath checkpoint persisted.')).toBe(false);
  });

  it('keeps empty checkpoint writes disabled at the service boundary and permits completed knowledge updates', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'claude-code', task, memory, git,
    });
    await finishExecutionSession('project-session', created.id, 'completed');

    await expect(saveSessionCheckpoint('project-session', created.id, '  '))
      .rejects.toThrow('must not be empty');
    await saveSessionCheckpoint('project-session', created.id, 'Post-completion knowledge.');
    expect((await listSessionEvents('project-session', created.id)).at(-1)?.content)
      .toBe('Post-completion knowledge.');
    expect(deriveExecutionSessionControls({ ...(await getExecutionSession('project-session', created.id))!, status: 'completed' }, []).canCheckpoint)
      .toBe(true);
  });

  it('records the actual launch error and keeps the instruction after failure', async () => {
    const created = await startExecutionSession({
      projectId: 'project-session', runtime: 'opencode', task, memory, git,
    });
    await updateSessionInstruction('project-session', created.id, 'Do not lose this instruction.');
    vi.spyOn(runtimeService, 'detectRuntime').mockResolvedValue({
      runtime: 'opencode', binary: 'opencode', installed: true, canLaunch: true,
      supportsResume: true, supportsModelRouting: true, version: '1.15.10',
      capabilities: [], error: null,
    });
    vi.spyOn(runtimeService, 'launchRuntimeProcess').mockResolvedValue({
      started: false, pid: 99, exitCode: 17, stderr: 'permission denied',
    });

    await expect(launchExecutionSessionThroughOpenCode('project-session', created.id, 'start', 'complete task'))
      .rejects.toThrow('exit code 17: permission denied');
    const failed = await getExecutionSession('project-session', created.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.userInstruction).toBe('Do not lose this instruction.');
    expect((await listSessionEvents('project-session', created.id)).some((event) => event.content.includes('permission denied'))).toBe(true);
  });
});
