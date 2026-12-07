import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CASHOUT_ASSETS } from '../core/offramp-registry';
import { toAtomicUnits } from '../core/solana-pay';
import type { CashoutAsset, JupiterSwapQuote } from '../core/types';

const JUPITER_QUOTE_BASE = 'https://lite-api.jup.ag/swap/v1/quote';
const QUOTE_TTL_MS = 30_000;
const QUOTE_TIMEOUT_MS = 2_500;
const MAX_CALLS_PER_MINUTE = 45;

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
  inputMint?: string;
  outputMint?: string;
  inAmount?: string;
  outAmount?: string;
  otherAmountThreshold?: string;
  priceImpactPct?: string;
  slippageBps?: number;
  contextSlot?: number;
}

async function fetchLiveJupiterQuote(
  inputAsset: CashoutAsset,
  outputAsset: CashoutAsset,
  inputAmount: number,
  slippageBps = 50,
): Promise<JupiterSwapQuote | null> {
  if (!canCallJupiter()) {
    return loadRecordedSwapQuote(inputAsset, outputAsset);
  }

  const inMeta = CASHOUT_ASSETS[inputAsset];
  const outMeta = CASHOUT_ASSETS[outputAsset];
  const atomic = toAtomicUnits(inputAmount, inMeta.decimals).toString();
  const url = `${JUPITER_QUOTE_BASE}?inputMint=${inMeta.mint}&outputMint=${outMeta.mint}&amount=${atomic}&slippageBps=${slippageBps}`;

  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!response.ok) {
      return loadRecordedSwapQuote(inputAsset, outputAsset);
    }
    const raw = (await response.json()) as RawJupiterQuote;
    if (!raw.inAmount || !raw.outAmount) {
      return loadRecordedSwapQuote(inputAsset, outputAsset);
    }
    return {
      inputAsset,
      outputAsset,
      inputMint: inMeta.mint,
      outputMint: outMeta.mint,
      inAmountAtomic: raw.inAmount,
      outAmountAtomic: raw.outAmount,
      otherAmountThresholdAtomic: raw.otherAmountThreshold ?? raw.outAmount,
      priceImpactPct: Number(raw.priceImpactPct ?? '0') || 0,
      slippageBps: typeof raw.slippageBps === 'number' ? raw.slippageBps : slippageBps,
      contextSlot: typeof raw.contextSlot === 'number' ? raw.contextSlot : null,
      fetchedAt: new Date().toISOString(),
      source: 'live-jupiter',
    };
  } catch {
    return loadRecordedSwapQuote(inputAsset, outputAsset);
  }
}

export async function getJupiterSwapQuote(
  inputAsset: CashoutAsset,
  outputAsset: CashoutAsset,
  inputAmount: number,
): Promise<JupiterSwapQuote | null> {
  if (inputAsset === outputAsset) return null;

  // Bucket amount slightly to maximize cache sharing across nearby requests
  const roundedKeyAmount = inputAsset === 'SOL' ? inputAmount.toFixed(2) : Math.round(inputAmount).toString();
  const key = `${inputAsset}->${outputAsset}:${roundedKeyAmount}`;
  const cached = quoteCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < QUOTE_TTL_MS) {
    return cached.quote;
  }

  let promise = inFlightQuotes.get(key);
  if (!promise) {
    promise = fetchLiveJupiterQuote(inputAsset, outputAsset, inputAmount)
      .then((quote) => {
        if (quote) {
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
