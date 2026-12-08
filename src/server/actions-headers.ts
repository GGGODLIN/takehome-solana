import { z } from 'zod';
import { CASHOUT_ASSETS } from '../core/offramp-registry';
import { parseDecimalToAtomic } from '../core/solana-pay';

/**
 * Solana Actions v2.4.2 CORS headers (officially supports `external-link` actions & responses
 * and exposes `X-Action-Version` / `X-Blockchain-Ids` for browser Blink clients).
 */
export const ACTIONS_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'Access-Control-Expose-Headers': 'X-Action-Version, X-Blockchain-Ids',
  'X-Action-Version': '2.4.2',
  'X-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'Cache-Control': 'no-store',
};

export const COINGECKO_API_URL = 'https://www.coingecko.com/en/api';
export const COINGECKO_ATTRIBUTION_TEXT = `Powered by CoinGecko API (${COINGECKO_API_URL}).`;

const STRICT_DECIMAL_RE = /^\d+(\.\d+)?$/;

export const strictQuoteInputSchema = z
  .object({
    fiat: z.enum(['EUR', 'TWD', 'GBP', 'USD', 'BRL', 'TRY', 'AUD', 'INR']),
    asset: z.enum(['USDC', 'USDT', 'SOL']),
    amount: z
      .string()
      .trim()
      .regex(STRICT_DECIMAL_RE, 'Amount must be a plain positive decimal number.'),
    region: z.string().trim().min(2).max(16).optional(),
  })
  .superRefine((val, ctx) => {
    const decimals = CASHOUT_ASSETS[val.asset].decimals;
    const atomic = parseDecimalToAtomic(val.amount, decimals);
    if (atomic === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amount'],
        message: `Amount must be positive and within ${decimals} decimal places for ${val.asset}.`,
      });
      return;
    }
    const asNum = Number(val.amount);
    if (!Number.isFinite(asNum) || asNum <= 0 || asNum > 1_000_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['amount'],
        message: 'Amount must be between 0 and 1,000,000.',
      });
    }
  });

const ALLOWED_ACTION_QUERY_KEYS = new Set(['fiat', 'asset', 'amount']);

/**
 * Rejects any unexpected or duplicate query parameters (e.g., `amount=500&amount=600` or extra PII keys).
 */
export function hasUnexpectedActionQueryParams(searchParams: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const key of searchParams.keys()) {
    if (!ALLOWED_ACTION_QUERY_KEYS.has(key) || seen.has(key)) {
      return true;
    }
    seen.add(key);
  }
  return false;
}
