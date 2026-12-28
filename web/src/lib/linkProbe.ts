/**
 * Startup link check. "Not linked" is only ever what the server says: a network
 * error or a proxy error page leaves the answer unknown and is retried, so an
 * outage never sends a linked browser to the pairing screen.
 */
export interface LinkedSessionAnswer {
  authenticated: boolean;
  deviceId?: string | null;
  capabilities?: string[];
}

export const PROBE_TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;

/** Resolves to the server's answer, or null when it is unknown. */
export async function probeLinkedSession(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<LinkedSessionAnswer | null> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await fetchImpl("/api/v1/linked-session", { credentials: "include", signal: abort.signal });
    if (!response.ok) return null;
    const session = await response.json();
    return typeof session?.authenticated === "boolean" ? session as LinkedSessionAnswer : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

interface Timers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: any): void;
}

/** Probes until the server answers. Returns a cancel function. */
export function watchLinkStatus({ onAnswer, onUnreachable, fetchImpl, timers = globalThis }: {
  onAnswer: (session: LinkedSessionAnswer, retried: boolean) => void;
  onUnreachable: () => void;
  fetchImpl?: typeof fetch;
  timers?: Timers;
}): () => void {
  let cancelled = false;
  let retry: unknown;
  let delay = FIRST_RETRY_MS;
  let retried = false;
  const attempt = async () => {
    const session = await probeLinkedSession(fetchImpl);
    if (cancelled) return;
    if (session) return onAnswer(session, retried);
    retried = true;
    onUnreachable();
    retry = timers.setTimeout(() => void attempt(), delay);
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  };
  void attempt();
  return () => {
    cancelled = true;
    timers.clearTimeout(retry);
  };
}
