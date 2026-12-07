import { z } from 'zod';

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

export const strictQuoteInputSchema = z.object({
  fiat: z.enum(['EUR', 'TWD', 'GBP', 'USD', 'BRL', 'TRY', 'AUD', 'INR']),
  asset: z.enum(['USDC', 'USDT', 'SOL']),
  amount: z.coerce.number().finite().positive().max(1_000_000),
  region: z.string().trim().min(2).max(16).optional(),
});
