const fs = require('fs');
const path = require('path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, '.tmp-regression-build');
fs.mkdirSync(outDir, { recursive: true });

const jarProxyOutfile = path.join(outDir, 'jar-proxy.cjs');
const hybridOutfile = path.join(outDir, 'hybrid-storage.cjs');

buildSync({
  entryPoints: [path.join(root, 'src/core/jar-proxy.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile: jarProxyOutfile,
});

buildSync({
  entryPoints: [path.join(root, 'src/storage/hybrid.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile: hybridOutfile,
});

const {
  KV_JAR_URL_INDEX,
  lookupJarUrl,
  rewriteJarUrls,
} = require(jarProxyOutfile);
const { shouldSyncToRemote } = require(hybridOutfile);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

class MemoryStorage {
  constructor(seed = {}) {
    this.data = new Map(Object.entries(seed));
  }
  async get(key) {
    return this.data.has(key) ? this.data.get(key) : null;
  }
  async put(key, value) {
    this.data.set(key, String(value));
  }
}

(async () => {
  const firstKey = 'a30db0a4b2c6ae49';
  const secondKey = 'ede7084c9e781452';
  const firstUrl = 'https://origin.example/first.jar';
  const secondUrl = 'https://origin.example/second.jar';
  const store = new MemoryStorage({
    [KV_JAR_URL_INDEX]: JSON.stringify({
      version: 'jar-url-index-v1',
      updatedAt: '2026-12-16T00:00:00.000Z',
      mappings: { [firstKey]: firstUrl },
    }),
  });
  store.localWriteBackfill = true;

  await rewriteJarUrls({
    spider: secondUrl + ';md5;' + secondKey,
    sites: [
      { key: 'jar-a', name: 'A', type: 3, api: 'csp_A', jar: firstUrl + ';md5;' + firstKey },
      { key: 'jar-b', name: 'B', type: 3, api: 'csp_B', jar: secondUrl + ';md5;' + secondKey },
    ],
  }, 'https://box.example', store);

  const indexAfterRewrite = JSON.parse(await store.get(KV_JAR_URL_INDEX));
  assert(indexAfterRewrite.mappings[firstKey] === firstUrl,
    'existing JAR index mapping must not be overwritten');
  assert(indexAfterRewrite.mappings[secondKey] === secondUrl,
    'rewriteJarUrls must add new mappings to the durable JAR URL index');
  assert(await store.get('jar:' + secondKey) === secondUrl,
    'rewriteJarUrls must still write each direct local JAR mapping');

  await store.put('jar:' + secondKey, '');
  store.data.delete('jar:' + secondKey);
  const restored = await lookupJarUrl(secondKey, store);
  assert(restored === secondUrl,
    'lookupJarUrl must recover a missing direct mapping from jar_url_index');
  assert(await store.get('jar:' + secondKey) === secondUrl,
    'lookupJarUrl must backfill the recovered local mapping');

  const remoteLike = new MemoryStorage({
    [KV_JAR_URL_INDEX]: JSON.stringify({
      version: 'jar-url-index-v1',
      updatedAt: '2026-12-16T00:00:00.000Z',
      mappings: { [secondKey]: secondUrl },
    }),
  });
  assert(await lookupJarUrl(secondKey, remoteLike) === secondUrl,
    'lookupJarUrl must still resolve from the durable index without local backfill');
  assert(await remoteLike.get('jar:' + secondKey) === null,
    'remote KV storage must not backfill per-JAR mappings and clear response caches');

  assert(shouldSyncToRemote(KV_JAR_URL_INDEX) === true,
    'jar_url_index must sync to the durable remote KV');
  assert(shouldSyncToRemote('jar:' + secondKey) === false,
    'individual jar:<key> mappings must remain local-only');
  assert(shouldSyncToRemote('jar_bin:' + secondKey) === false,
    'JAR binary cache entries must remain local-only');

  console.log('regression: JAR proxy recovery checks passed');
})().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
