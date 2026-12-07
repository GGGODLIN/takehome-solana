import { z } from 'zod';
import type { RouteEvaluation, SafeCashoutPlan } from './types';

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
 * Composite storage key anchoring every plan strictly to BOTH its route AND its exact input amount.
 * Prevents a re-quote with a different input amount (e.g. 3 SOL -> 1 SOL) from colliding with or
 * overwriting an active/completed plan for another amount.
 */
export function buildPlanStorageKey(routeKey: string, inputAmountAtomic: string): string {
  return `${routeKey}::${inputAmountAtomic}`;
}

/**
 * Per-flow immutable tombstone key keyed by cryptographic `probeReference` (256-bit Solana pubkey).
 * Because every flow writes to its own disjoint key, concurrent tabs completing different flows
 * NEVER suffer read-modify-write lost updates, and legacy sequential `planId` values NEVER collide across routes.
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
  // For swap routes on the exact same route + inputAmountAtomic, preserve the plan identity across
  // live Jupiter re-quotes (both confirmed real plans and unconfirmed real/walkthrough plans).
  return true;
}

/**
 * Chooses the safer, fresher candidate between two versions of a `(routeKey, inputAmountAtomic)` plan:
 * - For the SAME cryptographic payment flow (`probeReference` match), a completed plan
 *   (`remainderCompletedAt !== null`) NEVER regresses to unlocked.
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
    if (prefCompleted && !fallCompleted) return preferred;
    if (fallCompleted && !prefCompleted) return fallback;
  }

  const prefMs = Date.parse(preferred.updatedAt);
  const fallMs = Date.parse(fallback.updatedAt);
  if (Number.isFinite(prefMs) && Number.isFinite(fallMs)) {
    return prefMs >= fallMs ? preferred : fallback;
  }
  return preferred;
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

/**
 * Reads the completion timestamp for a single cryptographic `probeReference` from memory tombstones,
 * its disjoint per-flow key (`takehome_completed_flow_v1:<probeReference>`), legacy blob, and all plan tiers.
 */
export function getCompletedFlowTimestamp(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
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

  // 2. Fallback scan of legacy blob + plan tiers (v2, v3, v3 map, v4 map)
  const fromTiers = loadCompletedFlowsFromStorage(storage);
  const matched = fromTiers[probeReference];
  return matched && matched.length > 0 ? matched : null;
}

/**
 * Enforces flow-level completion monotonicity using cryptographic `probeReference` tombstones.
 * If `probeReference` has ever been completed in memory, its disjoint per-flow key, or any storage tier,
 * stamps the plan completed so `isRemainderUnlocked` is strictly `false`.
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
 * Collects completed flow tombstones (keyed by `probeReference`) from the read-only legacy blob key
 * and all storage plan tiers (v2, v3 single, v3 map, v4 map), each inside an isolated try/catch.
 * Note: disjoint per-flow keys (`takehome_completed_flow_v1:<probeReference>`) are additionally probed
 * in O(1) inside `applyCompletedTombstone` and `getCompletedFlowTimestamp`, so minimal `StorageLike`
 * implementations without key enumeration are 100% supported.
 */
export function loadCompletedFlowsFromStorage(storage: StorageLike | null): CompletedFlowsMap {
  const tombstones: CompletedFlowsMap = {};
  if (!storage) return tombstones;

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

  // 3. Scan legacy v3 map and authoritative v4 map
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
 * Even if the original `v2` key was later overwritten or deleted, any legacy v3 swap entry where
 * `inputAmountAtomic === totalSellAmountAtomic` is unconditionally excluded from payable plans and
 * surfaced read-only instead. Clean v4 records live exclusively in `takehome_safe_cashout_plans_v4`.
 */
function isSuspiciousLegacyV3Swap(entry: SafeCashoutPlan): boolean {
  return entry.requiresSwap && entry.inputAmountAtomic === entry.totalSellAmountAtomic;
}

/**
 * Loads all active payable plans with independent per-key try/catch isolation so one corrupt legacy entry
 * or unavailable storage can NEVER crash the UI or wipe out other routes.
 * Collects completed flow tombstones across ALL tiers + disjoint per-flow keys first so a completed flow
 * can NEVER resurrect as unlocked even when an intermediate tier holds a newer different flow.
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
        // Safe exact migration: direct routes have inputAsset === sellAsset, so inputAmountAtomic === totalSellAmountAtomic
        const migrated: SafeCashoutPlan = {
          ...v2.data,
          inputAmountAtomic: v2.data.totalSellAmountAtomic,
          swapAmountConfirmedByUser: true,
        };
        mergeIntoPlanMap(map, migrated, tombstones, storage);
      }
    } catch {
      // Isolate corrupt legacy entry so valid keys are still loaded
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

  // 3. Merge current authoritative v4 plans map (tombstones prevent any completed flow from regressing!)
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
    // Isolate corrupt v4 map JSON
  }

  return map;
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

  // 1. Check raw legacy v2 single key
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

  // 2. Check legacy v3 single key for quarantined suspicious swap copy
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

  // 3. Check legacy v3 map for quarantined suspicious swap copy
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
 * Persists `plan` into the v4 map ONLY (never cloning untouched v3 routes as stale copies into v4!),
 * while durably flushing disjoint per-flow tombstones (`takehome_completed_flow_v1:<probeReference>`).
 * Hard quota-recovery invariant: if the target v4 slot currently holds a completed flow from another
 * `probeReference`, its per-flow tombstone MUST be durably written and read back BEFORE the v4 slot is
 * allowed to be overwritten by a different flow; otherwise the completed v4 record is preserved intact.
 * Returns the effective plan (stamped completed if a tombstone matched).
 */
export function savePlanToStorage(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan {
  const tombstones: CompletedFlowsMap = {
    ...loadCompletedFlowsFromStorage(storage),
    ...(extraCompletedFlows ?? {}),
  };
  const effectivePlan = applyCompletedTombstone(plan, tombstones, storage) ?? plan;
  recordCompletedFlow(tombstones, effectivePlan);

  if (!storage) return effectivePlan;

  // Flush any pending per-flow tombstones (recovers from earlier QuotaExceededError as soon as space frees up!)
  for (const [probeRef, completedAt] of Object.entries(tombstones)) {
    persistSingleFlowTombstone(storage, probeRef, completedAt);
  }

  const v4Map: Record<string, SafeCashoutPlan> = {};
  try {
    const rawV4 = storage.getItem(STORAGE_MAP_KEY);
    if (rawV4) {
      const parsedObj: unknown = JSON.parse(rawV4);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success) {
            mergeIntoPlanMap(v4Map, parsed.data, tombstones, storage);
          }
        }
      }
    }
  } catch {
    // Isolate corrupt existing v4 JSON
  }

  const targetKey = buildPlanStorageKey(effectivePlan.routeKey, effectivePlan.inputAmountAtomic);
  const existingAtSlot = v4Map[targetKey] ?? null;
  if (
    existingAtSlot &&
    existingAtSlot.remainderCompletedAt !== null &&
    existingAtSlot.probeReference !== effectivePlan.probeReference
  ) {
    // Never overwrite the only durable completion record on disk until its disjoint tombstone is verified written!
    const tombstoneDurable = persistSingleFlowTombstone(
      storage,
      existingAtSlot.probeReference,
      existingAtSlot.remainderCompletedAt,
    );
    if (!tombstoneDurable) {
      return effectivePlan;
    }
  }

  mergeIntoPlanMap(v4Map, effectivePlan, tombstones, storage);
  try {
    storage.setItem(STORAGE_MAP_KEY, JSON.stringify(v4Map));
  } catch {
    // Ignore storage quota / security errors
  }

  return effectivePlan;
}
