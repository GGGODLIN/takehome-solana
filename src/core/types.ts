export type FiatCode = 'EUR' | 'TWD' | 'GBP' | 'USD' | 'BRL' | 'TRY' | 'AUD' | 'INR';

export type CashoutAsset = 'USDC' | 'USDT' | 'SOL';

export type SolanaDepositSupport = 'supported' | 'unsupported' | 'check_account';

export type ExclusionReasonCode =
  | 'UNSUPPORTED_SOLANA_DEPOSIT'
  | 'REGION_RESTRICTED'
  | 'CONFIG_EXPIRED'
  | 'MISSING_TICKER'
  | 'STALE_OR_ANOMALY_TICKER'
  | 'MISSING_SPREAD'
  | 'ANOMALY_NEGATIVE_SPREAD'
  | 'ANOMALY_EXTREME_SPREAD'
  | 'DEPTH_UNKNOWN'
  | 'DEPTH_LIMIT_EXCEEDED'
  | 'SWAP_UNAVAILABLE'
  | 'BELOW_MIN_DEPOSIT'
  | 'BELOW_WITHDRAWAL_FEE'
  | 'INVALID_QUOTE_MATH';

export interface CashoutAssetMeta {
  symbol: CashoutAsset;
  coingeckoId: 'usd-coin' | 'tether' | 'solana';
  mint: string;
  decimals: number;
  label: string;
}

export interface FiatCorridorMeta {
  code: FiatCode;
  name: string;
  symbol: string;
  countryLabel: string;
  locale: string;
  defaultDisplayDecimals: number;
  defaultRailLabel: string;
}

export interface OffRampRouteDef {
  offRampId: string;
  exchangeId: string;
  exchangeName: string;
  fiat: FiatCode;
  sellAsset: CashoutAsset;
  solanaDepositSupport: SolanaDepositSupport;
  solanaDepositNote: string;
  /** Regions where this asset deposit/trade is restricted (e.g., EEA for USDT). */
  restrictedRegions: string[];
  /** Human-readable region eligibility label. */
  eligibilityNote: string;
  /** Minimum Solana deposit in sellAsset units (null = check exchange deposit screen before sending). */
  minimumDepositAsset: number | null;
  /** Exchange spot taker fee in basis points (e.g., 26 = 0.26%). */
  takerFeeBps: number;
  /** Local bank withdrawal fee in fiat units (flat fee). */
  fiatWithdrawalFeeFlat: number;
  /** Optional bank withdrawal percentage fee in bps. */
  fiatWithdrawalFeeBps?: number;
  withdrawalMethod: string;
  /** Official public fee/deposit reference URL. */
  sourceUrl: string;
  verifiedAt: string;
  expiresAt: string;
}

export interface ExchangeTickerSnapshot {
  exchangeId: string;
  exchangeName: string;
  coinId: 'usd-coin' | 'tether' | 'solana';
  base: string;
  target: string;
  last: number;
  convertedLastUsd: number | null;
  bidAskSpreadPct: number | null;
  costToMoveDownUsd: number | null;
  volumeUsd: number | null;
  isStale: boolean;
  isAnomaly: boolean;
  timestamp: string | null;
  tradeUrl: string | null;
}

export interface MarketSnapshot {
  schemaVersion: '1.0.0';
  sourceTier: 'pro' | 'demo' | 'recorded-snapshot';
  fetchedAt: string;
  expiresAt: string;
  cacheAgeMs: number;
  /** Reference fiat-per-USD simple prices from CoinGecko /simple/price */
  simplePrices: Record<'usd-coin' | 'tether' | 'solana', Partial<Record<string, number>>>;
  tickers: ExchangeTickerSnapshot[];
  warnings: string[];
}

export interface JupiterSwapQuote {
  inputAsset: CashoutAsset;
  outputAsset: CashoutAsset;
  inputMint: string;
  outputMint: string;
  inAmountAtomic: string;
  outAmountAtomic: string;
  otherAmountThresholdAtomic: string;
  priceImpactPct: number;
  slippageBps: number;
  contextSlot: number | null;
  fetchedAt: string;
  source: 'live-jupiter' | 'recorded-snapshot';
}

export interface RouteCostBreakdown {
  /** Gross local value at last ticker price before spread/fees. */
  grossLocal: number;
  /** Half of bid-ask spread applied to market-sell execution. */
  halfSpreadCostLocal: number;
  /** Spot trading taker fee in local currency. */
  takerFeeLocal: number;
  /** Fiat bank withdrawal fee in local currency. */
  withdrawalFeeLocal: number;
  /** On-chain Solana tx fee + Jupiter swap price impact / spread cost (when swap route). */
  swapAndNetworkCostLocal: number;
  /** Indicative net cash reaching user's bank account. */
  netTakeHomeLocal: number;
  /** Effective local fiat per 1 unit of input asset after all costs. */
  effectiveRatePerInputUnit: number;
  /** Reference USD size of the sell order used to check -2% depth headroom. */
  orderSizeUsd: number;
  /** Ratio of -2% book depth to order size (e.g., 50x = very deep, <1x = depth cliff). */
  depthHeadroomMultiple: number | null;
}

export interface RouteEvaluation {
  routeKey: string;
  offRampId: string;
  exchangeId: string;
  exchangeName: string;
  fiat: FiatCode;
  inputAsset: CashoutAsset;
  sellAsset: CashoutAsset;
  requiresSwap: boolean;
  status: 'RANKED' | 'QUARANTINED';
  quoteMode: 'INDICATIVE_ONLY';
  exclusionReasons: ExclusionReasonCode[];
  exclusionSummary: string | null;
  routeDef: OffRampRouteDef;
  ticker: ExchangeTickerSnapshot | null;
  swapQuote: JupiterSwapQuote | null;
  breakdown: RouteCostBreakdown | null;
  /** Savings vs worst active ranked route in this same evaluation (local fiat). */
  savingsVsWorstLocal: number | null;
  /** For SOL inputs: extra cash gained by swapping to stablecoin vs best direct SOL route. */
  savingsVsBestDirectSolLocal: number | null;
}

export interface QuoteReceipt {
  schemaVersion: '1.0.0';
  calculatorVersion: '1.0.0';
  configVersion: string;
  quoteId: string;
  evaluatedAt: string;
  quoteMode: 'INDICATIVE_ONLY';
  /** True when market snapshot is recorded-fallback or older than live freshness threshold. */
  marketStale: boolean;
  input: {
    fiat: FiatCode;
    inputAsset: CashoutAsset;
    inputAmount: number;
    userRegion: string;
  };
  marketSource: {
    sourceTier: MarketSnapshot['sourceTier'];
    fetchedAt: string;
    expiresAt: string;
    cacheAgeMs: number;
  };
  summary: {
    totalConsideredRoutes: number;
    rankedCount: number;
    quarantinedCount: number;
    bestRouteKey: string | null;
    bestNetTakeHomeLocal: number | null;
    worstNetTakeHomeLocal: number | null;
    spreadSavingsLocal: number | null;
    bestSwapVsDirectSavingsLocal: number | null;
    headline: string;
  };
  rankedRoutes: RouteEvaluation[];
  quarantinedRoutes: RouteEvaluation[];
  /** Embedded minimal snapshot subset so `npm run cli:replay` can re-verify offline with 0 keys. */
  replaySnapshot: {
    simplePrices: MarketSnapshot['simplePrices'];
    tickers: ExchangeTickerSnapshot[];
    swapQuotes: JupiterSwapQuote[];
  };
}

export type ProbeVerificationStatus =
  | 'PROBE_REQUIRED'
  | 'PROBE_INELIGIBLE'
  | 'PENDING'
  | 'RPC_UNAVAILABLE'
  | 'MISMATCH'
  | 'AMBIGUOUS'
  | 'EXPIRED_UNVERIFIED'
  | 'ONCHAIN_VERIFIED_AWAITING_CREDIT'
  | 'CREDIT_USER_ATTESTED';

export interface SafeCashoutPlan {
  schemaVersion: '1.0.0';
  planId: string;
  mode: 'real' | 'simulated_walkthrough';
  routeKey: string;
  offRampId: string;
  exchangeName: string;
  fiat: FiatCode;
  inputAsset: CashoutAsset;
  sellAsset: CashoutAsset;
  requiresSwap: boolean;
  /** Exact atomic integer string for the user's input asset amount (anchors swap plans across re-quotes). */
  inputAmountAtomic: string;
  /** True once the user explicitly entered & locked their actual post-swap received amount in real mode. */
  swapAmountConfirmedByUser: boolean;
  /** Exact atomic integer string for sell quantity (prevents floating-point drift). */
  totalSellAmountAtomic: string;
  totalSellAmount: number;
  probeAmountAtomic: string | null;
  probeAmount: number | null;
  remainderAmountAtomic: string | null;
  remainderAmount: number | null;
  depositAddress: string;
  depositNetwork: 'solana';
  probeReference: string;
  remainderReference: string;
  swapCompleted: boolean;
  probeStatus: ProbeVerificationStatus;
  probeSignature: string | null;
  probeSlot: number | null;
  probeCheckedAt: string | null;
  probeDetail: string;
  creditAttestedAt: string | null;
  remainderSentSignature: string | null;
  remainderCompletedAt: string | null;
  updatedAt: string;
}
