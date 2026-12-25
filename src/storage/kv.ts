// Cloudflare KV 适配

import type { Storage } from './interface';
import {
  KV_AGG_LOGS,
  KV_CHANNEL_PROBE_WORKING_MAP,
  KV_CHANNEL_QUALITY_SNAPSHOT,
  KV_CHANNEL_SPEED_MAP,
  KV_KV_WRITE_STATS,
  KV_LIVE_MERGE_REPORT,
  KV_LIVE_SOURCE_CACHE,
  KV_PARSE_HEALTH_REPORT,
  KV_SEARCH_QUALITY_CANDIDATES,
  KV_SEARCH_QUALITY_POOL,
  KV_SEARCH_QUALITY_SNAPSHOT,
  KV_SEARCH_QUALITY_STATUS,
  KV_SEARCH_QUOTA_REPORT,
  KV_STARTUP_SITE_POOL,
} from '../core/config';

/**
 * 免费 KV 每天只有 1000 次写入，配额用完后 Worker 内的 put 会连续失败。
 * 这里按 key 累计当日写入次数，只在累计到一定数量后落盘一份很小的计数，
 * 管理端据此可以定位真正的写入热点，而不是靠猜。
 *
 * 统计落盘本身也是写入，因此绝不能按时间触发：定时任务每 2 分钟一次，
 * 时间条件会让几乎每一次真实写入都额外多写一份统计，等于把配额消耗翻倍。
 */
const WRITE_STATS_FLUSH_EVERY = 25;
/**
 * 只有计数时才落盘的统计很容易永远不更新（每个实例一天可能只写十几次），
 * 管理端就看不到真实用量。这里再补一条最长一小时的兜底刷新：脏数据每小时
 * 至多多一次写入，一天最多 24 次。
 */
const WRITE_STATS_FLUSH_MAX_AGE_MS = 60 * 60 * 1000;
const WRITE_STATS_TOP_KEYS = 10;
const DEFAULT_DAILY_WRITE_BUDGET = 900;

/**
 * 配额吃紧时可以推迟的键：诊断、测速快照、质量中间态等。
 * 配置、直播正文与清单、聚合产物都不在此列，必须始终落盘。
 */
const DEFERRABLE_WRITE_KEYS = new Set<string>([
  KV_KV_WRITE_STATS,
  KV_AGG_LOGS,
  KV_LIVE_MERGE_REPORT,
  KV_LIVE_SOURCE_CACHE,
  KV_PARSE_HEALTH_REPORT,
  KV_SEARCH_QUALITY_CANDIDATES,
  KV_SEARCH_QUALITY_POOL,
  KV_SEARCH_QUALITY_SNAPSHOT,
  KV_SEARCH_QUALITY_STATUS,
  KV_SEARCH_QUOTA_REPORT,
  KV_STARTUP_SITE_POOL,
  KV_CHANNEL_PROBE_WORKING_MAP,
  KV_CHANNEL_QUALITY_SNAPSHOT,
  KV_CHANNEL_SPEED_MAP,
]);

interface WriteStatsFlush {
  lastFlushAt: number;
  writesSinceFlush: number;
}
const writeStatsFlush = new WeakMap<object, WriteStatsFlush>();

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function summarizeWriteStats(
  day: string,
  count: number,
  byKey: Record<string, number>,
): Record<string, unknown> {
  const top = Object.entries(byKey)
    .sort((a, b) => b[1] - a[1])
    .slice(0, WRITE_STATS_TOP_KEYS)
    .map(([key, value]) => ({ key, count: value }));
  return { day, updatedAt: new Date().toISOString(), count, keys: Object.keys(byKey).length, top };
}

function writeStatsFlushEnabled(): boolean {
  const raw = typeof process !== 'undefined' ? process.env?.KV_WRITE_STATS : undefined;
  return !(raw === 'off' || raw === '0' || raw === 'false');
}

function dailyWriteBudget(): number {
  const raw = typeof process !== 'undefined' ? process.env?.KV_WRITE_DAILY_BUDGET : undefined;
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_DAILY_WRITE_BUDGET;
}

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
  private writeStats = { put: 0, skipped: 0, deferred: 0 };
  private writeStatsDay = utcDay(new Date());
  private writeCounts = new Map<string, number>();
  private budgetBaseline: { day: string; count: number } | null = null;
  /** 已经包含在 budgetBaseline 里的本实例写入数，避免重复累计。 */
  private budgetBaselinePut = 0;

  constructor(private kv: KVNamespace) {
    if (!configuredQuotaControl(kv)) registerDefaultKVWriteQuotaControl(kv);
  }

  private currentWriteCounts(): { day: string; count: number; byKey: Map<string, number> } {
    const today = utcDay(new Date());
    if (today !== this.writeStatsDay) {
      // 跨过 UTC 零点后重新累计；历史计数已经由上一次 flush 落盘。
      this.writeStatsDay = today;
      this.writeCounts = new Map();
      this.writeStats.put = 0;
      this.writeStats.skipped = 0;
      this.writeStats.deferred = 0;
      this.budgetBaseline = null;
      this.budgetBaselinePut = 0;
    }
    let count = 0;
    for (const value of this.writeCounts.values()) count += value;
    return { day: today, count, byKey: this.writeCounts };
  }

  /**
   * 定期把当日的按 key 写入计数写入一个小对象。flush 本身使用原生 kv.put，
   * 不进入 put 主路径，避免统计写入反过来改变统计结果。
   */
  private async maybeFlushWriteStats(): Promise<void> {
    if (!writeStatsFlushEnabled()) return;
    const { day, count, byKey } = this.currentWriteCounts();
    const state = writeStatsFlush.get(this.kv) || { lastFlushAt: 0, writesSinceFlush: 0 };
    state.writesSinceFlush++;
    writeStatsFlush.set(this.kv, state);
    // 按写入次数触发，并对长时间未刷新的脏计数兜底；空闲实例一次都不写。
    const due = state.writesSinceFlush >= WRITE_STATS_FLUSH_EVERY
      || (state.writesSinceFlush > 0 && Date.now() - state.lastFlushAt >= WRITE_STATS_FLUSH_MAX_AGE_MS);
    if (!due || memoryCooldownActive(this.kv)) return;
    state.writesSinceFlush = 0;
    state.lastFlushAt = Date.now();
    try {
      // 落盘的是“当日累计写入”，而不是本实例的局部计数：
      // 免费配额按账号累计，只看单个 isolate 会严重低估用量。
      const used = await this.writesUsedToday(day);
      const previousRaw = await this.kv.get(KV_KV_WRITE_STATS);
      const previous = previousRaw ? JSON.parse(previousRaw) as { day?: string; previous?: unknown } : null;
      const payload = {
        ...summarizeWriteStats(day, used, Object.fromEntries(byKey)),
        ...(previous?.day && previous.day !== day ? { previous } : {}),
      };
      await this.kv.put(KV_KV_WRITE_STATS, JSON.stringify(payload));
      this.budgetBaseline = { day, count: used };
      // 基线已经包含此刻的本实例写入；后续只累计新增部分。
      this.budgetBaselinePut = this.writeStats.put;
    } catch {
      // 统计只是诊断能力，绝不能影响真实写入。
    }
  }

  /**
   * 当日已用写入量 = 上一次落盘的计数 + 本实例之后的写入。
   * 免费配额一旦耗尽，聚合与配置都会停摆，因此这里只做保守估计。
   */
  private async writesUsedToday(day: string): Promise<number> {
    if (!this.budgetBaseline || this.budgetBaseline.day !== day) {
      let count = 0;
      try {
        const raw = await this.kv.get(KV_KV_WRITE_STATS);
        if (raw) {
          const parsed = JSON.parse(raw) as { day?: string; count?: number };
          if (parsed?.day === day && Number.isFinite(parsed.count)) count = parsed.count as number;
        }
      } catch {
        // 读不到历史计数时按 0 处理，不影响真实写入。
      }
      this.budgetBaseline = { day, count };
    }
    return this.budgetBaseline.count + (this.writeStats.put - this.budgetBaselinePut);
  }

  /** 配额接近上限时，先牺牲可推迟的写入，保住配置与直播产物。 */
  private async shouldDeferWrite(key: string, day: string): Promise<boolean> {
    if (!writeStatsFlushEnabled() || !DEFERRABLE_WRITE_KEYS.has(key)) return false;
    const used = await this.writesUsedToday(day);
    return used >= dailyWriteBudget();
  }

  async get(key: string): Promise<string | null> {
    return this.kv.get(key);
  }

  private async writeThrough(key: string, value: string): Promise<void> {
    if (await readSharedCooldown(this.kv)) throw new Error('KV daily write quota cooling down');
    try {
      await this.kv.put(key, value);
    } catch (error) {
      if (isKVWriteQuotaError(error)) await markCooldown(this.kv, error);
      throw error;
    }
    this.writeStats.put++;
    const counts = this.currentWriteCounts().byKey;
    counts.set(key, (counts.get(key) || 0) + 1);
    await this.maybeFlushWriteStats();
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

  async putForced(key: string, value: string): Promise<void> {
    await this.writeThrough(key, value);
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
    if (await this.shouldDeferWrite(key, utcDay(new Date()))) {
      this.writeStats.deferred++;
      return;
    }
    await this.writeThrough(key, value);
  }

  getDiagnostics(options: { includeWriteStats?: boolean } = {}): Record<string, unknown> {
    const { day, count, byKey } = this.currentWriteCounts();
    const top = summarizeWriteStats(day, count, Object.fromEntries(byKey));
    return {
      mode: 'cloudflare-kv',
      remoteConfigured: true,
      kvPut: this.writeStats.put,
      kvPutSkippedUnchanged: this.writeStats.skipped,
      kvPutDeferredByBudget: this.writeStats.deferred,
      kvWriteDailyBudget: dailyWriteBudget(),
      kvWriteQuotaCoolingDown: kvWriteQuotaCoolingDown(this.kv),
      kvWriteToday: top,
      ...(options.includeWriteStats === true ? { kvWriteTodayKeys: top.top } : {}),
    };
  }

  /**
   * 已落盘的当日写入统计。每个 isolate 只累计自己这几分钟内的写入，诊断接口
   * 若只看当前实例，会在重启后显示 0，无法判断配额余量，因此这里读出持久化
   * 的账号级累计值。
   */
  async getStoredWriteStats(): Promise<Record<string, unknown> | null> {
    try {
      const raw = await this.kv.get(KV_KV_WRITE_STATS);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
}
