import { NextResponse } from 'next/server';
import { evaluateCashoutRoutes } from '@/core/calculator';
import { getOffRampsForFiat } from '@/core/offramp-registry';
import type { CashoutAsset, FiatCode } from '@/core/types';
import { strictQuoteInputSchema } from '@/server/actions-headers';
import { getMarketSnapshot } from '@/server/coingecko';
import { getNeededSwapQuotes } from '@/server/jupiter';
import { checkRateLimit, getClientIp } from '@/server/rate-limit';

export const dynamic = 'force-dynamic';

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
  const parsed = strictQuoteInputSchema.safeParse({
    fiat: (searchParams.get('fiat') ?? 'EUR').toUpperCase(),
    asset: (searchParams.get('asset') ?? 'USDC').toUpperCase(),
    amount: searchParams.get('amount') ?? '500',
    region: (searchParams.get('region') ?? 'GLOBAL').toUpperCase(),
  });

  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid quote parameters.', issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const { fiat, asset, amount: amountStr, region } = parsed.data;
  const amount = Number(amountStr);
  const corridorRoutes = getOffRampsForFiat(fiat as FiatCode);
  const sellAssets = corridorRoutes
    .filter((r) => !(asset !== 'SOL' && r.sellAsset === 'SOL'))
    .map((r) => r.sellAsset);

  const [market, swapQuotes] = await Promise.all([
    getMarketSnapshot(),
    getNeededSwapQuotes(asset as CashoutAsset, amount, sellAssets),
  ]);

  const receipt = evaluateCashoutRoutes({
    fiat: fiat as FiatCode,
    inputAsset: asset as CashoutAsset,
    inputAmount: amount,
    userRegion: region ?? 'GLOBAL',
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
