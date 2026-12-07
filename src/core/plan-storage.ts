import { z } from 'zod';
import type { RouteEvaluation, SafeCashoutPlan } from './types';

/**
 * Disjoint v6 per-slot / per-flow storage keys separating mutable uncompleted drafts from
 * immutable completed records so uncompleted writes NEVER share a key path with completed records:
 * - Uncompleted draft: `takehome_draft_v6:<routeKey>::<inputAmountAtomic>::<probeReference>`
 * - Completed record:  `takehome_done_plan_v6:<routeKey>::<inputAmountAtomic>::<probeReference>`
 * - Legacy v5 (`takehome_plan_v5:...`) is migrated read-only.
 */
export const DRAFT_PLAN_SLOT_KEY_PREFIX = 'takehome_draft_v6:';
export const DONE_PLAN_SLOT_KEY_PREFIX = 'takehome_done_plan_v6:';
export const PLAN_SLOT_KEY_PREFIX = 'takehome_plan_v5:';
/** Lightweight active-flow pointer per slot (`takehome_active_ref_v1:<routeKey>::<inputAmountAtomic>` -> probeReference). */
export const ACTIVE_FLOW_REF_KEY_PREFIX = 'takehome_active_ref_v1:';
/** Best-effort item index used ONLY for minimal 2-method StorageLike mocks lacking `length`/`key(i)`. */
export const PLAN_SLOT_INDEX_KEY = 'takehome_plan_v5_index';
/** Read-only legacy v4 shared map key (migrated on read; never rewritten). */
export const STORAGE_MAP_KEY = 'takehome_safe_cashout_plans_v4';
export const LEGACY_V3_MAP_KEY = 'takehome_safe_cashout_plans_v3';
/** Read-only legacy blob tombstone key. */
export const COMPLETED_FLOWS_STORAGE_KEY = 'takehome_completed_cashout_flows_v1';
/** Disjoint per-flow atomic completion timestamp (`takehome_completed_flow_v1:<probeReference>` -> ISO timestamp). */
export const COMPLETED_FLOW_KEY_PREFIX = 'takehome_completed_flow_v1:';
/** Disjoint per-flow completed plan receipt (`takehome_completed_plan_v1:<probeReference>` -> SafeCashoutPlan JSON). */
export const COMPLETED_PLAN_KEY_PREFIX = 'takehome_completed_plan_v1:';

/**
 * Disjoint single-fact atomic audit keys per `probeReference` (write-once / non-null-only,
 * eliminating multi-field JSON read-modify-write lost updates across concurrent tabs):
 */
export const FACT_PROOF_KEY_PREFIX = 'takehome_fact_proof_v1:';
export const FACT_ATTESTED_KEY_PREFIX = 'takehome_fact_attested_v1:';
export const FACT_REMSIG_KEY_PREFIX = 'takehome_fact_remsig_v1:';
export const FACT_AMBIGUOUS_KEY_PREFIX = 'takehome_fact_ambiguous_v1:';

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

const verifiedProofFactSchema = z.object({
  probeSignature: z.string().min(1),
  probeSlot: z.number().int().nullable(),
  probeCheckedAt: z.string().nullable(),
  probeDetail: z.string(),
});

type VerifiedProofFact = z.infer<typeof verifiedProofFactSchema>;

const ambiguousFactSchema = z.object({
  checkedAt: z.string(),
  detail: z.string(),
});

type AmbiguousFact = z.infer<typeof ambiguousFactSchema>;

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

export function buildPlanStorageKey(routeKey: string, inputAmountAtomic: string): string {
  return `${routeKey}::${inputAmountAtomic}`;
}

export function buildPlanSlotItemKey(routeKey: string, inputAmountAtomic: string, probeReference?: string): string {
  const base = `${PLAN_SLOT_KEY_PREFIX}${buildPlanStorageKey(routeKey, inputAmountAtomic)}`;
  return probeReference ? `${base}::${probeReference}` : base;
}

export function buildDraftPlanSlotKey(routeKey: string, inputAmountAtomic: string, probeReference: string): string {
  return `${DRAFT_PLAN_SLOT_KEY_PREFIX}${buildPlanStorageKey(routeKey, inputAmountAtomic)}::${probeReference}`;
}

export function buildDonePlanSlotKey(routeKey: string, inputAmountAtomic: string, probeReference: string): string {
  return `${DONE_PLAN_SLOT_KEY_PREFIX}${buildPlanStorageKey(routeKey, inputAmountAtomic)}::${probeReference}`;
}

export function buildActiveFlowRefKey(routeKey: string, inputAmountAtomic: string): string {
  return `${ACTIVE_FLOW_REF_KEY_PREFIX}${buildPlanStorageKey(routeKey, inputAmountAtomic)}`;
}

export function buildCompletedFlowKey(probeReference: string): string {
  return `${COMPLETED_FLOW_KEY_PREFIX}${probeReference}`;
}

export function buildCompletedPlanKey(probeReference: string): string {
  return `${COMPLETED_PLAN_KEY_PREFIX}${probeReference}`;
}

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

function isValidIsoTimestamp(s: string | null | undefined): s is string {
  return typeof s === 'string' && s.length > 0 && Number.isFinite(Date.parse(s));
}

/**
 * Picks the earlier valid ISO timestamp; valid timestamps ALWAYS beat invalid/unparseable strings.
 */
function pickEarliestIso(a: string | null, b: string | null): string | null {
  const aValid = isValidIsoTimestamp(a);
  const bValid = isValidIsoTimestamp(b);
  if (aValid && bValid) {
    return Date.parse(a) <= Date.parse(b) ? a : b;
  }
  if (aValid) return a;
  if (bValid) return b;
  return a ?? b;
}

function pickLatestIso(a: string, b: string): string {
  const aValid = isValidIsoTimestamp(a);
  const bValid = isValidIsoTimestamp(b);
  if (aValid && bValid) {
    return Date.parse(a) >= Date.parse(b) ? a : b;
  }
  if (aValid) return a;
  if (bValid) return b;
  return a;
}

function hasVerifiedOnChainProof(plan: SafeCashoutPlan): boolean {
  return (
    plan.probeSignature !== null &&
    plan.probeSignature.length > 0 &&
    (plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' || plan.probeStatus === 'CREDIT_USER_ATTESTED')
  );
}

function extractProofFact(plan: SafeCashoutPlan): VerifiedProofFact | null {
  if (!hasVerifiedOnChainProof(plan) || !plan.probeSignature) return null;
  return {
    probeSignature: plan.probeSignature,
    probeSlot: plan.probeSlot,
    probeCheckedAt: plan.probeCheckedAt,
    probeDetail: plan.probeDetail,
  };
}

function choosePreferredProofFact(a: VerifiedProofFact | null, b: VerifiedProofFact | null): VerifiedProofFact | null {
  if (!a) return b;
  if (!b) return a;
  const earliest = pickEarliestIso(a.probeCheckedAt, b.probeCheckedAt);
  if (earliest && earliest === b.probeCheckedAt && a.probeCheckedAt !== b.probeCheckedAt) {
    return b;
  }
  return a;
}

function readProofFact(storage: StorageLike | null, probeReference: string): VerifiedProofFact | null {
  if (!storage || !probeReference) return null;
  try {
    const raw = storage.getItem(`${FACT_PROOF_KEY_PREFIX}${probeReference}`);
    if (!raw) return null;
    const parsed = verifiedProofFactSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeProofFact(storage: StorageLike | null, probeReference: string, fact: VerifiedProofFact | null): void {
  if (!storage || !probeReference || !fact) return;
  const key = `${FACT_PROOF_KEY_PREFIX}${probeReference}`;
  try {
    const existing = readProofFact(storage, probeReference);
    const chosen = choosePreferredProofFact(existing, fact);
    if (existing && chosen === existing) return;
    storage.setItem(key, JSON.stringify(chosen));
  } catch {
    // Ignore storage quota / security errors
  }
}

function readAttestedFact(storage: StorageLike | null, probeReference: string): string | null {
  if (!storage || !probeReference) return null;
  try {
    const val = storage.getItem(`${FACT_ATTESTED_KEY_PREFIX}${probeReference}`);
    return val && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

function writeAttestedFact(storage: StorageLike | null, probeReference: string, creditAttestedAt: string | null): void {
  if (!storage || !probeReference || !creditAttestedAt) return;
  const key = `${FACT_ATTESTED_KEY_PREFIX}${probeReference}`;
  try {
    const existing = readAttestedFact(storage, probeReference);
    const chosen = pickEarliestIso(existing, creditAttestedAt) ?? creditAttestedAt;
    if (existing && existing === chosen) return;
    storage.setItem(key, chosen);
  } catch {
    // Ignore storage quota / security errors
  }
}

function readRemSigFact(storage: StorageLike | null, probeReference: string): string | null {
  if (!storage || !probeReference) return null;
  try {
    const val = storage.getItem(`${FACT_REMSIG_KEY_PREFIX}${probeReference}`);
    return val && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

function writeRemSigFact(storage: StorageLike | null, probeReference: string, remSig: string | null): void {
  if (!storage || !probeReference || !remSig) return;
  const key = `${FACT_REMSIG_KEY_PREFIX}${probeReference}`;
  try {
    const existing = readRemSigFact(storage, probeReference);
    if (existing && existing.length > 0) return;
    storage.setItem(key, remSig);
  } catch {
    // Ignore storage quota / security errors
  }
}

function readAmbiguousFact(storage: StorageLike | null, probeReference: string): AmbiguousFact | null {
  if (!storage || !probeReference) return null;
  try {
    const raw = storage.getItem(`${FACT_AMBIGUOUS_KEY_PREFIX}${probeReference}`);
    if (!raw) return null;
    const parsed = ambiguousFactSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function writeAmbiguousFact(storage: StorageLike | null, probeReference: string, fact: AmbiguousFact): void {
  if (!storage || !probeReference) return;
  const key = `${FACT_AMBIGUOUS_KEY_PREFIX}${probeReference}`;
  try {
    storage.setItem(key, JSON.stringify(fact));
  } catch {
    // Ignore storage quota / security errors
  }
}

function applyAmbiguousLock(plan: SafeCashoutPlan, amb: AmbiguousFact): SafeCashoutPlan {
  const checkedMs = Date.parse(amb.checkedAt);
  const updatedMs = Date.parse(plan.updatedAt);
  const nextUpdatedAt =
    Number.isFinite(checkedMs) && (!Number.isFinite(updatedMs) || checkedMs > updatedMs)
      ? amb.checkedAt
      : plan.updatedAt;
  return {
    ...plan,
    probeStatus: 'AMBIGUOUS',
    probeSignature: null,
    probeSlot: null,
    probeCheckedAt: amb.checkedAt,
    probeDetail: amb.detail,
    creditAttestedAt: null,
    remainderSentSignature: null,
    remainderCompletedAt: null,
    updatedAt: nextUpdatedAt,
  };
}

/**
 * Enriches a COMPLETED flow across two snapshots of the SAME `probeReference`,
 * preserving atomic verified proof tuples, real `creditAttestedAt` (never clobbered by an
 * earlier bare tombstone timestamp unless null), non-null `remainderSentSignature`, and
 * earliest valid `remainderCompletedAt`.
 */
function enrichCompletedSameFlowPlan(
  winner: SafeCashoutPlan,
  other: SafeCashoutPlan,
  storage?: StorageLike | null,
): SafeCashoutPlan {
  const ref = winner.probeReference;
  const diskProof = readProofFact(storage ?? null, ref);
  const proof = choosePreferredProofFact(
    diskProof,
    choosePreferredProofFact(extractProofFact(winner), extractProofFact(other)),
  );

  const remainderCompletedAt = pickEarliestIso(winner.remainderCompletedAt, other.remainderCompletedAt);
  const realAttested = pickEarliestIso(
    readAttestedFact(storage ?? null, ref),
    pickEarliestIso(winner.creditAttestedAt, other.creditAttestedAt),
  );
  const creditAttestedAt = realAttested ?? remainderCompletedAt;
  const remainderSentSignature =
    readRemSigFact(storage ?? null, ref) ?? winner.remainderSentSignature ?? other.remainderSentSignature;

  return {
    ...winner,
    probeStatus: 'CREDIT_USER_ATTESTED',
    probeSignature: proof ? proof.probeSignature : null,
    probeSlot: proof ? proof.probeSlot : null,
    probeCheckedAt: proof ? proof.probeCheckedAt : null,
    probeDetail: proof ? proof.probeDetail : winner.probeDetail,
    creditAttestedAt,
    remainderSentSignature,
    remainderCompletedAt,
    updatedAt: pickLatestIso(winner.updatedAt, other.updatedAt),
  };
}

/**
 * Chooses the safer, fresher candidate between two versions of a `(routeKey, inputAmountAtomic)` plan:
 * - Same flow (`probeReference` match) where AT LEAST ONE is completed: completed ALWAYS wins and
 *   verified audit fields are preserved atomically.
 * - Same flow where NEITHER is completed: if either snapshot is fail-closed `AMBIGUOUS` (finalized
 *   duplicate transfers on-chain are immutable), `AMBIGUOUS` wins fail-closed over stale attestations!
 *   Otherwise newer `updatedAt` wins.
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

  if (isSameFlow) {
    if (preferred.probeStatus === 'AMBIGUOUS' && fallback.probeStatus !== 'AMBIGUOUS') {
      return applyAmbiguousLock(preferred, {
        checkedAt: preferred.probeCheckedAt ?? preferred.updatedAt,
        detail: preferred.probeDetail,
      });
    }
    if (fallback.probeStatus === 'AMBIGUOUS' && preferred.probeStatus !== 'AMBIGUOUS') {
      return applyAmbiguousLock(fallback, {
        checkedAt: fallback.probeCheckedAt ?? fallback.updatedAt,
        detail: fallback.probeDetail,
      });
    }
  }

  const prefMs = Date.parse(preferred.updatedAt);
  const fallMs = Date.parse(fallback.updatedAt);
  if (Number.isFinite(prefMs) && Number.isFinite(fallMs)) {
    return prefMs >= fallMs ? preferred : fallback;
  }
  return preferred;
}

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
 * Sanitizes legacy snapshots that carried a stale `probeSignature` onto a non-verified status
 * (e.g. an older build's `RPC_UNAVAILABLE` keeping a previous `probeSignature` with a failed timestamp)
 * so failed RPC metadata can NEVER be promoted into a verified receipt!
 */
function sanitizeUnverifiedProbeFields(plan: SafeCashoutPlan): SafeCashoutPlan {
  if (hasVerifiedOnChainProof(plan)) return plan;
  if (plan.probeSignature === null && plan.probeSlot === null) return plan;
  return {
    ...plan,
    probeSignature: null,
    probeSlot: null,
  };
}

/**
 * Reads ONLY legacy records (v2, v3 single, v3 map, v4 map, legacy unscoped v5, and legacy per-flow v5)
 * belonging to ONE specific `(routeKey, inputAmountAtomic)` slot — zero enumeration or cross-route reads!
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
          const clean = sanitizeUnverifiedProbeFields(v3.data);
          recordCompletedFlow(tombstones, clean);
          if (!isSuspiciousLegacyV3Swap(clean)) {
            payable.push(clean);
          }
        }
        continue;
      }
      const v2 = savedPlanV2Schema.safeParse(legacyJson);
      if (v2.success && v2.data.routeKey === routeKey) {
        if (!v2.data.requiresSwap && v2.data.totalSellAmountAtomic === inputAmountAtomic) {
          const migrated = sanitizeUnverifiedProbeFields({
            ...v2.data,
            inputAmountAtomic: v2.data.totalSellAmountAtomic,
            swapAmountConfirmedByUser: true,
          });
          recordCompletedFlow(tombstones, migrated);
          payable.push(migrated);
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
            const clean = sanitizeUnverifiedProbeFields(parsed.data);
            recordCompletedFlow(tombstones, clean);
            if (!rejectSuspicious || !isSuspiciousLegacyV3Swap(clean)) {
              payable.push(clean);
            }
          }
        }
      }
    } catch {
      // Isolate corrupt legacy map JSON
    }
  }

  const legacyUnscopedV5 = readSinglePlanItem(storage, buildPlanSlotItemKey(routeKey, inputAmountAtomic));
  if (legacyUnscopedV5) {
    const clean = sanitizeUnverifiedProbeFields(legacyUnscopedV5);
    recordCompletedFlow(tombstones, clean);
    payable.push(clean);
  }

  return { payable, tombstones };
}

/**
 * Single shared resolver for a flow's canonical earliest completion timestamp AND best completed
 * snapshot across ALL completion stores (`extraCompletedFlows`, `completed_plan_v1`, `completed_flow_v1`,
 * legacy blob, `done_plan_v6`, `plan_v5`, and legacy slot tiers).
 * Automatically derives `slot` from `completed_plan_v1` when `hintSlot` is omitted so ALL read
 * entry points (`getCompletedFlowTimestamp`, `loadCompletedPlanByRef`, `applyCompletedTombstone`,
 * `loadPlanForSlot`) always return the exact same `remainderCompletedAt`!
 */
function resolveCanonicalCompletionForRef(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): { earliestCompletedAt: string | null; bestCompletedPlan: SafeCashoutPlan | null } {
  if (!probeReference) return { earliestCompletedAt: null, bestCompletedPlan: null };

  let earliest: string | null = extraCompletedFlows?.[probeReference] ?? null;
  let bestPlan: SafeCashoutPlan | null = null;

  const mergeCandidatePlan = (cand: SafeCashoutPlan | null) => {
    if (!cand || cand.probeReference !== probeReference || cand.remainderCompletedAt === null) return;
    const clean = sanitizeUnverifiedProbeFields(cand);
    earliest = pickEarliestIso(earliest, clean.remainderCompletedAt);
    bestPlan = bestPlan ? enrichCompletedSameFlowPlan(bestPlan, clean, storage) : clean;
  };

  if (!storage) {
    return { earliestCompletedAt: earliest, bestCompletedPlan: null };
  }

  // 1. Check global per-flow completed receipt
  const globalReceipt = readSinglePlanItem(storage, buildCompletedPlanKey(probeReference));
  mergeCandidatePlan(globalReceipt);

  // 2. Check global 24-byte tombstone & legacy blob
  earliest = pickEarliestIso(earliest, readDirectFlowTombstone(storage, probeReference));
  earliest = pickEarliestIso(earliest, readLegacyBlobTombstoneForRef(storage, probeReference));

  // 3. Determine slot (either explicitly hinted or derived directly from globalReceipt — zero cross-route scan!)
  const resolvedSlot =
    hintSlot ??
    (globalReceipt && globalReceipt.probeReference === probeReference
      ? { routeKey: globalReceipt.routeKey, inputAmountAtomic: globalReceipt.inputAmountAtomic }
      : undefined);

  if (resolvedSlot) {
    mergeCandidatePlan(
      readSinglePlanItem(
        storage,
        buildDonePlanSlotKey(resolvedSlot.routeKey, resolvedSlot.inputAmountAtomic, probeReference),
      ),
    );
    mergeCandidatePlan(
      readSinglePlanItem(
        storage,
        buildPlanSlotItemKey(resolvedSlot.routeKey, resolvedSlot.inputAmountAtomic, probeReference),
      ),
    );
    const { payable, tombstones } = readLegacySlotCandidates(
      storage,
      resolvedSlot.routeKey,
      resolvedSlot.inputAmountAtomic,
    );
    if (tombstones[probeReference]) {
      earliest = pickEarliestIso(earliest, tombstones[probeReference]);
    }
    for (const p of payable) {
      mergeCandidatePlan(p);
    }
  }

  if (bestPlan && earliest) {
    const enriched = enrichCompletedSameFlowPlan(bestPlan, bestPlan, storage);
    bestPlan = {
      ...enriched,
      remainderCompletedAt: earliest,
    };
  }

  return { earliestCompletedAt: earliest, bestCompletedPlan: bestPlan };
}

export function loadCompletedPlanByRef(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): SafeCashoutPlan | null {
  const { earliestCompletedAt, bestCompletedPlan } = resolveCanonicalCompletionForRef(
    storage,
    probeReference,
    extraCompletedFlows,
    hintSlot,
  );
  if (!bestCompletedPlan || !earliestCompletedAt) return null;
  return {
    ...bestCompletedPlan,
    remainderCompletedAt: earliestCompletedAt,
  };
}

export function getCompletedFlowTimestamp(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): string | null {
  return resolveCanonicalCompletionForRef(storage, probeReference, extraCompletedFlows, hintSlot)
    .earliestCompletedAt;
}

/**
 * Enforces flow-level completion (and fail-closed `AMBIGUOUS` lock on uncompleted flows):
 * - Sanitizes any legacy non-verified `probeSignature` BEFORE promoting status so failed RPC
 *   snapshots can NEVER become verified receipts.
 * - Uses real recorded `creditAttestedAt` when available, falling back to `earliestCompletedAt`
 *   ONLY when `creditAttestedAt` is missing.
 */
export function applyCompletedTombstone(
  plan: SafeCashoutPlan | null,
  tombstones: CompletedFlowsMap,
  storage?: StorageLike | null,
): SafeCashoutPlan | null {
  if (!plan) return null;

  const cleanInput = sanitizeUnverifiedProbeFields(plan);
  const { earliestCompletedAt, bestCompletedPlan } = resolveCanonicalCompletionForRef(
    storage ?? null,
    cleanInput.probeReference,
    tombstones,
    { routeKey: cleanInput.routeKey, inputAmountAtomic: cleanInput.inputAmountAtomic },
  );

  if (!earliestCompletedAt) {
    // If uncompleted, enforce any recorded fail-closed AMBIGUOUS lock for this probeReference
    const amb = readAmbiguousFact(storage ?? null, cleanInput.probeReference);
    if (amb) {
      return applyAmbiguousLock(cleanInput, amb);
    }
    return cleanInput;
  }

  if (bestCompletedPlan) {
    const merged = enrichCompletedSameFlowPlan(bestCompletedPlan, cleanInput, storage);
    return {
      ...merged,
      remainderCompletedAt: earliestCompletedAt,
    };
  }

  // Bare tombstone stamp (no completed plan JSON on disk): clear any unverified probe fields!
  const proof = choosePreferredProofFact(
    readProofFact(storage ?? null, cleanInput.probeReference),
    extractProofFact(cleanInput),
  );
  const realAttested = pickEarliestIso(
    readAttestedFact(storage ?? null, cleanInput.probeReference),
    cleanInput.creditAttestedAt,
  );
  const remSig = readRemSigFact(storage ?? null, cleanInput.probeReference) ?? cleanInput.remainderSentSignature;

  const completedMs = Date.parse(earliestCompletedAt);
  const updatedMs = Date.parse(cleanInput.updatedAt);
  const nextUpdatedAt =
    Number.isFinite(completedMs) && (!Number.isFinite(updatedMs) || completedMs > updatedMs)
      ? earliestCompletedAt
      : cleanInput.updatedAt;

  return {
    ...cleanInput,
    probeStatus: 'CREDIT_USER_ATTESTED',
    probeSignature: proof ? proof.probeSignature : null,
    probeSlot: proof ? proof.probeSlot : null,
    probeCheckedAt: proof ? proof.probeCheckedAt : null,
    probeDetail: proof ? proof.probeDetail : cleanInput.probeDetail,
    creditAttestedAt: realAttested ?? earliestCompletedAt,
    remainderSentSignature: remSig,
    remainderCompletedAt: earliestCompletedAt,
    updatedAt: nextUpdatedAt,
  };
}

function collectSlotItemKeysForFullScan(storage: StorageLike): Set<string> {
  const keys = new Set<string>();

  try {
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (!k) continue;
        if (
          k.startsWith(DRAFT_PLAN_SLOT_KEY_PREFIX) ||
          k.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) ||
          k.startsWith(PLAN_SLOT_KEY_PREFIX)
        ) {
          keys.add(k);
        } else if (k.startsWith(ACTIVE_FLOW_REF_KEY_PREFIX)) {
          const slotKey = k.slice(ACTIVE_FLOW_REF_KEY_PREFIX.length);
          const ref = storage.getItem(k);
          if (slotKey && ref) {
            keys.add(`${DONE_PLAN_SLOT_KEY_PREFIX}${slotKey}::${ref}`);
            keys.add(`${DRAFT_PLAN_SLOT_KEY_PREFIX}${slotKey}::${ref}`);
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
              keys.add(entry);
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
        } else if (k.startsWith(COMPLETED_PLAN_KEY_PREFIX) || k.startsWith(DONE_PLAN_SLOT_KEY_PREFIX)) {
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

  for (const itemKey of collectSlotItemKeysForFullScan(storage)) {
    const slotPlan = readSinglePlanItem(storage, itemKey);
    if (slotPlan) {
      recordCompletedFlow(tombstones, slotPlan);
    }
  }

  return tombstones;
}

/**
 * Persists independent immutable completion keys (`takehome_completed_flow_v1:<ref>`,
 * `takehome_completed_plan_v1:<ref>`, plus single-fact atomic audit keys).
 * For `mode === 'real'`, requires `hasVerifiedOnChainProof(plan)` UNCONDITIONALLY before writing
 * `takehome_completed_plan_v1:<ref>` so bare-tombstone syntheses can NEVER write full receipts!
 */
function persistIndependentCompletion(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  realAttestedAt: string | null,
): boolean {
  if (!storage || !plan.probeReference || plan.remainderCompletedAt === null) return false;
  const ref = plan.probeReference;
  const flowKey = buildCompletedFlowKey(ref);
  const planKey = buildCompletedPlanKey(ref);

  // Persist disjoint single-fact atomic audit keys first (never written with null, zero cross-field clobbering!)
  writeProofFact(storage, ref, extractProofFact(plan));
  writeAttestedFact(storage, ref, realAttestedAt);
  writeRemSigFact(storage, ref, plan.remainderSentSignature);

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

  // Real-mode receipts MUST possess a verified on-chain proof unconditionally!
  const canWriteFullReceipt =
    plan.mode === 'simulated_walkthrough' ? true : hasVerifiedOnChainProof(plan);

  let planKeyDurable = false;
  if (!canWriteFullReceipt) {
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
        existingPlan = sanitizeUnverifiedProbeFields(parsed.data);
      }
    }
    const mergedCompleted = existingPlan
      ? enrichCompletedSameFlowPlan(existingPlan, plan, storage)
      : enrichCompletedSameFlowPlan(plan, plan, storage);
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

function registerItemInFallbackIndex(storage: StorageLike, itemKey: string): void {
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

  const slotItemKeys = collectSlotItemKeysForFullScan(storage);
  for (const legacySlotKey of Object.keys(map)) {
    slotItemKeys.add(`${PLAN_SLOT_KEY_PREFIX}${legacySlotKey}`);
    try {
      const activeRef = storage.getItem(`${ACTIVE_FLOW_REF_KEY_PREFIX}${legacySlotKey}`);
      if (activeRef) {
        slotItemKeys.add(`${DONE_PLAN_SLOT_KEY_PREFIX}${legacySlotKey}::${activeRef}`);
        slotItemKeys.add(`${DRAFT_PLAN_SLOT_KEY_PREFIX}${legacySlotKey}::${activeRef}`);
        slotItemKeys.add(`${PLAN_SLOT_KEY_PREFIX}${legacySlotKey}::${activeRef}`);
      }
    } catch {
      // Ignore storage read error
    }
  }
  for (const itemKey of slotItemKeys) {
    const slotPlan = readSinglePlanItem(storage, itemKey);
    if (slotPlan) {
      mergeIntoPlanMap(map, slotPlan, tombstones, storage);
    }
  }

  return map;
}

function readAllPerFlowRecordsForRefInSlot(
  storage: StorageLike,
  routeKey: string,
  inputAmountAtomic: string,
  probeReference: string,
): SafeCashoutPlan[] {
  const found: SafeCashoutPlan[] = [];
  const doneV6 = readSinglePlanItem(storage, buildDonePlanSlotKey(routeKey, inputAmountAtomic, probeReference));
  if (doneV6) found.push(sanitizeUnverifiedProbeFields(doneV6));
  const draftV6 = readSinglePlanItem(storage, buildDraftPlanSlotKey(routeKey, inputAmountAtomic, probeReference));
  if (draftV6) found.push(sanitizeUnverifiedProbeFields(draftV6));
  const legacyPerFlowV5 = readSinglePlanItem(
    storage,
    buildPlanSlotItemKey(routeKey, inputAmountAtomic, probeReference),
  );
  if (legacyPerFlowV5) found.push(sanitizeUnverifiedProbeFields(legacyPerFlowV5));
  return found;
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

  const knownRefs = new Set<string>(candidates.map((c) => c.probeReference));
  try {
    const activeRef = storage.getItem(buildActiveFlowRefKey(routeKey, inputAmountAtomic));
    if (activeRef && activeRef.length > 0) {
      knownRefs.add(activeRef);
    }
  } catch {
    // Isolate storage read error
  }

  for (const ref of knownRefs) {
    for (const rec of readAllPerFlowRecordsForRefInSlot(storage, routeKey, inputAmountAtomic, ref)) {
      recordCompletedFlow(tombstones, rec);
      candidates.push(rec);
    }
  }

  let best: SafeCashoutPlan | null = null;
  for (const cand of candidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage);
    best = selectPreferredPlan(stamped, best);
  }
  return best;
}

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
 * Persists `plan` with disjoint draft vs. completed keys and single-fact atomic audit keys:
 * - Uncompleted plans write ONLY to `takehome_draft_v6:<slot>::<ref>` (never touching `takehome_done_plan_v6:<slot>::<ref>`).
 * - Completed plans write to `takehome_done_plan_v6:<slot>::<ref>` + atomic single-fact keys.
 * - `AMBIGUOUS` locks uncompleted flows fail-closed across tabs (`takehome_fact_ambiguous_v1:<ref>`).
 * - `activeRefKey` only advances after verifying the target flow's record is actually readable back on disk!
 */
export function savePlanToStorage(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan {
  const cleanIncoming = sanitizeUnverifiedProbeFields(plan);
  const draftKey = buildDraftPlanSlotKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, cleanIncoming.probeReference);
  const doneKey = buildDonePlanSlotKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, cleanIncoming.probeReference);
  const activeRefKey = buildActiveFlowRefKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic);
  const tombstones: CompletedFlowsMap = { ...(extraCompletedFlows ?? {}) };

  if (!storage) {
    return applyCompletedTombstone(cleanIncoming, tombstones, null) ?? cleanIncoming;
  }

  // 1. Read ONLY this slot's candidates (legacy + current activeRef + own ref)
  const { payable: slotCandidates, tombstones: legacyTombstones } = readLegacySlotCandidates(
    storage,
    cleanIncoming.routeKey,
    cleanIncoming.inputAmountAtomic,
  );
  for (const [ref, ts] of Object.entries(legacyTombstones)) {
    const earliest = pickEarliestIso(tombstones[ref] ?? null, ts);
    if (earliest) tombstones[ref] = earliest;
  }

  let previousActiveRef: string | null = null;
  try {
    previousActiveRef = storage.getItem(activeRefKey);
    if (previousActiveRef && previousActiveRef.length > 0 && previousActiveRef !== cleanIncoming.probeReference) {
      for (const rec of readAllPerFlowRecordsForRefInSlot(
        storage,
        cleanIncoming.routeKey,
        cleanIncoming.inputAmountAtomic,
        previousActiveRef,
      )) {
        recordCompletedFlow(tombstones, rec);
        slotCandidates.push(rec);
      }
    }
  } catch {
    // Isolate storage read error
  }

  const ownExistingRecords = readAllPerFlowRecordsForRefInSlot(
    storage,
    cleanIncoming.routeKey,
    cleanIncoming.inputAmountAtomic,
    cleanIncoming.probeReference,
  );
  for (const rec of ownExistingRecords) {
    recordCompletedFlow(tombstones, rec);
  }

  const sameFlowCandidates = [
    ...ownExistingRecords,
    ...slotCandidates.filter((c) => c.probeReference === cleanIncoming.probeReference),
  ];
  let sameFlowDisk: SafeCashoutPlan | null = null;
  for (const cand of sameFlowCandidates) {
    sameFlowDisk = selectPreferredPlan(sameFlowDisk, cand);
  }

  // 2. Check if this probeReference was ALREADY completed on disk/memory BEFORE this write
  const priorCompletedAt = getCompletedFlowTimestamp(storage, cleanIncoming.probeReference, tombstones, {
    routeKey: cleanIncoming.routeKey,
    inputAmountAtomic: cleanIncoming.inputAmountAtomic,
  });

  // 3. Enforce fail-closed AMBIGUOUS lock across tabs if flow was NOT already completed
  if (!priorCompletedAt) {
    if (cleanIncoming.probeStatus === 'AMBIGUOUS') {
      writeAmbiguousFact(storage, cleanIncoming.probeReference, {
        checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
        detail: cleanIncoming.probeDetail,
      });
    }
    const existingAmb =
      readAmbiguousFact(storage, cleanIncoming.probeReference) ??
      (sameFlowDisk?.probeStatus === 'AMBIGUOUS'
        ? { checkedAt: sameFlowDisk.probeCheckedAt ?? sameFlowDisk.updatedAt, detail: sameFlowDisk.probeDetail }
        : null);
    if (existingAmb && cleanIncoming.probeStatus !== 'AMBIGUOUS') {
      const lockedPlan = applyAmbiguousLock(cleanIncoming, existingAmb);
      let ownReadable = false;
      try {
        storage.setItem(draftKey, JSON.stringify(lockedPlan));
        registerItemInFallbackIndex(storage, draftKey);
        ownReadable = readSinglePlanItem(storage, draftKey) !== null;
      } catch {
        ownReadable = readSinglePlanItem(storage, draftKey) !== null;
      }
      if (ownReadable && (!previousActiveRef || previousActiveRef === lockedPlan.probeReference)) {
        try {
          storage.setItem(activeRefKey, lockedPlan.probeReference);
        } catch {
          // Ignore storage quota / security errors
        }
      }
      return lockedPlan;
    }
  }

  // 4. Record atomic verified proof / real attestation facts whenever genuinely present on incoming plan
  if (hasVerifiedOnChainProof(cleanIncoming)) {
    writeProofFact(storage, cleanIncoming.probeReference, extractProofFact(cleanIncoming));
  }
  const realAttestedAt =
    cleanIncoming.probeStatus === 'CREDIT_USER_ATTESTED' && cleanIncoming.creditAttestedAt
      ? cleanIncoming.creditAttestedAt
      : sameFlowDisk?.creditAttestedAt ?? null;
  if (cleanIncoming.probeStatus === 'CREDIT_USER_ATTESTED' && cleanIncoming.creditAttestedAt) {
    writeAttestedFact(storage, cleanIncoming.probeReference, cleanIncoming.creditAttestedAt);
  }
  if (cleanIncoming.remainderSentSignature) {
    writeRemSigFact(storage, cleanIncoming.probeReference, cleanIncoming.remainderSentSignature);
  }

  const preMergedOwn = sameFlowDisk ? selectPreferredPlan(cleanIncoming, sameFlowDisk) ?? cleanIncoming : cleanIncoming;
  const effectivePlan = applyCompletedTombstone(preMergedOwn, tombstones, storage) ?? preMergedOwn;

  // 5. Write to COMPLETELY SEPARATE keys for completed (`doneKey`) vs. uncompleted (`draftKey`)!
  let ownRecordDurable = false;
  if (cleanIncoming.remainderCompletedAt !== null && effectivePlan.remainderCompletedAt !== null) {
    recordCompletedFlow(tombstones, effectivePlan);
    persistIndependentCompletion(storage, effectivePlan, realAttestedAt);
    const latestDone = readSinglePlanItem(storage, doneKey);
    const mergedDone = latestDone
      ? enrichCompletedSameFlowPlan(latestDone, effectivePlan, storage)
      : enrichCompletedSameFlowPlan(effectivePlan, effectivePlan, storage);
    try {
      storage.setItem(doneKey, JSON.stringify(mergedDone));
      registerItemInFallbackIndex(storage, doneKey);
    } catch {
      // Ignore storage quota / security errors
    }
    const readBackDone = readSinglePlanItem(storage, doneKey);
    ownRecordDurable = Boolean(readBackDone && readBackDone.remainderCompletedAt !== null);
  } else if (effectivePlan.remainderCompletedAt === null) {
    // Uncompleted snapshot writes ONLY to `draftKey` — NEVER touches `doneKey` or completion keys!
    try {
      storage.setItem(draftKey, JSON.stringify(effectivePlan));
      registerItemInFallbackIndex(storage, draftKey);
    } catch {
      // Ignore storage quota / security errors
    }
    ownRecordDurable = readSinglePlanItem(storage, draftKey) !== null;
  } else {
    // Incoming was uncompleted, stamped completed by an existing tombstone/done record already on disk
    ownRecordDurable =
      readSinglePlanItem(storage, doneKey) !== null ||
      ownExistingRecords.some((r) => r.remainderCompletedAt !== null);
  }

  const finalOwnPlan = applyCompletedTombstone(effectivePlan, tombstones, storage) ?? effectivePlan;

  // 6. Do NOT advance `activeRefKey` if our own record failed to persist on disk (prevents pointing at null!)
  if (!ownRecordDurable) {
    return finalOwnPlan;
  }

  // 7. Verify every completed candidate from a different flow in this slot is durably preserved before switching activeRefKey
  for (const cand of slotCandidates) {
    const stampedCand = applyCompletedTombstone(cand, tombstones, storage) ?? cand;
    if (stampedCand.remainderCompletedAt !== null && stampedCand.probeReference !== finalOwnPlan.probeReference) {
      const candRealAttested = cand.creditAttestedAt;
      const independentOk = persistIndependentCompletion(storage, stampedCand, candRealAttested);
      const candDone = readSinglePlanItem(
        storage,
        buildDonePlanSlotKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, stampedCand.probeReference),
      );
      const candLegacyV5 = readSinglePlanItem(
        storage,
        buildPlanSlotItemKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, stampedCand.probeReference),
      );
      const perFlowDurable = Boolean(
        (candDone && candDone.remainderCompletedAt !== null) ||
          (candLegacyV5 && candLegacyV5.remainderCompletedAt !== null),
      );
      if (!independentOk && !perFlowDurable) {
        return finalOwnPlan;
      }
    }
  }

  // 8. Advance active-flow pointer ONLY if finalOwnPlan beats the current best slot candidate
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
