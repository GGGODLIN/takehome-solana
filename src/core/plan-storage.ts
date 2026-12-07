import { z } from 'zod';
import type { RouteEvaluation, SafeCashoutPlan } from './types';

/** Disjoint per-slot authoritative key prefix (`takehome_plan_v5:<routeKey>::<inputAmountAtomic>` -> SafeCashoutPlan JSON). */
export const PLAN_SLOT_KEY_PREFIX = 'takehome_plan_v5:';
/** Best-effort slot index for minimal 2-method StorageLike implementations without `length`/`key(i)`. */
export const PLAN_SLOT_INDEX_KEY = 'takehome_plan_v5_index';
/** Read-only legacy v4 shared map key (migrated on read; never rewritten so concurrent tabs on different routes cannot clobber each other). */
export const STORAGE_MAP_KEY = 'takehome_safe_cashout_plans_v4';
export const LEGACY_V3_MAP_KEY = 'takehome_safe_cashout_plans_v3';
/** Read-only legacy blob tombstone key (new writes use disjoint per-flow keys to eliminate cross-tab lost updates). */
export const COMPLETED_FLOWS_STORAGE_KEY = 'takehome_completed_cashout_flows_v1';
/** Disjoint per-flow atomic tombstone prefix (`takehome_completed_flow_v1:<probeReference>` -> ISO timestamp). */
export const COMPLETED_FLOW_KEY_PREFIX = 'takehome_completed_flow_v1:';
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
 * NEVER read-modify-write a shared JSON map and cannot overwrite each other even under quota errors.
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

/**
 * Preserves verified on-chain audit fields when merging two snapshots of the SAME cryptographic flow
 * (`probeReference` match), ensuring a stale tab syncing completion NEVER nulls out `probeSignature`,
 * `probeSlot`, `probeCheckedAt`, `creditAttestedAt`, or `remainderSentSignature`.
 */
function enrichSameFlowPlan(winner: SafeCashoutPlan, other: SafeCashoutPlan): SafeCashoutPlan {
  const probeSignature = winner.probeSignature ?? other.probeSignature;
  const probeSlot = winner.probeSlot ?? other.probeSlot;
  const probeCheckedAt = winner.probeCheckedAt ?? other.probeCheckedAt;
  const creditAttestedAt = winner.creditAttestedAt ?? other.creditAttestedAt;
  const remainderSentSignature = winner.remainderSentSignature ?? other.remainderSentSignature;
  const remainderCompletedAt = winner.remainderCompletedAt ?? other.remainderCompletedAt;
  const probeDetail =
    !winner.probeSignature && other.probeSignature && other.probeDetail.length > 0
      ? other.probeDetail
      : winner.probeDetail;

  return {
    ...winner,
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
 *   (`remainderCompletedAt !== null`) NEVER regresses to unlocked, and verified on-chain fields
 *   (`probeSignature`, `probeSlot`, `probeCheckedAt`, etc.) are preserved across both snapshots.
 * - For DIFFERENT explicitly started payment flows (e.g., user completes Judge Walkthrough then
 *   starts a brand-new Real Solana Pay plan), the newer `updatedAt` wins (with `preferred` breaking ties).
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
 * Records a completed flow strictly by its cryptographic `probeReference` (256-bit Ed25519 pubkey)
 * so legacy sequential `planId` collisions across routes can NEVER falsely mark another route complete.
 */
export function recordCompletedFlow(
  tombstones: CompletedFlowsMap,
  plan: Pick<SafeCashoutPlan, 'probeReference' | 'remainderCompletedAt'>,
): void {
  if (plan.remainderCompletedAt === null || plan.probeReference.length === 0) return;
  if (!tombstones[plan.probeReference]) {
    tombstones[plan.probeReference] = plan.remainderCompletedAt;
  }
}

function collectV5SlotItemKeys(storage: StorageLike): Set<string> {
  const keys = new Set<string>();

  // 1. Real Web Storage key enumeration (zero reliance on index key!)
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

  // 2. Fallback slot index for minimal 2-method StorageLike implementations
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

  return keys;
}

function readSingleV5Slot(storage: StorageLike, itemKey: string): SafeCashoutPlan | null {
  try {
    const raw = storage.getItem(itemKey);
    if (!raw) return null;
    const parsed = savedPlanV3Schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Reads the completion timestamp for a single cryptographic `probeReference` from memory tombstones,
 * its disjoint per-flow key (`takehome_completed_flow_v1:<probeReference>`), v5 slot records,
 * legacy blob, and all legacy plan tiers.
 */
export function getCompletedFlowTimestamp(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): string | null {
  if (!probeReference) return null;

  const fromExtra = extraCompletedFlows?.[probeReference];
  if (fromExtra && fromExtra.length > 0) return fromExtra;

  if (!storage) return null;

  // 1. O(1) lookup on disjoint per-flow key
  try {
    const direct = storage.getItem(buildCompletedFlowKey(probeReference));
    if (direct && direct.length > 0) return direct;
  } catch {
    // Isolate storage read error
  }

  // 2. O(1) lookup on hinted v5 slot (catches quota-failed tombstone stored inside v5 slot!)
  if (hintSlot) {
    const slotPlan = readSingleV5Slot(storage, buildPlanSlotItemKey(hintSlot.routeKey, hintSlot.inputAmountAtomic));
    if (slotPlan && slotPlan.probeReference === probeReference && slotPlan.remainderCompletedAt !== null) {
      return slotPlan.remainderCompletedAt;
    }
  }

  // 3. Fallback scan of all tiers (v5 slots + legacy blob + v2/v3/v4)
  const fromTiers = loadCompletedFlowsFromStorage(storage);
  const matched = fromTiers[probeReference];
  return matched && matched.length > 0 ? matched : null;
}

/**
 * Enforces flow-level completion monotonicity using cryptographic `probeReference` tombstones.
 */
export function applyCompletedTombstone(
  plan: SafeCashoutPlan | null,
  tombstones: CompletedFlowsMap,
  storage?: StorageLike | null,
): SafeCashoutPlan | null {
  if (!plan) return null;
  if (plan.remainderCompletedAt !== null) return plan;

  let completedAt: string | null = tombstones[plan.probeReference] ?? null;
  if (!completedAt && storage) {
    try {
      const direct = storage.getItem(buildCompletedFlowKey(plan.probeReference));
      if (direct && direct.length > 0) {
        completedAt = direct;
      }
    } catch {
      // Isolate storage read error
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

/**
 * Collects completed flow tombstones (keyed by `probeReference`) from disjoint per-flow keys (if enumerable),
 * v5 per-slot keys, the read-only legacy blob key, and all legacy storage plan tiers (v2, v3 single, v3 map, v4 map).
 */
export function loadCompletedFlowsFromStorage(storage: StorageLike | null): CompletedFlowsMap {
  const tombstones: CompletedFlowsMap = {};
  if (!storage) return tombstones;

  // 0. Enumerate disjoint per-flow keys on real Storage implementations
  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith(COMPLETED_FLOW_KEY_PREFIX)) {
          const probeRef = k.slice(COMPLETED_FLOW_KEY_PREFIX.length);
          const ts = storage.getItem(k);
          if (probeRef.length > 0 && ts && ts.length > 0) {
            tombstones[probeRef] = ts;
          }
        }
      }
    }
  } catch {
    // Isolate storage enumeration errors
  }

  // 1. Read-only migration of legacy blob tombstone store (only probeReference entries are ever looked up)
  try {
    const raw = storage.getItem(COMPLETED_FLOWS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [flowKey, ts] of Object.entries(parsed as Record<string, unknown>)) {
          if (flowKey.length > 0 && !flowKey.startsWith('plan-') && typeof ts === 'string' && ts.length > 0) {
            tombstones[flowKey] = ts;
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
    const slotPlan = readSingleV5Slot(storage, itemKey);
    if (slotPlan) {
      recordCompletedFlow(tombstones, slotPlan);
    }
  }

  return tombstones;
}

/**
 * Atomically writes ONE disjoint per-flow tombstone key (`takehome_completed_flow_v1:<probeReference>`)
 * and verifies read-back so callers know with certainty whether durable persistence succeeded.
 */
function persistSingleFlowTombstone(
  storage: StorageLike | null,
  probeReference: string,
  completedAt: string,
): boolean {
  if (!storage || !probeReference || !completedAt) return false;
  const key = buildCompletedFlowKey(probeReference);
  try {
    const existing = storage.getItem(key);
    if (existing && existing.length > 0) return true;
  } catch {
    // Proceed to write attempt
  }
  try {
    storage.setItem(key, completedAt);
    const verified = storage.getItem(key);
    return Boolean(verified && verified.length > 0);
  } catch {
    return false;
  }
}

function registerV5SlotInIndex(storage: StorageLike, slotKey: string): void {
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
    // Best-effort index for minimal StorageLike mocks; real localStorage enumerates keys directly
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
 * Legacy v3 stores (`takehome_safe_cashout_plan_v3` / `takehome_safe_cashout_plans_v3`) could hold
 * swap entries migrated by an older build that copied `totalSellAmountAtomic` into `inputAmountAtomic`.
 */
function isSuspiciousLegacyV3Swap(entry: SafeCashoutPlan): boolean {
  return entry.requiresSwap && entry.inputAmountAtomic === entry.totalSellAmountAtomic;
}

/**
 * Loads all active payable plans across legacy tiers (v2 direct < v3 < v4) and authoritative v5 per-slot keys,
 * enforcing flow-level completion tombstones collected across ALL tiers first.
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

  // 1. Migrate legacy single-plan keys in ascending version order (v2 first, then v3)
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

  // 2. Migrate legacy v3 map, unconditionally rejecting suspicious v2-migrated swap copies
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

  // 3. Merge read-only legacy v4 map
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

  // 4. Merge authoritative disjoint v5 per-slot keys (discovered via native key enumeration, index, AND any legacy slot keys)
  const v5ItemKeys = collectV5SlotItemKeys(storage);
  for (const legacySlotKey of Object.keys(map)) {
    v5ItemKeys.add(`${PLAN_SLOT_KEY_PREFIX}${legacySlotKey}`);
  }
  for (const itemKey of v5ItemKeys) {
    const slotPlan = readSingleV5Slot(storage, itemKey);
    if (slotPlan) {
      mergeIntoPlanMap(map, slotPlan, tombstones, storage);
    }
  }

  return map;
}

/**
 * Directly loads the authoritative plan for ONE `(routeKey, inputAmountAtomic)` slot without requiring
 * full key enumeration (O(1) direct read of `takehome_plan_v5:<slotKey>` merged with any legacy entry).
 */
export function loadPlanForSlot(
  storage: StorageLike | null,
  routeKey: string,
  inputAmountAtomic: string,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan | null {
  if (!storage) return null;
  const slotKey = buildPlanStorageKey(routeKey, inputAmountAtomic);
  const directV5 = readSingleV5Slot(storage, buildPlanSlotItemKey(routeKey, inputAmountAtomic));
  const tombstones: CompletedFlowsMap = {
    ...loadCompletedFlowsFromStorage(storage),
    ...(extraCompletedFlows ?? {}),
  };
  if (directV5) {
    recordCompletedFlow(tombstones, directV5);
  }
  const fromMap = loadPlansMapFromStorage(storage, tombstones)[slotKey] ?? null;
  const stampedV5 = applyCompletedTombstone(directV5, tombstones, storage);
  const stampedMap = applyCompletedTombstone(fromMap, tombstones, storage);
  return selectPreferredPlan(stampedV5, stampedMap);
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
 * Persists `plan` ONLY to its own disjoint per-slot key (`takehome_plan_v5:<routeKey>::<inputAmountAtomic>`)
 * and disjoint per-flow tombstone (`takehome_completed_flow_v1:<probeReference>`).
 * - Never reads/rewrites a shared multi-route map, so concurrent tabs working on different routes
 *   can NEVER overwrite each other's completion state even when tombstone writes hit quota.
 * - Preserves on-chain verification fields (`probeSignature`, `probeSlot`, `probeCheckedAt`) across
 *   same-flow merges so stale tabs syncing completion never erase audit data.
 * - Refuses to overwrite an existing completed flow at the same slot with a different flow unless
 *   its disjoint tombstone is durably written and read back first.
 */
export function savePlanToStorage(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan {
  const slotKey = buildPlanStorageKey(plan.routeKey, plan.inputAmountAtomic);
  const slotItemKey = buildPlanSlotItemKey(plan.routeKey, plan.inputAmountAtomic);
  const tombstones: CompletedFlowsMap = {
    ...loadCompletedFlowsFromStorage(storage),
    ...(extraCompletedFlows ?? {}),
  };

  const existingV5 = storage ? readSingleV5Slot(storage, slotItemKey) : null;
  if (existingV5) {
    recordCompletedFlow(tombstones, existingV5);
  }

  const effectivePlan = applyCompletedTombstone(plan, tombstones, storage) ?? plan;
  recordCompletedFlow(tombstones, effectivePlan);

  if (!storage) return effectivePlan;

  // Flush disjoint per-flow tombstones (recovers immediately when quota frees up)
  for (const [probeRef, completedAt] of Object.entries(tombstones)) {
    persistSingleFlowTombstone(storage, probeRef, completedAt);
  }

  // Check existing authoritative record for THIS slot only (plus legacy v4 if v5 not yet created)
  let existingAtSlot: SafeCashoutPlan | null = applyCompletedTombstone(existingV5, tombstones, storage);
  if (!existingAtSlot) {
    try {
      const rawV4 = storage.getItem(STORAGE_MAP_KEY);
      if (rawV4) {
        const parsedObj: unknown = JSON.parse(rawV4);
        if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
          const parsed = savedPlanV3Schema.safeParse((parsedObj as Record<string, unknown>)[slotKey]);
          if (parsed.success) {
            existingAtSlot = applyCompletedTombstone(parsed.data, tombstones, storage);
          }
        }
      }
    } catch {
      // Isolate corrupt legacy v4 JSON
    }
  }

  // Quota-recovery hard invariant: never replace a completed slot with a different flow until its
  // disjoint per-flow tombstone is verified persisted on disk!
  if (
    existingAtSlot &&
    existingAtSlot.remainderCompletedAt !== null &&
    existingAtSlot.probeReference !== effectivePlan.probeReference
  ) {
    const tombstoneDurable = persistSingleFlowTombstone(
      storage,
      existingAtSlot.probeReference,
      existingAtSlot.remainderCompletedAt,
    );
    if (!tombstoneDurable) {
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

  // Return the caller's own effective flow (enriched if same-flow as disk) rather than a different tab's unrelated flow
  return finalSlotPlan.probeReference === effectivePlan.probeReference ? finalSlotPlan : effectivePlan;
}
