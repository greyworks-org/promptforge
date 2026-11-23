import { DEFAULT_MODEL_ID, catalogModel } from '../models/catalog';
import { availableCatalogModelIds, providerForModel, recommendExecutionPlan } from '../router/route';
import type { TaskClassification } from '../router/types';
import type { ProviderProfile } from '../schemas/providerProfile';
import { listProfiles } from '../services/settingsService';
import {
  appendSessionEvent,
  finishExecutionSession,
  getExecutionSession,
  launchExecutionSessionThroughOpenCode,
  reactivateExecutionSession,
  switchSessionModel,
} from '../sessions/executionSessionService';
import type { ExecutionSession } from '../sessions/types';
import {
  GatewayError,
  gatewayErrorFromExecutionFailure,
  isFallbackEligibleCode,
  type GatewayErrorCode,
} from './errors';
import { effectiveOmniRouteBaseUrl, loadGatewaySettings } from './gatewaySettings';
import { OmniRouteGateway } from './omniRouteGateway';
import type { GatewayChatMessage, ProviderRoute, ProviderRouteAttempt } from './providerGateway';
import { resolveGatewaySelection } from './selectExecution';

/**
 * Gateway-aware session execution (Phase 2.2).
 *
 * Flow: User Task → Classifier → Router → Execution Plan → Gateway → Model.
 *
 * The session's user instruction is classified and routed with the SAME logic
 * the ExecutionPlanPreview shows (`recommendExecutionPlan`). Selection
 * precedence is: explicit manual model/runtime selection > router
 * recommendation > existing default > safe fallback. A manual selection always
 * wins and is never overwritten. Approved fallback models are attempted in the
 * router-provided order after fallback-eligible gateway failures.
 */

export interface SessionGatewayExecutionInput {
  projectId: string;
  sessionId: string;
  mode: 'start' | 'resume';
  /** Optional subset of the router-approved fallback model ids. */
  fallbackModelIds?: string[];
  continuationPrompt?: string | null;
  /** Development-only path: wait for the runtime response instead of detaching. */
  captureResponse?: boolean;
}

export interface GatewayExecutionAttempt {
  modelId: string | null;
  gateway: 'direct' | 'omniroute';
  executionModelRef: string | null;
  failureCode: GatewayErrorCode | null;
  succeeded: boolean;
  providerRoute?: ProviderRoute | null;
  providerAttempts?: ProviderRouteAttempt[];
}

export interface SessionGatewayExecutionResult {
  gateway: 'direct' | 'omniroute';
  requestedModel: string | null;
  executionModelRef: string | null;
  fallbackModelIds: string[];
  /** Set when auto mode fell back from OmniRoute to Direct. */
  gatewayFallback: string | null;
  failureCode: GatewayErrorCode | null;
  session: ExecutionSession | null;
  /** Routing transparency. */
  classification: TaskClassification;
  recommendationModel: string | null;
  selectionSource: string | null;
  manualOverride: boolean;
  primaryModel: string | null;
  finalModel: string | null;
  fallbackUsed: boolean;
  fallbackSummary: string | null;
  attempts: GatewayExecutionAttempt[];
  response: string | null;
  providerRoute: ProviderRoute | null;
  providerAttempts: ProviderRouteAttempt[];
}

function buildMessages(continuationPrompt: string | null): GatewayChatMessage[] | undefined {
  const prompt = continuationPrompt?.trim();
  if (!prompt) return undefined;
  return [{ role: 'user', content: prompt }];
}

function buildOmniRouteGateway(baseUrl: string, modelMap: Record<string, string>): OmniRouteGateway {
  return new OmniRouteGateway({ baseUrl, modelMap });
}

function modelLabel(modelId: string | null, modelRef: string | null): string {
  if (modelId !== null) return catalogModel(modelId)?.displayName ?? modelId;
  return modelRef ?? 'runtime default';
}

function failureLabel(code: GatewayErrorCode): string {
  return code.toLowerCase().replaceAll('_', ' ');
}

function uniqueApprovedFallbacks(
  requested: string[] | undefined,
  approved: string[],
  primaryModel: string | null,
): string[] {
  const candidates = requested ?? approved;
  return [...new Set(candidates)]
    .filter((modelId) => modelId !== primaryModel && approved.includes(modelId));
}

export async function executeSessionViaGateway(
  input: SessionGatewayExecutionInput,
): Promise<SessionGatewayExecutionResult> {
  const settings = await loadGatewaySettings();
  const profiles: ProviderProfile[] = await listProfiles();
  const availableModelIds = availableCatalogModelIds(profiles);

  const existing = await getExecutionSession(input.projectId, input.sessionId);
  const bindingRef = existing?.binding?.modelRef ?? null;
  const manualOverride = bindingRef !== null && bindingRef.trim() !== '';

  // Classifier → Router. Identical routing logic to the ExecutionPlanPreview.
  const taskText = existing?.userInstruction ?? '';
  const { classification, recommendation } = recommendExecutionPlan(taskText, availableModelIds);
  const recommendationModel = recommendation?.primaryModel ?? null;

  // Execution plan: explicit manual selection > router > default > fallback.
  const selection = resolveGatewaySelection({
    explicitRuntimeModelRef: manualOverride ? bindingRef : null,
    recommendation,
    defaultModelId: DEFAULT_MODEL_ID,
    availableModelIds,
    profiles,
  });
  const requestedModel = selection?.modelId ?? null;
  const selectedRef = selection?.modelRef ?? bindingRef;
  const selectionSource = selection?.source ?? null;
  const approvedFallbacks = recommendation?.fallbackModels ?? [];
  const fallbackModelIds = manualOverride
    ? []
    : uniqueApprovedFallbacks(input.fallbackModelIds, approvedFallbacks, requestedModel);

  // Apply a non-manual selection to the session binding so the direct runtime
  // launch executes the routed model. Manual overrides are never touched.
  if (!manualOverride && selection !== null && selection.modelId !== null
    && selection.modelRef !== null && selection.modelRef !== '') {
    const providerId = providerForModel(selection.modelId);
    if (providerId !== null) {
      try {
        await switchSessionModel(input.projectId, input.sessionId, {
          providerId,
          modelId: selection.modelId,
          modelRef: selection.modelRef,
        });
      } catch {
        // Best-effort: execution proceeds with the current binding.
      }
    }
  }

  const primaryModel = requestedModel;
  const attempts: GatewayExecutionAttempt[] = [];
  const routingMetadata = (): Record<string, string> => ({
    taskType: classification.taskType,
    complexity: classification.complexity,
    costSensitivity: classification.preferences.costSensitivity,
    routerModel: recommendationModel ?? '',
    selectionSource: selectionSource ?? '',
    manualOverride: manualOverride ? 'true' : 'false',
    selectedModel: requestedModel ?? '',
    fallbackModelIds: fallbackModelIds.join(','),
  });

  const recordAttemptFailure = async (
    gateway: 'direct' | 'omniroute',
    modelId: string | null,
    executionModelRef: string | null,
    failure: GatewayError,
    fallbackAttempt: boolean,
    providerAttempts: ProviderRouteAttempt[] = failure.providerAttempts,
    providerRoute: ProviderRoute | null = failure.providerRoute,
  ): Promise<void> => {
    const metadata: Record<string, string> = {
      ...routingMetadata(),
      primaryModel: primaryModel ?? '',
      fallbackCandidates: fallbackModelIds.join(','),
      attemptedModel: modelId ?? '',
      attemptedGateway: gateway,
      attemptedExecutionRef: executionModelRef ?? '',
      normalizedFailureReason: failure.code,
      finalSuccessfulModel: '',
      fallbackUsed: fallbackAttempt ? 'true' : 'false',
      attempts: JSON.stringify(attempts),
      selectedGateway: gateway,
      executionModelRef: executionModelRef ?? '',
      gatewayFallback: '',
      failureCode: failure.code,
      semanticModel: modelId ?? '',
      omnirouteExecutionRef: executionModelRef ?? '',
      providerRoute: JSON.stringify(providerRoute),
      providerRetryAttempts: JSON.stringify(providerAttempts),
      providerRetryCount: String(providerAttempts.filter((attempt) => !attempt.succeeded).length),
    };
    const remaining = fallbackModelIds.length > attempts.length - 1;
    const content = `${modelLabel(modelId, executionModelRef)} failed (${failure.code}).${remaining && isFallbackEligibleCode(failure.code) ? ' An approved fallback remains.' : ''}`;
    await appendSessionEvent(input.projectId, input.sessionId, 'runtime_failure', content, null, metadata);
  };

  const base = {
    fallbackModelIds,
    classification,
    recommendationModel,
    selectionSource,
    manualOverride,
  };

  // Decide the gateway. Direct is the default; OmniRoute only when selected.
  let useOmniRoute = false;
  let gatewayFallback: string | null = null;
  if (settings.mode === 'omniroute') {
    useOmniRoute = true;
  } else if (settings.mode === 'auto') {
    const probe = buildOmniRouteGateway(effectiveOmniRouteBaseUrl(settings), settings.modelMap);
    const availability = await probe.availability({
      runtime: 'opencode', modelRef: manualOverride ? bindingRef : null, modelId: requestedModel,
    });
    useOmniRoute = availability.available;
    if (!useOmniRoute) gatewayFallback = 'omniroute-unavailable';
  }

  const gateway: 'direct' | 'omniroute' = useOmniRoute ? 'omniroute' : 'direct';
  const omni = useOmniRoute
    ? buildOmniRouteGateway(effectiveOmniRouteBaseUrl(settings), settings.modelMap)
    : null;

  const applySelection = async (target: ReturnType<typeof resolveGatewaySelection>): Promise<void> => {
    if (target === null || target.modelId === null) {
      throw new GatewayError('INVALID_MODEL_REF', 'Fallback model selection could not be resolved.');
    }
    const providerId = providerForModel(target.modelId);
    if (providerId === null || target.modelRef === null || target.modelRef.trim() === '') {
      throw new GatewayError('INVALID_MODEL_REF', `No runtime reference is configured for '${target.modelId}'.`);
    }
    await switchSessionModel(input.projectId, input.sessionId, {
      providerId,
      modelId: target.modelId,
      modelRef: target.modelRef,
    });
  };

  const submit = async (
    target: ReturnType<typeof resolveGatewaySelection>,
  ): Promise<{
    session: ExecutionSession | null;
    executionModelRef: string | null;
    response: string | null;
    failure: GatewayError | null;
    providerRoute: ProviderRoute | null;
    providerAttempts: ProviderRouteAttempt[];
  }> => {
    const modelId = target?.modelId ?? null;
    const expectedRef = manualOverride
      ? bindingRef
      : gateway === 'omniroute' && modelId !== null
        ? settings.modelMap[modelId] ?? null
        : target?.modelRef ?? selectedRef;
    try {
      if (gateway === 'omniroute') {
        if (omni === null) throw new GatewayError('GATEWAY_UNAVAILABLE', 'OmniRoute gateway is not configured.');
        const result = await omni.submit({
          projectId: input.projectId,
          runtime: 'opencode',
          projectRoot: '',
          resume: false,
          externalSessionId: null,
          modelRef: manualOverride ? bindingRef : null,
          modelId,
          messages: buildMessages(input.continuationPrompt ?? null),
          continuationPrompt: input.continuationPrompt ?? null,
        });
        return {
          session: await getExecutionSession(input.projectId, input.sessionId),
          executionModelRef: result.gatewayModelRef ?? expectedRef,
          response: result.content ?? null,
          failure: null,
          providerRoute: result.providerRoute ?? null,
          providerAttempts: result.providerAttempts ?? [],
        };
      }
      const { session, response } = await launchExecutionSessionThroughOpenCode(
        input.projectId, input.sessionId, input.mode, input.continuationPrompt ?? null, input.captureResponse ?? false, false,
      );
      return {
        session,
        executionModelRef: session.binding?.modelRef ?? expectedRef,
        response,
        failure: null,
        providerRoute: null,
        providerAttempts: [],
      };
    } catch (err) {
      const failure = gatewayErrorFromExecutionFailure(err);
      return {
        session: null,
        executionModelRef: expectedRef,
        response: null,
        failure,
        providerRoute: failure.providerRoute,
        providerAttempts: failure.providerAttempts,
      };
    }
  };

  const recordSuccess = async (
    modelId: string | null,
    executionModelRef: string | null,
    session: ExecutionSession | null,
    response: string | null,
    providerRoute: ProviderRoute | null,
    providerAttempts: ProviderRouteAttempt[],
  ): Promise<SessionGatewayExecutionResult> => {
    if (input.captureResponse && (response === null || response.trim() === '')) {
      const failure = new GatewayError('REQUEST_FAILED', 'Gateway returned no usable response for the live smoke.');
      await appendSessionEvent(input.projectId, input.sessionId, 'runtime_failure', failure.message, null, {
        ...routingMetadata(), failureCode: failure.code,
      });
      return fail(failure);
    }
    const fallbackUsed = attempts.some((attempt) => !attempt.succeeded);
    const firstFailure = attempts.find((attempt) => !attempt.succeeded);
    const fallbackSummary = fallbackUsed
      ? `Fallback used: ${modelLabel(primaryModel, selectedRef)} → ${modelLabel(modelId, executionModelRef)} (${firstFailure?.failureCode ? failureLabel(firstFailure.failureCode) : 'unknown failure'}).`
      : null;
    const metadata: Record<string, string> = {
      ...routingMetadata(),
      primaryModel: primaryModel ?? '',
      fallbackCandidates: fallbackModelIds.join(','),
      attemptedModel: modelId ?? '',
      attemptedGateway: gateway,
      attemptedExecutionRef: executionModelRef ?? '',
      normalizedFailureReason: firstFailure?.failureCode ?? '',
      finalSuccessfulModel: modelId ?? '',
      fallbackUsed: fallbackUsed ? 'true' : 'false',
      attempts: JSON.stringify(attempts),
      selectedGateway: gateway,
      requestedModel: requestedModel ?? '',
      executionModelRef: executionModelRef ?? '',
      gatewayFallback: gatewayFallback ?? '',
      failureCode: '',
      semanticModel: modelId ?? '',
      omnirouteExecutionRef: executionModelRef ?? '',
      providerRoute: JSON.stringify(providerRoute),
      providerRetryAttempts: JSON.stringify(providerAttempts),
      providerRetryCount: String(providerAttempts.filter((attempt) => !attempt.succeeded).length),
    };
    if (fallbackUsed && firstFailure !== undefined && primaryModel !== null && modelId !== null && modelId !== primaryModel) {
      await appendSessionEvent(
        input.projectId,
        input.sessionId,
        'runtime_fallback',
        fallbackSummary ?? `Fallback used: ${modelLabel(primaryModel, selectedRef)} → ${modelLabel(modelId, executionModelRef)}.`,
        null,
        {
          primary_model: primaryModel,
          fallback_model: modelId,
          failure_code: firstFailure.failureCode ?? 'REQUEST_FAILED',
          failure_reason: firstFailure.failureCode ? failureLabel(firstFailure.failureCode) : 'runtime failure',
          gateway,
          execution_ref: executionModelRef ?? '',
          final_model: modelId,
          final_model_ref: executionModelRef ?? '',
        },
      );
    }
    await appendSessionEvent(
      input.projectId,
      input.sessionId,
      'runtime_launch',
      fallbackSummary ?? `Gateway '${gateway}' execution submitted${executionModelRef ? ` (${executionModelRef})` : ''}.`,
      null,
      metadata,
    );
    if (input.captureResponse && response !== null) {
      await appendSessionEvent(
        input.projectId,
        input.sessionId,
        'assistant_note',
        response,
        null,
        { ...routingMetadata(), response: 'true', executionModelRef: executionModelRef ?? '' },
      );
    }
    return {
      ...base,
      gateway,
      requestedModel,
      executionModelRef,
      gatewayFallback,
      failureCode: null,
      session,
      primaryModel,
      finalModel: modelId,
      fallbackUsed,
      fallbackSummary,
      attempts: [...attempts],
      response,
      providerRoute,
      providerAttempts,
    };
  };

  const fail = async (failure: GatewayError): Promise<never> => {
    const fallbackUsed = attempts.some((attempt) => !attempt.succeeded);
    const summary = fallbackUsed
      ? `All approved fallbacks failed: ${attempts.map((attempt) => `${modelLabel(attempt.modelId, attempt.executionModelRef)} (${attempt.failureCode ?? 'success'})`).join(' → ')}.`
      : `${modelLabel(primaryModel, selectedRef)} failed (${failure.code}).`;
    await finishExecutionSession(input.projectId, input.sessionId, 'failed');
    await appendSessionEvent(input.projectId, input.sessionId, 'runtime_failure', summary, null, {
      ...routingMetadata(),
      primaryModel: primaryModel ?? '',
      fallbackCandidates: fallbackModelIds.join(','),
      attemptedModel: attempts.at(-1)?.modelId ?? '',
      attemptedGateway: gateway,
      attemptedExecutionRef: attempts.at(-1)?.executionModelRef ?? '',
      normalizedFailureReason: failure.code,
      finalSuccessfulModel: '',
      fallbackUsed: fallbackUsed ? 'true' : 'false',
      attempts: JSON.stringify(attempts),
      selectedGateway: gateway,
      requestedModel: requestedModel ?? '',
      executionModelRef: attempts.at(-1)?.executionModelRef ?? '',
      gatewayFallback: gatewayFallback ?? '',
      failureCode: failure.code,
      semanticModel: primaryModel ?? '',
      omnirouteExecutionRef: attempts.at(-1)?.executionModelRef ?? '',
      providerRoute: JSON.stringify(attempts.at(-1)?.providerRoute ?? null),
      providerRetryAttempts: JSON.stringify(attempts.flatMap((attempt) => attempt.providerAttempts ?? [])),
      providerRetryCount: String(attempts.reduce((count, attempt) => count + (attempt.providerAttempts?.filter((providerAttempt) => !providerAttempt.succeeded).length ?? 0), 0)),
    });
    throw new GatewayError(failure.code, summary);
  };

  const targets = [
    selection,
    ...fallbackModelIds.map((modelId) => resolveGatewaySelection({
      selectedModelId: modelId,
      recommendation: null,
      defaultModelId: DEFAULT_MODEL_ID,
      availableModelIds,
      profiles,
    })),
  ];

  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    const isFallbackAttempt = index > 0;
    if (target === null) {
      if (isFallbackAttempt) {
        const failure = new GatewayError('INVALID_MODEL_REF', 'Approved fallback model selection could not be resolved.');
        attempts.push({ modelId: null, gateway, executionModelRef: null, failureCode: failure.code, succeeded: false });
        await recordAttemptFailure(gateway, null, null, failure, true);
        return fail(failure);
      }
      const result = await submit(null);
      if (result.failure === null) {
        attempts.push({ modelId: null, gateway, executionModelRef: result.executionModelRef, failureCode: null, succeeded: true, providerRoute: result.providerRoute, providerAttempts: result.providerAttempts });
        return recordSuccess(null, result.executionModelRef, result.session, result.response, result.providerRoute, result.providerAttempts);
      }
      attempts.push({ modelId: null, gateway, executionModelRef: result.executionModelRef, failureCode: result.failure.code, succeeded: false, providerRoute: result.providerRoute, providerAttempts: result.providerAttempts });
      await recordAttemptFailure(gateway, null, result.executionModelRef, result.failure, false, result.providerAttempts, result.providerRoute);
      return fail(result.failure);
    }
    if (isFallbackAttempt) {
      if (gateway === 'direct') await reactivateExecutionSession(input.projectId, input.sessionId);
      try {
        await applySelection(target);
      } catch (err) {
        const failure = gatewayErrorFromExecutionFailure(err);
        attempts.push({ modelId: target.modelId, gateway, executionModelRef: target.modelRef, failureCode: failure.code, succeeded: false });
        await recordAttemptFailure(gateway, target.modelId, target.modelRef, failure, true);
        return fail(failure);
      }
    }
    const result = await submit(target);
    if (result.failure === null) {
      attempts.push({ modelId: target.modelId, gateway, executionModelRef: result.executionModelRef, failureCode: null, succeeded: true, providerRoute: result.providerRoute, providerAttempts: result.providerAttempts });
      return recordSuccess(target.modelId, result.executionModelRef, result.session, result.response, result.providerRoute, result.providerAttempts);
    }
    attempts.push({ modelId: target.modelId, gateway, executionModelRef: result.executionModelRef, failureCode: result.failure.code, succeeded: false, providerRoute: result.providerRoute, providerAttempts: result.providerAttempts });
    await recordAttemptFailure(gateway, target.modelId, result.executionModelRef, result.failure, isFallbackAttempt, result.providerAttempts, result.providerRoute);
    if (!isFallbackEligibleCode(result.failure.code) || index >= targets.length - 1) {
      return fail(result.failure);
    }
  }

  return fail(new GatewayError('REQUEST_FAILED', 'Execution produced no result.'));
}
