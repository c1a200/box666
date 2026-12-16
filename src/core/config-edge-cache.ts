const CONFIG_EDGE_CACHE_TTL_MS = 30000;
// 空闲超过新鲜期后仍先返回旧正文并后台刷新，避免低访问频率下每次下载都冷启动。
// 旧正文保留 30 分钟，限制跨实例缓存失效时可能读到旧配置的时间。
const CONFIG_EDGE_STALE_TTL_MS = 30 * 60 * 1000;
const CACHED_AT_HEADER = 'X-TVBox-Edge-Cached-At';
const ORIGIN_CACHE_CONTROL_HEADER = 'X-TVBox-Origin-Cache-Control';
const CONFIG_PATH_RE = /^(?:\/|\/(?:index\.json|config-full\.json)|\/auth\/[^/]+(?:\/(?:index\.json|config-full\.json))?\/?)$/;

export interface EdgeResponseCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  delete(request: Request): Promise<boolean>;
}

export interface EdgeCacheExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ConfigEdgeCacheOptions {
  cache?: EdgeResponseCache | null;
  ttlMs?: number;
  staleWhileRevalidateMs?: number;
  now?: () => number;
}

type ConfigCompute = (request?: Request) => Response | Promise<Response>;

export function isConfigEdgeCacheableRequest(request: Request): boolean {
  if (request.method !== 'GET') return false;
  try {
    return CONFIG_PATH_RE.test(new URL(request.url).pathname);
  } catch {
    return false;
  }
}

export function configEdgeCacheUrl(request: Request): string {
  const url = new URL(request.url);
  url.search = '';
  url.hash = '';
  return url.toString();
}

function backgroundRefreshRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of [
    'if-match',
    'if-none-match',
    'if-modified-since',
    'if-unmodified-since',
    'range',
    'if-range',
  ]) {
    headers.delete(name);
  }
  return new Request(configEdgeCacheUrl(request), {
    method: 'GET',
    headers,
  });
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header || !etag) return false;
  const normalizedEtag = etag.trim().replace(/^W\//, '');
  return header.split(',').some((raw) => {
    const token = raw.trim();
    if (token === '*') return true;
    return token.replace(/^W\//, '') === normalizedEtag;
  });
}

function clientHeaders(source: Headers, omitBodyHeaders = false): Headers {
  const headers = new Headers(source);
  headers.delete(CACHED_AT_HEADER);
  const originalCacheControl = headers.get(ORIGIN_CACHE_CONTROL_HEADER);
  headers.delete(ORIGIN_CACHE_CONTROL_HEADER);
  if (originalCacheControl !== null) headers.set('Cache-Control', originalCacheControl);
  if (omitBodyHeaders) headers.delete('Content-Length');
  return headers;
}

function defaultEdgeCache(): EdgeResponseCache | null {
  if (typeof caches === 'undefined') return null;
  const edgeCaches = caches as unknown as { default?: EdgeResponseCache };
  return edgeCaches.default || null;
}

const pendingRefreshes = new WeakMap<EdgeResponseCache, Map<string, Promise<void>>>();

function pendingRefreshesFor(cache: EdgeResponseCache): Map<string, Promise<void>> {
  let pending = pendingRefreshes.get(cache);
  if (!pending) {
    pending = new Map();
    pendingRefreshes.set(cache, pending);
  }
  return pending;
}

function cacheableResponse(
  response: Response,
  cachedAt: number,
  ttlMs: number,
  staleMs: number,
): Response {
  const cloned = response.clone();
  const headers = new Headers(cloned.headers);
  const originalCacheControl = headers.get('Cache-Control');
  if (originalCacheControl !== null) {
    headers.set(ORIGIN_CACHE_CONTROL_HEADER, originalCacheControl);
  }
  const storageTtlMs = Math.max(1, ttlMs) + Math.max(0, staleMs);
  headers.set('Cache-Control', `public, max-age=${Math.ceil(storageTtlMs / 1000)}`);
  headers.set(CACHED_AT_HEADER, String(cachedAt));
  return new Response(cloned.body, {
    status: cloned.status,
    statusText: cloned.statusText,
    headers,
  });
}

function responseFromCache(
  request: Request,
  cached: Response,
): Response {
  const etag = cached.headers.get('ETag') || '';
  if (matchesIfNoneMatch(request.headers.get('If-None-Match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: clientHeaders(cached.headers, true),
    });
  }
  return new Response(cached.body, {
    status: cached.status,
    statusText: cached.statusText,
    headers: clientHeaders(cached.headers),
  });
}

function waitUntil(executionCtx: EdgeCacheExecutionContext, task: Promise<void>): void {
  try {
    executionCtx.waitUntil(task);
  } catch {
    void task;
  }
}

function refreshCacheInBackground(
  cache: EdgeResponseCache,
  cacheRequest: Request,
  compute: ConfigCompute,
  refreshRequest: Request,
  executionCtx: EdgeCacheExecutionContext,
  now: () => number,
  ttlMs: number,
  staleMs: number,
): void {
  const pending = pendingRefreshesFor(cache);
  const key = cacheRequest.url;
  if (pending.has(key)) return;

  let task!: Promise<void>;
  task = (async () => {
    const response = await compute(refreshRequest);
    if (response.status !== 200) {
      try {
        await response.body?.cancel();
      } catch {
        // The background refresh is best effort.
      }
      return;
    }
    const cacheable = cacheableResponse(response, now(), ttlMs, staleMs);
    await cache.put(cacheRequest, cacheable);
  })()
    .catch(() => undefined)
    .finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });
  pending.set(key, task);
  waitUntil(executionCtx, task);
}

export async function serveConfigWithEdgeCache(
  request: Request,
  executionCtx: EdgeCacheExecutionContext,
  compute: ConfigCompute,
  options: ConfigEdgeCacheOptions = {},
): Promise<Response> {
  if (!isConfigEdgeCacheableRequest(request)) return compute(request);

  const cache = options.cache === undefined ? defaultEdgeCache() : options.cache;
  if (!cache) return compute(request);

  const now = options.now || Date.now;
  const ttlMs = options.ttlMs ?? CONFIG_EDGE_CACHE_TTL_MS;
  const staleMs = options.staleWhileRevalidateMs ?? CONFIG_EDGE_STALE_TTL_MS;
  const cacheRequest = new Request(configEdgeCacheUrl(request), { method: 'GET' });

  try {
    const cached = await cache.match(cacheRequest);
    if (cached) {
      const cachedAt = Number(cached.headers.get(CACHED_AT_HEADER));
      const age = now() - cachedAt;
      if (Number.isFinite(cachedAt) && age >= 0 && age < ttlMs) {
        return responseFromCache(request, cached);
      }
      if (Number.isFinite(cachedAt) && age >= ttlMs && age < ttlMs + staleMs) {
        refreshCacheInBackground(
          cache,
          cacheRequest,
          compute,
          backgroundRefreshRequest(request),
          executionCtx,
          now,
          ttlMs,
          staleMs,
        );
        return responseFromCache(request, cached);
      }
      await cache.delete(cacheRequest).catch(() => false);
    }
  } catch {
    // Cache API failures must never block config delivery.
  }

  const response = await compute(request);
  if (response.status !== 200) return response;

  const cacheable = cacheableResponse(response, now(), ttlMs, staleMs);
  const putTask = cache.put(cacheRequest, cacheable).catch(() => undefined);
  waitUntil(executionCtx, putTask);
  return response;
}
