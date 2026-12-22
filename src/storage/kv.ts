// Cloudflare KV 适配

import type { Storage } from './interface';

export interface KVWriteQuotaControl {
  readCooldown(): Promise<boolean>;
  reportFailure(error: unknown): Promise<void>;
  reportSuccess(): Promise<void>;
}

export const KV_WRITE_QUOTA_CACHE_KEY =
  'https://tvbox-source-aggregator.internal/__kv_write_quota_cooldown';
const QUOTA_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const quotaCooldown = new WeakMap<object, number>();
const quotaControls = new WeakMap<object, KVWriteQuotaControl>();

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const withCode = error as Error & { code?: unknown; status?: unknown; name?: unknown };
    return [
      withCode.message,
      withCode.name,
      withCode.code,
      withCode.status,
    ].filter((part) => part !== undefined && part !== null).join(' ');
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    return [record.message, record.code, record.status, record.name]
      .filter((part) => part !== undefined && part !== null).join(' ');
  }
  return String(error);
}

export function isKVWriteQuotaError(error: unknown): boolean {
  // Workers KV free-plan exhaustion can surface as a structured 429, a JSON
  // payload, or a localized wrapper around code 10048. Match all of them so a
  // cold isolate does not keep probing PUT every two-minute cron tick.
  return /(?:^|\D)429(?:\D|$)|10048|free usage limit|daily.*(?:limit|quota)|quota.*(?:exceed|exceeded|limit)|write.*(?:limit|quota)|usage.*limit|too many (?:requests|writes)/i
    .test(errorText(error));
}

function memoryCooldownActive(kv: KVNamespace): boolean {
  return Date.now() < (quotaCooldown.get(kv) || 0);
}

export function kvWriteQuotaCoolingDown(kv: KVNamespace): boolean {
  return memoryCooldownActive(kv);
}

export async function isKVWriteQuotaCoolingDown(kv: KVNamespace): Promise<boolean> {
  return readSharedCooldown(kv);
}

function configuredQuotaControl(kv: KVNamespace): KVWriteQuotaControl | undefined {
  return quotaControls.get(kv);
}

function cacheStorage(): Cache | null {
  if (typeof caches === 'undefined') return null;
  return (caches as unknown as { default?: Cache }).default || null;
}

const QUOTA_CACHE_CONTROL = 'max-age=21600';

/**
 * Best-effort caching of the KV write-quota outage across Worker isolates in
 * the same colo. A cold isolate would otherwise try another PUT even though
 * the daily limit is already exhausted.
 */
export function ensureKVWriteQuotaControl(): KVWriteQuotaControl {
  const request = new Request(KV_WRITE_QUOTA_CACHE_KEY, { method: 'GET' });
  return {
    async readCooldown(): Promise<boolean> {
      const cache = cacheStorage();
      if (!cache) return false;
      const cached = await cache.match(request);
      return !!cached;
    },
    async reportFailure(): Promise<void> {
      const cache = cacheStorage();
      if (!cache) return;
      await cache.put(
        new Request(KV_WRITE_QUOTA_CACHE_KEY, { method: 'GET' }),
        new Response('1', { headers: { 'Cache-Control': QUOTA_CACHE_CONTROL } }),
      );
    },
    async reportSuccess(): Promise<void> {
      const cache = cacheStorage();
      if (!cache) return;
      await cache.delete(new Request(KV_WRITE_QUOTA_CACHE_KEY, { method: 'GET' }));
    },
  };
}

export function registerDefaultKVWriteQuotaControl(kv: KVNamespace): void {
  if (quotaControls.has(kv)) return;
  registerKVWriteQuotaControl(kv, ensureKVWriteQuotaControl());
}

export function registerKVWriteQuotaControl(kv: KVNamespace, control: KVWriteQuotaControl): void {
  quotaControls.set(kv, control);
}

async function readSharedCooldown(kv: KVNamespace): Promise<boolean> {
  if (memoryCooldownActive(kv)) return true;
  const control = configuredQuotaControl(kv);
  if (!control) return false;
  try {
    const blocked = await control.readCooldown();
    if (!blocked) return false;
    quotaCooldown.set(kv, Date.now() + QUOTA_COOLDOWN_MS);
    return true;
  } catch {
    // Cache is an optimization, never a reason to fail a read or hide a write.
    return false;
  }
}

async function markCooldown(kv: KVNamespace, error: unknown): Promise<void> {
  const until = Date.now() + QUOTA_COOLDOWN_MS;
  quotaCooldown.set(kv, until);
  const control = configuredQuotaControl(kv);
  if (!control) return;
  try {
    await control.reportFailure(error);
  } catch {
    // The isolate-local cooldown still prevents duplicate writes in this tab.
  }
}

export class KVStorage implements Storage {
  private writeStats = { put: 0, skipped: 0 };

  constructor(private kv: KVNamespace) {
    if (!configuredQuotaControl(kv)) registerDefaultKVWriteQuotaControl(kv);
  }

  async get(key: string): Promise<string | null> {
    return this.kv.get(key);
  }

  async putForced(key: string, value: string): Promise<void> {
    if (await readSharedCooldown(this.kv)) throw new Error('KV daily write quota cooling down');
    try {
      await this.kv.put(key, value);
    } catch (error) {
      if (isKVWriteQuotaError(error)) await markCooldown(this.kv, error);
      throw error;
    }
    this.writeStats.put++;
    if (quotaCooldown.has(this.kv)) {
      quotaCooldown.delete(this.kv);
      const control = configuredQuotaControl(this.kv);
      if (control) {
        try {
          await control.reportSuccess();
        } catch {
          // A cache cleanup failure must not discard a successful KV write.
        }
      }
    }
  }

  async put(key: string, value: string): Promise<void> {
    // Cloudflare 免费版 KV 每日写入配额很小（约 1000 次）。定时任务若反复
    // 提交完全相同的时间戳/状态，会很快耗尽配额并让聚合与直播预热停摆。
    // 这里先读后比，值未变化直接跳过写；多一次读换取更宝贵的写额度。
    const previous = await this.kv.get(key);
    if (previous === value) {
      this.writeStats.skipped++;
      return;
    }
    await this.putForced(key, value);
  }

  getDiagnostics(): Record<string, unknown> {
    return {
      mode: 'cloudflare-kv',
      remoteConfigured: true,
      kvPut: this.writeStats.put,
      kvPutSkippedUnchanged: this.writeStats.skipped,
      kvWriteQuotaCoolingDown: kvWriteQuotaCoolingDown(this.kv),
    };
  }
}
