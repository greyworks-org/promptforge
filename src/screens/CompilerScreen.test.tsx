import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { defaultProfile, type ProviderProfile } from '../schemas/providerProfile';

const mocks = vi.hoisted(() => ({
  runPipeline: vi.fn(),
  listProfiles: vi.fn(),
  loadSelectedModelId: vi.fn(),
  saveSelectedModelId: vi.fn(),
  hasApiKey: vi.fn(),
  recordCompilation: vi.fn(),
  recordCompileSuccess: vi.fn(),
  ensureExecutionSession: vi.fn(),
  getMemory: vi.fn(),
  getCompilationForProject: vi.fn(),
  listContextDocs: vi.fn(),
  readContextContent: vi.fn(),
  inspectProjectGuidance: vi.fn(),
  readTextFile: vi.fn(),
  compilerIntelligenceSummary: vi.fn(),
  recommendNextTask: vi.fn(),
  listModelPerformanceHistory: vi.fn(),
}));

vi.mock('../compiler/pipeline', () => ({ runPipeline: mocks.runPipeline }));
vi.mock('../services/settingsService', () => ({
  listProfiles: mocks.listProfiles,
  loadSelectedModelId: mocks.loadSelectedModelId,
  saveSelectedModelId: mocks.saveSelectedModelId,
}));
vi.mock('../services/providerService', () => ({ hasApiKey: mocks.hasApiKey }));
vi.mock('../services/historyService', () => ({
  recordCompilation: mocks.recordCompilation,
  getCompilationForProject: mocks.getCompilationForProject,
}));
vi.mock('../services/memoryService', () => ({
  recordCompileSuccess: mocks.recordCompileSuccess,
  getMemory: mocks.getMemory,
}));
vi.mock('../services/contextService', () => ({
  listContextDocs: mocks.listContextDocs,
  readContextContent: mocks.readContextContent,
}));
vi.mock('../services/projectGuidance', () => ({ inspectProjectGuidance: mocks.inspectProjectGuidance }));
vi.mock('../services/projectFs', () => ({ readTextFile: mocks.readTextFile }));
vi.mock('../services/projectIntelligenceService', () => ({
  compilerIntelligenceSummary: mocks.compilerIntelligenceSummary,
  recommendNextTask: mocks.recommendNextTask,
}));
vi.mock('../services/performanceHistory', () => ({ listModelPerformanceHistory: mocks.listModelPerformanceHistory }));
vi.mock('../sessions/executionSessionService', () => ({ ensureExecutionSession: mocks.ensureExecutionSession }));

import { CompilerScreen } from './CompilerScreen';

function profile(providerId: string, modelId: string): ProviderProfile {
  return {
    ...defaultProfile(),
    id: `profile-${providerId}`,
    label: `${providerId} profile`,
    providerId,
    baseUrl: `https://${providerId}.example/v1`,
    modelId,
  };
}

const profiles = [
  profile('google', 'gemini-3.1-pro-preview'),
  profile('openai', 'gpt-5.6-sol'),
  profile('qwen', 'qwen-3.8-max'),
  profile('deepseek', 'deepseek-v4-flash'),
];

const taskSpec = {
  schema_version: '1.1.0', task_id: 'TASK-compiler-routing', project_id: 'project-compiler-routing',
  task_type: 'bug_fix', execution_mode: 'standard', target_model: 'gpt-5.6-sol', agent_runtime: 'codex',
  execution_profile: 'gpt-5.6-sol-codex', objective: 'Fix the login bug and add tests.', current_state: [],
  relevant_context: [], assumptions: [], blocking_questions: [], scope: ['Fix the login bug'], out_of_scope: [],
  requirements: { functional: [], frontend: [], backend: [], data: [], security: [], accessibility: [], performance: [] },
  edge_cases: [], acceptance_criteria: ['Tests pass.'], execution_plan: [], test_plan: [], stop_conditions: [],
  final_report: [], risk_level: 'low',
};

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.listProfiles.mockResolvedValue(profiles);
  mocks.loadSelectedModelId.mockResolvedValue('auto');
  mocks.saveSelectedModelId.mockResolvedValue(undefined);
  mocks.hasApiKey.mockResolvedValue(true);
  mocks.recordCompilation.mockResolvedValue({ id: 'compilation-routing', projectId: 'project-compiler-routing' });
  mocks.recordCompileSuccess.mockResolvedValue(undefined);
  mocks.ensureExecutionSession.mockResolvedValue({});
  mocks.getMemory.mockResolvedValue({
    stack: [], currentPhase: null, decisions: [], blockers: [], relevantFiles: [], currentTaskId: null,
  });
  mocks.getCompilationForProject.mockResolvedValue(null);
  mocks.listContextDocs.mockResolvedValue([]);
  mocks.readContextContent.mockResolvedValue('');
  mocks.inspectProjectGuidance.mockResolvedValue([]);
  mocks.readTextFile.mockResolvedValue('');
  mocks.compilerIntelligenceSummary.mockReturnValue(null);
  mocks.recommendNextTask.mockResolvedValue({ intelligence: null, recommendation: null });
  mocks.listModelPerformanceHistory.mockResolvedValue([]);
  mocks.runPipeline.mockResolvedValue({
    status: 'done', taskSpec, compilerOutput: null, blockingQuestions: [], blockingRounds: 0,
    error: null, callCount: 1, contextSent: 'Fix the login bug and add tests.', rawRequest: 'Fix the login bug and add tests.', answers: [],
  });
});

afterEach(() => cleanup());

describe('CompilerScreen router-to-session wiring', () => {
  it('uses the preview selection in ensureExecutionSession for automatic coding', async () => {
    render(<CompilerScreen activeProjectId="project-compiler-routing" initialRequest="Fix the login bug and add tests" />);

    expect((await screen.findAllByText(/Luna 5\.6 High/)).length).toBeGreaterThan(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Compile' }));

    await waitFor(() => expect(mocks.ensureExecutionSession).toHaveBeenCalled());
    expect(mocks.ensureExecutionSession).toHaveBeenCalledWith(expect.objectContaining({
      runtime: 'codex',
      preExecutionSelection: expect.objectContaining({ finalModel: 'luna-5.6-high', primarySkipped: false }),
      binding: expect.objectContaining({ modelId: 'luna-5.6-high' }),
    }));
  });

  it('keeps a manually selected model authoritative through session creation', async () => {
    render(<CompilerScreen activeProjectId="project-compiler-routing" initialRequest="Fix the login bug and add tests" />);
    const model = (await screen.findAllByRole('combobox'))[3];
    fireEvent.change(model, { target: { value: 'qwen-3.8-max' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Compile' }));

    await waitFor(() => expect(mocks.ensureExecutionSession).toHaveBeenCalled());
    expect(mocks.ensureExecutionSession).toHaveBeenCalledWith(expect.objectContaining({
      runtime: 'qwen-code',
      preExecutionSelection: expect.objectContaining({ finalModel: 'qwen-3.8-max', primarySkipped: false }),
      binding: expect.objectContaining({ modelId: 'qwen-3.8-max' }),
    }));
  });
});
