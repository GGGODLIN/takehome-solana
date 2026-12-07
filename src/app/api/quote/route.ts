import { NextResponse } from 'next/server';
import { z } from 'zod';
import { evaluateCashoutRoutes } from '@/core/calculator';
import { getOffRampsForFiat } from '@/core/offramp-registry';
import type { CashoutAsset, FiatCode } from '@/core/types';
import { getMarketSnapshot } from '@/server/coingecko';
import { getNeededSwapQuotes } from '@/server/jupiter';
import { checkRateLimit, getClientIp } from '@/server/rate-limit';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
  fiat: z.enum(['EUR', 'TWD', 'GBP', 'USD', 'BRL', 'TRY', 'AUD', 'INR']).default('EUR'),
  asset: z.enum(['USDC', 'USDT', 'SOL']).default('USDC'),
  amount: z.coerce.number().finite().positive().max(1_000_000).default(500),
  region: z.string().trim().min(2).max(16).default('GLOBAL'),
});

export async function GET(request: Request): Promise<NextResponse> {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`quote:${ip}`, 90, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please retry in a few seconds.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } },
    );
  }

  const { searchParams } = new URL(request.url);
  const parsed = querySchema.safeParse({
    fiat: searchParams.get('fiat')?.toUpperCase() ?? undefined,
    asset: searchParams.get('asset')?.toUpperCase() ?? undefined,
    amount: searchParams.get('amount') ?? undefined,
    region: searchParams.get('region')?.toUpperCase() ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid quote parameters.', issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const { fiat, asset, amount, region } = parsed.data;
  const corridorRoutes = getOffRampsForFiat(fiat as FiatCode);
  const sellAssets = corridorRoutes
    .filter((r) => !(asset !== 'SOL' && r.sellAsset === 'SOL'))
    .map((r) => r.sellAsset);

  const [market, swapQuotes] = await Promise.all([
    getMarketSnapshot(),
    getNeededSwapQuotes(asset as CashoutAsset, amount, sellAssets),
  ]);

  // Always pass real current time for online config-expiry and snapshot-freshness checks!
  const receipt = evaluateCashoutRoutes({
    fiat: fiat as FiatCode,
    inputAsset: asset as CashoutAsset,
    inputAmount: amount,
    userRegion: region,
    market,
    swapQuotes,
    nowIso: new Date().toISOString(),
  });

  return NextResponse.json(receipt, {
    status: 200,
    headers: {
      'Cache-Control': 'no-store',
      'X-TakeHome-Source-Tier': market.sourceTier,
    },
  });
}
