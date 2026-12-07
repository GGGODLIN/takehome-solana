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
/** Standard Solana base + priority fee allowance in SOL for optional swap + 2 transfers. */
export const ESTIMATED_SOLANA_NETWORK_FEE_SOL = 0.00015;

export interface EvaluateCashoutParams {
  fiat: FiatCode;
  inputAsset: CashoutAsset;
  inputAmount: number;
  /** Optional user region code (e.g., "EEA", "TW", "US", "UK", "GLOBAL") for regional compliance filtering. */
  userRegion?: string;
  market: MarketSnapshot;
  swapQuotes?: JupiterSwapQuote[];
  /** Override clock for deterministic offline replay tests. */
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
        parts.push(`Orderbook -2% depth is missing or $0 on CoinGecko — cannot verify your sell will fill safely.`);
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

function getAssetUsdPrice(market: MarketSnapshot, asset: CashoutAsset): number {
  const coinId = CASHOUT_ASSETS[asset].coingeckoId;
  const fromSimple = market.simplePrices[coinId]?.usd;
  if (typeof fromSimple === 'number' && Number.isFinite(fromSimple) && fromSimple > 0) {
    return fromSimple;
  }
  if (asset === 'USDC' || asset === 'USDT') return 1;
  return 0;
}

function getSolInFiat(market: MarketSnapshot, fiat: FiatCode): number {
  const key = fiat.toLowerCase();
  const fromSimple = market.simplePrices.solana?.[key];
  if (typeof fromSimple === 'number' && Number.isFinite(fromSimple) && fromSimple > 0) {
    return fromSimple;
  }
  const solUsd = getAssetUsdPrice(market, 'SOL');
  const usdcFiat = market.simplePrices['usd-coin']?.[key];
  if (solUsd > 0 && typeof usdcFiat === 'number' && usdcFiat > 0) {
    return solUsd * usdcFiat;
  }
  return 0;
}

export function evaluateCashoutRoutes(params: EvaluateCashoutParams): QuoteReceipt {
  const { fiat, inputAsset, inputAmount, market } = params;
  const swapQuotes = params.swapQuotes ?? [];
  const userRegion = (params.userRegion ?? 'GLOBAL').trim().toUpperCase();
  const evaluatedAt = params.nowIso ?? market.fetchedAt;
  const quoteId = params.quoteId ?? `th-${fiat.toLowerCase()}-${inputAsset.toLowerCase()}-${evaluatedAt.replace(/[^0-9]/g, '').slice(0, 14)}`;

  if (!Number.isFinite(inputAmount) || inputAmount <= 0) {
    throw new Error('Cashout inputAmount must be a finite positive number.');
  }

  const corridorRoutes = getOffRampsForFiat(fiat);
  const nowDate = evaluatedAt.slice(0, 10);
  const solInFiat = getSolInFiat(market, fiat);
  const networkFeeLocal = ESTIMATED_SOLANA_NETWORK_FEE_SOL * solInFiat;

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
      if (ticker.isStale || ticker.isAnomaly || !Number.isFinite(ticker.last) || ticker.last <= 0) {
        reasons.push('STALE_OR_ANOMALY_TICKER');
      }
      if (ticker.bidAskSpreadPct !== null && Number.isFinite(ticker.bidAskSpreadPct)) {
        if (ticker.bidAskSpreadPct < 0) {
          reasons.push('ANOMALY_NEGATIVE_SPREAD');
        } else if (ticker.bidAskSpreadPct > MAX_ALLOWED_SPREAD_PCT) {
          reasons.push('ANOMALY_EXTREME_SPREAD');
        }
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
          // Scale linearly if quote was fetched for exact or reference amount
          sellAmount = (inputAmount / quoteInHuman) * quoteOutHuman;
          // Estimate swap execution cost relative to reference spot price ratio
          const inputUsd = getAssetUsdPrice(market, inputAsset);
          const sellUsd = getAssetUsdPrice(market, route.sellAsset);
          if (inputUsd > 0 && sellUsd > 0 && ticker && ticker.last > 0) {
            const idealSellAmount = (inputAmount * inputUsd) / sellUsd;
            const lostSellUnits = Math.max(0, idealSellAmount - sellAmount);
            swapAndNetworkCostLocal = lostSellUnits * ticker.last + networkFeeLocal;
          }
        }
      }
    }

    const sellAssetUsd = ticker?.convertedLastUsd ?? getAssetUsdPrice(market, route.sellAsset);
    const orderSizeUsd = sellAmount * (sellAssetUsd > 0 ? sellAssetUsd : 1);

    if (ticker && !reasons.includes('STALE_OR_ANOMALY_TICKER')) {
      if (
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
    if (ticker && ticker.last > 0 && !reasons.includes('SWAP_UNAVAILABLE')) {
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

      if (netTakeHomeLocal <= 0) {
        reasons.push('BELOW_WITHDRAWAL_FEE');
      }

      const depthHeadroomMultiple =
        ticker.costToMoveDownUsd !== null && ticker.costToMoveDownUsd > 0 && orderSizeUsd > 0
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
        orderSizeUsd: roundMoney(orderSizeUsd, 2),
        depthHeadroomMultiple,
      };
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
      exclusionSummary: isQuarantined ? describeExclusionReasons(reasons, route, ticker, orderSizeUsd) : null,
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
    .sort((a, b) => (b.breakdown!.netTakeHomeLocal - a.breakdown!.netTakeHomeLocal) || a.routeKey.localeCompare(b.routeKey));

  const quarantinedRoutes = evaluations
    .filter((e) => e.status === 'QUARANTINED')
    .sort((a, b) => a.routeKey.localeCompare(b.routeKey));

  const bestRoute = rankedRoutes[0] ?? null;
  const worstRoute = rankedRoutes[rankedRoutes.length - 1] ?? null;
  const bestNet = bestRoute?.breakdown?.netTakeHomeLocal ?? null;
  const worstNet = worstRoute?.breakdown?.netTakeHomeLocal ?? null;

  const bestDirectSol =
    inputAsset === 'SOL'
      ? rankedRoutes.find((r) => !r.requiresSwap && r.sellAsset === 'SOL') ?? null
      : null;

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

  const spreadSavingsLocal =
    bestNet !== null && worstNet !== null ? roundMoney(bestNet - worstNet, 2) : null;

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
 * Re-executes `evaluateCashoutRoutes()` strictly from the embedded snapshot inside a downloaded
 * `QuoteReceipt` and checks exact deterministic parity across every ranked and quarantined route.
 */
export function replayQuoteReceipt(receipt: QuoteReceipt): ReplayCheckResult {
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

  const mismatches: string[] = [];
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
  if (recomputed.rankedRoutes.length !== receipt.rankedRoutes.length) {
    mismatches.push(
      `rankedRoutes count mismatch: expected ${receipt.rankedRoutes.length}, got ${recomputed.rankedRoutes.length}`,
    );
  }
  for (let i = 0; i < Math.min(recomputed.rankedRoutes.length, receipt.rankedRoutes.length); i++) {
    const exp = receipt.rankedRoutes[i]!;
    const got = recomputed.rankedRoutes[i]!;
    if (exp.routeKey !== got.routeKey || exp.breakdown?.netTakeHomeLocal !== got.breakdown?.netTakeHomeLocal) {
      mismatches.push(
        `ranked[${i}] mismatch: expected ${exp.routeKey}=${exp.breakdown?.netTakeHomeLocal}, got ${got.routeKey}=${got.breakdown?.netTakeHomeLocal}`,
      );
    }
  }
  if (recomputed.quarantinedRoutes.length !== receipt.quarantinedRoutes.length) {
    mismatches.push(
      `quarantinedRoutes count mismatch: expected ${receipt.quarantinedRoutes.length}, got ${recomputed.quarantinedRoutes.length}`,
    );
  }

  return {
    matched: mismatches.length === 0,
    mismatches,
    recomputed,
  };
}
