/**
 * Small key-value store for state that must be shared between server instances (failure counts,
 * the sandbox flag, the recent-write cache). Uses Upstash Redis over REST when configured, which is
 * what Vercel's Redis integration provides; otherwise process memory, which is fine on one server.
 */

export interface Kv {
  readonly kind: 'redis' | 'memory';
  get(key: string): Promise<string | null>;
  /** Returns false when `nx` is set and the key already exists. */
  set(key: string, value: string, opts?: { px?: number; nx?: boolean }): Promise<boolean>;
  incr(key: string, px?: number): Promise<number>;
  /** Prepends a value and keeps only the newest `max` entries. */
  pushCapped(key: string, value: string, max: number, px?: number): Promise<void>;
  list(key: string, max: number): Promise<string[]>;
}

function env(key: string): string | undefined {
  const v = typeof process !== 'undefined' ? process.env[key] : undefined;
  return v && v.trim() ? v.trim() : undefined;
}

// ---------------------------------------------------------------- Upstash Redis (REST)

class RedisKv implements Kv {
  readonly kind = 'redis' as const;
  private readonly url: string;
  private readonly token: string;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }

  private async pipeline(commands: (string | number)[][]): Promise<unknown[]> {
    const res = await fetch(`${this.url.replace(/\/+$/, '')}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commands.map((c) => c.map(String))),
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Redis returned HTTP ${res.status}`);
    const out = (await res.json()) as { result?: unknown; error?: string }[];
    const failed = out.find((r) => r.error);
    if (failed) throw new Error(`Redis error: ${failed.error}`);
    return out.map((r) => r.result);
  }

  async get(key: string) {
    const [v] = await this.pipeline([['GET', key]]);
    return typeof v === 'string' ? v : null;
  }

  async set(key: string, value: string, opts: { px?: number; nx?: boolean } = {}) {
    const cmd: (string | number)[] = ['SET', key, value];
    if (opts.px) cmd.push('PX', opts.px);
    if (opts.nx) cmd.push('NX');
    const [v] = await this.pipeline([cmd]);
    return v === 'OK';
  }

  async incr(key: string, px?: number) {
    const cmds: (string | number)[][] = [['INCR', key]];
    if (px) cmds.push(['PEXPIRE', key, px]);
    const [v] = await this.pipeline(cmds);
    return Number(v);
  }

  async pushCapped(key: string, value: string, max: number, px?: number) {
    const cmds: (string | number)[][] = [
      ['LPUSH', key, value],
      ['LTRIM', key, 0, max - 1],
    ];
    if (px) cmds.push(['PEXPIRE', key, px]);
    await this.pipeline(cmds);
  }

  async list(key: string, max: number) {
    const [v] = await this.pipeline([['LRANGE', key, 0, max - 1]]);
    return Array.isArray(v) ? v.map(String) : [];
  }
}

// ---------------------------------------------------------------- memory

const MAX_MEMORY_KEYS = 5000;

interface Entry {
  value: string | string[];
  expiresAt?: number;
}

class MemoryKv implements Kv {
  readonly kind = 'memory' as const;
  // Module state does not survive Astro dev reloads; globalThis does.
  private readonly map: Map<string, Entry>;

  constructor() {
    const g = globalThis as typeof globalThis & { __toggleshieldKv?: Map<string, Entry> };
    this.map = g.__toggleshieldKv ??= new Map();
  }

  private read(key: string): Entry | undefined {
    const e = this.map.get(key);
    if (e?.expiresAt !== undefined && Date.now() > e.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    return e;
  }

  private write(key: string, value: string | string[], px?: number) {
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: px ? Date.now() + px : undefined });
    if (this.map.size > MAX_MEMORY_KEYS) this.map.delete(this.map.keys().next().value as string);
  }

  async get(key: string) {
    const v = this.read(key)?.value;
    return typeof v === 'string' ? v : null;
  }

  async set(key: string, value: string, opts: { px?: number; nx?: boolean } = {}) {
    if (opts.nx && this.read(key)) return false;
    this.write(key, value, opts.px);
    return true;
  }

  async incr(key: string, px?: number) {
    const n = Number(this.read(key)?.value ?? 0) + 1;
    this.write(key, String(n), px);
    return n;
  }

  async pushCapped(key: string, value: string, max: number, px?: number) {
    const cur = this.read(key)?.value;
    const items = Array.isArray(cur) ? cur : [];
    this.write(key, [value, ...items].slice(0, max), px);
  }

  async list(key: string, max: number) {
    const cur = this.read(key)?.value;
    return Array.isArray(cur) ? cur.slice(0, max) : [];
  }
}

let instance: Kv | undefined;

export function kv(): Kv {
  if (instance) return instance;
  const url = env('UPSTASH_REDIS_REST_URL') ?? env('KV_REST_API_URL');
  const token = env('UPSTASH_REDIS_REST_TOKEN') ?? env('KV_REST_API_TOKEN');
  instance = url && token ? new RedisKv(url, token) : new MemoryKv();
  return instance;
}
