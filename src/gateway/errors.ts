/**
 * Gateway error normalization (Phase 2.1).
 *
 * Converts transport/provider failures into stable, safe PromptForge gateway
 * error codes. Messages never carry secrets, auth headers, or unbounded
 * provider payloads.
 */

import type { ProviderRoute, ProviderRouteAttempt } from './providerGateway';

export const GATEWAY_ERROR_CODES = [
  'GATEWAY_UNAVAILABLE',
  'AUTH_FAILURE',
  'MODEL_UNAVAILABLE',
  'QUOTA_EXHAUSTED',
  'PROVIDER_UNAVAILABLE',
  'INVALID_MODEL_REF',
  'REQUEST_FAILED',
] as const;
export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number];

/** Failures that may be retried with a router-approved semantic fallback. */
export const FALLBACK_ELIGIBLE_CODES: readonly GatewayErrorCode[] = [
  'GATEWAY_UNAVAILABLE',
  'MODEL_UNAVAILABLE',
  'QUOTA_EXHAUSTED',
  'PROVIDER_UNAVAILABLE',
];

/** Provider retry is narrower than PromptForge semantic-model fallback. */
export const PROVIDER_RETRY_ELIGIBLE_CODES: readonly GatewayErrorCode[] = [
  'GATEWAY_UNAVAILABLE',
  'QUOTA_EXHAUSTED',
  'PROVIDER_UNAVAILABLE',
];

export function isProviderRetryEligibleCode(code: GatewayErrorCode): boolean {
  return PROVIDER_RETRY_ELIGIBLE_CODES.includes(code);
}

export class GatewayError extends Error {
  constructor(
    readonly code: GatewayErrorCode,
    message: string,
    readonly providerAttempts: ProviderRouteAttempt[] = [],
    readonly providerRoute: ProviderRoute | null = null,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export function isGatewayError(err: unknown): err is GatewayError {
  return err instanceof GatewayError;
}

export function isFallbackEligibleCode(code: GatewayErrorCode): boolean {
  return FALLBACK_ELIGIBLE_CODES.includes(code);
}

/** Bound any upstream message so it cannot leak large payloads. */
function clamp(message: string): string {
  const trimmed = message.trim();
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}

function bodyHint(body: string): string {
  return body.toLowerCase();
}

/**
 * Normalize a non-2xx HTTP outcome from an OpenAI-compatible gateway into a
 * GatewayError. Only safe, bounded information is surfaced.
 */
export function gatewayErrorFromStatus(status: number, body: string): GatewayError {
  const hint = bodyHint(body);
  if (status === 401 || status === 403) {
    return new GatewayError('AUTH_FAILURE', 'Gateway rejected the credentials (authentication failure).');
  }
  if (status === 404) {
    return new GatewayError('MODEL_UNAVAILABLE', 'The requested model is not available on the gateway.');
  }
  if (status === 429) {
    return new GatewayError('QUOTA_EXHAUSTED', 'Gateway quota exhausted or rate limit hit.');
  }
  if (status === 400) {
    if (hint.includes('unavailable')) {
      return new GatewayError('MODEL_UNAVAILABLE', 'The requested model is not available on the gateway.');
    }
    if (hint.includes('model')) {
      return new GatewayError('INVALID_MODEL_REF', 'The gateway did not accept the model reference.');
    }
    return new GatewayError('REQUEST_FAILED', `Gateway rejected the request (HTTP 400). ${clamp(body)}`);
  }
  if (status >= 500) {
    return new GatewayError('PROVIDER_UNAVAILABLE', `Gateway provider error (HTTP ${status}).`);
  }
  return new GatewayError('REQUEST_FAILED', `Gateway request failed (HTTP ${status}).`);
}

/** Extract an `HTTP <status>` code from a scrubbed transport message, if present. */
function extractHttpStatus(message: string): number | null {
  const match = /HTTP\s+(\d{3})/i.exec(message);
  if (match === null) return null;
  const status = Number(match[1]);
  return Number.isFinite(status) ? status : null;
}

/**
 * Normalize a thrown transport error (IpcError / provider failure class) into
 * a GatewayError without exposing secrets or headers.
 */
export function gatewayErrorFromTransport(err: unknown): GatewayError {
  const message = err instanceof Error ? err.message : 'Gateway request failed.';
  const cls = (err as { class?: unknown } | null)?.class;
  const lower = message.toLowerCase();

  if (cls === 'auth') {
    return new GatewayError('AUTH_FAILURE', 'Gateway authentication failed.');
  }
  if (cls === 'network' || lower.includes('fetch failed') || lower.includes('timed out')
    || lower.includes('connection failed') || lower.includes('could not be reached')) {
    return new GatewayError('GATEWAY_UNAVAILABLE', 'The gateway could not be reached.');
  }

  // The Rust transport scrubs non-2xx bodies into "HTTP <status> — …".
  const status = extractHttpStatus(message);
  if (status !== null) {
    const mapped = gatewayErrorFromStatus(status, message);
    return mapped;
  }

  if (lower.includes('quota') || lower.includes('rate limit')) {
    return new GatewayError('QUOTA_EXHAUSTED', 'Gateway quota exhausted or rate limit hit.');
  }
  if (cls === 'config') {
    return new GatewayError('GATEWAY_UNAVAILABLE', clamp(message));
  }
  return new GatewayError('REQUEST_FAILED', clamp(message));
}

/** Normalize runtime launch errors before applying model fallback policy. */
export function gatewayErrorFromExecutionFailure(err: unknown): GatewayError {
  if (isGatewayError(err)) return err;
  const message = err instanceof Error ? err.message : 'Gateway request failed.';
  const lower = message.toLowerCase();
  if (lower.includes('quota_exhausted') || lower.includes('quota') || lower.includes('rate limit')) {
    return new GatewayError('QUOTA_EXHAUSTED', 'Gateway quota exhausted or rate limit hit.');
  }
  if (lower.includes('model_unavailable') || lower.includes('model unavailable')
    || lower.includes('provider/model not available')) {
    return new GatewayError('MODEL_UNAVAILABLE', 'The requested model is not available on the gateway.');
  }
  if (lower.includes('provider_unavailable') || lower.includes('provider unavailable')) {
    return new GatewayError('PROVIDER_UNAVAILABLE', 'The upstream provider is temporarily unavailable.');
  }
  if (lower.includes('gateway_unavailable') || lower.includes('gateway unavailable')) {
    return new GatewayError('GATEWAY_UNAVAILABLE', 'The gateway could not be reached.');
  }
  return gatewayErrorFromTransport(err);
}
