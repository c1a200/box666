const fs = require('fs');
const path = require('path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, '.tmp-regression-build');
fs.mkdirSync(outDir, { recursive: true });
const outfile = path.join(outDir, 'config-edge-cache.cjs');

buildSync({
  entryPoints: [path.join(root, 'src/core/config-edge-cache.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile,
});

const {
  configEdgeCacheUrl,
  isConfigEdgeCacheableRequest,
  serveConfigWithEdgeCache,
} = require(outfile);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

class MemoryEdgeCache {
  constructor() {
    this.entries = new Map();
  }

  async match(request) {
    const entry = this.entries.get(request.url);
    return entry ? entry.clone() : undefined;
  }

  async put(request, response) {
    this.entries.set(request.url, response.clone());
  }

  async delete(request) {
    return this.entries.delete(request.url);
  }
}

function createContext() {
  const tasks = [];
  return {
    tasks,
    waitUntil(promise) {
      tasks.push(promise);
    },
  };
}

async function flush(context) {
  await Promise.all(context.tasks.splice(0));
}

(async () => {
  {
    const cacheable = [
      'https://box.example/',
      'https://box.example/index.json',
      'https://box.example/config-full.json',
      'https://box.example/auth/code-a',
      'https://box.example/auth/code-a/',
      'https://box.example/auth/code-a/index.json',
      'https://box.example/auth/code-a/config-full.json',
    ];
    for (const url of cacheable) {
      assert(isConfigEdgeCacheableRequest(new Request(url)), url + ' must be edge-cacheable');
    }
    const nonCacheable = [
      new Request('https://box.example/', { method: 'POST' }),
      new Request('https://box.example/live'),
      new Request('https://box.example/admin'),
      new Request('https://box.example/auth/code-a/live'),
      new Request('https://box.example/auth/code-a/other.json'),
    ];
    for (const request of nonCacheable) {
      assert(!isConfigEdgeCacheableRequest(request), new URL(request.url).pathname + ' must bypass config edge cache');
    }
    assert(
      configEdgeCacheUrl(new Request('https://box.example/config-full.json?cachebuster=1')) ===
        'https://box.example/config-full.json',
      'config cache URLs must ignore query strings',
    );
  }

  {
    const cache = new MemoryEdgeCache();
    const context = createContext();
    let now = 1000;
    let calls = 0;
    const compute = async () => {
      calls++;
      return new Response('{"sites":[{"key":"source-a"}]}', {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="tvbox-config-full.json"',
          'Cache-Control': 'public, max-age=30, stale-while-revalidate=60',
          'Access-Control-Allow-Origin': '*',
          ETag: '"etag-a"',
          'Content-Length': '30',
        },
      });
    };

    const first = await serveConfigWithEdgeCache(
      new Request('https://box.example/config-full.json?first=1'),
      context,
      compute,
      { cache, now: () => now },
    );
    assert(first.status === 200 && calls === 1, 'first config request must compute once');
    await flush(context);
    assert(cache.entries.size === 1, 'successful config response must be written to edge cache');

    const second = await serveConfigWithEdgeCache(
      new Request('https://box.example/config-full.json?second=2'),
      context,
      compute,
      { cache, now: () => now + 5000 },
    );
    assert(second.status === 200 && calls === 1, 'query variants must hit the same edge cache entry');
    assert(await second.text() === '{"sites":[{"key":"source-a"}]}', 'cached body must be preserved');
    assert(second.headers.get('etag') === '"etag-a"', 'cached ETag must be preserved');
    assert(second.headers.get('content-disposition') === 'attachment; filename="tvbox-config-full.json"',
      'cached download header must be preserved');
    assert(second.headers.get('cache-control') === 'public, max-age=30, stale-while-revalidate=60',
      'cached cache-control must be preserved');
    assert(second.headers.get('access-control-allow-origin') === '*',
      'cached CORS header must be preserved');
    assert(second.headers.get('x-tvbox-edge-cached-at') === null,
      'internal edge-cache timestamp must not leak to clients');

    await serveConfigWithEdgeCache(
      new Request('https://other.example/config-full.json'),
      context,
      compute,
      { cache, now: () => now + 6000 },
    );
    await flush(context);
    assert(calls === 2 && cache.entries.size === 2,
      'the same pathname on another host must use an isolated cache entry');

    await serveConfigWithEdgeCache(
      new Request('https://box.example/auth/code-b/config-full.json'),
      context,
      compute,
      { cache, now: () => now + 7000 },
    );
    await flush(context);
    assert(calls === 3 && cache.entries.size === 3,
      'different auth paths must use isolated cache entries');

    const notModified = await serveConfigWithEdgeCache(
      new Request('https://box.example/config-full.json', {
        headers: { 'If-None-Match': 'W/"etag-a"' },
      }),
      context,
      compute,
      { cache, now: () => now + 8000 },
    );
    assert(notModified.status === 304 && calls === 3, 'matching If-None-Match must return 304 from edge cache');
    assert(await notModified.text() === '', '304 edge-cache response must have an empty body');
    assert(notModified.headers.get('etag') === '"etag-a"', '304 edge-cache response must keep its ETag');
    assert(notModified.headers.get('content-disposition') === 'attachment; filename="tvbox-config-full.json"',
      '304 edge-cache response must keep its download header');
    assert(notModified.headers.get('content-length') === null,
      '304 edge-cache response must not carry the cached 200 content length');

    await serveConfigWithEdgeCache(
      new Request('https://box.example/config-full.json', {
        headers: { 'If-None-Match': '"different"' },
      }),
      context,
      compute,
      { cache, now: () => now + 9000 },
    );
    await flush(context);
    assert(calls === 3, 'non-matching If-None-Match must still be served from edge cache');
  }

  {
    const cache = new MemoryEdgeCache();
    const context = createContext();
    let now = 1000;
    let calls = 0;
    const compute = async () => {
      calls++;
      return new Response('body-' + calls, {
        status: 200,
        headers: { ETag: '"etag-' + calls + '"', 'Cache-Control': 'public, max-age=30' },
      });
    };

    await serveConfigWithEdgeCache(
      new Request('https://box.example/index.json'),
      context,
      compute,
      { cache, now: () => now },
    );
    await flush(context);
    now += 30000;
    const expired = await serveConfigWithEdgeCache(
      new Request('https://box.example/index.json'),
      context,
      compute,
      { cache, now: () => now },
    );
    await flush(context);
    assert(calls === 2 && await expired.text() === 'body-2',
      'edge cache entries must be recomputed at the 30 second boundary');
  }

  {
    const cache = new MemoryEdgeCache();
    const context = createContext();
    let calls = 0;
    for (const status of [401, 403, 500, 503]) {
      const response = await serveConfigWithEdgeCache(
        new Request('https://box.example/'),
        context,
        async () => {
          calls++;
          return new Response('failure', { status });
        },
        { cache },
      );
      assert(response.status === status, 'error status must pass through unchanged');
    }
    await flush(context);
    assert(calls === 4 && cache.entries.size === 0,
      'non-200 config responses must never be stored in edge cache');

    const nonCacheable = await serveConfigWithEdgeCache(
      new Request('https://box.example/live'),
      context,
      async () => {
        calls++;
        return new Response('live', { status: 200 });
      },
      { cache },
    );
    assert(nonCacheable.status === 200 && calls === 5 && cache.entries.size === 0,
      'non-config routes must bypass edge cache');
  }

  {
    const cache = {
      async match() {
        return undefined;
      },
      async put() {
        throw new Error('cache storage unavailable');
      },
      async delete() {
        return false;
      },
    };
    const context = createContext();
    const response = await serveConfigWithEdgeCache(
      new Request('https://box.example/'),
      context,
      async () => new Response('{"sites":[]}', { status: 200 }),
      { cache },
    );
    await flush(context);
    assert(response.status === 200 && await response.text() === '{"sites":[]}',
      'cache write failures must not fail config delivery');
  }

  console.log('regression: config edge cache checks passed');
})().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
