'use client';

import { useEffect, useMemo, useState } from 'react';
import { Keypair } from '@solana/web3.js';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  ExternalLink,
  Lock,
  RefreshCw,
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
  isRemainderUnlocked,
  isValidSolanaAddress,
  updateDepositAddressAndResetProbe,
  type RouteEvaluation,
  type SafeCashoutPlan,
} from '@/core/index';

const STORAGE_KEY = 'takehome_safe_cashout_plan_v1';

interface SafeCashoutStepperProps {
  route: RouteEvaluation;
  inputAmount: number;
}

function computeTotalSellAmount(route: RouteEvaluation, inputAmount: number): number {
  if (!route.requiresSwap || !route.swapQuote) {
    return inputAmount;
  }
  const inDec = CASHOUT_ASSETS[route.inputAsset].decimals;
  const outDec = CASHOUT_ASSETS[route.sellAsset].decimals;
  const qIn = Number(route.swapQuote.inAmountAtomic) / 10 ** inDec;
  const qOut = Number(route.swapQuote.outAmountAtomic) / 10 ** outDec;
  if (!Number.isFinite(qIn) || qIn <= 0 || !Number.isFinite(qOut) || qOut <= 0) {
    return inputAmount;
  }
  const raw = (inputAmount / qIn) * qOut;
  return Number(raw.toFixed(route.sellAsset === 'SOL' ? 4 : 2));
}

function generateFreshRef(): string {
  return Keypair.generate().publicKey.toBase58();
}

export function SafeCashoutStepper({ route, inputAmount }: SafeCashoutStepperProps) {
  const totalSellAmount = useMemo(() => computeTotalSellAmount(route, inputAmount), [route, inputAmount]);
  const [mode, setMode] = useState<'simulated_walkthrough' | 'real'>('simulated_walkthrough');
  const [addressInput, setAddressInput] = useState<string>(DEMO_WALKTHROUGH_WALLET);
  const [plan, setPlan] = useState<SafeCashoutPlan | null>(null);
  const [probeQrUrl, setProbeQrUrl] = useState<string | null>(null);
  const [remainderQrUrl, setRemainderQrUrl] = useState<string | null>(null);
  const [checkingProbe, setCheckingProbe] = useState(false);
  const [copiedUri, setCopiedUri] = useState<'probe' | 'remainder' | null>(null);
  const [bankStepDone, setBankStepDone] = useState(false);

  // Restore saved plan if it matches the selected route; otherwise initialize a fresh plan
  useEffect(() => {
    let restored: SafeCashoutPlan | null = null;
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as SafeCashoutPlan;
        if (
          parsed.schemaVersion === '1.0.0' &&
          parsed.offRampId === route.offRampId &&
          Math.abs(parsed.totalSellAmount - totalSellAmount) < 0.01
        ) {
          restored = parsed;
        }
      }
    } catch {
      // Ignore corrupt localStorage entries
    }

    if (restored) {
      setPlan(restored);
      setMode(restored.mode);
      setAddressInput(restored.depositAddress);
      return;
    }

    const fresh = createSafeCashoutPlan({
      planId: `plan-${Date.now()}`,
      mode: 'simulated_walkthrough',
      route,
      totalSellAmount,
      depositAddress: DEMO_WALKTHROUGH_WALLET,
      probeReference: generateFreshRef(),
      remainderReference: generateFreshRef(),
      nowIso: new Date().toISOString(),
    });
    setMode('simulated_walkthrough');
    setAddressInput(DEMO_WALKTHROUGH_WALLET);
    setPlan(fresh);
    setBankStepDone(false);
  }, [route, totalSellAmount]);

  // Persist crash-resumable state
  useEffect(() => {
    if (!plan) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(plan));
    } catch {
      // Ignore quota errors
    }
  }, [plan]);

  const addressValid = isValidSolanaAddress(addressInput);

  const probeUri = useMemo(() => {
    if (!plan || !plan.probeAmount || !isValidSolanaAddress(plan.depositAddress)) return null;
    try {
      return buildSolanaPayUri({
        recipient: plan.depositAddress,
        asset: plan.sellAsset,
        amount: plan.probeAmount,
        reference: plan.probeReference,
        label: `TakeHome Test Deposit (${plan.exchangeName})`,
        message: `Test deposit: ${plan.probeAmount} ${plan.sellAsset} to ${plan.exchangeName}`,
      });
    } catch {
      return null;
    }
  }, [plan]);

  const remainderUri = useMemo(() => {
    if (!plan || !isRemainderUnlocked(plan) || !plan.remainderAmount || !isValidSolanaAddress(plan.depositAddress)) {
      return null;
    }
    try {
      return buildSolanaPayUri({
        recipient: plan.depositAddress,
        asset: plan.sellAsset,
        amount: plan.remainderAmount,
        reference: plan.remainderReference,
        label: `TakeHome Remainder (${plan.exchangeName})`,
        message: `Verified remainder: ${plan.remainderAmount} ${plan.sellAsset} to ${plan.exchangeName}`,
      });
    } catch {
      return null;
    }
  }, [plan]);

  // Render local browser QR codes (never send personal deposit addresses to external QR APIs!)
  useEffect(() => {
    let active = true;
    if (!probeUri) {
      setProbeQrUrl(null);
      return;
    }
    QRCode.toDataURL(probeUri, { width: 196, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then((url) => {
        if (active) setProbeQrUrl(url);
      })
      .catch(() => {
        if (active) setProbeQrUrl(null);
      });
    return () => {
      active = false;
    };
  }, [probeUri]);

  useEffect(() => {
    let active = true;
    if (!remainderUri) {
      setRemainderQrUrl(null);
      return;
    }
    QRCode.toDataURL(remainderUri, { width: 196, margin: 1, color: { dark: '#0f766e', light: '#ffffff' } })
      .then((url) => {
        if (active) setRemainderQrUrl(url);
      })
      .catch(() => {
        if (active) setRemainderQrUrl(null);
      });
    return () => {
      active = false;
    };
  }, [remainderUri]);

  if (!plan) return null;

  const unlocked = isRemainderUnlocked(plan);
  const corridor = FIAT_CORRIDORS[route.fiat];

  const handleModeSwitch = (nextMode: 'simulated_walkthrough' | 'real') => {
    const nextAddr = nextMode === 'simulated_walkthrough' ? DEMO_WALKTHROUGH_WALLET : '';
    const fresh = createSafeCashoutPlan({
      planId: `plan-${Date.now()}`,
      mode: nextMode,
      route,
      totalSellAmount,
      depositAddress: nextAddr,
      probeReference: generateFreshRef(),
      remainderReference: generateFreshRef(),
      nowIso: new Date().toISOString(),
    });
    setMode(nextMode);
    setAddressInput(nextAddr);
    setPlan(fresh);
    setBankStepDone(false);
  };

  const handleApplyAddress = () => {
    if (!addressValid) return;
    const updated = updateDepositAddressAndResetProbe(
      plan,
      addressInput,
      generateFreshRef(),
      generateFreshRef(),
      new Date().toISOString(),
    );
    setPlan(updated);
    setBankStepDone(false);
  };

  const handleMarkSwapDone = () => {
    setPlan({ ...plan, swapCompleted: true, updatedAt: new Date().toISOString() });
  };

  const handleSimulateProbeConfirmed = () => {
    if (plan.probeStatus === 'PROBE_INELIGIBLE') return;
    const updated = applyOnChainProbeResult(plan, {
      status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
      signature: 'SimProbeFinalized9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFinDemo11111111111111111',
      slot: 318_420_912,
      detail:
        'SIMULATED WALKTHROUGH: Test deposit reached Solana finalized commitment. Next, confirm it appears in your exchange balance before unlocking the remainder.',
      checkedAt: new Date().toISOString(),
    });
    setPlan(updated);
  };

  const handleRealProbeVerify = async () => {
    if (!plan.probeAmount || !isValidSolanaAddress(plan.depositAddress)) return;
    setCheckingProbe(true);
    try {
      const res = await fetch('/api/verify-probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: plan.depositAddress,
          reference: plan.probeReference,
          asset: plan.sellAsset,
          probeAmount: plan.probeAmount,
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
      if (!res.ok || !data.status) {
        setPlan(
          applyOnChainProbeResult(plan, {
            status: 'RPC_UNAVAILABLE',
            signature: null,
            slot: null,
            detail: data.error ?? 'Could not reach probe verification API.',
            checkedAt: new Date().toISOString(),
          }),
        );
        return;
      }
      setPlan(
        applyOnChainProbeResult(plan, {
          status: data.status,
          signature: data.signature ?? null,
          slot: data.slot ?? null,
          detail: data.detail ?? 'Verification checked.',
          checkedAt: data.checkedAt ?? new Date().toISOString(),
        }),
      );
    } catch {
      setPlan(
        applyOnChainProbeResult(plan, {
          status: 'RPC_UNAVAILABLE',
          signature: null,
          slot: null,
          detail: 'Network error while verifying test deposit on Solana RPC.',
          checkedAt: new Date().toISOString(),
        }),
      );
    } finally {
      setCheckingProbe(false);
    }
  };

  const handleAttestCredit = () => {
    try {
      const updated = attestExchangeCreditReceived(plan, new Date().toISOString());
      setPlan(updated);
    } catch {
      // Guarded by state machine
    }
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

        {/* Mode toggle: clearly separates Simulated Judge Walkthrough from Real Solana Pay Mode */}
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
              mode === 'real'
                ? 'bg-teal-700 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Real Solana Pay
          </button>
        </div>
      </div>

      {mode === 'simulated_walkthrough' ? (
        <div className="mt-4 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-sm text-amber-950">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <div>
            <span className="font-bold">SIMULATED WALKTHROUGH MODE (NO REAL FUNDS SENT)</span> — Try the entire
            safety gate flow right here without connecting a wallet. Switch to{' '}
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
            Your deposit address stays in your browser and is only sent via POST when you click Verify. Changing this
            address immediately resets any prior test deposit confirmation.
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
              disabled={!addressValid}
              onClick={handleApplyAddress}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Lock Deposit Address
            </button>
          </div>
          {addressInput.length > 0 && !addressValid && (
            <p className="mt-2 text-xs font-medium text-red-600">
              That does not look like a valid Base58 Solana public address (32–44 characters).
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
                  plan.swapCompleted ? 'bg-teal-100 text-teal-800' : 'bg-amber-100 text-amber-900'
                }`}
              >
                {plan.swapCompleted ? 'Ready' : 'Action Needed'}
              </span>
            </div>
            <h3 className="mt-3 text-base font-bold text-slate-900">
              {route.requiresSwap
                ? `Swap ${inputAmount} ${route.inputAsset} → ${totalSellAmount} ${route.sellAsset}`
                : `Confirm ${totalSellAmount} ${route.sellAsset} on Solana`}
            </h3>
            <p className="mt-2 text-sm text-slate-600">
              {route.requiresSwap
                ? `Swapping to ${route.sellAsset} inside your own wallet via Jupiter first saves fees and avoids thinner direct ${route.inputAsset}/${route.fiat} books.`
                : `No swap needed. Your ${route.sellAsset} is already ready for direct Solana deposit into ${route.exchangeName}.`}
            </p>
            <p className="mt-3 rounded-lg bg-white px-3 py-2 text-xs text-slate-600 ring-1 ring-slate-200/80">
              <span className="font-semibold text-slate-800">Network check:</span> Select{' '}
              <span className="font-semibold text-teal-800">Solana (SPL)</span> on {route.exchangeName}&apos;s deposit
              screen. Min deposit: <span className="font-mono-num font-semibold">{route.routeDef.minimumDepositAsset ?? 'Check venue'} {route.sellAsset}</span>.
            </p>
          </div>

          <div className="mt-4">
            {route.requiresSwap && !plan.swapCompleted ? (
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
                <button
                  type="button"
                  onClick={handleMarkSwapDone}
                  className="rounded-lg bg-teal-700 px-3 py-2 text-xs font-semibold text-white hover:bg-teal-800"
                >
                  {mode === 'simulated_walkthrough' ? 'Simulate Swap Completed' : 'I Finished Swapping in My Wallet'}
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

        {/* STEP 2: Minimum-Deposit-Aware Probe + Explicit Credit Attestation Gate */}
        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div>
            <div className="flex items-center justify-between">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-teal-700 text-xs font-bold text-white">
                2
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  plan.probeStatus === 'CREDIT_USER_ATTESTED'
                    ? 'bg-teal-100 text-teal-800'
                    : plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT'
                      ? 'bg-amber-100 text-amber-900'
                      : plan.probeStatus === 'PROBE_INELIGIBLE'
                        ? 'bg-slate-200 text-slate-700'
                        : 'bg-sky-100 text-sky-900'
                }`}
              >
                {plan.probeStatus === 'CREDIT_USER_ATTESTED'
                  ? 'Credit Confirmed'
                  : plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT'
                    ? 'Awaiting Exchange Credit'
                    : plan.probeStatus === 'PROBE_INELIGIBLE'
                      ? 'Single Transfer Only'
                      : 'Test Deposit'}
              </span>
            </div>

            <h3 className="mt-3 text-base font-bold text-slate-900">
              {plan.probeAmount !== null
                ? `Send ${plan.probeAmount} ${plan.sellAsset} Test Deposit`
                : 'Amount Too Small to Split Safely'}
            </h3>
            <p className="mt-1.5 text-xs text-slate-600">{plan.probeDetail}</p>

            {plan.probeAmount !== null && probeUri && (
              <div className="mt-3 flex flex-col items-center rounded-xl border border-slate-200 bg-slate-50 p-3">
                {probeQrUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={probeQrUrl}
                    alt={`Solana Pay QR for ${plan.probeAmount} ${plan.sellAsset} test deposit`}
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
              </div>
            )}
          </div>

          <div className="mt-4 space-y-2">
            {plan.probeStatus !== 'PROBE_INELIGIBLE' &&
              plan.probeStatus !== 'ONCHAIN_VERIFIED_AWAITING_CREDIT' &&
              plan.probeStatus !== 'CREDIT_USER_ATTESTED' && (
                <button
                  type="button"
                  disabled={!plan.swapCompleted || checkingProbe || !isValidSolanaAddress(plan.depositAddress)}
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

            {plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3">
                <p className="text-xs font-semibold text-amber-950">
                  Solana finalized (slot #{plan.probeSlot?.toLocaleString()}) — Remainder STILL LOCKED
                </p>
                <p className="mt-1 text-xs text-amber-900">
                  On-chain finality only proves the wallet sent the tokens. Open {route.exchangeName} and verify{' '}
                  <span className="font-mono-num font-bold">
                    {plan.probeAmount} {plan.sellAsset}
                  </span>{' '}
                  is credited in your available balance first.
                </p>
                <button
                  type="button"
                  onClick={handleAttestCredit}
                  className="mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-amber-700 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-800"
                >
                  <Unlock className="h-3.5 w-3.5" />
                  I See {plan.probeAmount} {plan.sellAsset} Credited in {route.exchangeName}
                </button>
              </div>
            )}

            {plan.probeStatus === 'CREDIT_USER_ATTESTED' && (
              <div className="flex items-center gap-2 rounded-lg bg-teal-50 px-3 py-2 text-xs font-semibold text-teal-800">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                On-chain finality + exchange balance credit both confirmed!
              </div>
            )}
          </div>
        </div>

        {/* STEP 3: Locked Remainder + Bank Withdrawal Checklist */}
        <div
          className={`flex flex-col justify-between rounded-xl border p-5 transition ${
            unlocked
              ? 'border-teal-300 bg-teal-50/40 shadow-xs'
              : 'border-dashed border-slate-300 bg-slate-50/70'
          }`}
        >
          <div>
            <div className="flex items-center justify-between">
              <span
                className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${
                  unlocked ? 'bg-teal-700 text-white' : 'bg-slate-300 text-slate-600'
                }`}
              >
                3
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  unlocked ? 'bg-teal-100 text-teal-800' : 'bg-slate-200 text-slate-600'
                }`}
              >
                {unlocked ? <Unlock className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
                {unlocked ? 'Unlocked' : 'Locked Until Step 2'}
              </span>
            </div>

            <h3 className="mt-3 text-base font-bold text-slate-900">
              {plan.remainderAmount !== null
                ? `Send Remainder (${plan.remainderAmount} ${plan.sellAsset}) & Withdraw ${route.fiat}`
                : 'Sell & Withdraw to Bank'}
            </h3>

            {!unlocked ? (
              <p className="mt-2 text-sm text-slate-500">
                The remainder transfer QR and wallet deep-link stay locked until Step 2 verifies Solana finality{' '}
                <span className="font-semibold text-slate-700">and</span> you confirm the test deposit landed in your{' '}
                {route.exchangeName} account.
              </p>
            ) : (
              <div className="mt-3 space-y-3">
                {remainderUri && (
                  <div className="flex flex-col items-center rounded-xl border border-teal-200 bg-white p-3">
                    {remainderQrUrl && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={remainderQrUrl}
                        alt={`Solana Pay QR for ${plan.remainderAmount} ${plan.sellAsset} remainder`}
                        className="h-36 w-36 rounded-lg bg-white p-1.5"
                      />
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
                  </div>
                )}

                <div className="rounded-lg bg-white p-3 text-xs text-slate-700 ring-1 ring-teal-200">
                  <div className="font-semibold text-slate-900">Final Bank Withdrawal Checklist:</div>
                  <ol className="mt-1.5 list-decimal space-y-1 pl-4">
                    <li>
                      Sell <span className="font-mono-num font-semibold">{totalSellAmount} {plan.sellAsset}</span> on{' '}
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
                        {route.breakdown?.netTakeHomeLocal.toLocaleString('en-US', {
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
            {unlocked ? (
              <button
                type="button"
                onClick={() => setBankStepDone((v) => !v)}
                className={`inline-flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition ${
                  bankStepDone
                    ? 'bg-teal-100 text-teal-900'
                    : 'bg-slate-900 text-white hover:bg-slate-800'
                }`}
              >
                {bankStepDone ? (
                  <>
                    <CheckCircle2 className="h-4 w-4" />
                    Cashout Checklist Complete
                  </>
                ) : (
                  <>
                    Mark Bank Withdrawal Initiated
                    <ArrowRight className="h-3.5 w-3.5" />
                  </>
                )}
              </button>
            ) : (
              <p className="text-center text-xs text-slate-400">
                Complete Step 2 to unlock remainder QR
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
