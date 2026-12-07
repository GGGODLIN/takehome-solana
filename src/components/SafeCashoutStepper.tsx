'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Keypair } from '@solana/web3.js';
import QRCode from 'qrcode';
import { z } from 'zod';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  ExternalLink,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Unlock,
} from 'lucide-react';
import {
  applyOnChainProbeResult,
  attestExchangeCreditReceived,
  buildSolanaPayUri,
  CASHOUT_ASSETS,
  createSafeCashoutPlan,
  DEMO_WALKTHROUGH_WALLET,
  FIAT_CORRIDORS,
  formatAtomicToDecimal,
  isRemainderUnlocked,
  isValidSolanaAddress,
  markRemainderCompleted,
  parseDecimalToAtomic,
  updateDepositAddressAndResetProbe,
  type RouteEvaluation,
  type SafeCashoutPlan,
} from '@/core/index';

const STORAGE_KEY = 'takehome_safe_cashout_plan_v3';

const savedPlanSchema = z.object({
  schemaVersion: z.literal('1.0.0'),
  planId: z.string().min(1),
  mode: z.enum(['real', 'simulated_walkthrough']),
  routeKey: z.string().min(1),
  offRampId: z.string().min(1),
  exchangeName: z.string().min(1),
  fiat: z.enum(['EUR', 'TWD', 'GBP', 'USD', 'BRL', 'TRY', 'AUD', 'INR']),
  inputAsset: z.enum(['USDC', 'USDT', 'SOL']),
  sellAsset: z.enum(['USDC', 'USDT', 'SOL']),
  requiresSwap: z.boolean(),
  inputAmountAtomic: z.string().regex(/^\d+$/),
  swapAmountConfirmedByUser: z.boolean(),
  totalSellAmountAtomic: z.string().regex(/^\d+$/),
  totalSellAmount: z.number().finite().nonnegative(),
  probeAmountAtomic: z.string().regex(/^\d+$/).nullable(),
  probeAmount: z.number().finite().positive().nullable(),
  remainderAmountAtomic: z.string().regex(/^\d+$/).nullable(),
  remainderAmount: z.number().finite().positive().nullable(),
  depositAddress: z.string(),
  depositNetwork: z.literal('solana'),
  probeReference: z.string().min(1),
  remainderReference: z.string().min(1),
  swapCompleted: z.boolean(),
  probeStatus: z.enum([
    'PROBE_REQUIRED',
    'PROBE_INELIGIBLE',
    'PENDING',
    'RPC_UNAVAILABLE',
    'MISMATCH',
    'AMBIGUOUS',
    'EXPIRED_UNVERIFIED',
    'ONCHAIN_VERIFIED_AWAITING_CREDIT',
    'CREDIT_USER_ATTESTED',
  ]),
  probeSignature: z.string().nullable(),
  probeSlot: z.number().int().nullable(),
  probeCheckedAt: z.string().nullable(),
  probeDetail: z.string(),
  creditAttestedAt: z.string().nullable(),
  remainderSentSignature: z.string().nullable(),
  remainderCompletedAt: z.string().nullable(),
  updatedAt: z.string(),
});

interface SafeCashoutStepperProps {
  route: RouteEvaluation;
  inputAmount: number;
  quoteOutOfSync: boolean;
  marketStale: boolean;
}

function computeEstimatedSellAtomic(route: RouteEvaluation, inputAmount: number): string {
  const sellMeta = CASHOUT_ASSETS[route.sellAsset];
  if (!route.requiresSwap || !route.swapQuote) {
    return (parseDecimalToAtomic(inputAmount, sellMeta.decimals) ?? 0n).toString();
  }
  const inMeta = CASHOUT_ASSETS[route.inputAsset];
  const reqInAtomic = parseDecimalToAtomic(inputAmount, inMeta.decimals);
  if (reqInAtomic === null) return '0';

  const qInAtomic = BigInt(route.swapQuote.inAmountAtomic);
  const qOutAtomic = BigInt(route.swapQuote.outAmountAtomic);
  if (qInAtomic <= 0n || qOutAtomic <= 0n) return '0';
  return ((reqInAtomic * qOutAtomic) / qInAtomic).toString();
}

function generateFreshRef(): string {
  return Keypair.generate().publicKey.toBase58();
}

/**
 * Recomputes indicative bank payout from the plan's actual confirmed sell quantity
 * (never showing a stale pre-swap estimate after the user enters a different real received amount).
 */
function computeIndicativeNetForActualSell(route: RouteEvaluation, actualSellAmount: number): number | null {
  if (!route.ticker || route.ticker.last <= 0 || !Number.isFinite(actualSellAmount) || actualSellAmount <= 0) {
    return route.breakdown?.netTakeHomeLocal ?? null;
  }
  const gross = actualSellAmount * route.ticker.last;
  const spreadPct =
    route.ticker.bidAskSpreadPct !== null && Number.isFinite(route.ticker.bidAskSpreadPct) && route.ticker.bidAskSpreadPct > 0
      ? route.ticker.bidAskSpreadPct
      : 0;
  const afterSpread = gross * (1 - spreadPct / 100 / 2);
  const afterTaker = afterSpread * (1 - route.routeDef.takerFeeBps / 10_000);
  const withdrawal =
    route.routeDef.fiatWithdrawalFeeFlat + afterTaker * ((route.routeDef.fiatWithdrawalFeeBps ?? 0) / 10_000);
  const net = Math.max(0, afterTaker - withdrawal);
  return Math.round((net + Number.EPSILON) * 100) / 100;
}

function SimulatedQrPlaceholder({ label, amountText }: { label: string; amountText: string }) {
  return (
    <div
      role="img"
      aria-label={`Non-scannable simulated preview for ${amountText}`}
      className="flex h-36 w-36 flex-col items-center justify-center rounded-lg border-2 border-dashed border-amber-400 bg-amber-50/70 p-3 text-center"
    >
      <ShieldCheck className="h-7 w-7 text-amber-700" />
      <span className="mt-1.5 text-[10px] font-extrabold uppercase tracking-wider text-amber-900">
        Simulated Preview
      </span>
      <span className="font-mono-num mt-1 text-xs font-bold text-slate-900">{amountText}</span>
      <span className="mt-0.5 text-[10px] text-amber-800">{label}</span>
    </div>
  );
}

export function SafeCashoutStepper({
  route,
  inputAmount,
  quoteOutOfSync,
  marketStale,
}: SafeCashoutStepperProps) {
  const inputMeta = CASHOUT_ASSETS[route.inputAsset];
  const sellMeta = CASHOUT_ASSETS[route.sellAsset];
  const inputAmountAtomic = useMemo(
    () => (parseDecimalToAtomic(inputAmount, inputMeta.decimals) ?? 0n).toString(),
    [inputAmount, inputMeta.decimals],
  );
  const estimatedSellAtomic = useMemo(
    () => computeEstimatedSellAtomic(route, inputAmount),
    [route, inputAmount],
  );
  const estimatedSellDecimal = useMemo(
    () => (estimatedSellAtomic !== '0' ? formatAtomicToDecimal(BigInt(estimatedSellAtomic), sellMeta.decimals) : '0'),
    [estimatedSellAtomic, sellMeta.decimals],
  );

  const [mode, setMode] = useState<'simulated_walkthrough' | 'real'>('simulated_walkthrough');
  const [addressInput, setAddressInput] = useState<string>('');
  // NEVER pre-fill real swap received amount with Jupiter estimate (forces explicit user entry of actual received balance)
  const [confirmedSwapInput, setConfirmedSwapInput] = useState<string>('');
  const [plan, setPlan] = useState<SafeCashoutPlan | null>(null);
  const [probeQr, setProbeQr] = useState<{ uri: string; dataUrl: string } | null>(null);
  const [remainderQr, setRemainderQr] = useState<{ uri: string; dataUrl: string } | null>(null);
  const [checkingProbe, setCheckingProbe] = useState(false);
  const [copiedUri, setCopiedUri] = useState<'probe' | 'remainder' | null>(null);

  const verifyReqIdRef = useRef(0);
  const verifyAbortRef = useRef<AbortController | null>(null);

  const cancelPendingVerify = () => {
    verifyReqIdRef.current += 1;
    verifyAbortRef.current?.abort();
    verifyAbortRef.current = null;
    setCheckingProbe(false);
  };

  useEffect(() => {
    return () => {
      verifyAbortRef.current?.abort();
    };
  }, []);

  // Restore saved plan cleanly; preserve user-confirmed real swap plans across same-route re-quotes!
  useEffect(() => {
    cancelPendingVerify();

    let restored: SafeCashoutPlan | null = null;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = savedPlanSchema.safeParse(JSON.parse(raw));
        if (
          parsed.success &&
          parsed.data.routeKey === route.routeKey &&
          parsed.data.offRampId === route.offRampId &&
          parsed.data.inputAsset === route.inputAsset &&
          parsed.data.sellAsset === route.sellAsset &&
          parsed.data.requiresSwap === route.requiresSwap &&
          parsed.data.inputAmountAtomic === inputAmountAtomic &&
          (parsed.data.requiresSwap && parsed.data.swapAmountConfirmedByUser
            ? true
            : parsed.data.totalSellAmountAtomic === estimatedSellAtomic)
        ) {
          restored = parsed.data;
        }
      }
    } catch {
      // Ignore corrupt storage
    }

    if (restored) {
      setPlan(restored);
      setMode(restored.mode);
      setAddressInput(restored.mode === 'real' ? restored.depositAddress : '');
      setConfirmedSwapInput(
        restored.requiresSwap && restored.swapAmountConfirmedByUser
          ? formatAtomicToDecimal(BigInt(restored.totalSellAmountAtomic), CASHOUT_ASSETS[restored.sellAsset].decimals)
          : '',
      );
      return;
    }

    const fresh = createSafeCashoutPlan({
      planId: `plan-${Date.now()}`,
      mode: 'simulated_walkthrough',
      route,
      inputAmount,
      swapAmountConfirmedByUser: !route.requiresSwap,
      totalSellAmount: estimatedSellDecimal,
      depositAddress: DEMO_WALKTHROUGH_WALLET,
      probeReference: generateFreshRef(),
      remainderReference: generateFreshRef(),
      nowIso: new Date().toISOString(),
    });
    setMode('simulated_walkthrough');
    setAddressInput('');
    setConfirmedSwapInput('');
    setPlan(fresh);
  }, [route, inputAmount, inputAmountAtomic, estimatedSellAtomic, estimatedSellDecimal]);

  // Persist crash-resumable state
  useEffect(() => {
    if (!plan) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(plan));
    } catch {
      // Ignore storage quota errors
    }
  }, [plan]);

  // BLOCKER FIX: Verify in render that `plan` belongs strictly to the current `route` (prevents 1-frame 1000x SOL/USDC decimal mismatch!)
  const planMatchesRoute = Boolean(
    plan &&
      plan.routeKey === route.routeKey &&
      plan.offRampId === route.offRampId &&
      plan.inputAsset === route.inputAsset &&
      plan.sellAsset === route.sellAsset &&
      plan.requiresSwap === route.requiresSwap,
  );
  const activePlan = planMatchesRoute ? plan : null;
  const planSellMeta = activePlan ? CASHOUT_ASSETS[activePlan.sellAsset] : sellMeta;

  const addressValid = isValidSolanaAddress(addressInput);
  const addressDirty = Boolean(
    activePlan && activePlan.mode === 'real' && addressInput.trim() !== activePlan.depositAddress,
  );
  const realExecutionBlocked = !activePlan || quoteOutOfSync || (mode === 'real' && marketStale) || addressDirty;

  const probeAlreadyFinalized =
    activePlan?.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' ||
    activePlan?.probeStatus === 'CREDIT_USER_ATTESTED';

  const probeUri = useMemo(() => {
    if (
      !activePlan ||
      activePlan.mode !== 'real' ||
      realExecutionBlocked ||
      !activePlan.swapCompleted ||
      probeAlreadyFinalized ||
      !activePlan.probeAmountAtomic ||
      !isValidSolanaAddress(activePlan.depositAddress)
    ) {
      return null;
    }
    try {
      const amountDecimal = formatAtomicToDecimal(BigInt(activePlan.probeAmountAtomic), planSellMeta.decimals);
      return buildSolanaPayUri({
        recipient: activePlan.depositAddress,
        asset: activePlan.sellAsset,
        amount: amountDecimal,
        reference: activePlan.probeReference,
        label: `TakeHome Test Deposit (${activePlan.exchangeName})`,
        message: `Test deposit: ${amountDecimal} ${activePlan.sellAsset} to ${activePlan.exchangeName}`,
      });
    } catch {
      return null;
    }
  }, [activePlan, realExecutionBlocked, probeAlreadyFinalized, planSellMeta.decimals]);

  const remainderUri = useMemo(() => {
    if (
      !activePlan ||
      activePlan.mode !== 'real' ||
      realExecutionBlocked ||
      !isRemainderUnlocked(activePlan) ||
      !activePlan.remainderAmountAtomic ||
      !isValidSolanaAddress(activePlan.depositAddress)
    ) {
      return null;
    }
    try {
      const amountDecimal = formatAtomicToDecimal(BigInt(activePlan.remainderAmountAtomic), planSellMeta.decimals);
      return buildSolanaPayUri({
        recipient: activePlan.depositAddress,
        asset: activePlan.sellAsset,
        amount: amountDecimal,
        reference: activePlan.remainderReference,
        label: `TakeHome Remainder (${activePlan.exchangeName})`,
        message: `Verified remainder: ${amountDecimal} ${activePlan.sellAsset} to ${activePlan.exchangeName}`,
      });
    } catch {
      return null;
    }
  }, [activePlan, realExecutionBlocked, planSellMeta.decimals]);

  useEffect(() => {
    let active = true;
    if (!probeUri) {
      setProbeQr(null);
      return;
    }
    QRCode.toDataURL(probeUri, { width: 196, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then((dataUrl) => {
        if (active) setProbeQr({ uri: probeUri, dataUrl });
      })
      .catch(() => {
        if (active) setProbeQr(null);
      });
    return () => {
      active = false;
    };
  }, [probeUri]);

  useEffect(() => {
    let active = true;
    if (!remainderUri) {
      setRemainderQr(null);
      return;
    }
    QRCode.toDataURL(remainderUri, { width: 196, margin: 1, color: { dark: '#0f766e', light: '#ffffff' } })
      .then((dataUrl) => {
        if (active) setRemainderQr({ uri: remainderUri, dataUrl });
      })
      .catch(() => {
        if (active) setRemainderQr(null);
      });
    return () => {
      active = false;
    };
  }, [remainderUri]);

  if (!activePlan) return null;

  const unlocked = isRemainderUnlocked(activePlan);
  const completed = activePlan.remainderCompletedAt !== null;
  const corridor = FIAT_CORRIDORS[route.fiat];
  const probeAmountDisplay = activePlan.probeAmountAtomic
    ? formatAtomicToDecimal(BigInt(activePlan.probeAmountAtomic), planSellMeta.decimals)
    : null;
  const remainderAmountDisplay = activePlan.remainderAmountAtomic
    ? formatAtomicToDecimal(BigInt(activePlan.remainderAmountAtomic), planSellMeta.decimals)
    : null;
  const totalSellDisplay = formatAtomicToDecimal(BigInt(activePlan.totalSellAmountAtomic), planSellMeta.decimals);
  const actualIndicativeTakeHome = activePlan.swapAmountConfirmedByUser
    ? computeIndicativeNetForActualSell(route, activePlan.totalSellAmount)
    : route.breakdown?.netTakeHomeLocal ?? null;

  const handleModeSwitch = (nextMode: 'simulated_walkthrough' | 'real') => {
    cancelPendingVerify();
    const nextAddr = nextMode === 'simulated_walkthrough' ? DEMO_WALKTHROUGH_WALLET : '';
    const fresh = createSafeCashoutPlan({
      planId: `plan-${Date.now()}`,
      mode: nextMode,
      route,
      inputAmount,
      swapAmountConfirmedByUser: !route.requiresSwap,
      totalSellAmount: estimatedSellDecimal,
      depositAddress: nextAddr,
      probeReference: generateFreshRef(),
      remainderReference: generateFreshRef(),
      nowIso: new Date().toISOString(),
    });
    setMode(nextMode);
    setAddressInput('');
    setConfirmedSwapInput('');
    setPlan(fresh);
  };

  const handleApplyAddress = () => {
    if (!addressValid || activePlan.mode !== 'real') return;
    cancelPendingVerify();
    setPlan((prev) => {
      if (!prev || prev.mode !== 'real') return prev;
      return updateDepositAddressAndResetProbe(
        prev,
        addressInput,
        generateFreshRef(),
        generateFreshRef(),
        new Date().toISOString(),
      );
    });
  };

  const handleConfirmSwapReceived = () => {
    if (activePlan.mode === 'simulated_walkthrough') {
      setPlan((prev) =>
        prev ? { ...prev, swapCompleted: true, swapAmountConfirmedByUser: true, updatedAt: new Date().toISOString() } : prev,
      );
      return;
    }
    const parsedAtomic = parseDecimalToAtomic(confirmedSwapInput, planSellMeta.decimals);
    if (parsedAtomic === null) return;
    cancelPendingVerify();
    const exactReceivedStr = formatAtomicToDecimal(parsedAtomic, planSellMeta.decimals);
    const rebuilt = createSafeCashoutPlan({
      planId: `plan-${Date.now()}`,
      mode: 'real',
      route,
      inputAmount,
      swapAmountConfirmedByUser: true,
      totalSellAmount: exactReceivedStr,
      depositAddress: activePlan.depositAddress,
      probeReference: generateFreshRef(),
      remainderReference: generateFreshRef(),
      nowIso: new Date().toISOString(),
    });
    setPlan({ ...rebuilt, swapCompleted: true });
  };

  const handleSimulateProbeConfirmed = () => {
    if (activePlan.mode !== 'simulated_walkthrough' || activePlan.probeStatus === 'PROBE_INELIGIBLE') return;
    setPlan((prev) => {
      if (!prev || prev.mode !== 'simulated_walkthrough' || prev.probeStatus === 'PROBE_INELIGIBLE') return prev;
      return applyOnChainProbeResult(prev, {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'SimProbeFinalized9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFinDemo11111111111111111',
        slot: 318_420_912,
        detail:
          'SIMULATED WALKTHROUGH: Test deposit reached Solana finalized commitment. Next, confirm it appears in your exchange balance before unlocking the remainder.',
        checkedAt: new Date().toISOString(),
      });
    });
  };

  const handleRealProbeVerify = async () => {
    if (
      activePlan.mode !== 'real' ||
      realExecutionBlocked ||
      !activePlan.probeAmountAtomic ||
      !isValidSolanaAddress(activePlan.depositAddress)
    ) {
      return;
    }
    verifyAbortRef.current?.abort();
    const controller = new AbortController();
    verifyAbortRef.current = controller;
    const reqId = ++verifyReqIdRef.current;
    const reqPlanId = activePlan.planId;
    const reqRef = activePlan.probeReference;
    const reqAddr = activePlan.depositAddress;
    const probeDecimal = formatAtomicToDecimal(BigInt(activePlan.probeAmountAtomic), planSellMeta.decimals);

    setCheckingProbe(true);
    try {
      const res = await fetch('/api/verify-probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          recipient: reqAddr,
          reference: reqRef,
          asset: activePlan.sellAsset,
          probeAmount: probeDecimal,
        }),
      });
      const data = (await res.json()) as {
        status?: 'ONCHAIN_VERIFIED_AWAITING_CREDIT' | 'PENDING' | 'MISMATCH' | 'AMBIGUOUS' | 'RPC_UNAVAILABLE';
        signature?: string | null;
        slot?: number | null;
        detail?: string;
        checkedAt?: string;
        error?: string;
      };

      if (verifyReqIdRef.current !== reqId) return;

      setPlan((prev) => {
        if (
          !prev ||
          prev.planId !== reqPlanId ||
          prev.mode !== 'real' ||
          prev.probeReference !== reqRef ||
          prev.depositAddress !== reqAddr ||
          prev.probeStatus === 'PROBE_INELIGIBLE'
        ) {
          return prev;
        }
        if (!res.ok || !data.status) {
          return applyOnChainProbeResult(prev, {
            status: 'RPC_UNAVAILABLE',
            signature: null,
            slot: null,
            detail: data.error ?? 'Could not reach probe verification API.',
            checkedAt: new Date().toISOString(),
          });
        }
        return applyOnChainProbeResult(prev, {
          status: data.status,
          signature: data.signature ?? null,
          slot: data.slot ?? null,
          detail: data.detail ?? 'Verification checked.',
          checkedAt: data.checkedAt ?? new Date().toISOString(),
        });
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (verifyReqIdRef.current !== reqId) return;
      setPlan((prev) => {
        if (
          !prev ||
          prev.planId !== reqPlanId ||
          prev.mode !== 'real' ||
          prev.probeReference !== reqRef ||
          prev.depositAddress !== reqAddr ||
          prev.probeStatus === 'PROBE_INELIGIBLE'
        ) {
          return prev;
        }
        return applyOnChainProbeResult(prev, {
          status: 'RPC_UNAVAILABLE',
          signature: null,
          slot: null,
          detail: 'Network error while verifying test deposit on Solana RPC.',
          checkedAt: new Date().toISOString(),
        });
      });
    } finally {
      if (verifyReqIdRef.current === reqId) {
        setCheckingProbe(false);
      }
    }
  };

  const handleAttestCredit = () => {
    if (realExecutionBlocked) return;
    setPlan((prev) => {
      if (!prev) return prev;
      try {
        return attestExchangeCreditReceived(prev, new Date().toISOString());
      } catch {
        return prev;
      }
    });
  };

  const handleMarkRemainderDone = () => {
    setPlan((prev) => {
      if (!prev) return prev;
      try {
        return markRemainderCompleted(
          prev,
          prev.mode === 'simulated_walkthrough' ? 'SimRemainderCompleted' : null,
          new Date().toISOString(),
        );
      } catch {
        return prev;
      }
    });
  };

  const copyUri = async (which: 'probe' | 'remainder', uri: string) => {
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedUri(which);
      setTimeout(() => setCopiedUri(null), 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  const confirmedSwapValid =
    confirmedSwapInput.trim().length > 0 && parseDecimalToAtomic(confirmedSwapInput, planSellMeta.decimals) !== null;

  return (
    <section
      id="safe-cashout-stepper"
      className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8"
    >
      <div className="flex flex-col gap-4 border-b border-slate-100 pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-teal-700">
            <ShieldCheck className="h-4 w-4" />
            Guided Safe Cashout · Crash-Resumable
          </div>
          <h2 className="mt-1 text-xl font-bold text-slate-900">
            3-Step Protected Transfer to {route.exchangeName} ({route.sellAsset} → {route.fiat})
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Never send a full payout to an untested exchange address. Test with the minimum deposit first, confirm credit
            inside {route.exchangeName}, then unlock the remainder.
          </p>
        </div>

        <div className="inline-flex shrink-0 rounded-xl border border-slate-200 bg-slate-50 p-1 text-xs font-semibold">
          <button
            type="button"
            onClick={() => handleModeSwitch('simulated_walkthrough')}
            className={`rounded-lg px-3 py-2 transition ${
              mode === 'simulated_walkthrough'
                ? 'bg-amber-100 text-amber-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Judge Walkthrough
          </button>
          <button
            type="button"
            onClick={() => handleModeSwitch('real')}
            className={`rounded-lg px-3 py-2 transition ${
              mode === 'real' ? 'bg-teal-700 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Real Solana Pay
          </button>
        </div>
      </div>

      {quoteOutOfSync && (
        <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-900">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
          Payment controls are paused while your updated cashout quote loads. Click &ldquo;Compare Live Cashout Routes&rdquo; to sync.
        </div>
      )}

      {mode === 'real' && marketStale && (
        <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs font-medium text-amber-950">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          Market data or fee metadata is stale/expired (view-only). Click &ldquo;Compare Live Cashout Routes&rdquo; to refresh live CoinGecko quotes before sending real funds.
        </div>
      )}

      {mode === 'simulated_walkthrough' ? (
        <div className="mt-4 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-sm text-amber-950">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <div>
            <span className="font-bold">SIMULATED WALKTHROUGH MODE (NO REAL FUNDS SENT)</span> — No scannable
            payment QR or wallet URI is generated in walkthrough mode. Switch to{' '}
            <button
              type="button"
              onClick={() => handleModeSwitch('real')}
              className="font-semibold underline decoration-amber-600 underline-offset-2"
            >
              Real Solana Pay
            </button>{' '}
            to paste your own {route.exchangeName} Solana deposit address and scan with Phantom or Solflare.
          </div>
        </div>
      ) : (
        <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
          <label htmlFor="cex-deposit-addr" className="block text-sm font-semibold text-slate-900">
            Paste your {route.exchangeName} <span className="text-teal-700">Solana ({route.sellAsset})</span> deposit
            address
          </label>
          <p className="mt-1 text-xs text-slate-600">
            Your deposit address stays in your browser and is only sent via POST when you click Check Test Deposit.
            Editing this field pauses payment controls until locked, and locking a new address clears all prior confirmation.
          </p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <input
              id="cex-deposit-addr"
              type="text"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder={`Paste your ${route.exchangeName} Solana ${route.sellAsset} deposit address`}
              className="font-mono-num flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/20"
            />
            <button
              type="button"
              disabled={!addressValid || !addressDirty}
              onClick={handleApplyAddress}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Lock Deposit Address
            </button>
          </div>
          {addressInput.length > 0 && !addressValid && (
            <p className="mt-2 text-xs font-medium text-red-600">
              That is not a valid 32-byte Base58 Solana public address.
            </p>
          )}
          {addressDirty && addressValid && (
            <p className="mt-2 text-xs font-semibold text-amber-800">
              Unapplied address edit — click &ldquo;Lock Deposit Address&rdquo; to generate a fresh test deposit reference.
            </p>
          )}
        </div>
      )}

      {/* Steps grid */}
      <div className="mt-6 grid gap-5 lg:grid-cols-3">
        {/* STEP 1 */}
        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-slate-50/50 p-5">
          <div>
            <div className="flex items-center justify-between">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-teal-700 text-xs font-bold text-white">
                1
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  activePlan.swapCompleted ? 'bg-teal-100 text-teal-800' : 'bg-amber-100 text-amber-900'
                }`}
              >
                {activePlan.swapCompleted ? 'Ready' : 'Action Needed'}
              </span>
            </div>
            <h3 className="mt-3 text-base font-bold text-slate-900">
              {route.requiresSwap
                ? `Swap ${inputAmount} ${route.inputAsset} → ${totalSellDisplay} ${route.sellAsset}`
                : `Confirm ${totalSellDisplay} ${route.sellAsset} on Solana`}
            </h3>
            <p className="mt-2 text-sm text-slate-600">
              {route.requiresSwap
                ? `Swapping to ${route.sellAsset} inside your own wallet via Jupiter first saves fees and avoids thinner direct ${route.inputAsset}/${route.fiat} books.`
                : `No swap needed. Your ${route.sellAsset} is already ready for direct Solana deposit into ${route.exchangeName}.`}
            </p>
            <p className="mt-3 rounded-lg bg-white px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200/80">
              <span className="font-semibold text-slate-800">Network check:</span> Select{' '}
              <span className="font-semibold text-teal-800">Solana (SPL)</span> on {route.exchangeName}&apos;s deposit
              screen. Min deposit:{' '}
              <span className="font-mono-num font-semibold">
                {route.routeDef.minimumDepositAsset ?? 'Check venue'} {route.sellAsset}
              </span>
              .
            </p>
          </div>

          <div className="mt-4">
            {route.requiresSwap && !activePlan.swapCompleted ? (
              <div className="flex flex-col gap-2">
                <a
                  href={`https://jup.ag/swap/${route.inputAsset}-${route.sellAsset}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
                >
                  Open Jupiter Swap ({route.inputAsset} → {route.sellAsset})
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
                {mode === 'real' && (
                  <div>
                    <label htmlFor="confirmed-swap-amt" className="block text-[11px] font-semibold text-slate-700">
                      Enter actual {route.sellAsset} received in your wallet (est. ~{estimatedSellDecimal}):
                    </label>
                    <input
                      id="confirmed-swap-amt"
                      type="text"
                      value={confirmedSwapInput}
                      onChange={(e) => setConfirmedSwapInput(e.target.value)}
                      placeholder={`Actual received (e.g. ${estimatedSellDecimal})`}
                      className="font-mono-num mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 placeholder:text-slate-400"
                    />
                  </div>
                )}
                <button
                  type="button"
                  disabled={mode === 'real' && !confirmedSwapValid}
                  onClick={handleConfirmSwapReceived}
                  className="rounded-lg bg-teal-700 px-3 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {mode === 'simulated_walkthrough'
                    ? 'Simulate Swap Completed'
                    : confirmedSwapValid
                      ? `Lock Actual Received (${confirmedSwapInput.trim()} ${route.sellAsset})`
                      : `Enter Actual ${route.sellAsset} Received First`}
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-xs font-semibold text-teal-700">
                <CheckCircle2 className="h-4 w-4" />
                Step 1 verified — proceed to test deposit
              </div>
            )}
          </div>
        </div>

        {/* STEP 2 */}
        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div>
            <div className="flex items-center justify-between">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-teal-700 text-xs font-bold text-white">
                2
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  activePlan.probeStatus === 'CREDIT_USER_ATTESTED'
                    ? 'bg-teal-100 text-teal-800'
                    : activePlan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT'
                      ? 'bg-amber-100 text-amber-900'
                      : activePlan.probeStatus === 'PROBE_INELIGIBLE'
                        ? 'bg-slate-200 text-slate-700'
                        : 'bg-sky-100 text-sky-900'
                }`}
              >
                {activePlan.probeStatus === 'CREDIT_USER_ATTESTED'
                  ? 'Credit Confirmed'
                  : activePlan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT'
                    ? 'Awaiting Exchange Credit'
                    : activePlan.probeStatus === 'PROBE_INELIGIBLE'
                      ? 'Single Transfer Only'
                      : 'Test Deposit'}
              </span>
            </div>

            <h3 className="mt-3 text-base font-bold text-slate-900">
              {probeAmountDisplay !== null
                ? `Send ${probeAmountDisplay} ${activePlan.sellAsset} Test Deposit`
                : 'Amount Too Small to Split Safely'}
            </h3>
            <p className="mt-1.5 text-xs text-slate-600">{activePlan.probeDetail}</p>

            {probeAmountDisplay !== null && !probeAlreadyFinalized && (
              <div className="mt-3 flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50 p-3">
                {activePlan.mode === 'simulated_walkthrough' ? (
                  <SimulatedQrPlaceholder
                    label="Non-scannable walkthrough"
                    amountText={`${probeAmountDisplay} ${activePlan.sellAsset}`}
                  />
                ) : probeUri ? (
                  <>
                    {probeQr && probeQr.uri === probeUri ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={probeQr.dataUrl}
                        alt={`Solana Pay QR for ${probeAmountDisplay} ${activePlan.sellAsset} test deposit`}
                        className="h-36 w-36 rounded-lg bg-white p-1.5 shadow-2xs"
                      />
                    ) : (
                      <div className="flex h-36 w-36 items-center justify-center text-xs text-slate-400">
                        Generating QR...
                      </div>
                    )}
                    <div className="mt-2 flex w-full gap-2">
                      <a
                        href={probeUri}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                      >
                        <Smartphone className="h-3.5 w-3.5" />
                        Open Wallet
                      </a>
                      <button
                        type="button"
                        onClick={() => copyUri('probe', probeUri)}
                        className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        <Copy className="h-3.5 w-3.5" />
                        {copiedUri === 'probe' ? 'Copied' : 'URI'}
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="flex h-28 items-center justify-center px-2 text-center text-xs text-slate-500">
                    {!activePlan.swapCompleted
                      ? 'Confirm your actual post-swap received amount in Step 1 first.'
                      : 'Lock a valid Solana deposit address above to generate your local Solana Pay QR.'}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="mt-4 space-y-2">
            {activePlan.probeStatus !== 'PROBE_INELIGIBLE' && !probeAlreadyFinalized && (
              <button
                type="button"
                disabled={
                  !activePlan.swapCompleted ||
                  checkingProbe ||
                  realExecutionBlocked ||
                  (activePlan.mode === 'real' && !isValidSolanaAddress(activePlan.depositAddress))
                }
                onClick={mode === 'simulated_walkthrough' ? handleSimulateProbeConfirmed : handleRealProbeVerify}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-teal-700 px-3 py-2 text-xs font-semibold text-white transition hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${checkingProbe ? 'animate-spin' : ''}`} />
                {mode === 'simulated_walkthrough'
                  ? 'Simulate Solana Finalized Confirmation'
                  : checkingProbe
                    ? 'Checking Solana Finality...'
                    : 'Check Test Deposit on Solana'}
              </button>
            )}

            {activePlan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3">
                <p className="text-xs font-semibold text-amber-950">
                  Solana finalized (slot #{activePlan.probeSlot?.toLocaleString('en-US')}) — Remainder STILL LOCKED
                </p>
                <p className="mt-1 text-xs text-amber-900">
                  On-chain finality only proves the wallet sent the tokens. Open {route.exchangeName} and verify{' '}
                  <span className="font-mono-num font-bold">
                    {probeAmountDisplay} {activePlan.sellAsset}
                  </span>{' '}
                  is credited in your available balance first.
                </p>
                <button
                  type="button"
                  disabled={realExecutionBlocked}
                  onClick={handleAttestCredit}
                  className="mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-amber-700 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-40"
                >
                  <Unlock className="h-3.5 w-3.5" />
                  I See {probeAmountDisplay} {activePlan.sellAsset} Credited in {route.exchangeName}
                </button>
              </div>
            )}

            {activePlan.probeStatus === 'CREDIT_USER_ATTESTED' && (
              <div className="flex items-center gap-2 rounded-lg bg-teal-50 px-3 py-2 text-xs font-semibold text-teal-800">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                On-chain finality + exchange balance credit both confirmed!
              </div>
            )}
          </div>
        </div>

        {/* STEP 3 */}
        <div
          className={`flex flex-col justify-between rounded-xl border p-5 transition ${
            unlocked || completed
              ? 'border-teal-300 bg-teal-50/40 shadow-xs'
              : 'border-dashed border-slate-300 bg-slate-50/70'
          }`}
        >
          <div>
            <div className="flex items-center justify-between">
              <span
                className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${
                  unlocked || completed ? 'bg-teal-700 text-white' : 'bg-slate-300 text-slate-600'
                }`}
              >
                3
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  completed
                    ? 'bg-emerald-100 text-emerald-900'
                    : unlocked
                      ? 'bg-teal-100 text-teal-800'
                      : 'bg-slate-200 text-slate-600'
                }`}
              >
                {completed ? (
                  <>
                    <CheckCircle2 className="h-3 w-3" />
                    Completed
                  </>
                ) : unlocked ? (
                  <>
                    <Unlock className="h-3 w-3" />
                    Unlocked
                  </>
                ) : (
                  <>
                    <Lock className="h-3 w-3" />
                    Locked Until Step 2
                  </>
                )}
              </span>
            </div>

            <h3 className="mt-3 text-base font-bold text-slate-900">
              {remainderAmountDisplay !== null
                ? `Send Remainder (${remainderAmountDisplay} ${activePlan.sellAsset}) & Withdraw ${route.fiat}`
                : 'Sell & Withdraw to Bank'}
            </h3>

            {completed ? (
              <div className="mt-3 rounded-xl border border-emerald-200 bg-white p-4 text-xs text-slate-700">
                <div className="font-bold text-emerald-900">Cashout transfer recorded — payment QR closed.</div>
                <p className="mt-1 text-slate-600">
                  Completed at <span className="font-mono-num">{activePlan.remainderCompletedAt?.slice(11, 16)} UTC</span>.
                  Payment controls stay hidden across page reloads to prevent accidental duplicate transfers.
                </p>
              </div>
            ) : !unlocked ? (
              <p className="mt-2 text-sm text-slate-500">
                The remainder transfer stays locked until Step 2 verifies Solana finality{' '}
                <span className="font-semibold text-slate-700">and</span> you confirm the test deposit landed in your{' '}
                {route.exchangeName} account.
              </p>
            ) : (
              <div className="mt-3 space-y-3">
                <div className="flex flex-col items-center rounded-xl border border-teal-200 bg-white p-3">
                  {activePlan.mode === 'simulated_walkthrough' ? (
                    <SimulatedQrPlaceholder
                      label="Remainder unlocked preview"
                      amountText={`${remainderAmountDisplay} ${activePlan.sellAsset}`}
                    />
                  ) : remainderUri ? (
                    <>
                      {remainderQr && remainderQr.uri === remainderUri ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={remainderQr.dataUrl}
                          alt={`Solana Pay QR for ${remainderAmountDisplay} ${activePlan.sellAsset} remainder`}
                          className="h-36 w-36 rounded-lg bg-white p-1.5"
                        />
                      ) : (
                        <div className="flex h-36 w-36 items-center justify-center text-xs text-slate-400">
                          Generating QR...
                        </div>
                      )}
                      <div className="mt-2 flex w-full gap-2">
                        <a
                          href={remainderUri}
                          className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-teal-700 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
                        >
                          <Smartphone className="h-3.5 w-3.5" />
                          Send Remainder
                        </a>
                        <button
                          type="button"
                          onClick={() => copyUri('remainder', remainderUri)}
                          className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          {copiedUri === 'remainder' ? 'Copied' : 'URI'}
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="flex h-24 items-center justify-center text-center text-xs text-slate-500">
                      Payment QR paused until quote &amp; deposit address are synced.
                    </div>
                  )}
                </div>

                <div className="rounded-lg bg-white p-3 text-xs text-slate-700 ring-1 ring-teal-200">
                  <div className="font-semibold text-slate-900">Final Bank Withdrawal Checklist:</div>
                  <ol className="mt-1.5 list-decimal space-y-1 pl-4">
                    <li>
                      Sell <span className="font-mono-num font-semibold">{totalSellDisplay} {activePlan.sellAsset}</span> on{' '}
                      <span className="font-semibold">{route.exchangeName}</span> ({route.sellAsset}/{route.fiat} spot
                      orderbook).
                    </li>
                    <li>
                      Withdraw <span className="font-semibold">{corridor.name}</span> via{' '}
                      <span className="font-semibold">{route.routeDef.withdrawalMethod}</span>.
                    </li>
                    <li>
                      Expected indicative take-home:{' '}
                      <span className="font-mono-num font-bold text-teal-800">
                        {corridor.symbol}
                        {actualIndicativeTakeHome?.toLocaleString('en-US', {
                          minimumFractionDigits: corridor.defaultDisplayDecimals,
                          maximumFractionDigits: corridor.defaultDisplayDecimals,
                        })}
                      </span>
                      .
                    </li>
                  </ol>
                </div>
              </div>
            )}
          </div>

          <div className="mt-4">
            {completed ? (
              <div className="flex items-center justify-center gap-1.5 rounded-lg bg-teal-100 px-3 py-2 text-xs font-semibold text-teal-900">
                <CheckCircle2 className="h-4 w-4" />
                Cashout Checklist Complete
              </div>
            ) : unlocked ? (
              <button
                type="button"
                disabled={realExecutionBlocked}
                onClick={handleMarkRemainderDone}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-40"
              >
                Mark Bank Withdrawal Initiated
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <p className="text-center text-xs text-slate-400">Complete Step 2 to unlock remainder transfer</p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
