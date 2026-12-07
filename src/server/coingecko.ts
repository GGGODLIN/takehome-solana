import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { FIAT_ORDER, UNIQUE_EXCHANGE_IDS } from '../core/offramp-registry';
import type { ExchangeTickerSnapshot, MarketSnapshot } from '../core/types';

const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const PUBLIC_BASE = 'https://api.coingecko.com/api/v3';

const CACHE_TTL_MS = 5 * 60 * 1000;
const FALLBACK_CACHE_TTL_MS = 60 * 1000;
const AUTH_CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 10_000;

const COINS: Array<'usd-coin' | 'tether' | 'solana'> = ['usd-coin', 'tether', 'solana'];

const GLOBAL_EXCHANGE_IDS = new Set([
  'kraken',
  'gdax',
  'okex',
  'bybit_spot',
  'binance',
  'bitstamp',
  'bitvavo',
]);

interface RawCoinGeckoTicker {
  base?: unknown;
  target?: unknown;
  market?: { name?: unknown; identifier?: unknown };
  last?: unknown;
  converted_last?: { usd?: unknown };
  bid_ask_spread_percentage?: unknown;
  cost_to_move_down_usd?: unknown;
  converted_volume?: { usd?: unknown };
  is_stale?: unknown;
  is_anomaly?: unknown;
  timestamp?: unknown;
  trade_url?: unknown;
}

interface RawCoinGeckoTickersResponse {
  tickers?: unknown;
}

interface CacheState {
  snapshot: MarketSnapshot | null;
  fetchedAtMs: number;
  ttlMs: number;
  inFlight: Promise<MarketSnapshot> | null;
  proBlockedUntilMs: number;
  demoBlockedUntilMs: number;
}

const state: CacheState = {
  snapshot: null,
  fetchedAtMs: 0,
  ttlMs: CACHE_TTL_MS,
  inFlight: null,
  proBlockedUntilMs: 0,
  demoBlockedUntilMs: 0,
};

function getApiKeys(): { proKey: string; demoKey: string } {
  const tierHint = (process.env.COINGECKO_API_TIER ?? process.env.COINGECKO_KEY_TIER ?? '').trim().toLowerCase();
  const primaryKey = process.env.COINGECKO_API_KEY?.trim() ?? '';
  const explicitDemoKey = process.env.COINGECKO_DEMO_API_KEY?.trim() ?? '';

  if (tierHint === 'demo') {
    return {
      proKey: '',
      demoKey: explicitDemoKey || primaryKey,
    };
  }
  return {
    proKey: primaryKey,
    demoKey: explicitDemoKey,
  };
}

class UpstreamHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`CoinGecko HTTP ${status}`);
    this.status = status;
  }
}

async function fetchJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      ...headers,
    },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new UpstreamHttpError(response.status);
  }

  return (await response.json()) as T;
}

function validateSimplePrices(raw: unknown): MarketSnapshot['simplePrices'] {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid CoinGecko simple/price payload.');
  }
  const obj = raw as Record<string, unknown>;
  const out: MarketSnapshot['simplePrices'] = {
    'usd-coin': {},
    tether: {},
    solana: {},
  };
  for (const coin of COINS) {
    const entry = obj[coin];
    if (entry && typeof entry === 'object') {
      for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          out[coin][k.toLowerCase()] = v;
        }
      }
    }
  }
  return out;
}

function normalizeTicker(
  coinId: 'usd-coin' | 'tether' | 'solana',
  raw: unknown,
): ExchangeTickerSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as RawCoinGeckoTicker;
  const exchangeId = typeof row.market?.identifier === 'string' ? row.market.identifier.trim() : '';
  const target = typeof row.target === 'string' ? row.target.trim().toUpperCase() : '';
  if (!exchangeId || !target || typeof row.last !== 'number' || !Number.isFinite(row.last) || row.last <= 0) {
    return null;
  }
  if (!FIAT_ORDER.includes(target as (typeof FIAT_ORDER)[number])) {
    return null;
  }

  return {
    exchangeId,
    exchangeName: typeof row.market?.name === 'string' && row.market.name.trim() ? row.market.name.trim() : exchangeId,
    coinId,
    base: typeof row.base === 'string' && row.base.trim() ? row.base.trim().toUpperCase() : coinId,
    target,
    last: row.last,
    convertedLastUsd:
      typeof row.converted_last?.usd === 'number' && Number.isFinite(row.converted_last.usd) && row.converted_last.usd > 0
        ? row.converted_last.usd
        : null,
    bidAskSpreadPct:
      typeof row.bid_ask_spread_percentage === 'number' && Number.isFinite(row.bid_ask_spread_percentage)
        ? row.bid_ask_spread_percentage
        : null,
    costToMoveDownUsd:
      typeof row.cost_to_move_down_usd === 'number' && Number.isFinite(row.cost_to_move_down_usd)
        ? row.cost_to_move_down_usd
        : null,
    volumeUsd:
      typeof row.converted_volume?.usd === 'number' && Number.isFinite(row.converted_volume.usd)
        ? row.converted_volume.usd
        : null,
    isStale: Boolean(row.is_stale),
    isAnomaly: Boolean(row.is_anomaly),
    timestamp: typeof row.timestamp === 'string' ? row.timestamp : null,
    tradeUrl: typeof row.trade_url === 'string' ? row.trade_url : null,
  };
}

async function fetchLiveFromTier(
  tier: 'pro' | 'demo' | 'public',
  apiKey: string,
): Promise<{ snapshot: MarketSnapshot | null; authFailed: boolean }> {
  const baseUrl = tier === 'pro' ? PRO_BASE : PUBLIC_BASE;
  const headers: Record<string, string> = {};
  if (tier === 'pro' && apiKey) {
    headers['x-cg-pro-api-key'] = apiKey;
  } else if (tier === 'demo' && apiKey) {
    headers['x-cg-demo-api-key'] = apiKey;
  }

  const globalIds = UNIQUE_EXCHANGE_IDS.filter((id) => GLOBAL_EXCHANGE_IDS.has(id));
  const regionalIds = UNIQUE_EXCHANGE_IDS.filter((id) => !GLOBAL_EXCHANGE_IDS.has(id));
  const exchangeBatches = [globalIds, regionalIds].filter((b) => b.length > 0);

  const vsCurrencies = encodeURIComponent(['usd', ...FIAT_ORDER.map((f) => f.toLowerCase())].join(','));
  const simpleUrl = `${baseUrl}/simple/price?ids=usd-coin,tether,solana&vs_currencies=${vsCurrencies}`;

  const tickerTasks: Array<{ coinId: 'usd-coin' | 'tether' | 'solana'; url: string }> = [];
  for (const coinId of COINS) {
    for (const batch of exchangeBatches) {
      tickerTasks.push({
        coinId,
        url: `${baseUrl}/coins/${coinId}/tickers?exchange_ids=${encodeURIComponent(batch.join(','))}&depth=true`,
      });
    }
  }

  const settled = await Promise.allSettled([
    fetchJson<unknown>(simpleUrl, headers),
    ...tickerTasks.map((task) => fetchJson<RawCoinGeckoTickersResponse>(task.url, headers)),
  ]);

  let authFailed = false;
  let anyFailed = false;
  for (const res of settled) {
    if (res.status === 'rejected') {
      anyFailed = true;
      const reason: unknown = res.reason;
      if (reason instanceof UpstreamHttpError && (reason.status === 401 || reason.status === 403)) {
        authFailed = true;
      }
    }
  }

  if (anyFailed) {
    return { snapshot: null, authFailed };
  }

  try {
    const simpleRes = settled[0] as PromiseFulfilledResult<unknown>;
    const simplePrices = validateSimplePrices(simpleRes.value);

    const deduped = new Map<string, ExchangeTickerSnapshot>();
    for (let i = 0; i < tickerTasks.length; i++) {
      const coinId = tickerTasks[i]!.coinId;
      const tickerRes = settled[i + 1] as PromiseFulfilledResult<RawCoinGeckoTickersResponse>;
      const rawList = Array.isArray(tickerRes.value?.tickers) ? tickerRes.value.tickers : [];
      for (const raw of rawList) {
        const normalized = normalizeTicker(coinId, raw);
        if (!normalized) continue;
        const key = `${normalized.exchangeId}|${normalized.coinId}|${normalized.target}`;
        const existing = deduped.get(key);
        if (!existing || (normalized.volumeUsd ?? 0) > (existing.volumeUsd ?? 0)) {
          deduped.set(key, normalized);
        }
      }
    }

    if (deduped.size === 0) {
      return { snapshot: null, authFailed: false };
    }

    const nowMs = Date.now();
    return {
      authFailed: false,
      snapshot: {
        schemaVersion: '1.0.0',
        sourceTier: tier === 'pro' ? 'pro' : 'demo',
        fetchedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + CACHE_TTL_MS).toISOString(),
        cacheAgeMs: 0,
        simplePrices,
        tickers: Array.from(deduped.values()),
        warnings: [],
      },
    };
  } catch {
    return { snapshot: null, authFailed: false };
  }
}

export async function loadRecordedMarketSnapshot(): Promise<MarketSnapshot> {
  const filePath = path.join(process.cwd(), 'data', 'recorded-market-snapshot.json');
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw) as MarketSnapshot;
  const fetchedMs = Date.parse(parsed.fetchedAt);
  const ageMs = Number.isFinite(fetchedMs) ? Math.max(0, Date.now() - fetchedMs) : 0;
  return {
    ...parsed,
    sourceTier: 'recorded-snapshot',
    cacheAgeMs: ageMs,
    warnings: [
      ...parsed.warnings,
      'Serving recorded verified CoinGecko snapshot because live upstream API was unavailable.',
    ],
  };
}

async function refreshSnapshot(): Promise<MarketSnapshot> {
  const warnings: string[] = [];
  const { proKey, demoKey } = getApiKeys();
  const nowMs = Date.now();

  // Tier 1: Pro Analyst API
  if (proKey && nowMs >= state.proBlockedUntilMs) {
    const res = await fetchLiveFromTier('pro', proKey);
    if (res.snapshot) {
      state.snapshot = res.snapshot;
      state.fetchedAtMs = Date.now();
      state.ttlMs = CACHE_TTL_MS;
      return res.snapshot;
    }
    if (res.authFailed) {
      state.proBlockedUntilMs = Date.now() + AUTH_CIRCUIT_COOLDOWN_MS;
      warnings.push('CoinGecko Pro key returned auth error; falling back to Demo/Public tier.');
    } else {
      warnings.push('CoinGecko Pro upstream temporarily unavailable; trying fallback tier.');
    }
  }

  // Tier 2: Demo API (if configured independently)
  if (demoKey && Date.now() >= state.demoBlockedUntilMs) {
    const res = await fetchLiveFromTier('demo', demoKey);
    if (res.snapshot) {
      res.snapshot.warnings = [...warnings, ...res.snapshot.warnings];
      state.snapshot = res.snapshot;
      state.fetchedAtMs = Date.now();
      state.ttlMs = CACHE_TTL_MS;
      return res.snapshot;
    }
    if (res.authFailed) {
      state.demoBlockedUntilMs = Date.now() + AUTH_CIRCUIT_COOLDOWN_MS;
      warnings.push('CoinGecko Demo key returned auth error; trying public tier.');
    } else {
      warnings.push('CoinGecko Demo tier unavailable.');
    }
  }

  // Tier 3: Public CoinGecko API (no key)
  const pubRes = await fetchLiveFromTier('public', '');
  if (pubRes.snapshot) {
    pubRes.snapshot.warnings = [...warnings, ...pubRes.snapshot.warnings];
    state.snapshot = pubRes.snapshot;
    state.fetchedAtMs = Date.now();
    state.ttlMs = CACHE_TTL_MS;
    return pubRes.snapshot;
  }
  warnings.push('CoinGecko public tier unavailable.');

  // Tier 4: Stale in-memory cache with short retry backoff
  if (state.snapshot) {
    state.fetchedAtMs = Date.now();
    state.ttlMs = FALLBACK_CACHE_TTL_MS;
    return {
      ...state.snapshot,
      cacheAgeMs: Math.max(0, Date.now() - Date.parse(state.snapshot.fetchedAt)),
      warnings: [...warnings, 'Serving cached CoinGecko snapshot during upstream outage.'],
    };
  }

  // Tier 5: Recorded snapshot on disk (cached briefly for 60s to prevent upstream retry storms)
  const recorded = await loadRecordedMarketSnapshot();
  recorded.warnings = [...warnings, ...recorded.warnings];
  state.snapshot = recorded;
  state.fetchedAtMs = Date.now();
  state.ttlMs = FALLBACK_CACHE_TTL_MS;
  return recorded;
}

/**
 * Returns a fresh or cached CoinGecko market snapshot with in-flight request coalescing.
 */
export async function getMarketSnapshot(options?: { forceRefresh?: boolean }): Promise<MarketSnapshot> {
  const nowMs = Date.now();
  if (!options?.forceRefresh && state.snapshot && nowMs - state.fetchedAtMs < state.ttlMs) {
    const snapTime = Date.parse(state.snapshot.fetchedAt);
    return {
      ...state.snapshot,
      cacheAgeMs: Number.isFinite(snapTime) ? Math.max(0, nowMs - snapTime) : 0,
    };
  }

  if (!state.inFlight) {
    state.inFlight = refreshSnapshot().finally(() => {
      state.inFlight = null;
    });
  }

  return state.inFlight;
}
