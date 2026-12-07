import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CASHOUT_ASSETS } from '../core/offramp-registry';
import { parseDecimalToAtomic } from '../core/solana-pay';
import type { CashoutAsset, JupiterSwapQuote } from '../core/types';

const JUPITER_QUOTE_BASE = 'https://lite-api.jup.ag/swap/v1/quote';
const QUOTE_TTL_MS = 30_000;
const QUOTE_TIMEOUT_MS = 2_500;
const MAX_CALLS_PER_MINUTE = 45;
const MAX_CACHE_ENTRIES = 200;

interface CacheEntry {
  quote: JupiterSwapQuote;
  fetchedAtMs: number;
}

const quoteCache = new Map<string, CacheEntry>();
const inFlightQuotes = new Map<string, Promise<JupiterSwapQuote | null>>();
let recentCallTimestamps: number[] = [];

function canCallJupiter(): boolean {
  const cutoff = Date.now() - 60_000;
  recentCallTimestamps = recentCallTimestamps.filter((ts) => ts >= cutoff);
  if (recentCallTimestamps.length >= MAX_CALLS_PER_MINUTE) {
    return false;
  }
  recentCallTimestamps.push(Date.now());
  return true;
}

function pruneQuoteCache(nowMs: number): void {
  for (const [k, entry] of quoteCache.entries()) {
    if (nowMs - entry.fetchedAtMs >= QUOTE_TTL_MS) {
      quoteCache.delete(k);
    }
  }
  while (quoteCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = quoteCache.keys().next().value;
    if (firstKey === undefined) break;
    quoteCache.delete(firstKey);
  }
}

async function loadRecordedSwapQuote(
  inputAsset: CashoutAsset,
  outputAsset: CashoutAsset,
): Promise<JupiterSwapQuote | null> {
  try {
    const filePath = path.join(process.cwd(), 'data', 'recorded-swap-quotes.json');
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as JupiterSwapQuote[];
    const match = parsed.find((q) => q.inputAsset === inputAsset && q.outputAsset === outputAsset);
    return match ? { ...match, source: 'recorded-snapshot' } : null;
  } catch {
    return null;
  }
}

interface RawJupiterQuote {
  inAmount?: unknown;
  outAmount?: unknown;
  otherAmountThreshold?: unknown;
  priceImpactPct?: unknown;
  slippageBps?: unknown;
  contextSlot?: unknown;
}

async function fetchLiveJupiterQuote(
  inputAsset: CashoutAsset,
  outputAsset: CashoutAsset,
  atomic: bigint,
  slippageBps = 50,
  allowRecordedFallback = true,
): Promise<JupiterSwapQuote | null> {
  if (!canCallJupiter()) {
    return allowRecordedFallback ? loadRecordedSwapQuote(inputAsset, outputAsset) : null;
  }

  const inMeta = CASHOUT_ASSETS[inputAsset];
  const outMeta = CASHOUT_ASSETS[outputAsset];
  const url = `${JUPITER_QUOTE_BASE}?inputMint=${inMeta.mint}&outputMint=${outMeta.mint}&amount=${atomic.toString()}&slippageBps=${slippageBps}`;

  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!response.ok) {
      return allowRecordedFallback ? loadRecordedSwapQuote(inputAsset, outputAsset) : null;
    }
    const raw = (await response.json()) as RawJupiterQuote;
    if (
      typeof raw.inAmount !== 'string' ||
      typeof raw.outAmount !== 'string' ||
      !/^\d+$/.test(raw.inAmount) ||
      !/^\d+$/.test(raw.outAmount) ||
      raw.inAmount !== atomic.toString() ||
      BigInt(raw.outAmount) <= 0n
    ) {
      return allowRecordedFallback ? loadRecordedSwapQuote(inputAsset, outputAsset) : null;
    }
    return {
      inputAsset,
      outputAsset,
      inputMint: inMeta.mint,
      outputMint: outMeta.mint,
      inAmountAtomic: raw.inAmount,
      outAmountAtomic: raw.outAmount,
      otherAmountThresholdAtomic:
        typeof raw.otherAmountThreshold === 'string' && /^\d+$/.test(raw.otherAmountThreshold)
          ? raw.otherAmountThreshold
          : raw.outAmount,
      priceImpactPct: Number(raw.priceImpactPct ?? 0) || 0,
      slippageBps: typeof raw.slippageBps === 'number' && Number.isFinite(raw.slippageBps) ? raw.slippageBps : slippageBps,
      contextSlot: typeof raw.contextSlot === 'number' && Number.isFinite(raw.contextSlot) ? raw.contextSlot : null,
      fetchedAt: new Date().toISOString(),
      source: 'live-jupiter',
    };
  } catch {
    return allowRecordedFallback ? loadRecordedSwapQuote(inputAsset, outputAsset) : null;
  }
}

export async function getJupiterSwapQuote(
  inputAsset: CashoutAsset,
  outputAsset: CashoutAsset,
  inputAmount: number | string,
  options?: { allowRecordedFallback?: boolean },
): Promise<JupiterSwapQuote | null> {
  if (inputAsset === outputAsset) return null;

  const inMeta = CASHOUT_ASSETS[inputAsset];
  const atomic = parseDecimalToAtomic(inputAmount, inMeta.decimals);
  if (atomic === null) return null;

  // Cache strictly by exact atomic input amount (never bucket dissimilar amounts!)
  const key = `${inputAsset}->${outputAsset}:${atomic.toString()}`;
  const nowMs = Date.now();
  const cached = quoteCache.get(key);
  if (cached && nowMs - cached.fetchedAtMs < QUOTE_TTL_MS) {
    return cached.quote;
  }

  let promise = inFlightQuotes.get(key);
  if (!promise) {
    promise = fetchLiveJupiterQuote(
      inputAsset,
      outputAsset,
      atomic,
      50,
      options?.allowRecordedFallback ?? true,
    )
      .then((quote) => {
        if (quote) {
          pruneQuoteCache(Date.now());
          quoteCache.set(key, { quote, fetchedAtMs: Date.now() });
        }
        return quote;
      })
      .finally(() => {
        inFlightQuotes.delete(key);
      });
    inFlightQuotes.set(key, promise);
  }

  return promise;
}

export async function getNeededSwapQuotes(
  inputAsset: CashoutAsset,
  inputAmount: number,
  sellAssets: CashoutAsset[],
): Promise<JupiterSwapQuote[]> {
  const targets = Array.from(new Set(sellAssets.filter((a) => a !== inputAsset)));
  if (targets.length === 0) return [];
  const results = await Promise.all(
    targets.map((target) => getJupiterSwapQuote(inputAsset, target, inputAmount)),
  );
  return results.filter((q): q is JupiterSwapQuote => q !== null);
}
