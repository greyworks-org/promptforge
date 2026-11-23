import { describe, expect, it } from 'vitest';
import { classifyTask } from './classify';
import {
  availableCatalogModelIds,
  recommendExecutionPlan,
  recommendAndSelectExecutionPlan,
  resolveExecutionSelection,
  resolveRecommendedProfile,
  routeTask,
} from './route';
import { DEFAULT_MODEL_ID, MODEL_CATALOG, catalogModel, resolveCatalogModel } from '../models/catalog';
import { validateProfileCompatibility } from '../profiles/registry';
import { defaultProfile, type ProviderProfile } from '../schemas/providerProfile';

function configuredProfile(providerId: string, modelId: string): ProviderProfile {
  return {
    ...defaultProfile(),
    id: `profile-${providerId}`,
    label: `${providerId} profile`,
    providerId,
    baseUrl: `https://${providerId}.example/v1`,
    modelId,
  };
}

const ALL_PROVIDERS: ProviderProfile[] = [
  configuredProfile('google', 'gemini-configured'),
  configuredProfile('openai', 'luna-configured'),
  configuredProfile('qwen', 'qwen-configured'),
  configuredProfile('deepseek', 'deepseek-configured'),
];

const ALL_MODEL_IDS = MODEL_CATALOG.map((model) => model.id);

describe('task classification', () => {
  it('classifies a frontend coding task with browser verification', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    expect(classification.taskType).toBe('frontend');
    expect(classification.complexity).toBe('medium');
    expect(classification.flags.needsCoding).toBe(true);
    expect(classification.flags.needsBrowserVerification).toBe(true);
  });

  it('classifies research, multimodal and cost signals', () => {
    expect(classifyTask('Research the best database for our workload').taskType).toBe('research');
    expect(classifyTask('Analyze this screenshot and summarize the UI').taskType).toBe('multimodal_analysis');
    expect(classifyTask('Fix the login bug, keep it cheap').preferences.costSensitivity).toBe('high');
  });

  it('is deterministic for identical input', () => {
    const text = 'Refactor the payment module end-to-end';
    expect(classifyTask(text)).toEqual(classifyTask(text));
  });
});

describe('routing: coding', () => {
  it('routes a frontend coding task to the OpenAI/Codex runtime with Qwen fallback and Gemini verifier', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('luna-5.6-high');
    expect(recommendation.primaryRuntime).toBe('codex');
    expect(recommendation.fallbackModels[0]).toBe('qwen-3.8-max');
    expect(recommendation.verifierModel).toBe('gemini-3.1-pro-preview');
    expect(recommendation.verification).toEqual(['build', 'typecheck', 'browser']);
    expect(recommendation.rationale).toContain('coding task requiring verification');
  });
});

describe('routing: research', () => {
  it('routes research to Gemini with an OpenAI verifier', () => {
    const classification = classifyTask('Research the best database for our workload');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('gemini-3.1-pro-preview');
    expect(recommendation.primaryRuntime).toBe('opencode');
    expect(recommendation.verifierModel).toBe('luna-5.6-high');
    expect(recommendation.rationale).toContain('research/analysis');
  });
});

describe('routing: multimodal / large context', () => {
  it('routes multimodal analysis to Gemini', () => {
    const classification = classifyTask('Analyze this screenshot and summarize the UI');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('gemini-3.1-pro-preview');
    expect(recommendation.rationale).toContain('multimodal analysis and large context');
  });
});

describe('routing: cost-sensitive', () => {
  it('routes cost-sensitive medium coding to Qwen', () => {
    const classification = classifyTask('Fix the login bug, keep it cheap');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('qwen-3.8-max');
    expect(recommendation.primaryRuntime).toBe('qwen-code');
    expect(recommendation.rationale).toContain('cost-sensitive coding');
  });

  it('escalates cost-sensitive high-complexity coding to the stronger order', () => {
    const classification = classifyTask('Fix the login bug across the codebase, keep it cheap');
    expect(classification.complexity).toBe('high');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('luna-5.6-high');
  });
});

describe('manual override is authoritative', () => {
  it('explicit selection wins over the router recommendation', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    const resolved = resolveExecutionSelection({
      explicit: { modelId: 'deepseek-v4-flash', runtimeModelRef: 'deepseek/deepseek-v4-flash' },
      recommendation,
      defaultModelId: DEFAULT_MODEL_ID,
      availableModelIds: ALL_MODEL_IDS,
    })!;
    expect(resolved.source).toBe('explicit');
    expect(resolved.modelId).toBe('deepseek-v4-flash');
    expect(resolved.runtimeModelRef).toBe('deepseek/deepseek-v4-flash');
  });

  it('router recommendation is used only when there is no explicit selection', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    const resolved = resolveExecutionSelection({
      explicit: null,
      recommendation,
      defaultModelId: DEFAULT_MODEL_ID,
      availableModelIds: ALL_MODEL_IDS,
    })!;
    expect(resolved.source).toBe('router');
    expect(resolved.modelId).toBe(recommendation.primaryModel);
  });
});

describe('unavailable model fallback', () => {
  it('falls to the next preferred provider when the top one is unavailable', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    const available = ALL_MODEL_IDS.filter((id) => catalogModel(id)?.providerId !== 'openai');
    const recommendation = routeTask(classification, available)!;
    expect(recommendation.primaryModel).toBe('qwen-3.8-max');
    expect(recommendation.primaryRuntime).toBe('qwen-code');
  });

  it('resolveExecutionSelection drops to the safe fallback when recommendation and default are unavailable', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    const resolved = resolveExecutionSelection({
      explicit: null,
      recommendation,
      defaultModelId: DEFAULT_MODEL_ID,
      availableModelIds: ['qwen-3.8-max'],
    })!;
    expect(resolved.source).toBe('fallback');
    expect(resolved.modelId).toBe('qwen-3.8-max');
  });

  it('returns null when nothing is available', () => {
    const classification = classifyTask('Fix responsive layout');
    expect(routeTask(classification, [])).toBeNull();
    expect(resolveExecutionSelection({
      explicit: null,
      recommendation: null,
      defaultModelId: DEFAULT_MODEL_ID,
      availableModelIds: [],
    })).toBeNull();
  });
});

describe('verifier selection', () => {
  it('picks a capable verifier different from the primary', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.verifierModel).not.toBe(recommendation.primaryModel);
    expect(recommendation.verifierModel).toBe('gemini-3.1-pro-preview');
  });

  it('leaves the verifier null when only one model is available', () => {
    const classification = classifyTask('Fix responsive layout and verify mobile behavior');
    const recommendation = routeTask(classification, ['qwen-3.8-max'])!;
    expect(recommendation.primaryModel).toBe('qwen-3.8-max');
    expect(recommendation.verifierModel).toBeNull();
  });
});

describe('availability + backward compatibility', () => {
  it('computes available catalog models from configured profiles', () => {
    expect(availableCatalogModelIds(ALL_PROVIDERS).sort()).toEqual([...ALL_MODEL_IDS].sort());
    expect(availableCatalogModelIds([])).toEqual([]);
    // A profile missing its base URL is not available.
    const partial = [{ ...configuredProfile('qwen', 'qwen-configured'), baseUrl: '' }];
    expect(availableCatalogModelIds(partial)).toEqual([]);
  });

  it('keeps the catalog and default model untouched', () => {
    expect(DEFAULT_MODEL_ID).toBe('gemini-3.1-pro-preview');
    expect(catalogModel('qwen-3.8-max')?.displayName).toBe('Qwen 3.8 Max');
    expect(resolveCatalogModel('qwen-3.8-max', ALL_PROVIDERS).ok).toBe(true);
  });

  it('routes an ambiguous task without throwing and stays deterministic', () => {
    const { classification, recommendation } = recommendExecutionPlan('do the thing', ALL_MODEL_IDS);
    expect(classification.taskType).toBe('other');
    expect(recommendation).not.toBeNull();
    const again = recommendExecutionPlan('do the thing', ALL_MODEL_IDS);
    expect(again).toEqual({ classification, recommendation });
    expect(recommendation!.confidence).toBeGreaterThan(0);
    expect(recommendation!.confidence).toBeLessThanOrEqual(0.95);
  });

  it('uses the catalog default when no recommendation is present', () => {
    const resolved = resolveExecutionSelection({
      explicit: null,
      recommendation: null,
      defaultModelId: DEFAULT_MODEL_ID,
      availableModelIds: ALL_MODEL_IDS,
    })!;
    expect(resolved.source).toBe('default');
    expect(resolved.modelId).toBe(DEFAULT_MODEL_ID);
  });
});

describe('website/app build stays on the coding route (calibration)', () => {
  it('routes "Build a landing page" to coding, not Gemini', () => {
    const classification = classifyTask('Build a landing page');
    expect(classification.flags.needsLargeContext).toBe(false);
    expect(classification.flags.needsMultimodal).toBe(false);
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('luna-5.6-high');
    expect(recommendation.primaryRuntime).toBe('codex');
    expect(recommendation.primaryModel).not.toBe('gemini-3.1-pro-preview');
  });

  it('routes "Create a website" to coding, not Gemini', () => {
    const classification = classifyTask('Create a website');
    expect(classification.flags.needsLargeContext).toBe(false);
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('luna-5.6-high');
    expect(recommendation.primaryRuntime).toBe('codex');
  });

  it('routes "Create a React dashboard" to coding, not Gemini', () => {
    const classification = classifyTask('Create a React dashboard');
    expect(classification.flags.needsCoding).toBe(true);
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('luna-5.6-high');
    expect(recommendation.primaryRuntime).toBe('codex');
  });

  it('routes "Implement a dashboard" to coding, not Gemini', () => {
    const classification = classifyTask('Implement a dashboard');
    expect(classification.flags.needsCoding).toBe(true);
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('luna-5.6-high');
    expect(recommendation.primaryModel).not.toBe('gemini-3.1-pro-preview');
  });

  it('promotes to Gemini when screenshots are explicit', () => {
    const classification = classifyTask('Build this landing page from these screenshots');
    expect(classification.taskType).toBe('multimodal_analysis');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('gemini-3.1-pro-preview');
  });

  it('routes "Analyze these screenshots and recommend UI improvements" to Gemini', () => {
    const classification = classifyTask('Analyze these screenshots and recommend UI improvements');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('gemini-3.1-pro-preview');
  });

  it('still promotes to Gemini for explicit large-context evidence', () => {
    const classification = classifyTask('Build a website across the entire codebase');
    expect(classification.flags.needsLargeContext).toBe(true);
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.primaryModel).toBe('gemini-3.1-pro-preview');
  });
});

describe('profile resolution (calibration)', () => {
  it('resolves a registry-valid profile for each routed provider', () => {
    expect(resolveRecommendedProfile('luna-5.6-high', 'codex')).toBe('gpt-5.6-sol-high-codex');
    expect(resolveRecommendedProfile('qwen-3.8-max', 'qwen-code')).toBe('qwen-3.8-max-qwen-code');
    expect(resolveRecommendedProfile('deepseek-v4-flash', 'claude-code')).toBe('deepseek-v4-pro-claude-code');
    expect(resolveRecommendedProfile('gemini-3.1-pro-preview', 'opencode')).toBe('gemini-3.1-pro-opencode');
  });

  it('returns null rather than an invalid profile', () => {
    expect(resolveRecommendedProfile('unknown-model-id', 'codex')).toBeNull();
    expect(resolveRecommendedProfile('luna-5.6-high', 'qwen-code')).toBeNull();
  });

  it('recommends a registry-valid profile in routed recommendations', () => {
    const classification = classifyTask('Build a landing page');
    const recommendation = routeTask(classification, ALL_MODEL_IDS)!;
    expect(recommendation.profile).toBe('gpt-5.6-sol-high-codex');
    expect(validateProfileCompatibility('gpt-5.6-sol', 'codex', recommendation.profile!).ok).toBe(true);
  });
});

describe('router to compiler/session selection wiring', () => {
  it('uses the same automatic coding selection that the preview renders', () => {
    const preview = recommendAndSelectExecutionPlan('Fix the login bug and add tests', ALL_MODEL_IDS);
    expect(preview.selection).toMatchObject({ modelId: 'luna-5.6-high', runtime: 'codex', source: 'router' });
  });

  it('routes multimodal work to Gemini and cost-sensitive coding to Qwen', () => {
    expect(recommendAndSelectExecutionPlan('Analyze this screenshot and summarize the UI', ALL_MODEL_IDS).selection)
      .toMatchObject({ modelId: 'gemini-3.1-pro-preview', runtime: 'opencode' });
    expect(recommendAndSelectExecutionPlan('Fix the login bug, keep costs down', ALL_MODEL_IDS).selection)
      .toMatchObject({ modelId: 'qwen-3.8-max', runtime: 'qwen-code' });
  });

  it('keeps explicit model and runtime overrides authoritative', () => {
    const selection = recommendAndSelectExecutionPlan(
      'Fix the login bug and add tests',
      ALL_MODEL_IDS,
      { modelId: 'gemini-3.1-pro-preview', runtime: 'opencode' },
    ).selection;
    expect(selection).toMatchObject({ modelId: 'gemini-3.1-pro-preview', runtime: 'opencode', source: 'explicit' });
  });

  it('keeps a manual runtime override while routing the model automatically', () => {
    const selection = recommendAndSelectExecutionPlan(
      'Fix the login bug and add tests',
      ALL_MODEL_IDS,
      { modelId: null, runtime: 'qwen-code' },
    ).selection;
    expect(selection).toMatchObject({ modelId: 'luna-5.6-high', runtime: 'qwen-code', source: 'explicit' });
  });
});
