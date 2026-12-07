import { z } from 'zod';
import type { RouteEvaluation, SafeCashoutPlan } from './types';

export const STORAGE_MAP_KEY = 'takehome_safe_cashout_plans_v4';
export const LEGACY_V3_MAP_KEY = 'takehome_safe_cashout_plans_v3';
/**
 * Legacy single-plan keys in STRICT oldest -> newest priority order so newer v3 records
 * ALWAYS win over older v2 records when both exist for the same route and amount.
 */
export const LEGACY_STORAGE_KEYS_ASC = [
  'takehome_safe_cashout_plan_v2',
  'takehome_safe_cashout_plan_v3',
] as const;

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
 * - For the SAME payment flow (`planId` or `probeReference` match), a completed plan
 *   (`remainderCompletedAt !== null`) NEVER regresses to unlocked (prevents double payment across
 *   multi-tab v3/v4 races or `localStorage.setItem` `QuotaExceededError` failures).
 * - For DIFFERENT explicitly started payment flows (e.g., user completes Judge Walkthrough then
 *   starts a brand-new Real Solana Pay plan), the newer `updatedAt` wins (with `preferred` breaking ties).
 */
export function selectPreferredPlan(
  preferred: SafeCashoutPlan | null,
  fallback: SafeCashoutPlan | null,
): SafeCashoutPlan | null {
  if (!preferred) return fallback;
  if (!fallback) return preferred;

  const isSameFlow =
    preferred.planId === fallback.planId || preferred.probeReference === fallback.probeReference;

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

function mergeIntoPlanMap(map: Record<string, SafeCashoutPlan>, incoming: SafeCashoutPlan): void {
  const key = buildPlanStorageKey(incoming.routeKey, incoming.inputAmountAtomic);
  const existing = map[key] ?? null;
  map[key] = selectPreferredPlan(incoming, existing) ?? incoming;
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
 * Every tier merges via `selectPreferredPlan` so a completed or newer record written by an older open v3
 * tab is NEVER overwritten by an older unlocked v4 copy.
 */
export function loadPlansMapFromStorage(storage: StorageLike | null): Record<string, SafeCashoutPlan> {
  if (!storage) return {};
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
          mergeIntoPlanMap(map, v3.data);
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
        mergeIntoPlanMap(map, migrated);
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
            mergeIntoPlanMap(map, parsed.data);
          }
        }
      }
    }
  } catch {
    // Isolate corrupt legacy v3 map JSON
  }

  // 3. Merge current authoritative v4 plans map (completed / newer records always win across v3/v4!)
  try {
    const rawMap = storage.getItem(STORAGE_MAP_KEY);
    if (rawMap) {
      const parsedObj: unknown = JSON.parse(rawMap);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success) {
            mergeIntoPlanMap(map, parsed.data);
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
 * while preserving existing valid v4 entries and never regressing an already-completed v4 entry.
 */
export function savePlanToStorage(storage: StorageLike | null, plan: SafeCashoutPlan): void {
  if (!storage) return;
  const v4Map: Record<string, SafeCashoutPlan> = {};
  try {
    const rawV4 = storage.getItem(STORAGE_MAP_KEY);
    if (rawV4) {
      const parsedObj: unknown = JSON.parse(rawV4);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success) {
            mergeIntoPlanMap(v4Map, parsed.data);
          }
        }
      }
    }
  } catch {
    // Isolate corrupt existing v4 JSON
  }

  mergeIntoPlanMap(v4Map, plan);
  try {
    storage.setItem(STORAGE_MAP_KEY, JSON.stringify(v4Map));
  } catch {
    // Ignore storage quota / security errors
  }
}
