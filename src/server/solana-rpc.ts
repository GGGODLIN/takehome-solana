import { Connection, PublicKey, type ParsedInstruction, type PartiallyDecodedInstruction } from '@solana/web3.js';
import { CASHOUT_ASSETS } from '../core/offramp-registry';
import {
  formatAtomicToDecimal,
  isValidSolanaAddress,
  parseDecimalToAtomic,
  verifyProbeTransactions,
  type ParsedSolanaTxForVerification,
  type ParsedTransferInstruction,
  type ProbeTxVerificationOutcome,
} from '../core/solana-pay';
import type { CashoutAsset } from '../core/types';

const DEFAULT_RPC_URL = 'https://api.mainnet-beta.solana.com';
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
/** Reserve 0.002 SOL for rent/transaction fees when auto-filling a native SOL balance. */
const SOL_FEE_RESERVE_LAMPORTS = 2_000_000n;
const MAX_SIG_PAGES = 3;
const SIG_PAGE_LIMIT = 50;
const TX_FETCH_CONCURRENCY = 5;

function createConnection(): Connection {
  const url = process.env.SOLANA_RPC_URL?.trim() || DEFAULT_RPC_URL;
  return new Connection(url, { commitment: 'finalized' });
}

function deriveAssociatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return ata;
}

/** Floor-truncates atomic units to display decimals so UI never suggests sending > on-chain balance. */
function floorAtomicToNumber(atomic: bigint, decimals: number, displayDecimals: number): number {
  if (atomic <= 0n) return 0;
  const trim = Math.max(0, decimals - displayDecimals);
  const scale = 10n ** BigInt(trim);
  const flooredAtomic = (atomic / scale) * scale;
  return Number(formatAtomicToDecimal(flooredAtomic, decimals));
}

export interface WalletBalancesResult {
  sol: number;
  solSpendable: number;
  usdc: number;
  usdt: number;
  solLamports: string;
  usdcAtomic: string;
  usdtAtomic: string;
  fetchedAt: string;
}

/**
 * Privacy-preserving balance reader (called strictly via POST body; address is never logged).
 * Never rounds up above actual on-chain balance and reserves 0.002 SOL for tx fees.
 */
export async function fetchWalletBalances(walletAddress: string): Promise<WalletBalancesResult> {
  if (!isValidSolanaAddress(walletAddress)) {
    throw new Error('Invalid Solana wallet address.');
  }

  const connection = createConnection();
  const owner = new PublicKey(walletAddress.trim());

  const [lamportsRaw, tokenAccounts] = await Promise.all([
    connection.getBalance(owner, 'confirmed'),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM_ID }, 'confirmed'),
  ]);

  const solLamports = Number.isSafeInteger(lamportsRaw) && lamportsRaw > 0 ? BigInt(lamportsRaw) : 0n;
  const solSpendableLamports = solLamports > SOL_FEE_RESERVE_LAMPORTS ? solLamports - SOL_FEE_RESERVE_LAMPORTS : 0n;

  let usdcAtomic = 0n;
  let usdtAtomic = 0n;

  for (const item of tokenAccounts.value) {
    const info = (
      item.account.data.parsed as {
        info?: { mint?: string; tokenAmount?: { amount?: string } };
      }
    )?.info;
    if (!info?.mint || typeof info.tokenAmount?.amount !== 'string' || !/^\d+$/.test(info.tokenAmount.amount)) {
      continue;
    }
    const amt = BigInt(info.tokenAmount.amount);
    if (info.mint === CASHOUT_ASSETS.USDC.mint) {
      usdcAtomic += amt;
    } else if (info.mint === CASHOUT_ASSETS.USDT.mint) {
      usdtAtomic += amt;
    }
  }

  return {
    sol: floorAtomicToNumber(solLamports, 9, 4),
    solSpendable: floorAtomicToNumber(solSpendableLamports, 9, 4),
    usdc: floorAtomicToNumber(usdcAtomic, 6, 2),
    usdt: floorAtomicToNumber(usdtAtomic, 6, 2),
    solLamports: solLamports.toString(),
    usdcAtomic: usdcAtomic.toString(),
    usdtAtomic: usdtAtomic.toString(),
    fetchedAt: new Date().toISOString(),
  };
}

function extractParsedTransfers(
  instructions: Array<ParsedInstruction | PartiallyDecodedInstruction>,
  accountKeysMeta: Array<{ pubkey: PublicKey; signer: boolean; writable: boolean }>,
  postTokenBalances: Array<{ accountIndex: number; mint: string; owner?: string }>,
): ParsedTransferInstruction[] {
  const readonlyNonSigners = new Set(
    accountKeysMeta.filter((a) => !a.signer && !a.writable).map((a) => a.pubkey.toBase58()),
  );
  const keyToTokenMeta = new Map<string, { mint: string; owner: string | null }>();
  for (const b of postTokenBalances) {
    const k = accountKeysMeta[b.accountIndex]?.pubkey.toBase58();
    if (k) {
      keyToTokenMeta.set(k, { mint: b.mint, owner: b.owner ?? null });
    }
  }

  const out: ParsedTransferInstruction[] = [];
  for (const ix of instructions) {
    if (!('parsed' in ix) || !ix.parsed || typeof ix.parsed !== 'object') continue;
    const parsedObj = ix.parsed as { type?: string; info?: Record<string, unknown> };
    const info = parsedObj.info;
    if (!info) continue;

    // Collect read-only non-signer reference keys present in the transaction
    const refs = Array.from(readonlyNonSigners);

    if (ix.programId.toBase58() === SYSTEM_PROGRAM_ID && parsedObj.type === 'transfer') {
      const destination = typeof info.destination === 'string' ? info.destination : '';
      const lamports = info.lamports;
      if (destination && typeof lamports === 'number' && Number.isSafeInteger(lamports) && lamports > 0) {
        out.push({
          kind: 'system-transfer',
          destination,
          destinationOwner: destination,
          mint: null,
          amountAtomic: BigInt(lamports).toString(),
          readonlyReferenceKeys: refs,
        });
      }
    } else if (
      ix.programId.equals(TOKEN_PROGRAM_ID) &&
      (parsedObj.type === 'transfer' || parsedObj.type === 'transferChecked')
    ) {
      const destination = typeof info.destination === 'string' ? info.destination : '';
      const rawAmount =
        typeof info.amount === 'string'
          ? info.amount
          : typeof (info.tokenAmount as { amount?: unknown } | undefined)?.amount === 'string'
            ? ((info.tokenAmount as { amount: string }).amount)
            : '';
      const tokenMeta = keyToTokenMeta.get(destination);
      const mint = typeof info.mint === 'string' ? info.mint : tokenMeta?.mint ?? null;
      if (destination && /^\d+$/.test(rawAmount) && mint) {
        out.push({
          kind: 'spl-transfer',
          destination,
          destinationOwner: tokenMeta?.owner ?? null,
          mint,
          amountAtomic: rawAmount,
          readonlyReferenceKeys: refs,
        });
      }
    }
  }
  return out;
}

/**
 * Paginates `getSignaturesForAddress` under `reference`, fetches finalized transaction details
 * with bounded concurrency, derives the exact recipient ATA for SPL tokens, and delegates to the
 * pure fail-closed `verifyProbeTransactions()` checker.
 */
export async function verifyOnChainProbe(params: {
  recipient: string;
  reference: string;
  asset: CashoutAsset;
  probeAmount: number | string;
}): Promise<ProbeTxVerificationOutcome> {
  if (!isValidSolanaAddress(params.recipient) || !isValidSolanaAddress(params.reference)) {
    return {
      status: 'MISMATCH',
      signature: null,
      slot: null,
      observedAtomic: null,
      detail: 'Invalid Solana recipient or reference address.',
    };
  }

  const assetMeta = CASHOUT_ASSETS[params.asset];
  const expectedAtomic = parseDecimalToAtomic(params.probeAmount, assetMeta.decimals);
  if (expectedAtomic === null) {
    return {
      status: 'MISMATCH',
      signature: null,
      slot: null,
      observedAtomic: null,
      detail: 'Invalid probe transfer amount.',
    };
  }

  try {
    const connection = createConnection();
    const recipientPubkey = new PublicKey(params.recipient.trim());
    const refPubkey = new PublicKey(params.reference.trim());
    const expectedDestinationAta =
      params.asset === 'SOL'
        ? null
        : deriveAssociatedTokenAddress(recipientPubkey, new PublicKey(assetMeta.mint)).toBase58();

    // Paginate signatures up to bounded cap; if cap hit with full page, flag searchIncomplete!
    const allSignatures: Awaited<ReturnType<Connection['getSignaturesForAddress']>> = [];
    let before: string | undefined;
    let searchIncomplete = false;

    for (let page = 0; page < MAX_SIG_PAGES; page++) {
      const batch = await connection.getSignaturesForAddress(
        refPubkey,
        { limit: SIG_PAGE_LIMIT, before },
        'confirmed',
      );
      allSignatures.push(...batch);
      if (batch.length < SIG_PAGE_LIMIT) {
        break;
      }
      before = batch[batch.length - 1]?.signature;
      if (page === MAX_SIG_PAGES - 1) {
        searchIncomplete = true;
      }
    }

    if (allSignatures.length === 0) {
      return {
        status: 'PENDING',
        signature: null,
        slot: null,
        observedAtomic: null,
        detail: 'No Solana transaction found yet for this test deposit reference.',
      };
    }

    const candidates: ParsedSolanaTxForVerification[] = [];

    // Fetch parsed transactions with bounded concurrency
    for (let i = 0; i < allSignatures.length; i += TX_FETCH_CONCURRENCY) {
      const slice = allSignatures.slice(i, i + TX_FETCH_CONCURRENCY);
      const fetched = await Promise.all(
        slice.map(async (sigInfo) => {
          if (sigInfo.confirmationStatus !== 'finalized') {
            return {
              kind: 'unfinalized' as const,
              sigInfo,
            };
          }
          const tx = await connection.getParsedTransaction(sigInfo.signature, {
            maxSupportedTransactionVersion: 0,
            commitment: 'finalized',
          });
          return {
            kind: 'finalized' as const,
            sigInfo,
            tx,
          };
        }),
      );

      for (const item of fetched) {
        if (item.kind === 'unfinalized') {
          candidates.push({
            signature: item.sigInfo.signature,
            slot: item.sigInfo.slot,
            confirmationStatus: item.sigInfo.confirmationStatus ?? 'confirmed',
            metaErr: item.sigInfo.err === undefined ? { indeterminate: true } : item.sigInfo.err,
            accountKeys: [],
            preBalances: [],
            postBalances: [],
            preTokenBalances: [],
            postTokenBalances: [],
          });
          continue;
        }

        const tx = item.tx;
        if (!tx || !tx.meta) {
          // A finalized signature under this reference could not be loaded -> fail closed!
          searchIncomplete = true;
          continue;
        }

        const accountKeysMeta = tx.transaction.message.accountKeys;
        const accountKeys = accountKeysMeta.map((k) => k.pubkey.toBase58());
        const postTokenBalances = (tx.meta.postTokenBalances ?? []).map((b) => ({
          accountIndex: b.accountIndex,
          mint: b.mint,
          owner: b.owner,
          uiTokenAmount: {
            amount: b.uiTokenAmount.amount,
            decimals: b.uiTokenAmount.decimals,
          },
        }));

        const parsedTransfers = extractParsedTransfers(
          tx.transaction.message.instructions,
          accountKeysMeta,
          postTokenBalances,
        );

        candidates.push({
          signature: item.sigInfo.signature,
          slot: tx.slot,
          confirmationStatus: 'finalized',
          // Never normalize undefined -> null!
          metaErr: tx.meta.err === undefined ? { indeterminate: true } : tx.meta.err,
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
          postTokenBalances,
          parsedTransfers,
        });
      }
    }

    return verifyProbeTransactions({
      candidates,
      expectedRecipient: params.recipient.trim(),
      expectedReference: params.reference.trim(),
      expectedAsset: params.asset,
      expectedAtomic,
      expectedDestinationAta,
      searchIncomplete,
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
