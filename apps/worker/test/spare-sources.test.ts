// A public chain server that rate limits us held the first real customer payment for 48 minutes. A spare source stands in
// for one that cannot answer, and the two-source rule stays: the two sides of a check are never the same operator.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chainSources, resetSourceRest, SOURCE_REST_MS, sharedChainCache, spareUrls } from '../src/chain-sources';
import { HELD_INVOICE_ALERT_MS, resetHealthCache } from '../src/health';
import { probeSources, SOURCE_FAILURES_TO_ALERT, SOURCE_PROBE_KEY } from '../src/source-probe';
import { ADDR0, createHarness, createInvoice, revealAddress, type Harness } from './harness';

type Reply = number | string | (() => Response | Promise<Response>);
const BASE = { MEMPOOL_URL: 'https://a.example', BLOCKSTREAM_URL: 'https://b.example' };
let asked: string[];
let replies: Record<string, Reply>;
const realFetch = globalThis.fetch;

/** Each host answers with a tip (text), an error status, or a function. */
function serve(r: Record<string, Reply>) {
  replies = r;
  asked = [];
  globalThis.fetch = (async (input: string) => {
    const host = new URL(String(input)).host;
    asked.push(host);
    const reply = replies[host] ?? 500;
    if (typeof reply === 'function') return reply();
    return typeof reply === 'number' ? new Response('no', { status: reply }) : new Response(reply);
  }) as typeof fetch;
}
const pair = (spares?: string) => chainSources({ ...BASE, ...(spares ? { CHAIN_SPARE_URLS: spares } : {}) }, { cache: false });

beforeEach(() => {
  resetSourceRest();
  sharedChainCache.clear();
  resetHealthCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
});

describe('spare chain sources', () => {
  it.each([[429], [403], [408], [502], [503]])('asks the spare when a source answers %i', async (status) => {
    serve({ 'a.example': '100', 'b.example': status, 's.example': '101' });
    const [a, b] = pair('https://s.example');
    expect(await Promise.all([a.tipHeight(), b.tipHeight()])).toEqual([100, 101]);
  });

  it('asks the spare when a source cannot be reached', async () => {
    serve({ 'a.example': '100', 'b.example': () => { throw new Error('The operation was aborted'); }, 's.example': '101' });
    expect(await pair('https://s.example')[1].tipHeight()).toBe(101);
  });

  it('does not ask a spare after an answer: not found, or data that fails validation', async () => {
    serve({ 'a.example': '100', 'b.example': 404, 's.example': '101' });
    await expect(pair('https://s.example')[1].tipHeight()).rejects.toThrow('404');
    replies['b.example'] = 'not a height';
    await expect(pair('https://s.example')[1].tipHeight()).rejects.toThrow('invalid response');
    expect(asked).not.toContain('s.example');
  });

  it('one spare never stands in for both sides, whatever the order or timing', async () => {
    serve({ 'a.example': 429, 'b.example': 429, 's.example': '101' });
    for (let i = 0; i < 5; i++) {
      resetSourceRest();
      const [a, b] = pair('https://s.example');
      const got = await Promise.allSettled(i % 2 ? [b.tipHeight(), a.tipHeight(), b.tipHeight()] : [a.tipHeight(), b.tipHeight(), a.tipHeight()]);
      expect(got.map((g) => g.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    }
    // Also later in the life of the pair, and while both sources rest.
    const [a, b] = pair('https://s.example');
    expect(await b.tipHeight()).toBe(101);
    await expect(a.tipHeight()).rejects.toThrow('429');
  });

  it('a spare that was taken and then failed is not handed to the other side', async () => {
    serve({ 'a.example': 429, 'b.example': '100', 's.example': 503 });
    const [a, b] = pair('https://s.example');
    await expect(a.tipHeight()).rejects.toThrow('429'); // the source's own error, not the spare's
    replies = { 'a.example': 429, 'b.example': 429, 's.example': '101' };
    await expect(b.tipHeight()).rejects.toThrow('429');
  });

  it('two spares can cover both sides, each its own', async () => {
    serve({ 'a.example': 429, 'b.example': 429, 's.example': '101', 't.example': '102' });
    const [a, b] = pair('https://s.example, https://t.example');
    expect((await Promise.all([a.tipHeight(), b.tipHeight()])).sort()).toEqual([101, 102]);
  });

  it('leaves a source that refused alone for a while, then asks it again', async () => {
    vi.useFakeTimers({ now: 1_000_000_000_000 });
    serve({ 'a.example': '100', 'b.example': 429, 's.example': '101' });
    await pair('https://s.example')[1].tipHeight();
    asked = [];
    await pair('https://s.example')[1].tipHeight();
    expect(asked).toEqual(['s.example']);
    vi.advanceTimersByTime(SOURCE_REST_MS + 1);
    replies['b.example'] = '103';
    expect(await pair('https://s.example')[1].tipHeight()).toBe(103);
  });

  it('still asks a resting source when no spare can answer', async () => {
    serve({ 'a.example': '100', 'b.example': 429, 's.example': 429 });
    await expect(pair('https://s.example')[1].tipHeight()).rejects.toThrow('429');
    replies['b.example'] = '103';
    expect(await pair('https://s.example')[1].tipHeight()).toBe(103);
  });

  it('without spares nothing changes: every check asks the source', async () => {
    serve({ 'a.example': '100', 'b.example': 429 });
    await expect(pair()[1].tipHeight()).rejects.toThrow('429');
    await expect(pair()[1].tipHeight()).rejects.toThrow('429');
    expect(asked).toEqual(['b.example', 'b.example']);
  });

  it('ignores a spare on the host of another source, a repeated one and anything that is not https', () => {
    expect(spareUrls({ ...BASE, CHAIN_SPARE_URLS: 'https://B.example/x, http://c.example, nonsense, https://s.example, https://s.example/signet, , https://t.example/' })).toEqual(['https://s.example', 'https://t.example/']);
    expect(spareUrls(BASE)).toEqual([]);
  });
});

describe('with a spare, on a whole invoice', () => {
  let h: Harness;
  beforeEach(async () => {
    globalThis.fetch = realFetch;
    for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    h = await createHarness();
  });
  const health = async () => {
    resetHealthCache();
    return (await h.request('/health/sources')).status;
  };
  /** The spare serves what the second source knows. */
  const spareMirrorsSecond = () => {
    h.env.CHAIN_SPARE_URLS = 'https://spare.test';
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://blockstream.test/')) return new Response('slow down', { status: 429 });
      return inner(url.replace('https://spare.test/', 'https://blockstream.test/'), init);
    }) as typeof fetch;
  };

  it('an address can be issued while one main source refuses us', async () => {
    spareMirrorsSecond();
    expect((await revealAddress(h, await createInvoice(h))).status).toBe(200);
  });

  it.each([[true, 'Settled'], [false, 'New']])('a payment while one main source refuses every request, spare set: %s -> %s', async (withSpare, status) => {
    const id = await createInvoice(h);
    await revealAddress(h, id);
    spareMirrorsSecond();
    if (!withSpare) delete h.env.CHAIN_SPARE_URLS;
    for (const s of [h.mempool, h.blockstream]) {
      s.pay(ADDR0, 'a'.repeat(64), 150_000, 100);
      s.tip = 101;
    }
    sharedChainCache.clear();
    await h.alarm(id);
    expect(h.db.prepare('SELECT status FROM invoices WHERE id = ?').get(id)).toEqual({ status });
  });

  it('a spare that reports another amount than the first source does not settle anything', async () => {
    const id = await createInvoice(h);
    await revealAddress(h, id);
    spareMirrorsSecond();
    h.mempool.pay(ADDR0, 'a'.repeat(64), 100, 100);
    h.blockstream.pay(ADDR0, 'a'.repeat(64), 150_000, 100);
    h.mempool.tip = h.blockstream.tip = 110;
    sharedChainCache.clear();
    await h.alarm(id);
    expect(h.db.prepare('SELECT status FROM invoices WHERE id = ?').get(id)).toEqual({ status: 'New' });
  });

  it('/health/sources stays green while two sources are left, and alerts below that', async () => {
    spareMirrorsSecond();
    for (let i = 0; i < SOURCE_FAILURES_TO_ALERT; i++) await probeSources(h.env, Date.now());
    expect(JSON.parse(h.kv.get(SOURCE_PROBE_KEY)!).results).toEqual([[0, 0, 0], [1, 1, 1], [0, 0, 0]]);
    expect(await health()).toBe(200);
    h.mempool.down = true;
    for (let i = 0; i < SOURCE_FAILURES_TO_ALERT; i++) await probeSources(h.env, Date.now());
    expect(await health()).toBe(503);
  });

  it('/health/sources alerts on an invoice held open long after its expiry, which the probe does not see', async () => {
    const id = await createInvoice(h);
    await revealAddress(h, id);
    await probeSources(h.env, Date.now());
    const expire = (ago: number) => h.db.prepare('UPDATE invoices SET expires_at = ? WHERE id = ?').run(Date.now() - ago, id);
    expire(HELD_INVOICE_ALERT_MS - 60_000);
    expect(await health()).toBe(200);
    expire(HELD_INVOICE_ALERT_MS + 60_000);
    expect(await health()).toBe(503);
  });

  it('/health/sources alerts when a currency in use has no fresh rate', async () => {
    const id = await createInvoice(h);
    await probeSources(h.env, Date.now());
    h.db.prepare(`UPDATE invoices SET currency = 'EUR' WHERE id = ?`).run(id);
    h.kv.set('rate:BTC_EUR', JSON.stringify({ rate: 90_000, sources: ['x', 'y'], fetchedAt: Date.now() }));
    expect(await health()).toBe(200);
    h.kv.set('rate:BTC_EUR', JSON.stringify({ rate: 90_000, sources: ['x', 'y'], fetchedAt: Date.now() - 11 * 60_000 }));
    expect(await health()).toBe(503);
  });
});
