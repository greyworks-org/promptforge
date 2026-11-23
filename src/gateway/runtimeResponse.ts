const MAX_RESPONSE_LENGTH = 32_000;

function bounded(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return trimmed.slice(0, MAX_RESPONSE_LENGTH);
}

function textFromEvent(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  if (event.type !== 'text') return null;
  const part = event.part;
  if (typeof part === 'object' && part !== null && !Array.isArray(part)) {
    const text = (part as Record<string, unknown>).text;
    return typeof text === 'string' ? text : null;
  }
  return typeof event.text === 'string' ? event.text : null;
}

function isProgressHandoff(value: string): boolean {
  return /(^|\n)## Objective\b/i.test(value)
    && /(^|\n)## Work State\b/i.test(value)
    && /(^|\n)## Next Move\b/i.test(value);
}

function containsRuntimeFailure(value: unknown): string | null {
  if (typeof value === 'string') {
    if (/(rate limit|too many requests|tokens per min|http\s*429|status\s*429)/i.test(value)) {
      return 'Provider rate limit reached.';
    }
    if (/(invalid api key|unauthorized|authentication failed|http\s*401|status\s*401)/i.test(value)) {
      return 'Provider authentication failed.';
    }
    if (/(model.*(not found|unavailable)|http\s*404|status\s*404)/i.test(value)) {
      return 'Provider model unavailable.';
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const result = containsRuntimeFailure(item);
      if (result !== null) return result;
    }
    return null;
  }
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) {
      const result = containsRuntimeFailure(item);
      if (result !== null) return result;
    }
  }
  return null;
}

/** Extracts only safe provider failure categories from OpenCode JSON output. */
export function extractRuntimeFailure(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
        const result = containsRuntimeFailure(parsed);
        if (result !== null) return result;
      }
    } catch {
      // Runtime output is parsed as JSON-lines; ignore malformed progress lines.
    }
  }
  return null;
}

/** Extract only assistant text events from OpenCode's JSON-lines output. */
export function extractRuntimeResponse(stdout: string): string | null {
  const parts: string[] = [];
  let parsedEvent = false;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed);
      parsedEvent = true;
      const text = textFromEvent(parsed);
      if (text !== null) parts.push(text);
    } catch {
      // A non-JSON line is handled by the plain-output fallback below.
    }
  }
  const eventResponse = bounded(parts.filter((part) => !isProgressHandoff(part)).join(''));
  if (eventResponse !== null) return eventResponse;
  return parsedEvent ? null : bounded(stdout);
}
