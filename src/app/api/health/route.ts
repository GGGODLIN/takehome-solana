import { NextResponse } from 'next/server';
import { CONFIG_EXPIRES_AT, CONFIG_VERIFIED_AT, CONFIG_VERSION, OFFRAMP_REGISTRY } from '@/core/offramp-registry';
import { getMarketSnapshot } from '@/server/coingecko';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  const market = await getMarketSnapshot();
  return NextResponse.json(
    {
      status: 'ok',
      app: 'TakeHome',
      configVersion: CONFIG_VERSION,
      configVerifiedAt: CONFIG_VERIFIED_AT,
      configExpiresAt: CONFIG_EXPIRES_AT,
      registryRoutes: OFFRAMP_REGISTRY.length,
      marketSourceTier: market.sourceTier,
      marketFetchedAt: market.fetchedAt,
      marketCacheAgeMs: market.cacheAgeMs,
      marketTickersCount: market.tickers.length,
      warnings: market.warnings,
    },
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
