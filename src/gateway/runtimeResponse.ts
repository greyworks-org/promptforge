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
  const eventResponse = bounded(parts.join(''));
  if (eventResponse !== null) return eventResponse;
  return parsedEvent ? null : bounded(stdout);
}
