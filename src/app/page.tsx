import { evaluateCashoutRoutes } from '@/core/calculator';
import { getOffRampsForFiat } from '@/core/offramp-registry';
import { TakeHomeApp } from '@/components/TakeHomeApp';
import { getMarketSnapshot } from '@/server/coingecko';
import { getNeededSwapQuotes } from '@/server/jupiter';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const defaultFiat = 'EUR' as const;
  const defaultAsset = 'USDC' as const;
  const defaultAmount = 500;
  const defaultRegion = 'EEA';

  const corridorRoutes = getOffRampsForFiat(defaultFiat);
  const sellAssets = corridorRoutes
    .filter((r) => r.sellAsset !== 'SOL')
    .map((r) => r.sellAsset);

  const [market, swapQuotes] = await Promise.all([
    getMarketSnapshot(),
    getNeededSwapQuotes(defaultAsset, defaultAmount, sellAssets),
  ]);

  // Pass current server time so config expiry and market staleness are evaluated live
  const initialReceipt = evaluateCashoutRoutes({
    fiat: defaultFiat,
    inputAsset: defaultAsset,
    inputAmount: defaultAmount,
    userRegion: defaultRegion,
    market,
    swapQuotes,
    nowIso: new Date().toISOString(),
  });

  return <TakeHomeApp initialReceipt={initialReceipt} />;
}
