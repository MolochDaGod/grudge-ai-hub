/**
 * retry.ts — exponential backoff with jitter and classification-aware giving up.
 *
 * Retrying every error wastes quota and amplifies outages. This retries ONLY:
 *   - 408, 425, 429, 500, 502, 503, 504 (transient)
 *   - fetch "Failed to fetch" / network errors
 *   - AbortError only if we haven't reached the deadline
 * It does NOT retry:
 *   - 400, 401, 403, 404 (client errors — more retries won't help)
 *   - content filter rejections (model-specific detection)
 *   - breaker-open errors
 */

export interface RetryOpts {
  /** Max attempts including the first. Default 4. */
  attempts?: number;
  /** Initial delay in ms before the second attempt. Default 300. */
  baseMs?: number;
  /** Cap on any single delay. Default 8_000. */
  capMs?: number;
  /** Overall deadline — stop retrying past this many ms total. Default 20_000. */
  deadlineMs?: number;
  /** Jitter factor 0..1. Default 0.3 (±30%). */
  jitter?: number;
  /** Optional: called before each wait so you can log / breaker.failure(). */
  onRetry?: (attempt: number, err: unknown, waitMs: number) => void | Promise<void>;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 410, 422]);

function isRetryable(err: unknown): boolean {
  if (!err) return false;
  const e = err as { status?: number; name?: string; message?: string };
  if (typeof e.status === "number") {
    if (NON_RETRYABLE_STATUS.has(e.status)) return false;
    if (RETRYABLE_STATUS.has(e.status)) return true;
  }
  const msg = String(e.message || e || "").toLowerCase();
  if (msg.includes("breaker open")) return false;
  if (msg.includes("content filter") || msg.includes("content_filter")) return false;
  // network-ish errors
  if (/failed to fetch|econn|etimedout|network|fetch failed|socket hang up/.test(msg)) return true;
  return false;
}

export async function retry<T>(fn: () => Promise<T>, opts: RetryOpts = {}): Promise<T> {
  const attempts  = opts.attempts  ?? 4;
  const baseMs    = opts.baseMs    ?? 300;
  const capMs     = opts.capMs     ?? 8_000;
  const deadline  = Date.now() + (opts.deadlineMs ?? 20_000);
  const jitter    = opts.jitter    ?? 0.3;

  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (!isRetryable(e)) throw e;
      if (i === attempts) break;

      // exponential with jitter
      const expo = Math.min(capMs, baseMs * Math.pow(2, i - 1));
      const jit = expo * jitter * (Math.random() * 2 - 1);
      const waitMs = Math.max(50, Math.round(expo + jit));
      if (Date.now() + waitMs >= deadline) break;

      await opts.onRetry?.(i, e, waitMs);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}
