import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isValidSolanaAddress } from '@/core/solana-pay';
import type { CashoutAsset } from '@/core/types';
import { checkRateLimit, getClientIp } from '@/server/rate-limit';
import { verifyOnChainProbe } from '@/server/solana-rpc';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  recipient: z
    .string()
    .trim()
    .refine((v) => isValidSolanaAddress(v), 'Invalid Solana deposit address.'),
  reference: z
    .string()
    .trim()
    .refine((v) => isValidSolanaAddress(v), 'Invalid Solana Pay reference key.'),
  asset: z.enum(['USDC', 'USDT', 'SOL']),
  probeAmount: z.coerce.number().finite().positive().max(10_000),
});

/**
 * Privacy-preserving probe verification endpoint (POST body only).
 * Verifies Solana finalized transfer under `reference`, stopping at `ONCHAIN_VERIFIED_AWAITING_CREDIT`.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`verify-probe:${ip}`, 40, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many probe verification checks. Wait a few seconds.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } },
    );
  }

  let jsonBody: unknown;
  try {
    jsonBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = bodySchema.safeParse(jsonBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid verification parameters.' },
      { status: 400 },
    );
  }

  const outcome = await verifyOnChainProbe({
    recipient: parsed.data.recipient,
    reference: parsed.data.reference,
    asset: parsed.data.asset as CashoutAsset,
    probeAmount: parsed.data.probeAmount,
  });

  return NextResponse.json(
    {
      ...outcome,
      checkedAt: new Date().toISOString(),
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
