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
export const ACTIVE_FLOW_REF_KEY_PREFIX = 'takehome_active_ref_v1:';
export const FLOW_BORN_KEY_PREFIX = 'takehome_flow_born_v1:';
export const SLOT_BIRTH_TRIE_KEY_PREFIX = 'takehome_slot_birth_v1:';
export const SLOT_BIRTH_SEQ_KEY_PREFIX = 'takehome_slot_seq_v1:';
export const PLAN_SLOT_INDEX_KEY = 'takehome_plan_v5_index';
export const STORAGE_MAP_KEY = 'takehome_safe_cashout_plans_v4';
export const LEGACY_V3_MAP_KEY = 'takehome_safe_cashout_plans_v3';
export const COMPLETED_FLOWS_STORAGE_KEY = 'takehome_completed_cashout_flows_v1';
export const COMPLETED_FLOW_KEY_PREFIX = 'takehome_completed_flow_v1:';
export const COMPLETED_PLAN_KEY_PREFIX = 'takehome_completed_plan_v1:';

export const FACT_PROOF_KEY_PREFIX = 'takehome_fact_proof_v1:';
export const FACT_ATTESTED_KEY_PREFIX = 'takehome_fact_attested_v1:';
export const FACT_DONE_TS_KEY_PREFIX = 'takehome_fact_done_ts_v1:';
export const FACT_REMSIG_KEY_PREFIX = 'takehome_fact_remsig_v1:';
export const FACT_AMBIGUOUS_KEY_PREFIX = 'takehome_fact_ambiguous_v1:';
export const FACT_AMBIGUOUS_SLOT_KEY_PREFIX = 'takehome_fact_amb_slot_v1:';
export const FACT_AMBIGUOUS_ITEM_KEY_PREFIX = 'takehome_fact_amb_item_v1:';
export const DONE_SLOT_BY_REF_KEY_PREFIX = 'takehome_done_ref_key_v1:';
const DONE_IN_NAMESPACE_META_PREFIX = 'takehome_done_plan_v6:__';
const DONE_IN_NAMESPACE_REF_KEY_PREFIX = 'takehome_done_plan_v6:__ref__::';
const DONE_IN_NAMESPACE_IDX_SLOT_PREFIX = 'takehome_done_plan_v6:__idx__::';
const DONE_IN_NAMESPACE_ALL_INDEX_KEY = 'takehome_done_plan_v6:__all__';
const FALLBACK_INDEX_SLOT_KEY_PREFIX = 'takehome_plan_v5_idx_slot_v1:';
const AMB_LOCK_X_KEY_PREFIX = 'takehome_amb_lock_x_v1:';
const AMB_LOCK_Y_KEY_PREFIX = 'takehome_amb_lock_y_v1:';
const AMB_LOCK_B_KEY_PREFIX = 'takehome_amb_lock_b_v1:';
const AMB_LOCK_PEER_KEY_PREFIX = 'takehome_amb_lock_p_v1:';
export const FIRST_TERMINAL_KEY_PREFIX = 'takehome_first_terminal_v1:';

const HEX_DIGITS = '0123456789abcdef';
const TRIE_HEX_LEN = 12; // 48-bit epoch ms (exact 1ms resolution)
const BIRTH_TRIE_HEX_LEN = 16; // 48-bit bornMs + 16-bit persisted slot seq (multi-ref leaves eliminate hash collisions)
const LEGACY_R20_BIRTH_TRIE_HEX_LEN = 18; // R20 `d465e26` backward-compatible 18-hex birth leaf reader
const DONE_TS_SEALED_FIRST_SUFFIX = '|FIRST';
const LEGACY_SHARD_COUNT = 16;
const AMB_EVENT_SLOT_COUNT = 4;
const FALLBACK_INDEX_SLOT_COUNT = 32;
const DONE_IN_NAMESPACE_IDX_SLOT_COUNT = 64;
const AMB_LOCK_PEER_SLOTS = 8;
const AMB_LOCK_STALE_TTL_MS = 30_000;
const AMB_LOCK_WAIT_BUDGET_MS = 2_500;
const SAME_THREAD_AMB_LOCKS_SYMBOL = Symbol.for('takehome.sameThreadAmbLocks.v3');
const MAX_TRACKED_TRIE_SCOPES = 512;

const ADAPTER_KNOWN_SLOT_KEYS = new WeakMap<StorageLike, Set<string>>();
const ADAPTER_FALLBACK_INDEX_CACHE = new WeakMap<StorageLike, Set<string>>();
const RECENT_REGISTERED_FALLBACK_KEYS = new Set<string>();
const ADAPTER_OUR_WRITTEN_KEYS = new WeakMap<StorageLike, Set<string>>();
const ADAPTER_R33_LEGACY_ITEMS = new WeakMap<
  StorageLike,
  { expectedLength: number; foreignKeys: string[]; keysByRef: Map<string, string[]> }
>();
const SYNTHESIZED_ATTESTATION_PLANS = new WeakSet<SafeCashoutPlan>();
const SYNTHESIZED_UNREADABLE_AMB_ORIGINALS = new WeakMap<SafeCashoutPlan, SafeCashoutPlan>();
let localFallbackIndexMutationSeq = 0;

function isInternalDoneMetaKey(key: string): boolean {
  return key.startsWith(DONE_IN_NAMESPACE_META_PREFIX);
}

function setStorageItemTracked(storage: StorageLike, key: string, value: string): void {
  if (!ADAPTER_OUR_WRITTEN_KEYS.has(storage) && typeof storage.key === 'function') {
    try {
      if (storage.length === 0) {
        ADAPTER_OUR_WRITTEN_KEYS.set(storage, new Set<string>());
        if (!ADAPTER_R33_LEGACY_ITEMS.has(storage)) {
          ADAPTER_R33_LEGACY_ITEMS.set(storage, {
            expectedLength: 0,
            foreignKeys: [],
            keysByRef: new Map(),
          });
        }
      }
    } catch {
      // Ignore length getter error before write
    }
  }
  storage.setItem(key, value);
  const ourKeys = ADAPTER_OUR_WRITTEN_KEYS.get(storage);
  if (ourKeys) {
    ourKeys.add(key);
    const cached = ADAPTER_R33_LEGACY_ITEMS.get(storage);
    if (cached) {
      const fIdx = cached.foreignKeys.indexOf(key);
      if (fIdx >= 0) {
        cached.foreignKeys.splice(fIdx, 1);
      }
      cached.expectedLength = ourKeys.size + cached.foreignKeys.length;
    }
  }
}
/**
 * Bounded hint table of leaf key names (`<scopePrefix>:L:<hex>`) written in this runtime.
 * Every read verifies `storage.getItem(leafKey) !== null` on the target `StorageLike` instance,
 * so isolated storage instances never see each other's values, while an orphaned `:L:` leaf whose
 * `:B:` branch markers hit `QuotaExceededError` is still found in O(1) with 0 `storage.key()` calls!
 */
const KNOWN_TRIE_LEAVES_BY_SCOPE = new Map<string, Set<string>>();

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
  hadPhantomCompletedMarker: z.boolean().optional(),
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

function computeLegacyTimeShards(iso: string | null | undefined): number[] {
  if (!iso || iso.length === 0) return [0];
  const ms = Date.parse(iso);
  if (Number.isFinite(ms)) {
    const minShard = ((Math.floor(ms / 60_000) % LEGACY_SHARD_COUNT) + LEGACY_SHARD_COUNT) % LEGACY_SHARD_COUNT;
    const secShard = ((Math.floor(ms / 1_000) % LEGACY_SHARD_COUNT) + LEGACY_SHARD_COUNT) % LEGACY_SHARD_COUNT;
    const subShard = ((ms % LEGACY_SHARD_COUNT) + LEGACY_SHARD_COUNT) % LEGACY_SHARD_COUNT;
    return Array.from(new Set([minShard, secShard, subShard]));
  }
  return [0];
}

function encodeTimestampToHex12(iso: string | null | undefined): string | null {
  if (!isValidIsoTimestamp(iso)) return null;
  const ms = Math.max(0, Math.min(0xffffffffffff, Math.trunc(Date.parse(iso))));
  return ms.toString(16).padStart(TRIE_HEX_LEN, '0');
}

function encodeBirthToHex16(born: FlowBornRecord): string {
  const ms = Math.max(0, Math.min(0xffffffffffff, Math.trunc(born.bornMs)));
  const seq = Math.max(0, Math.min(0xffff, Math.trunc(born.seq)));
  return `${ms.toString(16).padStart(12, '0')}${seq.toString(16).padStart(4, '0')}`;
}

function rememberKnownTrieHex(scopePrefix: string, hexKey: string): void {
  let set = KNOWN_TRIE_LEAVES_BY_SCOPE.get(scopePrefix);
  if (!set) {
    if (KNOWN_TRIE_LEAVES_BY_SCOPE.size >= MAX_TRACKED_TRIE_SCOPES) {
      const oldest = KNOWN_TRIE_LEAVES_BY_SCOPE.keys().next().value;
      if (typeof oldest === 'string') {
        KNOWN_TRIE_LEAVES_BY_SCOPE.delete(oldest);
      }
    }
    set = new Set<string>();
    KNOWN_TRIE_LEAVES_BY_SCOPE.set(scopePrefix, set);
  }
  set.add(hexKey);
}

/**
 * Writes `payload` into a 16-ary prefix trie:
 * 1. Persists the unique `:L:<hexKey>` leaf FIRST (so even a 1-key quota budget or `:B:` quota failure
 *    still persists the exact timestamp/flow leaf on disk!) and registers `hexKey` in `KNOWN_TRIE_LEAVES_BY_SCOPE`.
 * 2. Writes idempotent `'1'` ancestor branch markers TOP-DOWN (`depth = 1..hexLen-1`) so partial quota
 *    remains connected from the root as deep as possible.
 */
function writeHexTrie(
  storage: StorageLike | null,
  scopePrefix: string,
  hexKey: string | null,
  payload: string,
): void {
  if (!storage || !hexKey || !payload) return;
  const hexLen = hexKey.length;
  const leafKey = `${scopePrefix}:L:${hexKey}`;

  try {
    if (!storage.getItem(leafKey)) {
      setStorageItemTracked(storage,leafKey, payload);
    }
    if (!storage.getItem(leafKey)) return;
  } catch {
    return;
  }
  rememberKnownTrieHex(scopePrefix, hexKey);

  for (let depth = 1; depth < hexLen; depth += 1) {
    const branchKey = `${scopePrefix}:B:${hexKey.slice(0, depth)}`;
    try {
      if (storage.getItem(branchKey) !== '1') {
        setStorageItemTracked(storage,branchKey, '1');
      }
    } catch {
      // Ignore quota error on branch hints; leaf is already persisted and tracked
    }
  }
}

/**
 * Walks a 16-ary hex trie in ascending (`0..f` -> earliest) or descending (`f..0` -> latest) order
 * with bounded backtracking DFS, AND merges any known leaf keys verified present on `storage`
 * (`storage.getItem` non-null) so an orphaned `:L:` leaf whose `:B:` failed quota is still selected!
 */
function readHexTrieFirst<T>(
  storage: StorageLike | null,
  scopePrefix: string,
  hexLen: number,
  descending: boolean,
  parseLeaf: (raw: string) => T | null,
): T | null {
  if (!storage) return null;

  const digitAt = (idx: number): string =>
    descending ? HEX_DIGITS[15 - idx]! : HEX_DIGITS[idx]!;

  const dfs = (prefix: string, depth: number): { hex: string; val: T } | null => {
    if (depth === hexLen - 1) {
      for (let i = 0; i < 16; i += 1) {
        const d = digitAt(i);
        const fullHex = `${prefix}${d}`;
        try {
          const raw = storage.getItem(`${scopePrefix}:L:${fullHex}`);
          if (raw && raw.length > 0) {
            const parsed = parseLeaf(raw);
            if (parsed !== null) return { hex: fullHex, val: parsed };
          }
        } catch {
          // Isolate storage read error
        }
      }
      return null;
    }

    for (let i = 0; i < 16; i += 1) {
      const d = digitAt(i);
      const nextPrefix = `${prefix}${d}`;
      let hasBranch = false;
      try {
        hasBranch = storage.getItem(`${scopePrefix}:B:${nextPrefix}`) === '1';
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

  let best = dfs('', 0);

  const knownHexes = KNOWN_TRIE_LEAVES_BY_SCOPE.get(scopePrefix);
  if (knownHexes && knownHexes.size > 0) {
    for (const candidateHex of knownHexes) {
      if (candidateHex.length !== hexLen) continue;
      if (best && (descending ? candidateHex <= best.hex : candidateHex >= best.hex)) {
        continue;
      }
      try {
        const raw = storage.getItem(`${scopePrefix}:L:${candidateHex}`);
        if (raw && raw.length > 0) {
          const parsed = parseLeaf(raw);
          if (parsed !== null) {
            best = { hex: candidateHex, val: parsed };
          }
        }
      } catch {
        // Isolate storage read error
      }
    }
  }

  return best ? best.val : null;
}

function rememberSlotKeyForAdapter(storage: StorageLike, itemKey: string): void {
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

function allocateNextSlotBirthSeq(storage: StorageLike, slotKey: string, minFloorSeq = 0): number {
  const seqKey = `${SLOT_BIRTH_SEQ_KEY_PREFIX}${slotKey}`;
  let diskSeq = 0;
  try {
    const raw = storage.getItem(seqKey);
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed) && parsed > 0) diskSeq = parsed;
    }
  } catch {
    diskSeq = 0;
  }
  const next = Math.max(diskSeq, minFloorSeq, localFlowBirthSeq) + 1;
  localFlowBirthSeq = next;
  try {
    setStorageItemTracked(storage,seqKey, String(next));
  } catch {
    // Ignore storage quota / security errors
  }
  return next;
}

function safeStorageGetItem(storage: StorageLike, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function tryStorageGetItem(
  storage: StorageLike,
  key: string,
): { ok: true; value: string | null } | { ok: false; value: null } {
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch {
    return { ok: false, value: null };
  }
}

/**
 * When `storage.getItem(targetKey)` throws (e.g. `SecurityError`), checks via `storage.key()` enumeration
 * whether `targetKey` can be positively confirmed ABSENT from storage. If `targetKey` IS present (or if
 * enumeration is unavailable / throws), fails closed (`false`) so we NEVER overwrite an unreadable existing receipt!
 */
function canConfirmKeyAbsentWithoutGetItem(storage: StorageLike, targetKey: string): boolean {
  try {
    if (typeof storage.length !== 'number' || typeof storage.key !== 'function') {
      return false;
    }
    const initialLen = storage.length;
    if (!Number.isInteger(initialLen) || initialLen < 0) {
      return false;
    }
    const seenKeys = new Set<string>();
    for (let i = 0; i < initialLen; i += 1) {
      const k = storage.key(i);
      if (typeof k !== 'string' || k.length === 0) {
        return false;
      }
      if (k === targetKey) {
        return false;
      }
      seenKeys.add(k);
      if (storage.length !== initialLen) {
        return false;
      }
    }
    if (storage.length !== initialLen || seenKeys.size !== initialLen) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function hasAnyLegacy18LeafAtHex16(storage: StorageLike, scopePrefix: string, hex16: string): boolean {
  // Check ONLY actual 18-hex leaf keys `:L:${hex16}<00..ff>` (never `:B:${hex16}`, which may be an orphan branch marker!).
  const leaf18Prefix = `${scopePrefix}:L:${hex16}`;
  for (let b = 0; b < 256; b += 1) {
    const hh = b.toString(16).padStart(2, '0');
    if (safeStorageGetItem(storage, `${leaf18Prefix}${hh}`) !== null) {
      return true;
    }
  }
  return false;
}

function writeSlotBirthTrieRef(
  storage: StorageLike,
  slotKey: string,
  born: FlowBornRecord,
  probeReference: string,
  isNewBirth: boolean,
): void {
  const scopePrefix = `${SLOT_BIRTH_TRIE_KEY_PREFIX}${slotKey}`;
  const hex16 = encodeBirthToHex16(born);
  const leafKey = `${scopePrefix}:L:${hex16}`;

  const existingRaw = safeStorageGetItem(storage, leafKey);
  const lines = existingRaw ? existingRaw.split('\n').filter((s) => s.length > 0) : [];
  if (!isNewBirth && !lines.includes(probeReference)) {
    // Only skip backfilling a NEW partial 16-hex leaf entry when an R20 18-hex leaf exists at `hex16`;
    // if `probeReference` is ALREADY inside `:L:${hex16}`, fall through to repair any missing `:B:` ancestor markers!
    const legacy18Key = `${scopePrefix}:L:${hex16}${computeLegacyR20RefTieByteHex(probeReference)}`;
    if (
      safeStorageGetItem(storage, legacy18Key) !== null ||
      hasAnyLegacy18LeafAtHex16(storage, scopePrefix, hex16)
    ) {
      return;
    }
  }
  let nextLines: string[];
  if (isNewBirth) {
    // Newly-born flow goes to the TAIL (latest arrival at this `(bornMs, seq)` leaf — zero hash collision!)
    nextLines = [...lines.filter((r) => r !== probeReference), probeReference];
  } else if (lines.includes(probeReference)) {
    nextLines = lines;
  } else {
    // Already-born flow backfilling a missing leaf entry goes to the HEAD so later arrivals stay ahead!
    nextLines = [probeReference, ...lines];
  }

  const nextPayload = nextLines.join('\n');
  try {
    if (existingRaw !== nextPayload) {
      setStorageItemTracked(storage,leafKey, nextPayload);
    }
    if (!storage.getItem(leafKey)) return;
  } catch {
    return;
  }
  rememberKnownTrieHex(scopePrefix, hex16);

  for (let depth = 1; depth < hex16.length; depth += 1) {
    const branchKey = `${scopePrefix}:B:${hex16.slice(0, depth)}`;
    try {
      if (storage.getItem(branchKey) !== '1') {
        setStorageItemTracked(storage,branchKey, '1');
      }
    } catch {
      // Ignore quota errors on branch hints; leaf is persisted and tracked
    }
  }
}

function ensureFlowBorn(
  storage: StorageLike,
  slotKey: string,
  probeReference: string,
  earliestKnownIso: string,
  minFloorSeq = 0,
): FlowBornRecord {
  const existing = readFlowBorn(storage, probeReference);
  if (existing) {
    writeSlotBirthTrieRef(storage, slotKey, existing, probeReference, false);
    return existing;
  }
  const parsedMs = Date.parse(earliestKnownIso);
  const seq = allocateNextSlotBirthSeq(storage, slotKey, minFloorSeq);
  const created: FlowBornRecord = {
    bornMs: Number.isFinite(parsedMs) ? parsedMs : 0,
    seq,
  };
  try {
    setStorageItemTracked(storage,`${FLOW_BORN_KEY_PREFIX}${probeReference}`, JSON.stringify(created));
  } catch {
    // Ignore storage quota / security errors
  }
  writeSlotBirthTrieRef(storage, slotKey, created, probeReference, true);
  return created;
}

function readLatestReadableFlowFromBirthTrie(
  storage: StorageLike,
  routeKey: string,
  inputAmountAtomic: string,
): SafeCashoutPlan[] | null {
  const slotKey = buildPlanStorageKey(routeKey, inputAmountAtomic);
  const scopePrefix = `${SLOT_BIRTH_TRIE_KEY_PREFIX}${slotKey}`;
  const parseBirthLeaf = (rawLeaf: string): SafeCashoutPlan[] | null => {
    const refs = rawLeaf.split('\n').filter((s) => s.length > 0);
    // Iterate from TAIL (latest-committed flow at this `(bornMs, seq)` leaf) to HEAD
    for (let idx = refs.length - 1; idx >= 0; idx -= 1) {
      const recs = readAllPerFlowRecordsForRefInSlot(storage, routeKey, inputAmountAtomic, refs[idx]!);
      if (recs.length > 0) return recs;
    }
    return null;
  };

  const cand16 = readHexTrieFirst(storage, scopePrefix, BIRTH_TRIE_HEX_LEN, true, parseBirthLeaf);
  const cand18 = readHexTrieFirst(storage, scopePrefix, LEGACY_R20_BIRTH_TRIE_HEX_LEN, true, parseBirthLeaf);
  if (cand16 && cand18) {
    const ref16 = cand16[0]!.probeReference;
    const ref18 = cand18[0]!.probeReference;
    if (ref16 === ref18) return cand16;
    return shouldFlowTakeActivePointer(storage, cand18[0]!, ref16, cand16[0]!) ? cand18 : cand16;
  }
  return cand16 ?? cand18;
}

function computeLegacyR20RefTieByteHex(probeReference: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < probeReference.length; i += 1) {
    h ^= probeReference.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) & 0xff).toString(16).padStart(2, '0');
}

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
    if (inBorn.seq !== curBorn.seq) return inBorn.seq > curBorn.seq;

    // Exact `(bornMs, seq)` tie: compute a strict total-order tuple `(tier, pos, hash, ref)` depending ONLY
    // on storage state at `(slotKey, hex16)` so comparisons are 100% transitive (zero cycles across mixed 16/18-hex leaves!).
    const slotKey = buildPlanStorageKey(incomingPlan.routeKey, incomingPlan.inputAmountAtomic);
    const scopePrefix = `${SLOT_BIRTH_TRIE_KEY_PREFIX}${slotKey}`;
    const hex16 = encodeBirthToHex16(inBorn);
    const rawLeaf = safeStorageGetItem(storage, `${scopePrefix}:L:${hex16}`);
    const uniqueRefs16: string[] = [];
    if (rawLeaf) {
      const lines = rawLeaf.split('\n').filter((s) => s.length > 0);
      for (let i = 0; i < lines.length; i += 1) {
        const r = lines[i]!;
        if (lines.lastIndexOf(r) === i) {
          uniqueRefs16.push(r);
        }
      }
    }
    const use16HexTier =
      uniqueRefs16.length >= 2 ||
      (uniqueRefs16.length === 1 && !hasAnyLegacy18LeafAtHex16(storage, scopePrefix, hex16));

    const inIdx = use16HexTier ? uniqueRefs16.indexOf(incomingPlan.probeReference) : -1;
    const curIdx = use16HexTier ? uniqueRefs16.indexOf(currentActiveRef) : -1;
    const inTier = inIdx >= 0 ? 2 : 1;
    const curTier = curIdx >= 0 ? 2 : 1;
    if (inTier !== curTier) return inTier > curTier;
    if (inTier === 2 && inIdx !== curIdx) return inIdx > curIdx;

    const inHash = computeLegacyR20RefTieByteHex(incomingPlan.probeReference);
    const curHash = computeLegacyR20RefTieByteHex(currentActiveRef);
    if (inHash !== curHash) return inHash > curHash;

    return incomingPlan.probeReference > currentActiveRef;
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

function toSerializableCompletedPlan(plan: SafeCashoutPlan, realAttestedAt: string | null): SafeCashoutPlan {
  if (realAttestedAt !== null && !SYNTHESIZED_ATTESTATION_PLANS.has(plan)) {
    return { ...plan, creditAttestedAt: realAttestedAt };
  }
  // Never persist synthesized bare-tombstone fallback `creditAttestedAt` into JSON on disk!
  return { ...plan, creditAttestedAt: null };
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
  let best = readHexTrieFirst(
    storage,
    `${FACT_PROOF_KEY_PREFIX}${probeReference}`,
    TRIE_HEX_LEN,
    false,
    parseProofFactRaw,
  );
  try {
    best = choosePreferredProofFact(best, parseProofFactRaw(storage.getItem(`${FACT_PROOF_KEY_PREFIX}${probeReference}`)));
  } catch {
    // Isolate storage read error
  }
  // Preserve backward compatibility with R16 `:0..15` shards
  for (let i = 0; i < LEGACY_SHARD_COUNT; i += 1) {
    try {
      best = choosePreferredProofFact(
        best,
        parseProofFactRaw(storage.getItem(`${FACT_PROOF_KEY_PREFIX}${probeReference}:${i}`)),
      );
    } catch {
      // Isolate storage read error
    }
  }
  return best;
}

function writeProofFact(storage: StorageLike | null, probeReference: string, fact: VerifiedProofFact | null): void {
  if (!storage || !probeReference || !fact) return;
  const serialized = JSON.stringify(fact);

  // 1. Write 1-key primary + 1-key shard FIRST (succeeds even under tight 1-2 key quota!)
  const primaryKey = `${FACT_PROOF_KEY_PREFIX}${probeReference}`;
  try {
    const existing = parseProofFactRaw(storage.getItem(primaryKey));
    const chosen = choosePreferredProofFact(existing, fact);
    if (!existing) {
      setStorageItemTracked(storage,primaryKey, serialized);
    } else if (chosen !== existing) {
      setStorageItemTracked(storage,primaryKey, JSON.stringify(chosen));
    }
  } catch {
    // Ignore storage quota / security errors
  }

  for (const shard of computeLegacyTimeShards(fact.probeCheckedAt)) {
    const shardKey = `${FACT_PROOF_KEY_PREFIX}${probeReference}:${shard}`;
    try {
      const existing = parseProofFactRaw(storage.getItem(shardKey));
      const chosen = choosePreferredProofFact(existing, fact);
      if (!existing || chosen !== existing) {
        setStorageItemTracked(storage,shardKey, JSON.stringify(chosen));
      }
    } catch {
      // Ignore storage quota / security errors
    }
  }

  // 2. Write top-down 48-bit hex trie (eliminates all modulo collisions across concurrent writers!)
  writeHexTrie(
    storage,
    `${FACT_PROOF_KEY_PREFIX}${probeReference}`,
    encodeTimestampToHex12(fact.probeCheckedAt),
    serialized,
  );
}

function readAttestedFact(storage: StorageLike | null, probeReference: string): string | null {
  if (!storage || !probeReference) return null;
  let best = readHexTrieFirst(
    storage,
    `${FACT_ATTESTED_KEY_PREFIX}${probeReference}`,
    TRIE_HEX_LEN,
    false,
    (raw) => (isValidIsoTimestamp(raw) ? raw : null),
  );
  try {
    const p = storage.getItem(`${FACT_ATTESTED_KEY_PREFIX}${probeReference}`);
    if (p && p.length > 0) best = pickEarliestIso(best, p);
  } catch {
    // Isolate storage read error
  }
  for (let i = 0; i < LEGACY_SHARD_COUNT; i += 1) {
    try {
      const s = storage.getItem(`${FACT_ATTESTED_KEY_PREFIX}${probeReference}:${i}`);
      if (s && s.length > 0) best = pickEarliestIso(best, s);
    } catch {
      // Isolate storage read error
    }
  }
  return best;
}

function writeAttestedFact(storage: StorageLike | null, probeReference: string, creditAttestedAt: string | null): void {
  if (!storage || !probeReference || !creditAttestedAt) return;
  const key = `${FACT_ATTESTED_KEY_PREFIX}${probeReference}`;
  try {
    const existing = storage.getItem(key);
    const chosen = pickEarliestIso(existing, creditAttestedAt) ?? creditAttestedAt;
    if (!existing || existing !== chosen) {
      setStorageItemTracked(storage,key, chosen);
    }
  } catch {
    // Ignore storage quota / security errors
  }

  for (const shard of computeLegacyTimeShards(creditAttestedAt)) {
    const shardKey = `${FACT_ATTESTED_KEY_PREFIX}${probeReference}:${shard}`;
    try {
      const existing = storage.getItem(shardKey);
      const chosen = pickEarliestIso(existing, creditAttestedAt) ?? creditAttestedAt;
      if (!existing || existing !== chosen) {
        setStorageItemTracked(storage,shardKey, chosen);
      }
    } catch {
      // Ignore storage quota / security errors
    }
  }

  writeHexTrie(
    storage,
    `${FACT_ATTESTED_KEY_PREFIX}${probeReference}`,
    encodeTimestampToHex12(creditAttestedAt),
    creditAttestedAt,
  );
}

/**
 * Seals an ISO-8601 timestamp in-place with ZERO additional bytes (`'T'` at index 10 -> RFC-3339 lowercase `'t'`),
 * so even a byte-exact storage quota that has 0 spare bytes after persisting the raw timestamp accepts the seal!
 */
function sealIsoSameByteLength(iso: string): string {
  if (iso.length >= 11 && iso[10] === 'T') {
    return `${iso.slice(0, 10)}t${iso.slice(11)}`;
  }
  return `${iso}${DONE_TS_SEALED_FIRST_SUFFIX}`;
}

function parseDoneTsRaw(raw: string | null | undefined): { iso: string; sealedBeforeAmb: boolean } | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let sealedBeforeAmb = false;
  let candidate = raw;
  if (candidate.endsWith(DONE_TS_SEALED_FIRST_SUFFIX)) {
    sealedBeforeAmb = true;
    candidate = candidate.slice(0, -DONE_TS_SEALED_FIRST_SUFFIX.length);
  }
  if (candidate.length >= 11 && candidate[10] === 't') {
    sealedBeforeAmb = true;
    candidate = `${candidate.slice(0, 10)}T${candidate.slice(11)}`;
  }
  return isValidIsoTimestamp(candidate) ? { iso: candidate, sealedBeforeAmb } : null;
}

function readTrieAndShardDoneTimestamp(storage: StorageLike | null, probeReference: string): string | null {
  if (!storage || !probeReference) return null;
  let best = readHexTrieFirst(
    storage,
    `${FACT_DONE_TS_KEY_PREFIX}${probeReference}`,
    TRIE_HEX_LEN,
    false,
    (raw) => parseDoneTsRaw(raw)?.iso ?? null,
  );
  for (let i = 0; i < LEGACY_SHARD_COUNT; i += 1) {
    try {
      const parsed = parseDoneTsRaw(storage.getItem(`${FACT_DONE_TS_KEY_PREFIX}${probeReference}:${i}`));
      if (parsed) best = pickEarliestIso(best, parsed.iso);
    } catch {
      // Isolate storage read error
    }
  }
  return best;
}

function isRawPlanKeySealedBeforeAmb(storage: StorageLike, itemKey: string): boolean {
  try {
    const raw = storage.getItem(itemKey);
    if (!raw) return false;
    const parsed = savedPlanV3Schema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.remainderCompletedAt === null) return false;
    return Boolean(parseDoneTsRaw(parsed.data.remainderCompletedAt)?.sealedBeforeAmb);
  } catch {
    return false;
  }
}

function hasPreAmbCompletionEvidence(
  storage: StorageLike | null,
  probeReference: string,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): boolean {
  if (!storage || !probeReference) return false;
  for (let i = 0; i < LEGACY_SHARD_COUNT; i += 1) {
    try {
      if (parseDoneTsRaw(storage.getItem(`${FACT_DONE_TS_KEY_PREFIX}${probeReference}:${i}`))?.sealedBeforeAmb) {
        return true;
      }
    } catch {
      // Isolate storage read error
    }
  }
  const trieSealed = readHexTrieFirst(
    storage,
    `${FACT_DONE_TS_KEY_PREFIX}${probeReference}`,
    TRIE_HEX_LEN,
    false,
    (raw) => (parseDoneTsRaw(raw)?.sealedBeforeAmb ? true : null),
  );
  if (trieSealed) return true;
  if (scanDirectEnumeratedFactsForRef(storage, probeReference).doneSealedBeforeAmb) return true;

  // Check same-byte-length `'t'` seals on `completed_flow_v1`, `completed_plan_v1`, and `done_plan_v6`
  // (written ONLY AFTER their initial `setItem` returned and verified `readRawAmbiguousFact === null`!).
  try {
    const rawFlow = storage.getItem(buildCompletedFlowKey(probeReference));
    if (parseDoneTsRaw(rawFlow)?.sealedBeforeAmb) return true;
  } catch {
    // Isolate storage read error
  }
  if (isRawPlanKeySealedBeforeAmb(storage, buildCompletedPlanKey(probeReference))) return true;
  if (hintSlot) {
    if (
      isRawPlanKeySealedBeforeAmb(
        storage,
        buildDonePlanSlotKey(hintSlot.routeKey, hintSlot.inputAmountAtomic, probeReference),
      )
    ) {
      return true;
    }
  } else {
    const refSuffix = `::${probeReference}`;
    for (const itemKey of collectSlotItemKeysForFullScan(storage, probeReference)) {
      if (itemKey.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) && itemKey.endsWith(refSuffix)) {
        if (isRawPlanKeySealedBeforeAmb(storage, itemKey)) {
          return true;
        }
      }
    }
  }
  return false;
}

function normalizeUnsealedIso(iso: string): string {
  const parsed = parseDoneTsRaw(iso);
  return parsed ? parsed.iso : iso;
}

function normalizeUnsealedNullableIso(iso: string | null): string | null {
  if (iso === null) return null;
  return normalizeUnsealedIso(iso);
}

function writeTrieAndShardDoneTimestamp(
  storage: StorageLike | null,
  probeReference: string,
  rawCompletedAt: string | null,
  alreadyPreAmbSealed = false,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
): boolean {
  if (!storage || !probeReference || !rawCompletedAt) return false;
  const completedAt = normalizeUnsealedIso(rawCompletedAt);
  // `anyDoneTsSealed` tracks ONLY whether at least one `done_ts` shard/leaf is actually sealed on disk!
  let anyDoneTsSealed = false;
  if (readWinningAmbiguousFact(storage, probeReference, hintSlot) !== null) return false;

  for (const shard of computeLegacyTimeShards(completedAt)) {
    const shardKey = `${FACT_DONE_TS_KEY_PREFIX}${probeReference}:${shard}`;
    try {
      const initialShardRead = tryStorageGetItem(storage, shardKey);
      if (!initialShardRead.ok && !canConfirmKeyAbsentWithoutGetItem(storage, shardKey)) {
        continue;
      }
      let rawShardSnap = initialShardRead.value;
      let existingParsed = parseDoneTsRaw(rawShardSnap);
      let mustWriteSealed = alreadyPreAmbSealed || anyDoneTsSealed || Boolean(existingParsed?.sealedBeforeAmb);
      let shardStabilized = false;
      for (let spin = 0; spin < 8; spin += 1) {
        existingParsed = parseDoneTsRaw(rawShardSnap);
        mustWriteSealed = alreadyPreAmbSealed || anyDoneTsSealed || Boolean(existingParsed?.sealedBeforeAmb);
        const ambState = inspectAmbiguousState(storage, probeReference, hintSlot);
        if (ambState.status === 'ambiguous_wins') return anyDoneTsSealed;
        if (ambState.status === 'unreadable' && !mustWriteSealed) return anyDoneTsSealed;
        if (ambState.status === 'completed_wins' || ambState.status === 'unreadable_completed_wins') {
          mustWriteSealed = true;
        }
        const verifyShard = tryStorageGetItem(storage, shardKey);
        if (!verifyShard.ok && !canConfirmKeyAbsentWithoutGetItem(storage, shardKey)) {
          shardStabilized = false;
          break;
        }
        if (verifyShard.value !== rawShardSnap) {
          rawShardSnap = verifyShard.value;
          continue;
        }
        shardStabilized = true;
        break;
      }
      if (!shardStabilized) {
        if (parseDoneTsRaw(safeStorageGetItem(storage, shardKey))?.sealedBeforeAmb) {
          anyDoneTsSealed = true;
        }
        continue;
      }
      const chosenIso = normalizeUnsealedIso(pickEarliestIso(existingParsed?.iso ?? null, completedAt) ?? completedAt);
      if (mustWriteSealed) {
        const sealedVal = sealIsoSameByteLength(chosenIso);
        if (rawShardSnap !== sealedVal) {
          setStorageItemTracked(storage,shardKey, sealedVal);
        }
        if (parseDoneTsRaw(safeStorageGetItem(storage, shardKey))?.sealedBeforeAmb) {
          anyDoneTsSealed = true;
        }
      } else {
        if (rawShardSnap !== chosenIso) {
          setStorageItemTracked(storage,shardKey, chosenIso);
        }
        if (isAmbiguousConfirmedAbsent(storage, probeReference)) {
          let prevShardSnap = tryStorageGetItem(storage, shardKey);
          for (let spin = 0; spin < 8; spin += 1) {
            if (!prevShardSnap.ok) break;
            const afterParsed = parseDoneTsRaw(prevShardSnap.value);
            if (!afterParsed) break;
            const afterChosen = normalizeUnsealedIso(
              pickEarliestIso(afterParsed.iso, chosenIso) ?? afterParsed.iso,
            );
            const sealedAfter = sealIsoSameByteLength(afterChosen);
            if (prevShardSnap.value === sealedAfter) {
              anyDoneTsSealed = true;
              break;
            }
            if (!afterParsed.sealedBeforeAmb) {
              const ambDuringSeal = inspectAmbiguousState(storage, probeReference, hintSlot);
              if (ambDuringSeal.status === 'ambiguous_wins' || ambDuringSeal.status === 'unreadable') {
                break;
              }
            }
            const verifyShardSnap = tryStorageGetItem(storage, shardKey);
            if (!verifyShardSnap.ok) break;
            if (verifyShardSnap.value !== prevShardSnap.value) {
              prevShardSnap = verifyShardSnap;
              continue;
            }
            setStorageItemTracked(storage,shardKey, sealedAfter);
            if (parseDoneTsRaw(safeStorageGetItem(storage, shardKey))?.sealedBeforeAmb) {
              anyDoneTsSealed = true;
            }
            break;
          }
        }
      }
    } catch {
      // Ignore storage quota / security errors
    }
  }

  const hex12 = encodeTimestampToHex12(completedAt);
  if (!hex12) return anyDoneTsSealed;
  const scopePrefix = `${FACT_DONE_TS_KEY_PREFIX}${probeReference}`;
  const leafKey = `${scopePrefix}:L:${hex12}`;
  let mustSealLeaf =
    alreadyPreAmbSealed ||
    anyDoneTsSealed ||
    Boolean(parseDoneTsRaw(safeStorageGetItem(storage, leafKey))?.sealedBeforeAmb);
  const leafAmbState = inspectAmbiguousState(storage, probeReference, hintSlot);
  if (leafAmbState.status === 'ambiguous_wins') return anyDoneTsSealed;
  if (leafAmbState.status === 'unreadable' && !mustSealLeaf) return anyDoneTsSealed;
  if (leafAmbState.status === 'completed_wins' || leafAmbState.status === 'unreadable_completed_wins') {
    mustSealLeaf = true;
  } else if (!mustSealLeaf) {
    if (parseDoneTsRaw(safeStorageGetItem(storage, leafKey))?.sealedBeforeAmb) {
      mustSealLeaf = true;
    }
    const leafAmbState2 = inspectAmbiguousState(storage, probeReference, hintSlot);
    if (leafAmbState2.status === 'ambiguous_wins') return anyDoneTsSealed;
    if (leafAmbState2.status === 'unreadable' && !mustSealLeaf) return anyDoneTsSealed;
    if (leafAmbState2.status === 'completed_wins' || leafAmbState2.status === 'unreadable_completed_wins') {
      mustSealLeaf = true;
    }
  }
  writeHexTrie(
    storage,
    scopePrefix,
    hex12,
    mustSealLeaf ? sealIsoSameByteLength(completedAt) : completedAt,
  );
  if (mustSealLeaf || isAmbiguousConfirmedAbsent(storage, probeReference)) {
    try {
      const leafParsed = parseDoneTsRaw(safeStorageGetItem(storage, leafKey));
      if (leafParsed) {
        if (!leafParsed.sealedBeforeAmb && (mustSealLeaf || isAmbiguousConfirmedAbsent(storage, probeReference))) {
          setStorageItemTracked(storage,leafKey, sealIsoSameByteLength(leafParsed.iso));
        }
        if (parseDoneTsRaw(safeStorageGetItem(storage, leafKey))?.sealedBeforeAmb) {
          anyDoneTsSealed = true;
        }
      }
    } catch {
      // Ignore storage quota / security errors
    }
  }
  return anyDoneTsSealed;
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
    setStorageItemTracked(storage,key, remSig);
  } catch {
    // Ignore storage quota / security errors
  }
}

type RawCompletionPresence = 'present' | 'absent' | 'unreadable';

type AmbiguousInspection =
  | { status: 'absent' }
  | { status: 'unreadable' }
  | { status: 'unreadable_completed_wins' }
  | { status: 'ambiguous_wins'; fact: AmbiguousFact }
  | { status: 'completed_wins'; fact: AmbiguousFact };

const SYNTHESIZED_UNREADABLE_AMB_FACTS = new WeakSet<AmbiguousFact>();

export function isTemporaryUnreadableAmbiguousLock(plan: SafeCashoutPlan | null): boolean {
  return Boolean(plan && SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.has(plan));
}

function createSynthesizedUnreadableAmbFact(): AmbiguousFact {
  const fact: AmbiguousFact = {
    checkedAt: '1970-01-01T00:00:00.000Z',
    detail: 'Ambiguous probe state locked fail-closed while ambiguous record is unreadable.',
  };
  SYNTHESIZED_UNREADABLE_AMB_FACTS.add(fact);
  return fact;
}

function parsePersistedAmbiguousRaw(raw: string | null): AmbiguousFact | null {
  if (!raw) return null;
  try {
    const parsed = ambiguousFactSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Reads fixed write-once sequential ambiguous witness slots (`amb_slot:0..3`) plus read-only backward
 * compatibility for legacy R33 `takehome_fact_amb_item_v1:` witnesses:
 * - Zero reliance on module-local counters on writes; whichever writer commits `:0` first under cross-worker
 *   Lamport mutual exclusion permanently occupies `:0`.
 */
function safeGetValidStorageLength(storage: StorageLike): number | null {
  try {
    const len = storage.length;
    if (typeof len === 'number' && Number.isInteger(len) && len >= 0) {
      return len;
    }
  } catch {
    // Ignore getter failure
  }
  return null;
}

function getLegacyR33AmbItemKeysForRef(
  storage: StorageLike,
  probeReference: string,
  forceEnumScan: boolean,
): string[] {
  if (typeof storage.key !== 'function') return [];
  const curLen = safeGetValidStorageLength(storage);
  if (curLen === null) return [];

  if (curLen === 0) {
    ADAPTER_OUR_WRITTEN_KEYS.set(storage, new Set<string>());
    ADAPTER_R33_LEGACY_ITEMS.set(storage, {
      expectedLength: 0,
      foreignKeys: [],
      keysByRef: new Map(),
    });
    return [];
  }

  const ourKeys = ADAPTER_OUR_WRITTEN_KEYS.get(storage);
  const cached = ADAPTER_R33_LEGACY_ITEMS.get(storage);
  if (
    !forceEnumScan &&
    cached &&
    ourKeys &&
    cached.foreignKeys.length === 0 &&
    ourKeys.size === curLen &&
    cached.expectedLength === curLen
  ) {
    // Verify EVERY tracked key in `ourKeys` still exists (`value !== null`) with zero exemptions so an
    // equal-length `delete(anyTrackedKey) + set(legacyAmbItem)` substitution can never bypass R33 detection!
    let allOurKeysPresent = true;
    for (const okKey of ourKeys) {
      const checkRes = tryStorageGetItem(storage, okKey);
      if (!checkRes.ok || checkRes.value === null) {
        allOurKeysPresent = false;
        break;
      }
    }
    if (allOurKeysPresent) {
      return cached.keysByRef.get(probeReference) ?? [];
    }
  }

  const nextByRef = new Map<string, string[]>();
  const seenAll = new Set<string>();
  let completeScan = true;
  try {
    for (let i = 0; i < curLen; i += 1) {
      const k = storage.key(i);
      if (typeof k !== 'string' || k.length === 0) {
        completeScan = false;
        continue;
      }
      seenAll.add(k);
      if (k.startsWith(FACT_AMBIGUOUS_ITEM_KEY_PREFIX)) {
        const rest = k.slice(FACT_AMBIGUOUS_ITEM_KEY_PREFIX.length);
        const colonIdx = rest.indexOf(':');
        if (colonIdx > 0) {
          const ref = rest.slice(0, colonIdx);
          const list = nextByRef.get(ref) ?? [];
          if (!list.includes(k)) list.push(k);
          nextByRef.set(ref, list);
        }
      }
    }
    if (seenAll.size !== curLen || safeGetValidStorageLength(storage) !== curLen) {
      completeScan = false;
    }
  } catch {
    completeScan = false;
  }

  for (const list of nextByRef.values()) {
    list.sort();
  }
  if (completeScan) {
    const knownOurSet = ADAPTER_OUR_WRITTEN_KEYS.get(storage) ?? new Set<string>();
    if (!ADAPTER_OUR_WRITTEN_KEYS.has(storage)) {
      ADAPTER_OUR_WRITTEN_KEYS.set(storage, knownOurSet);
    }
    for (const trackedKey of Array.from(knownOurSet)) {
      if (!seenAll.has(trackedKey)) {
        knownOurSet.delete(trackedKey);
      }
    }
    const foreignKeys: string[] = [];
    for (const k of seenAll) {
      if (!knownOurSet.has(k)) {
        foreignKeys.push(k);
      }
    }
    ADAPTER_R33_LEGACY_ITEMS.set(storage, {
      expectedLength: curLen,
      foreignKeys,
      keysByRef: nextByRef,
    });
  }
  return nextByRef.get(probeReference) ?? [];
}

function inspectPersistedAmbSlots(
  storage: StorageLike,
  probeReference: string,
  forceLegacyItemEnum = false,
): {
  earliestFact: AmbiguousFact | null;
  hasAnySlotOrUnreadable: boolean;
  hasUnreadableOrCorrupt: boolean;
  anyHadPhantom: boolean;
} {
  let earliestSlotFact: AmbiguousFact | null = null;
  let earliestLegacyItemFact: AmbiguousFact | null = null;
  let hasAnySlotOrUnreadable = false;
  let hasUnreadableOrCorrupt = false;
  let anyHadPhantom = false;

  for (let s = 0; s < AMB_EVENT_SLOT_COUNT; s += 1) {
    const slotKey = `${FACT_AMBIGUOUS_SLOT_KEY_PREFIX}${probeReference}:${s}`;
    const r = tryStorageGetItem(storage, slotKey);
    if (!r.ok) {
      if (!canConfirmKeyAbsentWithoutGetItem(storage, slotKey)) {
        hasAnySlotOrUnreadable = true;
        hasUnreadableOrCorrupt = true;
      }
      continue;
    }
    if (r.value === null) continue;
    hasAnySlotOrUnreadable = true;
    const parsed = parsePersistedAmbiguousRaw(r.value);
    if (!parsed) {
      hasUnreadableOrCorrupt = true;
    } else {
      if (parsed.hadPhantomCompletedMarker) anyHadPhantom = true;
      if (!earliestSlotFact) earliestSlotFact = parsed;
    }
  }

  const legacyKeys = getLegacyR33AmbItemKeysForRef(
    storage,
    probeReference,
    forceLegacyItemEnum || hasAnySlotOrUnreadable,
  );
  if (legacyKeys.length > 0) {
    for (const lk of legacyKeys) {
      const r = tryStorageGetItem(storage, lk);
      if (!r.ok) {
        if (!canConfirmKeyAbsentWithoutGetItem(storage, lk)) {
          hasAnySlotOrUnreadable = true;
          hasUnreadableOrCorrupt = true;
        }
        continue;
      }
      if (r.value === null) continue;
      hasAnySlotOrUnreadable = true;
      const parsed = parsePersistedAmbiguousRaw(r.value);
      if (!parsed) {
        hasUnreadableOrCorrupt = true;
      } else {
        if (parsed.hadPhantomCompletedMarker) anyHadPhantom = true;
        if (!earliestLegacyItemFact) earliestLegacyItemFact = parsed;
      }
    }
  }

  let earliestFact = earliestSlotFact ?? earliestLegacyItemFact;
  if (earliestFact && anyHadPhantom && !earliestFact.hadPhantomCompletedMarker) {
    earliestFact = { ...earliestFact, hadPhantomCompletedMarker: true };
  }
  return {
    earliestFact,
    hasAnySlotOrUnreadable,
    hasUnreadableOrCorrupt,
    anyHadPhantom,
  };
}

interface SameThreadAmbLockState {
  storage: StorageLike;
  writerId: string;
  myBKey: string | null;
  acquired: boolean;
  unlockedSingleWriterQuotaFallback: boolean;
  writeEpoch: number;
  inFlightPrimaryFact: AmbiguousFact | null;
  nestedCommittedFacts: AmbiguousFact[];
}

function getSameThreadAmbLockMap(): Map<string, SameThreadAmbLockState[]> {
  const g = globalThis as unknown as Record<symbol, Map<string, SameThreadAmbLockState[]> | undefined>;
  let map = g[SAME_THREAD_AMB_LOCKS_SYMBOL];
  if (!map) {
    map = new Map<string, SameThreadAmbLockState[]>();
    g[SAME_THREAD_AMB_LOCKS_SYMBOL] = map;
  }
  return map;
}

function pushSameThreadAmbLockState(probeReference: string, state: SameThreadAmbLockState): void {
  const map = getSameThreadAmbLockMap();
  const list = map.get(probeReference);
  if (list) {
    list.push(state);
  } else {
    map.set(probeReference, [state]);
  }
}

function removeSameThreadAmbLockState(probeReference: string, state: SameThreadAmbLockState): void {
  const map = getSameThreadAmbLockMap();
  const list = map.get(probeReference);
  if (!list) return;
  const idx = list.indexOf(state);
  if (idx >= 0) {
    list.splice(idx, 1);
  }
  if (list.length === 0) {
    map.delete(probeReference);
  }
}

function findMatchingSameThreadAmbLockState(
  probeReference: string,
  storage: StorageLike,
): SameThreadAmbLockState | undefined {
  const list = getSameThreadAmbLockMap().get(probeReference);
  if (!list || list.length === 0) return undefined;
  const now = Date.now();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const candidate = list[i]!;
    if (candidate.storage === storage) {
      return candidate;
    }
    if (candidate.myBKey !== null) {
      const observed = parseLiveAmbLockToken(safeStorageGetItem(storage, candidate.myBKey), now);
      if (observed.owner === candidate.writerId) {
        return candidate;
      }
    }
  }
  return undefined;
}

function isQuotaExceededStorageError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const tag = Object.prototype.toString.call(err);
  const isErrorLikeInstance =
    err instanceof Error ||
    (typeof DOMException !== 'undefined' && err instanceof DOMException) ||
    tag === '[object Error]' ||
    tag === '[object DOMException]';
  if (!isErrorLikeInstance) return false;

  const maybeErr = err as { name?: unknown; message?: unknown; code?: unknown };
  const name = typeof maybeErr.name === 'string' ? maybeErr.name : '';
  const message = typeof maybeErr.message === 'string' ? maybeErr.message : '';
  if (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    name === 'QUOTA_EXCEEDED_ERR'
  ) {
    return true;
  }
  if (name !== '' && name !== 'Error') {
    return false;
  }
  if (maybeErr.code === 22 || maybeErr.code === 1014) {
    return true;
  }
  return /^(QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED)\b/i.test(message.trim());
}

function generateUniqueAmbWriterId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback below
  }
  return `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function parseLiveAmbLockToken(raw: string | null, nowMs: number): { live: boolean; owner: string | null } {
  if (!raw || raw.length === 0) return { live: false, owner: null };
  const sep = raw.lastIndexOf('|');
  const owner = sep > 0 ? raw.slice(0, sep) : raw;
  const ts = sep > 0 ? Number(raw.slice(sep + 1)) : Number.NaN;
  if (!owner) return { live: false, owner: null };
  const live = !Number.isFinite(ts) || nowMs - ts < AMB_LOCK_STALE_TTL_MS;
  return { live, owner: live ? owner : null };
}

function collectKnownAmbLockPeers(
  storage: StorageLike,
  probeReference: string,
  observedX: string | null,
): Set<string> {
  const peers = new Set<string>();
  const now = Date.now();
  if (observedX && observedX.length > 0) {
    const parsedX = parseLiveAmbLockToken(observedX, now);
    if (parsedX.owner) peers.add(parsedX.owner);
  }
  const yParsed = parseLiveAmbLockToken(safeStorageGetItem(storage, `${AMB_LOCK_Y_KEY_PREFIX}${probeReference}`), now);
  if (yParsed.owner) peers.add(yParsed.owner);
  for (let p = 0; p < AMB_LOCK_PEER_SLOTS; p += 1) {
    const pVal = parseLiveAmbLockToken(
      safeStorageGetItem(storage, `${AMB_LOCK_PEER_KEY_PREFIX}${probeReference}:${p}`),
      now,
    );
    if (pVal.owner) peers.add(pVal.owner);
  }
  if (typeof storage.key === 'function') {
    const bPrefix = `${AMB_LOCK_B_KEY_PREFIX}${probeReference}:`;
    try {
      const len = storage.length;
      if (typeof len === 'number' && Number.isInteger(len) && len >= 0) {
        for (let i = 0; i < len; i += 1) {
          const k = storage.key(i);
          if (typeof k === 'string' && k.startsWith(bPrefix)) {
            const id = k.slice(bPrefix.length);
            if (id.length > 0) peers.add(id);
          }
        }
      }
    } catch {
      // Ignore enumeration errors during lock peer discovery
    }
  }
  return peers;
}

function inspectLiveAmbLockPeers(
  storage: StorageLike,
  probeReference: string,
  excludeWriterId: string,
): 'none_confirmed' | 'live_present' | 'unreadable' {
  const now = Date.now();
  const checkLockKey = (key: string): 'absent_or_self' | 'live_other' | 'unreadable' => {
    const res = tryStorageGetItem(storage, key);
    if (!res.ok) {
      return canConfirmKeyAbsentWithoutGetItem(storage, key) ? 'absent_or_self' : 'unreadable';
    }
    const parsed = parseLiveAmbLockToken(res.value, now);
    if (parsed.live && parsed.owner && parsed.owner !== excludeWriterId) {
      return 'live_other';
    }
    return 'absent_or_self';
  };

  const xStatus = checkLockKey(`${AMB_LOCK_X_KEY_PREFIX}${probeReference}`);
  if (xStatus === 'live_other') return 'live_present';
  const yStatus = checkLockKey(`${AMB_LOCK_Y_KEY_PREFIX}${probeReference}`);
  if (yStatus === 'live_other') return 'live_present';
  let sawUnreadable = xStatus === 'unreadable' || yStatus === 'unreadable';

  for (let p = 0; p < AMB_LOCK_PEER_SLOTS; p += 1) {
    const pStatus = checkLockKey(`${AMB_LOCK_PEER_KEY_PREFIX}${probeReference}:${p}`);
    if (pStatus === 'live_other') return 'live_present';
    if (pStatus === 'unreadable') sawUnreadable = true;
  }

  if (typeof storage.key === 'function') {
    const bPrefix = `${AMB_LOCK_B_KEY_PREFIX}${probeReference}:`;
    try {
      const len = storage.length;
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
        sawUnreadable = true;
      } else {
        const seen = new Set<string>();
        for (let i = 0; i < len; i += 1) {
          const k = storage.key(i);
          if (typeof k !== 'string' || k.length === 0) {
            sawUnreadable = true;
            continue;
          }
          seen.add(k);
          if (k.startsWith(bPrefix)) {
            const id = k.slice(bPrefix.length);
            if (id && id !== excludeWriterId) {
              const bStatus = checkLockKey(k);
              if (bStatus === 'live_other') return 'live_present';
              if (bStatus === 'unreadable') sawUnreadable = true;
            }
          }
        }
        if (seen.size !== len || storage.length !== len) {
          sawUnreadable = true;
        }
      }
    } catch {
      sawUnreadable = true;
    }
  } else {
    // Non-enumerable `{ getItem, setItem }` adapters cannot prove absence of `takehome_amb_lock_b_v1:${ref}:*`!
    sawUnreadable = true;
  }
  return sawUnreadable ? 'unreadable' : 'none_confirmed';
}

function hasAnyLiveAmbLockPeer(
  storage: StorageLike,
  probeReference: string,
  excludeWriterId: string,
): boolean {
  return inspectLiveAmbLockPeers(storage, probeReference, excludeWriterId) !== 'none_confirmed';
}

interface CrossWorkerAmbLockContext {
  acquired: boolean;
  unlockedSingleWriterQuotaFallback: boolean;
  renewLease: () => void;
  getWriteEpoch: () => number;
  bumpWriteEpoch: () => void;
  getInFlightPrimaryFact: () => AmbiguousFact | null;
  setInFlightPrimaryFact: (fact: AmbiguousFact | null) => void;
  recordCommittedFact: (fact: AmbiguousFact) => void;
  getEarliestCommittedFact: () => AmbiguousFact | null;
}

/**
 * Cross-worker Lamport (1987) Fast Mutual Exclusion over `StorageLike`:
 * - Guarantees two independent Node Workers / tabs sharing storage cannot simultaneously enter the
 *   first-witness (`ambKey` + `amb_slot:0`) critical section and overwrite each other's `amb_slot:0`.
 * - NEVER reports `acquired: true` on wait-budget timeout or mid-handshake write failure; only permits
 *   `unlockedSingleWriterQuotaFallback: true` when the very first lock key fails with a confirmed
 *   `QuotaExceededError` AND peer inspection positively confirms `'none_confirmed'` with zero read errors.
 */
function withCrossWorkerAmbLock<T>(
  storage: StorageLike,
  probeReference: string,
  fn: (ctx: CrossWorkerAmbLockContext) => T,
): T {
  const outerState = findMatchingSameThreadAmbLockState(probeReference, storage);
  if (outerState !== undefined) {
    return fn({
      acquired: outerState.acquired,
      unlockedSingleWriterQuotaFallback: outerState.unlockedSingleWriterQuotaFallback,
      renewLease: () => {},
      getWriteEpoch: () => outerState.writeEpoch,
      bumpWriteEpoch: () => {
        outerState.writeEpoch += 1;
      },
      getInFlightPrimaryFact: () => outerState.inFlightPrimaryFact,
      setInFlightPrimaryFact: (next) => {
        if (outerState.inFlightPrimaryFact === null || next === null) {
          outerState.inFlightPrimaryFact = next;
        }
      },
      recordCommittedFact: (fact) => {
        outerState.nestedCommittedFacts.push(fact);
      },
      getEarliestCommittedFact: () => outerState.nestedCommittedFacts[0] ?? null,
    });
  }

  const writerId = generateUniqueAmbWriterId();
  const lockXKey = `${AMB_LOCK_X_KEY_PREFIX}${probeReference}`;
  const lockYKey = `${AMB_LOCK_Y_KEY_PREFIX}${probeReference}`;
  const myBKey = `${AMB_LOCK_B_KEY_PREFIX}${probeReference}:${writerId}`;
  let claimedPeerSlotKey: string | null = null;

  const peerStateBefore = inspectLiveAmbLockPeers(storage, probeReference, writerId);
  try {
    setStorageItemTracked(storage, myBKey, `${writerId}|${Date.now()}`);
  } catch (err) {
    const myBVerify = tryStorageGetItem(storage, myBKey);
    const canSingleWriterQuotaFallback =
      isQuotaExceededStorageError(err) &&
      peerStateBefore === 'none_confirmed' &&
      inspectLiveAmbLockPeers(storage, probeReference, writerId) === 'none_confirmed' &&
      myBVerify.ok &&
      myBVerify.value === null;
    const fbState: SameThreadAmbLockState = {
      storage,
      writerId,
      myBKey: null,
      acquired: false,
      unlockedSingleWriterQuotaFallback: canSingleWriterQuotaFallback,
      writeEpoch: 0,
      inFlightPrimaryFact: null,
      nestedCommittedFacts: [],
    };
    pushSameThreadAmbLockState(probeReference, fbState);
    try {
      return fn({
        acquired: false,
        unlockedSingleWriterQuotaFallback: canSingleWriterQuotaFallback,
        renewLease: () => {},
        getWriteEpoch: () => fbState.writeEpoch,
        bumpWriteEpoch: () => {
          fbState.writeEpoch += 1;
        },
        getInFlightPrimaryFact: () => fbState.inFlightPrimaryFact,
        setInFlightPrimaryFact: (next) => {
          fbState.inFlightPrimaryFact = next;
        },
        recordCommittedFact: (fact) => {
          fbState.nestedCommittedFacts.push(fact);
        },
        getEarliestCommittedFact: () => fbState.nestedCommittedFacts[0] ?? null,
      });
    } finally {
      removeSameThreadAmbLockState(probeReference, fbState);
    }
  }

  let startSlot = 0;
  for (let i = 0; i < writerId.length; i += 1) {
    startSlot = (startSlot * 31 + writerId.charCodeAt(i)) >>> 0;
  }
  for (let offset = 0; offset < AMB_LOCK_PEER_SLOTS; offset += 1) {
    const idx = (startSlot + offset) % AMB_LOCK_PEER_SLOTS;
    const pKey = `${AMB_LOCK_PEER_KEY_PREFIX}${probeReference}:${idx}`;
    const curP = parseLiveAmbLockToken(safeStorageGetItem(storage, pKey), Date.now());
    if (!curP.live) {
      try {
        setStorageItemTracked(storage, pKey, `${writerId}|${Date.now()}`);
        claimedPeerSlotKey = pKey;
      } catch {
        // Ignore peer-slot quota error
      }
      break;
    }
  }

  let acquired = false;
  const deadline = Date.now() + AMB_LOCK_WAIT_BUDGET_MS;
  try {
    while (Date.now() < deadline) {
      const now = Date.now();
      setStorageItemTracked(storage, myBKey, `${writerId}|${now}`);
      setStorageItemTracked(storage, lockXKey, `${writerId}|${now}`);

      const y1 = parseLiveAmbLockToken(safeStorageGetItem(storage, lockYKey), Date.now());
      if (y1.live && y1.owner !== writerId) {
        setStorageItemTracked(storage, myBKey, '');
        let y1Cleared = false;
        while (Date.now() < deadline) {
          if (!parseLiveAmbLockToken(safeStorageGetItem(storage, lockYKey), Date.now()).live) {
            y1Cleared = true;
            break;
          }
        }
        if (!y1Cleared) break;
        continue;
      }

      setStorageItemTracked(storage, lockYKey, `${writerId}|${Date.now()}`);

      const xNow = parseLiveAmbLockToken(safeStorageGetItem(storage, lockXKey), Date.now());
      if (xNow.owner !== writerId) {
        setStorageItemTracked(storage, myBKey, '');
        const peers = collectKnownAmbLockPeers(storage, probeReference, safeStorageGetItem(storage, lockXKey));
        let allPeersCleared = true;
        for (const peerId of peers) {
          if (peerId === writerId) continue;
          const peerBKey = `${AMB_LOCK_B_KEY_PREFIX}${probeReference}:${peerId}`;
          while (parseLiveAmbLockToken(safeStorageGetItem(storage, peerBKey), Date.now()).live) {
            if (Date.now() >= deadline) {
              allPeersCleared = false;
              break;
            }
          }
          if (!allPeersCleared) break;
        }
        if (!allPeersCleared) break;

        const y2 = parseLiveAmbLockToken(safeStorageGetItem(storage, lockYKey), Date.now());
        if (!y2.live || y2.owner !== writerId) {
          let y2Cleared = false;
          while (Date.now() < deadline) {
            if (!parseLiveAmbLockToken(safeStorageGetItem(storage, lockYKey), Date.now()).live) {
              y2Cleared = true;
              break;
            }
          }
          if (!y2Cleared) break;
          continue;
        }
      }

      const finalY = parseLiveAmbLockToken(safeStorageGetItem(storage, lockYKey), Date.now());
      if (finalY.live && finalY.owner === writerId) {
        acquired = true;
        break;
      }
    }
  } catch {
    acquired = false;
  }

  const renewLease = () => {
    if (!acquired) return;
    const now = Date.now();
    try {
      setStorageItemTracked(storage, myBKey, `${writerId}|${now}`);
      if (parseLiveAmbLockToken(safeStorageGetItem(storage, lockYKey), now).owner === writerId) {
        setStorageItemTracked(storage, lockYKey, `${writerId}|${now}`);
      }
      if (claimedPeerSlotKey) {
        const curP = parseLiveAmbLockToken(safeStorageGetItem(storage, claimedPeerSlotKey), now);
        if (curP.owner === writerId) {
          setStorageItemTracked(storage, claimedPeerSlotKey, `${writerId}|${now}`);
        }
      }
    } catch {
      // Ignore lease refresh quota error
    }
  };

  const liveState: SameThreadAmbLockState = {
    storage,
    writerId,
    myBKey,
    acquired,
    unlockedSingleWriterQuotaFallback: false,
    writeEpoch: 0,
    inFlightPrimaryFact: null,
    nestedCommittedFacts: [],
  };
  pushSameThreadAmbLockState(probeReference, liveState);
  try {
    return fn({
      acquired,
      unlockedSingleWriterQuotaFallback: false,
      renewLease,
      getWriteEpoch: () => liveState.writeEpoch,
      bumpWriteEpoch: () => {
        liveState.writeEpoch += 1;
      },
      getInFlightPrimaryFact: () => liveState.inFlightPrimaryFact,
      setInFlightPrimaryFact: (next) => {
        liveState.inFlightPrimaryFact = next;
      },
      recordCommittedFact: (fact) => {
        liveState.nestedCommittedFacts.push(fact);
      },
      getEarliestCommittedFact: () => liveState.nestedCommittedFacts[0] ?? null,
    });
  } finally {
    removeSameThreadAmbLockState(probeReference, liveState);
    // Always release `lockYKey` whenever we still own it (including when we wrote `lockYKey` and timed out waiting for `peerB`)!
    try {
      const curY = parseLiveAmbLockToken(safeStorageGetItem(storage, lockYKey), Date.now());
      if (curY.owner === writerId) {
        setStorageItemTracked(storage, lockYKey, '');
      }
    } catch {
      // Ignore release quota error
    }
    try {
      setStorageItemTracked(storage, myBKey, '');
    } catch {
      // Ignore release quota error
    }
    if (claimedPeerSlotKey) {
      try {
        const curP = parseLiveAmbLockToken(safeStorageGetItem(storage, claimedPeerSlotKey), Date.now());
        if (curP.owner === writerId) {
          setStorageItemTracked(storage, claimedPeerSlotKey, '');
        }
      } catch {
        // Ignore release quota error
      }
    }
  }
}

function recordAmbSlotWitness(
  storage: StorageLike,
  probeReference: string,
  serializedFact: string,
): void {
  const slot0Key = `${FACT_AMBIGUOUS_SLOT_KEY_PREFIX}${probeReference}:0`;
  const cur0 = tryStorageGetItem(storage, slot0Key);
  if (!cur0.ok || cur0.value !== null) return;
  try {
    setStorageItemTracked(storage, slot0Key, serializedFact);
  } catch {
    // Ignore quota error on auxiliary slot-0 witness
  }
}

/**
 * Positively confirms that `ambKey` (and any auxiliary `AMBIGUOUS` slot witness) is genuinely absent:
 * - Never treats a `getItem` read error as absence unless complete enumeration proves absence.
 * - Never treats a non-null corrupt / truncated string in `ambKey` as absence.
 */
function isAmbiguousConfirmedAbsent(storage: StorageLike | null, probeReference: string): boolean {
  if (!storage || !probeReference) return false;
  const ambKey = `${FACT_AMBIGUOUS_KEY_PREFIX}${probeReference}`;
  const res = tryStorageGetItem(storage, ambKey);
  if (!res.ok) {
    if (!canConfirmKeyAbsentWithoutGetItem(storage, ambKey)) return false;
  } else if (res.value !== null) {
    return false;
  }
  const ev = inspectPersistedAmbSlots(storage, probeReference, true);
  return !ev.hasAnySlotOrUnreadable;
}

/**
 * Single-pass 3-state check for raw completion evidence on disk (`'present' | 'absent' | 'unreadable'`):
 * - Memoizes every `tryStorageGetItem` within the pass so each candidate key is read AT MOST ONCE.
 * - Wraps `storage.length` getter access strictly inside `try/catch` and inspects non-enumerable
 *   fallback indexes (`PLAN_SLOT_INDEX_KEY` + `ADAPTER_KNOWN_SLOT_KEYS`) directly through `readKey`
 *   without any pre-filtering `getItem` that could drop a transiently failing completion receipt.
 */
function inspectRawCompletionPresence(
  storage: StorageLike,
  probeReference: string,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
  includeOrphanLeafScan = true,
): RawCompletionPresence {
  const memo = new Map<string, string | null>();
  let sawUnreadable = false;
  const readKey = (key: string): string | null => {
    if (memo.has(key)) {
      return memo.get(key) ?? null;
    }
    const res = tryStorageGetItem(storage, key);
    if (!res.ok) {
      if (!canConfirmKeyAbsentWithoutGetItem(storage, key)) {
        sawUnreadable = true;
      }
      memo.set(key, null);
      return null;
    }
    memo.set(key, res.value);
    return res.value;
  };
  const hasCompletedPlanInRaw = (raw: string | null): boolean => {
    if (!raw) return false;
    try {
      const parsed = savedPlanV3Schema.safeParse(JSON.parse(raw));
      return Boolean(
        parsed.success &&
          parsed.data.probeReference === probeReference &&
          parsed.data.remainderCompletedAt !== null,
      );
    } catch {
      return false;
    }
  };

  const directFlow = readKey(buildCompletedFlowKey(probeReference));
  if (directFlow && directFlow.length > 0) return 'present';

  for (let i = 0; i < LEGACY_SHARD_COUNT; i += 1) {
    if (parseDoneTsRaw(readKey(`${FACT_DONE_TS_KEY_PREFIX}${probeReference}:${i}`)) !== null) {
      return 'present';
    }
  }

  const doneScope = `${FACT_DONE_TS_KEY_PREFIX}${probeReference}`;
  const walkDoneTrie = (prefix: string, depth: number): boolean => {
    if (depth === TRIE_HEX_LEN - 1) {
      for (let i = 0; i < 16; i += 1) {
        const fullHex = `${prefix}${HEX_DIGITS[i]!}`;
        if (parseDoneTsRaw(readKey(`${doneScope}:L:${fullHex}`)) !== null) {
          return true;
        }
      }
      return false;
    }
    for (let i = 0; i < 16; i += 1) {
      const nextPrefix = `${prefix}${HEX_DIGITS[i]!}`;
      if (readKey(`${doneScope}:B:${nextPrefix}`) === '1') {
        if (walkDoneTrie(nextPrefix, depth + 1)) return true;
      }
    }
    return false;
  };
  if (walkDoneTrie('', 0)) return 'present';

  const knownHexes = KNOWN_TRIE_LEAVES_BY_SCOPE.get(doneScope);
  if (knownHexes) {
    for (const candidateHex of knownHexes) {
      if (candidateHex.length === TRIE_HEX_LEN) {
        if (parseDoneTsRaw(readKey(`${doneScope}:L:${candidateHex}`)) !== null) {
          return 'present';
        }
      }
    }
  }

  const blobRaw = readKey(COMPLETED_FLOWS_STORAGE_KEY);
  if (blobRaw && !probeReference.startsWith('plan-')) {
    try {
      const parsedBlob: unknown = JSON.parse(blobRaw);
      if (parsedBlob && typeof parsedBlob === 'object' && !Array.isArray(parsedBlob)) {
        const val = (parsedBlob as Record<string, unknown>)[probeReference];
        if (typeof val === 'string' && val.length > 0) return 'present';
      }
    } catch {
      // Isolate corrupt legacy tombstone blob
    }
  }

  if (hasCompletedPlanInRaw(readKey(buildCompletedPlanKey(probeReference)))) {
    return 'present';
  }

  if (hintSlot) {
    if (
      hasCompletedPlanInRaw(
        readKey(buildDonePlanSlotKey(hintSlot.routeKey, hintSlot.inputAmountAtomic, probeReference)),
      )
    ) {
      return 'present';
    }
    if (
      hasCompletedPlanInRaw(
        readKey(buildPlanSlotItemKey(hintSlot.routeKey, hintSlot.inputAmountAtomic, probeReference)),
      )
    ) {
      return 'present';
    }
    if (hasCompletedPlanInRaw(readKey(buildPlanSlotItemKey(hintSlot.routeKey, hintSlot.inputAmountAtomic)))) {
      return 'present';
    }
  }

  for (const legacyKey of LEGACY_STORAGE_KEYS_ASC) {
    const legRaw = readKey(legacyKey);
    if (!legRaw) continue;
    try {
      const legJson: unknown = JSON.parse(legRaw);
      const v3 = savedPlanV3Schema.safeParse(legJson);
      if (v3.success) {
        if (v3.data.probeReference === probeReference && v3.data.remainderCompletedAt !== null) {
          return 'present';
        }
        continue;
      }
      const v2 = savedPlanV2Schema.safeParse(legJson);
      if (v2.success && v2.data.probeReference === probeReference && v2.data.remainderCompletedAt !== null) {
        return 'present';
      }
    } catch {
      // Isolate corrupt legacy JSON
    }
  }

  for (const mapKey of [LEGACY_V3_MAP_KEY, STORAGE_MAP_KEY] as const) {
    const rawMap = readKey(mapKey);
    if (!rawMap) continue;
    try {
      const parsedObj: unknown = JSON.parse(rawMap);
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        for (const val of Object.values(parsedObj as Record<string, unknown>)) {
          const parsed = savedPlanV3Schema.safeParse(val);
          if (parsed.success && parsed.data.probeReference === probeReference && parsed.data.remainderCompletedAt !== null) {
            return 'present';
          }
        }
      }
    } catch {
      // Isolate corrupt legacy map JSON
    }
  }

  const isMatchingSlotCompletionKey = (itemKey: string, refSuffix: string): boolean => {
    if (isInternalDoneMetaKey(itemKey)) return false;
    if (itemKey.startsWith(DONE_PLAN_SLOT_KEY_PREFIX)) {
      return itemKey.endsWith(refSuffix);
    }
    if (itemKey.startsWith(PLAN_SLOT_KEY_PREFIX)) {
      return itemKey.endsWith(refSuffix) || !itemKey.includes('::', PLAN_SLOT_KEY_PREFIX.length + 1);
    }
    return false;
  };

  if (includeOrphanLeafScan || !hintSlot) {
    const refSuffix = `::${probeReference}`;
    const donePrefix = `${FACT_DONE_TS_KEY_PREFIX}${probeReference}:`;
    if (typeof storage.key === 'function') {
      try {
        const len = storage.length;
        if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
          sawUnreadable = true;
        } else {
          const seenEnumKeys = new Set<string>();
          for (let i = 0; i < len; i += 1) {
            const k = storage.key(i);
            if (typeof k !== 'string' || k.length === 0) {
              sawUnreadable = true;
              continue;
            }
            seenEnumKeys.add(k);
            if (!k.includes(':B:')) {
              const lIdx = k.lastIndexOf(':L:');
              if (lIdx > 0) {
                const hex = k.slice(lIdx + 3);
                if (hex.length === TRIE_HEX_LEN) {
                  rememberKnownTrieHex(k.slice(0, lIdx), hex);
                }
              }
              if (k.startsWith(donePrefix)) {
                if (parseDoneTsRaw(readKey(k)) !== null) {
                  return 'present';
                }
              }
            }
            if (isMatchingSlotCompletionKey(k, refSuffix)) {
              if (hasCompletedPlanInRaw(readKey(k))) {
                return 'present';
              }
            } else if (k.startsWith(ACTIVE_FLOW_REF_KEY_PREFIX)) {
              const slotKey = k.slice(ACTIVE_FLOW_REF_KEY_PREFIX.length);
              const ref = readKey(k);
              if (slotKey && ref === probeReference) {
                if (hasCompletedPlanInRaw(readKey(`${DONE_PLAN_SLOT_KEY_PREFIX}${slotKey}::${probeReference}`))) {
                  return 'present';
                }
                if (hasCompletedPlanInRaw(readKey(`${PLAN_SLOT_KEY_PREFIX}${slotKey}::${probeReference}`))) {
                  return 'present';
                }
              }
            }
          }
          if (seenEnumKeys.size !== len || storage.length !== len) {
            sawUnreadable = true;
          }
        }
      } catch {
        sawUnreadable = true;
      }
    }

    for (const refPtrKey of [
      `${DONE_IN_NAMESPACE_REF_KEY_PREFIX}${probeReference}`,
      `${DONE_SLOT_BY_REF_KEY_PREFIX}${probeReference}`,
    ]) {
      const directDoneKeyByRef = readKey(refPtrKey);
      if (directDoneKeyByRef && isMatchingSlotCompletionKey(directDoneKeyByRef, refSuffix)) {
        if (hasCompletedPlanInRaw(readKey(directDoneKeyByRef))) {
          return 'present';
        }
      }
    }

    for (let s = 0; s < DONE_IN_NAMESPACE_IDX_SLOT_COUNT; s += 1) {
      const slotEntry = readKey(`${DONE_IN_NAMESPACE_IDX_SLOT_PREFIX}${s}`);
      if (!slotEntry) continue;
      const normSlotKey = normalizeFallbackIndexEntry(slotEntry);
      if (isMatchingSlotCompletionKey(normSlotKey, refSuffix)) {
        if (hasCompletedPlanInRaw(readKey(normSlotKey))) {
          return 'present';
        }
      }
    }

    for (let s = 0; s < FALLBACK_INDEX_SLOT_COUNT; s += 1) {
      const slotEntry = readKey(`${FALLBACK_INDEX_SLOT_KEY_PREFIX}${s}`);
      if (!slotEntry) continue;
      const normSlotKey = normalizeFallbackIndexEntry(slotEntry);
      if (isMatchingSlotCompletionKey(normSlotKey, refSuffix)) {
        if (hasCompletedPlanInRaw(readKey(normSlotKey))) {
          return 'present';
        }
      }
    }

    const rawIndex = readKey(PLAN_SLOT_INDEX_KEY);
    if (rawIndex) {
      try {
        const parsed: unknown = JSON.parse(rawIndex);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (typeof entry === 'string' && entry.length > 0) {
              const normKey = normalizeFallbackIndexEntry(entry);
              if (isMatchingSlotCompletionKey(normKey, refSuffix)) {
                if (hasCompletedPlanInRaw(readKey(normKey))) {
                  return 'present';
                }
              }
            }
          }
        }
      } catch {
        // Isolate corrupt slot index JSON
      }
    }

    const tracked = ADAPTER_KNOWN_SLOT_KEYS.get(storage);
    if (tracked) {
      for (const trackedKey of tracked) {
        if (isMatchingSlotCompletionKey(trackedKey, refSuffix)) {
          if (hasCompletedPlanInRaw(readKey(trackedKey))) {
            return 'present';
          }
        }
      }
    }
  }

  return sawUnreadable ? 'unreadable' : 'absent';
}

/**
 * Single-read atomic inspection of `ambKey` (merged with immutable per-event witnesses) and terminal precedence:
 * - Treats both throwing `ambKey` reads (when not confirmed absent) AND non-null corrupt/truncated `ambKey`
 *   payloads as `'unreadable'` (unless a pre-ambiguous `'t'` completion seal exists).
 */
function inspectAmbiguousState(
  storage: StorageLike | null,
  probeReference: string,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
  knownDonePresence?: RawCompletionPresence,
  forceLegacyItemEnum = false,
): AmbiguousInspection {
  if (!storage || !probeReference) return { status: 'absent' };
  const ambKey = `${FACT_AMBIGUOUS_KEY_PREFIX}${probeReference}`;
  const res = tryStorageGetItem(storage, ambKey);
  const markerPeek = tryStorageGetItem(storage, `${FIRST_TERMINAL_KEY_PREFIX}${probeReference}`);
  const shouldScanLegacyItems =
    forceLegacyItemEnum || !res.ok || res.value !== null || !markerPeek.ok || markerPeek.value !== null;
  const ev = inspectPersistedAmbSlots(storage, probeReference, shouldScanLegacyItems);

  const primaryUnreadable = !res.ok && !canConfirmKeyAbsentWithoutGetItem(storage, ambKey);
  const primaryFact = res.ok ? parsePersistedAmbiguousRaw(res.value) : null;
  const primaryCorrupt = res.ok && res.value !== null && primaryFact === null;

  const anyPhantom = ev.anyHadPhantom || Boolean(primaryFact?.hadPhantomCompletedMarker);
  let fact: AmbiguousFact | null = ev.earliestFact ?? primaryFact;
  if (fact && anyPhantom && !fact.hadPhantomCompletedMarker) {
    fact = { ...fact, hadPhantomCompletedMarker: true };
  }

  if (
    !fact &&
    (primaryUnreadable || primaryCorrupt || ev.hasAnySlotOrUnreadable || ev.hasUnreadableOrCorrupt)
  ) {
    return hasPreAmbCompletionEvidence(storage, probeReference, hintSlot)
      ? { status: 'unreadable_completed_wins' }
      : { status: 'unreadable' };
  }
  if (!fact) return { status: 'absent' };

  if ((primaryUnreadable || primaryCorrupt || ev.hasUnreadableOrCorrupt) && !fact.hadPhantomCompletedMarker) {
    return hasPreAmbCompletionEvidence(storage, probeReference, hintSlot)
      ? { status: 'unreadable_completed_wins' }
      : { status: 'unreadable' };
  }

  const donePresence = knownDonePresence ?? inspectRawCompletionPresence(storage, probeReference, hintSlot, true);
  if (donePresence === 'absent') {
    return { status: 'ambiguous_wins', fact };
  }
  if (hasPreAmbCompletionEvidence(storage, probeReference, hintSlot)) {
    return { status: 'completed_wins', fact };
  }
  if (fact.hadPhantomCompletedMarker) {
    return { status: 'ambiguous_wins', fact };
  }
  const markerRes = tryStorageGetItem(storage, `${FIRST_TERMINAL_KEY_PREFIX}${probeReference}`);
  if (markerRes.ok && markerRes.value === 'COMPLETED') {
    return { status: 'completed_wins', fact };
  }
  return { status: 'ambiguous_wins', fact };
}

/**
 * Resolves which terminal verdict (`AMBIGUOUS` vs `COMPLETED`) actually persisted to storage FIRST,
 * failing closed with a synthesized `AmbiguousFact` whenever `ambKey` exists on disk and is unreadable
 * without a pre-ambiguous `'t'` completion witness seal.
 */
function readWinningAmbiguousFact(
  storage: StorageLike | null,
  probeReference: string,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
  forceLegacyItemEnum = false,
): AmbiguousFact | null {
  const state = inspectAmbiguousState(storage, probeReference, hintSlot, undefined, forceLegacyItemEnum);
  if (state.status === 'ambiguous_wins') return state.fact;
  if (state.status === 'unreadable') return createSynthesizedUnreadableAmbFact();
  return null;
}

/**
 * Commits `AMBIGUOUS` (strictly write-once across readable, unreadable, corrupt, and interleaved `ambKey`!)
 * unless durable completion data ALREADY landed before `ambKey`:
 * - NEVER overwrites an existing `ambKey` (even if truncated/corrupt JSON or temporarily unreadable).
 * - Persists write-once `amb_slot:0..3` ONLY when primary `setItem(ambKey)` succeeded with valid JSON,
 *   and re-adjudicates via `inspectAmbiguousState` whenever a transient `ambKey` read error recovers.
 */
function tryCommitAmbiguousFact(
  storage: StorageLike,
  probeReference: string,
  fact: AmbiguousFact,
  hintSlot: { routeKey: string; inputAmountAtomic: string },
): { won: boolean; fact: AmbiguousFact | null; lockContended?: boolean } {
  const ambKey = `${FACT_AMBIGUOUS_KEY_PREFIX}${probeReference}`;
  const markerKey = `${FIRST_TERMINAL_KEY_PREFIX}${probeReference}`;

  type ReAdjudicatedAmb =
    | { outcome: 'now_absent' }
    | { outcome: 'completed_wins' }
    | { outcome: 'ambiguous_wins'; fact: AmbiguousFact };

  const reAdjudicateUnreadableAmb = (knownDone?: RawCompletionPresence): ReAdjudicatedAmb => {
    const stateNow = inspectAmbiguousState(storage, probeReference, hintSlot, knownDone);
    if (stateNow.status === 'absent') {
      return { outcome: 'now_absent' };
    }
    if (
      stateNow.status === 'completed_wins' ||
      stateNow.status === 'unreadable_completed_wins'
    ) {
      return { outcome: 'completed_wins' };
    }
    if (stateNow.status === 'ambiguous_wins') {
      return { outcome: 'ambiguous_wins', fact: stateNow.fact };
    }
    return { outcome: 'ambiguous_wins', fact: createSynthesizedUnreadableAmbFact() };
  };

  const existingAmbRead = tryStorageGetItem(storage, ambKey);
  const existingSlots = inspectPersistedAmbSlots(storage, probeReference, true);
  const primaryUnreadable = !existingAmbRead.ok && !canConfirmKeyAbsentWithoutGetItem(storage, ambKey);
  const primaryFact = existingAmbRead.ok ? parsePersistedAmbiguousRaw(existingAmbRead.value) : null;
  const primaryCorrupt = existingAmbRead.ok && existingAmbRead.value !== null && primaryFact === null;

  const mergedPhantom = existingSlots.anyHadPhantom || Boolean(primaryFact?.hadPhantomCompletedMarker);
  let existingAmbFact: AmbiguousFact | null = existingSlots.earliestFact ?? primaryFact;
  if (existingAmbFact && mergedPhantom && !existingAmbFact.hadPhantomCompletedMarker) {
    existingAmbFact = { ...existingAmbFact, hadPhantomCompletedMarker: true };
  }
  const hasAnyUnreadableAmb =
    primaryUnreadable ||
    primaryCorrupt ||
    existingSlots.hasUnreadableOrCorrupt ||
    (existingSlots.hasAnySlotOrUnreadable && existingAmbFact === null);
  if (hasAnyUnreadableAmb && existingAmbFact && !existingAmbFact.hadPhantomCompletedMarker) {
    existingAmbFact = null;
  }
  let ambAlreadyExistsUnreadable = hasAnyUnreadableAmb && existingAmbFact === null;
  const primaryConfirmedAbsent =
    (existingAmbRead.ok && existingAmbRead.value === null) ||
    (!existingAmbRead.ok && !primaryUnreadable);
  let canWriteNewAmbKey =
    !ambAlreadyExistsUnreadable &&
    existingAmbFact === null &&
    !existingSlots.hasAnySlotOrUnreadable &&
    primaryConfirmedAbsent;

  const initialMarkerRead = tryStorageGetItem(storage, markerKey);
  const initialMarkerPossiblyCompleted =
    (initialMarkerRead.ok && initialMarkerRead.value === 'COMPLETED') ||
    (!initialMarkerRead.ok && !canConfirmKeyAbsentWithoutGetItem(storage, markerKey));

  const initDonePresence = inspectRawCompletionPresence(storage, probeReference, hintSlot, true);

  if (initDonePresence === 'present') {
    if (ambAlreadyExistsUnreadable) {
      const reAdj = reAdjudicateUnreadableAmb('present');
      if (reAdj.outcome === 'completed_wins') {
        return { won: false, fact: null };
      }
      if (reAdj.outcome === 'now_absent') {
        try {
          const curM = tryStorageGetItem(storage, markerKey);
          if (
            curM.ok &&
            (!curM.value || curM.value === 'AMBIGUOUS_PENDING') &&
            isAmbiguousConfirmedAbsent(storage, probeReference)
          ) {
            setStorageItemTracked(storage,markerKey, 'COMPLETED');
          }
        } catch {
          // Ignore quota errors on terminal marker
        }
        return { won: false, fact: null };
      }
      return { won: true, fact: reAdj.fact };
    }
    if (existingAmbFact !== null) {
      const existingState = inspectAmbiguousState(storage, probeReference, hintSlot, 'present');
      if (existingState.status === 'completed_wins' || existingState.status === 'unreadable_completed_wins') {
        return { won: false, fact: null };
      }
      const curM = tryStorageGetItem(storage, markerKey);
      if (existingAmbFact.hadPhantomCompletedMarker || (curM.ok && curM.value !== 'COMPLETED')) {
        try {
          setStorageItemTracked(storage,markerKey, 'AMBIGUOUS');
        } catch {
          // Ignore quota errors on terminal marker
        }
      }
      return { won: true, fact: existingAmbFact };
    }
    const preAmb = inspectAmbiguousState(storage, probeReference, hintSlot, 'present');
    if (
      preAmb.status === 'absent' ||
      preAmb.status === 'completed_wins' ||
      preAmb.status === 'unreadable_completed_wins'
    ) {
      try {
        const curM = tryStorageGetItem(storage, markerKey);
        if (
          curM.ok &&
          (!curM.value || curM.value === 'AMBIGUOUS_PENDING') &&
          (preAmb.status === 'absent' ? isAmbiguousConfirmedAbsent(storage, probeReference) : true)
        ) {
          setStorageItemTracked(storage,markerKey, 'COMPLETED');
        }
      } catch {
        // Ignore quota errors on terminal marker
      }
      return { won: false, fact: null };
    }
    if (preAmb.status === 'ambiguous_wins') {
      return { won: true, fact: preAmb.fact };
    }
    const lateReAdj = reAdjudicateUnreadableAmb('present');
    if (lateReAdj.outcome === 'completed_wins' || lateReAdj.outcome === 'now_absent') {
      return { won: false, fact: null };
    }
    return { won: true, fact: lateReAdj.fact };
  }

  if (initDonePresence === 'unreadable') {
    if (hasPreAmbCompletionEvidence(storage, probeReference, hintSlot)) {
      return { won: false, fact: null };
    }
    if (ambAlreadyExistsUnreadable) {
      const reAdj = reAdjudicateUnreadableAmb('unreadable');
      if (reAdj.outcome === 'completed_wins') {
        return { won: false, fact: null };
      }
      if (reAdj.outcome === 'ambiguous_wins') {
        return { won: true, fact: reAdj.fact };
      }
      // `now_absent` -> transient `ambKey` read error cleared to `null`; re-enter normal write path!
      ambAlreadyExistsUnreadable = false;
      canWriteNewAmbKey = true;
    } else if (existingAmbFact !== null) {
      if (!existingAmbFact.hadPhantomCompletedMarker) {
        const curM = tryStorageGetItem(storage, markerKey);
        if (curM.ok && curM.value === 'COMPLETED') {
          return { won: false, fact: null };
        }
        if (!curM.ok && !canConfirmKeyAbsentWithoutGetItem(storage, markerKey)) {
          return { won: true, fact: existingAmbFact };
        }
      }
      try {
        setStorageItemTracked(storage,markerKey, 'AMBIGUOUS');
      } catch {
        // Ignore quota errors on terminal marker
      }
      return { won: true, fact: existingAmbFact };
    }
  }

  // Only when completion is confirmed `'absent'` can a `'COMPLETED'` terminal marker be cleared as phantom!
  let markerStillPhantom = false;
  if (initDonePresence === 'absent' && initialMarkerPossiblyCompleted) {
    try {
      setStorageItemTracked(storage,markerKey, 'AMBIGUOUS_PENDING');
    } catch {
      // Quota rejected overwriting phantom marker — will tag `hadPhantomCompletedMarker: true` inside new `ambKey`!
    }
    const afterPendingMarker = tryStorageGetItem(storage, markerKey);
    markerStillPhantom = !afterPendingMarker.ok
      ? !canConfirmKeyAbsentWithoutGetItem(storage, markerKey)
      : afterPendingMarker.value === 'COMPLETED';

    const recheckDone = inspectRawCompletionPresence(storage, probeReference, hintSlot, true);
    if (recheckDone === 'present') {
      const recheckAmb = inspectAmbiguousState(storage, probeReference, hintSlot, 'present');
      if (
        (recheckAmb.status === 'absent' && isAmbiguousConfirmedAbsent(storage, probeReference)) ||
        recheckAmb.status === 'completed_wins' ||
        recheckAmb.status === 'unreadable_completed_wins'
      ) {
        try {
          setStorageItemTracked(storage,markerKey, 'COMPLETED');
        } catch {
          // Ignore quota errors on terminal marker
        }
        return { won: false, fact: null };
      }
      if (recheckAmb.status === 'ambiguous_wins') {
        return { won: true, fact: recheckAmb.fact };
      }
      if (recheckAmb.status === 'unreadable') {
        const reAdj = reAdjudicateUnreadableAmb('present');
        if (reAdj.outcome === 'completed_wins' || reAdj.outcome === 'now_absent') {
          return { won: false, fact: null };
        }
        return { won: true, fact: reAdj.fact };
      }
      markerStillPhantom = true;
    } else if (recheckDone === 'unreadable') {
      if (hasPreAmbCompletionEvidence(storage, probeReference, hintSlot)) {
        return { won: false, fact: null };
      }
      markerStillPhantom = true;
    }
  }

  if (ambAlreadyExistsUnreadable) {
    const postPresence = inspectRawCompletionPresence(storage, probeReference, hintSlot, true);
    const reAdj = reAdjudicateUnreadableAmb(postPresence);
    if (reAdj.outcome === 'completed_wins') {
      return { won: false, fact: null };
    }
    if (reAdj.outcome === 'now_absent') {
      if (postPresence === 'present' && isAmbiguousConfirmedAbsent(storage, probeReference)) {
        try {
          setStorageItemTracked(storage,markerKey, 'COMPLETED');
        } catch {
          // Ignore quota errors on terminal marker
        }
        return { won: false, fact: null };
      }
      // `ambKey` recovered to `null` with no completion -> proceed to persist `ambKey`!
      ambAlreadyExistsUnreadable = false;
      canWriteNewAmbKey = true;
    } else {
      if (postPresence === 'absent' || initDonePresence === 'absent') {
        try {
          setStorageItemTracked(storage,markerKey, 'AMBIGUOUS');
        } catch {
          // Ignore quota errors on terminal marker
        }
      }
      return { won: true, fact: reAdj.fact };
    }
  }

  let authoritativeFact: AmbiguousFact = existingAmbFact ?? fact;
  let ambDurable = !canWriteNewAmbKey;

  if (canWriteNewAmbKey) {
    const lockResult = withCrossWorkerAmbLock(
      storage,
      probeReference,
      (lockCtx): { earlyReturn?: { won: boolean; fact: AmbiguousFact | null; lockContended?: boolean } } => {
        if (!lockCtx.acquired && !lockCtx.unlockedSingleWriterQuotaFallback) {
          // Wait budget expired while another live Worker still holds the lock, or mid-handshake lock write failed:
          // NEVER enter the write path or overwrite `ambKey` / `amb_slot:0`!
          const stateWhileLocked = inspectAmbiguousState(storage, probeReference, hintSlot, undefined, true);
          if (
            stateWhileLocked.status === 'completed_wins' ||
            stateWhileLocked.status === 'unreadable_completed_wins'
          ) {
            return { earlyReturn: { won: false, fact: null } };
          }
          if (stateWhileLocked.status === 'ambiguous_wins') {
            return { earlyReturn: { won: true, fact: stateWhileLocked.fact } };
          }
          return {
            earlyReturn: { won: true, fact: createSynthesizedUnreadableAmbFact(), lockContended: true },
          };
        }

        const outerInFlight = lockCtx.getInFlightPrimaryFact();
        if (outerInFlight !== null) {
          const preInFlightState = inspectAmbiguousState(storage, probeReference, hintSlot, undefined, true);
          if (
            preInFlightState.status === 'completed_wins' ||
            preInFlightState.status === 'unreadable_completed_wins'
          ) {
            return { earlyReturn: { won: false, fact: null } };
          }
          if (preInFlightState.status === 'ambiguous_wins') {
            recordAmbSlotWitness(storage, probeReference, JSON.stringify(preInFlightState.fact));
            authoritativeFact = preInFlightState.fact;
            lockCtx.recordCommittedFact(preInFlightState.fact);
            ambDurable = true;
            return {};
          }
          // Pre-write re-entry: outer call's `storage.setItem(ambKey, outerStr)` frame is ALREADY executing on
          // the call stack. Try anchoring our fact in `amb_slot:0` first: if `amb_slot:0` persists (e.g. `18a`),
          // our first-committer fact is protected against outer's pending `ambKey` write; if `amb_slot:0` hits
          // quota, converge on `outerInFlight` so outer's pending `ambKey` write never creates divergence!
          const innerToWriteFact: AmbiguousFact = markerStillPhantom
            ? { ...fact, hadPhantomCompletedMarker: true }
            : fact;
          recordAmbSlotWitness(storage, probeReference, JSON.stringify(innerToWriteFact));
          const slotCheck = inspectPersistedAmbSlots(storage, probeReference, true);
          if (slotCheck.earliestFact !== null) {
            lockCtx.bumpWriteEpoch();
            try {
              setStorageItemTracked(storage, ambKey, JSON.stringify(slotCheck.earliestFact));
            } catch {
              // `amb_slot:0` is already durable on disk
            }
            authoritativeFact = slotCheck.earliestFact;
            lockCtx.recordCommittedFact(slotCheck.earliestFact);
            ambDurable = true;
            return {};
          }
          const outerSerialized = JSON.stringify(outerInFlight);
          lockCtx.bumpWriteEpoch();
          let wroteOuter = false;
          try {
            setStorageItemTracked(storage, ambKey, outerSerialized);
            wroteOuter = true;
          } catch {
            wroteOuter = false;
          }
          const verifyOuter = tryStorageGetItem(storage, ambKey);
          const parsedOuter = verifyOuter.ok ? parsePersistedAmbiguousRaw(verifyOuter.value) : null;
          if (wroteOuter && parsedOuter !== null) {
            authoritativeFact = parsedOuter;
            lockCtx.recordCommittedFact(parsedOuter);
            ambDurable = true;
          } else if (
            (!verifyOuter.ok && !canConfirmKeyAbsentWithoutGetItem(storage, ambKey)) ||
            (verifyOuter.ok && verifyOuter.value !== null)
          ) {
            authoritativeFact = createSynthesizedUnreadableAmbFact();
            ambDurable = true;
          }
          return {};
        }

        let abortedToExisting: AmbiguousFact | null = null;
        let abortedUnreadable = false;
        let readyToWrite = false;

        for (let spin = 0; spin < 8; spin += 1) {
          const ev1 = inspectPersistedAmbSlots(storage, probeReference, true);
          const pre1 = tryStorageGetItem(storage, ambKey);
          const pre1Unreadable = !pre1.ok && !canConfirmKeyAbsentWithoutGetItem(storage, ambKey);
          const pre1Parsed = pre1.ok ? parsePersistedAmbiguousRaw(pre1.value) : null;
          const pre1Corrupt = pre1.ok && pre1.value !== null && pre1Parsed === null;
          if (
            pre1Unreadable ||
            pre1Corrupt ||
            ev1.hasUnreadableOrCorrupt ||
            (ev1.hasAnySlotOrUnreadable && !ev1.earliestFact)
          ) {
            abortedUnreadable = true;
            break;
          }
          if (ev1.earliestFact || pre1Parsed) {
            abortedToExisting = ev1.earliestFact ?? pre1Parsed;
            break;
          }

          const pre2 = tryStorageGetItem(storage, ambKey);
          const ev2 = inspectPersistedAmbSlots(storage, probeReference, true);
          const pre2Unreadable = !pre2.ok && !canConfirmKeyAbsentWithoutGetItem(storage, ambKey);
          const pre2Parsed = pre2.ok ? parsePersistedAmbiguousRaw(pre2.value) : null;
          const pre2Corrupt = pre2.ok && pre2.value !== null && pre2Parsed === null;
          if (
            pre2Unreadable ||
            pre2Corrupt ||
            ev2.hasUnreadableOrCorrupt ||
            (ev2.hasAnySlotOrUnreadable && !ev2.earliestFact)
          ) {
            abortedUnreadable = true;
            break;
          }
          if (ev2.earliestFact || pre2Parsed) {
            abortedToExisting = ev2.earliestFact ?? pre2Parsed;
            break;
          }
          const pre1Absent = (pre1.ok && pre1.value === null) || (!pre1.ok && !pre1Unreadable);
          const pre2Absent = (pre2.ok && pre2.value === null) || (!pre2.ok && !pre2Unreadable);
          if (pre1Absent && pre2Absent) {
            readyToWrite = true;
            break;
          }
        }

        if (abortedUnreadable) {
          const reAdj = reAdjudicateUnreadableAmb();
          if (reAdj.outcome === 'completed_wins') {
            return { earlyReturn: { won: false, fact: null } };
          }
          if (reAdj.outcome === 'ambiguous_wins') {
            return { earlyReturn: { won: true, fact: reAdj.fact } };
          }
          readyToWrite = isAmbiguousConfirmedAbsent(storage, probeReference);
        }

        if (abortedToExisting !== null) {
          const reAdj = inspectAmbiguousState(storage, probeReference, hintSlot, undefined, true);
          if (reAdj.status === 'completed_wins' || reAdj.status === 'unreadable_completed_wins') {
            return { earlyReturn: { won: false, fact: null } };
          }
          authoritativeFact = reAdj.status === 'ambiguous_wins' ? reAdj.fact : abortedToExisting;
          lockCtx.recordCommittedFact(authoritativeFact);
          ambDurable = true;
          return {};
        }

        if (readyToWrite) {
          const toWriteFact: AmbiguousFact = markerStillPhantom
            ? { ...fact, hadPhantomCompletedMarker: true }
            : fact;
          const serializedToWrite = JSON.stringify(toWriteFact);
          // Renew lease BEFORE the final pre-write `getItem(ambKey)` check so no hook inside `renewLease()`
          // can ever run between the final absence check and `setStorageItemTracked(storage, ambKey, ...)`!
          lockCtx.renewLease();
          const epochBeforeFinalCheck = lockCtx.getWriteEpoch();
          const finalPreSetAmb = tryStorageGetItem(storage, ambKey);
          if (!finalPreSetAmb.ok && !canConfirmKeyAbsentWithoutGetItem(storage, ambKey)) {
            const reAdj = reAdjudicateUnreadableAmb();
            if (reAdj.outcome === 'completed_wins') {
              return { earlyReturn: { won: false, fact: null } };
            }
            if (reAdj.outcome === 'ambiguous_wins') {
              return { earlyReturn: { won: true, fact: reAdj.fact } };
            }
          }
          const nestedCommittedDuringCheck = lockCtx.getWriteEpoch() !== epochBeforeFinalCheck;
          if ((finalPreSetAmb.ok && finalPreSetAmb.value !== null) || nestedCommittedDuringCheck) {
            const latestRead = nestedCommittedDuringCheck ? tryStorageGetItem(storage, ambKey) : finalPreSetAmb;
            const finalExisting =
              (latestRead.ok ? parsePersistedAmbiguousRaw(latestRead.value) : null) ??
              lockCtx.getEarliestCommittedFact();
            if (!finalExisting) {
              const reAdj = reAdjudicateUnreadableAmb();
              return {
                earlyReturn:
                  reAdj.outcome === 'completed_wins'
                    ? { won: false, fact: null }
                    : {
                        won: true,
                        fact: reAdj.outcome === 'ambiguous_wins' ? reAdj.fact : createSynthesizedUnreadableAmbFact(),
                      },
              };
            }
            const reAdj = inspectAmbiguousState(storage, probeReference, hintSlot, undefined, true);
            if (reAdj.status === 'completed_wins' || reAdj.status === 'unreadable_completed_wins') {
              return { earlyReturn: { won: false, fact: null } };
            }
            authoritativeFact = reAdj.status === 'ambiguous_wins' ? reAdj.fact : finalExisting;
            lockCtx.recordCommittedFact(authoritativeFact);
            ambDurable = true;
          } else if (
            (finalPreSetAmb.ok && finalPreSetAmb.value === null) ||
            isAmbiguousConfirmedAbsent(storage, probeReference)
          ) {
            const epochBeforePrimarySet = lockCtx.getWriteEpoch();
            let primarySetOk = false;
            let skippedBecauseNestedAlreadyCommitted = false;
            if (lockCtx.getWriteEpoch() !== epochBeforePrimarySet) {
              skippedBecauseNestedAlreadyCommitted = true;
            } else {
              lockCtx.bumpWriteEpoch();
              lockCtx.setInFlightPrimaryFact(toWriteFact);
              try {
                setStorageItemTracked(storage, ambKey, serializedToWrite);
                primarySetOk = true;
              } catch {
                primarySetOk = false;
              } finally {
                lockCtx.setInFlightPrimaryFact(null);
              }
            }
            const verifyAmb = tryStorageGetItem(storage, ambKey);
            const parsedPrimaryAfterSet = verifyAmb.ok ? parsePersistedAmbiguousRaw(verifyAmb.value) : null;
            const earliestNested = lockCtx.getEarliestCommittedFact();
            if (
              (primarySetOk || skippedBecauseNestedAlreadyCommitted) &&
              (parsedPrimaryAfterSet !== null || earliestNested !== null)
            ) {
              const slotSeedSerialized =
                earliestNested !== null ? JSON.stringify(earliestNested) : serializedToWrite;
              recordAmbSlotWitness(storage, probeReference, slotSeedSerialized);
              const postWriteSlots = inspectPersistedAmbSlots(storage, probeReference, true);
              const winningFact =
                postWriteSlots.earliestFact ?? earliestNested ?? parsedPrimaryAfterSet!;
              const canonicalStr = JSON.stringify(winningFact);
              let resolvedFact = winningFact;
              if (verifyAmb.value !== canonicalStr) {
                try {
                  setStorageItemTracked(storage, ambKey, canonicalStr);
                } catch {
                  const afterHeal = tryStorageGetItem(storage, ambKey);
                  const afterHealParsed = afterHeal.ok ? parsePersistedAmbiguousRaw(afterHeal.value) : null;
                  if (postWriteSlots.earliestFact !== null) {
                    resolvedFact = postWriteSlots.earliestFact;
                  } else if (afterHealParsed !== null) {
                    resolvedFact = afterHealParsed;
                  }
                }
              }
              authoritativeFact = resolvedFact;
              lockCtx.recordCommittedFact(resolvedFact);
              ambDurable = true;
            } else if (
              (!verifyAmb.ok && !canConfirmKeyAbsentWithoutGetItem(storage, ambKey)) ||
              (verifyAmb.ok && verifyAmb.value !== null)
            ) {
              // `setItem(ambKey)` left an unreadable or truncated/corrupt non-null value -> NEVER overwrite it!
              authoritativeFact = createSynthesizedUnreadableAmbFact();
              ambDurable = true;
            }
          } else {
            return { earlyReturn: { won: true, fact: createSynthesizedUnreadableAmbFact() } };
          }
        }
        return {};
      },
    );
    if (lockResult.earlyReturn) {
      return lockResult.earlyReturn;
    }
  }

  // Never return a plain non-synthesized fact when `ambDurable` is `false` (`ambKey` failed quota and remained `null`),
  // otherwise callers would persist an uncommitted `'AMBIGUOUS'` into `draftKey` without `ambKey` or `amb_slot:0`!
  const returnedFact = ambDurable ? authoritativeFact : createSynthesizedUnreadableAmbFact();

  const postDonePresence = inspectRawCompletionPresence(storage, probeReference, hintSlot, true);
  if (postDonePresence === 'absent') {
    if (ambDurable) {
      try {
        setStorageItemTracked(storage,markerKey, 'AMBIGUOUS');
      } catch {
        // Ignore quota errors on terminal marker
      }
    }
    return { won: true, fact: returnedFact };
  }

  if (hasPreAmbCompletionEvidence(storage, probeReference, hintSlot)) {
    try {
      setStorageItemTracked(storage,markerKey, 'COMPLETED');
    } catch {
      // Ignore quota errors on terminal marker
    }
    return { won: false, fact: null };
  }

  const hadPhantom = Boolean(authoritativeFact.hadPhantomCompletedMarker) || markerStillPhantom;
  if (!hadPhantom) {
    const curMarker = tryStorageGetItem(storage, markerKey);
    if (curMarker.ok && curMarker.value === 'COMPLETED') {
      return { won: false, fact: null };
    }
    if (!curMarker.ok && !canConfirmKeyAbsentWithoutGetItem(storage, markerKey)) {
      return { won: true, fact: returnedFact };
    }
  }

  if (ambDurable) {
    try {
      setStorageItemTracked(storage,markerKey, 'AMBIGUOUS');
    } catch {
      // Ignore quota errors on terminal marker
    }
  }
  return { won: true, fact: returnedFact };
}

/**
 * Verifies no winning `AMBIGUOUS` fact exists before completion writes begin.
 */
function checkPreCompletionAmbiguous(
  storage: StorageLike,
  probeReference: string,
  hintSlot: { routeKey: string; inputAmountAtomic: string },
): AmbiguousFact | null {
  return readWinningAmbiguousFact(storage, probeReference, hintSlot, true);
}

/**
 * Seals `FIRST_TERMINAL_KEY_PREFIX` ONLY when durable completion data actually exists on disk:
 * - Evaluates `inspectRawCompletionPresence` in ONE single memoized pass so transient completion-key
 *   read errors can NEVER overwrite a non-phantom `'COMPLETED'` marker with `'AMBIGUOUS'`.
 * - Fails closed without writing `'COMPLETED'` whenever `ambKey` is `'unreadable'` without a `'t'` seal.
 */
function finalizeCompletionTerminalOrder(
  storage: StorageLike,
  probeReference: string,
  hintSlot: { routeKey: string; inputAmountAtomic: string },
): AmbiguousFact | null {
  const markerKey = `${FIRST_TERMINAL_KEY_PREFIX}${probeReference}`;
  const donePresence = inspectRawCompletionPresence(storage, probeReference, hintSlot, true);
  const ambState = inspectAmbiguousState(storage, probeReference, hintSlot, donePresence, true);

  if (ambState.status === 'absent') {
    if (donePresence === 'present') {
      try {
        const curRead = tryStorageGetItem(storage, markerKey);
        if (
          curRead.ok &&
          (!curRead.value || curRead.value === 'AMBIGUOUS_PENDING') &&
          isAmbiguousConfirmedAbsent(storage, probeReference)
        ) {
          setStorageItemTracked(storage,markerKey, 'COMPLETED');
        }
      } catch {
        // Ignore quota errors on terminal marker
      }
    }
    return null;
  }

  if (ambState.status === 'unreadable_completed_wins') {
    if (donePresence === 'present') {
      try {
        setStorageItemTracked(storage,markerKey, 'COMPLETED');
      } catch {
        // Ignore quota errors on terminal marker
      }
    }
    return null;
  }

  if (ambState.status === 'unreadable') {
    return createSynthesizedUnreadableAmbFact();
  }

  if (ambState.status === 'completed_wins') {
    if (donePresence === 'present' && hasPreAmbCompletionEvidence(storage, probeReference, hintSlot)) {
      try {
        setStorageItemTracked(storage,markerKey, 'COMPLETED');
      } catch {
        // Ignore quota errors on terminal marker
      }
    }
    return null;
  }

  const ambNow = ambState.fact;
  if (donePresence === 'unreadable' && !ambNow.hadPhantomCompletedMarker) {
    const curMarker = tryStorageGetItem(storage, markerKey);
    if ((!curMarker.ok && !canConfirmKeyAbsentWithoutGetItem(storage, markerKey)) || curMarker.value === 'COMPLETED') {
      return null;
    }
  }

  try {
    setStorageItemTracked(storage,markerKey, 'AMBIGUOUS');
  } catch {
    return ambNow;
  }
  return ambNow;
}

function applyAmbiguousLock(plan: SafeCashoutPlan, amb: AmbiguousFact): SafeCashoutPlan {
  const baseOrig = SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.get(plan) ?? plan;
  if (SYNTHESIZED_UNREADABLE_AMB_FACTS.has(amb)) {
    const locked: SafeCashoutPlan = {
      ...baseOrig,
      probeStatus: 'AMBIGUOUS',
      probeSignature: null,
      probeSlot: null,
      probeCheckedAt: baseOrig.probeCheckedAt ?? baseOrig.updatedAt,
      probeDetail: baseOrig.probeStatus === 'AMBIGUOUS' ? baseOrig.probeDetail : amb.detail,
      creditAttestedAt: null,
      remainderSentSignature: null,
      remainderCompletedAt: null,
    };
    SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.set(locked, baseOrig);
    return locked;
  }
  const checkedMs = Date.parse(amb.checkedAt);
  const updatedMs = Date.parse(baseOrig.updatedAt);
  const nextUpdatedAt =
    Number.isFinite(checkedMs) && (!Number.isFinite(updatedMs) || checkedMs > updatedMs)
      ? amb.checkedAt
      : baseOrig.updatedAt;
  return {
    ...baseOrig,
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
    readTrieAndShardDoneTimestamp(storage ?? null, ref),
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

  const prefOrig = SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.get(preferred) ?? null;
  const fallOrig = SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.get(fallback) ?? null;
  if (prefOrig && fallOrig) {
    const mergedOrig = selectPreferredPlan(prefOrig, fallOrig) ?? prefOrig;
    return applyAmbiguousLock(mergedOrig, createSynthesizedUnreadableAmbFact());
  }
  if (prefOrig && !fallOrig) {
    if (preferred.probeReference === fallback.probeReference) {
      const mergedOrig = selectPreferredPlan(prefOrig, fallback) ?? prefOrig;
      return applyAmbiguousLock(mergedOrig, createSynthesizedUnreadableAmbFact());
    }
  } else if (!prefOrig && fallOrig) {
    return selectPreferredPlan(preferred, fallOrig);
  }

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
  const cleanDoneAt = normalizeUnsealedIso(plan.remainderCompletedAt);
  const existing = tombstones[plan.probeReference] ?? null;
  const earliest = pickEarliestIso(existing, cleanDoneAt);
  if (earliest) {
    tombstones[plan.probeReference] = normalizeUnsealedIso(earliest);
  }
}

function readSinglePlanItem(storage: StorageLike, itemKey: string): SafeCashoutPlan | null {
  try {
    const raw = storage.getItem(itemKey);
    if (!raw) return null;
    const parsed = savedPlanV3Schema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (parsed.data.remainderCompletedAt !== null) {
      const normDone = parseDoneTsRaw(parsed.data.remainderCompletedAt);
      if (normDone && normDone.iso !== parsed.data.remainderCompletedAt) {
        return { ...parsed.data, remainderCompletedAt: normDone.iso };
      }
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function readDirectFlowTombstone(storage: StorageLike, probeReference: string): string | null {
  try {
    const direct = storage.getItem(buildCompletedFlowKey(probeReference));
    if (direct && direct.length > 0) {
      return parseDoneTsRaw(direct)?.iso ?? direct;
    }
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
        return normalizeUnsealedIso(val);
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
  const normCompletedAt = normalizeUnsealedNullableIso(plan.remainderCompletedAt);
  const normAttestedAt = normalizeUnsealedNullableIso(plan.creditAttestedAt);
  const normCheckedAt = normalizeUnsealedNullableIso(plan.probeCheckedAt);
  const normUpdatedAt = normalizeUnsealedIso(plan.updatedAt);
  const clearUnverified = !hasVerifiedOnChainProof(plan) && (plan.probeSignature !== null || plan.probeSlot !== null);

  if (
    !clearUnverified &&
    normCompletedAt === plan.remainderCompletedAt &&
    normAttestedAt === plan.creditAttestedAt &&
    normCheckedAt === plan.probeCheckedAt &&
    normUpdatedAt === plan.updatedAt
  ) {
    return plan;
  }
  const sanitized: SafeCashoutPlan = {
    ...plan,
    ...(clearUnverified ? { probeSignature: null, probeSlot: null } : {}),
    probeCheckedAt: normCheckedAt,
    creditAttestedAt: normAttestedAt,
    remainderCompletedAt: normCompletedAt,
    updatedAt: normUpdatedAt,
  };
  const orig = SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.get(plan);
  if (orig) {
    SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.set(sanitized, orig);
  }
  return sanitized;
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

function ensureDoneInNamespaceIdxSlot(storage: StorageLike, targetItemKey: string): boolean {
  if (!targetItemKey.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) || isInternalDoneMetaKey(targetItemKey)) {
    return false;
  }
  let hashSeed = 0;
  for (let i = 0; i < targetItemKey.length; i += 1) {
    hashSeed = (hashSeed * 31 + targetItemKey.charCodeAt(i)) >>> 0;
  }
  for (let offset = 0; offset < DONE_IN_NAMESPACE_IDX_SLOT_COUNT; offset += 1) {
    const idx = (hashSeed + offset) % DONE_IN_NAMESPACE_IDX_SLOT_COUNT;
    const inNsSlotKey = `${DONE_IN_NAMESPACE_IDX_SLOT_PREFIX}${idx}`;
    const curSlot = tryStorageGetItem(storage, inNsSlotKey);
    if (!curSlot.ok) continue;
    if (curSlot.value === targetItemKey) return true;
    if (curSlot.value === null) {
      try {
        setStorageItemTracked(storage, inNsSlotKey, targetItemKey);
      } catch {
        return false;
      }
      if (safeStorageGetItem(storage, inNsSlotKey) === targetItemKey) {
        return true;
      }
    }
  }
  return false;
}

function normalizeFallbackIndexEntry(entry: string): string {
  const hasKnownPrefix =
    entry.startsWith(DRAFT_PLAN_SLOT_KEY_PREFIX) ||
    entry.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) ||
    entry.startsWith(PLAN_SLOT_KEY_PREFIX);
  return hasKnownPrefix ? entry : `${PLAN_SLOT_KEY_PREFIX}${entry}`;
}

function collectSlotItemKeysForFullScan(storage: StorageLike, probeReference?: string): Set<string> {
  const keys = new Set<string>();

  if (probeReference) {
    for (const refPtrKey of [
      `${DONE_IN_NAMESPACE_REF_KEY_PREFIX}${probeReference}`,
      `${DONE_SLOT_BY_REF_KEY_PREFIX}${probeReference}`,
    ]) {
      const directDoneKey = safeStorageGetItem(storage, refPtrKey);
      if (directDoneKey && directDoneKey.length > 0 && !isInternalDoneMetaKey(directDoneKey)) {
        keys.add(normalizeFallbackIndexEntry(directDoneKey));
      }
    }
  }

  try {
    if (typeof storage.key === 'function') {
      const len = storage.length;
      if (typeof len === 'number' && Number.isInteger(len) && len >= 0) {
        for (let i = 0; i < len; i += 1) {
          const k = storage.key(i);
          if (typeof k !== 'string' || k.length === 0) continue;
          if (isInternalDoneMetaKey(k)) {
            if (k === DONE_IN_NAMESPACE_ALL_INDEX_KEY) {
              for (const entry of parseFallbackIndexArray(safeStorageGetItem(storage, k))) {
                if (!isInternalDoneMetaKey(entry)) keys.add(normalizeFallbackIndexEntry(entry));
              }
            } else {
              const targetKey = safeStorageGetItem(storage, k);
              if (targetKey && targetKey.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) && !isInternalDoneMetaKey(targetKey)) {
                keys.add(targetKey);
              }
            }
          } else if (
            k.startsWith(DRAFT_PLAN_SLOT_KEY_PREFIX) ||
            k.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) ||
            k.startsWith(PLAN_SLOT_KEY_PREFIX)
          ) {
            keys.add(k);
          } else if (k.startsWith(DONE_SLOT_BY_REF_KEY_PREFIX)) {
            const targetKey = safeStorageGetItem(storage, k);
            if (targetKey && targetKey.length > 0 && !isInternalDoneMetaKey(targetKey)) {
              keys.add(normalizeFallbackIndexEntry(targetKey));
            }
          } else if (k.startsWith(ACTIVE_FLOW_REF_KEY_PREFIX)) {
            const slotKey = k.slice(ACTIVE_FLOW_REF_KEY_PREFIX.length);
            const ref = safeStorageGetItem(storage, k);
            if (slotKey && ref) {
              keys.add(`${DONE_PLAN_SLOT_KEY_PREFIX}${slotKey}::${ref}`);
              keys.add(`${DRAFT_PLAN_SLOT_KEY_PREFIX}${slotKey}::${ref}`);
              keys.add(`${PLAN_SLOT_KEY_PREFIX}${slotKey}::${ref}`);
            }
          }
        }
      }
    }
  } catch {
    // Isolate storage enumeration errors
  }

  for (const entry of parseFallbackIndexArray(safeStorageGetItem(storage, DONE_IN_NAMESPACE_ALL_INDEX_KEY))) {
    if (!isInternalDoneMetaKey(entry)) {
      keys.add(normalizeFallbackIndexEntry(entry));
    }
  }

  for (let s = 0; s < DONE_IN_NAMESPACE_IDX_SLOT_COUNT; s += 1) {
    const slotEntry = safeStorageGetItem(storage, `${DONE_IN_NAMESPACE_IDX_SLOT_PREFIX}${s}`);
    if (slotEntry && slotEntry.length > 0 && !isInternalDoneMetaKey(slotEntry)) {
      keys.add(normalizeFallbackIndexEntry(slotEntry));
    }
  }

  for (let s = 0; s < FALLBACK_INDEX_SLOT_COUNT; s += 1) {
    const slotEntry = safeStorageGetItem(storage, `${FALLBACK_INDEX_SLOT_KEY_PREFIX}${s}`);
    if (slotEntry && slotEntry.length > 0 && !isInternalDoneMetaKey(slotEntry)) {
      keys.add(normalizeFallbackIndexEntry(slotEntry));
    }
  }

  // Always consult persisted fallback index + adapter-tracked keys on full scans so duplicate-key,
  // sparse, or throwing `storage.key()` adapters never omit a persisted completion receipt across adapters!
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
      keys.add(k);
    }
  }

  return keys;
}

/**
 * Directly scans and merges all persisted fact keys (`proof`, `attested`, `done_ts`) for ONE `probeReference`
 * during ref-only (`!hintSlot`) calls — completely independent of `KNOWN_TRIE_LEAVES_BY_SCOPE`'s 512-scope cap,
 * and executed EVEN WHEN `globalReceipt` exists and infers `resolvedSlot`!
 */
function scanDirectEnumeratedFactsForRef(
  storage: StorageLike,
  probeReference: string,
): { proof: VerifiedProofFact | null; attestedAt: string | null; doneAt: string | null; doneSealedBeforeAmb: boolean } {
  let proof: VerifiedProofFact | null = null;
  let attestedAt: string | null = null;
  let doneAt: string | null = null;
  let doneSealedBeforeAmb = false;

  try {
    if (typeof storage.length !== 'number' || typeof storage.key !== 'function') {
      return { proof, attestedAt, doneAt, doneSealedBeforeAmb };
    }
    const donePrefix = `${FACT_DONE_TS_KEY_PREFIX}${probeReference}:`;
    const attPrefix = `${FACT_ATTESTED_KEY_PREFIX}${probeReference}:`;
    const proofPrefix = `${FACT_PROOF_KEY_PREFIX}${probeReference}:`;

    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (!k || k.includes(':B:')) continue;
      const lIdx = k.lastIndexOf(':L:');
      if (lIdx > 0) {
        const hex = k.slice(lIdx + 3);
        if (hex.length === TRIE_HEX_LEN) {
          rememberKnownTrieHex(k.slice(0, lIdx), hex);
        }
      }
      if (k.startsWith(donePrefix)) {
        const parsedDone = parseDoneTsRaw(safeStorageGetItem(storage, k));
        if (parsedDone) {
          doneAt = pickEarliestIso(doneAt, parsedDone.iso);
          if (parsedDone.sealedBeforeAmb) doneSealedBeforeAmb = true;
        }
      } else if (k.startsWith(attPrefix)) {
        const raw = safeStorageGetItem(storage, k);
        if (isValidIsoTimestamp(raw)) {
          attestedAt = pickEarliestIso(attestedAt, raw);
        }
      } else if (k.startsWith(proofPrefix)) {
        proof = choosePreferredProofFact(proof, parseProofFactRaw(safeStorageGetItem(storage, k)));
      }
    }
  } catch {
    // Isolate storage enumeration errors
  }

  return { proof, attestedAt, doneAt, doneSealedBeforeAmb };
}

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

function repairOrphanFactBranchesForRef(storage: StorageLike, probeReference: string): void {
  try {
    if (typeof storage.length !== 'number' || typeof storage.key !== 'function') return;
    const leafPrefixes = [
      `${FACT_DONE_TS_KEY_PREFIX}${probeReference}:L:`,
      `${FACT_PROOF_KEY_PREFIX}${probeReference}:L:`,
      `${FACT_ATTESTED_KEY_PREFIX}${probeReference}:L:`,
    ];
    const toRepair: Array<{ scopePrefix: string; hex: string }> = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (!k || !k.includes(':L:')) continue;
      for (const lp of leafPrefixes) {
        if (k.startsWith(lp)) {
          const hex = k.slice(lp.length);
          if (hex.length === TRIE_HEX_LEN) {
            toRepair.push({ scopePrefix: lp.slice(0, -3), hex });
          }
        }
      }
    }
    for (const { scopePrefix, hex } of toRepair) {
      rememberKnownTrieHex(scopePrefix, hex);
      for (let depth = 1; depth < hex.length; depth += 1) {
        const branchKey = `${scopePrefix}:B:${hex.slice(0, depth)}`;
        try {
          if (storage.getItem(branchKey) !== '1') {
            setStorageItemTracked(storage,branchKey, '1');
          }
        } catch {
          break;
        }
      }
    }
  } catch {
    // Isolate storage enumeration errors
  }
}

function resolveCanonicalCompletionForRef(
  storage: StorageLike | null,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  hintSlot?: { routeKey: string; inputAmountAtomic: string },
  forceEnumScan = false,
): {
  earliestCompletedAt: string | null;
  bestCompletedPlan: SafeCashoutPlan | null;
  winningAmbiguous: AmbiguousFact | null;
} {
  if (!probeReference) {
    return { earliestCompletedAt: null, bestCompletedPlan: null, winningAmbiguous: null };
  }

  let earliest: string | null =
    extraCompletedFlows?.[probeReference] !== undefined
      ? normalizeUnsealedIso(extraCompletedFlows[probeReference])
      : null;
  let bestPlan: SafeCashoutPlan | null = null;

  if (!storage) {
    return { earliestCompletedAt: earliest, bestCompletedPlan: null, winningAmbiguous: null };
  }

  const initialAmbState = inspectAmbiguousState(storage, probeReference, hintSlot);
  if (initialAmbState.status === 'ambiguous_wins') {
    return { earliestCompletedAt: null, bestCompletedPlan: null, winningAmbiguous: initialAmbState.fact };
  }
  if (initialAmbState.status === 'unreadable') {
    return {
      earliestCompletedAt: null,
      bestCompletedPlan: null,
      winningAmbiguous: createSynthesizedUnreadableAmbFact(),
    };
  }

  const mergeCandidatePlan = (cand: SafeCashoutPlan | null) => {
    if (!cand || cand.probeReference !== probeReference || cand.remainderCompletedAt === null) return;
    const clean = sanitizeUnverifiedProbeFields(cand);
    if (SYNTHESIZED_ATTESTATION_PLANS.has(cand)) {
      SYNTHESIZED_ATTESTATION_PLANS.add(clean);
    }
    earliest = pickEarliestIso(earliest, clean.remainderCompletedAt);
    bestPlan = bestPlan ? enrichCompletedSameFlowPlan(bestPlan, clean, storage) : clean;
  };

  const globalReceipt = readSinglePlanItem(storage, buildCompletedPlanKey(probeReference));
  mergeCandidatePlan(globalReceipt);

  earliest = pickEarliestIso(earliest, readDirectFlowTombstone(storage, probeReference));
  earliest = pickEarliestIso(earliest, readTrieAndShardDoneTimestamp(storage, probeReference));
  earliest = pickEarliestIso(earliest, readLegacyBlobTombstoneForRef(storage, probeReference));

  // When called without `hintSlot` (ref-only lookup), via `loadCompletedPlanByRef`, or whenever a terminal/ambiguous
  // marker exists for `probeReference`, ALWAYS scan enumerated fact leaves directly EVEN IF `globalReceipt` or `hintSlot`
  // exists (so an orphaned `:L:` completion leaf from a prior reload is NEVER missed on slot-scoped calls!).
  let hasTerminalMarkerForRef = false;
  if (hintSlot && !forceEnumScan) {
    try {
      hasTerminalMarkerForRef =
        storage.getItem(`${FIRST_TERMINAL_KEY_PREFIX}${probeReference}`) !== null ||
        storage.getItem(`${FACT_AMBIGUOUS_KEY_PREFIX}${probeReference}`) !== null;
    } catch {
      hasTerminalMarkerForRef = false;
    }
  }
  const directEnumFacts =
    !hintSlot || forceEnumScan || hasTerminalMarkerForRef
      ? scanDirectEnumeratedFactsForRef(storage, probeReference)
      : null;
  if (directEnumFacts?.doneAt) {
    earliest = pickEarliestIso(earliest, directEnumFacts.doneAt);
  }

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
    for (const itemKey of collectSlotItemKeysForFullScan(storage, probeReference)) {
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

  const slotForFinalAmb =
    resolvedSlot ??
    (bestPlan
      ? {
          routeKey: (bestPlan as SafeCashoutPlan).routeKey,
          inputAmountAtomic: (bestPlan as SafeCashoutPlan).inputAmountAtomic,
        }
      : undefined);
  const finalAmbState = inspectAmbiguousState(storage, probeReference, slotForFinalAmb);
  if (finalAmbState.status === 'ambiguous_wins') {
    return { earliestCompletedAt: null, bestCompletedPlan: null, winningAmbiguous: finalAmbState.fact };
  }
  if (finalAmbState.status === 'unreadable') {
    return {
      earliestCompletedAt: null,
      bestCompletedPlan: null,
      winningAmbiguous: createSynthesizedUnreadableAmbFact(),
    };
  }

  if (bestPlan && earliest) {
    const enriched = enrichCompletedSameFlowPlan(bestPlan, bestPlan, storage);
    const mergedProof = choosePreferredProofFact(extractProofFact(enriched), directEnumFacts?.proof ?? null);
    const realAtt = pickEarliestIso(
      extractRealAttestedAt(enriched, storage),
      directEnumFacts?.attestedAt ?? null,
    );
    const out: SafeCashoutPlan = {
      ...enriched,
      probeSignature: mergedProof ? mergedProof.probeSignature : enriched.probeSignature,
      probeSlot: mergedProof ? mergedProof.probeSlot : enriched.probeSlot,
      probeCheckedAt: mergedProof ? mergedProof.probeCheckedAt : enriched.probeCheckedAt,
      probeDetail: mergedProof ? mergedProof.probeDetail : enriched.probeDetail,
      creditAttestedAt: realAtt ?? earliest,
      remainderCompletedAt: earliest,
    };
    if (!realAtt && SYNTHESIZED_ATTESTATION_PLANS.has(enriched)) {
      SYNTHESIZED_ATTESTATION_PLANS.add(out);
    }
    bestPlan = out;
  }

  return { earliestCompletedAt: earliest, bestCompletedPlan: bestPlan, winningAmbiguous: null };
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
    true,
  );
  if (!bestCompletedPlan || !earliestCompletedAt) return null;
  const out: SafeCashoutPlan = {
    ...bestCompletedPlan,
    remainderCompletedAt: earliestCompletedAt,
  };
  if (SYNTHESIZED_ATTESTATION_PLANS.has(bestCompletedPlan)) {
    SYNTHESIZED_ATTESTATION_PLANS.add(out);
  }
  return out;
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

  const unwrappedPlan = SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.get(plan) ?? plan;
  const cleanInput = sanitizeUnverifiedProbeFields(unwrappedPlan);
  if (SYNTHESIZED_ATTESTATION_PLANS.has(unwrappedPlan)) {
    SYNTHESIZED_ATTESTATION_PLANS.add(cleanInput);
  }
  const slotHint = { routeKey: cleanInput.routeKey, inputAmountAtomic: cleanInput.inputAmountAtomic };

  const {
    earliestCompletedAt: diskEarliest,
    bestCompletedPlan,
    winningAmbiguous,
  } = resolveCanonicalCompletionForRef(storage ?? null, cleanInput.probeReference, tombstones, slotHint);

  if (winningAmbiguous) {
    return applyAmbiguousLock(cleanInput, winningAmbiguous);
  }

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
          if (readWinningAmbiguousFact(storage, probeRef)) continue;
          const ts = readDirectFlowTombstone(storage, probeRef);
          if (probeRef.length > 0 && ts && ts.length > 0) {
            const earliest = pickEarliestIso(tombstones[probeRef] ?? null, ts);
            if (earliest) tombstones[probeRef] = earliest;
          }
        } else if (k.startsWith(FACT_DONE_TS_KEY_PREFIX) && !k.includes(':B:')) {
          const rest = k.slice(FACT_DONE_TS_KEY_PREFIX.length);
          const sepIdx = rest.indexOf(':');
          const probeRef = sepIdx > 0 ? rest.slice(0, sepIdx) : rest;
          if (probeRef && !readWinningAmbiguousFact(storage, probeRef)) {
            const parsedDone = parseDoneTsRaw(storage.getItem(k));
            if (parsedDone) {
              const earliest = pickEarliestIso(tombstones[probeRef] ?? null, parsedDone.iso);
              if (earliest) tombstones[probeRef] = earliest;
            }
          }
        } else if (k.startsWith(COMPLETED_PLAN_KEY_PREFIX) || k.startsWith(DONE_PLAN_SLOT_KEY_PREFIX)) {
          const plan = readSinglePlanItem(storage, k);
          if (
            plan &&
            !readWinningAmbiguousFact(storage, plan.probeReference, {
              routeKey: plan.routeKey,
              inputAmountAtomic: plan.inputAmountAtomic,
            })
          ) {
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
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [flowKey, ts] of Object.entries(parsed as Record<string, unknown>)) {
          if (
            flowKey.length > 0 &&
            !flowKey.startsWith('plan-') &&
            typeof ts === 'string' &&
            ts.length > 0 &&
            !readWinningAmbiguousFact(storage, flowKey)
          ) {
            const normTs = normalizeUnsealedIso(ts);
            const earliest = pickEarliestIso(tombstones[flowKey] ?? null, normTs);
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
        if (!readWinningAmbiguousFact(storage, v3.data.probeReference)) recordCompletedFlow(tombstones, v3.data);
        continue;
      }
      const v2 = savedPlanV2Schema.safeParse(json);
      if (v2.success && !readWinningAmbiguousFact(storage, v2.data.probeReference)) {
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
          if (parsed.success && !readWinningAmbiguousFact(storage, parsed.data.probeReference)) {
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
    if (
      slotPlan &&
      !readWinningAmbiguousFact(storage, slotPlan.probeReference, {
        routeKey: slotPlan.routeKey,
        inputAmountAtomic: slotPlan.inputAmountAtomic,
      })
    ) {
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
  const hintSlot = { routeKey: plan.routeKey, inputAmountAtomic: plan.inputAmountAtomic };
  if (readWinningAmbiguousFact(storage, ref, hintSlot) !== null) return false;

  const flowKey = buildCompletedFlowKey(ref);
  const planKey = buildCompletedPlanKey(ref);

  const priorPreAmbSealed = hasPreAmbCompletionEvidence(storage, ref, hintSlot);
  const cleanDoneAt = normalizeUnsealedIso(plan.remainderCompletedAt);

  writeProofFact(storage, ref, extractProofFact(plan));
  writeAttestedFact(storage, ref, realAttestedAt);
  const doneTsSealed = writeTrieAndShardDoneTimestamp(storage, ref, cleanDoneAt, priorPreAmbSealed, hintSlot);
  writeRemSigFact(storage, ref, plan.remainderSentSignature);
  repairOrphanFactBranchesForRef(storage, ref);

  if (finalizeCompletionTerminalOrder(storage, ref, hintSlot) !== null) {
    return false;
  }

  let flowKeyDurable = false;
  if (readWinningAmbiguousFact(storage, ref, hintSlot) !== null) {
    return false;
  }
  try {
    const initialFlowRead = tryStorageGetItem(storage, flowKey);
    if (!initialFlowRead.ok && !canConfirmKeyAbsentWithoutGetItem(storage, flowKey)) {
      flowKeyDurable = false;
    } else {
      let rawExistingFlow = initialFlowRead.value;
      let existingParsedFlow = parseDoneTsRaw(rawExistingFlow);
      let mustSealFlow = Boolean(existingParsedFlow?.sealedBeforeAmb) || (priorPreAmbSealed && !doneTsSealed);
      let flowStabilized = false;
      for (let spin = 0; spin < 8; spin += 1) {
        existingParsedFlow = parseDoneTsRaw(rawExistingFlow);
        mustSealFlow = Boolean(existingParsedFlow?.sealedBeforeAmb) || (priorPreAmbSealed && !doneTsSealed);
        const ambState = inspectAmbiguousState(storage, ref, hintSlot);
        if (ambState.status === 'ambiguous_wins') {
          return false;
        }
        if (ambState.status === 'unreadable' && !mustSealFlow && !doneTsSealed) {
          return false;
        }
        if (ambState.status === 'completed_wins' || ambState.status === 'unreadable_completed_wins') {
          mustSealFlow = true;
        }
        const verifyFlow = tryStorageGetItem(storage, flowKey);
        if (!verifyFlow.ok && !canConfirmKeyAbsentWithoutGetItem(storage, flowKey)) {
          flowStabilized = false;
          break;
        }
        if (verifyFlow.value !== rawExistingFlow) {
          rawExistingFlow = verifyFlow.value;
          continue;
        }
        flowStabilized = true;
        break;
      }
      if (!flowStabilized) {
        const verified = readDirectFlowTombstone(storage, ref);
        flowKeyDurable = Boolean(verified && verified.length > 0);
      } else {
        const existingTs = existingParsedFlow?.iso ?? null;
        const targetTs = normalizeUnsealedIso(pickEarliestIso(existingTs, cleanDoneAt) ?? cleanDoneAt);
        if (mustSealFlow) {
          const sealedTarget = sealIsoSameByteLength(targetTs);
          if (rawExistingFlow === sealedTarget) {
            flowKeyDurable = true;
          } else {
            setStorageItemTracked(storage,flowKey, sealedTarget);
            const verified = readDirectFlowTombstone(storage, ref);
            flowKeyDurable = Boolean(verified && verified.length > 0);
          }
        } else {
          if (existingTs && rawExistingFlow === targetTs) {
            flowKeyDurable = true;
          } else {
            setStorageItemTracked(storage,flowKey, targetTs);
            const verified = readDirectFlowTombstone(storage, ref);
            flowKeyDurable = Boolean(verified && verified.length > 0);
          }
          if (flowKeyDurable && !doneTsSealed && isAmbiguousConfirmedAbsent(storage, ref)) {
            let prevFlowSnap = tryStorageGetItem(storage, flowKey);
            for (let spin = 0; spin < 8; spin += 1) {
              if (!prevFlowSnap.ok) break;
              const afterParsed = parseDoneTsRaw(prevFlowSnap.value);
              const afterChosen = normalizeUnsealedIso(
                pickEarliestIso(afterParsed?.iso ?? null, targetTs) ?? targetTs,
              );
              const sealedAfter = sealIsoSameByteLength(afterChosen);
              if (prevFlowSnap.value === sealedAfter) break;
              if (!afterParsed?.sealedBeforeAmb) {
                const ambDuringSeal = inspectAmbiguousState(storage, ref, hintSlot);
                if (ambDuringSeal.status === 'ambiguous_wins' || ambDuringSeal.status === 'unreadable') {
                  break;
                }
              }
              const verifyFlowSnap = tryStorageGetItem(storage, flowKey);
              if (!verifyFlowSnap.ok) break;
              if (verifyFlowSnap.value !== prevFlowSnap.value) {
                prevFlowSnap = verifyFlowSnap;
                continue;
              }
              setStorageItemTracked(storage,flowKey, sealedAfter);
              break;
            }
          }
        }
      }
    }
  } catch {
    flowKeyDurable = false;
  }

  if (finalizeCompletionTerminalOrder(storage, ref, hintSlot) !== null) {
    return false;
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
    const buildPlanCandidateFromRaw = (raw: string | null) => {
      let existingPlan: SafeCashoutPlan | null = null;
      let rawWasSealed = false;
      if (raw) {
        try {
          const parsed = savedPlanV3Schema.safeParse(JSON.parse(raw));
          if (parsed.success && parsed.data.remainderCompletedAt !== null) {
            rawWasSealed = Boolean(parseDoneTsRaw(parsed.data.remainderCompletedAt)?.sealedBeforeAmb);
            existingPlan = sanitizeUnverifiedProbeFields(parsed.data);
          }
        } catch {
          existingPlan = null;
        }
      }
      const mergedCompleted = existingPlan
        ? enrichCompletedSameFlowPlan(existingPlan, plan, storage)
        : enrichCompletedSameFlowPlan(plan, plan, storage);
      const mergedRealAttested = pickEarliestIso(
        readAttestedFact(storage, ref),
        pickEarliestIso(
          existingPlan ? extractRealAttestedAt(existingPlan, storage) : null,
          realAttestedAt,
        ),
      );
      const baseSerializable = toSerializableCompletedPlan(mergedCompleted, mergedRealAttested);
      const cleanSerializable: SafeCashoutPlan = {
        ...baseSerializable,
        remainderCompletedAt: normalizeUnsealedNullableIso(baseSerializable.remainderCompletedAt),
      };
      return { existingPlan, rawWasSealed, cleanSerializable };
    };

    const initialPlanRead = tryStorageGetItem(storage, planKey);
    if (!initialPlanRead.ok && !canConfirmKeyAbsentWithoutGetItem(storage, planKey)) {
      return flowKeyDurable;
    }
    let existingRaw = initialPlanRead.value;
    let built = buildPlanCandidateFromRaw(existingRaw);
    let mustSealPlan = built.rawWasSealed || (priorPreAmbSealed && !doneTsSealed);
    let planStabilized = false;
    for (let spin = 0; spin < 8; spin += 1) {
      const ambState = inspectAmbiguousState(storage, ref, hintSlot);
      if (ambState.status === 'ambiguous_wins') {
        return flowKeyDurable;
      }
      if (ambState.status === 'unreadable' && !mustSealPlan && !doneTsSealed) {
        return flowKeyDurable;
      }
      if (ambState.status === 'completed_wins' || ambState.status === 'unreadable_completed_wins') {
        mustSealPlan = true;
      }
      const verifyBeforeFirstWrite = tryStorageGetItem(storage, planKey);
      if (!verifyBeforeFirstWrite.ok && !canConfirmKeyAbsentWithoutGetItem(storage, planKey)) {
        return flowKeyDurable;
      }
      if (verifyBeforeFirstWrite.ok && verifyBeforeFirstWrite.value !== existingRaw) {
        existingRaw = verifyBeforeFirstWrite.value;
        built = buildPlanCandidateFromRaw(existingRaw);
        if (built.rawWasSealed) mustSealPlan = true;
        continue;
      }
      planStabilized = true;
      break;
    }

    if (!planStabilized) {
      const checkExisting = readSinglePlanItem(storage, planKey);
      planKeyDurable = Boolean(checkExisting && checkExisting.remainderCompletedAt !== null);
      return flowKeyDurable || planKeyDurable;
    }

    if (mustSealPlan) {
      const sealedPlanStr = JSON.stringify({
        ...built.cleanSerializable,
        remainderCompletedAt: built.cleanSerializable.remainderCompletedAt
          ? sealIsoSameByteLength(built.cleanSerializable.remainderCompletedAt)
          : null,
      });
      if (existingRaw === sealedPlanStr) {
        planKeyDurable = true;
      } else {
        setStorageItemTracked(storage,planKey, sealedPlanStr);
        const verifiedPlan = readSinglePlanItem(storage, planKey);
        planKeyDurable = Boolean(verifiedPlan && verifiedPlan.remainderCompletedAt !== null);
      }
    } else {
      const serialized = JSON.stringify(built.cleanSerializable);
      if (built.existingPlan && existingRaw === serialized) {
        planKeyDurable = true;
      } else {
        setStorageItemTracked(storage,planKey, serialized);
        const verifiedPlan = readSinglePlanItem(storage, planKey);
        planKeyDurable = Boolean(verifiedPlan && verifiedPlan.remainderCompletedAt !== null);
      }
      if (
        planKeyDurable &&
        !doneTsSealed &&
        built.cleanSerializable.remainderCompletedAt &&
        isAmbiguousConfirmedAbsent(storage, ref)
      ) {
        // Fixed-point stabilize loop: re-read & merge `planKey` and verify no mutation occurred during `ambKey` check!
        let prevPlanSnap = tryStorageGetItem(storage, planKey);
        for (let spin = 0; spin < 8; spin += 1) {
          if (!prevPlanSnap.ok) break;
          const postBuilt = buildPlanCandidateFromRaw(prevPlanSnap.value);
          if (!postBuilt.cleanSerializable.remainderCompletedAt) break;
          const sealedAfterPlanStr = JSON.stringify({
            ...postBuilt.cleanSerializable,
            remainderCompletedAt: sealIsoSameByteLength(postBuilt.cleanSerializable.remainderCompletedAt),
          });
          if (prevPlanSnap.value === sealedAfterPlanStr) break;
          if (!postBuilt.rawWasSealed) {
            const ambDuringSeal = inspectAmbiguousState(storage, ref, hintSlot);
            if (ambDuringSeal.status === 'ambiguous_wins' || ambDuringSeal.status === 'unreadable') {
              break;
            }
          }
          const verifyPlanSnap = tryStorageGetItem(storage, planKey);
          if (!verifyPlanSnap.ok) break;
          if (verifyPlanSnap.value !== prevPlanSnap.value) {
            prevPlanSnap = verifyPlanSnap;
            continue;
          }
          setStorageItemTracked(storage,planKey, sealedAfterPlanStr);
          break;
        }
      }
    }
  } catch {
    const checkExisting = readSinglePlanItem(storage, planKey);
    planKeyDurable = Boolean(checkExisting && checkExisting.remainderCompletedAt !== null);
  }

  return flowKeyDurable || planKeyDurable;
}

function parseFallbackIndexArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    }
  } catch {
    // Ignore corrupt index JSON
  }
  return [];
}

function registerItemInFallbackIndex(storage: StorageLike, itemKey: string): void {
  rememberSlotKeyForAdapter(storage, itemKey);
  let canEnum = false;
  if (typeof storage.key === 'function') {
    try {
      const len = storage.length;
      if (typeof len === 'number' && Number.isInteger(len) && len >= 0) {
        if (itemKey.startsWith(DONE_PLAN_SLOT_KEY_PREFIX)) {
          // For completed `done_plan_v6` receipts, verify `storage.key` actually enumerates `itemKey`
          // without throwing, returning sparse `null`, or duplicating keys!
          const seen = new Set<string>();
          let valid = true;
          for (let i = 0; i < len; i += 1) {
            const k = storage.key(i);
            if (typeof k !== 'string' || k.length === 0) {
              valid = false;
              break;
            }
            seen.add(k);
          }
          canEnum = valid && seen.size === len && seen.has(itemKey) && storage.length === len;
        } else {
          canEnum = true;
        }
      }
    } catch {
      canEnum = false;
    }
  }
  if (canEnum) return;

  let adapterCache = ADAPTER_FALLBACK_INDEX_CACHE.get(storage);
  if (!adapterCache) {
    adapterCache = new Set<string>();
    ADAPTER_FALLBACK_INDEX_CACHE.set(storage, adapterCache);
  }
  adapterCache.add(itemKey);
  if (RECENT_REGISTERED_FALLBACK_KEYS.size >= MAX_TRACKED_TRIE_SCOPES && !RECENT_REGISTERED_FALLBACK_KEYS.has(itemKey)) {
    const oldest = RECENT_REGISTERED_FALLBACK_KEYS.values().next().value;
    if (oldest !== undefined) RECENT_REGISTERED_FALLBACK_KEYS.delete(oldest);
  }
  RECENT_REGISTERED_FALLBACK_KEYS.add(itemKey);

  // 1. Independent per-receipt O(1) lookup keys & open-addressed slot witnesses inside `takehome_done_plan_v6:__*`
  //    (zero multi-key trie bloat so tight 8-key / 4 KiB budgets fit multiple full receipts!)
  if (itemKey.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) && !isInternalDoneMetaKey(itemKey)) {
    const lastSep = itemKey.lastIndexOf('::');
    if (lastSep > 0) {
      const ref = itemKey.slice(lastSep + 2);
      if (ref.length > 0) {
        try {
          setStorageItemTracked(storage, `${DONE_IN_NAMESPACE_REF_KEY_PREFIX}${ref}`, itemKey);
        } catch {
          // Ignore quota error on in-namespace per-ref pointer
        }
        try {
          setStorageItemTracked(storage, `${DONE_SLOT_BY_REF_KEY_PREFIX}${ref}`, itemKey);
        } catch {
          // Ignore quota error on auxiliary per-ref pointer
        }
      }
    }
    ensureDoneInNamespaceIdxSlot(storage, itemKey);
  }

  for (let s = 0; s < FALLBACK_INDEX_SLOT_COUNT; s += 1) {
    const slotKey = `${FALLBACK_INDEX_SLOT_KEY_PREFIX}${s}`;
    const curSlot = tryStorageGetItem(storage, slotKey);
    if (!curSlot.ok) continue;
    if (curSlot.value === itemKey) break;
    if (curSlot.value === null) {
      try {
        setStorageItemTracked(storage, slotKey, itemKey);
      } catch {
        break;
      }
      if (safeStorageGetItem(storage, slotKey) === itemKey) {
        break;
      }
    }
  }

  // 2. Lock-free cumulative union update of shared `PLAN_SLOT_INDEX_KEY` + Dekker repair of any collided `__idx__` slot!
  const collectAndRepairKnownPersistedItems = (target: Set<string>): void => {
    const latestCache = ADAPTER_FALLBACK_INDEX_CACHE.get(storage);
    if (latestCache) {
      for (const k of latestCache) {
        if (readSinglePlanItem(storage, k) !== null) target.add(k);
      }
    }
    for (const recentKey of RECENT_REGISTERED_FALLBACK_KEYS) {
      if (!target.has(recentKey) && readSinglePlanItem(storage, recentKey) !== null) {
        target.add(recentKey);
      }
    }
    for (const entry of parseFallbackIndexArray(safeStorageGetItem(storage, DONE_IN_NAMESPACE_ALL_INDEX_KEY))) {
      if (!isInternalDoneMetaKey(entry) && readSinglePlanItem(storage, entry) !== null) {
        target.add(entry);
      }
    }
    const seenInDoneIdx = new Set<string>();
    for (let s = 0; s < DONE_IN_NAMESPACE_IDX_SLOT_COUNT; s += 1) {
      const v = safeStorageGetItem(storage, `${DONE_IN_NAMESPACE_IDX_SLOT_PREFIX}${s}`);
      if (v && v.length > 0 && !isInternalDoneMetaKey(v) && readSinglePlanItem(storage, v) !== null) {
        target.add(v);
        seenInDoneIdx.add(v);
      }
    }
    for (let s = 0; s < FALLBACK_INDEX_SLOT_COUNT; s += 1) {
      const v = safeStorageGetItem(storage, `${FALLBACK_INDEX_SLOT_KEY_PREFIX}${s}`);
      if (v && v.length > 0 && !isInternalDoneMetaKey(v) && readSinglePlanItem(storage, v) !== null) {
        target.add(v);
      }
    }
    // A peer may have overwritten our colliding `__idx__` slot; re-home every known receipt that lost its slot.
    for (const uk of target) {
      if (uk.startsWith(DONE_PLAN_SLOT_KEY_PREFIX) && !isInternalDoneMetaKey(uk) && !seenInDoneIdx.has(uk)) {
        ensureDoneInNamespaceIdxSlot(storage, uk);
      }
    }
  };

  const unionItems = new Set<string>([itemKey]);
  for (let spin = 0; spin < 8; spin += 1) {
    const snapRaw =
      safeStorageGetItem(storage, PLAN_SLOT_INDEX_KEY) ??
      safeStorageGetItem(storage, DONE_IN_NAMESPACE_ALL_INDEX_KEY);
    const existingArr = parseFallbackIndexArray(snapRaw);
    for (const existing of existingArr) {
      unionItems.add(existing);
    }
    collectAndRepairKnownPersistedItems(unionItems);
    const existingSet = new Set(existingArr);
    let allPresent = snapRaw !== null;
    if (allPresent) {
      for (const wanted of unionItems) {
        if (!existingSet.has(wanted)) {
          allPresent = false;
          break;
        }
      }
    }
    if (allPresent) break;

    const preWriteRaw =
      safeStorageGetItem(storage, PLAN_SLOT_INDEX_KEY) ??
      safeStorageGetItem(storage, DONE_IN_NAMESPACE_ALL_INDEX_KEY);
    if (preWriteRaw !== snapRaw) {
      for (const item of parseFallbackIndexArray(preWriteRaw)) {
        unionItems.add(item);
      }
      collectAndRepairKnownPersistedItems(unionItems);
      continue;
    }

    const seqBefore = localFallbackIndexMutationSeq;
    localFallbackIndexMutationSeq += 1;
    const serializedUnion = JSON.stringify(Array.from(unionItems));
    let activeIndexKey = PLAN_SLOT_INDEX_KEY;
    try {
      setStorageItemTracked(storage, PLAN_SLOT_INDEX_KEY, serializedUnion);
    } catch {
      try {
        setStorageItemTracked(storage, DONE_IN_NAMESPACE_ALL_INDEX_KEY, serializedUnion);
        activeIndexKey = DONE_IN_NAMESPACE_ALL_INDEX_KEY;
      } catch {
        break;
      }
    }
    const sizeBeforePostScan = unionItems.size;
    collectAndRepairKnownPersistedItems(unionItems);
    if (localFallbackIndexMutationSeq !== seqBefore + 1 || unionItems.size !== sizeBeforePostScan) {
      continue;
    }
    const postRaw = safeStorageGetItem(storage, activeIndexKey);
    const postSet = new Set(parseFallbackIndexArray(postRaw));
    for (const p of postSet) {
      unionItems.add(p);
    }
    let postHasAll = postRaw !== null;
    if (postHasAll) {
      for (const wanted of unionItems) {
        if (!postSet.has(wanted)) {
          postHasAll = false;
          break;
        }
      }
    }
    if (postHasAll) break;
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
 * Directly loads the authoritative state for ONE specific `probeReference` in a slot:
 * - Honors `extraCompletedFlows` even when `storage === null` (e.g. `SecurityError`).
 * - Captures `winningAmbiguous` returned directly by `resolveCanonicalCompletionForRef` so an
 *   `AMBIGUOUS` lock landing mid-query is NEVER dropped to `null` even when A has no draft on disk!
 */
export function loadPlanForReference(
  storage: StorageLike | null,
  routeKey: string,
  inputAmountAtomic: string,
  probeReference: string,
  extraCompletedFlows?: CompletedFlowsMap,
  fallbackPlan?: SafeCashoutPlan | null,
): SafeCashoutPlan | null {
  if (!probeReference) return null;

  const unwrappedFallback = fallbackPlan
    ? SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.get(fallbackPlan) ?? fallbackPlan
    : null;
  const validFallback =
    unwrappedFallback && unwrappedFallback.probeReference === probeReference
      ? sanitizeUnverifiedProbeFields(unwrappedFallback)
      : null;

  if (!storage) {
    const memTs = extraCompletedFlows?.[probeReference] ?? null;
    if (memTs && validFallback) {
      return applyCompletedTombstone(validFallback, extraCompletedFlows ?? {}, null);
    }
    return validFallback;
  }

  const slotHint = { routeKey, inputAmountAtomic };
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

  const { earliestCompletedAt, bestCompletedPlan, winningAmbiguous } = resolveCanonicalCompletionForRef(
    storage,
    probeReference,
    tombstones,
    slotHint,
  );

  if (winningAmbiguous) {
    const base = sameRefCandidates[0] ?? validFallback;
    return base ? applyAmbiguousLock(base, winningAmbiguous) : null;
  }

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
      const out: SafeCashoutPlan = {
        ...enriched,
        remainderCompletedAt: earliestCompletedAt,
      };
      if (SYNTHESIZED_ATTESTATION_PLANS.has(enriched)) {
        SYNTHESIZED_ATTESTATION_PLANS.add(out);
      }
      const postEnrichAmb = readWinningAmbiguousFact(storage, probeReference, slotHint);
      if (postEnrichAmb) {
        return applyAmbiguousLock(baseCompleted, postEnrichAmb);
      }
      return out;
    }
  }

  let best: SafeCashoutPlan | null = null;
  for (const cand of sameRefCandidates) {
    const stamped = applyCompletedTombstone(cand, tombstones, storage);
    best = selectPreferredPlan(stamped, best);
  }

  // Final re-check in case AMBIGUOUS landed after resolveCanonicalCompletionForRef
  const finalAmb = readWinningAmbiguousFact(storage, probeReference, slotHint);
  if (finalAmb) {
    const base = best ?? sameRefCandidates[0] ?? validFallback;
    return base ? applyAmbiguousLock(base, finalAmb) : null;
  }

  const stampedFallback = validFallback ? applyCompletedTombstone(validFallback, tombstones, storage) : null;
  return selectPreferredPlan(best, stampedFallback);
}

/**
 * Loads the authoritative active plan for ONE `(routeKey, inputAmountAtomic)` slot:
 * 1. Prefers the latest-born readable flow from the 64-bit reverse-walk slot-birth trie
 *    (immune to concurrent `activeRefKey` overwrite races!).
 * 2. Falls back to `activeRefKey` (for pre-R18 v5/v6 records without a birth trie).
 * 3. When NO pointer (`birthTrie` or `activeRefKey`) exists (e.g. pointer writes hit quota),
 *    ALWAYS runs `discoverMissingPointerRefsInSlot` even if older legacy v4 drafts exist in the slot!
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

  // 1 & 2. Evaluate BOTH the reverse-walk slot-birth trie candidate AND `activeRefKey` candidate,
  //        comparing their persisted birth records so an incomplete birth trie (when B's trie write
  //        hit quota while B's draft + birth record + `activeRefKey` succeeded) still selects B!
  let bestTrie: SafeCashoutPlan | null = null;
  const trieActiveRecs = readLatestReadableFlowFromBirthTrie(storage, routeKey, inputAmountAtomic);
  if (trieActiveRecs && trieActiveRecs.length > 0) {
    const chosenRef = trieActiveRecs[0]!.probeReference;
    for (const rec of trieActiveRecs) {
      recordCompletedFlow(tombstones, rec);
      const stamped = applyCompletedTombstone(rec, tombstones, storage, false);
      bestTrie = selectPreferredPlan(stamped, bestTrie);
    }
    for (const leg of legacyCandidates) {
      if (leg.probeReference === chosenRef) {
        const stampedLeg = applyCompletedTombstone(leg, tombstones, storage, false);
        bestTrie = selectPreferredPlan(bestTrie, stampedLeg);
      }
    }
  }

  let activeRef: string | null = null;
  try {
    activeRef = storage.getItem(buildActiveFlowRefKey(routeKey, inputAmountAtomic));
  } catch {
    activeRef = null;
  }

  let bestActive: SafeCashoutPlan | null = null;
  if (activeRef && activeRef.length > 0) {
    if (bestTrie && bestTrie.probeReference === activeRef) {
      return bestTrie;
    }
    const activeRecs = readAllPerFlowRecordsForRefInSlot(storage, routeKey, inputAmountAtomic, activeRef);
    if (activeRecs.length > 0) {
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
    }
  }

  if (bestTrie && bestActive) {
    return shouldFlowTakeActivePointer(storage, bestActive, bestTrie.probeReference, bestTrie)
      ? bestActive
      : bestTrie;
  }
  if (bestTrie) return bestTrie;
  if (bestActive) return bestActive;

  // 3. No valid pointer exists -> ALWAYS discover any pointerless `done_plan_v6` / `draft_v6` / `plan_v5`
  //    in THIS slot even when older legacy v4 drafts exist in `legacyCandidates`!
  const knownRefs = new Set<string>(legacyCandidates.map((c) => c.probeReference));
  for (const discoveredRef of discoverMissingPointerRefsInSlot(storage, slotKey)) {
    knownRefs.add(discoveredRef);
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
  const unwrappedIncoming = SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.get(plan) ?? plan;
  const cleanIncoming = sanitizeUnverifiedProbeFields(unwrappedIncoming);
  if (SYNTHESIZED_ATTESTATION_PLANS.has(unwrappedIncoming)) {
    SYNTHESIZED_ATTESTATION_PLANS.add(cleanIncoming);
  }
  const slotKey = buildPlanStorageKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic);
  const slotHint = { routeKey: cleanIncoming.routeKey, inputAmountAtomic: cleanIncoming.inputAmountAtomic };
  const draftKey = buildDraftPlanSlotKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, cleanIncoming.probeReference);
  const doneKey = buildDonePlanSlotKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic, cleanIncoming.probeReference);
  const activeRefKey = buildActiveFlowRefKey(cleanIncoming.routeKey, cleanIncoming.inputAmountAtomic);
  const tombstones: CompletedFlowsMap = {};
  if (extraCompletedFlows) {
    for (const [k, v] of Object.entries(extraCompletedFlows)) {
      if (typeof v === 'string' && v.length > 0) {
        tombstones[k] = normalizeUnsealedIso(v);
      }
    }
  }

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

  // Initialize write-once birth records for ANY pre-existing pre-R18 flows in this slot FIRST
  // (using their earliest known `updatedAt`) BEFORE initializing `cleanIncoming`!
  const earliestByRef = new Map<string, string>();
  for (const cand of [...slotCandidates, ...ownExistingRecords]) {
    const prev = earliestByRef.get(cand.probeReference) ?? null;
    const earliest = pickEarliestIso(prev, cand.updatedAt);
    if (earliest) earliestByRef.set(cand.probeReference, earliest);
  }
  let maxObservedSlotSeq = 0;
  for (const [ref, earliestIso] of earliestByRef.entries()) {
    if (ref !== cleanIncoming.probeReference) {
      const b = ensureFlowBorn(storage, slotKey, ref, earliestIso, maxObservedSlotSeq);
      if (b.seq > maxObservedSlotSeq) maxObservedSlotSeq = b.seq;
    }
  }
  if (previousActiveRef && previousActiveRef !== cleanIncoming.probeReference) {
    const prevBorn = readFlowBorn(storage, previousActiveRef);
    if (prevBorn && prevBorn.seq > maxObservedSlotSeq) {
      maxObservedSlotSeq = prevBorn.seq;
    }
  }
  const sameFlowCandidates = [
    ...ownExistingRecords,
    ...slotCandidates.filter((c) => c.probeReference === cleanIncoming.probeReference),
  ];
  let ownEarliestIso =
    pickEarliestIso(earliestByRef.get(cleanIncoming.probeReference) ?? null, cleanIncoming.updatedAt) ??
    cleanIncoming.updatedAt;
  // If `cleanIncoming` ALREADY had a pre-upgrade record on disk (`sameFlowCandidates.length > 0`) without a
  // birth record yet, while a DIFFERENT active flow `previousActiveRef` already has a birth record, causally clamp
  // `ownEarliestIso` strictly before `previousActiveRef`'s birth even under cross-tab clock skew!
  if (
    sameFlowCandidates.length > 0 &&
    !readFlowBorn(storage, cleanIncoming.probeReference) &&
    previousActiveRef &&
    previousActiveRef !== cleanIncoming.probeReference
  ) {
    const prevBorn = readFlowBorn(storage, previousActiveRef);
    const ownMs = Date.parse(ownEarliestIso);
    if (prevBorn && (!Number.isFinite(ownMs) || ownMs >= prevBorn.bornMs)) {
      ownEarliestIso = new Date(Math.max(0, prevBorn.bornMs - 1)).toISOString();
    }
  }
  let sameFlowDisk: SafeCashoutPlan | null = null;
  for (const cand of sameFlowCandidates) {
    sameFlowDisk = selectPreferredPlan(sameFlowDisk, cand);
  }

  const priorCompletedAt = getCompletedFlowTimestamp(storage, cleanIncoming.probeReference, tombstones, slotHint);

  // Enforce Peterson's 2-process protocol for AMBIGUOUS vs COMPLETED!
  let winningCommittedAmbFact: AmbiguousFact | null = null;
  let ambLockContended = false;
  if (!priorCompletedAt) {
    if (cleanIncoming.probeStatus === 'AMBIGUOUS') {
      const ambCommit = tryCommitAmbiguousFact(
        storage,
        cleanIncoming.probeReference,
        {
          checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
          detail: cleanIncoming.probeDetail,
        },
        slotHint,
      );
      if (!ambCommit.won) {
        // COMPLETED landed concurrently before our AMBIGUOUS commit -> honor the completion!
        const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
        return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
      }
      ambLockContended = Boolean(ambCommit.lockContended);
      winningCommittedAmbFact = ambCommit.fact ?? {
        checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
        detail: cleanIncoming.probeDetail,
      };
    }

    let existingAmbState = inspectAmbiguousState(
      storage,
      cleanIncoming.probeReference,
      slotHint,
      undefined,
      Boolean(cleanIncoming.remainderCompletedAt),
    );
    if (winningCommittedAmbFact && SYNTHESIZED_UNREADABLE_AMB_FACTS.has(winningCommittedAmbFact)) {
      if (
        existingAmbState.status === 'absent' &&
        cleanIncoming.probeStatus === 'AMBIGUOUS' &&
        !(ambLockContended && hasAnyLiveAmbLockPeer(storage, cleanIncoming.probeReference, ''))
      ) {
        const retryCommit = tryCommitAmbiguousFact(
          storage,
          cleanIncoming.probeReference,
          {
            checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
            detail: cleanIncoming.probeDetail,
          },
          slotHint,
        );
        if (!retryCommit.won) {
          const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
          return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
        }
        ambLockContended = Boolean(retryCommit.lockContended);
        winningCommittedAmbFact = retryCommit.fact ?? {
          checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
          detail: cleanIncoming.probeDetail,
        };
        existingAmbState = inspectAmbiguousState(storage, cleanIncoming.probeReference, slotHint);
      } else if (
        existingAmbState.status === 'completed_wins' ||
        existingAmbState.status === 'unreadable_completed_wins'
      ) {
        const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
        return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
      } else if (existingAmbState.status === 'ambiguous_wins') {
        winningCommittedAmbFact = existingAmbState.fact;
      }
    }
    const existingAmb =
      (existingAmbState.status === 'ambiguous_wins'
        ? existingAmbState.fact
        : existingAmbState.status === 'unreadable'
          ? createSynthesizedUnreadableAmbFact()
          : null) ??
      (sameFlowDisk?.probeStatus === 'AMBIGUOUS'
        ? { checkedAt: sameFlowDisk.probeCheckedAt ?? sameFlowDisk.updatedAt, detail: sameFlowDisk.probeDetail }
        : null);
    if (existingAmb && cleanIncoming.probeStatus !== 'AMBIGUOUS') {
      const lockedPlan = applyAmbiguousLock(cleanIncoming, existingAmb);
      if (SYNTHESIZED_UNREADABLE_AMB_FACTS.has(existingAmb)) {
        return lockedPlan;
      }
      let ownReadable = false;
      rememberSlotKeyForAdapter(storage, draftKey);
      try {
        setStorageItemTracked(storage,draftKey, JSON.stringify(lockedPlan));
        registerItemInFallbackIndex(storage, draftKey);
        ownReadable = readSinglePlanItem(storage, draftKey) !== null;
      } catch {
        ownReadable = readSinglePlanItem(storage, draftKey) !== null;
      }
      if (ownReadable) {
        ensureFlowBorn(storage, slotKey, lockedPlan.probeReference, ownEarliestIso);
        if (!previousActiveRef) {
          try {
            if (!storage.getItem(activeRefKey)) {
              setStorageItemTracked(storage,activeRefKey, lockedPlan.probeReference);
            }
          } catch {
            // Ignore storage quota / security errors
          }
        }
      }
      return lockedPlan;
    }
  }

  // Stale uncompleted draft for an already-completed flow: enrich verified facts only, never steal active slot!
  if (cleanIncoming.remainderCompletedAt === null && priorCompletedAt !== null) {
    if (hasVerifiedOnChainProof(cleanIncoming)) {
      writeProofFact(storage, cleanIncoming.probeReference, extractProofFact(cleanIncoming));
    }
    const realAtt = extractRealAttestedAt(cleanIncoming, storage);
    if (realAtt) {
      writeAttestedFact(storage, cleanIncoming.probeReference, realAtt);
    }
    if (!previousActiveRef) {
      ensureFlowBorn(storage, slotKey, cleanIncoming.probeReference, ownEarliestIso);
      try {
        setStorageItemTracked(storage,activeRefKey, cleanIncoming.probeReference);
      } catch {
        // Ignore storage quota / security errors
      }
    }
    const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
    return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
  }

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

  if (winningCommittedAmbFact && SYNTHESIZED_UNREADABLE_AMB_FACTS.has(winningCommittedAmbFact)) {
    const midAmbState = inspectAmbiguousState(storage, cleanIncoming.probeReference, slotHint);
    if (
      midAmbState.status === 'absent' &&
      cleanIncoming.probeStatus === 'AMBIGUOUS' &&
      !(ambLockContended && hasAnyLiveAmbLockPeer(storage, cleanIncoming.probeReference, ''))
    ) {
      const retryMid = tryCommitAmbiguousFact(
        storage,
        cleanIncoming.probeReference,
        {
          checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
          detail: cleanIncoming.probeDetail,
        },
        slotHint,
      );
      if (!retryMid.won) {
        const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
        return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
      }
      ambLockContended = Boolean(retryMid.lockContended);
      winningCommittedAmbFact = retryMid.fact ?? {
        checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
        detail: cleanIncoming.probeDetail,
      };
    } else if (midAmbState.status === 'completed_wins' || midAmbState.status === 'unreadable_completed_wins') {
      const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
      return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
    } else if (midAmbState.status === 'ambiguous_wins') {
      winningCommittedAmbFact = midAmbState.fact;
    }
  }

  const preMergedOwn = sameFlowDisk ? selectPreferredPlan(cleanIncoming, sameFlowDisk) ?? cleanIncoming : cleanIncoming;
  const incomingAmbWhileExistingAmbUnreadable = Boolean(
    winningCommittedAmbFact && SYNTHESIZED_UNREADABLE_AMB_FACTS.has(winningCommittedAmbFact),
  );
  const effectivePlan = winningCommittedAmbFact
    ? incomingAmbWhileExistingAmbUnreadable
      ? applyAmbiguousLock(preMergedOwn, {
          checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
          detail: cleanIncoming.probeDetail,
        })
      : applyAmbiguousLock(preMergedOwn, winningCommittedAmbFact)
    : applyCompletedTombstone(preMergedOwn, tombstones, storage, false) ?? preMergedOwn;

  let ownRecordDurable = false;
  if (cleanIncoming.remainderCompletedAt !== null && effectivePlan.remainderCompletedAt !== null) {
    const winningAmbBeforeCommit = checkPreCompletionAmbiguous(storage, cleanIncoming.probeReference, slotHint);
    if (winningAmbBeforeCommit) {
      return applyAmbiguousLock(cleanIncoming, winningAmbBeforeCommit);
    }

    recordCompletedFlow(tombstones, effectivePlan);
    persistIndependentCompletion(storage, effectivePlan, realAttestedAt);

    const postAmb = finalizeCompletionTerminalOrder(storage, cleanIncoming.probeReference, slotHint);
    if (postAmb) {
      return applyAmbiguousLock(cleanIncoming, postAmb);
    }

    const incomingCompletedAt = effectivePlan.remainderCompletedAt;
    const buildDoneCandidateFromRaw = (raw: string | null) => {
      let latestDone: SafeCashoutPlan | null = null;
      let rawWasSealed = false;
      if (raw) {
        try {
          const parsed = savedPlanV3Schema.safeParse(JSON.parse(raw));
          if (parsed.success) {
            if (parsed.data.remainderCompletedAt !== null) {
              rawWasSealed = Boolean(parseDoneTsRaw(parsed.data.remainderCompletedAt)?.sealedBeforeAmb);
            }
            latestDone = sanitizeUnverifiedProbeFields(parsed.data);
          }
        } catch {
          latestDone = null;
        }
      }
      const mergedDone = latestDone
        ? enrichCompletedSameFlowPlan(latestDone, effectivePlan, storage, false)
        : enrichCompletedSameFlowPlan(effectivePlan, effectivePlan, storage, false);
      const targetCompletedAt = normalizeUnsealedIso(
        pickEarliestIso(incomingCompletedAt, mergedDone.remainderCompletedAt) ??
          incomingCompletedAt,
      );
      const mergedRealAttested = pickEarliestIso(
        readAttestedFact(storage, cleanIncoming.probeReference),
        pickEarliestIso(
          latestDone ? extractRealAttestedAt(latestDone, storage) : null,
          realAttestedAt,
        ),
      );
      const baseDone = toSerializableCompletedPlan(
        { ...mergedDone, remainderCompletedAt: targetCompletedAt },
        mergedRealAttested,
      );
      const toWriteDone: SafeCashoutPlan = {
        ...baseDone,
        remainderCompletedAt: normalizeUnsealedNullableIso(baseDone.remainderCompletedAt),
      };
      return { rawWasSealed, toWriteDone };
    };

    const initialDoneRead = tryStorageGetItem(storage, doneKey);
    let canWriteDoneKey = initialDoneRead.ok || canConfirmKeyAbsentWithoutGetItem(storage, doneKey);
    let latestDoneRaw = initialDoneRead.value;
    let builtDone = buildDoneCandidateFromRaw(latestDoneRaw);
    let mustSealDone =
      builtDone.rawWasSealed ||
      hasPreAmbCompletionEvidence(storage, cleanIncoming.probeReference, slotHint);
    let doneStabilized = false;
    if (canWriteDoneKey) {
      for (let spin = 0; spin < 8; spin += 1) {
        const ambState = inspectAmbiguousState(storage, cleanIncoming.probeReference, slotHint);
        if (ambState.status === 'ambiguous_wins') {
          return applyAmbiguousLock(cleanIncoming, ambState.fact);
        }
        if (ambState.status === 'unreadable' && !mustSealDone) {
          canWriteDoneKey = false;
          doneStabilized = false;
          break;
        }
        if (ambState.status === 'completed_wins' || ambState.status === 'unreadable_completed_wins') {
          mustSealDone = true;
        }
        const verifyBeforeFirstDone = tryStorageGetItem(storage, doneKey);
        if (!verifyBeforeFirstDone.ok && !canConfirmKeyAbsentWithoutGetItem(storage, doneKey)) {
          canWriteDoneKey = false;
          doneStabilized = false;
          break;
        }
        if (verifyBeforeFirstDone.ok && verifyBeforeFirstDone.value !== latestDoneRaw) {
          latestDoneRaw = verifyBeforeFirstDone.value;
          builtDone = buildDoneCandidateFromRaw(latestDoneRaw);
          if (builtDone.rawWasSealed) mustSealDone = true;
          continue;
        }
        doneStabilized = true;
        break;
      }
    }

    if (canWriteDoneKey && doneStabilized) {
      rememberSlotKeyForAdapter(storage, doneKey);
      try {
        if (mustSealDone && builtDone.toWriteDone.remainderCompletedAt) {
          // Never temporarily overwrite an already-sealed `doneKey` with unsealed `'T'` on retry or interleaving!
          const sealedDoneStr = JSON.stringify({
            ...builtDone.toWriteDone,
            remainderCompletedAt: sealIsoSameByteLength(builtDone.toWriteDone.remainderCompletedAt),
          });
          if (latestDoneRaw !== sealedDoneStr) {
            setStorageItemTracked(storage,doneKey, sealedDoneStr);
          }
        } else {
          setStorageItemTracked(storage,doneKey, JSON.stringify(builtDone.toWriteDone));
          if (
            builtDone.toWriteDone.remainderCompletedAt &&
            isAmbiguousConfirmedAbsent(storage, cleanIncoming.probeReference)
          ) {
            // Fixed-point stabilize loop: re-read & merge `doneKey` and verify no mutation occurred during `ambKey` check!
            let prevDoneSnap = tryStorageGetItem(storage, doneKey);
            for (let spin = 0; spin < 8; spin += 1) {
              if (!prevDoneSnap.ok) break;
              const postBuiltDone = buildDoneCandidateFromRaw(prevDoneSnap.value);
              if (!postBuiltDone.toWriteDone.remainderCompletedAt) break;
              const sealedAfterDoneStr = JSON.stringify({
                ...postBuiltDone.toWriteDone,
                remainderCompletedAt: sealIsoSameByteLength(postBuiltDone.toWriteDone.remainderCompletedAt),
              });
              if (prevDoneSnap.value === sealedAfterDoneStr) break;
              if (!postBuiltDone.rawWasSealed) {
                const ambDuringSeal = inspectAmbiguousState(storage, cleanIncoming.probeReference, slotHint);
                if (ambDuringSeal.status === 'ambiguous_wins' || ambDuringSeal.status === 'unreadable') {
                  break;
                }
              }
              const verifyDoneSnap = tryStorageGetItem(storage, doneKey);
              if (!verifyDoneSnap.ok) break;
              if (verifyDoneSnap.value !== prevDoneSnap.value) {
                prevDoneSnap = verifyDoneSnap;
                continue;
              }
              setStorageItemTracked(storage,doneKey, sealedAfterDoneStr);
              break;
            }
          }
        }
        registerItemInFallbackIndex(storage, doneKey);
      } catch {
        // Ignore storage quota / security errors
      }
    }
    const postDoneAmb = finalizeCompletionTerminalOrder(storage, cleanIncoming.probeReference, slotHint);
    if (postDoneAmb) {
      return applyAmbiguousLock(cleanIncoming, postDoneAmb);
    }
    const readBackDone = readSinglePlanItem(storage, doneKey);
    ownRecordDurable = Boolean(readBackDone && readBackDone.remainderCompletedAt !== null);
  } else if (effectivePlan.remainderCompletedAt === null) {
    if (SYNTHESIZED_UNREADABLE_AMB_ORIGINALS.has(effectivePlan)) {
      return effectivePlan;
    }
    const completedMeanwhile = winningCommittedAmbFact
      ? null
      : getCompletedFlowTimestamp(storage, cleanIncoming.probeReference, tombstones, slotHint);
    if (completedMeanwhile) {
      return applyCompletedTombstone(effectivePlan, tombstones, storage, false) ?? effectivePlan;
    }
    if (incomingAmbWhileExistingAmbUnreadable && sameFlowDisk !== null) {
      ownRecordDurable = true;
    } else if (incomingAmbWhileExistingAmbUnreadable) {
      const skeletonDraft: SafeCashoutPlan = {
        ...preMergedOwn,
        probeStatus: preMergedOwn.probeAmountAtomic === null ? 'PROBE_INELIGIBLE' : 'PROBE_REQUIRED',
        probeSignature: null,
        probeSlot: null,
        probeDetail: '',
        probeCheckedAt: null,
        creditAttestedAt: null,
        remainderCompletedAt: null,
      };
      rememberSlotKeyForAdapter(storage, draftKey);
      try {
        setStorageItemTracked(storage,draftKey, JSON.stringify(skeletonDraft));
        registerItemInFallbackIndex(storage, draftKey);
      } catch {
        // Ignore storage quota / security errors
      }
      ownRecordDurable = readSinglePlanItem(storage, draftKey) !== null;
    } else {
      rememberSlotKeyForAdapter(storage, draftKey);
      try {
        setStorageItemTracked(storage,draftKey, JSON.stringify(effectivePlan));
        registerItemInFallbackIndex(storage, draftKey);
      } catch {
        // Ignore storage quota / security errors
      }
      ownRecordDurable = readSinglePlanItem(storage, draftKey) !== null;
    }
  } else {
    if (!previousActiveRef) {
      ensureFlowBorn(storage, slotKey, cleanIncoming.probeReference, ownEarliestIso);
      try {
        setStorageItemTracked(storage,activeRefKey, cleanIncoming.probeReference);
      } catch {
        // Ignore storage quota / security errors
      }
    }
    return applyCompletedTombstone(effectivePlan, tombstones, storage, false) ?? effectivePlan;
  }

  let finalOwnPlan = effectivePlan;
  if (winningCommittedAmbFact) {
    if (incomingAmbWhileExistingAmbUnreadable) {
      const lateAmbState = inspectAmbiguousState(storage, cleanIncoming.probeReference, slotHint);
      if (
        lateAmbState.status === 'absent' &&
        cleanIncoming.probeStatus === 'AMBIGUOUS' &&
        !(ambLockContended && hasAnyLiveAmbLockPeer(storage, cleanIncoming.probeReference, ''))
      ) {
        const retryLate = tryCommitAmbiguousFact(
          storage,
          cleanIncoming.probeReference,
          {
            checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
            detail: cleanIncoming.probeDetail,
          },
          slotHint,
        );
        if (!retryLate.won) {
          const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
          return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
        }
        const settledFact = retryLate.fact ?? {
          checkedAt: cleanIncoming.probeCheckedAt ?? cleanIncoming.updatedAt,
          detail: cleanIncoming.probeDetail,
        };
        if (!SYNTHESIZED_UNREADABLE_AMB_FACTS.has(settledFact)) {
          finalOwnPlan = applyAmbiguousLock(preMergedOwn, settledFact);
          rememberSlotKeyForAdapter(storage, draftKey);
          try {
            setStorageItemTracked(storage,draftKey, JSON.stringify(finalOwnPlan));
            registerItemInFallbackIndex(storage, draftKey);
            ownRecordDurable = readSinglePlanItem(storage, draftKey) !== null;
          } catch {
            // Ignore quota errors refreshing recovered draft
          }
        } else {
          finalOwnPlan = applyAmbiguousLock(preMergedOwn, settledFact);
        }
      } else if (lateAmbState.status === 'completed_wins' || lateAmbState.status === 'unreadable_completed_wins') {
        const baseOwn = sameFlowDisk ? selectPreferredPlan(sameFlowDisk, cleanIncoming) ?? cleanIncoming : cleanIncoming;
        return applyCompletedTombstone(baseOwn, tombstones, storage, false) ?? baseOwn;
      } else if (lateAmbState.status === 'ambiguous_wins') {
        finalOwnPlan = applyAmbiguousLock(preMergedOwn, lateAmbState.fact);
        rememberSlotKeyForAdapter(storage, draftKey);
        try {
          setStorageItemTracked(storage,draftKey, JSON.stringify(finalOwnPlan));
          registerItemInFallbackIndex(storage, draftKey);
          ownRecordDurable = readSinglePlanItem(storage, draftKey) !== null;
        } catch {
          // Ignore quota errors refreshing recovered draft
        }
      } else {
        finalOwnPlan = applyAmbiguousLock(preMergedOwn, createSynthesizedUnreadableAmbFact());
      }
    }
  } else {
    finalOwnPlan = applyCompletedTombstone(effectivePlan, tombstones, storage, false) ?? effectivePlan;
  }

  if (!ownRecordDurable) {
    return finalOwnPlan;
  }

  // Register birth in slot-birth trie ONLY once our own record is verified readable on disk!
  ensureFlowBorn(storage, slotKey, finalOwnPlan.probeReference, ownEarliestIso, maxObservedSlotSeq);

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
    // If `activeRefKey` ALREADY points to `finalOwnPlan.probeReference`, skip redundant `setItem`
    // so an interleaved new flow B writing `activeRefKey` after our read can NEVER be clobbered!
    if (freshestActiveRef === finalOwnPlan.probeReference) {
      return finalOwnPlan;
    }
    try {
      const justBeforeWriteRef = storage.getItem(activeRefKey);
      if (justBeforeWriteRef === finalOwnPlan.probeReference) {
        return finalOwnPlan;
      }
      if (justBeforeWriteRef && justBeforeWriteRef !== freshestActiveRef) {
        let justBeforePlan: SafeCashoutPlan | null = null;
        for (const rec of readAllPerFlowRecordsForRefInSlot(
          storage,
          cleanIncoming.routeKey,
          cleanIncoming.inputAmountAtomic,
          justBeforeWriteRef,
        )) {
          justBeforePlan = selectPreferredPlan(rec, justBeforePlan);
        }
        if (!shouldFlowTakeActivePointer(storage, finalOwnPlan, justBeforeWriteRef, justBeforePlan)) {
          return finalOwnPlan;
        }
      }

      setStorageItemTracked(storage,activeRefKey, finalOwnPlan.probeReference);
      // Post-write repair: ONLY advance `activeRefKey` to `trieWinnerRef` if `trieWinner` was STRICTLY
      // born AFTER `finalOwnPlan` (never revert a newer `finalOwnPlan` whose birth-trie write hit quota!).
      const trieWinnerRecs = readLatestReadableFlowFromBirthTrie(
        storage,
        cleanIncoming.routeKey,
        cleanIncoming.inputAmountAtomic,
      );
      const trieWinnerRef = trieWinnerRecs?.[0]?.probeReference;
      if (trieWinnerRef && trieWinnerRef !== finalOwnPlan.probeReference && trieWinnerRecs) {
        let trieWinnerBest: SafeCashoutPlan | null = null;
        for (const rec of trieWinnerRecs) {
          trieWinnerBest = selectPreferredPlan(rec, trieWinnerBest);
        }
        if (
          trieWinnerBest &&
          !shouldFlowTakeActivePointer(storage, finalOwnPlan, trieWinnerRef, trieWinnerBest)
        ) {
          setStorageItemTracked(storage,activeRefKey, trieWinnerRef);
        }
      }
    } catch {
      // Ignore storage quota / security errors
    }
  }

  return finalOwnPlan;
}
