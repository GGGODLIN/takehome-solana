import { z } from 'zod';
import type { RouteEvaluation, SafeCashoutPlan } from './types';

/**
 * Disjoint per-slot / per-flow authoritative key prefix:
 * - New writes use `takehome_plan_v5:<routeKey>::<inputAmountAtomic>::<probeReference>` so different
 *   flows on the same route/amount NEVER overwrite each other's slot records even under quota failures.
 * - Legacy unscoped `takehome_plan_v5:<routeKey>::<inputAmountAtomic>` is migrated read-only.
 */
export const PLAN_SLOT_KEY_PREFIX = 'takehome_plan_v5:';
/** Lightweight active-flow pointer per slot (`takehome_active_ref_v1:<routeKey>::<inputAmountAtomic>` -> probeReference). */
export const ACTIVE_FLOW_REF_KEY_PREFIX = 'takehome_active_ref_v1:';
/** Best-effort slot index used ONLY for minimal 2-method StorageLike mocks lacking `length`/`key(i)`. */
export const PLAN_SLOT_INDEX_KEY = 'takehome_plan_v5_index';
/** Read-only legacy v4 shared map key (migrated on read; never rewritten). */
export const STORAGE_MAP_KEY = 'takehome_safe_cashout_plans_v4';
export const LEGACY_V3_MAP_KEY = 'takehome_safe_cashout_plans_v3';
/** Read-only legacy blob tombstone key (new writes use disjoint per-flow keys). */
export const COMPLETED_FLOWS_STORAGE_KEY = 'takehome_completed_cashout_flows_v1';
/** Disjoint per-flow atomic tombstone prefix (`takehome_completed_flow_v1:<probeReference>` -> ISO timestamp). */
export const COMPLETED_FLOW_KEY_PREFIX = 'takehome_completed_flow_v1:';
/** Disjoint per-flow immutable completed plan receipt (`takehome_completed_plan_v1:<probeReference>` -> full completed SafeCashoutPlan JSON). */
export const COMPLETED_PLAN_KEY_PREFIX = 'takehome_completed_plan_v1:';
/**
 * Legacy single-plan keys in STRICT oldest -> newest priority order so newer v3 records
 * ALWAYS win over older v2 records when both exist for the same route and amount.
 */
export const LEGACY_STORAGE_KEYS_ASC = [
  'takehome_safe_cashout_plan_v2',
  'takehome_safe_cashout_plan_v3',
] as const;

export type CompletedFlowsMap = Record<string, string>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export const savedPlanV3Schema = z.object({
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

export const savedPlanV2Schema = savedPlanV3Schema.omit({
  inputAmountAtomic: true,
  swapAmountConfirmedByUser: true,
});

export type LegacySwapPlanRecord = z.infer<typeof savedPlanV2Schema>;

/**
 * Composite slot identifier anchoring every plan strictly to BOTH its route AND its exact input amount.
 */
export function buildPlanStorageKey(routeKey: string, inputAmountAtomic: string): string {
  return `${routeKey}::${inputAmountAtomic}`;
}

/**
 * Legacy unscoped v5 slot key (`takehome_plan_v5:<routeKey>::<inputAmountAtomic>`), read-only migrated.
 * When `probeReference` is supplied, builds the disjoint per-flow slot key
 * `takehome_plan_v5:<routeKey>::<inputAmountAtomic>::<probeReference>`.
 */
export function buildPlanSlotItemKey(routeKey: string, inputAmountAtomic: string, probeReference?: string): string {
  const base = `${PLAN_SLOT_KEY_PREFIX}${buildPlanStorageKey(routeKey, inputAmountAtomic)}`;
  return probeReference ? `${base}::${probeReference}` : base;
}

export function buildActiveFlowRefKey(routeKey: string, inputAmountAtomic: string): string {
  return `${ACTIVE_FLOW_REF_KEY_PREFIX}${buildPlanStorageKey(routeKey, inputAmountAtomic)}`;
}

/**
 * Per-flow immutable tombstone key keyed by cryptographic `probeReference` (256-bit Solana pubkey).
 */
export function buildCompletedFlowKey(probeReference: string): string {
  return `${COMPLETED_FLOW_KEY_PREFIX}${probeReference}`;
}

/**
 * Per-flow immutable completed plan receipt key, independent of mutable active slot keys.
 * Written ONLY by genuinely completed snapshots (`remainderCompletedAt !== null`).
 */
export function buildCompletedPlanKey(probeReference: string): string {
  return `${COMPLETED_PLAN_KEY_PREFIX}${probeReference}`;
}

/**
 * Checks whether a `SafeCashoutPlan` strictly matches the currently quoted route and input amount.
 */
export function doesPlanMatchQuote(
  plan: SafeCashoutPlan | null,
  route: Pick<RouteEvaluation, 'routeKey' | 'offRampId' | 'inputAsset' | 'sellAsset' | 'requiresSwap'>,
  inputAmountAtomic: string,
  estimatedSellAtomic: string,
): boolean {
  if (!plan) return false;
  if (
    plan.routeKey !== route.routeKey ||
    plan.offRampId !== route.offRampId ||
    plan.inputAsset !== route.inputAsset ||
    plan.sellAsset !== route.sellAsset ||
    plan.requiresSwap !== route.requiresSwap ||
    plan.inputAmountAtomic !== inputAmountAtomic
  ) {
    return false;
  }
  if (!plan.requiresSwap) {
    return plan.totalSellAmountAtomic === estimatedSellAtomic;
  }
  return true;
}

/**
 * Picks the earlier valid ISO timestamp; valid timestamps ALWAYS beat invalid/unparseable strings.
 */
function pickEarliestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid && bValid) {
    return aMs <= bMs ? a : b;
  }
  if (aValid) return a;
  if (bValid) return b;
  return a;
}

function hasVerifiedOnChainProof(plan: SafeCashoutPlan): boolean {
  return (
    plan.probeSignature !== null &&
    (plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' || plan.probeStatus === 'CREDIT_USER_ATTESTED')
  );
}

/**
 * Enriches a COMPLETED flow (`winner.remainderCompletedAt !== null || other.remainderCompletedAt !== null`)
 * across two snapshots of the SAME `probeReference`:
 * - Selects the entire `(probeSignature, probeSlot, probeCheckedAt, probeDetail)` tuple atomically from
 *   a verified-proof snapshot (preferring the one with the earlier valid `probeCheckedAt` if both have proofs),
 *   so failed RPC check timestamps/details can NEVER mix into a verified proof tuple.
 * - Retains the earliest valid `creditAttestedAt` and `remainderCompletedAt`.
 */
function enrichCompletedSameFlowPlan(winner: SafeCashoutPlan, other: SafeCashoutPlan): SafeCashoutPlan {
  const winProof = hasVerifiedOnChainProof(winner);
  const othProof = hasVerifiedOnChainProof(other);

  let proofSource: SafeCashoutPlan = winner;
  if (winProof && othProof) {
    const earliestCheck = pickEarliestIso(winner.probeCheckedAt, other.probeCheckedAt);
    proofSource = earliestCheck === other.probeCheckedAt && winner.probeCheckedAt !== other.probeCheckedAt ? other : winner;
  } else if (!winProof && othProof) {
    proofSource = other;
  }

  const remainderCompletedAt = pickEarliestIso(winner.remainderCompletedAt, other.remainderCompletedAt);
  // Prefer a real recorded creditAttestedAt that precedes completion over a synthesized completion-time fallback
  const creditAttestedAt = pickEarliestIso(winner.creditAttestedAt, other.creditAttestedAt) ?? remainderCompletedAt;
  const remainderSentSignature = winner.remainderSentSignature ?? other.remainderSentSignature;

  return {
    ...winner,
    probeStatus: 'CREDIT_USER_ATTESTED',
    probeSignature: proofSource.probeSignature,
    probeSlot: proofSource.probeSlot,
    probeCheckedAt: proofSource.probeCheckedAt,
    probeDetail: proofSource.probeDetail,
    creditAttestedAt,
    remainderSentSignature,
    remainderCompletedAt,
  };
}

/**
 * Chooses the safer, fresher candidate between two versions of a `(routeKey, inputAmountAtomic)` plan:
 * - Same flow (`probeReference` match) where AT LEAST ONE is completed: completed ALWAYS wins and
 *   verified audit fields are preserved atomically via `enrichCompletedSameFlowPlan`.
 * - Same flow where NEITHER is completed: newer `updatedAt` wins verbatim (so a newer fail-closed
 *   `AMBIGUOUS` / `MISMATCH` result strictly replaces an older `ONCHAIN_VERIFIED_AWAITING_CREDIT`!).
 * - Different flows: newer `updatedAt` wins (with `preferred` breaking ties).
 */
export function selectPreferredPlan(
  preferred: SafeCashoutPlan | null,
  fallback: SafeCashoutPlan | null,
): SafeCashoutPlan | null {
  if (!preferred) return fallback;
  if (!fallback) return preferred;

  const isSameFlow = preferred.probeReference === fallback.probeReference;
  const prefCompleted = preferred.remainderCompletedAt !== null;
  const fallCompleted = fallback.remainderCompletedAt !== null;

  if (isSameFlow && (prefCompleted || fallCompleted)) {
    if (prefCompleted && !fallCompleted) return enrichCompletedSameFlowPlan(preferred, fallback);
    if (fallCompleted && !prefCompleted) return enrichCompletedSameFlowPlan(fallback, preferred);
    const prefMs = Date.parse(preferred.updatedAt);
    const fallMs = Date.parse(fallback.updatedAt);
    if (Number.isFinite(prefMs) && Number.isFinite(fallMs) && fallMs > prefMs) {
      return enrichCompletedSameFlowPlan(fallback, preferred);
    }
    return enrichCompletedSameFlowPlan(preferred, fallback);
  }

  const prefMs = Date.parse(preferred.updatedAt);
  const fallMs = Date.parse(fallback.updatedAt);
  if (Number.isFinite(prefMs) && Number.isFinite(fallMs)) {
    return prefMs >= fallMs ? preferred : fallback;
  }
  return preferred;
}

/**
 * Records a completed flow strictly by its cryptographic `probeReference` (256-bit Ed25519 pubkey).
 */
export function recordCompletedFlow(
  tombstones: CompletedFlowsMap,
  plan: Pick<SafeCashoutPlan, 'probeReference' | 'remainderCompletedAt'>,
): void {
  if (plan.remainderCompletedAt === null || plan.probeReference.length === 0) return;
  const existing = tombstones[plan.probeReference] ?? null;
  const earliest = pickEarliestIso(existing, plan.remainderCompletedAt);
  if (earliest) {
    tombstones[plan.probeReference] = earliest;
  }
}

function readSinglePlanItem(storage: StorageLike, itemKey: string): SafeCashoutPlan | null {
  try {
    const raw = storage.getItem(itemKey);
    if (!raw) return null;
    const parsed = savedPlanV3Schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function readDirectFlowTombstone(storage: StorageLike, probeReference: string): string | null {
  try {
    const direct = storage.getItem(buildCompletedFlowKey(probeReference));
    if (direct && direct.length > 0) return direct;
  } catch {
    // Isolate storage read error
  }
  return null;
}

function readLegacyBlobTombstoneForRef(storage: StorageLike, probeReference: string): string | null {
  try {
    const raw = storage.getItem(COMPLETED_FLOWS_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const val = (parsed as Record<string, unknown>)[probeReference];
      if (typeof val === 'string' && val.length > 0 && !probeReference.startsWith('plan-')) {
        return val;
      }
    }
  } catch {
    // Isolate corrupt legacy tombstone blob
  }
  return null;
}

function isSuspiciousLegacyV3Swap(entry: SafeCashoutPlan): boolean {
  return entry.requiresSwap && entry.inputAmountAtomic === entry.totalSellAmountAtomic;
}

/**
 * Reads ONLY legacy records (v2, v3 single, v3 map, v4 map, and legacy unscoped v5 slot) belonging
 * to ONE specific `(routeKey, inputAmountAtomic)` slot — zero enumeration or cross-route reads!
 */
function readLegacySlotCandidates(
  storage: StorageLike,
  routeKey: string,
  inputAmountAtomic: string,
): { payable: SafeCashoutPlan[]; tombstones: CompletedFlowsMap } {
  const slotKey = buildPlanStorageKey(routeKey, inputAmountAtomic);
  const payable: SafeCashoutPlan[] = [];
  const tombstones: CompletedFlowsMap = {};

  for (const legacyKey of LEGACY_STORAGE_KEYS_ASC) {
    try {
      const legacyRaw = storage.getItem(legacyKey);
      if (!legacyRaw) continue;
      const legacyJson: unknown = JSON.parse(legacyRaw);
      const v3 = savedPlanV3Schema.safeParse(legacyJson);
      if (v3.success) {
        if (v3.data.routeKey === routeKey && v3.data.inputAmountAtomic === inputAmountAtomic) {
          recordCompletedFlow(tombstones, v3.data);
          if (!isSuspiciousLegacyV3Swap(v3.data)) {
            payable.push(v3.data);
          }
        }
        continue;
      }
      const v2 = savedPlanV2Schema.safeParse(legacyJson);
      if (v2.success && v2.data.routeKey === routeKey) {
        if (!v2.data.requiresSwap && v2.data.totalSellAmountAtomic === inputAmountAtomic) {
          recordCompletedFlow(tombstones, v2.data);
          payable.push({
            ...v2.data,
            inputAmountAtomic: v2.data.totalSellAmountAtomic,
            swapAmountConfirmedByUser: true,
          });
        } else if (v2.data.remainderCompletedAt !== null) {
          recordCompletedFlow(tombstones, v2.data);
        }
      }
    } catch {
      // Isolate corrupt legacy key
    }
  }

  for (const [mapKey, rejectSuspicious] of [
    [LEGACY_V3_MAP_KEY, true],
    [STORAGE_MAP_KEY, false],
  ] as const) {
    try {
      const rawMap = storage.getItem(mapKey);
      if (!rawMap) continue;
      const parsedObj: unknown = JSON.parse(rawMap);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        const entry = (parsedObj as Record<string, unknown>)[slotKey];
        if (entry !== undefined) {
          const parsed = savedPlanV3Schema.safeParse(entry);
          if (parsed.success) {
            recordCompletedFlow(tombstones, parsed.data);
            if (!rejectSuspicious || !isSuspiciousLegacyV3Swap(parsed.data)) {
              payable.push(parsed.data);
            }
          }
        }
      }
    } catch {
      // Isolate corrupt legacy map JSON
    }
  }

  // Also check legacy unscoped v5 slot key (`takehome_plan_v5:<routeKey>::<inputAmountAtomic>`)
  const legacyUnscopedV5 = readSinglePlanItem(storage, buildPlanSlotItemKey(routeKey, inputAmountAtomic));
  if (legacyUnscopedV5) {
    recordCompletedFlow(tombstones, legacyUnscopedV5);
    payable.push(legacyUnscopedV5);
  }

  return { payable, tombstones };
}

/**
 * Loads the immutable completed plan receipt (`takehome_completed_plan_v1:<probeReference>`),
 * reconciling its `remainderCompletedAt` with any earlier recorded per-flow tombstone so all
 * read entry points return the exact same completion timestamp.
 */
export function loadCompletedPlanByRef(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan | null {
  if (!storage || !probeReference) return null;
  const plan = readSinglePlanItem(storage, buildCompletedPlanKey(probeReference));
  if (!plan || plan.probeReference !== probeReference || plan.remainderCompletedAt === null) {
    return null;
  }
  let earliest: string | null = plan.remainderCompletedAt;
  earliest = pickEarliestIso(earliest, extraCompletedFlows?.[probeReference] ?? null);
  earliest = pickEarliestIso(earliest, readDirectFlowTombstone(storage, probeReference));
  earliest = pickEarliestIso(earliest, readLegacyBlobTombstoneForRef(storage, probeReference));
  if (earliest && earliest !== plan.remainderCompletedAt) {
    return {
      ...plan,
      creditAttestedAt: pickEarliestIso(plan.creditAttestedAt, earliest) ?? earliest,
      remainderCompletedAt: earliest,
    };
  }
  return plan;
}

/**
 * Reads the canonical earliest completion timestamp for ONE cryptographic `probeReference` in O(1)
 * without scanning other routes.
 */
export function getCompletedFlowTimestamp(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): string | null {
  if (!probeReference) return null;

  let earliest: string | null = extraCompletedFlows?.[probeReference] ?? null;

  if (!storage) return earliest;

  // 1. O(1) lookup on immutable completed plan receipt
  const immutableCompleted = readSinglePlanItem(storage, buildCompletedPlanKey(probeReference));
  if (immutableCompleted && immutableCompleted.probeReference === probeReference && immutableCompleted.remainderCompletedAt) {
    earliest = pickEarliestIso(earliest, immutableCompleted.remainderCompletedAt);
  }

  // 2. O(1) lookup on disjoint 24-byte tombstone key
  const direct = readDirectFlowTombstone(storage, probeReference);
  if (direct) {
    earliest = pickEarliestIso(earliest, direct);
  }

  // 3. Read-only legacy blob lookup for this exact probeReference
  const fromBlob = readLegacyBlobTombstoneForRef(storage, probeReference);
  if (fromBlob) {
    earliest = pickEarliestIso(earliest, fromBlob);
  }

  // 4. Optional single-slot check (ONLY touches hintSlot — checks both per-flow v5 and legacy slot entries)
  if (hintSlot) {
    const perFlowSlotPlan = readSinglePlanItem(
      storage,
      buildPlanSlotItemKey(hintSlot.routeKey, hintSlot.inputAmountAtomic, probeReference),
    );
    if (perFlowSlotPlan && perFlowSlotPlan.probeReference === probeReference && perFlowSlotPlan.remainderCompletedAt) {
      earliest = pickEarliestIso(earliest, perFlowSlotPlan.remainderCompletedAt);
    }
    const { tombstones } = readLegacySlotCandidates(storage, hintSlot.routeKey, hintSlot.inputAmountAtomic);
    if (tombstones[probeReference]) {
      earliest = pickEarliestIso(earliest, tombstones[probeReference]);
    }
  }

  return earliest;
}

/**
 * Enforces flow-level completion monotonicity using immutable completed plan receipts and
 * cryptographic `probeReference` tombstones, always converging to the canonical earliest completion timestamp.
 */
export function applyCompletedTombstone(
  plan: SafeCashoutPlan | null,
  tombstones: CompletedFlowsMap,
  storage?: StorageLike | null,
): SafeCashoutPlan | null {
  if (!plan) return null;

  const ref = plan.probeReference;
  let earliestCompletedAt: string | null = plan.remainderCompletedAt;
  earliestCompletedAt = pickEarliestIso(earliestCompletedAt, tombstones[ref] ?? null);

  let immutableCompleted: SafeCashoutPlan | null = null;
  if (storage) {
    immutableCompleted = loadCompletedPlanByRef(storage, ref, tombstones);
    if (immutableCompleted?.remainderCompletedAt) {
      earliestCompletedAt = pickEarliestIso(earliestCompletedAt, immutableCompleted.remainderCompletedAt);
    }
    earliestCompletedAt = pickEarliestIso(earliestCompletedAt, readDirectFlowTombstone(storage, ref));
    earliestCompletedAt = pickEarliestIso(earliestCompletedAt, readLegacyBlobTombstoneForRef(storage, ref));
    const perFlowSlot = readSinglePlanItem(
      storage,
      buildPlanSlotItemKey(plan.routeKey, plan.inputAmountAtomic, ref),
    );
    if (perFlowSlot && perFlowSlot.probeReference === ref && perFlowSlot.remainderCompletedAt) {
      earliestCompletedAt = pickEarliestIso(earliestCompletedAt, perFlowSlot.remainderCompletedAt);
      immutableCompleted = immutableCompleted
        ? enrichCompletedSameFlowPlan(immutableCompleted, perFlowSlot)
        : perFlowSlot;
    }
  }

  if (!earliestCompletedAt) return plan;

  if (immutableCompleted) {
    const enriched = enrichCompletedSameFlowPlan(immutableCompleted, plan);
    return {
      ...enriched,
      creditAttestedAt: pickEarliestIso(enriched.creditAttestedAt, earliestCompletedAt) ?? earliestCompletedAt,
      remainderCompletedAt: earliestCompletedAt,
    };
  }

  if (plan.remainderCompletedAt !== null && plan.remainderCompletedAt === earliestCompletedAt) {
    return plan;
  }

  const completedMs = Date.parse(earliestCompletedAt);
  const updatedMs = Date.parse(plan.updatedAt);
  const nextUpdatedAt =
    Number.isFinite(completedMs) && (!Number.isFinite(updatedMs) || completedMs > updatedMs)
      ? earliestCompletedAt
      : plan.updatedAt;

  return {
    ...plan,
    probeStatus: 'CREDIT_USER_ATTESTED',
    creditAttestedAt: pickEarliestIso(plan.creditAttestedAt, earliestCompletedAt) ?? earliestCompletedAt,
    remainderCompletedAt: earliestCompletedAt,
    updatedAt: nextUpdatedAt,
  };
}

function collectV5ItemKeysForFullScan(storage: StorageLike): Set<string> {
  const keys = new Set<string>();

  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (!k) continue;
        if (k.startsWith(PLAN_SLOT_KEY_PREFIX)) {
          keys.add(k);
        } else if (k.startsWith(ACTIVE_FLOW_REF_KEY_PREFIX)) {
          const slotKey = k.slice(ACTIVE_FLOW_REF_KEY_PREFIX.length);
          const ref = storage.getItem(k);
          if (slotKey && ref) {
            keys.add(`${PLAN_SLOT_KEY_PREFIX}${slotKey}::${ref}`);
          }
        }
      }
    }
  } catch {
    // Isolate storage enumeration errors
  }

  if (typeof storage.key !== 'function') {
    try {
      const rawIndex = storage.getItem(PLAN_SLOT_INDEX_KEY);
      if (rawIndex) {
        const parsed: unknown = JSON.parse(rawIndex);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (typeof entry === 'string' && entry.length > 0) {
              keys.add(entry.startsWith(PLAN_SLOT_KEY_PREFIX) ? entry : `${PLAN_SLOT_KEY_PREFIX}${entry}`);
            }
          }
        }
      }
    } catch {
      // Isolate corrupt slot index JSON
    }
  }

  return keys;
}

/**
 * Full-storage scan helper used ONLY by `loadPlansMapFromStorage` (never called by single-slot
 * `loadPlanForSlot` or `savePlanToStorage`).
 */
export function loadCompletedFlowsFromStorage(storage: StorageLike | null): CompletedFlowsMap {
  const tombstones: CompletedFlowsMap = {};
  if (!storage) return tombstones;

  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (!k) continue;
        if (k.startsWith(COMPLETED_FLOW_KEY_PREFIX)) {
          const probeRef = k.slice(COMPLETED_FLOW_KEY_PREFIX.length);
          const ts = storage.getItem(k);
          if (probeRef.length > 0 && ts && ts.length > 0) {
            const earliest = pickEarliestIso(tombstones[probeRef] ?? null, ts);
            if (earliest) tombstones[probeRef] = earliest;
          }
        } else if (k.startsWith(COMPLETED_PLAN_KEY_PREFIX)) {
          const plan = readSinglePlanItem(storage, k);
          if (plan) recordCompletedFlow(tombstones, plan);
        }
      }
    }
  } catch {
    // Isolate storage enumeration errors
  }

  try {
    const raw = storage.getItem(COMPLETED_FLOWS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [flowKey, ts] of Object.entries(parsed as Record<string, unknown>)) {
          if (flowKey.length > 0 && !flowKey.startsWith('plan-') && typeof ts === 'string' && ts.length > 0) {
            const earliest = pickEarliestIso(tombstones[flowKey] ?? null, ts);
            if (earliest) tombstones[flowKey] = earliest;
          }
        }
      }
    }
  } catch {
    // Isolate corrupt legacy tombstone JSON
  }

  for (const legacyKey of LEGACY_STORAGE_KEYS_ASC) {
    try {
      const raw = storage.getItem(legacyKey);
      if (!raw) continue;
      const json: unknown = JSON.parse(raw);
      const v3 = savedPlanV3Schema.safeParse(json);
      if (v3.success) {
        recordCompletedFlow(tombstones, v3.data);
        continue;
      }
      const v2 = savedPlanV2Schema.safeParse(json);
      if (v2.success) {
        recordCompletedFlow(tombstones, v2.data);
      }
    } catch {
      // Isolate corrupt legacy key
    }
  }

  for (const mapKey of [LEGACY_V3_MAP_KEY, STORAGE_MAP_KEY]) {
    try {
      const raw = storage.getItem(mapKey);
      if (!raw) continue;
      const parsedObj: unknown = JSON.parse(raw);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success) {
            recordCompletedFlow(tombstones, parsed.data);
          }
        }
      }
    } catch {
      // Isolate corrupt map JSON
    }
  }

  for (const itemKey of collectV5ItemKeysForFullScan(storage)) {
    const slotPlan = readSinglePlanItem(storage, itemKey);
    if (slotPlan) {
      recordCompletedFlow(tombstones, slotPlan);
    }
  }

  return tombstones;
}

/**
 * Persists independent immutable completion keys (`takehome_completed_flow_v1:<ref>` and
 * `takehome_completed_plan_v1:<ref>`).
 * Strictly write-once / monotonic-enrichment: if an existing receipt on disk already contains
 * verified proof fields and incoming adds nothing new, skips `setItem` completely so interleaved
 * stale writes can NEVER degrade audit fields!
 */
function persistIndependentCompletion(storage: StorageLike | null, plan: SafeCashoutPlan): boolean {
  if (!storage || !plan.probeReference || plan.remainderCompletedAt === null) return false;
  const flowKey = buildCompletedFlowKey(plan.probeReference);
  const planKey = buildCompletedPlanKey(plan.probeReference);

  let flowKeyDurable = false;
  try {
    const existingTs = storage.getItem(flowKey);
    const targetTs = pickEarliestIso(existingTs, plan.remainderCompletedAt) ?? plan.remainderCompletedAt;
    if (existingTs && existingTs === targetTs) {
      flowKeyDurable = true;
    } else {
      storage.setItem(flowKey, targetTs);
      const verified = storage.getItem(flowKey);
      flowKeyDurable = Boolean(verified && verified.length > 0);
    }
  } catch {
    flowKeyDurable = false;
  }

  const canWriteFullReceipt =
    hasVerifiedOnChainProof(plan) || plan.mode === 'simulated_walkthrough' || plan.probeAmountAtomic === null;

  let planKeyDurable = false;
  if (!canWriteFullReceipt) {
    // A proof-less real-mode snapshot (synthesized from a bare timestamp tombstone on a stale Step 2 tab)
    // MUST NEVER write to or overwrite `takehome_completed_plan_v1:<ref>`, preserving any concurrent full receipt!
    const checkExisting = readSinglePlanItem(storage, planKey);
    planKeyDurable = Boolean(checkExisting && checkExisting.remainderCompletedAt !== null);
    return flowKeyDurable || planKeyDurable;
  }

  try {
    const existingRaw = storage.getItem(planKey);
    let existingPlan: SafeCashoutPlan | null = null;
    if (existingRaw) {
      const parsed = savedPlanV3Schema.safeParse(JSON.parse(existingRaw));
      if (parsed.success && parsed.data.remainderCompletedAt !== null) {
        existingPlan = parsed.data;
      }
    }
    const mergedCompleted = existingPlan ? enrichCompletedSameFlowPlan(existingPlan, plan) : plan;
    const serialized = JSON.stringify(mergedCompleted);
    if (existingPlan && existingRaw === serialized) {
      planKeyDurable = true;
    } else {
      storage.setItem(planKey, serialized);
      const verifiedPlan = readSinglePlanItem(storage, planKey);
      planKeyDurable = Boolean(verifiedPlan && verifiedPlan.remainderCompletedAt !== null);
    }
  } catch {
    const checkExisting = readSinglePlanItem(storage, planKey);
    planKeyDurable = Boolean(checkExisting && checkExisting.remainderCompletedAt !== null);
  }

  return flowKeyDurable || planKeyDurable;
}

function registerV5ItemInFallbackIndex(storage: StorageLike, itemKey: string): void {
  if (typeof storage.key === 'function') return;
  try {
    const items = new Set<string>();
    const raw = storage.getItem(PLAN_SLOT_INDEX_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.length > 0) items.add(item);
        }
      }
    }
    if (items.has(itemKey)) return;
    items.add(itemKey);
    storage.setItem(PLAN_SLOT_INDEX_KEY, JSON.stringify(Array.from(items)));
  } catch {
    // Ignore storage quota / security errors
  }
}

function mergeIntoPlanMap(
  map: Record<string, SafeCashoutPlan>,
  incoming: SafeCashoutPlan,
  tombstones: CompletedFlowsMap,
  storage: StorageLike | null,
): void {
  const stampedIncoming = applyCompletedTombstone(incoming, tombstones, storage) ?? incoming;
  const key = buildPlanStorageKey(stampedIncoming.routeKey, stampedIncoming.inputAmountAtomic);
  const existing = applyCompletedTombstone(map[key] ?? null, tombstones, storage);
  map[key] = selectPreferredPlan(stampedIncoming, existing) ?? stampedIncoming;
}

/**
 * Loads all active payable plans across legacy tiers (v2 direct < v3 < v4 < legacy v5) and
 * authoritative per-flow v5 keys.
 */
export function loadPlansMapFromStorage(
  storage: StorageLike | null,
  extraCompletedFlows?: CompletedFlowsMap,
): Record<string, SafeCashoutPlan> {
  if (!storage) return {};
  const tombstones: CompletedFlowsMap = {
    ...loadCompletedFlowsFromStorage(storage),
    ...(extraCompletedFlows ?? {}),
  };
  const map: Record<string, SafeCashoutPlan> = {};

  for (const legacyKey of LEGACY_STORAGE_KEYS_ASC) {
    try {
      const legacyRaw = storage.getItem(legacyKey);
      if (!legacyRaw) continue;
      const legacyJson: unknown = JSON.parse(legacyRaw);
      const v3 = savedPlanV3Schema.safeParse(legacyJson);
      if (v3.success) {
        if (!isSuspiciousLegacyV3Swap(v3.data)) {
          mergeIntoPlanMap(map, v3.data, tombstones, storage);
        }
        continue;
      }
      const v2 = savedPlanV2Schema.safeParse(legacyJson);
      if (v2.success && !v2.data.requiresSwap) {
        const migrated: SafeCashoutPlan = {
          ...v2.data,
          inputAmountAtomic: v2.data.totalSellAmountAtomic,
          swapAmountConfirmedByUser: true,
        };
        mergeIntoPlanMap(map, migrated, tombstones, storage);
      }
    } catch {
      // Isolate corrupt legacy entry
    }
  }

  try {
    const rawV3Map = storage.getItem(LEGACY_V3_MAP_KEY);
    if (rawV3Map) {
      const parsedObj: unknown = JSON.parse(rawV3Map);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success && !isSuspiciousLegacyV3Swap(parsed.data)) {
            mergeIntoPlanMap(map, parsed.data, tombstones, storage);
          }
        }
      }
    }
  } catch {
    // Isolate corrupt legacy v3 map JSON
  }

  try {
    const rawMap = storage.getItem(STORAGE_MAP_KEY);
    if (rawMap) {
      const parsedObj: unknown = JSON.parse(rawMap);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success) {
            mergeIntoPlanMap(map, parsed.data, tombstones, storage);
          }
        }
      }
    }
  } catch {
    // Isolate corrupt legacy v4 map JSON
  }

  const v5ItemKeys = collectV5ItemKeysForFullScan(storage);
  for (const legacySlotKey of Object.keys(map)) {
    v5ItemKeys.add(`${PLAN_SLOT_KEY_PREFIX}${legacySlotKey}`);
    try {
      const activeRef = storage.getItem(`${ACTIVE_FLOW_REF_KEY_PREFIX}${legacySlotKey}`);
      if (activeRef) {
        v5ItemKeys.add(`${PLAN_SLOT_KEY_PREFIX}${legacySlotKey}::${activeRef}`);
      }
    } catch {
      // Ignore storage read error
    }
  }
  for (const itemKey of v5ItemKeys) {
    const slotPlan = readSinglePlanItem(storage, itemKey);
    if (slotPlan) {
      mergeIntoPlanMap(map, slotPlan, tombstones, storage);
    }
  }

  return map;
}

/**
 * Loads the authoritative plan for ONE `(routeKey, inputAmountAtomic)` slot in O(1) WITHOUT scanning,
 * enumerating, or reading ANY other route's keys.
 */
export function loadPlanForSlot(
  storage: StorageLike | null,
  routeKey: string,
  inputAmountAtomic: string,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan | null {
  if (!storage) return null;

  const { payable: candidates, tombstones } = readLegacySlotCandidates(storage, routeKey, inputAmountAtomic);
  if (extraCompletedFlows) {
    for (const [ref, ts] of Object.entries(extraCompletedFlows)) {
      const earliest = pickEarliestIso(tombstones[ref] ?? null, ts);
      if (earliest) tombstones[ref] = earliest;
    }
  }

  try {
    const activeRef = storage.getItem(buildActiveFlowRefKey(routeKey, inputAmountAtomic));
    if (activeRef && activeRef.length > 0) {
      const activePerFlow = readSinglePlanItem(
        storage,
        buildPlanSlotItemKey(routeKey, inputAmountAtomic, activeRef),
      );
      if (activePerFlow) {
        recordCompletedFlow(tombstones, activePerFlow);
        candidates.push(activePerFlow);
      }
    }
  } catch {
    // Isolate storage read error
  }

  // Also load any per-flow v5 records corresponding to known legacy candidates in this slot
  for (const cand of [...candidates]) {
    const perFlow = readSinglePlanItem(
      storage,
      buildPlanSlotItemKey(routeKey, inputAmountAtomic, cand.probeReference),
    );
    if (perFlow) {
      recordCompletedFlow(tombstones, perFlow);
      candidates.push(perFlow);
    }
  }

  let best: SafeCashoutPlan | null = null;
  for (const cand of candidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage);
    best = selectPreferredPlan(stamped, best);
  }
  return best;
}

/**
 * Surfaces any archived legacy v2 swap plan or quarantined suspicious v3 swap record (single key OR map)
 * for read-only reference, filtering `LEGACY_V3_MAP_KEY` strictly by `routeKey` prefix BEFORE schema
 * validation so other routes' legacy entries are NEVER validated or inspected.
 */
export function loadLegacySwapPlanForRoute(
  storage: StorageLike | null,
  routeKey: string,
): LegacySwapPlanRecord | null {
  if (!storage) return null;

  try {
    const legacyRaw = storage.getItem('takehome_safe_cashout_plan_v2');
    if (legacyRaw) {
      const legacyJson: unknown = JSON.parse(legacyRaw);
      if (!savedPlanV3Schema.safeParse(legacyJson).success) {
        const v2 = savedPlanV2Schema.safeParse(legacyJson);
        if (v2.success && v2.data.requiresSwap && v2.data.routeKey === routeKey) {
          return v2.data;
        }
      }
    }
  } catch {
    // Isolate corrupt v2 entry
  }

  try {
    const legacyV3Raw = storage.getItem('takehome_safe_cashout_plan_v3');
    if (legacyV3Raw) {
      const parsed = savedPlanV3Schema.safeParse(JSON.parse(legacyV3Raw));
      if (parsed.success && parsed.data.routeKey === routeKey && isSuspiciousLegacyV3Swap(parsed.data)) {
        return parsed.data;
      }
    }
  } catch {
    // Isolate corrupt v3 single entry
  }

  try {
    const rawV3Map = storage.getItem(LEGACY_V3_MAP_KEY);
    if (rawV3Map) {
      const parsedObj: unknown = JSON.parse(rawV3Map);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        const prefix = `${routeKey}::`;
        for (const [k, val] of Object.entries(parsedObj as Record<string, unknown>)) {
          if (k !== routeKey && !k.startsWith(prefix)) continue;
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success && parsed.data.routeKey === routeKey && isSuspiciousLegacyV3Swap(parsed.data)) {
            return parsed.data;
          }
        }
      }
    }
  } catch {
    // Isolate corrupt legacy v3 map
  }

  return null;
}

/**
 * Persists `plan` into its OWN disjoint per-flow slot key
 * (`takehome_plan_v5:<routeKey>::<inputAmountAtomic>::<probeReference>`), updates the slot's
 * active-flow pointer (`takehome_active_ref_v1:<routeKey>::<inputAmountAtomic>`), and (ONLY when
 * `plan` is genuinely completed!) writes write-once / monotonic-enrichment completion keys.
 *
 * Key properties:
 * 1. Different flows on the same `(routeKey, inputAmountAtomic)` slot write to completely disjoint
 *    keys, so Flow B can NEVER overwrite Flow A's completed record even under arbitrary write
 *    interleavings and quota errors.
 * 2. Uncompleted snapshots NEVER write to `takehome_completed_plan_v1:<ref>` or `takehome_completed_flow_v1:<ref>`,
 *    and skip overwriting their own per-flow slot key if disk already holds a completed copy.
 * 3. Every legacy completed candidate in the slot is checked individually (not after `updatedAt` masking)
 *    and must have a durable independent completion key before the slot's active pointer switches to a different flow.
 */
export function savePlanToStorage(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan {
  const perFlowItemKey = buildPlanSlotItemKey(plan.routeKey, plan.inputAmountAtomic, plan.probeReference);
  const activeRefKey = buildActiveFlowRefKey(plan.routeKey, plan.inputAmountAtomic);
  const tombstones: CompletedFlowsMap = { ...(extraCompletedFlows ?? {}) };

  if (!storage) {
    return applyCompletedTombstone(plan, tombstones, null) ?? plan;
  }

  // 1. Read ONLY this slot's legacy candidates + current active flow (zero cross-route reads!)
  const { payable: slotCandidates, tombstones: legacyTombstones } = readLegacySlotCandidates(
    storage,
    plan.routeKey,
    plan.inputAmountAtomic,
  );
  for (const [ref, ts] of Object.entries(legacyTombstones)) {
    const earliest = pickEarliestIso(tombstones[ref] ?? null, ts);
    if (earliest) tombstones[ref] = earliest;
  }

  try {
    const currentActiveRef = storage.getItem(activeRefKey);
    if (currentActiveRef && currentActiveRef.length > 0 && currentActiveRef !== plan.probeReference) {
      const currentActivePlan = readSinglePlanItem(
        storage,
        buildPlanSlotItemKey(plan.routeKey, plan.inputAmountAtomic, currentActiveRef),
      );
      if (currentActivePlan) {
        recordCompletedFlow(tombstones, currentActivePlan);
        slotCandidates.push(currentActivePlan);
      }
    }
  } catch {
    // Isolate storage read error
  }

  // 2. Read THIS flow's own existing per-flow record right before merging
  const existingOwnPerFlow = readSinglePlanItem(storage, perFlowItemKey);
  if (existingOwnPerFlow) {
    recordCompletedFlow(tombstones, existingOwnPerFlow);
  }
  const sameFlowLegacy = slotCandidates.filter((c) => c.probeReference === plan.probeReference);
  let sameFlowDisk: SafeCashoutPlan | null = existingOwnPerFlow;
  for (const cand of sameFlowLegacy) {
    sameFlowDisk = selectPreferredPlan(sameFlowDisk, cand);
  }

  const preMergedOwn = sameFlowDisk ? selectPreferredPlan(plan, sameFlowDisk) ?? plan : plan;
  const effectivePlan = applyCompletedTombstone(preMergedOwn, tombstones, storage) ?? preMergedOwn;

  // 3. ONLY genuinely completed flows (`plan.remainderCompletedAt !== null`) write to independent completion keys
  if (plan.remainderCompletedAt !== null && effectivePlan.remainderCompletedAt !== null) {
    recordCompletedFlow(tombstones, effectivePlan);
    persistIndependentCompletion(storage, effectivePlan);
  }

  // 4. Write to THIS flow's own disjoint per-flow key (never overwriting an already-completed own record with an uncompleted one)
  const latestOwnBeforeWrite = readSinglePlanItem(storage, perFlowItemKey);
  const finalOwnPlan = selectPreferredPlan(effectivePlan, latestOwnBeforeWrite) ?? effectivePlan;
  const skipUncompletedWriteOverCompleted = Boolean(
    plan.remainderCompletedAt === null && latestOwnBeforeWrite && latestOwnBeforeWrite.remainderCompletedAt !== null,
  );

  if (!skipUncompletedWriteOverCompleted) {
    try {
      storage.setItem(perFlowItemKey, JSON.stringify(finalOwnPlan));
      registerV5ItemInFallbackIndex(storage, perFlowItemKey);
    } catch {
      // Ignore storage quota / security errors
    }
  }

  // 5. Check EVERY completed candidate from a different flow in this slot individually (no updatedAt masking!):
  //    ensure each has a durable completion record (independent key OR its own disjoint per-flow key) before advancing activeRefKey!
  for (const cand of slotCandidates) {
    const stampedCand = applyCompletedTombstone(cand, tombstones, storage) ?? cand;
    if (stampedCand.remainderCompletedAt !== null && stampedCand.probeReference !== finalOwnPlan.probeReference) {
      const independentOk = persistIndependentCompletion(storage, stampedCand);
      const ownPerFlowCopy = readSinglePlanItem(
        storage,
        buildPlanSlotItemKey(plan.routeKey, plan.inputAmountAtomic, stampedCand.probeReference),
      );
      const perFlowDurable = Boolean(ownPerFlowCopy && ownPerFlowCopy.remainderCompletedAt !== null);
      if (!independentOk && !perFlowDurable) {
        return finalOwnPlan;
      }
    }
  }

  // 6. Advance active-flow pointer ONLY if finalOwnPlan beats the current best slot candidate
  let bestSlotPlan: SafeCashoutPlan | null = finalOwnPlan;
  for (const cand of slotCandidates) {
    const stampedCand = applyCompletedTombstone(cand, tombstones, storage) ?? cand;
    bestSlotPlan = selectPreferredPlan(bestSlotPlan, stampedCand);
  }
  if (bestSlotPlan && bestSlotPlan.probeReference === finalOwnPlan.probeReference) {
    try {
      storage.setItem(activeRefKey, finalOwnPlan.probeReference);
    } catch {
      // Ignore storage quota / security errors
    }
  }

  return finalOwnPlan;
}
