import { CASHOUT_ASSETS } from './offramp-registry';
import type { CashoutAsset } from './types';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, idx]),
);

/**
 * Pure Base58 decoder validating an exact 32-byte Solana Ed25519 public key.
 * Rejects regex-only lookalikes that decode to 31 or 33 bytes (which would throw in `new PublicKey`).
 */
export function decodeBase58(input: string): Uint8Array | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;

  const bytes: number[] = [0];
  for (let i = 0; i < trimmed.length; i++) {
    const val = BASE58_MAP.get(trimmed[i]!);
    if (val === undefined) return null;

    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  let leadingZeros = 0;
  while (leadingZeros < trimmed.length && trimmed[leadingZeros] === '1') {
    leadingZeros++;
  }

  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[out.length - 1 - i] = bytes[i]!;
  }
  // Remove extraneous single zero byte when input is all '1's
  if (bytes.length === 1 && bytes[0] === 0 && leadingZeros > 0) {
    return new Uint8Array(leadingZeros);
  }
  return out;
}

export function isValidSolanaAddress(address: string): boolean {
  const decoded = decodeBase58(address);
  return decoded !== null && decoded.length === 32;
}

/**
 * Converts a finite positive JS number into an exact non-scientific decimal string WITHOUT rounding.
 */
function numberToExactDecimalString(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const s = value.toString();
  if (!s.includes('e') && !s.includes('E')) return s;
  const [mantissa, expPart] = s.toLowerCase().split('e');
  if (!mantissa || !expPart) return null;
  const exp = Number.parseInt(expPart, 10);
  if (!Number.isInteger(exp)) return null;
  const [intPart, fracPart = ''] = mantissa.split('.');
  const digits = `${intPart}${fracPart}`;
  const decimalPos = intPart!.length + exp;
  if (decimalPos <= 0) {
    return `0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Strict decimal-string / finite-number to atomic `bigint` converter.
 * Rejects NaN, Infinity, <= 0, excess fractional precision (NO silent rounding!), and sub-atomic values.
 */
export function parseDecimalToAtomic(amount: number | string, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;

  let rawStr: string;
  if (typeof amount === 'number') {
    const exact = numberToExactDecimalString(amount);
    if (exact === null) return null;
    rawStr = exact;
  } else {
    rawStr = amount.trim();
  }

  if (!/^\d+(\.\d+)?$/.test(rawStr)) return null;
  const [whole, frac = ''] = rawStr.split('.');
  const trimmedFrac = frac.replace(/0+$/, '');
  if (trimmedFrac.length > decimals) return null;

  const paddedFrac = trimmedFrac.padEnd(decimals, '0');
  const atomic = BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(paddedFrac || '0');
  return atomic > 0n ? atomic : null;
}

export function formatAtomicToDecimal(atomic: bigint, decimals: number): string {
  if (atomic < 0n) {
    throw new Error('Atomic amount must be non-negative.');
  }
  const scale = 10n ** BigInt(decimals);
  const whole = atomic / scale;
  const frac = atomic % scale;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${whole.toString()}.${fracStr}`;
}

export function toAtomicUnits(amount: number | string, decimals: number): bigint {
  const parsed = parseDecimalToAtomic(amount, decimals);
  if (parsed === null) {
    throw new Error('Transfer amount must be a positive finite value within asset decimal precision.');
  }
  return parsed;
}

/**
 * Builds a standards-compliant Solana Pay transfer request URI (`solana:<recipient>?amount=...`).
 * Uses exact atomic-unit formatting so URI amount and on-chain verification match to the last unit.
 * Intentionally omits any PII or invoice notes from on-chain memo.
 */
export function buildSolanaPayUri(params: {
  recipient: string;
  asset: CashoutAsset;
  amount: number | string;
  reference: string;
  label: string;
  message: string;
}): string {
  const recipient = params.recipient.trim();
  const reference = params.reference.trim();
  if (!isValidSolanaAddress(recipient)) {
    throw new Error('Invalid Solana recipient address.');
  }
  if (!isValidSolanaAddress(reference)) {
    throw new Error('Invalid Solana Pay reference pubkey.');
  }

  const assetMeta = CASHOUT_ASSETS[params.asset];
  const atomic = parseDecimalToAtomic(params.amount, assetMeta.decimals);
  if (atomic === null) {
    throw new Error('Invalid Solana Pay transfer amount.');
  }

  const qs = new URLSearchParams();
  qs.set('amount', formatAtomicToDecimal(atomic, assetMeta.decimals));
  if (params.asset !== 'SOL') {
    qs.set('spl-token', assetMeta.mint);
  }
  qs.set('reference', reference);
  qs.set('label', params.label);
  qs.set('message', params.message);

  return `solana:${recipient}?${qs.toString()}`;
}

export interface ParsedTransferInstruction {
  /** 'system-transfer' for native SOL or 'spl-transfer' for SPL Token transfer / transferChecked. */
  kind: 'system-transfer' | 'spl-transfer';
  /** Direct destination account (for SOL: recipient wallet; for SPL: destination token account). */
  destination: string;
  /** Owner of destination token account (for SPL transfers, resolved from postTokenBalances). */
  destinationOwner: string | null;
  /** Token mint (null for native SOL). */
  mint: string | null;
  /** Exact atomic amount transferred by this instruction. */
  amountAtomic: string;
  /** Read-only non-signer reference keys attached directly to this transfer instruction. */
  readonlyReferenceKeys: string[];
}

export interface ParsedSolanaTxForVerification {
  signature: string;
  slot: number;
  confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
  /** Must be strictly `null` (not `undefined`) for a verified succeeded transaction. */
  metaErr: unknown;
  accountKeys: string[];
  preBalances: number[];
  postBalances: number[];
  preTokenBalances: Array<{
    accountIndex: number;
    mint: string;
    owner?: string;
    uiTokenAmount: { amount: string; decimals: number };
  }>;
  postTokenBalances: Array<{
    accountIndex: number;
    mint: string;
    owner?: string;
    uiTokenAmount: { amount: string; decimals: number };
  }>;
  /** Optional instruction-level transfers parsed from transaction instructions (Solana Pay spec). */
  parsedTransfers?: ParsedTransferInstruction[];
}

export interface ProbeTxVerificationOutcome {
  status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT' | 'PENDING' | 'MISMATCH' | 'AMBIGUOUS' | 'RPC_UNAVAILABLE';
  signature: string | null;
  slot: number | null;
  observedAtomic: string | null;
  detail: string;
}

/**
 * Strictly validates candidate Solana transactions found under `reference`:
 * - Fails closed (`RPC_UNAVAILABLE`) if pagination or transaction fetching was incomplete.
 * - Requires `confirmationStatus === 'finalized'` AND strict `metaErr === null`.
 * - Verifies `expectedReference` is present (and attached as a read-only reference on the transfer
 *   instruction when `parsedTransfers` are present).
 * - For SPL transfers, verifies a SINGLE exact destination account owned by `expectedRecipient`
 *   matching `expectedAsset` mint and exact `expectedAtomic` (never summing across unrelated accounts!).
 * - For SOL transfers, validates `Number.isSafeInteger` before `BigInt` conversion.
 * - Multiple matching finalized transactions return `AMBIGUOUS` (fail closed!).
 */
export function verifyProbeTransactions(params: {
  candidates: ParsedSolanaTxForVerification[];
  expectedRecipient: string;
  expectedReference: string;
  expectedAsset: CashoutAsset;
  expectedAtomic: bigint;
  /** Optional expected ATA address for SPL verification when derived by caller. */
  expectedDestinationAta?: string | null;
  /** If true, RPC pagination hit its cap or a candidate tx body failed to load -> fail closed! */
  searchIncomplete?: boolean;
}): ProbeTxVerificationOutcome {
  if (params.searchIncomplete) {
    return {
      status: 'RPC_UNAVAILABLE',
      signature: null,
      slot: null,
      observedAtomic: null,
      detail:
        'Solana RPC search was incomplete (pagination limit reached or transaction details unavailable); remainder stays locked until full verification completes.',
    };
  }

  if (params.candidates.length === 0) {
    return {
      status: 'PENDING',
      signature: null,
      slot: null,
      observedAtomic: null,
      detail: 'No Solana transaction found yet for this test deposit reference.',
    };
  }

  const assetMeta = CASHOUT_ASSETS[params.expectedAsset];
  const validMatches: Array<{ signature: string; slot: number; observed: bigint }> = [];
  let sawUnfinalized = false;
  let lastMismatchDetail = '';

  for (const tx of params.candidates) {
    if (tx.metaErr !== null) {
      lastMismatchDetail = `Transaction ${tx.signature.slice(0, 10)}... failed or had indeterminate meta.err.`;
      continue;
    }
    if (tx.confirmationStatus !== 'finalized') {
      sawUnfinalized = true;
      continue;
    }
    if (!tx.accountKeys.includes(params.expectedReference)) {
      lastMismatchDetail = `Transaction ${tx.signature.slice(0, 10)}... did not include the expected reference key.`;
      continue;
    }

    // Strictly enforce Solana Pay spec: a transfer instruction MUST exist and attach `expectedReference`
    // directly as a read-only non-signer key on that transfer instruction (never fall back to balance-only!).
    const transfers = tx.parsedTransfers ?? [];
    if (transfers.length === 0) {
      lastMismatchDetail = `Transaction ${tx.signature.slice(0, 10)}... had no verifiable Solana Pay transfer instruction.`;
      continue;
    }

    const matchingInstrs = transfers.filter((ins) => {
      if (!ins.readonlyReferenceKeys.includes(params.expectedReference)) return false;
      let insAmt: bigint;
      try {
        insAmt = BigInt(ins.amountAtomic);
      } catch {
        return false;
      }
      if (insAmt !== params.expectedAtomic) return false;

      if (params.expectedAsset === 'SOL') {
        return ins.kind === 'system-transfer' && ins.destination === params.expectedRecipient;
      }
      if (ins.kind !== 'spl-transfer' || ins.mint !== assetMeta.mint) return false;
      if (params.expectedDestinationAta) {
        return ins.destination === params.expectedDestinationAta;
      }
      return ins.destinationOwner === params.expectedRecipient;
    });

    if (matchingInstrs.length !== 1) {
      lastMismatchDetail =
        matchingInstrs.length > 1
          ? `Transaction ${tx.signature.slice(0, 10)}... contained multiple matching transfer instructions.`
          : `Transaction ${tx.signature.slice(0, 10)}... transfer instruction did not match expected recipient, mint, amount, and read-only reference.`;
      continue;
    }

    if (params.expectedAsset === 'SOL') {
      const idx = tx.accountKeys.indexOf(params.expectedRecipient);
      if (idx === -1) {
        lastMismatchDetail = `Transaction ${tx.signature.slice(0, 10)}... did not touch expected recipient.`;
        continue;
      }
      const preRaw = tx.preBalances[idx];
      const postRaw = tx.postBalances[idx];
      if (!Number.isSafeInteger(preRaw) || !Number.isSafeInteger(postRaw)) {
        lastMismatchDetail = `Transaction ${tx.signature.slice(0, 10)}... had unsafe integer lamport balances.`;
        continue;
      }
      const delta = BigInt(postRaw!) - BigInt(preRaw!);
      if (delta === params.expectedAtomic) {
        validMatches.push({ signature: tx.signature, slot: tx.slot, observed: delta });
      } else {
        lastMismatchDetail = `Observed SOL credit ${delta.toString()} lamports != expected ${params.expectedAtomic.toString()}.`;
      }
    } else {
      // Strictly verify a single exact SPL token account owned by expectedRecipient (matching ATA if supplied)
      const matchingPost = tx.postTokenBalances.filter((b) => {
        if (b.mint !== assetMeta.mint) return false;
        const acctKey = tx.accountKeys[b.accountIndex];
        if (params.expectedDestinationAta) {
          return acctKey === params.expectedDestinationAta && b.owner === params.expectedRecipient;
        }
        return b.owner === params.expectedRecipient;
      });

      if (matchingPost.length !== 1) {
        lastMismatchDetail =
          matchingPost.length === 0
            ? `Transaction ${tx.signature.slice(0, 10)}... did not credit a ${params.expectedAsset} token account owned by expected recipient.`
            : `Transaction ${tx.signature.slice(0, 10)}... touched multiple ${params.expectedAsset} token accounts for recipient; refusing ambiguous aggregation.`;
        continue;
      }

      const postEntry = matchingPost[0]!;
      const preEntry = tx.preTokenBalances.find(
        (p) => p.accountIndex === postEntry.accountIndex && p.mint === assetMeta.mint,
      );
      const preAmt = BigInt(preEntry?.uiTokenAmount.amount ?? '0');
      const postAmt = BigInt(postEntry.uiTokenAmount.amount);
      const delta = postAmt - preAmt;

      if (delta === params.expectedAtomic) {
        validMatches.push({ signature: tx.signature, slot: tx.slot, observed: delta });
      } else {
        lastMismatchDetail = `Observed ${params.expectedAsset} credit ${delta.toString()} atomic units != expected ${params.expectedAtomic.toString()}.`;
      }
    }
  }

  if (validMatches.length > 1) {
    return {
      status: 'AMBIGUOUS',
      signature: null,
      slot: null,
      observedAtomic: null,
      detail: `Found ${validMatches.length} finalized transfers under the same probe reference; remainder remains locked pending manual reconciliation.`,
    };
  }

  if (validMatches.length === 1) {
    const win = validMatches[0]!;
    return {
      status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
      signature: win.signature,
      slot: win.slot,
      observedAtomic: win.observed.toString(),
      detail: `Test deposit finalized on Solana (slot #${win.slot}). Check your exchange's available balance before unlocking the remainder.`,
    };
  }

  if (sawUnfinalized) {
    return {
      status: 'PENDING',
      signature: null,
      slot: null,
      observedAtomic: null,
      detail: 'Test deposit seen on Solana but not yet finalized — waiting for finalized commitment.',
    };
  }

  return {
    status: 'MISMATCH',
    signature: null,
    slot: null,
    observedAtomic: null,
    detail: lastMismatchDetail || 'Candidate transaction did not match expected recipient, mint, and probe amount.',
  };
}
