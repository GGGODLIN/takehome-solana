import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isValidSolanaAddress } from '@/core/solana-pay';
import { checkRateLimit, getClientIp } from '@/server/rate-limit';
import { fetchWalletBalances } from '@/server/solana-rpc';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  walletAddress: z
    .string()
    .trim()
    .refine((v) => isValidSolanaAddress(v), 'Please enter a valid Solana public address (Base58).'),
});

/**
 * Privacy-preserving read-only balance lookup (POST body only so addresses never appear in URLs or access logs).
 */
export async function POST(request: Request): Promise<NextResponse> {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`balances:${ip}`, 25, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many wallet lookups. Please wait a moment.' },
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
      { error: parsed.error.issues[0]?.message ?? 'Invalid wallet address.' },
      { status: 400 },
    );
  }

  try {
    const balances = await fetchWalletBalances(parsed.data.walletAddress);
    return NextResponse.json(balances, { status: 200, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json(
      { error: 'Unable to read Solana wallet balances right now. You can enter your amount manually.' },
      { status: 503 },
    );
  }
}
