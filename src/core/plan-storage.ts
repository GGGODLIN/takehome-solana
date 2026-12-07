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
 * Disjoint single-fact atomic audit keys per `probeReference` (plus 16 deterministic time-sharded
 * subkeys so concurrent tabs with different timestamps write to completely different keys without
 * read-modify-write races and without needing `storage.key()` enumeration):
 */
export const FACT_PROOF_KEY_PREFIX = 'takehome_fact_proof_v1:';
export const FACT_ATTESTED_KEY_PREFIX = 'takehome_fact_attested_v1:';
export const FACT_DONE_TS_KEY_PREFIX = 'takehome_fact_done_ts_v1:';
export const FACT_REMSIG_KEY_PREFIX = 'takehome_fact_remsig_v1:';
export const FACT_AMBIGUOUS_KEY_PREFIX = 'takehome_fact_ambiguous_v1:';

const TIME_SHARD_COUNT = 16;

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

/**
 * Computes two orthogonal 0..15 shard indices (minute shard + second/hash shard) from a timestamp
 * so concurrent workers writing different timestamps land in disjoint keys without overwriting each other!
 */
function computeTimeShards(iso: string | null | undefined): number[] {
  if (!iso || iso.length === 0) return [0];
  const ms = Date.parse(iso);
  if (Number.isFinite(ms)) {
    const minShard = ((Math.floor(ms / 60_000) % TIME_SHARD_COUNT) + TIME_SHARD_COUNT) % TIME_SHARD_COUNT;
    const secShard = ((Math.floor(ms / 1_000) % TIME_SHARD_COUNT) + TIME_SHARD_COUNT) % TIME_SHARD_COUNT;
    const subShard = ((ms % TIME_SHARD_COUNT) + TIME_SHARD_COUNT) % TIME_SHARD_COUNT;
    return Array.from(new Set([minShard, secShard, subShard]));
  }
  let h = 2166136261;
  for (let i = 0; i < iso.length; i += 1) {
    h ^= iso.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return [(h >>> 0) % TIME_SHARD_COUNT];
}

function hasVerifiedOnChainProof(plan: SafeCashoutPlan): boolean {
  return (
    plan.probeSignature !== null &&
    plan.probeSignature.length > 0 &&
    (plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' || plan.probeStatus === 'CREDIT_USER_ATTESTED')
  );
}

/**
 * Returns a genuine recorded `creditAttestedAt` ONLY when the snapshot actually passed Step 2
 * verification (`probeSignature !== null`), distinguishing real human attestations from
 * bare-tombstone fallback timestamps synthesized on unverified Step 2 snapshots!
 */
function extractRealAttestedAt(plan: SafeCashoutPlan): string | null {
  if (!hasVerifiedOnChainProof(plan)) return null;
  if (plan.probeStatus !== 'CREDIT_USER_ATTESTED') return null;
  return plan.creditAttestedAt;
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

function parseProofFactRaw(raw: string | null): VerifiedProofFact | null {
  if (!raw) return null;
  try {
    const parsed = verifiedProofFactSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function readProofFact(storage: StorageLike | null, probeReference: string): VerifiedProofFact | null {
  if (!storage || !probeReference) return null;
  let best: VerifiedProofFact | null = null;
  try {
    best = choosePreferredProofFact(best, parseProofFactRaw(storage.getItem(`${FACT_PROOF_KEY_PREFIX}${probeReference}`)));
  } catch {
    // Isolate storage read error
  }
  for (let i = 0; i < TIME_SHARD_COUNT; i += 1) {
    try {
      const sharded = parseProofFactRaw(storage.getItem(`${FACT_PROOF_KEY_PREFIX}${probeReference}:${i}`));
      best = choosePreferredProofFact(best, sharded);
    } catch {
      // Isolate storage read error
    }
  }
  return best;
}

function writeProofFact(storage: StorageLike | null, probeReference: string, fact: VerifiedProofFact | null): void {
  if (!storage || !probeReference || !fact) return;
  const serialized = JSON.stringify(fact);
  // 1. Write time-sharded subkeys first (disjoint across different timestamps -> immune to concurrent overwrite!)
  for (const shard of computeTimeShards(fact.probeCheckedAt)) {
    const shardKey = `${FACT_PROOF_KEY_PREFIX}${probeReference}:${shard}`;
    try {
      const existing = parseProofFactRaw(storage.getItem(shardKey));
      const chosen = choosePreferredProofFact(existing, fact);
      if (!existing || chosen !== existing) {
        storage.setItem(shardKey, JSON.stringify(chosen));
      }
    } catch {
      // Ignore storage quota / security errors
    }
  }
  // 2. Also update primary summary key
  const primaryKey = `${FACT_PROOF_KEY_PREFIX}${probeReference}`;
  try {
    const existing = parseProofFactRaw(storage.getItem(primaryKey));
    const chosen = choosePreferredProofFact(existing, fact);
    if (!existing) {
      storage.setItem(primaryKey, serialized);
    } else if (chosen !== existing) {
      storage.setItem(primaryKey, JSON.stringify(chosen));
    }
  } catch {
    // Ignore storage quota / security errors
  }
}

function readAttestedFact(storage: StorageLike | null, probeReference: string): string | null {
  if (!storage || !probeReference) return null;
  let best: string | null = null;
  try {
    const primary = storage.getItem(`${FACT_ATTESTED_KEY_PREFIX}${probeReference}`);
    if (primary && primary.length > 0) best = pickEarliestIso(best, primary);
  } catch {
    // Isolate storage read error
  }
  for (let i = 0; i < TIME_SHARD_COUNT; i += 1) {
    try {
      const sharded = storage.getItem(`${FACT_ATTESTED_KEY_PREFIX}${probeReference}:${i}`);
      if (sharded && sharded.length > 0) best = pickEarliestIso(best, sharded);
    } catch {
      // Isolate storage read error
    }
  }
  return best;
}

function writeAttestedFact(storage: StorageLike | null, probeReference: string, creditAttestedAt: string | null): void {
  if (!storage || !probeReference || !creditAttestedAt) return;
  for (const shard of computeTimeShards(creditAttestedAt)) {
    const shardKey = `${FACT_ATTESTED_KEY_PREFIX}${probeReference}:${shard}`;
    try {
      const existing = storage.getItem(shardKey);
      const chosen = pickEarliestIso(existing, creditAttestedAt) ?? creditAttestedAt;
      if (!existing || existing !== chosen) {
        storage.setItem(shardKey, chosen);
      }
    } catch {
      // Ignore storage quota / security errors
    }
  }
  const key = `${FACT_ATTESTED_KEY_PREFIX}${probeReference}`;
  try {
    const existing = storage.getItem(key);
    const chosen = pickEarliestIso(existing, creditAttestedAt) ?? creditAttestedAt;
    if (!existing || existing !== chosen) {
      storage.setItem(key, chosen);
    }
  } catch {
    // Ignore storage quota / security errors
  }
}

function readShardedDoneTimestamp(storage: StorageLike | null, probeReference: string): string | null {
  if (!storage || !probeReference) return null;
  let best: string | null = null;
  for (let i = 0; i < TIME_SHARD_COUNT; i += 1) {
    try {
      const sharded = storage.getItem(`${FACT_DONE_TS_KEY_PREFIX}${probeReference}:${i}`);
      if (sharded && sharded.length > 0) best = pickEarliestIso(best, sharded);
    } catch {
      // Isolate storage read error
    }
  }
  return best;
}

function writeShardedDoneTimestamp(storage: StorageLike | null, probeReference: string, completedAt: string | null): void {
  if (!storage || !probeReference || !completedAt) return;
  for (const shard of computeTimeShards(completedAt)) {
    const shardKey = `${FACT_DONE_TS_KEY_PREFIX}${probeReference}:${shard}`;
    try {
      const existing = storage.getItem(shardKey);
      const chosen = pickEarliestIso(existing, completedAt) ?? completedAt;
      if (!existing || existing !== chosen) {
        storage.setItem(shardKey, chosen);
      }
    } catch {
      // Ignore storage quota / security errors
    }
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
 * Enriches a COMPLETED flow across two snapshots of the SAME `probeReference`:
 * - Uses time-sharded atomic proof facts so concurrent completed writes never lose an earlier `probeCheckedAt`.
 * - Uses ONLY genuine verified `creditAttestedAt` (`extractRealAttestedAt`), falling back to
 *   `remainderCompletedAt` ONLY when no real verified attestation timestamp exists.
 * - Preserves `updatedAt` from completed snapshots (unless `allowDraftUpdatedAt` is explicitly set for legacy v4 tier promotion).
 */
function enrichCompletedSameFlowPlan(
  winner: SafeCashoutPlan,
  other: SafeCashoutPlan,
  storage?: StorageLike | null,
  allowDraftUpdatedAt = false,
): SafeCashoutPlan {
  const ref = winner.probeReference;
  const diskProof = readProofFact(storage ?? null, ref);
  const proof = choosePreferredProofFact(
    diskProof,
    choosePreferredProofFact(extractProofFact(winner), extractProofFact(other)),
  );

  const remainderCompletedAt = pickEarliestIso(
    readShardedDoneTimestamp(storage ?? null, ref),
    pickEarliestIso(winner.remainderCompletedAt, other.remainderCompletedAt),
  );
  const realAttested = pickEarliestIso(
    readAttestedFact(storage ?? null, ref),
    pickEarliestIso(extractRealAttestedAt(winner), extractRealAttestedAt(other)),
  );
  const creditAttestedAt = realAttested ?? remainderCompletedAt;
  const remainderSentSignature =
    readRemSigFact(storage ?? null, ref) ?? winner.remainderSentSignature ?? other.remainderSentSignature;

  let nextUpdatedAt = winner.updatedAt;
  if (allowDraftUpdatedAt || (winner.remainderCompletedAt !== null && other.remainderCompletedAt !== null)) {
    nextUpdatedAt = pickLatestIso(winner.updatedAt, other.updatedAt);
  } else if (winner.remainderCompletedAt === null && other.remainderCompletedAt !== null) {
    nextUpdatedAt = other.updatedAt;
  }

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
    updatedAt: nextUpdatedAt,
  };
}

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

function sanitizeUnverifiedProbeFields(plan: SafeCashoutPlan): SafeCashoutPlan {
  if (hasVerifiedOnChainProof(plan)) return plan;
  if (plan.probeSignature === null && plan.probeSlot === null) return plan;
  return {
    ...plan,
    probeSignature: null,
    probeSlot: null,
  };
}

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

function normalizeFallbackIndexEntry(entry: string): string {
  const hasKnownPrefix =
    entry.startsWith(DRAFT_PLAN_SLOT_KEY_PREFIX) ||
    entry.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) ||
    entry.startsWith(PLAN_SLOT_KEY_PREFIX);
  return hasKnownPrefix ? entry : `${PLAN_SLOT_KEY_PREFIX}${entry}`;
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
              keys.add(normalizeFallbackIndexEntry(entry));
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
 * Single shared resolver for a flow's canonical earliest completion timestamp AND best completed
 * snapshot across ALL completion stores.
 * - When `hintSlot` is provided (or `completed_plan_v1` is present), resolves in O(1) with ZERO
 *   `storage.key()` calls and ZERO cross-route reads.
 * - When `hintSlot` is omitted AND `completed_plan_v1` failed quota, falls back to scanning keys
 *   ending with `::${probeReference}` (and legacy tiers) so ref-only callers (`getCompletedFlowTimestamp`,
 *   `loadCompletedPlanByRef`) still find `done_plan_v6` and never diverge!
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

  // 2. Check global 24-byte tombstone, sharded done timestamps, & legacy blob
  earliest = pickEarliestIso(earliest, readDirectFlowTombstone(storage, probeReference));
  earliest = pickEarliestIso(earliest, readShardedDoneTimestamp(storage, probeReference));
  earliest = pickEarliestIso(earliest, readLegacyBlobTombstoneForRef(storage, probeReference));

  // 3. Determine slot (explicitly hinted or derived from globalReceipt — O(1), zero cross-route scan!)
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
  } else {
    // Ref-only caller without hintSlot and without globalReceipt (e.g. global keys hit quota):
    // discover matching `::probeReference` slot keys so ref-only callers never diverge from slot callers!
    const refSuffix = `::${probeReference}`;
    for (const itemKey of collectSlotItemKeysForFullScan(storage)) {
      if (itemKey.endsWith(refSuffix) || !itemKey.includes('::', PLAN_SLOT_KEY_PREFIX.length + 1)) {
        mergeCandidatePlan(readSinglePlanItem(storage, itemKey));
      }
    }
    for (const legacyKey of LEGACY_STORAGE_KEYS_ASC) {
      try {
        const raw = storage.getItem(legacyKey);
        if (!raw) continue;
        const json: unknown = JSON.parse(raw);
        const v3 = savedPlanV3Schema.safeParse(json);
        if (v3.success) {
          mergeCandidatePlan(v3.data);
          continue;
        }
        const v2 = savedPlanV2Schema.safeParse(json);
        if (v2.success && v2.data.probeReference === probeReference && v2.data.remainderCompletedAt) {
          earliest = pickEarliestIso(earliest, v2.data.remainderCompletedAt);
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
            if (parsed.success) mergeCandidatePlan(parsed.data);
          }
        }
      } catch {
        // Isolate corrupt legacy map
      }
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
 * Enforces flow-level completion (and fail-closed `AMBIGUOUS` lock on uncompleted flows),
 * folding `plan.remainderCompletedAt` into the earliest completion timestamp calculation.
 */
export function applyCompletedTombstone(
  plan: SafeCashoutPlan | null,
  tombstones: CompletedFlowsMap,
  storage?: StorageLike | null,
  allowDraftUpdatedAt = false,
): SafeCashoutPlan | null {
  if (!plan) return null;

  const cleanInput = sanitizeUnverifiedProbeFields(plan);
  const { earliestCompletedAt: diskEarliest, bestCompletedPlan } = resolveCanonicalCompletionForRef(
    storage ?? null,
    cleanInput.probeReference,
    tombstones,
    { routeKey: cleanInput.routeKey, inputAmountAtomic: cleanInput.inputAmountAtomic },
  );
  const earliestCompletedAt = pickEarliestIso(cleanInput.remainderCompletedAt, diskEarliest);

  if (!earliestCompletedAt) {
    const amb = readAmbiguousFact(storage ?? null, cleanInput.probeReference);
    if (amb) {
      return applyAmbiguousLock(cleanInput, amb);
    }
    return cleanInput;
  }

  if (bestCompletedPlan) {
    const merged = enrichCompletedSameFlowPlan(bestCompletedPlan, cleanInput, storage, allowDraftUpdatedAt);
    return {
      ...merged,
      remainderCompletedAt: earliestCompletedAt,
    };
  }

  const proof = choosePreferredProofFact(
    readProofFact(storage ?? null, cleanInput.probeReference),
    extractProofFact(cleanInput),
  );
  const realAttested = pickEarliestIso(
    readAttestedFact(storage ?? null, cleanInput.probeReference),
    extractRealAttestedAt(cleanInput),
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

function persistIndependentCompletion(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  realAttestedAt: string | null,
): boolean {
  if (!storage || !plan.probeReference || plan.remainderCompletedAt === null) return false;
  const ref = plan.probeReference;
  const flowKey = buildCompletedFlowKey(ref);
  const planKey = buildCompletedPlanKey(ref);

  writeProofFact(storage, ref, extractProofFact(plan));
  writeAttestedFact(storage, ref, realAttestedAt);
  writeShardedDoneTimestamp(storage, ref, plan.remainderCompletedAt);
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
  allowDraftUpdatedAt = false,
): void {
  const stampedIncoming = applyCompletedTombstone(incoming, tombstones, storage, allowDraftUpdatedAt) ?? incoming;
  const key = buildPlanStorageKey(stampedIncoming.routeKey, stampedIncoming.inputAmountAtomic);
  const existing = applyCompletedTombstone(map[key] ?? null, tombstones, storage, allowDraftUpdatedAt);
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
          mergeIntoPlanMap(map, v3.data, tombstones, storage, true);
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
        mergeIntoPlanMap(map, migrated, tombstones, storage, true);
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
            mergeIntoPlanMap(map, parsed.data, tombstones, storage, true);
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
            mergeIntoPlanMap(map, parsed.data, tombstones, storage, true);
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
      mergeIntoPlanMap(map, slotPlan, tombstones, storage, false);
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
 * Directly loads the authoritative state for ONE specific `probeReference` in a slot, independent
 * of whether `activeRefKey` has already moved to a newer flow B!
 * Used by live cross-tab synchronization, credit attestation, completion, and payment click guards
 * so a stale tab displaying Flow A ALWAYS sees Flow A's own `AMBIGUOUS` lock or completion state!
 */
export function loadPlanForReference(
  storage: StorageLike | null,
  routeKey: string,
  inputAmountAtomic: string,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan | null {
  if (!storage || !probeReference) return null;

  const { payable: legacyPayable, tombstones } = readLegacySlotCandidates(storage, routeKey, inputAmountAtomic);
  if (extraCompletedFlows) {
    for (const [ref, ts] of Object.entries(extraCompletedFlows)) {
      const earliest = pickEarliestIso(tombstones[ref] ?? null, ts);
      if (earliest) tombstones[ref] = earliest;
    }
  }

  const sameRefCandidates: SafeCashoutPlan[] = [
    ...legacyPayable.filter((c) => c.probeReference === probeReference),
    ...readAllPerFlowRecordsForRefInSlot(storage, routeKey, inputAmountAtomic, probeReference),
  ];
  for (const rec of sameRefCandidates) {
    recordCompletedFlow(tombstones, rec);
  }

  const { earliestCompletedAt, bestCompletedPlan } = resolveCanonicalCompletionForRef(
    storage,
    probeReference,
    tombstones,
    { routeKey, inputAmountAtomic },
  );
  if (earliestCompletedAt && bestCompletedPlan) {
    let enriched = bestCompletedPlan;
    for (const cand of sameRefCandidates) {
      enriched = enrichCompletedSameFlowPlan(enriched, cand, storage);
    }
    return {
      ...enriched,
      remainderCompletedAt: earliestCompletedAt,
    };
  }

  let best: SafeCashoutPlan | null = null;
  for (const cand of sameRefCandidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage);
    best = selectPreferredPlan(stamped, best);
  }
  if (best) {
    const amb = readAmbiguousFact(storage, probeReference);
    if (amb && best.remainderCompletedAt === null) {
      return applyAmbiguousLock(best, amb);
    }
  }
  return best;
}

/**
 * Loads the authoritative active plan for ONE `(routeKey, inputAmountAtomic)` slot in O(1) WITHOUT scanning,
 * enumerating, or reading ANY other route's keys.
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

  let hasExplicitActiveV5OrV6 = false;
  let activeRef: string | null = null;
  try {
    activeRef = storage.getItem(buildActiveFlowRefKey(routeKey, inputAmountAtomic));
  } catch {
    activeRef = null;
  }

  const v6Candidates: SafeCashoutPlan[] = [];
  const knownRefs = new Set<string>(legacyCandidates.map((c) => c.probeReference));
  if (activeRef && activeRef.length > 0) {
    knownRefs.add(activeRef);
  }

  for (const ref of knownRefs) {
    const perFlowRecs = readAllPerFlowRecordsForRefInSlot(storage, routeKey, inputAmountAtomic, ref);
    if (perFlowRecs.length > 0 && ref === activeRef) {
      hasExplicitActiveV5OrV6 = true;
    }
    for (const rec of perFlowRecs) {
      recordCompletedFlow(tombstones, rec);
      v6Candidates.push(rec);
    }
  }

  let best: SafeCashoutPlan | null = null;
  // Legacy v2/v3/v4 candidates may promote draft updatedAt ONLY when no v5/v6 active pointer exists yet
  for (const cand of legacyCandidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage, !hasExplicitActiveV5OrV6);
    best = selectPreferredPlan(stamped, best);
  }
  for (const cand of v6Candidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage, false);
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

  // 1. Check whether this probeReference was ALREADY completed BEFORE this call (never pre-seed incoming completion!)
  const priorCompletedAt = getCompletedFlowTimestamp(storage, cleanIncoming.probeReference, tombstones, {
    routeKey: cleanIncoming.routeKey,
    inputAmountAtomic: cleanIncoming.inputAmountAtomic,
  });

  // 2. Enforce fail-closed AMBIGUOUS lock across tabs if flow was NOT already completed prior to this call
  //    (even if a stale tab attempts `markRemainderCompleted` before receiving StorageEvent!)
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

  // 3. If incoming is a stale UNCOMPLETED draft (`remainderCompletedAt === null`) for an ALREADY-COMPLETED flow,
  //    return the enriched completed plan immediately WITHOUT writing `draftKey` and WITHOUT stealing `activeRefKey`
  //    back from any newer flow B!
  if (cleanIncoming.remainderCompletedAt === null && priorCompletedAt !== null) {
    if (hasVerifiedOnChainProof(cleanIncoming)) {
      writeProofFact(storage, cleanIncoming.probeReference, extractProofFact(cleanIncoming));
    }
    const realAtt = extractRealAttestedAt(cleanIncoming);
    if (realAtt) {
      writeAttestedFact(storage, cleanIncoming.probeReference, realAtt);
    }
    if (!previousActiveRef) {
      try {
        storage.setItem(activeRefKey, cleanIncoming.probeReference);
      } catch {
        // Ignore storage quota / security errors
      }
    }
    const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
    return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
  }

  // 4. Record atomic verified proof / real verified attestation facts (never persisting bare-tombstone fallbacks!)
  if (hasVerifiedOnChainProof(cleanIncoming)) {
    writeProofFact(storage, cleanIncoming.probeReference, extractProofFact(cleanIncoming));
  }
  const realAttestedAt = pickEarliestIso(
    extractRealAttestedAt(cleanIncoming),
    sameFlowDisk ? extractRealAttestedAt(sameFlowDisk) : null,
  );
  if (realAttestedAt) {
    writeAttestedFact(storage, cleanIncoming.probeReference, realAttestedAt);
  }
  if (cleanIncoming.remainderSentSignature) {
    writeRemSigFact(storage, cleanIncoming.probeReference, cleanIncoming.remainderSentSignature);
  }

  const preMergedOwn = sameFlowDisk ? selectPreferredPlan(cleanIncoming, sameFlowDisk) ?? cleanIncoming : cleanIncoming;
  const effectivePlan = applyCompletedTombstone(preMergedOwn, tombstones, storage, false) ?? preMergedOwn;

  // 5. Write to COMPLETELY SEPARATE keys for completed (`doneKey`) vs. uncompleted (`draftKey`)!
  let ownRecordDurable = false;
  if (cleanIncoming.remainderCompletedAt !== null && effectivePlan.remainderCompletedAt !== null) {
    recordCompletedFlow(tombstones, effectivePlan);
    persistIndependentCompletion(storage, effectivePlan, realAttestedAt);
    const latestDone = readSinglePlanItem(storage, doneKey);
    const mergedDone = latestDone
      ? enrichCompletedSameFlowPlan(latestDone, effectivePlan, storage, false)
      : enrichCompletedSameFlowPlan(effectivePlan, effectivePlan, storage, false);
    const targetCompletedAt =
      pickEarliestIso(effectivePlan.remainderCompletedAt, mergedDone.remainderCompletedAt) ??
      effectivePlan.remainderCompletedAt;
    const toWriteDone: SafeCashoutPlan = {
      ...mergedDone,
      remainderCompletedAt: targetCompletedAt,
    };
    try {
      storage.setItem(doneKey, JSON.stringify(toWriteDone));
      registerItemInFallbackIndex(storage, doneKey);
    } catch {
      // Ignore storage quota / security errors
    }
    const readBackDone = readSinglePlanItem(storage, doneKey);
    ownRecordDurable = Boolean(readBackDone && readBackDone.remainderCompletedAt !== null);
  } else {
    try {
      storage.setItem(draftKey, JSON.stringify(effectivePlan));
      registerItemInFallbackIndex(storage, draftKey);
    } catch {
      // Ignore storage quota / security errors
    }
    ownRecordDurable = readSinglePlanItem(storage, draftKey) !== null;
  }

  const finalOwnPlan = applyCompletedTombstone(effectivePlan, tombstones, storage, false) ?? effectivePlan;

  if (!ownRecordDurable) {
    return finalOwnPlan;
  }

  for (const cand of slotCandidates) {
    const stampedCand = applyCompletedTombstone(cand, tombstones, storage, false) ?? cand;
    if (stampedCand.remainderCompletedAt !== null && stampedCand.probeReference !== finalOwnPlan.probeReference) {
      const candRealAttested = extractRealAttestedAt(cand);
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

  let bestSlotPlan: SafeCashoutPlan | null = finalOwnPlan;
  for (const cand of slotCandidates) {
    const stampedCand = applyCompletedTombstone(cand, tombstones, storage, false) ?? cand;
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
