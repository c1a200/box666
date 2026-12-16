import type { Storage } from './interface';

export interface MemoryCacheEntry {
  value: string | null;
  mtime: number;
  promise?: Promise<string | null>;
}

export type StorageCache = Map<string, MemoryCacheEntry>;

interface ResponseCacheEntry {
  body: string;
  expiresAt: number;
}

// 最终配置响应独立于底层 KV 读缓存计 TTL。底层仍保持短缓存以尽快感知写入，
// 已生成的配置响应可稳定复用 30 秒，并与 HTTP Cache-Control 对齐。
export const RESPONSE_CACHE_TTL_MS = 30000;
const RESPONSE_CACHE_MAX_ENTRIES = 32;

// CF 每次请求都会创建新的 MemoryCachedStorage，但同一 isolate 复用同一个
// StorageCache。把最终配置响应挂在这个共享对象上，才能跨请求命中。
const responseCaches = new WeakMap<StorageCache, Map<string, ResponseCacheEntry>>();

function getResponseCache(cache: StorageCache): Map<string, ResponseCacheEntry> {
  let responseCache = responseCaches.get(cache);
  if (!responseCache) {
    responseCache = new Map();
    responseCaches.set(cache, responseCache);
  }
  return responseCache;
}

function pruneResponseCache(responseCache: Map<string, ResponseCacheEntry>, now: number): void {
  for (const [key, entry] of responseCache) {
    if (entry.expiresAt <= now) responseCache.delete(key);
  }
  while (responseCache.size > RESPONSE_CACHE_MAX_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey === undefined) break;
    responseCache.delete(oldestKey);
  }
}

export class MemoryCachedStorage implements Storage {
  readonly localWriteBackfill: boolean;
  private delegate: Storage;
  private cache: StorageCache;
  private responseCache: Map<string, ResponseCacheEntry>;
  private ttlMs: number;

  constructor(delegate: Storage, ttlMs = 15000, cache: StorageCache = new Map()) {
    this.delegate = delegate;
    this.localWriteBackfill = delegate.localWriteBackfill === true;
    this.ttlMs = ttlMs;
    this.cache = cache;
    this.responseCache = getResponseCache(cache);
  }

  private pruneExpired(now: number): void {
    // 共享缓存会跨请求保留最近访问的键；超过阈值时顺手清理过期项，
    // 避免管理页或代理访问过的长尾键长期占用 Worker 内存。
    if (this.cache.size < 256) return;
    for (const [key, entry] of this.cache) {
      if (!entry.promise && now - entry.mtime >= this.ttlMs) this.cache.delete(key);
    }
  }

  async get(key: string): Promise<string | null> {
    const entry = this.cache.get(key);
    const now = Date.now();
    if (entry && (now - entry.mtime < this.ttlMs)) {
      return entry.value;
    }

    // 同一个 Worker 实例内的并发请求（并发下载/初始化等）
    // 共享一次底层 KV 读取，避免重复等待网络和拖垮 5 秒初始化窗口。
    if (entry?.promise) return entry.promise;

    const pending: MemoryCacheEntry = {
      value: entry?.value ?? null,
      mtime: entry?.mtime ?? 0,
    };
    const promise = this.delegate.get(key)
      .then((val) => {
        // 读取期间若已被 put 覆盖，不能用较旧的读结果回写共享缓存。
        if (this.cache.get(key) === pending) {
          const cachedAt = Date.now();
          this.cache.set(key, { value: val, mtime: cachedAt });
          this.pruneExpired(cachedAt);
        }
        return val;
      })
      .catch((err) => {
        if (this.cache.get(key) === pending) {
          if (entry) {
            this.cache.set(key, { value: entry.value, mtime: entry.mtime });
          } else {
            this.cache.delete(key);
          }
        }
        throw err;
      });

    pending.promise = promise;
    this.cache.set(key, pending);
    return promise;
  }

  async putForced(key: string, value: string): Promise<void> {
    const forced = this.delegate.putForced;
    if (forced) await forced.call(this.delegate, key, value);
    else await this.delegate.put(key, value);
    this.cache.set(key, { value, mtime: Date.now() });
    this.responseCache.clear();
  }

  async put(key: string, value: string): Promise<void> {
    await this.delegate.put(key, value);
    this.cache.set(key, { value, mtime: Date.now() });
    this.responseCache.clear();
  }

  getCachedResponse(key: string): string | null {
    const entry = this.responseCache.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (entry.expiresAt <= now) {
      this.responseCache.delete(key);
      return null;
    }
    // LRU：命中后移到末尾，容量不足时优先淘汰最久未用的响应。
    this.responseCache.delete(key);
    this.responseCache.set(key, entry);
    return entry.body;
  }

  putCachedResponse(key: string, body: string): void {
    const now = Date.now();
    this.responseCache.delete(key);
    this.responseCache.set(key, { body, expiresAt: now + RESPONSE_CACHE_TTL_MS });
    if (this.responseCache.size > RESPONSE_CACHE_MAX_ENTRIES) {
      pruneResponseCache(this.responseCache, now);
    }
  }

  getDiagnostics(): Record<string, unknown> | Promise<Record<string, unknown>> {
    return this.delegate.getDiagnostics?.() ?? { mode: 'direct', remoteConfigured: false };
  }

  // Helper to clear cache (e.g. after sync completion)
  clear(): void {
    this.cache.clear();
    this.responseCache.clear();
  }
}
