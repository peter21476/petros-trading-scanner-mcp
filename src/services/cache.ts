interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  storedAt: number;
}

const store = new Map<string, CacheEntry<unknown>>();

export const CACHE_TTL = {
  MARKET_DATA_MS: 5 * 60 * 1000,
  DAILY_REPORT_MS: 15 * 60 * 1000,
} as const;

/** Prior-session fallbacks must not stick around for the normal market-data TTL. */
export const DEGRADED_CACHE_TTL_MS = 15_000;

export async function getCached<T>(
  key: string,
  ttlMs: number,
  fetcher: () => Promise<T>,
  options?: {
    skipCacheWhen?: (value: T) => boolean;
    /** Overrides ttlMs. Return 0 to skip the cache. */
    ttlForValue?: (value: T) => number;
  },
): Promise<T> {
  const now = Date.now();
  const existing = store.get(key);

  if (existing && existing.expiresAt > now) {
    return existing.value as T;
  }

  const value = await fetcher();
  const ttl = options?.ttlForValue?.(value) ?? ttlMs;
  if (ttl > 0 && !options?.skipCacheWhen?.(value)) {
    store.set(key, { value, expiresAt: now + ttl, storedAt: now });
  }
  return value;
}

export interface CachedResult<T> {
  data: T;
  fromCache: boolean;
  cachedAt: string | null;
}

/** Fetch with TTL cache and metadata for research-tool envelopes. */
export async function getCachedWithMeta<T>(
  key: string,
  ttlMs: number,
  fetcher: () => Promise<T>,
  options?: {
    skipCacheWhen?: (value: T) => boolean;
    /** Overrides ttlMs. Return 0 to skip the cache. */
    ttlForValue?: (value: T) => number;
  },
): Promise<CachedResult<T>> {
  const now = Date.now();
  const existing = store.get(key);

  if (existing && existing.expiresAt > now) {
    return {
      data: existing.value as T,
      fromCache: true,
      cachedAt: new Date(existing.storedAt).toISOString(),
    };
  }

  const data = await fetcher();
  const ttl = options?.ttlForValue?.(data) ?? ttlMs;
  if (ttl > 0 && !options?.skipCacheWhen?.(data)) {
    store.set(key, { value: data, expiresAt: now + ttl, storedAt: now });
  }
  return { data, fromCache: false, cachedAt: null };
}

export function clearCache(): void {
  store.clear();
}
