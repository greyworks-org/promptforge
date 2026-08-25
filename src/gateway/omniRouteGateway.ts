import { invokeIpc } from '../ipc';
import type { ProviderProfile } from '../schemas/providerProfile';
import { DirectGateway } from './directGateway';
import {
  GatewayError,
  gatewayErrorFromStatus,
  gatewayErrorFromTransport,
} from './errors';
import { omniRouteTokenAccount } from './gatewaySettings';
import type {
  GatewayAvailability,
  GatewayAvailabilityQuery,
  GatewayChatMessage,
  GatewayExecutionRequest,
  GatewaySubmitResult,
  ProviderGateway,
} from './providerGateway';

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
}

interface ChatOutcome {
  status: number;
  body: string;
  latencyMs: number;
}

function extractContent(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = parsed.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : null;
  } catch {
    return null;
  }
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

  async submit(request: GatewayExecutionRequest): Promise<GatewaySubmitResult> {
    if (!this.isConfigured()) {
      throw new GatewayError('GATEWAY_UNAVAILABLE', 'OmniRoute is not configured (missing base URL).');
    }
    const omniRef = this.resolveOmniRouteRef(request.modelId ?? null, request.modelRef);
    const messages = this.buildMessages(request);
    try {
      const outcome = await this.chat(omniRef, messages, this.config.maxTokens ?? 4096);
      if (outcome.status < 200 || outcome.status >= 300) {
        throw gatewayErrorFromStatus(outcome.status, outcome.body);
      }
      return {
        started: true,
        pid: null,
        exitCode: null,
        stderr: null,
        gatewayModelRef: omniRef,
        content: extractContent(outcome.body),
      };
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      throw gatewayErrorFromTransport(err);
    }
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
