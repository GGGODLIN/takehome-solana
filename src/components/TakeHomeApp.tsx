'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Info,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wallet,
} from 'lucide-react';
import {
  FIAT_CORRIDORS,
  FIAT_ORDER,
  isValidSolanaAddress,
  MAX_LIVE_SNAPSHOT_AGE_MS,
  type CashoutAsset,
  type CompletedFlowsMap,
  type FiatCode,
  type QuoteReceipt,
  type RouteEvaluation,
  type SafeCashoutPlan,
} from '@/core/index';
import { SafeCashoutStepper } from './SafeCashoutStepper';

interface TakeHomeAppProps {
  initialReceipt: QuoteReceipt;
}

const USD_INT_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

const PRESETS: Array<{
  id: string;
  label: string;
  sublabel: string;
  fiat: FiatCode;
  asset: CashoutAsset;
  amount: number;
  region: string;
}> = [
  {
    id: 'eur-usdc',
    label: '500 USDC → EUR',
    sublabel: 'SEPA + MiCA check',
    fiat: 'EUR',
    asset: 'USDC',
    amount: 500,
    region: 'EEA',
  },
  {
    id: 'eur-sol',
    label: '3 SOL → EUR',
    sublabel: 'Jupiter vs Direct SOL',
    fiat: 'EUR',
    asset: 'SOL',
    amount: 3,
    region: 'EEA',
  },
  {
    id: 'twd-usdc',
    label: '500 USDC → TWD',
    sublabel: 'Taiwan SPL Trap Demo',
    fiat: 'TWD',
    asset: 'USDC',
    amount: 500,
    region: 'TW',
  },
  {
    id: 'inr-usdc',
    label: '500 USDC → INR',
    sublabel: 'Live Anomaly Quarantine',
    fiat: 'INR',
    asset: 'USDC',
    amount: 500,
    region: 'GLOBAL',
  },
];

function formatMoney(fiat: FiatCode, value: number): string {
  const meta = FIAT_CORRIDORS[fiat];
  return `${meta.symbol}${value.toLocaleString('en-US', {
    minimumFractionDigits: meta.defaultDisplayDecimals,
    maximumFractionDigits: meta.defaultDisplayDecimals,
  })}`;
}

function formatUsdInt(value: number): string {
  return `$${USD_INT_FMT.format(Math.round(value))}`;
}

export function TakeHomeApp({ initialReceipt }: TakeHomeAppProps) {
  const [fiat, setFiat] = useState<FiatCode>(initialReceipt.input.fiat);
  const [asset, setAsset] = useState<CashoutAsset>(initialReceipt.input.inputAsset);
  const [amountInput, setAmountInput] = useState<string>(String(initialReceipt.input.inputAmount));
  const [region, setRegion] = useState<string>(initialReceipt.input.userRegion);
  const [receipt, setReceipt] = useState<QuoteReceipt>(initialReceipt);
  const [selectedRouteKey, setSelectedRouteKey] = useState<string | null>(
    initialReceipt.summary.bestRouteKey,
  );
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showQuarantine, setShowQuarantine] = useState(true);
  // Live clock tick so open tabs automatically enforce 15-minute staleness & config expiry gates
  const [nowMs, setNowMs] = useState<number>(() => Date.parse(initialReceipt.evaluatedAt) || Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const quoteReqIdRef = useRef(0);
  const quoteAbortRef = useRef<AbortController | null>(null);
  // Page-level plan + completed-flow tombstone memory survives SafeCashoutStepper route-switch remounts even under QuotaExceededError
  const sessionPlansRef = useRef<Record<string, SafeCashoutPlan>>({});
  const sessionCompletedFlowsRef = useRef<CompletedFlowsMap>({});

  // Optional privacy-preserving read-only wallet lookup (POST only)
  const [showWalletLookup, setShowWalletLookup] = useState(false);
  const [walletAddr, setWalletAddr] = useState('');
  const [walletLoading, setWalletLoading] = useState(false);
  const [walletBalances, setWalletBalances] = useState<{
    address: string;
    sol: number;
    solSpendable: number;
    usdc: number;
    usdt: number;
  } | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const walletReqIdRef = useRef(0);

  const fetchQuote = useCallback(
    async (nextFiat: FiatCode, nextAsset: CashoutAsset, nextAmountRaw: string | number, nextRegion: string) => {
      const trimmedAmount = typeof nextAmountRaw === 'string' ? nextAmountRaw.trim() : String(nextAmountRaw);
      if (!trimmedAmount) return;

      // Cancel any in-flight older request so out-of-order responses never overwrite newer selections
      quoteAbortRef.current?.abort();
      const controller = new AbortController();
      quoteAbortRef.current = controller;
      const reqId = ++quoteReqIdRef.current;

      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch(
          `/api/quote?fiat=${encodeURIComponent(nextFiat)}&asset=${encodeURIComponent(nextAsset)}&amount=${encodeURIComponent(trimmedAmount)}&region=${encodeURIComponent(nextRegion)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        const data = (await res.json()) as QuoteReceipt & { error?: string };
        if (quoteReqIdRef.current !== reqId) return;
        if (!res.ok || data.error) {
          setErrorMsg(data.error ?? 'Failed to fetch live quote.');
          return;
        }
        setReceipt(data);
        // Preserve user's chosen route across re-quotes as long as it remains ranked!
        setSelectedRouteKey((prev) =>
          prev && data.rankedRoutes.some((r) => r.routeKey === prev) ? prev : data.summary.bestRouteKey,
        );
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (quoteReqIdRef.current !== reqId) return;
        setErrorMsg('Network error while loading quote.');
      } finally {
        if (quoteReqIdRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [],
  );

  // Cleanup active request on unmount
  useEffect(() => {
    return () => {
      quoteAbortRef.current?.abort();
    };
  }, []);

  // Sync URL query params if opened from a Solana Blink external-link
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const qFiat = params.get('fiat')?.toUpperCase() as FiatCode | null;
    const qAsset = params.get('asset')?.toUpperCase() as CashoutAsset | null;
    const qAmtStr = params.get('amount')?.trim() ?? '';
    if (
      qFiat &&
      FIAT_ORDER.includes(qFiat) &&
      qAsset &&
      (['USDC', 'USDT', 'SOL'] as CashoutAsset[]).includes(qAsset) &&
      /^\d+(\.\d+)?$/.test(qAmtStr) &&
      Number(qAmtStr) > 0
    ) {
      const nextRegion = qFiat === 'EUR' ? 'EEA' : qFiat === 'TWD' ? 'TW' : 'GLOBAL';
      setFiat(qFiat);
      setAsset(qAsset);
      setAmountInput(qAmtStr);
      setRegion(nextRegion);
      void fetchQuote(qFiat, qAsset, qAmtStr, nextRegion);
    }
  }, [fetchQuote]);

  const numericAmount = Number(amountInput);

  const isQuoteInSync =
    !loading &&
    !errorMsg &&
    receipt.input.fiat === fiat &&
    receipt.input.inputAsset === asset &&
    receipt.input.userRegion === region &&
    Number.isFinite(numericAmount) &&
    Math.abs(receipt.input.inputAmount - numericAmount) < 1e-9;

  const selectedRoute: RouteEvaluation | null = useMemo(() => {
    if (receipt.rankedRoutes.length === 0) return null;
    return (
      receipt.rankedRoutes.find((r) => r.routeKey === selectedRouteKey) ??
      receipt.rankedRoutes[0] ??
      null
    );
  }, [receipt.rankedRoutes, selectedRouteKey]);

  const liveSnapshotStale = useMemo(() => {
    if (receipt.marketStale) return true;
    const fetchedMs = Date.parse(receipt.marketSource.fetchedAt);
    if (!Number.isFinite(fetchedMs)) return true;
    if (nowMs - fetchedMs > MAX_LIVE_SNAPSHOT_AGE_MS) return true;
    const todayIso = new Date(nowMs).toISOString().slice(0, 10);
    if (selectedRoute && todayIso > selectedRoute.routeDef.expiresAt) return true;
    return false;
  }, [receipt.marketStale, receipt.marketSource.fetchedAt, nowMs, selectedRoute]);

  const handleSubmitQuote = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = amountInput.trim();
    if (!raw || !/^\d+(\.\d+)?$/.test(raw)) {
      setErrorMsg('Please enter a plain positive decimal amount.');
      return;
    }
    void fetchQuote(fiat, asset, raw, region);
  };

  const applyPreset = (preset: (typeof PRESETS)[number]) => {
    setFiat(preset.fiat);
    setAsset(preset.asset);
    setAmountInput(String(preset.amount));
    setRegion(preset.region);
    void fetchQuote(preset.fiat, preset.asset, preset.amount, preset.region);
  };

  const handleWalletAddressChange = (next: string) => {
    walletReqIdRef.current += 1;
    setWalletAddr(next);
    setWalletBalances(null);
    setWalletError(null);
    setWalletLoading(false);
  };

  const handleWalletLookup = async () => {
    const trimmed = walletAddr.trim();
    if (!isValidSolanaAddress(trimmed)) {
      setWalletError('Please enter a valid 32-byte Base58 Solana public address.');
      return;
    }
    const reqId = ++walletReqIdRef.current;
    setWalletLoading(true);
    setWalletError(null);
    setWalletBalances(null);
    try {
      const res = await fetch('/api/wallet-balances', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ walletAddress: trimmed }),
      });
      const data = (await res.json()) as {
        sol?: number;
        solSpendable?: number;
        usdc?: number;
        usdt?: number;
        error?: string;
      };
      if (walletReqIdRef.current !== reqId) return;
      if (!res.ok || data.error) {
        setWalletError(data.error ?? 'Could not read balances.');
        return;
      }
      setWalletBalances({
        address: trimmed,
        sol: data.sol ?? 0,
        solSpendable: data.solSpendable ?? 0,
        usdc: data.usdc ?? 0,
        usdt: data.usdt ?? 0,
      });
    } catch {
      if (walletReqIdRef.current !== reqId) return;
      setWalletError('Network error while checking balances.');
    } finally {
      if (walletReqIdRef.current === reqId) {
        setWalletLoading(false);
      }
    }
  };

  const handleDownloadReceipt = () => {
    const blob = new Blob([`${JSON.stringify(receipt, null, 2)}\n`], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${receipt.quoteId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const corridor = FIAT_CORRIDORS[receipt.input.fiat];

  return (
    <div className="min-h-screen">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 border-b border-slate-200/80 bg-[#f8f7f4]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-teal-700 font-bold text-white shadow-xs">
              TH
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-lg font-extrabold tracking-tight text-slate-900">TakeHome</span>
                <span className="rounded-full bg-teal-50 px-2 py-0.5 text-[11px] font-semibold text-teal-800 ring-1 ring-teal-200">
                  Solana → Bank
                </span>
              </div>
              <p className="hidden text-xs text-slate-500 sm:block">
                Know your exact local cash take-home before you send a cent
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 shadow-2xs transition hover:border-teal-300 hover:text-teal-800"
            >
              <span
                className={`h-2 w-2 rounded-full ${receipt.marketStale ? 'bg-amber-500' : 'bg-emerald-500'}`}
              />
              <span>
                CoinGecko {receipt.marketSource.sourceTier === 'pro' ? 'Pro API' : receipt.marketSource.sourceTier}
              </span>
              <ExternalLink className="h-3 w-3 text-slate-400" />
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-8 px-4 py-8 sm:px-6">
        {/* Hero Headline + Instant Walkthrough Presets */}
        <section className="space-y-4">
          <div className="max-w-3xl">
            <h1 className="text-3xl font-extrabold tracking-tight text-slate-900 sm:text-4xl">
              See how much local cash actually lands in your bank.
            </h1>
            <p className="mt-2.5 text-base leading-relaxed text-slate-600">
              Compare live CoinGecko exchange spreads, <span className="font-mono-num">-2%</span> orderbook depth,
              Jupiter swap savings, and local bank withdrawal fees — then send safely with a guided test deposit.
            </p>
          </div>

          {/* 30-second Judge Walkthrough Presets (Zero Wallet Needed) */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500">
              <Sparkles className="h-3.5 w-3.5 text-teal-700" />
              Quick Scenarios:
            </span>
            {PRESETS.map((p) => {
              const active =
                fiat === p.fiat && asset === p.asset && Number(amountInput) === p.amount && region === p.region;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => applyPreset(p)}
                  className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition ${
                    active
                      ? 'border-teal-700 bg-teal-700 text-white shadow-xs'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-teal-400 hover:text-teal-800'
                  }`}
                >
                  <span>{p.label}</span>
                  <span className={active ? 'text-teal-100' : 'text-slate-400'}>· {p.sublabel}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Main Input + Hero Result Split */}
        <section className="grid gap-6 lg:grid-cols-12">
          {/* Left: Plain-English Cashout Form */}
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm lg:col-span-5">
            <form onSubmit={handleSubmitQuote} className="space-y-5">
              <div>
                <label htmlFor="cashout-amount" className="block text-sm font-bold text-slate-900">
                  1. How much are you cashing out?
                </label>
                <div className="mt-2 flex gap-2">
                  <input
                    id="cashout-amount"
                    type="number"
                    step="any"
                    min="0.01"
                    max="1000000"
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    className="font-mono-num w-full rounded-xl border border-slate-300 bg-slate-50/50 px-3.5 py-2.5 text-lg font-bold text-slate-900 focus:border-teal-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-600/20"
                  />
                  <div className="inline-flex shrink-0 rounded-xl border border-slate-200 bg-slate-100 p-1">
                    {(['USDC', 'SOL', 'USDT'] as CashoutAsset[]).map((a) => (
                      <button
                        key={a}
                        type="button"
                        onClick={() => {
                          setAsset(a);
                          const nextAmt =
                            a === 'SOL' && numericAmount > 50
                              ? '3'
                              : a !== 'SOL' && numericAmount < 20
                                ? '500'
                                : amountInput.trim() || '500';
                          setAmountInput(nextAmt);
                          void fetchQuote(fiat, a, nextAmt, region);
                        }}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                          asset === a ? 'bg-white text-teal-800 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {a}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div>
                <label htmlFor="fiat-select" className="block text-sm font-bold text-slate-900">
                  2. Which bank currency do you want?
                </label>
                <div className="mt-2 grid grid-cols-4 gap-2">
                  {FIAT_ORDER.map((code) => {
                    const meta = FIAT_CORRIDORS[code];
                    const active = fiat === code;
                    return (
                      <button
                        key={code}
                        type="button"
                        onClick={() => {
                          const nextRegion = code === 'EUR' ? 'EEA' : code === 'TWD' ? 'TW' : 'GLOBAL';
                          setFiat(code);
                          setRegion(nextRegion);
                          void fetchQuote(code, asset, amountInput.trim() || '500', nextRegion);
                        }}
                        className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition ${
                          active
                            ? 'border-teal-700 bg-teal-50/70 text-teal-950 ring-1 ring-teal-700'
                            : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                        }`}
                      >
                        <span className="text-xs font-extrabold">{code}</span>
                        <span className="text-[11px] text-slate-500">{meta.symbol}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 px-3.5 py-2.5">
                <div>
                  <div className="text-xs font-bold text-slate-800">Regional eligibility filter</div>
                  <div className="text-[11px] text-slate-500">
                    Flags MiCA / local restrictions (e.g., Kraken EEA USDT)
                  </div>
                </div>
                <select
                  aria-label="User region"
                  value={region}
                  onChange={(e) => {
                    const next = e.target.value;
                    setRegion(next);
                    void fetchQuote(fiat, asset, amountInput.trim() || '500', next);
                  }}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800"
                >
                  <option value="EEA">EEA / Europe</option>
                  <option value="TW">Taiwan (TW)</option>
                  <option value="UK">United Kingdom</option>
                  <option value="US">United States</option>
                  <option value="GLOBAL">Global / Other</option>
                </select>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-teal-700 px-4 py-3 text-sm font-bold text-white shadow-xs transition hover:bg-teal-800 disabled:opacity-50"
              >
                <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                {loading ? 'Checking Live CoinGecko Depth...' : 'Compare Live Cashout Routes'}
              </button>

              {errorMsg && (
                <p className="rounded-lg bg-red-50 px-3 py-2 text-xs font-medium text-red-700">{errorMsg}</p>
              )}
            </form>

            {/* Optional Read-Only Wallet Balance Lookup (Zero Wallet Connect Required) */}
            <div className="mt-5 border-t border-slate-100 pt-4">
              <button
                type="button"
                onClick={() => setShowWalletLookup((v) => !v)}
                className="flex w-full items-center justify-between text-xs font-semibold text-slate-600 hover:text-teal-800"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Wallet className="h-3.5 w-3.5" />
                  Optional: Auto-fill from a Solana wallet address (read-only)
                </span>
                {showWalletLookup ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </button>

              {showWalletLookup && (
                <div className="mt-3 space-y-2.5">
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={walletAddr}
                      onChange={(e) => handleWalletAddressChange(e.target.value)}
                      placeholder="Paste public Solana address (read-only POST)"
                      className="font-mono-num flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={walletLoading}
                      onClick={handleWalletLookup}
                      className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                    >
                      {walletLoading ? 'Reading...' : 'Read'}
                    </button>
                  </div>
                  {walletError && <p className="text-xs text-red-600">{walletError}</p>}
                  {walletBalances && walletBalances.address === walletAddr.trim() && (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap gap-2">
                        {(
                          [
                            { a: 'USDC' as CashoutAsset, val: walletBalances.usdc, label: `${walletBalances.usdc} USDC` },
                            {
                              a: 'SOL' as CashoutAsset,
                              val: walletBalances.solSpendable,
                              label: `${walletBalances.solSpendable} SOL (keeps 0.002 fee)`,
                            },
                            { a: 'USDT' as CashoutAsset, val: walletBalances.usdt, label: `${walletBalances.usdt} USDT` },
                          ]
                        ).map((b) => (
                          <button
                            key={b.a}
                            type="button"
                            disabled={b.val <= 0}
                            onClick={() => {
                              setAsset(b.a);
                              setAmountInput(String(b.val));
                              void fetchQuote(fiat, b.a, b.val, region);
                            }}
                            className="font-mono-num rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-1 text-xs font-semibold text-teal-900 hover:bg-teal-100 disabled:opacity-40"
                          >
                            Use {b.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right: Hero Take-Home Result Card */}
          <div className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-6 shadow-sm lg:col-span-7">
            {selectedRoute && selectedRoute.breakdown ? (
              <>
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 rounded-full bg-teal-700 px-2.5 py-1 text-xs font-bold text-white">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {selectedRoute.routeKey === receipt.summary.bestRouteKey ? 'Best Verified Route' : 'Selected Route'}
                      </span>
                      <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600">
                        Indicative Only
                      </span>
                    </div>
                    <span className="font-mono-num text-xs text-slate-500">
                      Snapshot {receipt.marketSource.fetchedAt.slice(11, 16)} UTC · Config v{receipt.configVersion}
                    </span>
                  </div>

                  <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                    <div>
                      <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                        Estimated cash landing in your {corridor.countryLabel} bank
                      </div>
                      <div className="font-mono-num mt-1 text-4xl font-extrabold tracking-tight text-slate-900 sm:text-5xl">
                        {formatMoney(receipt.input.fiat, selectedRoute.breakdown.netTakeHomeLocal)}
                      </div>
                    </div>
                    <div className="sm:text-right">
                      <div className="text-base font-bold text-slate-900">{selectedRoute.exchangeName}</div>
                      <div className="text-xs font-medium text-teal-700">
                        {selectedRoute.requiresSwap
                          ? `Jupiter ${selectedRoute.inputAsset} → ${selectedRoute.sellAsset} · ${selectedRoute.sellAsset}/${selectedRoute.fiat}`
                          : `Direct Solana ${selectedRoute.sellAsset} → ${selectedRoute.fiat}`}
                      </div>
                    </div>
                  </div>

                  {/* Savings & Safety Highlights */}
                  <div className="mt-4 flex flex-wrap gap-2">
                    {receipt.summary.spreadSavingsLocal !== null && receipt.summary.spreadSavingsLocal > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-900 ring-1 ring-emerald-200">
                        <ArrowDownRight className="h-3.5 w-3.5" />
                        Saves {formatMoney(receipt.input.fiat, receipt.summary.spreadSavingsLocal)} vs. worst ranked venue
                      </span>
                    )}
                    {selectedRoute.savingsVsBestDirectSolLocal !== null &&
                      selectedRoute.savingsVsBestDirectSolLocal > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-lg bg-sky-50 px-3 py-1.5 text-xs font-bold text-sky-900 ring-1 ring-sky-200">
                          Swapping SOL → {selectedRoute.sellAsset} saves{' '}
                          {formatMoney(receipt.input.fiat, selectedRoute.savingsVsBestDirectSolLocal)} vs. direct SOL
                        </span>
                      )}
                    {receipt.quarantinedRoutes.length > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-lg bg-amber-50 px-3 py-1.5 text-xs font-bold text-amber-900 ring-1 ring-amber-200">
                        <ShieldAlert className="h-3.5 w-3.5" />
                        {receipt.quarantinedRoutes.length} unsafe trap{receipt.quarantinedRoutes.length === 1 ? '' : 's'} quarantined
                      </span>
                    )}
                  </div>

                  {/* Plain-English "Why this amount?" fee breakdown */}
                  <div className="mt-6 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                    <div className="flex items-center justify-between text-xs font-bold uppercase tracking-wider text-slate-500">
                      <span>Why this amount? (Transparent Deduction Ledger)</span>
                      <a
                        href={selectedRoute.routeDef.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-semibold normal-case text-teal-700 hover:underline"
                      >
                        Fee schedule source
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                    <dl className="mt-3 space-y-2 text-sm">
                      <div className="flex items-center justify-between gap-4">
                        <dt className="text-slate-600">
                          Gross value at CoinGecko {selectedRoute.sellAsset}/{selectedRoute.fiat} ({selectedRoute.ticker?.last})
                        </dt>
                        <dd className="font-mono-num shrink-0 whitespace-nowrap font-semibold text-slate-900">
                          {formatMoney(receipt.input.fiat, selectedRoute.breakdown.grossLocal)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4">
                        <dt className="text-slate-600">
                          Estimated market-sell half-spread ({selectedRoute.ticker?.bidAskSpreadPct?.toFixed(2) ?? '0.00'}% book spread)
                        </dt>
                        <dd className="font-mono-num shrink-0 whitespace-nowrap text-rose-700">
                          −{formatMoney(receipt.input.fiat, selectedRoute.breakdown.halfSpreadCostLocal)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4">
                        <dt className="text-slate-600">
                          {selectedRoute.exchangeName} spot taker fee ({(selectedRoute.routeDef.takerFeeBps / 100).toFixed(2)}%)
                        </dt>
                        <dd className="font-mono-num shrink-0 whitespace-nowrap text-rose-700">
                          −{formatMoney(receipt.input.fiat, selectedRoute.breakdown.takerFeeLocal)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4">
                        <dt className="text-slate-600">
                          Bank payout fee ({selectedRoute.routeDef.withdrawalMethod})
                        </dt>
                        <dd className="font-mono-num shrink-0 whitespace-nowrap text-rose-700">
                          −{formatMoney(receipt.input.fiat, selectedRoute.breakdown.withdrawalFeeLocal)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-4">
                        <dt className="text-slate-600">
                          Orderbook <span className="font-mono-num">-2%</span> depth headroom
                        </dt>
                        <dd className="font-mono-num shrink-0 whitespace-nowrap font-semibold text-teal-800">
                          {formatUsdInt(selectedRoute.ticker?.costToMoveDownUsd ?? 0)} (
                          {selectedRoute.breakdown.depthHeadroomMultiple ?? '—'}x sell)
                        </dd>
                      </div>
                    </dl>
                  </div>
                </div>

                <div className="mt-6 flex flex-wrap items-center gap-3">
                  <a
                    href="#safe-cashout-stepper"
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-3 text-sm font-bold text-white shadow-xs transition hover:bg-slate-800"
                  >
                    <ShieldCheck className="h-4 w-4 text-teal-300" />
                    Start Safe 3-Step Cashout on {selectedRoute.exchangeName}
                  </a>
                  <button
                    type="button"
                    onClick={handleDownloadReceipt}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
                  >
                    <Download className="h-4 w-4" />
                    Audit Receipt (.json)
                  </button>
                </div>
              </>
            ) : (
              /* Honest Fail-Closed Empty State (e.g., INR where all live books failed safety checks!) */
              <div className="flex h-full flex-col justify-between">
                <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-5">
                  <div className="flex items-center gap-2 text-sm font-bold text-amber-950">
                    <ShieldAlert className="h-5 w-5 text-amber-700" />
                    Fail-Closed Protection Triggered for {receipt.input.fiat}
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-amber-950">{receipt.summary.headline}</p>
                  <p className="mt-2 text-xs text-amber-900">
                    Instead of showing you a broken or illiquid quote, TakeHome quarantined all{' '}
                    <span className="font-mono-num font-bold">{receipt.quarantinedRoutes.length}</span> venues below
                    with exact live CoinGecko evidence (negative spreads, $0 depth, or unsupported Solana deposits).
                  </p>
                </div>

                <div className="mt-4 flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={handleDownloadReceipt}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <Download className="h-4 w-4" />
                    Download Quarantined Audit Receipt (.json)
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Ranked Comparison Table */}
        {receipt.rankedRoutes.length > 0 && (
          <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900">
                  Verified Solana Routes ({receipt.rankedRoutes.length} passing all safety gates)
                </h2>
                <p className="text-xs text-slate-500">
                  Click any route to inspect its fee breakdown and load it into the Safe 3-Step Cashout guide below.
                </p>
              </div>
              <span className="text-xs font-medium text-slate-500">
                Denominator: {receipt.summary.totalConsideredRoutes} routes evaluated ({receipt.summary.rankedCount}{' '}
                ranked + {receipt.summary.quarantinedCount} quarantined)
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-semibold uppercase tracking-wider text-slate-500">
                    <th className="py-2.5 pr-4">Venue &amp; Path</th>
                    <th className="py-2.5 pr-4">Book Spread</th>
                    <th className="py-2.5 pr-4">-2% Depth</th>
                    <th className="py-2.5 pr-4">Taker + Bank Fee</th>
                    <th className="py-2.5 text-right">Indicative Take-Home</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {receipt.rankedRoutes.map((r, idx) => {
                    const isSelected = r.routeKey === selectedRoute?.routeKey;
                    return (
                      <tr
                        key={r.routeKey}
                        onClick={() => setSelectedRouteKey(r.routeKey)}
                        className={`cursor-pointer transition ${isSelected ? 'bg-teal-50/70' : 'hover:bg-slate-50'}`}
                      >
                        <td className="py-3.5 pr-4">
                          <div className="flex items-center gap-2">
                            <span
                              className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold ${
                                idx === 0 ? 'bg-teal-700 text-white' : 'bg-slate-200 text-slate-700'
                              }`}
                            >
                              {idx + 1}
                            </span>
                            <div>
                              <div className="font-bold text-slate-900">{r.exchangeName}</div>
                              <div className="text-xs text-slate-500">
                                {r.requiresSwap
                                  ? `Jupiter ${r.inputAsset} → ${r.sellAsset} · ${r.sellAsset}/${r.fiat}`
                                  : `Direct Solana ${r.sellAsset}/${r.fiat}`}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="font-mono-num py-3.5 pr-4 text-slate-700">
                          {r.ticker?.bidAskSpreadPct !== null && r.ticker?.bidAskSpreadPct !== undefined
                            ? `${r.ticker.bidAskSpreadPct.toFixed(2)}%`
                            : '—'}
                        </td>
                        <td className="font-mono-num py-3.5 pr-4 text-slate-700">
                          {formatUsdInt(r.ticker?.costToMoveDownUsd ?? 0)}
                        </td>
                        <td className="py-3.5 pr-4 text-xs text-slate-600">
                          <span className="font-mono-num">{(r.routeDef.takerFeeBps / 100).toFixed(2)}%</span> ·{' '}
                          {r.routeDef.withdrawalMethod}
                        </td>
                        <td className="py-3.5 text-right">
                          <div className="font-mono-num text-base font-extrabold text-slate-900">
                            {formatMoney(r.fiat, r.breakdown?.netTakeHomeLocal ?? 0)}
                          </div>
                          {r.savingsVsWorstLocal !== null && r.savingsVsWorstLocal > 0 && (
                            <div className="font-mono-num text-[11px] font-semibold text-teal-700">
                              +{formatMoney(r.fiat, r.savingsVsWorstLocal)} vs. worst
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Quarantined Traps Drawer — Core Differentiator! */}
        {receipt.quarantinedRoutes.length > 0 && (
          <section className="rounded-2xl border border-amber-200 bg-amber-50/40 p-6">
            <button
              type="button"
              onClick={() => setShowQuarantine((v) => !v)}
              className="flex w-full items-center justify-between text-left"
            >
              <div className="flex items-center gap-2.5">
                <ShieldAlert className="h-5 w-5 text-amber-700" />
                <div>
                  <h2 className="text-base font-bold text-amber-950">
                    Quarantined Traps Avoided ({receipt.quarantinedRoutes.length} venues blocked from ranking)
                  </h2>
                  <p className="text-xs text-amber-900/80">
                    We never hide excluded exchanges silently. Every blocked route cites the exact network, policy, or
                    live CoinGecko orderbook reason.
                  </p>
                </div>
              </div>
              {showQuarantine ? (
                <ChevronUp className="h-5 w-5 text-amber-800" />
              ) : (
                <ChevronDown className="h-5 w-5 text-amber-800" />
              )}
            </button>

            {showQuarantine && (
              <div className="mt-4 grid gap-3 md:grid-cols-2">
                {receipt.quarantinedRoutes.map((q) => (
                  <div
                    key={q.routeKey}
                    className="rounded-xl border border-amber-200/80 bg-white p-4 shadow-2xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-slate-900">
                        {q.exchangeName}{' '}
                        <span className="font-mono-num text-xs font-semibold text-slate-500">
                          ({q.sellAsset}/{q.fiat})
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {q.exclusionReasons.map((code) => (
                          <span
                            key={code}
                            className="rounded-md bg-rose-50 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-800 ring-1 ring-rose-200"
                          >
                            {code}
                          </span>
                        ))}
                      </div>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-600">{q.exclusionSummary}</p>
                    {q.ticker && (
                      <div className="font-mono-num mt-2 flex flex-wrap gap-3 text-[11px] text-slate-500">
                        <span>Last: {q.ticker.last}</span>
                        <span>
                          Spread:{' '}
                          {q.ticker.bidAskSpreadPct !== null ? `${q.ticker.bidAskSpreadPct.toFixed(2)}%` : 'null'}
                        </span>
                        <span>
                          -2% Depth:{' '}
                          {q.ticker.costToMoveDownUsd !== null ? formatUsdInt(q.ticker.costToMoveDownUsd) : 'null'}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Guided 3-Step Safe Cashout Stepper — keyed by routeKey so route switches never bleed stale plan state */}
        {selectedRoute && (
          <SafeCashoutStepper
            key={selectedRoute.routeKey}
            route={selectedRoute}
            inputAmount={receipt.input.inputAmount}
            simplePrices={receipt.replaySnapshot.simplePrices}
            quoteOutOfSync={!isQuoteInSync}
            marketStale={liveSnapshotStale}
            sessionPlansRef={sessionPlansRef}
            sessionCompletedFlowsRef={sessionCompletedFlowsRef}
          />
        )}

        {/* Solana Actions (Blink) + Offline Verification Strip */}
        <section className="grid gap-5 md:grid-cols-2">
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-teal-700">
              <Info className="h-4 w-4" />
              Solana Actions (Blink v2.4.2) Endpoint
            </div>
            <p className="mt-1.5 text-sm text-slate-600">
              Share a live cashout check directly in any Solana Actions-compatible client — zero deposit addresses or
              PII in URLs.
            </p>
            <div className="mt-3 flex flex-wrap gap-2 text-xs">
              <a
                href="/actions.json"
                target="_blank"
                rel="noreferrer"
                className="font-mono-num inline-flex items-center gap-1 rounded-lg bg-slate-100 px-3 py-1.5 font-semibold text-slate-800 hover:bg-slate-200"
              >
                /actions.json
                <ExternalLink className="h-3 w-3" />
              </a>
              <a
                href={`/api/actions/takehome?fiat=${receipt.input.fiat}&asset=${receipt.input.inputAsset}&amount=${receipt.input.inputAmount}`}
                target="_blank"
                rel="noreferrer"
                className="font-mono-num inline-flex items-center gap-1 rounded-lg bg-teal-50 px-3 py-1.5 font-semibold text-teal-900 hover:bg-teal-100"
              >
                /api/actions/takehome?fiat={receipt.input.fiat}&amp;asset={receipt.input.inputAsset}&amp;amount=
                {receipt.input.inputAmount}
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-700">
              <CheckCircle2 className="h-4 w-4 text-teal-700" />
              Offline Deterministic Auditability
            </div>
            <p className="mt-1.5 text-sm text-slate-600">
              Every quote receipt embeds its CoinGecko &amp; Jupiter snapshot so anyone can verify our math offline
              with zero API keys:
            </p>
            <pre className="font-mono-num mt-3 overflow-x-auto rounded-lg bg-slate-900 px-3 py-2 text-xs text-teal-200">
              npm run cli:replay -- {receipt.quoteId}.json
            </pre>
          </div>
        </section>
      </main>

      {/* Footer with Required CoinGecko Attribution & Clear Indicative Disclosure */}
      <footer className="mt-12 border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-6 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="space-y-1">
            <div className="font-semibold text-slate-700">
              TakeHome · Built for Solana × CoinGecko Long Tail Consumer Apps
            </div>
            <div>
              All quotes are <span className="font-semibold">indicative only</span> (not guaranteed fills or financial
              advice). Exchange fee metadata verified {receipt.configVersion.slice(0, 10)}.
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 font-semibold text-slate-700 hover:border-teal-400 hover:text-teal-800"
            >
              Market data powered by CoinGecko API
              <ExternalLink className="h-3 w-3" />
            </a>
            <a
              href="https://jup.ag"
              target="_blank"
              rel="noreferrer"
              className="font-medium text-slate-600 hover:text-slate-900"
            >
              Swap quotes via Jupiter
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
