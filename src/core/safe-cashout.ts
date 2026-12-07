import { CASHOUT_ASSETS } from './offramp-registry';
import { formatAtomicToDecimal, parseDecimalToAtomic } from './solana-pay';
import type { OffRampRouteDef, ProbeVerificationStatus, RouteEvaluation, SafeCashoutPlan } from './types';

export interface SafeProbeCalculation {
  eligible: boolean;
  totalAtomic: string | null;
  probeAmountAtomic: string | null;
  probeAmount: number | null;
  remainderAmountAtomic: string | null;
  remainderAmount: number | null;
  reason: string;
}

/**
 * Computes a safe probe deposit amount in exact atomic `bigint` units, respecting the exchange's
 * verified minimum deposit. Guarantees `probeAtomic + remainderAtomic === totalAtomic` with zero
 * floating-point over-commitment.
 */
export function computeSafeProbeAmount(
  routeDef: OffRampRouteDef,
  totalSellAmount: number | string,
): SafeProbeCalculation {
  const assetMeta = CASHOUT_ASSETS[routeDef.sellAsset];

  if (routeDef.solanaDepositSupport !== 'supported') {
    return {
      eligible: false,
      totalAtomic: null,
      probeAmountAtomic: null,
      probeAmount: null,
      remainderAmountAtomic: null,
      remainderAmount: null,
      reason: `Direct Solana deposit is not verified for ${routeDef.exchangeName} ${routeDef.sellAsset}.`,
    };
  }
  if (
    routeDef.minimumDepositAsset === null ||
    !Number.isFinite(routeDef.minimumDepositAsset) ||
    routeDef.minimumDepositAsset <= 0
  ) {
    return {
      eligible: false,
      totalAtomic: null,
      probeAmountAtomic: null,
      probeAmount: null,
      remainderAmountAtomic: null,
      remainderAmount: null,
      reason: `Minimum deposit for ${routeDef.exchangeName} ${routeDef.sellAsset} is not verified; check the exchange deposit page first.`,
    };
  }

  const totalAtomic = parseDecimalToAtomic(totalSellAmount, assetMeta.decimals);
  if (totalAtomic === null) {
    return {
      eligible: false,
      totalAtomic: null,
      probeAmountAtomic: null,
      probeAmount: null,
      remainderAmountAtomic: null,
      remainderAmount: null,
      reason: `Invalid cashout amount for ${routeDef.sellAsset} (must be positive and within ${assetMeta.decimals} decimals).`,
    };
  }

  const minDepositAtomic = parseDecimalToAtomic(routeDef.minimumDepositAsset, assetMeta.decimals);
  const defaultSmallProbeAtomic = parseDecimalToAtomic(
    routeDef.sellAsset === 'SOL' ? '0.02' : '1',
    assetMeta.decimals,
  );
  if (minDepositAtomic === null || defaultSmallProbeAtomic === null) {
    return {
      eligible: false,
      totalAtomic: totalAtomic.toString(),
      probeAmountAtomic: null,
      probeAmount: null,
      remainderAmountAtomic: null,
      remainderAmount: null,
      reason: 'Could not compute atomic minimum deposit.',
    };
  }

  const probeAtomic = minDepositAtomic > defaultSmallProbeAtomic ? minDepositAtomic : defaultSmallProbeAtomic;
  const remainderAtomic = totalAtomic - probeAtomic;
  const probeStr = formatAtomicToDecimal(probeAtomic, assetMeta.decimals);
  const totalStr = formatAtomicToDecimal(totalAtomic, assetMeta.decimals);

  if (remainderAtomic <= 0n) {
    return {
      eligible: false,
      totalAtomic: totalAtomic.toString(),
      probeAmountAtomic: null,
      probeAmount: null,
      remainderAmountAtomic: null,
      remainderAmount: null,
      reason: `Total amount (${totalStr} ${routeDef.sellAsset}) is not larger than the required ${probeStr} ${routeDef.sellAsset} test deposit; send as a single carefully verified transfer instead of splitting.`,
    };
  }

  if (remainderAtomic < minDepositAtomic) {
    const remStr = formatAtomicToDecimal(remainderAtomic, assetMeta.decimals);
    return {
      eligible: false,
      totalAtomic: totalAtomic.toString(),
      probeAmountAtomic: null,
      probeAmount: null,
      remainderAmountAtomic: null,
      remainderAmount: null,
      reason: `After sending the ${probeStr} ${routeDef.sellAsset} test deposit, the remaining ${remStr} ${routeDef.sellAsset} would fall below ${routeDef.exchangeName}'s minimum deposit (${routeDef.minimumDepositAsset} ${routeDef.sellAsset}).`,
    };
  }

  const remStr = formatAtomicToDecimal(remainderAtomic, assetMeta.decimals);
  return {
    eligible: true,
    totalAtomic: totalAtomic.toString(),
    probeAmountAtomic: probeAtomic.toString(),
    probeAmount: Number(probeStr),
    remainderAmountAtomic: remainderAtomic.toString(),
    remainderAmount: Number(remStr),
    reason: `Test deposit of ${probeStr} ${routeDef.sellAsset} meets ${routeDef.exchangeName}'s ${routeDef.minimumDepositAsset} ${routeDef.sellAsset} minimum and leaves ${remStr} ${routeDef.sellAsset} for the remainder.`,
  };
}

export function createSafeCashoutPlan(params: {
  planId: string;
  mode: 'real' | 'simulated_walkthrough';
  route: RouteEvaluation;
  inputAmount?: number | string;
  swapAmountConfirmedByUser?: boolean;
  totalSellAmount: number | string;
  depositAddress: string;
  probeReference: string;
  remainderReference: string;
  nowIso: string;
}): SafeCashoutPlan {
  if (params.probeReference === params.remainderReference) {
    throw new Error('probeReference and remainderReference must be distinct.');
  }
  const inputMeta = CASHOUT_ASSETS[params.route.inputAsset];
  const assetMeta = CASHOUT_ASSETS[params.route.sellAsset];
  const probeCalc = computeSafeProbeAmount(params.route.routeDef, params.totalSellAmount);
  const totalAtomic =
    probeCalc.totalAtomic ?? parseDecimalToAtomic(params.totalSellAmount, assetMeta.decimals)?.toString() ?? '0';
  const totalHuman =
    totalAtomic !== '0' ? Number(formatAtomicToDecimal(BigInt(totalAtomic), assetMeta.decimals)) : 0;
  const inputAtomic =
    params.inputAmount !== undefined
      ? parseDecimalToAtomic(params.inputAmount, inputMeta.decimals)?.toString() ?? totalAtomic
      : totalAtomic;

  return {
    schemaVersion: '1.0.0',
    planId: params.planId,
    mode: params.mode,
    routeKey: params.route.routeKey,
    offRampId: params.route.offRampId,
    exchangeName: params.route.exchangeName,
    fiat: params.route.fiat,
    inputAsset: params.route.inputAsset,
    sellAsset: params.route.sellAsset,
    requiresSwap: params.route.requiresSwap,
    inputAmountAtomic: inputAtomic,
    swapAmountConfirmedByUser: params.swapAmountConfirmedByUser ?? !params.route.requiresSwap,
    totalSellAmountAtomic: totalAtomic,
    totalSellAmount: totalHuman,
    probeAmountAtomic: probeCalc.probeAmountAtomic,
    probeAmount: probeCalc.probeAmount,
    remainderAmountAtomic: probeCalc.remainderAmountAtomic,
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
    remainderCompletedAt: null,
    updatedAt: params.nowIso,
  };
}

export function isRemainderUnlocked(plan: SafeCashoutPlan): boolean {
  return (
    plan.swapCompleted &&
    plan.probeStatus === 'CREDIT_USER_ATTESTED' &&
    plan.creditAttestedAt !== null &&
    plan.probeSignature !== null &&
    plan.remainderAmountAtomic !== null &&
    BigInt(plan.remainderAmountAtomic) > 0n &&
    plan.remainderCompletedAt === null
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
  if (
    (result.status === 'RPC_UNAVAILABLE' || result.status === 'PENDING') &&
    plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' &&
    plan.probeSignature !== null
  ) {
    // Do not overwrite an already-finalized single-match verification with transient RPC timeout metadata
    return plan;
  }
  const verified = result.status === 'ONCHAIN_VERIFIED_AWAITING_CREDIT';
  return {
    ...plan,
    probeStatus: result.status,
    probeSignature: verified ? result.signature : null,
    probeSlot: verified ? result.slot : null,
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
 * Marks the remainder transfer / bank withdrawal checklist completed so reloading the page
 * does not re-expose the already-paid remainder QR code.
 */
export function markRemainderCompleted(
  plan: SafeCashoutPlan,
  signature: string | null,
  nowIso: string,
): SafeCashoutPlan {
  if (!isRemainderUnlocked(plan)) {
    throw new Error('Cannot complete remainder before Step 2 exchange credit attestation.');
  }
  return {
    ...plan,
    remainderSentSignature: signature,
    remainderCompletedAt: nowIso,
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
  newPlanId?: string,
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
    planId: newPlanId ?? plan.planId,
    depositAddress: trimmed,
    probeReference: newProbeReference,
    remainderReference: newRemainderReference,
    probeStatus: plan.probeAmountAtomic !== null ? 'PROBE_REQUIRED' : 'PROBE_INELIGIBLE',
    probeSignature: null,
    probeSlot: null,
    probeCheckedAt: null,
    creditAttestedAt: null,
    remainderSentSignature: null,
    remainderCompletedAt: null,
    probeDetail: 'Deposit address changed — previous test confirmation cleared. Run a fresh test deposit first.',
    updatedAt: nowIso,
  };
}
