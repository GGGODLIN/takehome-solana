import { CASHOUT_ASSETS, CONFIG_VERSION, FIAT_CORRIDORS, getOffRampsForFiat } from './offramp-registry';
import type {
  CashoutAsset,
  ExchangeTickerSnapshot,
  ExclusionReasonCode,
  FiatCode,
  JupiterSwapQuote,
  MarketSnapshot,
  OffRampRouteDef,
  QuoteReceipt,
  RouteEvaluation,
} from './types';

export const CALCULATOR_VERSION = '1.0.0' as const;
export const MAX_ALLOWED_SPREAD_PCT = 5.0;
/** Snapshots older than 15 minutes (or recorded fallback) are flagged stale / view-only for live execution. */
export const MAX_LIVE_SNAPSHOT_AGE_MS = 15 * 60 * 1000;
/** Standard Solana base + priority fee allowance in SOL for optional swap + 2 transfers. */
export const ESTIMATED_SOLANA_NETWORK_FEE_SOL = 0.00015;
/** Guard against absurd / corrupted upstream prices that could overflow finite JS numbers. */
const MAX_REASONABLE_LOCAL_VALUE = 1e12;

export interface EvaluateCashoutParams {
  fiat: FiatCode;
  inputAsset: CashoutAsset;
  inputAmount: number;
  /** Optional user region code (e.g., "EEA", "TW", "US", "UK", "GLOBAL") for regional compliance filtering. */
  userRegion?: string;
  market: MarketSnapshot;
  swapQuotes?: JupiterSwapQuote[];
  /** Explicit evaluation timestamp (online routes pass `new Date().toISOString()`; offline replay passes `receipt.evaluatedAt`). */
  nowIso?: string;
  quoteId?: string;
}

function roundMoney(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function formatFiatShort(fiat: FiatCode, value: number): string {
  const meta = FIAT_CORRIDORS[fiat];
  return `${meta.symbol}${value.toLocaleString('en-US', {
    minimumFractionDigits: meta.defaultDisplayDecimals,
    maximumFractionDigits: meta.defaultDisplayDecimals,
  })}`;
}

export function describeExclusionReasons(
  reasons: ExclusionReasonCode[],
  route: OffRampRouteDef,
  ticker: ExchangeTickerSnapshot | null,
  orderSizeUsd: number,
): string {
  const parts: string[] = [];
  for (const r of reasons) {
    switch (r) {
      case 'UNSUPPORTED_SOLANA_DEPOSIT':
        parts.push(route.solanaDepositNote);
        break;
      case 'REGION_RESTRICTED':
        parts.push(`${route.exchangeName} restricts ${route.sellAsset} deposits for your selected region (${route.eligibilityNote}).`);
        break;
      case 'CONFIG_EXPIRED':
        parts.push(`Exchange fee metadata expired on ${route.expiresAt} and requires re-verification.`);
        break;
      case 'MISSING_TICKER':
        parts.push(`No live CoinGecko ${route.sellAsset}/${route.fiat} ticker returned in this snapshot.`);
        break;
      case 'STALE_OR_ANOMALY_TICKER':
        parts.push(`CoinGecko flagged ${route.exchangeName} ${route.sellAsset}/${route.fiat} as stale or anomalous.`);
        break;
      case 'MISSING_SPREAD':
        parts.push(`CoinGecko omitted bid-ask spread for ${route.exchangeName} ${route.sellAsset}/${route.fiat}; refusing unverified execution cost.`);
        break;
      case 'ANOMALY_NEGATIVE_SPREAD':
        parts.push(
          `Quarantined crossed orderbook: CoinGecko reported a negative spread (${ticker?.bidAskSpreadPct?.toFixed(2)}%).`,
        );
        break;
      case 'ANOMALY_EXTREME_SPREAD':
        parts.push(
          `Quarantined wide spread: ${ticker?.bidAskSpreadPct?.toFixed(2)}% exceeds the ${MAX_ALLOWED_SPREAD_PCT}% consumer safety cap.`,
        );
        break;
      case 'DEPTH_UNKNOWN':
        parts.push(`Orderbook -2% depth or USD valuation is missing/$0 on CoinGecko — cannot verify your sell will fill safely.`);
        break;
      case 'DEPTH_LIMIT_EXCEEDED':
        parts.push(
          `Orderbook depth cliff: your ~$${Math.round(orderSizeUsd)} sell exceeds this book's $${Math.round(ticker?.costToMoveDownUsd ?? 0)} (-2%) depth.`,
        );
        break;
      case 'SWAP_UNAVAILABLE':
        parts.push(`Jupiter swap quote to convert into ${route.sellAsset} was unavailable.`);
        break;
      case 'BELOW_MIN_DEPOSIT':
        parts.push(`Amount is below ${route.exchangeName}'s minimum Solana deposit (${route.minimumDepositAsset} ${route.sellAsset}).`);
        break;
      case 'BELOW_WITHDRAWAL_FEE':
        parts.push(`Net payout after exchange fees is <= 0 (${route.withdrawalMethod}).`);
        break;
      case 'INVALID_QUOTE_MATH':
        parts.push(`Upstream ticker produced non-finite or out-of-range math and was quarantined fail-closed.`);
        break;
    }
  }
  return parts.join(' ');
}

function findMatchingTicker(
  market: MarketSnapshot,
  route: OffRampRouteDef,
): ExchangeTickerSnapshot | null {
  const coinId = CASHOUT_ASSETS[route.sellAsset].coingeckoId;
  return (
    market.tickers.find(
      (t) =>
        t.exchangeId === route.exchangeId &&
        t.coinId === coinId &&
        t.target.toUpperCase() === route.fiat.toUpperCase(),
    ) ?? null
  );
}

function findMatchingSwapQuote(
  swapQuotes: JupiterSwapQuote[],
  inputAsset: CashoutAsset,
  outputAsset: CashoutAsset,
): JupiterSwapQuote | null {
  return (
    swapQuotes.find((q) => q.inputAsset === inputAsset && q.outputAsset === outputAsset) ?? null
  );
}

export function getAssetUsdPrice(market: Pick<MarketSnapshot, 'simplePrices'>, asset: CashoutAsset): number | null {
  const coinId = CASHOUT_ASSETS[asset].coingeckoId;
  const fromSimple = market.simplePrices[coinId]?.usd;
  if (typeof fromSimple === 'number' && Number.isFinite(fromSimple) && fromSimple > 0) {
    return fromSimple;
  }
  if (asset === 'USDC' || asset === 'USDT') return 1;
  return null;
}

export function computeSellAssetUsdPrice(
  simplePrices: MarketSnapshot['simplePrices'],
  sellAsset: CashoutAsset,
  ticker: ExchangeTickerSnapshot | null,
): number | null {
  const tickerUsd =
    ticker?.convertedLastUsd !== null &&
    ticker?.convertedLastUsd !== undefined &&
    Number.isFinite(ticker.convertedLastUsd) &&
    ticker.convertedLastUsd > 0
      ? ticker.convertedLastUsd
      : null;
  return tickerUsd ?? getAssetUsdPrice({ simplePrices }, sellAsset);
}

function getSolInFiat(market: Pick<MarketSnapshot, 'simplePrices'>, fiat: FiatCode): number {
  const key = fiat.toLowerCase();
  const fromSimple = market.simplePrices.solana?.[key];
  if (typeof fromSimple === 'number' && Number.isFinite(fromSimple) && fromSimple > 0) {
    return fromSimple;
  }
  const solUsd = getAssetUsdPrice(market, 'SOL');
  const usdcFiat = market.simplePrices['usd-coin']?.[key];
  if (solUsd !== null && solUsd > 0 && typeof usdcFiat === 'number' && Number.isFinite(usdcFiat) && usdcFiat > 0) {
    return solUsd * usdcFiat;
  }
  return 0;
}

export function computeSolanaNetworkFeeLocal(
  simplePrices: MarketSnapshot['simplePrices'],
  fiat: FiatCode,
): number {
  return ESTIMATED_SOLANA_NETWORK_FEE_SOL * getSolInFiat({ simplePrices }, fiat);
}

/**
 * Shared pure indicative take-home calculation used by both the main calculator and Step 3
 * when a user enters an actual post-swap received quantity. Uses the exact unrounded Solana
 * network fee so Step 3 never drifts from `evaluateCashoutRoutes`.
 */
export function computeIndicativeNetTakeHomeLocal(params: {
  route: Pick<RouteEvaluation, 'fiat' | 'routeDef' | 'ticker' | 'breakdown'>;
  sellAmount: number;
  simplePrices: MarketSnapshot['simplePrices'];
}): number | null {
  const { route, sellAmount, simplePrices } = params;
  const ticker = route.ticker;
  if (!ticker || !Number.isFinite(ticker.last) || ticker.last <= 0 || !Number.isFinite(sellAmount) || sellAmount <= 0) {
    return route.breakdown?.netTakeHomeLocal ?? null;
  }
  const grossLocal = sellAmount * ticker.last;
  const safeSpreadPct =
    ticker.bidAskSpreadPct !== null && Number.isFinite(ticker.bidAskSpreadPct) && ticker.bidAskSpreadPct > 0
      ? ticker.bidAskSpreadPct
      : 0;
  const halfSpreadCostLocal = grossLocal * (safeSpreadPct / 100 / 2);
  const afterSpreadLocal = grossLocal - halfSpreadCostLocal;
  const takerFeeLocal = afterSpreadLocal * (route.routeDef.takerFeeBps / 10_000);
  const afterTakerLocal = afterSpreadLocal - takerFeeLocal;
  const withdrawalFeeLocal =
    route.routeDef.fiatWithdrawalFeeFlat +
    afterTakerLocal * ((route.routeDef.fiatWithdrawalFeeBps ?? 0) / 10_000);
  const networkFeeLocal = computeSolanaNetworkFeeLocal(simplePrices, route.fiat);
  const netTakeHomeLocal = Math.max(0, afterTakerLocal - withdrawalFeeLocal - networkFeeLocal);
  return roundMoney(netTakeHomeLocal, 2);
}

function computeMarketStale(market: MarketSnapshot, evaluatedAtIso: string): boolean {
  if (market.sourceTier === 'recorded-snapshot') return true;
  const fetchedMs = Date.parse(market.fetchedAt);
  const evalMs = Date.parse(evaluatedAtIso);
  if (!Number.isFinite(fetchedMs) || !Number.isFinite(evalMs)) return true;
  return evalMs - fetchedMs > MAX_LIVE_SNAPSHOT_AGE_MS || market.cacheAgeMs > MAX_LIVE_SNAPSHOT_AGE_MS;
}

export function evaluateCashoutRoutes(params: EvaluateCashoutParams): QuoteReceipt {
  const { fiat, inputAsset, inputAmount, market } = params;
  const swapQuotes = params.swapQuotes ?? [];
  const userRegion = (params.userRegion ?? 'GLOBAL').trim().toUpperCase();
  const evaluatedAt = params.nowIso ?? market.fetchedAt;
  const quoteId =
    params.quoteId ??
    `th-${fiat.toLowerCase()}-${inputAsset.toLowerCase()}-${evaluatedAt.replace(/[^0-9]/g, '').slice(0, 14)}`;

  if (!Number.isFinite(inputAmount) || inputAmount <= 0) {
    throw new Error('Cashout inputAmount must be a finite positive number.');
  }

  const corridorRoutes = getOffRampsForFiat(fiat);
  const nowDate = evaluatedAt.slice(0, 10);
  const networkFeeLocal = computeSolanaNetworkFeeLocal(market.simplePrices, fiat);
  const marketStale = computeMarketStale(market, evaluatedAt);

  const evaluations: RouteEvaluation[] = [];
  const usedTickers: ExchangeTickerSnapshot[] = [];
  const usedSwapQuotes: JupiterSwapQuote[] = [];

  for (const route of corridorRoutes) {
    // Consumer safety rule: never expose a stablecoin holder (USDC/USDT) to volatile SOL price swings
    // just to reach a SOL/fiat book. SOL holders, however, SHOULD compare direct SOL/fiat vs SOL->USDC/USDT.
    if ((inputAsset === 'USDC' || inputAsset === 'USDT') && route.sellAsset === 'SOL') {
      continue;
    }

    const requiresSwap = route.sellAsset !== inputAsset;
    const routeKey = requiresSwap
      ? `${route.offRampId}__via_${inputAsset.toLowerCase()}_to_${route.sellAsset.toLowerCase()}`
      : route.offRampId;

    const ticker = findMatchingTicker(market, route);
    if (ticker && !usedTickers.includes(ticker)) {
      usedTickers.push(ticker);
    }

    const swapQuote = requiresSwap
      ? findMatchingSwapQuote(swapQuotes, inputAsset, route.sellAsset)
      : null;
    if (swapQuote && !usedSwapQuotes.includes(swapQuote)) {
      usedSwapQuotes.push(swapQuote);
    }

    const reasons: ExclusionReasonCode[] = [];

    if (route.solanaDepositSupport === 'unsupported') {
      reasons.push('UNSUPPORTED_SOLANA_DEPOSIT');
    }
    if (userRegion !== 'GLOBAL' && route.restrictedRegions.includes(userRegion)) {
      reasons.push('REGION_RESTRICTED');
    }
    if (nowDate > route.expiresAt) {
      reasons.push('CONFIG_EXPIRED');
    }
    if (!ticker) {
      reasons.push('MISSING_TICKER');
    } else {
      if (
        ticker.isStale ||
        ticker.isAnomaly ||
        !Number.isFinite(ticker.last) ||
        ticker.last <= 0 ||
        ticker.last > MAX_REASONABLE_LOCAL_VALUE
      ) {
        reasons.push('STALE_OR_ANOMALY_TICKER');
      }
      if (ticker.bidAskSpreadPct === null || !Number.isFinite(ticker.bidAskSpreadPct)) {
        reasons.push('MISSING_SPREAD');
      } else if (ticker.bidAskSpreadPct < 0) {
        reasons.push('ANOMALY_NEGATIVE_SPREAD');
      } else if (ticker.bidAskSpreadPct > MAX_ALLOWED_SPREAD_PCT) {
        reasons.push('ANOMALY_EXTREME_SPREAD');
      }
    }

    // Compute sell quantity (either direct inputAmount or post-Jupiter output)
    let sellAmount = inputAmount;
    let swapAndNetworkCostLocal = networkFeeLocal;

    if (requiresSwap) {
      if (!swapQuote) {
        reasons.push('SWAP_UNAVAILABLE');
      } else {
        const outDecimals = CASHOUT_ASSETS[route.sellAsset].decimals;
        const inDecimals = CASHOUT_ASSETS[inputAsset].decimals;
        const quoteInHuman = Number(swapQuote.inAmountAtomic) / 10 ** inDecimals;
        const quoteOutHuman = Number(swapQuote.outAmountAtomic) / 10 ** outDecimals;
        if (!Number.isFinite(quoteInHuman) || quoteInHuman <= 0 || !Number.isFinite(quoteOutHuman) || quoteOutHuman <= 0) {
          reasons.push('SWAP_UNAVAILABLE');
        } else {
          sellAmount = (inputAmount / quoteInHuman) * quoteOutHuman;
          const inputUsd = getAssetUsdPrice(market, inputAsset);
          const sellUsd = getAssetUsdPrice(market, route.sellAsset);
          if (inputUsd !== null && sellUsd !== null && ticker && Number.isFinite(ticker.last) && ticker.last > 0) {
            const idealSellAmount = (inputAmount * inputUsd) / sellUsd;
            const lostSellUnits = Math.max(0, idealSellAmount - sellAmount);
            swapAndNetworkCostLocal = lostSellUnits * ticker.last + networkFeeLocal;
          }
        }
      }
    }

    const sellAssetUsd = computeSellAssetUsdPrice(market.simplePrices, route.sellAsset, ticker);
    const orderSizeUsd = sellAssetUsd !== null ? sellAmount * sellAssetUsd : Number.NaN;

    if (ticker && !reasons.includes('STALE_OR_ANOMALY_TICKER') && !reasons.includes('SWAP_UNAVAILABLE')) {
      if (
        !Number.isFinite(orderSizeUsd) ||
        orderSizeUsd <= 0 ||
        ticker.costToMoveDownUsd === null ||
        !Number.isFinite(ticker.costToMoveDownUsd) ||
        ticker.costToMoveDownUsd <= 0
      ) {
        reasons.push('DEPTH_UNKNOWN');
      } else if (orderSizeUsd > ticker.costToMoveDownUsd) {
        reasons.push('DEPTH_LIMIT_EXCEEDED');
      }
    }

    if (
      route.minimumDepositAsset !== null &&
      !reasons.includes('SWAP_UNAVAILABLE') &&
      sellAmount < route.minimumDepositAsset
    ) {
      reasons.push('BELOW_MIN_DEPOSIT');
    }

    let breakdown = null;
    if (
      ticker &&
      Number.isFinite(ticker.last) &&
      ticker.last > 0 &&
      !reasons.includes('SWAP_UNAVAILABLE')
    ) {
      const grossLocal = sellAmount * ticker.last;
      const safeSpreadPct =
        ticker.bidAskSpreadPct !== null && Number.isFinite(ticker.bidAskSpreadPct) && ticker.bidAskSpreadPct > 0
          ? ticker.bidAskSpreadPct
          : 0;
      const halfSpreadCostLocal = grossLocal * (safeSpreadPct / 100 / 2);
      const afterSpreadLocal = grossLocal - halfSpreadCostLocal;
      const takerFeeLocal = afterSpreadLocal * (route.takerFeeBps / 10_000);
      const afterTakerLocal = afterSpreadLocal - takerFeeLocal;
      const withdrawalFeeLocal =
        route.fiatWithdrawalFeeFlat +
        afterTakerLocal * ((route.fiatWithdrawalFeeBps ?? 0) / 10_000);
      const netTakeHomeLocal = afterTakerLocal - withdrawalFeeLocal - networkFeeLocal;

      const allFinite =
        Number.isFinite(grossLocal) &&
        Number.isFinite(halfSpreadCostLocal) &&
        Number.isFinite(takerFeeLocal) &&
        Number.isFinite(withdrawalFeeLocal) &&
        Number.isFinite(swapAndNetworkCostLocal) &&
        Number.isFinite(netTakeHomeLocal) &&
        grossLocal <= MAX_REASONABLE_LOCAL_VALUE &&
        netTakeHomeLocal <= MAX_REASONABLE_LOCAL_VALUE;

      if (!allFinite) {
        reasons.push('INVALID_QUOTE_MATH');
      } else {
        if (netTakeHomeLocal <= 0) {
          reasons.push('BELOW_WITHDRAWAL_FEE');
        }

        const depthHeadroomMultiple =
          ticker.costToMoveDownUsd !== null &&
          Number.isFinite(ticker.costToMoveDownUsd) &&
          ticker.costToMoveDownUsd > 0 &&
          Number.isFinite(orderSizeUsd) &&
          orderSizeUsd > 0
            ? roundMoney(ticker.costToMoveDownUsd / orderSizeUsd, 2)
            : null;

        breakdown = {
          grossLocal: roundMoney(grossLocal, 2),
          halfSpreadCostLocal: roundMoney(halfSpreadCostLocal, 2),
          takerFeeLocal: roundMoney(takerFeeLocal, 2),
          withdrawalFeeLocal: roundMoney(withdrawalFeeLocal, 2),
          swapAndNetworkCostLocal: roundMoney(swapAndNetworkCostLocal, 2),
          netTakeHomeLocal: roundMoney(netTakeHomeLocal, 2),
          effectiveRatePerInputUnit: roundMoney(netTakeHomeLocal / inputAmount, 4),
          orderSizeUsd: Number.isFinite(orderSizeUsd) ? roundMoney(orderSizeUsd, 2) : 0,
          depthHeadroomMultiple,
        };
      }
    }

    const isQuarantined = reasons.length > 0;
    evaluations.push({
      routeKey,
      offRampId: route.offRampId,
      exchangeId: route.exchangeId,
      exchangeName: route.exchangeName,
      fiat,
      inputAsset,
      sellAsset: route.sellAsset,
      requiresSwap,
      status: isQuarantined ? 'QUARANTINED' : 'RANKED',
      quoteMode: 'INDICATIVE_ONLY',
      exclusionReasons: reasons,
      exclusionSummary: isQuarantined
        ? describeExclusionReasons(reasons, route, ticker, Number.isFinite(orderSizeUsd) ? orderSizeUsd : 0)
        : null,
      routeDef: route,
      ticker,
      swapQuote,
      breakdown,
      savingsVsWorstLocal: null,
      savingsVsBestDirectSolLocal: null,
    });
  }

  const rankedRoutes = evaluations
    .filter((e) => e.status === 'RANKED' && e.breakdown !== null)
    .sort((a, b) => b.breakdown!.netTakeHomeLocal - a.breakdown!.netTakeHomeLocal || a.routeKey.localeCompare(b.routeKey));

  const quarantinedRoutes = evaluations
    .filter((e) => e.status === 'QUARANTINED')
    .sort((a, b) => a.routeKey.localeCompare(b.routeKey));

  const bestRoute = rankedRoutes[0] ?? null;
  const worstRoute = rankedRoutes[rankedRoutes.length - 1] ?? null;
  const bestNet = bestRoute?.breakdown?.netTakeHomeLocal ?? null;
  const worstNet = worstRoute?.breakdown?.netTakeHomeLocal ?? null;

  const bestDirectSol =
    inputAsset === 'SOL' ? rankedRoutes.find((r) => !r.requiresSwap && r.sellAsset === 'SOL') ?? null : null;

  for (const r of rankedRoutes) {
    if (worstNet !== null && r.breakdown) {
      r.savingsVsWorstLocal = roundMoney(r.breakdown.netTakeHomeLocal - worstNet, 2);
    }
    if (bestDirectSol?.breakdown && r.requiresSwap && r.breakdown) {
      r.savingsVsBestDirectSolLocal = roundMoney(
        r.breakdown.netTakeHomeLocal - bestDirectSol.breakdown.netTakeHomeLocal,
        2,
      );
    }
  }

  const spreadSavingsLocal = bestNet !== null && worstNet !== null ? roundMoney(bestNet - worstNet, 2) : null;

  const bestSwapRoute = rankedRoutes.find((r) => r.requiresSwap) ?? null;
  const bestSwapVsDirectSavingsLocal =
    bestSwapRoute?.savingsVsBestDirectSolLocal !== null && bestSwapRoute?.savingsVsBestDirectSolLocal !== undefined
      ? bestSwapRoute.savingsVsBestDirectSolLocal
      : null;

  let headline = `No verified Solana cashout routes currently pass all safety checks for ${inputAmount} ${inputAsset} -> ${fiat}.`;
  if (bestRoute && bestNet !== null) {
    const swapNote = bestRoute.requiresSwap ? ` (via Jupiter ${inputAsset} -> ${bestRoute.sellAsset})` : '';
    const worstLabel =
      worstRoute && worstRoute.exchangeName === bestRoute.exchangeName
        ? `${worstRoute.exchangeName} (${worstRoute.sellAsset}/${worstRoute.fiat})`
        : worstRoute?.exchangeName ?? '';
    const saveClause =
      spreadSavingsLocal !== null && spreadSavingsLocal > 0 && worstRoute && worstRoute.routeKey !== bestRoute.routeKey
        ? ` — saves ${formatFiatShort(fiat, spreadSavingsLocal)} vs. ${worstLabel}`
        : '';
    const trapClause =
      quarantinedRoutes.length > 0
        ? ` and avoids ${quarantinedRoutes.length} quarantined trap${quarantinedRoutes.length === 1 ? '' : 's'}`
        : '';
    headline = `Best indicative take-home: ${formatFiatShort(fiat, bestNet)} on ${bestRoute.exchangeName}${swapNote}${saveClause}${trapClause}.`;
  }

  return {
    schemaVersion: '1.0.0',
    calculatorVersion: CALCULATOR_VERSION,
    configVersion: CONFIG_VERSION,
    quoteId,
    evaluatedAt,
    quoteMode: 'INDICATIVE_ONLY',
    marketStale,
    input: {
      fiat,
      inputAsset,
      inputAmount,
      userRegion,
    },
    marketSource: {
      sourceTier: market.sourceTier,
      fetchedAt: market.fetchedAt,
      expiresAt: market.expiresAt,
      cacheAgeMs: market.cacheAgeMs,
    },
    summary: {
      totalConsideredRoutes: evaluations.length,
      rankedCount: rankedRoutes.length,
      quarantinedCount: quarantinedRoutes.length,
      bestRouteKey: bestRoute?.routeKey ?? null,
      bestNetTakeHomeLocal: bestNet,
      worstNetTakeHomeLocal: worstNet,
      spreadSavingsLocal,
      bestSwapVsDirectSavingsLocal,
      headline,
    },
    rankedRoutes,
    quarantinedRoutes,
    replaySnapshot: {
      simplePrices: market.simplePrices,
      tickers: usedTickers,
      swapQuotes: usedSwapQuotes,
    },
  };
}

export interface ReplayCheckResult {
  matched: boolean;
  mismatches: string[];
  recomputed: QuoteReceipt;
}

/**
 * Strictly re-executes `evaluateCashoutRoutes()` from the embedded snapshot inside a downloaded
 * `QuoteReceipt` and compares EVERY ranked breakdown field, EVERY quarantined route's exact
 * `exclusionReasons`, summary metrics, and version bindings.
 */
export function replayQuoteReceipt(receipt: QuoteReceipt): ReplayCheckResult {
  const mismatches: string[] = [];

  if (receipt.schemaVersion !== '1.0.0') {
    mismatches.push(`schemaVersion mismatch: expected 1.0.0, got ${String(receipt.schemaVersion)}`);
  }
  if (receipt.calculatorVersion !== CALCULATOR_VERSION) {
    mismatches.push(`calculatorVersion mismatch: expected ${CALCULATOR_VERSION}, got ${String(receipt.calculatorVersion)}`);
  }
  if (receipt.configVersion !== CONFIG_VERSION) {
    mismatches.push(`configVersion mismatch: expected ${CONFIG_VERSION}, got ${String(receipt.configVersion)}`);
  }

  const market: MarketSnapshot = {
    schemaVersion: '1.0.0',
    sourceTier: receipt.marketSource.sourceTier,
    fetchedAt: receipt.marketSource.fetchedAt,
    expiresAt: receipt.marketSource.expiresAt,
    cacheAgeMs: receipt.marketSource.cacheAgeMs,
    simplePrices: receipt.replaySnapshot.simplePrices,
    tickers: receipt.replaySnapshot.tickers,
    warnings: [],
  };

  const recomputed = evaluateCashoutRoutes({
    fiat: receipt.input.fiat,
    inputAsset: receipt.input.inputAsset,
    inputAmount: receipt.input.inputAmount,
    userRegion: receipt.input.userRegion,
    market,
    swapQuotes: receipt.replaySnapshot.swapQuotes,
    nowIso: receipt.evaluatedAt,
    quoteId: receipt.quoteId,
  });

  if (recomputed.marketStale !== receipt.marketStale) {
    mismatches.push(`marketStale mismatch: expected ${String(receipt.marketStale)}, got ${String(recomputed.marketStale)}`);
  }
  if (recomputed.summary.bestRouteKey !== receipt.summary.bestRouteKey) {
    mismatches.push(
      `bestRouteKey mismatch: expected ${receipt.summary.bestRouteKey}, got ${recomputed.summary.bestRouteKey}`,
    );
  }
  if (recomputed.summary.bestNetTakeHomeLocal !== receipt.summary.bestNetTakeHomeLocal) {
    mismatches.push(
      `bestNetTakeHomeLocal mismatch: expected ${receipt.summary.bestNetTakeHomeLocal}, got ${recomputed.summary.bestNetTakeHomeLocal}`,
    );
  }
  if (recomputed.summary.worstNetTakeHomeLocal !== receipt.summary.worstNetTakeHomeLocal) {
    mismatches.push(
      `worstNetTakeHomeLocal mismatch: expected ${receipt.summary.worstNetTakeHomeLocal}, got ${recomputed.summary.worstNetTakeHomeLocal}`,
    );
  }
  if (recomputed.summary.spreadSavingsLocal !== receipt.summary.spreadSavingsLocal) {
    mismatches.push(
      `spreadSavingsLocal mismatch: expected ${receipt.summary.spreadSavingsLocal}, got ${recomputed.summary.spreadSavingsLocal}`,
    );
  }
  if (recomputed.summary.bestSwapVsDirectSavingsLocal !== receipt.summary.bestSwapVsDirectSavingsLocal) {
    mismatches.push(
      `bestSwapVsDirectSavingsLocal mismatch: expected ${receipt.summary.bestSwapVsDirectSavingsLocal}, got ${recomputed.summary.bestSwapVsDirectSavingsLocal}`,
    );
  }
  if (recomputed.summary.rankedCount !== receipt.summary.rankedCount) {
    mismatches.push(`rankedCount mismatch: expected ${receipt.summary.rankedCount}, got ${recomputed.summary.rankedCount}`);
  }
  if (recomputed.summary.quarantinedCount !== receipt.summary.quarantinedCount) {
    mismatches.push(
      `quarantinedCount mismatch: expected ${receipt.summary.quarantinedCount}, got ${recomputed.summary.quarantinedCount}`,
    );
  }
  if (recomputed.summary.totalConsideredRoutes !== receipt.summary.totalConsideredRoutes) {
    mismatches.push(
      `totalConsideredRoutes mismatch: expected ${receipt.summary.totalConsideredRoutes}, got ${recomputed.summary.totalConsideredRoutes}`,
    );
  }
  if (recomputed.summary.headline !== receipt.summary.headline) {
    mismatches.push(`headline mismatch: expected "${receipt.summary.headline}", got "${recomputed.summary.headline}"`);
  }

  if (recomputed.rankedRoutes.length !== receipt.rankedRoutes.length) {
    mismatches.push(
      `rankedRoutes count mismatch: expected ${receipt.rankedRoutes.length}, got ${recomputed.rankedRoutes.length}`,
    );
  } else {
    for (let i = 0; i < receipt.rankedRoutes.length; i++) {
      const exp = receipt.rankedRoutes[i]!;
      const got = recomputed.rankedRoutes[i]!;
      if (exp.routeKey !== got.routeKey || exp.exchangeId !== got.exchangeId || exp.requiresSwap !== got.requiresSwap) {
        mismatches.push(`ranked[${i}] identity mismatch: expected ${exp.routeKey}, got ${got.routeKey}`);
        continue;
      }
      if (exp.savingsVsWorstLocal !== got.savingsVsWorstLocal) {
        mismatches.push(
          `ranked[${i}] (${exp.routeKey}).savingsVsWorstLocal mismatch: expected ${exp.savingsVsWorstLocal}, got ${got.savingsVsWorstLocal}`,
        );
      }
      if (exp.savingsVsBestDirectSolLocal !== got.savingsVsBestDirectSolLocal) {
        mismatches.push(
          `ranked[${i}] (${exp.routeKey}).savingsVsBestDirectSolLocal mismatch: expected ${exp.savingsVsBestDirectSolLocal}, got ${got.savingsVsBestDirectSolLocal}`,
        );
      }
      const eb = exp.breakdown;
      const gb = got.breakdown;
      if (!eb || !gb) {
        mismatches.push(`ranked[${i}] missing breakdown`);
        continue;
      }
      const fields: Array<keyof typeof eb> = [
        'grossLocal',
        'halfSpreadCostLocal',
        'takerFeeLocal',
        'withdrawalFeeLocal',
        'swapAndNetworkCostLocal',
        'netTakeHomeLocal',
        'effectiveRatePerInputUnit',
        'orderSizeUsd',
        'depthHeadroomMultiple',
      ];
      for (const f of fields) {
        if (eb[f] !== gb[f]) {
          mismatches.push(`ranked[${i}] (${exp.routeKey}).${f} mismatch: expected ${eb[f]}, got ${gb[f]}`);
        }
      }
    }
  }

  if (recomputed.quarantinedRoutes.length !== receipt.quarantinedRoutes.length) {
    mismatches.push(
      `quarantinedRoutes count mismatch: expected ${receipt.quarantinedRoutes.length}, got ${recomputed.quarantinedRoutes.length}`,
    );
  } else {
    for (let i = 0; i < receipt.quarantinedRoutes.length; i++) {
      const exp = receipt.quarantinedRoutes[i]!;
      const got = recomputed.quarantinedRoutes[i]!;
      if (exp.routeKey !== got.routeKey) {
        mismatches.push(`quarantined[${i}] routeKey mismatch: expected ${exp.routeKey}, got ${got.routeKey}`);
        continue;
      }
      const expReasons = [...(exp.exclusionReasons ?? [])].sort().join(',');
      const gotReasons = [...got.exclusionReasons].sort().join(',');
      if (expReasons !== gotReasons) {
        mismatches.push(
          `quarantined[${i}] (${exp.routeKey}) exclusionReasons mismatch: expected [${expReasons}], got [${gotReasons}]`,
        );
      }
    }
  }

  return {
    matched: mismatches.length === 0,
    mismatches,
    recomputed,
  };
}
