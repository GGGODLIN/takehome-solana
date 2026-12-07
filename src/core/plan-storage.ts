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
 * Chooses the safer, fresher candidate between an in-memory session plan and a disk-loaded plan.
 * - Completed plans (`remainderCompletedAt !== null`) NEVER regress to unlocked (prevents double payment
 *   even when `localStorage.setItem` fails with `QuotaExceededError`).
 * - Otherwise prefers the newer `updatedAt` (with in-memory winning ties).
 */
export function selectPreferredPlan(
  inMemory: SafeCashoutPlan | null,
  fromDisk: SafeCashoutPlan | null,
): SafeCashoutPlan | null {
  if (!inMemory) return fromDisk;
  if (!fromDisk) return inMemory;
  const memCompleted = inMemory.remainderCompletedAt !== null;
  const diskCompleted = fromDisk.remainderCompletedAt !== null;
  if (memCompleted && !diskCompleted) return inMemory;
  if (diskCompleted && !memCompleted) return fromDisk;

  const memMs = Date.parse(inMemory.updatedAt);
  const diskMs = Date.parse(fromDisk.updatedAt);
  if (Number.isFinite(memMs) && Number.isFinite(diskMs)) {
    return memMs >= diskMs ? inMemory : fromDisk;
  }
  return inMemory;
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
 * Precedence (lowest -> highest):
 *   1. `takehome_safe_cashout_plan_v2` (direct routes only)
 *   2. `takehome_safe_cashout_plan_v3` (direct routes + non-suspicious swap plans)
 *   3. `takehome_safe_cashout_plans_v3` (legacy map: direct routes + non-suspicious swap plans)
 *   4. `takehome_safe_cashout_plans_v4` (current authoritative map)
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
          map[buildPlanStorageKey(v3.data.routeKey, v3.data.inputAmountAtomic)] = v3.data;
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
        map[buildPlanStorageKey(migrated.routeKey, migrated.inputAmountAtomic)] = migrated;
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
            map[buildPlanStorageKey(parsed.data.routeKey, parsed.data.inputAmountAtomic)] = parsed.data;
          }
        }
      }
    }
  } catch {
    // Isolate corrupt legacy v3 map JSON
  }

  // 3. Overlay current authoritative v4 plans map (highest precedence)
  try {
    const rawMap = storage.getItem(STORAGE_MAP_KEY);
    if (rawMap) {
      const parsedObj: unknown = JSON.parse(rawMap);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success) {
            map[buildPlanStorageKey(parsed.data.routeKey, parsed.data.inputAmountAtomic)] = parsed.data;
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
 * Surfaces any archived legacy v2 swap plan (or suspicious v2-migrated v3 swap record) for read-only
 * reference, preserving historical probeReference and status without ever activating payment links.
 */
export function loadLegacySwapPlanForRoute(
  storage: StorageLike | null,
  routeKey: string,
): LegacySwapPlanRecord | null {
  if (!storage) return null;

  // Check raw legacy v2 single key first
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

  // Also check legacy v3 map for any quarantined suspicious v2-migrated swap copy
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

export function savePlanToStorage(storage: StorageLike | null, plan: SafeCashoutPlan): void {
  if (!storage) return;
  try {
    const map = loadPlansMapFromStorage(storage);
    map[buildPlanStorageKey(plan.routeKey, plan.inputAmountAtomic)] = plan;
    storage.setItem(STORAGE_MAP_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / security errors
  }
}
