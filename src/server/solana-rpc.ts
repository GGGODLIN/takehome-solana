import { Connection, PublicKey } from '@solana/web3.js';
import { CASHOUT_ASSETS } from '../core/offramp-registry';
import {
  isValidSolanaAddress,
  toAtomicUnits,
  verifyProbeTransactions,
  type ParsedSolanaTxForVerification,
  type ProbeTxVerificationOutcome,
} from '../core/solana-pay';
import type { CashoutAsset } from '../core/types';

const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

function createConnection(): Connection {
  const url = process.env.SOLANA_RPC_URL?.trim() || DEFAULT_RPC_URL;
  return new Connection(url, { commitment: 'finalized' });
}

export interface WalletBalancesResult {
  sol: number;
  usdc: number;
  usdt: number;
  fetchedAt: string;
}

/**
 * Privacy-preserving balance reader (called strictly via POST body; address is never logged).
 */
export async function fetchWalletBalances(walletAddress: string): Promise<WalletBalancesResult> {
  if (!isValidSolanaAddress(walletAddress)) {
    throw new Error('Invalid Solana wallet address.');
  }

  const connection = createConnection();
  const owner = new PublicKey(walletAddress.trim());

  const [lamports, tokenAccounts] = await Promise.all([
    connection.getBalance(owner, 'confirmed'),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }, 'confirmed'),
  ]);

  let usdc = 0;
  let usdt = 0;

  for (const item of tokenAccounts.value) {
    const info = (item.account.data.parsed as { info?: { mint?: string; tokenAmount?: { uiAmount?: number | null } } })
      ?.info;
    if (!info?.mint) continue;
    const uiAmount = info.tokenAmount?.uiAmount ?? 0;
    if (info.mint === CASHOUT_ASSETS.USDC.mint) {
      usdc += uiAmount;
    } else if (info.mint === CASHOUT_ASSETS.USDT.mint) {
      usdt += uiAmount;
    }
  }

  return {
    sol: Number((lamports / 1_000_000_000).toFixed(4)),
    usdc: Number(usdc.toFixed(2)),
    usdt: Number(usdt.toFixed(2)),
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Looks up transactions tagged with the probe Solana Pay `reference` key and verifies
 * finality, recipient, mint, and exact atomic amount without ever auto-attesting exchange credit.
 */
export async function verifyOnChainProbe(params: {
  recipient: string;
  reference: string;
  asset: CashoutAsset;
  probeAmount: number;
}): Promise<ProbeTxVerificationOutcome | { status: 'RPC_UNAVAILABLE'; signature: null; slot: null; observedAtomic: null; detail: string }> {
  if (!isValidSolanaAddress(params.recipient) || !isValidSolanaAddress(params.reference)) {
    throw new Error('Invalid Solana recipient or reference address.');
  }

  const connection = createConnection();
  const refPubkey = new PublicKey(params.reference.trim());
  const expectedAtomic = toAtomicUnits(params.probeAmount, CASHOUT_ASSETS[params.asset].decimals);

  try {
    const signatures = await connection.getSignaturesForAddress(refPubkey, { limit: 10 }, 'confirmed');
    if (signatures.length === 0) {
      return {
        status: 'PENDING',
        signature: null,
        slot: null,
        observedAtomic: null,
        detail: 'No Solana transaction found yet for this test deposit reference.',
      };
    }

    const candidates: ParsedSolanaTxForVerification[] = [];

    for (const sigInfo of signatures) {
      const tx = await connection.getTransaction(sigInfo.signature, {
        maxSupportedTransactionVersion: 0,
        commitment: 'finalized',
      });
      if (!tx || !tx.meta) {
        candidates.push({
          signature: sigInfo.signature,
          slot: sigInfo.slot,
          confirmationStatus: sigInfo.confirmationStatus ?? 'confirmed',
          metaErr: sigInfo.err ?? null,
          accountKeys: [],
          preBalances: [],
          postBalances: [],
          preTokenBalances: [],
          postTokenBalances: [],
        });
        continue;
      }

      const staticKeys = tx.transaction.message.staticAccountKeys.map((k) => k.toBase58());
      const loadedWritable = tx.meta.loadedAddresses?.writable.map((k) => k.toBase58()) ?? [];
      const loadedReadonly = tx.meta.loadedAddresses?.readonly.map((k) => k.toBase58()) ?? [];
      const accountKeys = [...staticKeys, ...loadedWritable, ...loadedReadonly];

      candidates.push({
        signature: sigInfo.signature,
        slot: tx.slot,
        confirmationStatus: 'finalized',
        metaErr: tx.meta.err ?? null,
        accountKeys,
        preBalances: tx.meta.preBalances,
        postBalances: tx.meta.postBalances,
        preTokenBalances: (tx.meta.preTokenBalances ?? []).map((b) => ({
          accountIndex: b.accountIndex,
          mint: b.mint,
          owner: b.owner,
          uiTokenAmount: {
            amount: b.uiTokenAmount.amount,
            decimals: b.uiTokenAmount.decimals,
          },
        })),
        postTokenBalances: (tx.meta.postTokenBalances ?? []).map((b) => ({
          accountIndex: b.accountIndex,
          mint: b.mint,
          owner: b.owner,
          uiTokenAmount: {
            amount: b.uiTokenAmount.amount,
            decimals: b.uiTokenAmount.decimals,
          },
        })),
      });
    }

    return verifyProbeTransactions({
      candidates,
      expectedRecipient: params.recipient.trim(),
      expectedReference: params.reference.trim(),
      expectedAsset: params.asset,
      expectedAtomic,
    });
  } catch {
    return {
      status: 'RPC_UNAVAILABLE',
      signature: null,
      slot: null,
      observedAtomic: null,
      detail: 'Solana RPC is temporarily unavailable — test deposit verification cannot confirm finality right now.',
    };
  }
}
