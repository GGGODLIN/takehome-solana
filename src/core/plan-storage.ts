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
/** Write-once per-flow birth record (`takehome_flow_born_v1:<probeReference>`) ordering active-slot ownership by flow creation rather than stale draft edits. */
export const FLOW_BORN_KEY_PREFIX = 'takehome_flow_born_v1:';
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
 * Disjoint single-fact atomic audit keys per `probeReference`, backed by a 48-bit big-endian
 * 16-ary hex prefix trie (12 nibbles = exact 1-ms resolution with ZERO hash/modulo collisions
 * across all distinct timestamps, idempotent `'1'` branch markers, and zero `storage.key()` calls):
 */
export const FACT_PROOF_KEY_PREFIX = 'takehome_fact_proof_v1:';
export const FACT_ATTESTED_KEY_PREFIX = 'takehome_fact_attested_v1:';
export const FACT_DONE_TS_KEY_PREFIX = 'takehome_fact_done_ts_v1:';
export const FACT_REMSIG_KEY_PREFIX = 'takehome_fact_remsig_v1:';
export const FACT_AMBIGUOUS_KEY_PREFIX = 'takehome_fact_ambiguous_v1:';

const HEX_DIGITS = '0123456789abcdef';
const TRIE_HEX_LEN = 12; // 48-bit epoch ms (0 .. 281,474,976,710,655 -> year 10889 AD at 1ms resolution)

/**
 * Tracks written slot keys per non-enumerable 2-method `StorageLike` instance (auto-GC'd via WeakMap,
 * always verified via `storage.getItem(k)` on read) so ref-only and slot-only callers never diverge
 * even when global keys, `activeRefKey`, and `PLAN_SLOT_INDEX_KEY` all fail quota simultaneously.
 */
const ADAPTER_KNOWN_SLOT_KEYS = new WeakMap<StorageLike, Set<string>>();

/** Marks plans whose `creditAttestedAt` was synthesized from a bare tombstone rather than human attestation. */
const SYNTHESIZED_ATTESTATION_PLANS = new WeakSet<SafeCashoutPlan>();

let localFlowBirthSeq = 0;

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

const flowBornSchema = z.object({
  bornMs: z.number().finite(),
  seq: z.number().int().nonnegative(),
});

type FlowBornRecord = z.infer<typeof flowBornSchema>;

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
 * Encodes a valid ISO timestamp into a 12-nibble big-endian hex key (`000000000000`..`ffffffffffff`).
 * Every distinct millisecond maps to a distinct leaf key (0% collision), and lexicographic order
 * equals chronological order.
 */
function encodeTimestampToHex12(iso: string | null | undefined): string | null {
  if (!isValidIsoTimestamp(iso)) return null;
  const ms = Math.max(0, Math.min(0xffffffffffff, Math.trunc(Date.parse(iso))));
  return ms.toString(16).padStart(TRIE_HEX_LEN, '0');
}

/**
 * Writes `payload` into a 48-bit 16-ary prefix trie under `basePrefix + probeReference`:
 * - Writes the unique 12-hex-digit leaf key FIRST, then writes idempotent `'1'` markers up the
 *   11 ancestor prefixes (all writers of `'1'` write the exact same value, so concurrent writers
 *   NEVER clobber each other's branches or leaves!).
 */
function writeTimestampTrieFact(
  storage: StorageLike | null,
  basePrefix: string,
  probeReference: string,
  iso: string | null | undefined,
  payload: string,
): void {
  if (!storage || !probeReference || !payload) return;
  const hex12 = encodeTimestampToHex12(iso);
  if (!hex12) return;

  const leafKey = `${basePrefix}${probeReference}:L:${hex12}`;
  try {
    const existingLeaf = storage.getItem(leafKey);
    if (!existingLeaf) {
      storage.setItem(leafKey, payload);
    }
    if (!storage.getItem(leafKey)) return;
  } catch {
    return;
  }

  for (let depth = TRIE_HEX_LEN - 1; depth >= 1; depth -= 1) {
    const branchKey = `${basePrefix}${probeReference}:B:${hex12.slice(0, depth)}`;
    try {
      if (storage.getItem(branchKey) !== '1') {
        storage.setItem(branchKey, '1');
      }
    } catch {
      // Ignore quota errors on branch hints; primary key fallback remains
    }
  }
}

/**
 * Finds the lexicographically (chronologically!) EARLIEST valid leaf in the 48-bit 16-ary prefix trie
 * using bounded backtracking DFS (<= 192 `getItem` calls in the normal single-path case, ZERO `storage.key()` calls).
 */
function readEarliestTimestampTrieFact<T>(
  storage: StorageLike | null,
  basePrefix: string,
  probeReference: string,
  parseLeaf: (raw: string) => T | null,
): T | null {
  if (!storage || !probeReference) return null;

  const dfs = (prefix: string, depth: number): T | null => {
    if (depth === TRIE_HEX_LEN - 1) {
      for (let i = 0; i < 16; i += 1) {
        const d = HEX_DIGITS[i]!;
        try {
          const raw = storage.getItem(`${basePrefix}${probeReference}:L:${prefix}${d}`);
          if (raw && raw.length > 0) {
            const parsed = parseLeaf(raw);
            if (parsed !== null) return parsed;
          }
        } catch {
          // Isolate storage read error
        }
      }
      return null;
    }

    for (let i = 0; i < 16; i += 1) {
      const d = HEX_DIGITS[i]!;
      const nextPrefix = `${prefix}${d}`;
      let hasBranch = false;
      try {
        hasBranch = storage.getItem(`${basePrefix}${probeReference}:B:${nextPrefix}`) === '1';
      } catch {
        hasBranch = false;
      }
      if (hasBranch) {
        const found = dfs(nextPrefix, depth + 1);
        if (found !== null) return found;
      }
    }
    return null;
  };

  return dfs('', 0);
}

function rememberSlotKeyForAdapter(storage: StorageLike, itemKey: string): void {
  if (typeof storage.key === 'function') return;
  let set = ADAPTER_KNOWN_SLOT_KEYS.get(storage);
  if (!set) {
    set = new Set<string>();
    ADAPTER_KNOWN_SLOT_KEYS.set(storage, set);
  }
  set.add(itemKey);
}

function readFlowBorn(storage: StorageLike, probeReference: string): FlowBornRecord | null {
  try {
    const raw = storage.getItem(`${FLOW_BORN_KEY_PREFIX}${probeReference}`);
    if (!raw) return null;
    const parsed = flowBornSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function ensureFlowBorn(storage: StorageLike, probeReference: string, fallbackIso: string): FlowBornRecord {
  const existing = readFlowBorn(storage, probeReference);
  if (existing) return existing;
  const parsedMs = Date.parse(fallbackIso);
  localFlowBirthSeq += 1;
  const created: FlowBornRecord = {
    bornMs: Number.isFinite(parsedMs) ? parsedMs : 0,
    seq: localFlowBirthSeq,
  };
  try {
    storage.setItem(`${FLOW_BORN_KEY_PREFIX}${probeReference}`, JSON.stringify(created));
  } catch {
    // Ignore storage quota / security errors
  }
  return created;
}

/**
 * Returns `true` if `incomingRef` is the same flow OR was born strictly/monotonically after `activeRef`.
 * Prevents a stale tab editing an older superseded flow A (even with a newer `updatedAt`) from ever
 * stealing `activeRefKey` back from a newer explicitly started flow B!
 */
function shouldFlowTakeActivePointer(
  storage: StorageLike,
  incomingPlan: SafeCashoutPlan,
  currentActiveRef: string | null,
  currentActivePlan: SafeCashoutPlan | null,
): boolean {
  if (!currentActiveRef || currentActiveRef === incomingPlan.probeReference) return true;
  if (!currentActivePlan) return true;

  const inBorn = readFlowBorn(storage, incomingPlan.probeReference);
  const curBorn = readFlowBorn(storage, currentActiveRef);
  if (inBorn && curBorn) {
    if (inBorn.bornMs !== curBorn.bornMs) return inBorn.bornMs > curBorn.bornMs;
    return inBorn.seq >= curBorn.seq;
  }

  const inMs = Date.parse(incomingPlan.updatedAt);
  const curMs = Date.parse(currentActivePlan.updatedAt);
  if (Number.isFinite(inMs) && Number.isFinite(curMs)) {
    return inMs >= curMs;
  }
  return true;
}

function hasVerifiedOnChainProof(plan: SafeCashoutPlan): boolean {
  return (
    plan.probeSignature !== null &&
    plan.probeSignature.length > 0 &&
    (plan.probeStatus === 'ONCHAIN_VERIFIED_AWAITING_CREDIT' || plan.probeStatus === 'CREDIT_USER_ATTESTED')
  );
}

/**
 * Distinguishes a genuine human `creditAttestedAt` from a bare-tombstone fallback timestamp!
 */
function extractRealAttestedAt(plan: SafeCashoutPlan, storage?: StorageLike | null): string | null {
  if (SYNTHESIZED_ATTESTATION_PLANS.has(plan)) return null;
  if (!hasVerifiedOnChainProof(plan)) return null;
  if (plan.probeStatus !== 'CREDIT_USER_ATTESTED' || !plan.creditAttestedAt) return null;

  if (
    storage &&
    plan.remainderCompletedAt !== null &&
    plan.creditAttestedAt === plan.remainderCompletedAt &&
    readAttestedFact(storage, plan.probeReference) !== plan.creditAttestedAt
  ) {
    const bareDirect = readDirectFlowTombstone(storage, plan.probeReference);
    const bareBlob = readLegacyBlobTombstoneForRef(storage, plan.probeReference);
    if (bareDirect === plan.creditAttestedAt || bareBlob === plan.creditAttestedAt) {
      return null;
    }
  }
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
  const fromTrie = readEarliestTimestampTrieFact(storage, FACT_PROOF_KEY_PREFIX, probeReference, parseProofFactRaw);
  let fromPrimary: VerifiedProofFact | null = null;
  try {
    fromPrimary = parseProofFactRaw(storage.getItem(`${FACT_PROOF_KEY_PREFIX}${probeReference}`));
  } catch {
    fromPrimary = null;
  }
  return choosePreferredProofFact(fromTrie, fromPrimary);
}

function writeProofFact(storage: StorageLike | null, probeReference: string, fact: VerifiedProofFact | null): void {
  if (!storage || !probeReference || !fact) return;
  const serialized = JSON.stringify(fact);
  writeTimestampTrieFact(storage, FACT_PROOF_KEY_PREFIX, probeReference, fact.probeCheckedAt, serialized);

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
  const fromTrie = readEarliestTimestampTrieFact(storage, FACT_ATTESTED_KEY_PREFIX, probeReference, (raw) =>
    isValidIsoTimestamp(raw) ? raw : null,
  );
  let fromPrimary: string | null = null;
  try {
    const p = storage.getItem(`${FACT_ATTESTED_KEY_PREFIX}${probeReference}`);
    fromPrimary = p && p.length > 0 ? p : null;
  } catch {
    fromPrimary = null;
  }
  return pickEarliestIso(fromTrie, fromPrimary);
}

function writeAttestedFact(storage: StorageLike | null, probeReference: string, creditAttestedAt: string | null): void {
  if (!storage || !probeReference || !creditAttestedAt) return;
  writeTimestampTrieFact(storage, FACT_ATTESTED_KEY_PREFIX, probeReference, creditAttestedAt, creditAttestedAt);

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

function readTrieDoneTimestamp(storage: StorageLike | null, probeReference: string): string | null {
  return readEarliestTimestampTrieFact(storage, FACT_DONE_TS_KEY_PREFIX, probeReference, (raw) =>
    isValidIsoTimestamp(raw) ? raw : null,
  );
}

function writeTrieDoneTimestamp(storage: StorageLike | null, probeReference: string, completedAt: string | null): void {
  if (!storage || !probeReference || !completedAt) return;
  writeTimestampTrieFact(storage, FACT_DONE_TS_KEY_PREFIX, probeReference, completedAt, completedAt);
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
    readTrieDoneTimestamp(storage ?? null, ref),
    pickEarliestIso(winner.remainderCompletedAt, other.remainderCompletedAt),
  );
  const realAttested = pickEarliestIso(
    readAttestedFact(storage ?? null, ref),
    pickEarliestIso(extractRealAttestedAt(winner, storage), extractRealAttestedAt(other, storage)),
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

  const enriched: SafeCashoutPlan = {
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
  if (!realAttested && creditAttestedAt !== null) {
    SYNTHESIZED_ATTESTATION_PLANS.add(enriched);
  }
  return enriched;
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

    const tracked = ADAPTER_KNOWN_SLOT_KEYS.get(storage);
    if (tracked) {
      for (const k of tracked) {
        try {
          if (storage.getItem(k) !== null) {
            keys.add(k);
          }
        } catch {
          // Isolate storage read error
        }
      }
    }
  }

  return keys;
}

/**
 * Discovers any `done_plan_v6` / `draft_v6` / `plan_v5` keys belonging to ONE specific `slotKey`
 * ONLY as a fallback when `activeRefKey` itself is missing (e.g. `activeRefKey` hit quota after
 * `done_plan_v6` succeeded). Never called when `activeRefKey` is present, so normal single-slot
 * operations maintain 0 `storage.key()` calls!
 */
function discoverMissingPointerRefsInSlot(storage: StorageLike, slotKey: string): string[] {
  const refs = new Set<string>();
  const prefixes = [
    `${DONE_PLAN_SLOT_KEY_PREFIX}${slotKey}::`,
    `${DRAFT_PLAN_SLOT_KEY_PREFIX}${slotKey}::`,
    `${PLAN_SLOT_KEY_PREFIX}${slotKey}::`,
  ];

  for (const itemKey of collectSlotItemKeysForFullScan(storage)) {
    for (const pfx of prefixes) {
      if (itemKey.startsWith(pfx)) {
        const ref = itemKey.slice(pfx.length);
        if (ref.length > 0) refs.add(ref);
      }
    }
  }
  return Array.from(refs);
}

/**
 * Single shared resolver for a flow's canonical earliest completion timestamp AND best completed
 * snapshot across ALL completion stores.
 * Note: because `writeAmbiguousFact` is ONLY written when no completion existed on disk, the
 * presence of `takehome_fact_ambiguous_v1:<ref>` proves `AMBIGUOUS` landed before any completion,
 * so `resolveCanonicalCompletionForRef` unconditionally returns `{ null, null }` when `AMBIGUOUS` is set!
 */
function resolveCanonicalCompletionForRef(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): { earliestCompletedAt: string | null; bestCompletedPlan: SafeCashoutPlan | null } {
  if (!probeReference) return { earliestCompletedAt: null, bestCompletedPlan: null };

  // Hard fail-closed rule: if AMBIGUOUS was persisted (which only occurs while completion was empty),
  // no concurrent or subsequent completion write may override the AMBIGUOUS lock!
  if (storage && readAmbiguousFact(storage, probeReference) !== null) {
    return { earliestCompletedAt: null, bestCompletedPlan: null };
  }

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

  const globalReceipt = readSinglePlanItem(storage, buildCompletedPlanKey(probeReference));
  mergeCandidatePlan(globalReceipt);

  earliest = pickEarliestIso(earliest, readDirectFlowTombstone(storage, probeReference));
  earliest = pickEarliestIso(earliest, readTrieDoneTimestamp(storage, probeReference));
  earliest = pickEarliestIso(earliest, readLegacyBlobTombstoneForRef(storage, probeReference));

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

export function applyCompletedTombstone(
  plan: SafeCashoutPlan | null,
  tombstones: CompletedFlowsMap,
  storage?: StorageLike | null,
  allowDraftUpdatedAt = false,
): SafeCashoutPlan | null {
  if (!plan) return null;

  const cleanInput = sanitizeUnverifiedProbeFields(plan);
  const amb = readAmbiguousFact(storage ?? null, cleanInput.probeReference);
  if (amb) {
    return applyAmbiguousLock(cleanInput, amb);
  }

  const { earliestCompletedAt: diskEarliest, bestCompletedPlan } = resolveCanonicalCompletionForRef(
    storage ?? null,
    cleanInput.probeReference,
    tombstones,
    { routeKey: cleanInput.routeKey, inputAmountAtomic: cleanInput.inputAmountAtomic },
  );
  const earliestCompletedAt = pickEarliestIso(cleanInput.remainderCompletedAt, diskEarliest);

  if (!earliestCompletedAt) {
    return cleanInput;
  }

  if (bestCompletedPlan) {
    const merged = enrichCompletedSameFlowPlan(bestCompletedPlan, cleanInput, storage, allowDraftUpdatedAt);
    const out: SafeCashoutPlan = {
      ...merged,
      remainderCompletedAt: earliestCompletedAt,
    };
    if (SYNTHESIZED_ATTESTATION_PLANS.has(merged)) {
      SYNTHESIZED_ATTESTATION_PLANS.add(out);
    }
    return out;
  }

  const proof = choosePreferredProofFact(
    readProofFact(storage ?? null, cleanInput.probeReference),
    extractProofFact(cleanInput),
  );
  const realAttested = pickEarliestIso(
    readAttestedFact(storage ?? null, cleanInput.probeReference),
    extractRealAttestedAt(cleanInput, storage),
  );
  const remSig = readRemSigFact(storage ?? null, cleanInput.probeReference) ?? cleanInput.remainderSentSignature;

  const completedMs = Date.parse(earliestCompletedAt);
  const updatedMs = Date.parse(cleanInput.updatedAt);
  const nextUpdatedAt =
    Number.isFinite(completedMs) && (!Number.isFinite(updatedMs) || completedMs > updatedMs)
      ? earliestCompletedAt
      : cleanInput.updatedAt;

  const stamped: SafeCashoutPlan = {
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
  if (!realAttested) {
    SYNTHESIZED_ATTESTATION_PLANS.add(stamped);
  }
  return stamped;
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
          if (readAmbiguousFact(storage, probeRef)) continue;
          const ts = storage.getItem(k);
          if (probeRef.length > 0 && ts && ts.length > 0) {
            const earliest = pickEarliestIso(tombstones[probeRef] ?? null, ts);
            if (earliest) tombstones[probeRef] = earliest;
          }
        } else if (k.startsWith(COMPLETED_PLAN_KEY_PREFIX) || k.startsWith(DONE_PLAN_SLOT_KEY_PREFIX)) {
          const plan = readSinglePlanItem(storage, k);
          if (plan && !readAmbiguousFact(storage, plan.probeReference)) {
            recordCompletedFlow(tombstones, plan);
          }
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
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsedObjGuard(parsed))) {
        for (const [flowKey, ts] of Object.entries(parsed as Record<string, unknown>)) {
          if (
            flowKey.length > 0 &&
            !flowKey.startsWith('plan-') &&
            typeof ts === 'string' &&
            ts.length > 0 &&
            !readAmbiguousFact(storage, flowKey)
          ) {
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
        if (!readAmbiguousFact(storage, v3.data.probeReference)) recordCompletedFlow(tombstones, v3.data);
        continue;
      }
      const v2 = savedPlanV2Schema.safeParse(json);
      if (v2.success && !readAmbiguousFact(storage, v2.data.probeReference)) {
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
          if (parsed.success && !readAmbiguousFact(storage, parsed.data.probeReference)) {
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
    if (slotPlan && !readAmbiguousFact(storage, slotPlan.probeReference)) {
      recordCompletedFlow(tombstones, slotPlan);
    }
  }

  return tombstones;
}

function parsedObjGuard(val: unknown): unknown {
  return val;
}

function persistIndependentCompletion(
  storage: StorageLike | null,
  plan: SafeCashoutPlan,
  realAttestedAt: string | null,
): boolean {
  if (!storage || !plan.probeReference || plan.remainderCompletedAt === null) return false;
  const ref = plan.probeReference;
  if (readAmbiguousFact(storage, ref) !== null) return false;

  const flowKey = buildCompletedFlowKey(ref);
  const planKey = buildCompletedPlanKey(ref);

  writeProofFact(storage, ref, extractProofFact(plan));
  writeAttestedFact(storage, ref, realAttestedAt);
  writeTrieDoneTimestamp(storage, ref, plan.remainderCompletedAt);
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
  rememberSlotKeyForAdapter(storage, itemKey);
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
    // Ignore storage quota / security errors; ADAPTER_KNOWN_SLOT_KEYS retains the live key reference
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

  // Discover all v5/v6 slots and resolve each through `loadPlanForSlot` so `loadPlansMapFromStorage`
  // and `loadPlanForSlot` ALWAYS agree 100% on active-pointer ownership!
  const discoveredSlots = new Set<string>(Object.keys(map));
  for (const itemKey of collectSlotItemKeysForFullScan(storage)) {
    const slotPlan = readSinglePlanItem(storage, itemKey);
    if (slotPlan) {
      discoveredSlots.add(buildPlanStorageKey(slotPlan.routeKey, slotPlan.inputAmountAtomic));
    }
  }
  for (const slotKey of discoveredSlots) {
    const sepIdx = slotKey.indexOf('::');
    if (sepIdx <= 0) continue;
    const routeKey = slotKey.slice(0, sepIdx);
    const inputAmountAtomic = slotKey.slice(sepIdx + 2);
    const resolved = loadPlanForSlot(storage, routeKey, inputAmountAtomic, tombstones);
    if (resolved) {
      map[slotKey] = resolved;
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
 * When `fallbackPlan` (the caller's in-memory plan for `probeReference`) is supplied, even if A's
 * draft record hit quota so only `takehome_fact_ambiguous_v1:<ref>` or a bare tombstone exists on
 * disk, returns the locked/completed plan rather than `null`!
 */
export function loadPlanForReference(
  storage: StorageLike | null,
  routeKey: string,
  inputAmountAtomic: string,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  fallbackPlan?: SafeCashoutPlan | null,
): SafeCashoutPlan | null {
  if (!storage || !probeReference) return null;

  const validFallback =
    fallbackPlan && fallbackPlan.probeReference === probeReference ? sanitizeUnverifiedProbeFields(fallbackPlan) : null;

  // 1. Check fail-closed AMBIGUOUS fact FIRST (works even if A's draft hit quota!)
  const amb = readAmbiguousFact(storage, probeReference);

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

  if (amb) {
    const base = sameRefCandidates[0] ?? validFallback;
    return base ? applyAmbiguousLock(base, amb) : null;
  }

  for (const rec of sameRefCandidates) {
    recordCompletedFlow(tombstones, rec);
  }

  const { earliestCompletedAt, bestCompletedPlan } = resolveCanonicalCompletionForRef(
    storage,
    probeReference,
    tombstones,
    { routeKey, inputAmountAtomic },
  );
  if (earliestCompletedAt) {
    const baseCompleted = bestCompletedPlan ?? validFallback;
    if (baseCompleted) {
      let enriched = baseCompleted;
      for (const cand of sameRefCandidates) {
        enriched = enrichCompletedSameFlowPlan(enriched, cand, storage);
      }
      if (validFallback) {
        enriched = enrichCompletedSameFlowPlan(enriched, validFallback, storage);
      }
      return {
        ...enriched,
        remainderCompletedAt: earliestCompletedAt,
      };
    }
  }

  let best: SafeCashoutPlan | null = null;
  for (const cand of sameRefCandidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage);
    best = selectPreferredPlan(stamped, best);
  }
  return best;
}

/**
 * Loads the authoritative active plan for ONE `(routeKey, inputAmountAtomic)` slot in O(1) WITHOUT scanning,
 * enumerating, or reading ANY other route's keys (falling back to slot-prefix discovery ONLY when
 * `activeRefKey` itself is missing after a quota failure).
 */
export function loadPlanForSlot(
  storage: StorageLike | null,
  routeKey: string,
  inputAmountAtomic: string,
  extraCompletedFlows?: CompletedFlowsMap,
): SafeCashoutPlan | null {
  if (!storage) return null;
  const slotKey = buildPlanStorageKey(routeKey, inputAmountAtomic);

  const { payable: legacyCandidates, tombstones } = readLegacySlotCandidates(storage, routeKey, inputAmountAtomic);
  if (extraCompletedFlows) {
    for (const [ref, ts] of Object.entries(extraCompletedFlows)) {
      const earliest = pickEarliestIso(tombstones[ref] ?? null, ts);
      if (earliest) tombstones[ref] = earliest;
    }
  }

  let activeRef: string | null = null;
  try {
    activeRef = storage.getItem(buildActiveFlowRefKey(routeKey, inputAmountAtomic));
  } catch {
    activeRef = null;
  }

  // If an explicit `activeRef` points to a readable v5/v6 flow, THAT flow is the authoritative active
  // choice for the slot (so legacy v4 drafts or older background flows with later draft edits cannot steal it!)
  if (activeRef && activeRef.length > 0) {
    const activeRecs = readAllPerFlowRecordsForRefInSlot(storage, routeKey, inputAmountAtomic, activeRef);
    if (activeRecs.length > 0) {
      let bestActive: SafeCashoutPlan | null = null;
      for (const rec of activeRecs) {
        recordCompletedFlow(tombstones, rec);
        const stamped = applyCompletedTombstone(rec, tombstones, storage, false);
        bestActive = selectPreferredPlan(stamped, bestActive);
      }
      for (const leg of legacyCandidates) {
        if (leg.probeReference === activeRef) {
          const stampedLeg = applyCompletedTombstone(leg, tombstones, storage, false);
          bestActive = selectPreferredPlan(bestActive, stampedLeg);
        }
      }
      if (bestActive) return bestActive;
    }
  }

  const knownRefs = new Set<string>(legacyCandidates.map((c) => c.probeReference));
  // Fallback discovery ONLY when `activeRefKey` is missing/broken (e.g. `activeRefKey` hit quota after `done_plan_v6` succeeded)
  if (knownRefs.size === 0) {
    for (const discoveredRef of discoverMissingPointerRefsInSlot(storage, slotKey)) {
      knownRefs.add(discoveredRef);
    }
  }

  const v6Candidates: SafeCashoutPlan[] = [];
  for (const ref of knownRefs) {
    for (const rec of readAllPerFlowRecordsForRefInSlot(storage, routeKey, inputAmountAtomic, ref)) {
      recordCompletedFlow(tombstones, rec);
      v6Candidates.push(rec);
    }
  }

  let best: SafeCashoutPlan | null = null;
  const allowLegacyDraftPromotion = v6Candidates.length === 0;
  for (const cand of legacyCandidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage, allowLegacyDraftPromotion);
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
  if (SYNTHESIZED_ATTESTATION_PLANS.has(plan)) {
    SYNTHESIZED_ATTESTATION_PLANS.add(cleanIncoming);
  }
  const draftKey = buildDraftPlanSlotKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, cleanIncoming.probeReference);
  const doneKey = buildDonePlanSlotKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, cleanIncoming.probeReference);
  const activeRefKey = buildActiveFlowRefKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic);
  const tombstones: CompletedFlowsMap = { ...(extraCompletedFlows ?? {}) };

  if (!storage) {
    return applyCompletedTombstone(cleanIncoming, tombstones, null) ?? cleanIncoming;
  }

  // Record write-once flow birth order on first sighting of this `probeReference`
  ensureFlowBorn(storage, cleanIncoming.probeReference, cleanIncoming.updatedAt);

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
  let previousActivePlan: SafeCashoutPlan | null = null;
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
        previousActivePlan = selectPreferredPlan(rec, previousActivePlan);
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

  // 1. Check whether this probeReference was ALREADY completed BEFORE this call
  const priorCompletedAt = getCompletedFlowTimestamp(storage, cleanIncoming.probeReference, tombstones, {
    routeKey: cleanIncoming.routeKey,
    inputAmountAtomic: cleanIncoming.inputAmountAtomic,
  });

  // 2. Enforce fail-closed AMBIGUOUS lock across tabs if flow was NOT already completed prior to this call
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

  // 3. Stale uncompleted draft for an already-completed flow: enrich facts if verified, initialize pointer only if empty
  if (cleanIncoming.remainderCompletedAt === null && priorCompletedAt !== null) {
    if (hasVerifiedOnChainProof(cleanIncoming)) {
      writeProofFact(storage, cleanIncoming.probeReference, extractProofFact(cleanIncoming));
    }
    const realAtt = extractRealAttestedAt(cleanIncoming, storage);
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
    extractRealAttestedAt(cleanIncoming, storage),
    sameFlowDisk ? extractRealAttestedAt(sameFlowDisk, storage) : null,
  );
  if (realAttestedAt) {
    writeAttestedFact(storage, cleanIncoming.probeReference, realAttestedAt);
  }
  if (cleanIncoming.remainderSentSignature) {
    writeRemSigFact(storage, cleanIncoming.probeReference, cleanIncoming.remainderSentSignature);
  }

  const preMergedOwn = sameFlowDisk ? selectPreferredPlan(cleanIncoming, sameFlowDisk) ?? cleanIncoming : cleanIncoming;
  const effectivePlan = applyCompletedTombstone(preMergedOwn, tombstones, storage, false) ?? preMergedOwn;

  // Re-check AMBIGUOUS right before committing completion/draft keys (closes pre-check -> write interleaving!)
  const lateAmb = readAmbiguousFact(storage, cleanIncoming.probeReference);
  if (lateAmb) {
    return applyAmbiguousLock(cleanIncoming, lateAmb);
  }

  // 5. Write to COMPLETELY SEPARATE keys for completed (`doneKey`) vs. uncompleted (`draftKey`)!
  let ownRecordDurable = false;
  if (cleanIncoming.remainderCompletedAt !== null && effectivePlan.remainderCompletedAt !== null) {
    recordCompletedFlow(tombstones, effectivePlan);
    persistIndependentCompletion(storage, effectivePlan, realAttestedAt);

    // Re-check if AMBIGUOUS landed concurrently during completion writes
    const postAmb = readAmbiguousFact(storage, cleanIncoming.probeReference);
    if (postAmb) {
      return applyAmbiguousLock(cleanIncoming, postAmb);
    }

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
    rememberSlotKeyForAdapter(storage, doneKey);
    try {
      storage.setItem(doneKey, JSON.stringify(toWriteDone));
      registerItemInFallbackIndex(storage, doneKey);
    } catch {
      // Ignore storage quota / security errors
    }
    const readBackDone = readSinglePlanItem(storage, doneKey);
    ownRecordDurable = Boolean(readBackDone && readBackDone.remainderCompletedAt !== null);
  } else if (effectivePlan.remainderCompletedAt === null) {
    // Re-check right before writing draftKey: if another tab completed this flow after our initial check,
    // NEVER write a completed plan into draftKey and NEVER overwrite doneKey!
    const completedMeanwhile = getCompletedFlowTimestamp(storage, cleanIncoming.probeReference, tombstones, {
      routeKey: cleanIncoming.routeKey,
      inputAmountAtomic: cleanIncoming.inputAmountAtomic,
    });
    if (completedMeanwhile) {
      return applyCompletedTombstone(effectivePlan, tombstones, storage, false) ?? effectivePlan;
    }
    rememberSlotKeyForAdapter(storage, draftKey);
    try {
      storage.setItem(draftKey, JSON.stringify(effectivePlan));
      registerItemInFallbackIndex(storage, draftKey);
    } catch {
      // Ignore storage quota / security errors
    }
    ownRecordDurable = readSinglePlanItem(storage, draftKey) !== null;
  } else {
    // Incoming was uncompleted, stamped completed during step 4 -> do NOT write completed snapshot into draftKey
    // and do NOT steal activeRefKey away from any newer flow B!
    if (!previousActiveRef) {
      try {
        storage.setItem(activeRefKey, cleanIncoming.probeReference);
      } catch {
        // Ignore storage quota / security errors
      }
    }
    return applyCompletedTombstone(effectivePlan, tombstones, storage, false) ?? effectivePlan;
  }

  const finalOwnPlan = applyCompletedTombstone(effectivePlan, tombstones, storage, false) ?? effectivePlan;

  if (!ownRecordDurable) {
    return finalOwnPlan;
  }

  for (const cand of slotCandidates) {
    const stampedCand = applyCompletedTombstone(cand, tombstones, storage, false) ?? cand;
    if (stampedCand.remainderCompletedAt !== null && stampedCand.probeReference !== finalOwnPlan.probeReference) {
      const candRealAttested = extractRealAttestedAt(cand, storage);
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

  // Re-read freshest activeRef right before updating pointer and enforce flow birth-order monotonicity!
  let freshestActiveRef: string | null = previousActiveRef;
  let freshestActivePlan: SafeCashoutPlan | null = previousActivePlan;
  try {
    freshestActiveRef = storage.getItem(activeRefKey);
    if (freshestActiveRef && freshestActiveRef !== finalOwnPlan.probeReference) {
      freshestActivePlan = null;
      for (const rec of readAllPerFlowRecordsForRefInSlot(
        storage,
        cleanIncoming.routeKey,
        cleanIncoming.inputAmountAtomic,
        freshestActiveRef,
      )) {
        freshestActivePlan = selectPreferredPlan(rec, freshestActivePlan);
      }
    }
  } catch {
    // Isolate storage read error
  }

  if (!shouldFlowTakeActivePointer(storage, finalOwnPlan, freshestActiveRef, freshestActivePlan)) {
    return finalOwnPlan;
  }

  let bestLegacyOrCurrent: SafeCashoutPlan | null = finalOwnPlan;
  for (const cand of slotCandidates) {
    if (freshestActiveRef && cand.probeReference === freshestActiveRef) continue;
    const stampedCand = applyCompletedTombstone(cand, tombstones, storage, false) ?? cand;
    bestLegacyOrCurrent = selectPreferredPlan(bestLegacyOrCurrent, stampedCand);
  }
  if (bestLegacyOrCurrent && bestLegacyOrCurrent.probeReference === finalOwnPlan.probeReference) {
    try {
      storage.setItem(activeRefKey, finalOwnPlan.probeReference);
    } catch {
      // Ignore storage quota / security errors
    }
  }

  return finalOwnPlan;
}
