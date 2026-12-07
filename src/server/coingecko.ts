import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { FIAT_ORDER, UNIQUE_EXCHANGE_IDS } from '../core/offramp-registry';
import type { ExchangeTickerSnapshot, MarketSnapshot } from '../core/types';

const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const PUBLIC_BASE = 'https://api.coingecko.com/api/v3';

const CACHE_TTL_MS = 5 * 60 * 1000;
const AUTH_CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 10_000;

const COINS: Array<'usd-coin' | 'tether' | 'solana'> = ['usd-coin', 'tether', 'solana'];

interface RawCoinGeckoTicker {
  base?: string;
  target?: string;
  market?: { name?: string; identifier?: string };
  last?: number;
  converted_last?: { usd?: number };
  bid_ask_spread_percentage?: number | null;
  cost_to_move_down_usd?: number | null;
  converted_volume?: { usd?: number };
  is_stale?: boolean;
  is_anomaly?: boolean;
  timestamp?: string | null;
  trade_url?: string | null;
}

interface RawCoinGeckoTickersResponse {
  tickers?: RawCoinGeckoTicker[];
}

interface CacheState {
  snapshot: MarketSnapshot | null;
  fetchedAtMs: number;
  inFlight: Promise<MarketSnapshot> | null;
  proBlockedUntilMs: number;
}

const state: CacheState = {
  snapshot: null,
  fetchedAtMs: 0,
  inFlight: null,
  proBlockedUntilMs: 0,
};

function getApiKeyConfig(): { key: string; tier: 'pro' | 'demo' | 'public' } {
  const proKey = process.env.COINGECKO_API_KEY?.trim();
  if (proKey) {
    const forceDemo = process.env.COINGECKO_KEY_TIER?.toLowerCase() === 'demo';
    return { key: proKey, tier: forceDemo ? 'demo' : 'pro' };
  }
  const demoKey = process.env.COINGECKO_DEMO_API_KEY?.trim();
  if (demoKey) {
    return { key: demoKey, tier: 'demo' };
  }
  return { key: '', tier: 'public' };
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
    const err = new Error(`CoinGecko HTTP ${response.status}`);
    (err as Error & { status?: number }).status = response.status;
    throw err;
  }

  return (await response.json()) as T;
}

function normalizeTicker(
  coinId: 'usd-coin' | 'tether' | 'solana',
  raw: RawCoinGeckoTicker,
): ExchangeTickerSnapshot | null {
  const exchangeId = raw.market?.identifier?.trim();
  const target = raw.target?.trim().toUpperCase();
  if (!exchangeId || !target || typeof raw.last !== 'number' || !Number.isFinite(raw.last)) {
    return null;
  }
  if (!FIAT_ORDER.includes(target as (typeof FIAT_ORDER)[number])) {
    return null;
  }

  return {
    exchangeId,
    exchangeName: raw.market?.name?.trim() || exchangeId,
    coinId,
    base: raw.base?.trim().toUpperCase() || coinId,
    target,
    last: raw.last,
    convertedLastUsd:
      typeof raw.converted_last?.usd === 'number' && Number.isFinite(raw.converted_last.usd)
        ? raw.converted_last.usd
        : null,
    bidAskSpreadPct:
      typeof raw.bid_ask_spread_percentage === 'number' && Number.isFinite(raw.bid_ask_spread_percentage)
        ? raw.bid_ask_spread_percentage
        : null,
    costToMoveDownUsd:
      typeof raw.cost_to_move_down_usd === 'number' && Number.isFinite(raw.cost_to_move_down_usd)
        ? raw.cost_to_move_down_usd
        : null,
    volumeUsd:
      typeof raw.converted_volume?.usd === 'number' && Number.isFinite(raw.converted_volume.usd)
        ? raw.converted_volume.usd
        : null,
    isStale: Boolean(raw.is_stale),
    isAnomaly: Boolean(raw.is_anomaly),
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : null,
    tradeUrl: typeof raw.trade_url === 'string' ? raw.trade_url : null,
  };
}

const GLOBAL_EXCHANGE_IDS = new Set([
  'kraken',
  'gdax',
  'okex',
  'bybit_spot',
  'binance',
  'bitstamp',
  'bitvavo',
]);

async function fetchLiveFromTier(
  tier: 'pro' | 'demo' | 'public',
  apiKey: string,
): Promise<MarketSnapshot> {
  const baseUrl = tier === 'pro' ? PRO_BASE : PUBLIC_BASE;
  const headers: Record<string, string> = {};
  if (tier === 'pro' && apiKey) {
    headers['x-cg-pro-api-key'] = apiKey;
  } else if (tier === 'demo' && apiKey) {
    headers['x-cg-demo-api-key'] = apiKey;
  }

  // Split global multi-pair venues from regional fiat venues so Binance/OKX pairs never push
  // regional TWD/INR/AUD/TRY books off page 1 (CoinGecko caps 100 tickers per page).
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

  const [simplePrices, ...tickerResponses] = await Promise.all([
    fetchJson<MarketSnapshot['simplePrices']>(simpleUrl, headers),
    ...tickerTasks.map((task) => fetchJson<RawCoinGeckoTickersResponse>(task.url, headers)),
  ]);

  const deduped = new Map<string, ExchangeTickerSnapshot>();
  for (let i = 0; i < tickerTasks.length; i++) {
    const coinId = tickerTasks[i]!.coinId;
    const rows = tickerResponses[i]?.tickers ?? [];
    for (const raw of rows) {
      const normalized = normalizeTicker(coinId, raw);
      if (!normalized) continue;
      const key = `${normalized.exchangeId}|${normalized.coinId}|${normalized.target}`;
      const existing = deduped.get(key);
      // Prefer highest-volume market if an exchange exposes duplicate base symbols
      if (!existing || (normalized.volumeUsd ?? 0) > (existing.volumeUsd ?? 0)) {
        deduped.set(key, normalized);
      }
    }
  }

  const nowMs = Date.now();
  return {
    schemaVersion: '1.0.0',
    sourceTier: tier === 'pro' ? 'pro' : 'demo',
    fetchedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + CACHE_TTL_MS).toISOString(),
    cacheAgeMs: 0,
    simplePrices,
    tickers: Array.from(deduped.values()),
    warnings: [],
  };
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
  const { key, tier } = getApiKeyConfig();
  const nowMs = Date.now();

  if (tier === 'pro' && key && nowMs >= state.proBlockedUntilMs) {
    try {
      const snap = await fetchLiveFromTier('pro', key);
      state.snapshot = snap;
      state.fetchedAtMs = Date.now();
      return snap;
    } catch (err) {
      const status = (err as Error & { status?: number }).status;
      if (status === 401 || status === 403) {
        state.proBlockedUntilMs = Date.now() + AUTH_CIRCUIT_COOLDOWN_MS;
        warnings.push('CoinGecko Pro key returned auth error; falling back to public/recorded tier.');
      } else {
        warnings.push('CoinGecko Pro upstream temporarily unavailable; trying fallback tier.');
      }
    }
  }

  // Fallback 1: Demo / Public CoinGecko API
  try {
    const fallbackTier = tier === 'demo' && key ? 'demo' : 'public';
    const snap = await fetchLiveFromTier(fallbackTier, fallbackTier === 'demo' ? key : '');
    snap.warnings = [...warnings, ...snap.warnings];
    state.snapshot = snap;
    state.fetchedAtMs = Date.now();
    return snap;
  } catch {
    warnings.push('CoinGecko public tier unavailable.');
  }

  // Fallback 2: Stale in-memory cache if available
  if (state.snapshot) {
    return {
      ...state.snapshot,
      cacheAgeMs: Math.max(0, Date.now() - state.fetchedAtMs),
      warnings: [...warnings, 'Serving last cached CoinGecko snapshot during upstream outage.'],
    };
  }

  // Fallback 3: Recorded snapshot on disk
  const recorded = await loadRecordedMarketSnapshot();
  recorded.warnings = [...warnings, ...recorded.warnings];
  return recorded;
}

/**
 * Returns a fresh or cached 5-minute CoinGecko market snapshot with in-flight request coalescing.
 */
export async function getMarketSnapshot(options?: { forceRefresh?: boolean }): Promise<MarketSnapshot> {
  const nowMs = Date.now();
  if (!options?.forceRefresh && state.snapshot && nowMs - state.fetchedAtMs < CACHE_TTL_MS) {
    return {
      ...state.snapshot,
      cacheAgeMs: Math.max(0, nowMs - state.fetchedAtMs),
    };
  }

  if (!state.inFlight) {
    state.inFlight = refreshSnapshot().finally(() => {
      state.inFlight = null;
    });
  }

  return state.inFlight;
}
