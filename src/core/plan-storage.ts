import { z } from 'zod';
import type { RouteEvaluation, SafeCashoutPlan } from './types';

/** Disjoint per-slot authoritative key prefix (`takehome_plan_v5:<routeKey>::<inputAmountAtomic>` -> SafeCashoutPlan JSON). */
export const PLAN_SLOT_KEY_PREFIX = 'takehome_plan_v5:';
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
 * Disjoint per-slot localStorage key so concurrent writes on different routes or amounts
 * NEVER touch each other's keys.
 */
export function buildPlanSlotItemKey(routeKey: string, inputAmountAtomic: string): string {
  return `${PLAN_SLOT_KEY_PREFIX}${buildPlanStorageKey(routeKey, inputAmountAtomic)}`;
}

/**
 * Per-flow immutable tombstone key keyed by cryptographic `probeReference` (256-bit Solana pubkey).
 */
export function buildCompletedFlowKey(probeReference: string): string {
  return `${COMPLETED_FLOW_KEY_PREFIX}${probeReference}`;
}

/**
 * Per-flow immutable completed plan receipt key, independent of the mutable active slot key.
 * Never written by uncompleted plans or unrelated flows.
 */
export function buildCompletedPlanKey(probeReference: string): string {
  return `${COMPLETED_PLAN_KEY_PREFIX}${probeReference}`;
}

/**
 * Checks whether a `SafeCashoutPlan` strictly matches the currently quoted route and input amount.
 * Used both for restore and for the render-time payment gate.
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

function pickEarliestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    return aMs <= bMs ? a : b;
  }
  return a;
}

/**
 * Preserves verified on-chain audit fields atomically when merging two snapshots of the SAME
 * cryptographic flow (`probeReference` match):
 * - `(probeSignature, probeSlot, probeCheckedAt, probeDetail)` move together as ONE proof tuple
 *   so a stale tab's later `RPC_UNAVAILABLE` check time NEVER overwrites the verified probe's timestamp.
 * - `creditAttestedAt` and `remainderCompletedAt` retain the earliest recorded valid timestamp so a
 *   synthesized tombstone fallback timestamp NEVER overwrites the real earlier attestation time.
 */
function enrichSameFlowPlan(winner: SafeCashoutPlan, other: SafeCashoutPlan): SafeCashoutPlan {
  const proofSource =
    winner.probeSignature !== null
      ? winner
      : other.probeSignature !== null
        ? other
        : winner;
  const sameProofSig =
    winner.probeSignature !== null &&
    other.probeSignature !== null &&
    winner.probeSignature === other.probeSignature;

  const probeSignature = proofSource.probeSignature;
  const probeSlot =
    proofSource.probeSlot ?? (sameProofSig ? (proofSource === winner ? other.probeSlot : winner.probeSlot) : null);
  const probeCheckedAt =
    proofSource.probeCheckedAt ??
    (sameProofSig ? (proofSource === winner ? other.probeCheckedAt : winner.probeCheckedAt) : null);
  const probeDetail = proofSource.probeDetail;

  const creditAttestedAt = pickEarliestIso(winner.creditAttestedAt, other.creditAttestedAt);
  const remainderCompletedAt = pickEarliestIso(winner.remainderCompletedAt, other.remainderCompletedAt);
  const remainderSentSignature = winner.remainderSentSignature ?? other.remainderSentSignature;

  const probeStatus =
    remainderCompletedAt !== null ||
    winner.probeStatus === 'CREDIT_USER_ATTESTED' ||
    other.probeStatus === 'CREDIT_USER_ATTESTED'
      ? 'CREDIT_USER_ATTESTED'
      : winner.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' ||
          other.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT'
        ? 'ONCHAIN_VERIFIED_AWAITING_CREDIT'
        : winner.probeStatus;

  return {
    ...winner,
    probeStatus,
    probeSignature,
    probeSlot,
    probeCheckedAt,
    probeDetail,
    creditAttestedAt,
    remainderSentSignature,
    remainderCompletedAt,
  };
}

/**
 * Chooses the safer, fresher candidate between two versions of a `(routeKey, inputAmountAtomic)` plan:
 * - For the SAME cryptographic payment flow (`probeReference` match), a completed plan
 *   (`remainderCompletedAt !== null`) NEVER regresses to unlocked, and verified on-chain proof tuples
 *   and earliest attestation/completion timestamps are preserved atomically.
 * - For DIFFERENT explicitly started payment flows, the newer `updatedAt` wins (with `preferred` breaking ties).
 */
export function selectPreferredPlan(
  preferred: SafeCashoutPlan | null,
  fallback: SafeCashoutPlan | null,
): SafeCashoutPlan | null {
  if (!preferred) return fallback;
  if (!fallback) return preferred;

  const isSameFlow = preferred.probeReference === fallback.probeReference;

  if (isSameFlow) {
    const prefCompleted = preferred.remainderCompletedAt !== null;
    const fallCompleted = fallback.remainderCompletedAt !== null;
    if (prefCompleted && !fallCompleted) return enrichSameFlowPlan(preferred, fallback);
    if (fallCompleted && !prefCompleted) return enrichSameFlowPlan(fallback, preferred);
  }

  const prefMs = Date.parse(preferred.updatedAt);
  const fallMs = Date.parse(fallback.updatedAt);
  let winner = preferred;
  let other = fallback;
  if (Number.isFinite(prefMs) && Number.isFinite(fallMs) && fallMs > prefMs) {
    winner = fallback;
    other = preferred;
  }

  return isSameFlow ? enrichSameFlowPlan(winner, other) : winner;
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

/**
 * Legacy v3 stores (`takehome_safe_cashout_plan_v3` / `takehome_safe_cashout_plans_v3`) could hold
 * swap entries migrated by an older build that copied `totalSellAmountAtomic` into `inputAmountAtomic`.
 */
function isSuspiciousLegacyV3Swap(entry: SafeCashoutPlan): boolean {
  return entry.requiresSwap && entry.inputAmountAtomic === entry.totalSellAmountAtomic;
}

/**
 * Reads ONLY legacy records (v2, v3 single, v3 map, v4 map) belonging to ONE specific `(routeKey, inputAmountAtomic)`
 * slot — NEVER enumerates or reads any other route's v5 slot!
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
        const parsed = savedPlanV3Schema.safeParse(entry);
        if (parsed.success) {
          recordCompletedFlow(tombstones, parsed.data);
          if (!rejectSuspicious || !isSuspiciousLegacyV3Swap(parsed.data)) {
            payable.push(parsed.data);
          }
        }
      }
    } catch {
      // Isolate corrupt legacy map JSON
    }
  }

  return { payable, tombstones };
}

/**
 * Loads the immutable completed plan receipt (`takehome_completed_plan_v1:<probeReference>`) if present.
 */
export function loadCompletedPlanByRef(storage: StorageLike | null, probeReference: string): SafeCashoutPlan | null {
  if (!storage || !probeReference) return null;
  const plan = readSinglePlanItem(storage, buildCompletedPlanKey(probeReference));
  if (plan && plan.probeReference === probeReference && plan.remainderCompletedAt !== null) {
    return plan;
  }
  return null;
}

/**
 * Reads the completion timestamp for ONE cryptographic `probeReference` in O(1) without scanning other routes.
 * Checks memory tombstones, `takehome_completed_plan_v1:<ref>`, `takehome_completed_flow_v1:<ref>`,
 * legacy blob entry, and (when `hintSlot` is provided) ONLY that slot's v5 and legacy entries.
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
  const immutableCompleted = loadCompletedPlanByRef(storage, probeReference);
  if (immutableCompleted?.remainderCompletedAt) {
    earliest = pickEarliestIso(earliest, immutableCompleted.remainderCompletedAt);
  }

  // 2. O(1) lookup on disjoint 24-byte tombstone key
  try {
    const direct = storage.getItem(buildCompletedFlowKey(probeReference));
    if (direct && direct.length > 0) {
      earliest = pickEarliestIso(earliest, direct);
    }
  } catch {
    // Isolate storage read error
  }

  // 3. Read-only legacy blob lookup for this exact probeReference
  const fromBlob = readLegacyBlobTombstoneForRef(storage, probeReference);
  if (fromBlob) {
    earliest = pickEarliestIso(earliest, fromBlob);
  }

  // 4. Optional single-slot check (ONLY touches hintSlot — zero cross-route reads!)
  if (hintSlot) {
    const slotPlan = readSinglePlanItem(storage, buildPlanSlotItemKey(hintSlot.routeKey, hintSlot.inputAmountAtomic));
    if (slotPlan && slotPlan.probeReference === probeReference && slotPlan.remainderCompletedAt !== null) {
      earliest = pickEarliestIso(earliest, slotPlan.remainderCompletedAt);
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
 * cryptographic `probeReference` tombstones.
 * When an immutable completed receipt exists on disk, its verified proof tuple and real
 * `creditAttestedAt` are preserved instead of synthesizing fallback timestamps.
 */
export function applyCompletedTombstone(
  plan: SafeCashoutPlan | null,
  tombstones: CompletedFlowsMap,
  storage?: StorageLike | null,
): SafeCashoutPlan | null {
  if (!plan) return null;

  // Prefer immutable completed plan receipt for this exact probeReference if available on disk
  const immutableCompleted = storage ? loadCompletedPlanByRef(storage, plan.probeReference) : null;
  if (immutableCompleted) {
    return enrichSameFlowPlan(immutableCompleted, plan);
  }

  if (plan.remainderCompletedAt !== null) return plan;

  let completedAt: string | null = tombstones[plan.probeReference] ?? null;
  if (storage) {
    try {
      const direct = storage.getItem(buildCompletedFlowKey(plan.probeReference));
      if (direct && direct.length > 0) {
        completedAt = pickEarliestIso(completedAt, direct);
      }
    } catch {
      // Isolate storage read error
    }
    const fromBlob = readLegacyBlobTombstoneForRef(storage, plan.probeReference);
    if (fromBlob) {
      completedAt = pickEarliestIso(completedAt, fromBlob);
    }
  }
  if (!completedAt) return plan;

  const completedMs = Date.parse(completedAt);
  const updatedMs = Date.parse(plan.updatedAt);
  const nextUpdatedAt =
    Number.isFinite(completedMs) && (!Number.isFinite(updatedMs) || completedMs > updatedMs)
      ? completedAt
      : plan.updatedAt;

  return {
    ...plan,
    probeStatus: 'CREDIT_USER_ATTESTED',
    creditAttestedAt: plan.creditAttestedAt ?? completedAt,
    remainderCompletedAt: completedAt,
    updatedAt: nextUpdatedAt,
  };
}

function collectV5SlotItemKeys(storage: StorageLike): Set<string> {
  const keys = new Set<string>();

  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(PLAN_SLOT_KEY_PREFIX)) {
          keys.add(k);
        }
      }
    }
  } catch {
    // Isolate storage enumeration errors
  }

  // Fallback slot index ONLY when storage cannot enumerate its own keys
  if (typeof storage.key !== 'function') {
    try {
      const rawIndex = storage.getItem(PLAN_SLOT_INDEX_KEY);
      if (rawIndex) {
        const parsed: unknown = JSON.parse(rawIndex);
        if (Array.isArray(parsed)) {
          for (const slot of parsed) {
            if (typeof slot === 'string' && slot.length > 0) {
              keys.add(`${PLAN_SLOT_KEY_PREFIX}${slot}`);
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
 * `loadPlanForSlot` or `savePlanToStorage`, so single-slot operations never scan other routes).
 */
export function loadCompletedFlowsFromStorage(storage: StorageLike | null): CompletedFlowsMap {
  const tombstones: CompletedFlowsMap = {};
  if (!storage) return tombstones;

  // 0. Enumerate disjoint per-flow keys and immutable completed plan receipts on real Storage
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

  // 1. Read-only legacy blob tombstone store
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

  // 2. Scan legacy single keys (v2 & v3)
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

  // 3. Scan legacy v3 map and legacy v4 map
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

  // 4. Scan authoritative v5 per-slot keys
  for (const itemKey of collectV5SlotItemKeys(storage)) {
    const slotPlan = readSinglePlanItem(storage, itemKey);
    if (slotPlan) {
      recordCompletedFlow(tombstones, slotPlan);
    }
  }

  return tombstones;
}

/**
 * Persists a completed flow independently of the mutable active slot key:
 * 1. Writes the 24-byte tombstone `takehome_completed_flow_v1:<probeReference>`
 * 2. Writes the full immutable completed plan receipt `takehome_completed_plan_v1:<probeReference>`
 * Returns `true` if AT LEAST ONE independent immutable completion key is verified readable on disk!
 */
function persistIndependentCompletion(storage: StorageLike | null, plan: SafeCashoutPlan): boolean {
  if (!storage || !plan.probeReference || plan.remainderCompletedAt === null) return false;
  const completedAt = plan.remainderCompletedAt;
  const flowKey = buildCompletedFlowKey(plan.probeReference);
  const planKey = buildCompletedPlanKey(plan.probeReference);

  let flowKeyDurable = false;
  try {
    const existing = storage.getItem(flowKey);
    if (existing && existing.length > 0) {
      flowKeyDurable = true;
    } else {
      storage.setItem(flowKey, completedAt);
      const verified = storage.getItem(flowKey);
      flowKeyDurable = Boolean(verified && verified.length > 0);
    }
  } catch {
    flowKeyDurable = false;
  }

  let planKeyDurable = false;
  try {
    const existingPlan = readSinglePlanItem(storage, planKey);
    const mergedCompleted = existingPlan ? enrichSameFlowPlan(existingPlan, plan) : plan;
    storage.setItem(planKey, JSON.stringify(mergedCompleted));
    const verifiedPlan = readSinglePlanItem(storage, planKey);
    planKeyDurable = Boolean(verifiedPlan && verifiedPlan.remainderCompletedAt !== null);
  } catch {
    planKeyDurable = false;
  }

  return flowKeyDurable || planKeyDurable;
}

function registerV5SlotInIndex(storage: StorageLike, slotKey: string): void {
  // Never touch a shared index key on real Web Storage (which natively supports storage.length / storage.key)
  if (typeof storage.key === 'function') return;
  try {
    const slots = new Set<string>();
    const raw = storage.getItem(PLAN_SLOT_INDEX_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.length > 0) slots.add(item);
        }
      }
    }
    if (slots.has(slotKey)) return;
    slots.add(slotKey);
    storage.setItem(PLAN_SLOT_INDEX_KEY, JSON.stringify(Array.from(slots)));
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
 * Loads all active payable plans across legacy tiers (v2 direct < v3 < v4) and authoritative v5 per-slot keys.
 * For single-route restore in the UI, prefer `loadPlanForSlot` which touches ONLY the target route's keys.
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

  const v5ItemKeys = collectV5SlotItemKeys(storage);
  for (const legacySlotKey of Object.keys(map)) {
    v5ItemKeys.add(`${PLAN_SLOT_KEY_PREFIX}${legacySlotKey}`);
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
 * enumerating, or reading ANY other route's v5 slot or tombstones.
 */
export function loadPlanForSlot(
  storage: StorageLike | null,
  routeKey: string,
  inputAmountAtomic: string,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan | null {
  if (!storage) return null;

  const { payable: legacyCandidates, tombstones } = readLegacySlotCandidates(storage, routeKey, inputAmountAtomic);
  if (extraCompletedFlows) {
    for (const [ref, ts] of Object.entries(extraCompletedFlows)) {
      const earliest = pickEarliestIso(tombstones[ref] ?? null, ts);
      if (earliest) tombstones[ref] = earliest;
    }
  }

  const directV5 = readSinglePlanItem(storage, buildPlanSlotItemKey(routeKey, inputAmountAtomic));
  if (directV5) {
    recordCompletedFlow(tombstones, directV5);
  }

  let best: SafeCashoutPlan | null = null;
  for (const cand of legacyCandidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage);
    best = selectPreferredPlan(stamped, best);
  }
  if (directV5) {
    const stampedV5 = applyCompletedTombstone(directV5, tombstones, storage);
    best = selectPreferredPlan(stampedV5, best);
  }
  return best;
}

/**
 * Surfaces any archived legacy v2 swap plan or quarantined suspicious v3 swap record (single key OR map)
 * for read-only reference, preserving historical probeReference and status without activating payment links.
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
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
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
 * Persists `plan` strictly within its OWN disjoint slot (`takehome_plan_v5:<routeKey>::<inputAmountAtomic>`)
 * and independent per-flow completion keys (`takehome_completed_flow_v1:<ref>` + `takehome_completed_plan_v1:<ref>`).
 * - Zero cross-route reads or writes (never scans other routes' slots, never retries other routes' tombstones,
 *   and never writes a shared index key on real Web Storage).
 * - Merges with existing same-flow on-disk data BEFORE synthesizing bare tombstone timestamps so verified
 *   `(probeSignature, probeSlot, probeCheckedAt, probeDetail)` tuples and real `creditAttestedAt` are preserved.
 * - Completed flows persist independently of the mutable slot key so concurrent stale writes to the mutable slot
 *   cannot erase completion even when the 24-byte tombstone key alone hits quota.
 * - Re-reads the target slot immediately before writing and refuses to overwrite an existing completed flow
 *   from a different `probeReference` unless an independent completion key is verified persisted on disk.
 */
export function savePlanToStorage(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan {
  const slotKey = buildPlanStorageKey(plan.routeKey, plan.inputAmountAtomic);
  const slotItemKey = buildPlanSlotItemKey(plan.routeKey, plan.inputAmountAtomic);
  const tombstones: CompletedFlowsMap = { ...(extraCompletedFlows ?? {}) };

  if (!storage) {
    return applyCompletedTombstone(plan, tombstones, null) ?? plan;
  }

  // 1. Read ONLY this slot's legacy entries (zero cross-route reads!)
  const { payable: legacyPayable, tombstones: legacyTombstones } = readLegacySlotCandidates(
    storage,
    plan.routeKey,
    plan.inputAmountAtomic,
  );
  for (const [ref, ts] of Object.entries(legacyTombstones)) {
    const earliest = pickEarliestIso(tombstones[ref] ?? null, ts);
    if (earliest) tombstones[ref] = earliest;
  }
  let legacySlotPlan: SafeCashoutPlan | null = null;
  for (const cand of legacyPayable) {
    legacySlotPlan = selectPreferredPlan(cand, legacySlotPlan);
  }

  // 2. If incoming plan itself is already completed, persist its independent immutable keys FIRST
  //    (enriched with any immutable receipt already on disk for this probeReference)
  const immutableForIncoming = loadCompletedPlanByRef(storage, plan.probeReference);
  if (plan.remainderCompletedAt !== null) {
    const completedIncoming = immutableForIncoming ? enrichSameFlowPlan(immutableForIncoming, plan) : plan;
    persistIndependentCompletion(storage, completedIncoming);
    recordCompletedFlow(tombstones, completedIncoming);
  }

  // 3. Re-read THIS slot's v5 record right before committing so same-slot merge sees freshest state
  const existingV5 = readSinglePlanItem(storage, slotItemKey);
  const existingAtSlotRaw = selectPreferredPlan(existingV5, legacySlotPlan);
  if (existingAtSlotRaw) {
    recordCompletedFlow(tombstones, existingAtSlotRaw);
  }

  // 4. Merge same-flow existing disk record BEFORE synthesizing fallback tombstone timestamps
  //    (preserves real creditAttestedAt and atomic (probeSignature, probeSlot, probeCheckedAt) tuple!)
  const preMergedIncoming =
    existingAtSlotRaw && existingAtSlotRaw.probeReference === plan.probeReference
      ? selectPreferredPlan(plan, existingAtSlotRaw) ?? plan
      : plan;
  const effectivePlan = applyCompletedTombstone(preMergedIncoming, tombstones, storage) ?? preMergedIncoming;
  if (effectivePlan.remainderCompletedAt !== null) {
    recordCompletedFlow(tombstones, effectivePlan);
    persistIndependentCompletion(storage, effectivePlan);
  }

  const existingAtSlot = applyCompletedTombstone(existingAtSlotRaw, tombstones, storage);

  // 5. Quota-recovery hard invariant: never replace a completed slot with a DIFFERENT flow unless
  //    at least one independent immutable completion key for the existing flow is verified persisted on disk!
  if (
    existingAtSlot &&
    existingAtSlot.remainderCompletedAt !== null &&
    existingAtSlot.probeReference !== effectivePlan.probeReference
  ) {
    const durable = persistIndependentCompletion(storage, existingAtSlot);
    if (!durable) {
      return effectivePlan;
    }
  }

  const finalSlotPlan = selectPreferredPlan(effectivePlan, existingAtSlot) ?? effectivePlan;
  try {
    storage.setItem(slotItemKey, JSON.stringify(finalSlotPlan));
    registerV5SlotInIndex(storage, slotKey);
  } catch {
    // Ignore storage quota / security errors
  }

  return finalSlotPlan.probeReference === effectivePlan.probeReference ? finalSlotPlan : effectivePlan;
}
