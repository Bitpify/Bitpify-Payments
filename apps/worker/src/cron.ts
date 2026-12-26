// Cron jobs (audit CODE-03, CODE-13, DO-02, RATE-01).
import { combineRates, KRAKEN_CURRENCIES, parseCoinbaseRates, parseKrakenTicker, parseMempoolPrices, stripTrailingSlashes, type RateQuotes } from '@payments/core';
import type { Env } from './env';
import { logAlert } from './log';
import { rateCurrencies } from './store-create';
import { pruneAudit } from './auth/audit';

/** An invoice not checked for this long while still watched is nudged. */
export const STALE_CHECK_MS = 15 * 60_000;
export const RECONCILE_BATCH = 200;

/**
 * Re-arm invoices whose Durable Object has not checked in recently (CODE-03):
 * an alarm chain that died for any reason is restarted. `ensureAlarm` is
 * idempotent; the DO recomputes its next due time from stored state.
 *
 * Selection (REV-09) is by what needs reconciling, not by creation order:
 * - an invoice with no address yet has exactly one alarm (its expiry) and needs
 *   no nudge, unless it is long past expiry and still marked watching (its
 *   alarm died), so unassigned invoices never crowd out stuck ones;
 * - oldest check first (never-checked first), at most RECONCILE_BATCH per tick.
 *   Every nudged or failed invoice gets `last_checked_at = now`, so a poison
 *   invoice cannot hold the head of the queue and the whole set rotates.
 */
export async function reconcileInvoices(env: Env, now: number): Promise<{ nudged: number; missing: number }> {
  const stale = now - STALE_CHECK_MS;
  const rows = await env.DB.prepare(
    `SELECT id FROM invoices
      WHERE watching = 1 AND created_at < ? AND (last_checked_at IS NULL OR last_checked_at < ?)
        AND (address IS NOT NULL OR expires_at < ?)
      ORDER BY last_checked_at, id LIMIT ?`,
  )
    .bind(stale, stale, stale, RECONCILE_BATCH)
    .all<{ id: string }>();
  let nudged = 0;
  let missing = 0;
  for (const { id } of rows.results ?? []) {
    try {
      const exists = await env.INVOICE.get(env.INVOICE.idFromName(id)).ensureAlarm();
      if (!exists) missing++;
      else nudged++;
      // Ordering hint only, so the batch moves on; the DO refreshes it on its next check.
      await env.DB.prepare('UPDATE invoices SET last_checked_at = ? WHERE id = ? AND (last_checked_at IS NULL OR last_checked_at < ?)')
        .bind(now, id, now)
        .run();
    } catch (err) {
      console.error('reconcile failed', id, (err as Error).message);
      // Move it to the back of the line; it is retried when its turn comes round again.
      await env.DB.prepare('UPDATE invoices SET last_checked_at = ? WHERE id = ? AND (last_checked_at IS NULL OR last_checked_at < ?)')
        .bind(now, id, now)
        .run()
        .catch(() => undefined);
    }
  }
  if (missing) logAlert('reconciler.missing_do_state', `reconciler: ${missing} watched invoices have no Durable Object state`, { missing });
  return { nudged, missing };
}

async function fetchQuotes(url: string, parse: (json: unknown) => RateQuotes, fetchImpl: typeof fetch): Promise<RateQuotes> {
  const { host } = new URL(url);
  let reason = '';
  // Asked twice: one slow or refused answer must not cost a whole tick, when two of them age the rate out.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const quotes = parse(await res.json());
        if (Object.keys(quotes).length > 0) return quotes;
        reason = 'no usable price in the answer';
      } else {
        await res.body?.cancel();
        reason = `HTTP ${res.status}`;
      }
    } catch (err) {
      reason = (err as Error).message;
    }
  }
  console.warn('rate source failed', { source: host, reason });
  return {};
}

/**
 * Refresh BTC rates into KV as `{ rate, sources, fetchedAt }` (CODE-13). A
 * currency is updated only when at least two of the three sources agree within
 * 2% (`combineRates`); otherwise the old value ages out and pricing in that
 * currency fails closed after 10 min.
 */
export async function refreshRates(env: Env, now: number, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const currencies = rateCurrencies(env);
  const ratesUrl = env.RATES_URL?.trim() || env.MEMPOOL_URL;
  const coinbase = stripTrailingSlashes(env.COINBASE_URL ?? 'https://api.coinbase.com');
  const krakenUrl = env.KRAKEN_URL?.trim() || 'https://api.kraken.com';
  const pairs = krakenUrl.toLowerCase() === 'off' ? [] : currencies.filter((c) => KRAKEN_CURRENCIES.includes(c)).map((c) => `XBT${c}`);
  const [mempool, cb, kraken] = await Promise.all([
    fetchQuotes(`${stripTrailingSlashes(ratesUrl)}/api/v1/prices`, parseMempoolPrices, fetchImpl),
    fetchQuotes(`${coinbase}/v2/exchange-rates?currency=BTC`, parseCoinbaseRates, fetchImpl),
    pairs.length > 0 ? fetchQuotes(`${stripTrailingSlashes(krakenUrl)}/0/public/Ticker?pair=${pairs.join(',')}`, parseKrakenTicker, fetchImpl) : Promise.resolve<RateQuotes>({}),
  ]);
  const mempoolSource = new URL(ratesUrl).host;
  const updated: string[] = [];
  for (const cur of currencies) {
    const combined = combineRates([{ source: mempoolSource, rate: mempool[cur] }, { source: 'coinbase', rate: cb[cur] }, { source: 'kraken', rate: kraken[cur] }], now);
    if (!combined) {
      console.error(`rate for ${cur} not refreshed: sources missing or disagree`, { [mempoolSource]: mempool[cur] ?? null, coinbase: cb[cur] ?? null, kraken: kraken[cur] ?? null });
      continue;
    }
    await env.RATES.put(`rate:BTC_${cur}`, JSON.stringify(combined));
    updated.push(cur);
  }
  return updated;
}

/**
 * Sign-in housekeeping (ADR 0011): expired sessions, challenges and email links are deleted a day after they
 * end; audit rows after 400 days. Rows are hashes only, so this is about size, not secrecy.
 */
export async function authHousekeeping(env: Env, now: number): Promise<void> {
  const day = 86_400_000;
  await env.DB.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').bind(now - day).run();
  await env.DB.prepare('DELETE FROM magic_links WHERE expires_at < ?').bind(now - day).run();
  await env.DB.prepare('DELETE FROM not_me_links WHERE expires_at < ?').bind(now - day).run();
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)').bind(now - day, now - 30 * day).run();
  await pruneAudit(env, now);
}
