import type { Clock } from "@dopusk/core";

export interface RateLimitOptions {
  maxAttempts: number;
  windowMs: number;
  maxKeys?: number;
}

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiter {
  check: (key: string) => RateLimitDecision;
  // Reports the decision `check` would give without recording an attempt.
  peek: (key: string) => RateLimitDecision;
}

const DEFAULT_MAX_KEYS = 10_000;

export function createSlidingWindowRateLimiter(
  clock: Clock,
  options: RateLimitOptions,
): RateLimiter {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts));
  const windowMs = Math.max(1_000, Math.floor(options.windowMs));
  const maxKeys = Math.max(1, Math.floor(options.maxKeys ?? DEFAULT_MAX_KEYS));
  const buckets = new Map<string, number[]>();

  const evictIfNeeded = (nowMs: number): boolean => {
    if (buckets.size < maxKeys) return true;
    const cutoff = nowMs - windowMs;
    for (const [key, timestamps] of buckets) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        buckets.delete(key);
      } else if (active.length !== timestamps.length) {
        buckets.set(key, active);
      }
    }
    if (buckets.size < maxKeys) return true;

    // Evict non-throttled buckets first so active blocks cannot be reset by flooding new keys.
    for (const [key, timestamps] of buckets) {
      if (timestamps.length < maxAttempts) {
        buckets.delete(key);
        if (buckets.size < maxKeys) return true;
      }
    }
    return buckets.size < maxKeys;
  };

  return {
    peek(key: string): RateLimitDecision {
      const nowMs = clock.now().getTime();
      const recent = (buckets.get(key) ?? []).filter((ts) => ts > nowMs - windowMs);
      if (recent.length < maxAttempts) {
        return { allowed: true };
      }
      const retryAfterMs = Math.max(1_000, (recent[0] ?? nowMs) + windowMs - nowMs);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1_000) };
    },
    check(key: string): RateLimitDecision {
      const nowMs = clock.now().getTime();
      const cutoff = nowMs - windowMs;
      const existing = buckets.get(key);
      const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

      if (recent.length >= maxAttempts) {
        buckets.set(key, recent);
        const oldestActive = recent[0] ?? nowMs;
        const retryAfterMs = Math.max(1_000, oldestActive + windowMs - nowMs);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryAfterMs / 1_000),
        };
      }

      if (!existing && !evictIfNeeded(nowMs)) {
        let earliestOldestTs = nowMs;
        for (const timestamps of buckets.values()) {
          const oldest = timestamps[0];
          if (oldest !== undefined && oldest < earliestOldestTs) {
            earliestOldestTs = oldest;
          }
        }
        const retryAfterMs = Math.max(1_000, earliestOldestTs + windowMs - nowMs);
        return {
          allowed: false,
          retryAfterSeconds: Math.ceil(retryAfterMs / 1_000),
        };
      }
      recent.push(nowMs);
      buckets.set(key, recent);
      return { allowed: true };
    },
  };
}
