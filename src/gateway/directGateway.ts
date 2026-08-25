import { catalogModel, runtimeModelRef } from '../models/catalog';
import type { ProviderProfile } from '../schemas/providerProfile';
import { getOpenCodeModelDiscovery } from '../services/opencodeModels';
import { detectRuntime, launchRuntimeProcess } from '../services/runtimeService';
import type {
  GatewayAvailability,
  GatewayAvailabilityQuery,
  GatewayExecutionRequest,
  GatewaySubmitResult,
  ProviderGateway,
} from './providerGateway';

/**
 * DirectGateway (Phase 2).
 *
 * Wraps the existing direct execution path exactly: it delegates to the same
 * runtime launch / detection / model-discovery primitives the current path uses,
 * so behavior is unchanged and no new process model is introduced. This is the
 * production gateway for this phase.
 */
export class DirectGateway implements ProviderGateway {
  readonly id = 'direct';

  async submit(request: GatewayExecutionRequest): Promise<GatewaySubmitResult> {
    const result = await launchRuntimeProcess({
      runtime: request.runtime,
      projectId: request.projectId,
      projectRoot: request.projectRoot,
      resume: request.resume,
      externalSessionId: request.externalSessionId,
      modelRef: request.modelRef,
      continuationPrompt: request.continuationPrompt ?? null,
    });
    return {
      started: result.started,
      pid: result.pid,
      exitCode: result.exitCode,
      stderr: result.stderr,
    };
  }

  async availability(query: GatewayAvailabilityQuery): Promise<GatewayAvailability> {
    const detection = await detectRuntime(query.runtime);
    if (!detection.installed) {
      return { available: false, reason: detection.error ?? `${query.runtime} is not installed.` };
    }
    // OpenCode also requires the selected provider/model to be present in its
    // catalog; this mirrors the existing launch-time availability check.
    if (query.runtime === 'opencode' && query.modelRef !== null && query.projectId != null) {
      const discovery = await getOpenCodeModelDiscovery(query.projectId, query.modelRef);
      const selected = discovery.models.find((model) => model.modelRef === query.modelRef);
      if (selected === undefined || (!selected.available && !selected.configured)) {
        return { available: false, reason: `Provider/model not available: ${query.modelRef}` };
      }
    }
    return { available: true, reason: null };
  }

  runtimeRef(modelId: string, profiles: ProviderProfile[]): string | null {
    return runtimeModelRefForModel(modelId, profiles);
  }
}

/**
 * Resolve the runtime model reference for a catalog model from its provider
 * profile. Mirrors the catalog's profile matching; returns null when the model
 * or a configured profile is unknown.
 */
export function runtimeModelRefForModel(modelId: string, profiles: ProviderProfile[]): string | null {
  const model = catalogModel(modelId);
  if (model === null) return null;
  const profile = profiles.find((candidate) => candidate.providerId === model.providerId
    || (candidate.providerId === undefined && candidate.label.toLowerCase().includes(model.providerId)));
  if (profile === undefined) return null;
  return runtimeModelRef(profile);
}
