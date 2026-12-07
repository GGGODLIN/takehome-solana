import { CASHOUT_ASSETS } from './offramp-registry';
import type { CashoutAsset } from './types';

const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isValidSolanaAddress(address: string): boolean {
  return BASE58_REGEX.test(address.trim());
}

export function toAtomicUnits(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Transfer amount must be positive.');
  }
  const fixed = amount.toFixed(decimals);
  const [whole, frac = ''] = fixed.split('.');
  const padded = frac.padEnd(decimals, '0').slice(0, decimals);
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(padded);
}

/**
 * Builds a standards-compliant Solana Pay transfer request URI (`solana:<recipient>?amount=...`).
 * Intentionally omits any PII or invoice notes from on-chain memo.
 */
export function buildSolanaPayUri(params: {
  recipient: string;
  asset: CashoutAsset;
  amount: number;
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
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new Error('Invalid Solana Pay transfer amount.');
  }

  const assetMeta = CASHOUT_ASSETS[params.asset];
  const qs = new URLSearchParams();
  qs.set('amount', params.amount.toFixed(Math.min(assetMeta.decimals, 6)).replace(/\.?0+$/, ''));
  if (params.asset !== 'SOL') {
    qs.set('spl-token', assetMeta.mint);
  }
  qs.set('reference', reference);
  qs.set('label', params.label);
  qs.set('message', params.message);

  return `solana:${recipient}?${qs.toString()}`;
}

export interface ParsedSolanaTxForVerification {
  signature: string;
  slot: number;
  confirmationStatus: 'processed' | 'confirmed' | 'finalized' | null;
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
}

export interface ProbeTxVerificationOutcome {
  status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT' | 'PENDING' | 'MISMATCH' | 'AMBIGUOUS';
  signature: string | null;
  slot: number | null;
  observedAtomic: string | null;
  detail: string;
}

/**
 * Strictly validates candidate Solana transactions found under `reference`:
 * - Must be `finalized` with `metaErr === null`.
 * - Must contain `expectedReference` in `accountKeys`.
 * - Must credit the exact `expectedRecipient` (owner or direct token account) with the exact
 *   `expectedAsset` mint and exact `expectedAtomic` net balance delta.
 * - Multiple matching finalized transactions return `AMBIGUOUS` (fail closed!).
 */
export function verifyProbeTransactions(params: {
  candidates: ParsedSolanaTxForVerification[];
  expectedRecipient: string;
  expectedReference: string;
  expectedAsset: CashoutAsset;
  expectedAtomic: bigint;
}): ProbeTxVerificationOutcome {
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
    if (tx.metaErr !== null && tx.metaErr !== undefined) {
      lastMismatchDetail = `Transaction ${tx.signature.slice(0, 10)}... failed on-chain (meta.err non-null).`;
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

    if (params.expectedAsset === 'SOL') {
      const idx = tx.accountKeys.indexOf(params.expectedRecipient);
      if (idx === -1) {
        lastMismatchDetail = `Transaction ${tx.signature.slice(0, 10)}... did not touch expected recipient.`;
        continue;
      }
      const pre = BigInt(tx.preBalances[idx] ?? 0);
      const post = BigInt(tx.postBalances[idx] ?? 0);
      const delta = post - pre;
      if (delta === params.expectedAtomic) {
        validMatches.push({ signature: tx.signature, slot: tx.slot, observed: delta });
      } else {
        lastMismatchDetail = `Observed SOL credit ${delta.toString()} lamports != expected ${params.expectedAtomic.toString()}.`;
      }
    } else {
      const matchingPost = tx.postTokenBalances.filter((b) => {
        if (b.mint !== assetMeta.mint) return false;
        const acctKey = tx.accountKeys[b.accountIndex];
        return b.owner === params.expectedRecipient || acctKey === params.expectedRecipient;
      });
      let totalDelta = 0n;
      for (const postEntry of matchingPost) {
        const preEntry = tx.preTokenBalances.find(
          (p) => p.accountIndex === postEntry.accountIndex && p.mint === assetMeta.mint,
        );
        const preAmt = BigInt(preEntry?.uiTokenAmount.amount ?? '0');
        const postAmt = BigInt(postEntry.uiTokenAmount.amount);
        totalDelta += postAmt - preAmt;
      }
      if (matchingPost.length > 0 && totalDelta === params.expectedAtomic) {
        validMatches.push({ signature: tx.signature, slot: tx.slot, observed: totalDelta });
      } else {
        lastMismatchDetail = `Observed ${params.expectedAsset} credit ${totalDelta.toString()} atomic units != expected ${params.expectedAtomic.toString()}.`;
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
