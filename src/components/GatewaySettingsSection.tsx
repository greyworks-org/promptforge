import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_GATEWAY_SETTINGS,
  DEFAULT_OMNIROUTE_BASE_URL,
  deleteOmniRouteToken,
  hasOmniRouteToken,
  loadGatewaySettings,
  saveGatewaySettings,
  saveOmniRouteToken,
} from '../gateway/gatewaySettings';
import type { GatewayMode } from '../gateway/providerGateway';

/**
 * Minimal gateway settings (Phase 2.1): select the provider gateway mode and
 * configure the OmniRoute endpoint. The OmniRoute token is stored in the OS
 * keychain only. Direct remains the default.
 */

const inputClass = 'w-full rounded-md border border-zinc-300 px-2 py-1.5 text-sm focus:border-zinc-500 focus:outline-none';

export function GatewaySettingsSection() {
  const [mode, setMode] = useState<GatewayMode>(DEFAULT_GATEWAY_SETTINGS.mode);
  const [baseUrl, setBaseUrl] = useState('');
  const [modelMapText, setModelMapText] = useState('{}');
  const [token, setToken] = useState('');
  const [tokenStored, setTokenStored] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      try {
        const [settings, stored] = await Promise.all([loadGatewaySettings(), hasOmniRouteToken()]);
        if (cancelled) return;
        setMode(settings.mode);
        setBaseUrl(settings.baseUrl);
        setModelMapText(JSON.stringify(settings.modelMap, null, 2));
        setTokenStored(stored);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Gateway settings failed to load.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshTokenState = useCallback(async () => {
    try {
      setTokenStored(await hasOmniRouteToken());
    } catch {
      /* non-fatal */
    }
  }, []);

  const save = async () => {
    setError(null);
    setStatus(null);
    try {
      let modelMap: Record<string, string> = {};
      if (modelMapText.trim() !== '') {
        const parsed: unknown = JSON.parse(modelMapText);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('Model map must be a JSON object of model id → OmniRoute reference.');
        }
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value !== 'string') {
            throw new Error(`Model map value for '${key}' must be a string.`);
          }
          modelMap[key] = value;
        }
      }
      await saveGatewaySettings({ mode, baseUrl, modelMap });
      if (token.trim() !== '') {
        await saveOmniRouteToken(token.trim());
        setToken('');
      }
      await refreshTokenState();
      setStatus('Gateway settings saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gateway settings could not be saved.');
    }
  };

  const removeToken = async () => {
    setError(null);
    setStatus(null);
    try {
      await deleteOmniRouteToken();
      await refreshTokenState();
      setStatus('OmniRoute token removed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Token removal failed.');
    }
  };

  return (
    <div className="border-t border-zinc-200 pt-4">
      <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Provider gateway</p>
      <p className="mt-1 text-sm text-zinc-500">
        Route execution through the direct runtime (default) or an OmniRoute
        OpenAI-compatible endpoint. PromptForge keeps model selection authority.
      </p>

      <div className="mt-3 grid gap-4">
        <div className="grid gap-1 text-sm">
          <span className="font-medium">Gateway mode</span>
          <select className={inputClass} value={mode} onChange={(e) => setMode(e.target.value as GatewayMode)}>
            <option value="direct">Direct (default)</option>
            <option value="omniroute">OmniRoute</option>
            <option value="auto">Auto (OmniRoute if healthy, else Direct)</option>
          </select>
        </div>

        <div className="grid gap-1 text-sm">
          <span className="font-medium">OmniRoute base URL</span>
          <input
            className={inputClass}
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={DEFAULT_OMNIROUTE_BASE_URL}
          />
        </div>

        <div className="grid gap-1 text-sm">
          <span className="font-medium">OmniRoute token (optional, keychain)</span>
          <div className="flex items-center gap-2">
            <input
              className={inputClass}
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={tokenStored ? 'Token stored in keychain' : 'Paste token (stored in keychain)'}
            />
            {tokenStored && (
              <button type="button" onClick={removeToken} className="rounded border border-zinc-300 px-2 py-1.5 text-xs">
                Remove
              </button>
            )}
          </div>
        </div>

        <div className="grid gap-1 text-sm">
          <span className="font-medium">Model reference map (JSON)</span>
          <textarea
            className={`${inputClass} font-mono text-xs`}
            rows={4}
            value={modelMapText}
            onChange={(e) => setModelMapText(e.target.value)}
            placeholder={'{\n  "qwen-3.8-max": "provider/omniroute-ref"\n}'}
          />
          <span className="text-xs text-zinc-400">
            Maps a PromptForge model id to the OmniRoute execution reference. No mapping → clear error.
          </span>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={save}
            disabled={loading}
            className="rounded bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
          >
            Save gateway settings
          </button>
          {status !== null && <span className="text-sm text-emerald-600">{status}</span>}
          {error !== null && <span className="text-sm text-red-600">{error}</span>}
        </div>
      </div>
    </div>
  );
}
