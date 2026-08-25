import { z } from 'zod';
import { getAppDb } from '../db/appDb';
import { createSettingsRepository, type SettingsRepository } from '../db/repos/settingsRepo';
import type { QueryRunner } from '../db/runner';
import { invokeIpc } from '../ipc';

/**
 * Gateway settings persistence (Phase 2.1). Non-secret gateway configuration
 * lives in the SQLite `settings` table; the OmniRoute token (when required)
 * lives only in the OS keychain, mirroring the provider-profile secret model.
 * Defaults keep direct execution authoritative: mode 'direct', no secret.
 */

const GATEWAY_KEY = 'gateway.settings';
const OMNIROUTE_TOKEN_ACCOUNT = 'gateway/omniroute';
const OMNIROUTE_HAS_KEY_META = 'gateway.has_key.omniroute';

/** Conventional local OmniRoute base URL; used only when none is configured. */
export const DEFAULT_OMNIROUTE_BASE_URL = 'http://localhost:20128/v1';

export const gatewaySettingsSchema = z
  .object({
    mode: z.enum(['direct', 'omniroute', 'auto']).default('direct'),
    /** OmniRoute OpenAI-compatible base URL; empty = conventional local default. */
    baseUrl: z.string().default(''),
    /** PromptForge catalog model id → OmniRoute execution ref. */
    modelMap: z.record(z.string(), z.string()).default({}),
  })
  .strict();

export type GatewaySettings = z.infer<typeof gatewaySettingsSchema>;

export const DEFAULT_GATEWAY_SETTINGS: GatewaySettings = {
  mode: 'direct',
  baseUrl: '',
  modelMap: {},
};

let testRunner: QueryRunner | null = null;
let cache: GatewaySettings | null = null;

/** Test seam: run against an in-memory database instead of the app DB. */
export function setDbForTests(runner: QueryRunner | null): void {
  testRunner = runner;
}

/** Test helper: drop the in-memory cache so storage is re-read. */
export function resetGatewaySettingsCacheForTests(): void {
  cache = null;
}

async function store(): Promise<SettingsRepository> {
  return createSettingsRepository(testRunner ?? (await getAppDb()));
}

export async function loadGatewaySettings(): Promise<GatewaySettings> {
  if (cache !== null) return cache;
  const raw = await (await store()).get(GATEWAY_KEY);
  if (raw !== null) {
    const parsed = gatewaySettingsSchema.safeParse(raw);
    if (parsed.success) {
      cache = parsed.data;
      return parsed.data;
    }
  }
  cache = { ...DEFAULT_GATEWAY_SETTINGS };
  return cache;
}

export async function saveGatewaySettings(settings: GatewaySettings): Promise<GatewaySettings> {
  const validated = gatewaySettingsSchema.parse(settings);
  await (await store()).set(GATEWAY_KEY, validated);
  cache = validated;
  return validated;
}

/** Base URL to use for OmniRoute: configured value, else the local default. */
export function effectiveOmniRouteBaseUrl(settings: GatewaySettings): string {
  const configured = settings.baseUrl.trim();
  return configured !== '' ? configured.replace(/\/$/, '') : DEFAULT_OMNIROUTE_BASE_URL;
}

/** Keychain account used for the OmniRoute token. */
export function omniRouteTokenAccount(): string {
  return OMNIROUTE_TOKEN_ACCOUNT;
}

/** Save the OmniRoute token to the keychain and record presence metadata. */
export async function saveOmniRouteToken(secret: string): Promise<void> {
  await invokeIpc('keychain_set', { account: OMNIROUTE_TOKEN_ACCOUNT, secret });
  await (await store()).set(OMNIROUTE_HAS_KEY_META, '1');
}

/** Delete the OmniRoute token and clear presence metadata. */
export async function deleteOmniRouteToken(): Promise<boolean> {
  const result = await invokeIpc<boolean>('keychain_delete', { account: OMNIROUTE_TOKEN_ACCOUNT });
  await (await store()).remove(OMNIROUTE_HAS_KEY_META);
  return result;
}

/** Whether an OmniRoute token exists (metadata first, keychain fallback). */
export async function hasOmniRouteToken(): Promise<boolean> {
  const repo = await store();
  const meta = await repo.get(OMNIROUTE_HAS_KEY_META);
  if (meta === '1') return true;
  if (meta === '0') return false;
  const exists = await invokeIpc<boolean>('keychain_has', { account: OMNIROUTE_TOKEN_ACCOUNT });
  await repo.set(OMNIROUTE_HAS_KEY_META, exists ? '1' : '0');
  return exists;
}
