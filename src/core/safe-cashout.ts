import type { OffRampRouteDef, ProbeVerificationStatus, RouteEvaluation, SafeCashoutPlan } from './types';

function roundAmount(value: number, decimals: number): number {
  const factor = 10 ** Math.min(decimals, 6);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/**
 * Computes a safe probe deposit amount that respects the exchange's verified minimum deposit.
 * Never blindly hardcodes 1 USDC / 0.02 SOL when an exchange's minimum is higher (e.g., Kraken 5 USDC).
 */
export function computeSafeProbeAmount(
  routeDef: OffRampRouteDef,
  totalSellAmount: number,
): { eligible: boolean; probeAmount: number | null; remainderAmount: number | null; reason: string } {
  if (routeDef.solanaDepositSupport !== 'supported') {
    return {
      eligible: false,
      probeAmount: null,
      remainderAmount: null,
      reason: `Direct Solana deposit is not verified for ${routeDef.exchangeName} ${routeDef.sellAsset}.`,
    };
  }
  if (routeDef.minimumDepositAsset === null || routeDef.minimumDepositAsset <= 0) {
    return {
      eligible: false,
      probeAmount: null,
      remainderAmount: null,
      reason: `Minimum deposit for ${routeDef.exchangeName} ${routeDef.sellAsset} is not verified; check the exchange deposit page first.`,
    };
  }

  const defaultSmallProbe = routeDef.sellAsset === 'SOL' ? 0.02 : 1;
  const probeAmount = roundAmount(Math.max(defaultSmallProbe, routeDef.minimumDepositAsset), routeDef.sellAsset === 'SOL' ? 4 : 2);
  const remainderAmount = roundAmount(totalSellAmount - probeAmount, routeDef.sellAsset === 'SOL' ? 4 : 2);

  if (remainderAmount <= 0) {
    return {
      eligible: false,
      probeAmount: null,
      remainderAmount: null,
      reason: `Total amount (${totalSellAmount} ${routeDef.sellAsset}) is not larger than the required ${probeAmount} ${routeDef.sellAsset} test deposit; send as a single carefully verified transfer instead of splitting.`,
    };
  }

  if (remainderAmount < routeDef.minimumDepositAsset) {
    return {
      eligible: false,
      probeAmount: null,
      remainderAmount: null,
      reason: `After sending the ${probeAmount} ${routeDef.sellAsset} test deposit, the remaining ${remainderAmount} ${routeDef.sellAsset} would fall below ${routeDef.exchangeName}'s minimum deposit (${routeDef.minimumDepositAsset} ${routeDef.sellAsset}).`,
    };
  }

  return {
    eligible: true,
    probeAmount,
    remainderAmount,
    reason: `Test deposit of ${probeAmount} ${routeDef.sellAsset} meets ${routeDef.exchangeName}'s ${routeDef.minimumDepositAsset} ${routeDef.sellAsset} minimum and leaves ${remainderAmount} ${routeDef.sellAsset} for the remainder.`,
  };
}

export function createSafeCashoutPlan(params: {
  planId: string;
  mode: 'real' | 'simulated_walkthrough';
  route: RouteEvaluation;
  totalSellAmount: number;
  depositAddress: string;
  probeReference: string;
  remainderReference: string;
  nowIso: string;
}): SafeCashoutPlan {
  if (params.probeReference === params.remainderReference) {
    throw new Error('probeReference and remainderReference must be distinct.');
  }
  const probeCalc = computeSafeProbeAmount(params.route.routeDef, params.totalSellAmount);

  return {
    schemaVersion: '1.0.0',
    planId: params.planId,
    mode: params.mode,
    offRampId: params.route.offRampId,
    exchangeName: params.route.exchangeName,
    fiat: params.route.fiat,
    inputAsset: params.route.inputAsset,
    sellAsset: params.route.sellAsset,
    requiresSwap: params.route.requiresSwap,
    totalSellAmount: params.totalSellAmount,
    probeAmount: probeCalc.probeAmount,
    remainderAmount: probeCalc.remainderAmount,
    depositAddress: params.depositAddress.trim(),
    depositNetwork: 'solana',
    probeReference: params.probeReference,
    remainderReference: params.remainderReference,
    swapCompleted: !params.route.requiresSwap,
    probeStatus: probeCalc.eligible ? 'PROBE_REQUIRED' : 'PROBE_INELIGIBLE',
    probeSignature: null,
    probeSlot: null,
    probeCheckedAt: null,
    probeDetail: probeCalc.reason,
    creditAttestedAt: null,
    remainderSentSignature: null,
    updatedAt: params.nowIso,
  };
}

export function isRemainderUnlocked(plan: SafeCashoutPlan): boolean {
  return (
    plan.swapCompleted &&
    plan.probeStatus === 'CREDIT_USER_ATTESTED' &&
    plan.creditAttestedAt !== null &&
    plan.probeSignature !== null &&
    plan.remainderAmount !== null &&
    plan.remainderAmount > 0
  );
}

/**
 * Transitions probe state after on-chain verification.
 * Hard invariant: on-chain finality NEVER directly sets CREDIT_USER_ATTESTED; it stops at
 * ONCHAIN_VERIFIED_AWAITING_CREDIT until the user explicitly confirms exchange balance credit.
 */
export function applyOnChainProbeResult(
  plan: SafeCashoutPlan,
  result: {
    status: Exclude<ProbeVerificationStatus, 'CREDIT_USER_ATTESTED' | 'PROBE_REQUIRED' | 'PROBE_INELIGIBLE'>;
    signature: string | null;
    slot: number | null;
    detail: string;
    checkedAt: string;
  },
): SafeCashoutPlan {
  if (plan.probeStatus === 'PROBE_INELIGIBLE') {
    throw new Error('Cannot record probe result on a PROBE_INELIGIBLE plan.');
  }
  if (plan.probeStatus === 'CREDIT_USER_ATTESTED') {
    return plan;
  }
  return {
    ...plan,
    probeStatus: result.status,
    probeSignature: result.signature ?? plan.probeSignature,
    probeSlot: result.slot ?? plan.probeSlot,
    probeCheckedAt: result.checkedAt,
    probeDetail: result.detail,
    updatedAt: result.checkedAt,
  };
}

/**
 * Explicit human gate: unlocks Step 3 (remainder transfer) ONLY after the user confirms the
 * test deposit has actually been credited into their exchange's available balance.
 */
export function attestExchangeCreditReceived(plan: SafeCashoutPlan, nowIso: string): SafeCashoutPlan {
  if (plan.probeStatus !== 'ONCHAIN_VERIFIED_AWAITING_CREDIT' || !plan.probeSignature) {
    throw new Error(
      `Cannot attest exchange credit while probeStatus is "${plan.probeStatus}". Verify on-chain finality first.`,
    );
  }
  return {
    ...plan,
    probeStatus: 'CREDIT_USER_ATTESTED',
    creditAttestedAt: nowIso,
    probeDetail: `User confirmed ${plan.probeAmount} ${plan.sellAsset} credited in ${plan.exchangeName} available balance; remainder unlocked.`,
    updatedAt: nowIso,
  };
}

/**
 * Any change to the destination address invalidates any prior probe verification and forces a fresh probe
 * with a brand-new reference keypair.
 */
export function updateDepositAddressAndResetProbe(
  plan: SafeCashoutPlan,
  nextDepositAddress: string,
  newProbeReference: string,
  newRemainderReference: string,
  nowIso: string,
): SafeCashoutPlan {
  const trimmed = nextDepositAddress.trim();
  if (trimmed === plan.depositAddress) {
    return plan;
  }
  if (newProbeReference === newRemainderReference) {
    throw new Error('New probeReference and remainderReference must be distinct.');
  }
  return {
    ...plan,
    depositAddress: trimmed,
    probeReference: newProbeReference,
    remainderReference: newRemainderReference,
    probeStatus: plan.probeAmount !== null ? 'PROBE_REQUIRED' : 'PROBE_INELIGIBLE',
    probeSignature: null,
    probeSlot: null,
    probeCheckedAt: null,
    creditAttestedAt: null,
    remainderSentSignature: null,
    probeDetail: 'Deposit address changed — previous test confirmation cleared. Run a fresh test deposit first.',
    updatedAt: nowIso,
  };
}
