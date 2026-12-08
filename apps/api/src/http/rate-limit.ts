import type { Clock } from "@dopusk/core";

export interface RateLimitOptions {
  maxAttempts: number;
  windowMs: number;
  maxKeys?: number;
}

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiter {
  check: (key: string) => RateLimitDecision;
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

  const evictIfNeeded = (nowMs: number): void => {
    if (buckets.size < maxKeys) return;
    const cutoff = nowMs - windowMs;
    for (const [key, timestamps] of buckets) {
      const latest = timestamps[timestamps.length - 1];
      if (latest === undefined || latest <= cutoff) {
        buckets.delete(key);
      }
    }
    while (buckets.size >= maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  };

  return {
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

      if (!existing) {
        evictIfNeeded(nowMs);
      }
      recent.push(nowMs);
      buckets.set(key, recent);
      return { allowed: true };
    },
  };
}
