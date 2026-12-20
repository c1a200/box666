const fs = require('fs');
const path = require('path');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, '.tmp-regression-build');
fs.mkdirSync(outDir, { recursive: true });
function bundle(entry, name) {
  const outfile = path.join(outDir, name + '.cjs');
  buildSync({ entryPoints: [path.join(root, entry)], bundle: true,
    platform: 'node', format: 'cjs', outfile });
  return require(outfile);
}
const { HybridStorage } = bundle('src/storage/hybrid.ts', 'live-block-hybrid');
const { saveLiveDistribution, loadLiveDistribution } = bundle('src/core/live-distribution-store.ts', 'live-block-store');
function assert(condition, message) { if (!condition) throw new Error(message); }
class MemoryStorage {
  constructor() { this.values = new Map(); this.fail = false; }
  async get(key) { return this.values.get(key) ?? null; }
  async put(key, value) {
    if (this.fail) throw new Error('remote temporarily unavailable');
    this.values.set(key, value);
  }
}
(async () => {
  const local = new MemoryStorage();
  const remote = new MemoryStorage();
  const storage = new HybridStorage(local, remote);
  await saveLiveDistribution(storage, { blockedKeys: ['blocked-source'], pinnedKeys: ['other-source'],
    maxSources: 5, attachToAuth: false });
  assert(JSON.parse(await remote.get('live_distribution')).blockedKeys.includes('blocked-source'),
    'live blocks must reach remote storage before a successful save completes');
  const restarted = new HybridStorage(new MemoryStorage(), remote);
  const recovered = await loadLiveDistribution(restarted);
  assert(recovered.blockedKeys.includes('blocked-source') && recovered.pinnedKeys.includes('other-source')
    && recovered.maxSources === 5 && recovered.attachToAuth === false,
  'a fresh Render local store must recover saved live policies from remote storage');

  const outageLocal = new MemoryStorage();
  const outageRemote = new MemoryStorage();
  outageRemote.fail = true;
  const outage = new HybridStorage(outageLocal, outageRemote);
  await saveLiveDistribution(outage, { blockedKeys: ['blocked-source'] });
  assert(JSON.parse(await outageLocal.get('__hybrid_outbox_index')).includes('live_distribution'),
    'an unavailable remote must retain the live policy in the persistent outbox');
  outageRemote.fail = false;
  const retry = new HybridStorage(outageLocal, outageRemote);
  await retry.put('channel_probe_status', '{}');
  for (let attempt = 0; attempt < 20 && !await outageRemote.get('live_distribution'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert(JSON.parse(await outageRemote.get('live_distribution')).blockedKeys.includes('blocked-source'),
    'a restarted instance must flush the pending live policy once remote storage recovers');
  console.log('regression: live block persistence checks passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
