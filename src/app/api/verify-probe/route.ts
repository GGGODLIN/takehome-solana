import { NextResponse } from 'next/server';
import { z } from 'zod';
import { CASHOUT_ASSETS } from '@/core/offramp-registry';
import { isValidSolanaAddress, parseDecimalToAtomic } from '@/core/solana-pay';
import type { CashoutAsset } from '@/core/types';
import { checkRateLimit, getClientIp } from '@/server/rate-limit';
import { verifyOnChainProbe } from '@/server/solana-rpc';

export const dynamic = 'force-dynamic';

const bodySchema = z
  .object({
    recipient: z
      .string()
      .trim()
      .refine((v) => isValidSolanaAddress(v), 'Invalid Solana deposit address (must decode to 32 bytes).'),
    reference: z
      .string()
      .trim()
      .refine((v) => isValidSolanaAddress(v), 'Invalid Solana Pay reference key (must decode to 32 bytes).'),
    asset: z.enum(['USDC', 'USDT', 'SOL']),
    probeAmount: z.union([z.string().trim().min(1), z.number().finite().positive()]),
  })
  .superRefine((val, ctx) => {
    const decimals = CASHOUT_ASSETS[val.asset].decimals;
    const atomic = parseDecimalToAtomic(val.probeAmount, decimals);
    if (atomic === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['probeAmount'],
        message: `probeAmount must be a positive decimal within ${decimals} decimals for ${val.asset}.`,
      });
    }
    const asNum = Number(val.probeAmount);
    if (!Number.isFinite(asNum) || asNum > 10_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['probeAmount'],
        message: 'probeAmount exceeds safety maximum (10,000 units).',
      });
    }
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
