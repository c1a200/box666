const CONFIG_EDGE_CACHE_TTL_MS = 30000;
const CACHED_AT_HEADER = 'X-TVBox-Edge-Cached-At';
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
  now?: () => number;
}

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

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header || !etag) return false;
  return header.split(',').some((raw) => {
    const token = raw.trim();
    if (token === '*') return true;
    return (token.startsWith('W/') ? token.slice(2) : token) === etag;
  });
}

function clientHeaders(source: Headers, omitBodyHeaders = false): Headers {
  const headers = new Headers(source);
  headers.delete(CACHED_AT_HEADER);
  if (omitBodyHeaders) headers.delete('Content-Length');
  return headers;
}

function defaultEdgeCache(): EdgeResponseCache | null {
  if (typeof caches === 'undefined') return null;
  const edgeCaches = caches as unknown as { default?: EdgeResponseCache };
  return edgeCaches.default || null;
}

export async function serveConfigWithEdgeCache(
  request: Request,
  executionCtx: EdgeCacheExecutionContext,
  compute: () => Response | Promise<Response>,
  options: ConfigEdgeCacheOptions = {},
): Promise<Response> {
  if (!isConfigEdgeCacheableRequest(request)) return compute();

  const cache = options.cache === undefined ? defaultEdgeCache() : options.cache;
  if (!cache) return compute();

  const now = options.now || Date.now;
  const ttlMs = options.ttlMs ?? CONFIG_EDGE_CACHE_TTL_MS;
  const cacheRequest = new Request(configEdgeCacheUrl(request), { method: 'GET' });

  try {
    const cached = await cache.match(cacheRequest);
    if (cached) {
      const cachedAt = Number(cached.headers.get(CACHED_AT_HEADER));
      const age = now() - cachedAt;
      if (Number.isFinite(cachedAt) && age >= 0 && age < ttlMs) {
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
      await cache.delete(cacheRequest).catch(() => false);
    }
  } catch {
    // Cache API failures must never block config delivery.
  }

  const response = await compute();
  if (response.status !== 200) return response;

  const cloned = response.clone();
  const headers = new Headers(cloned.headers);
  headers.set(CACHED_AT_HEADER, String(now()));
  const cacheable = new Response(cloned.body, {
    status: cloned.status,
    statusText: cloned.statusText,
    headers,
  });
  const putTask = cache.put(cacheRequest, cacheable).catch(() => undefined);
  try {
    executionCtx.waitUntil(putTask);
  } catch {
    void putTask;
  }
  return response;
}
