import { invokeIpc } from '../ipc';
import type { ProviderProfile } from '../schemas/providerProfile';
import { DirectGateway } from './directGateway';
import {
  GatewayError,
  gatewayErrorFromStatus,
  gatewayErrorFromTransport,
  isProviderRetryEligibleCode,
} from './errors';
import { omniRouteTokenAccount } from './gatewaySettings';
import type {
  GatewayAvailability,
  GatewayAvailabilityQuery,
  GatewayChatMessage,
  GatewayExecutionRequest,
  GatewaySubmitResult,
  ProviderRoute,
  ProviderRouteAttempt,
  ProviderRouteState,
  ProviderGateway,
} from './providerGateway';

const MAX_PROVIDER_ATTEMPTS = 3;

/**
 * OmniRoute gateway (Phase 2.1).
 *
 * Submits an already-approved PromptForge execution request to an OmniRoute
 * OpenAI-compatible endpoint. It does NOT reinterpret the task: it sends the
 * approved model reference plus the provided messages/prompt. PromptForge keeps
 * semantic model selection; OmniRoute only chooses the provider/account that
 * serves the requested model. `model: auto` is never used.
 *
 * The call goes through the existing secure transport (`provider_chat`), so the
 * token stays in the keychain and never reaches the webview.
 */

export interface OmniRouteGatewayConfig {
  /** OpenAI-compatible base URL, e.g. http://localhost:20128/v1 */
  baseUrl: string;
  /** PromptForge catalog model id → OmniRoute execution ref. */
  modelMap: Record<string, string>;
  /** Keychain account holding the OmniRoute token (optional for local). */
  keychainAccount?: string;
  timeoutMs?: number;
  maxTokens?: number;
  maxProviderAttempts?: number;
}

interface ChatOutcome {
  status: number;
  body: string;
  latencyMs: number;
}

function stringField(value: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return null;
}

function routeState(value: Record<string, unknown>): ProviderRouteState {
  if (value.available === false) return 'unavailable';
  if (value.quotaExhausted === true || value.quota_exhausted === true) return 'quota_exhausted';
  if (value.authFailure === true || value.auth_failure === true) return 'auth_failure';
  const raw = stringField(value, ['state', 'availability', 'status', 'health'])?.toLowerCase() ?? '';
  if (/(quota|rate)/i.test(raw)) return 'quota_exhausted';
  if (/(auth|credential|unauthor)/i.test(raw)) return 'auth_failure';
  if (/(unavailable|offline|down|failed|error)/i.test(raw)) return 'unavailable';
  if (/(available|active|healthy|ready|online)/i.test(raw) || value.available === true) return 'available';
  return 'unknown';
}

function routeEntries(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item));
  if (typeof payload !== 'object' || payload === null) return [];
  const record = payload as Record<string, unknown>;
  for (const key of ['routes', 'providers', 'data']) {
    const value = record[key];
    if (Array.isArray(value)) return value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item));
  }
  return [];
}

function parseProviderRoute(
  raw: Record<string, unknown>,
  semanticModelId: string,
  fallbackExecutionRef: string,
): ProviderRoute | null {
  const declaredModel = stringField(raw, ['semanticModelId', 'semantic_model_id', 'modelId', 'model_id', 'model']);
  if (declaredModel !== null && declaredModel !== semanticModelId && declaredModel !== fallbackExecutionRef) return null;
  const providerId = stringField(raw, ['providerId', 'provider_id', 'provider', 'providerName', 'provider_name']);
  if (providerId === null) return null;
  return {
    semanticModelId,
    executionRef: stringField(raw, ['executionRef', 'execution_ref', 'modelRef', 'model_ref', 'routeRef', 'route_ref']) ?? fallbackExecutionRef,
    providerId,
    accountId: stringField(raw, ['accountId', 'account_id', 'account', 'accountName', 'account_name']),
    state: routeState(raw),
  };
}

function textContent(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return null;
  const parts = value.map((part) => {
    if (typeof part === 'string') return part;
    if (part && typeof part === 'object') {
      const record = part as Record<string, unknown>;
      return typeof record.text === 'string'
        ? record.text
        : typeof record.content === 'string'
          ? record.content
          : '';
    }
    return '';
  }).filter(Boolean);
  return parts.length > 0 ? parts.join('') : null;
}

function structuredContent(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const choices = Array.isArray(record.choices) ? record.choices : [];
  const firstChoice = choices[0] && typeof choices[0] === 'object'
    ? choices[0] as Record<string, unknown>
    : null;
  const message = firstChoice?.message && typeof firstChoice.message === 'object'
    ? firstChoice.message as Record<string, unknown>
    : null;
  return textContent(message?.content)
    ?? textContent(firstChoice?.text)
    ?? textContent(record.output_text)
    ?? (Array.isArray(record.output)
      ? record.output.map((item) => structuredContent(item)).filter((part): part is string => part !== null).join('') || null
      : null);
}

function extractContent(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    const content = structuredContent(parsed);
    if (content !== null) return content;
  } catch {
    // Some OpenAI-compatible gateways return SSE even for a non-stream request.
  }

  const chunks = body.split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line !== '' && line !== '[DONE]')
    .map((line) => {
      try {
        return structuredContent(JSON.parse(line));
      } catch {
        return null;
      }
    })
    .filter((part): part is string => part !== null);
  return chunks.length > 0 ? chunks.join('') : null;
}

export class OmniRouteGateway implements ProviderGateway {
  readonly id = 'omniroute';

  constructor(private readonly config: OmniRouteGatewayConfig) {}

  get baseUrl(): string {
    return this.config.baseUrl;
  }

  isConfigured(): boolean {
    return this.config.baseUrl.trim() !== '';
  }

  /**
   * Resolve the OmniRoute execution ref for an approved selection. An explicit
   * runtimeModelRef wins; otherwise the PromptForge model id must be present in
   * the configured model map. Never substitutes an arbitrary OmniRoute model.
   */
  resolveOmniRouteRef(modelId: string | null, explicitRef: string | null): string {
    const explicit = explicitRef?.trim();
    if (explicit) return explicit;
    if (modelId !== null && this.config.modelMap[modelId] !== undefined) {
      return this.config.modelMap[modelId];
    }
    throw new GatewayError(
      'INVALID_MODEL_REF',
      `No OmniRoute model reference mapped for '${modelId ?? '<no model>'}'. Configure a model reference mapping.`,
    );
  }

  private buildMessages(request: GatewayExecutionRequest): GatewayChatMessage[] {
    if (request.messages !== undefined && request.messages.length > 0) {
      return request.messages;
    }
    const prompt = request.continuationPrompt?.trim();
    if (prompt) return [{ role: 'user', content: prompt }];
    throw new GatewayError('REQUEST_FAILED', 'OmniRoute submission requires messages or a prompt.');
  }

  private async chat(modelRef: string, messages: GatewayChatMessage[], maxTokens: number): Promise<ChatOutcome> {
    return invokeIpc<ChatOutcome>('provider_chat', {
      baseUrl: this.config.baseUrl,
      modelId: modelRef,
      keychainAccount: this.config.keychainAccount ?? omniRouteTokenAccount(),
      messages,
      temperature: 0.2,
      maxTokens,
      timeoutMs: this.config.timeoutMs ?? 60_000,
      jsonMode: 'off',
      reasoningEffort: 'none',
    });
  }

  /**
   * Read optional OmniRoute provider/account data without sending model tokens.
   * Unsupported control-plane endpoints leave the existing single-route path intact.
   */
  private async discoverProviderRoutes(semanticModelId: string, executionRef: string): Promise<ProviderRoute[] | null> {
    try {
      const response = await fetch(`${this.baseUrl}/providers?model=${encodeURIComponent(executionRef)}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      if (response.status === 404 || response.status === 405) return null;
      if (!response.ok) return null;
      const entries = routeEntries(await response.json());
      return entries
        .map((entry) => parseProviderRoute(entry, semanticModelId, executionRef))
        .filter((route): route is ProviderRoute => route !== null);
    } catch {
      return null;
    }
  }

  async submit(request: GatewayExecutionRequest): Promise<GatewaySubmitResult> {
    if (!this.isConfigured()) {
      throw new GatewayError('GATEWAY_UNAVAILABLE', 'OmniRoute is not configured (missing base URL).');
    }
    const omniRef = this.resolveOmniRouteRef(request.modelId ?? null, request.modelRef);
    const messages = this.buildMessages(request);
    const discovered = await this.discoverProviderRoutes(request.modelId ?? omniRef, omniRef);
    const fallbackRoute: ProviderRoute = {
      semanticModelId: request.modelId ?? omniRef,
      executionRef: omniRef,
      providerId: 'unknown',
      accountId: null,
      state: 'unknown',
    };
    const routes = discovered === null ? [fallbackRoute] : discovered;
    const maxAttempts = Math.max(1, Math.min(MAX_PROVIDER_ATTEMPTS, this.config.maxProviderAttempts ?? MAX_PROVIDER_ATTEMPTS));
    const attempts: ProviderRouteAttempt[] = [];
    let lastFailure: GatewayError | null = null;

    for (const route of routes.slice(0, maxAttempts)) {
      const knownFailure = route.state === 'quota_exhausted'
        ? new GatewayError('QUOTA_EXHAUSTED', 'Provider route quota exhausted.')
        : route.state === 'auth_failure'
          ? new GatewayError('AUTH_FAILURE', 'Provider route authentication failed.')
          : route.state === 'unavailable'
            ? new GatewayError('PROVIDER_UNAVAILABLE', 'Provider route is unavailable.')
            : null;
      if (knownFailure !== null) {
        attempts.push({ route, failureCode: knownFailure.code, succeeded: false });
        lastFailure = knownFailure;
        if (!isProviderRetryEligibleCode(knownFailure.code)) break;
        continue;
      }
      try {
        const outcome = await this.chat(route.executionRef, messages, this.config.maxTokens ?? 4096);
        if (outcome.status < 200 || outcome.status >= 300) {
          throw gatewayErrorFromStatus(outcome.status, outcome.body);
        }
        attempts.push({ route, failureCode: null, succeeded: true });
        return {
          started: true,
          pid: null,
          exitCode: null,
          stderr: null,
          gatewayModelRef: route.executionRef,
          content: extractContent(outcome.body),
          providerRoute: route,
          providerAttempts: attempts,
        };
      } catch (err) {
        const failure = err instanceof GatewayError ? err : gatewayErrorFromTransport(err);
        attempts.push({ route, failureCode: failure.code, succeeded: false });
        lastFailure = failure;
        if (!isProviderRetryEligibleCode(failure.code)) break;
      }
    }
    const failure = lastFailure ?? new GatewayError('PROVIDER_UNAVAILABLE', 'No compatible OmniRoute provider route is available.');
    throw new GatewayError(failure.code, failure.message, attempts, attempts.at(-1)?.route ?? null);
  }

  async availability(query: GatewayAvailabilityQuery): Promise<GatewayAvailability> {
    if (!this.isConfigured()) {
      return { available: false, reason: 'OmniRoute is not configured (missing base URL).' };
    }
    // Without a specific model there is nothing to probe; report configured.
    if (query.modelId == null) {
      return { available: true, reason: null };
    }
    let omniRef: string;
    try {
      omniRef = this.resolveOmniRouteRef(query.modelId, query.modelRef);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid model reference.';
      return { available: false, reason: message };
    }
    // Prefer a non-generative model-catalog check when the gateway supports it,
    // so availability does not spend a model-generation request.
    const catalog = await this.listModels();
    if (catalog !== null) {
      return catalog.has(omniRef)
        ? { available: true, reason: null }
        : { available: false, reason: `MODEL_UNAVAILABLE: '${omniRef}' is not in the OmniRoute model catalog.` };
    }

    // Fallback when no catalog/health endpoint is available: minimal probe.
    try {
      const outcome = await this.chat(omniRef, [{ role: 'user', content: 'ping' }], 1);
      if (outcome.status >= 200 && outcome.status < 300) {
        return { available: true, reason: null };
      }
      const failure = gatewayErrorFromStatus(outcome.status, outcome.body);
      return { available: false, reason: `${failure.code}: ${failure.message}` };
    } catch (err) {
      const failure = err instanceof GatewayError ? err : gatewayErrorFromTransport(err);
      return { available: false, reason: `${failure.code}: ${failure.message}` };
    }
  }

  /**
   * List OmniRoute model ids via the non-generative catalog endpoint. This is a
   * secret-free, content-free read (no API key, no user content), so it is made
   * directly; it returns null when the endpoint is unsupported/unreachable, in
   * which case callers fall back to the minimal chat probe.
   */
  async listModels(): Promise<Set<string> | null> {
    try {
      const response = await fetch(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      if (!response.ok) return null;
      const parsed = (await response.json()) as { data?: Array<{ id?: unknown }> };
      const ids = (parsed.data ?? [])
        .map((model) => model.id)
        .filter((id): id is string => typeof id === 'string');
      return new Set(ids);
    } catch {
      return null;
    }
  }

  runtimeRef(modelId: string, _profiles: ProviderProfile[]): string | null {
    return this.config.modelMap[modelId] ?? null;
  }
}

export interface ProviderGatewayOptions {
  /** Gateway selection mode; defaults to 'direct'. */
  mode?: 'direct' | 'omniroute' | 'auto';
  omniRouteBaseUrl?: string | null;
  omniRouteModelMap?: Record<string, string>;
  /** Injected for tests/automation: precomputed OmniRoute availability. */
  omniRouteAvailable?: boolean;
}

/**
 * Resolve the active provider gateway. Direct is the default and is returned
 * unless OmniRoute is explicitly selected. In 'auto' mode OmniRoute is used
 * only when it is configured AND reported available; otherwise Direct is used.
 * This performs no network I/O itself — availability is supplied by the caller
 * so health checks are not made in a tight loop.
 */
export function resolveProviderGateway(options: ProviderGatewayOptions = {}): ProviderGateway {
  const mode = options.mode ?? 'direct';
  if (mode === 'direct') return new DirectGateway();

  const baseUrl = options.omniRouteBaseUrl?.trim() ?? '';
  const configured = baseUrl !== '';

  if (mode === 'omniroute') {
    if (!configured) {
      throw new GatewayError('GATEWAY_UNAVAILABLE', 'OmniRoute mode selected but no base URL is configured.');
    }
    return new OmniRouteGateway({ baseUrl, modelMap: options.omniRouteModelMap ?? {} });
  }

  // auto: OmniRoute only when explicitly configured and available.
  if (configured && options.omniRouteAvailable === true) {
    return new OmniRouteGateway({ baseUrl, modelMap: options.omniRouteModelMap ?? {} });
  }
  return new DirectGateway();
}
