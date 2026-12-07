import { NextResponse } from 'next/server';
import { z } from 'zod';
import { evaluateCashoutRoutes } from '@/core/calculator';
import { FIAT_CORRIDORS, getOffRampsForFiat } from '@/core/offramp-registry';
import type { CashoutAsset, FiatCode } from '@/core/types';
import { getMarketSnapshot } from '@/server/coingecko';
import { getNeededSwapQuotes } from '@/server/jupiter';

export const dynamic = 'force-dynamic';

const ACTIONS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'X-Action-Version': '2.1.3',
  'X-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  'Cache-Control': 'no-store',
};

const querySchema = z.object({
  fiat: z.enum(['EUR', 'TWD', 'GBP', 'USD', 'BRL', 'TRY', 'AUD', 'INR']).default('EUR'),
  asset: z.enum(['USDC', 'USDT', 'SOL']).default('USDC'),
  amount: z.coerce.number().finite().positive().max(1_000_000).default(500),
});

export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, { status: 204, headers: ACTIONS_HEADERS });
}

/**
 * Solana Actions v2.1.3 GET metadata endpoint.
 * Intentionally carries zero PII or personal deposit addresses in public Blink URLs.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const url = new URL(request.url);
  const parsed = querySchema.safeParse({
    fiat: url.searchParams.get('fiat')?.toUpperCase() ?? undefined,
    asset: url.searchParams.get('asset')?.toUpperCase() ?? undefined,
    amount: url.searchParams.get('amount') ?? undefined,
  });

  const fiat: FiatCode = parsed.success ? parsed.data.fiat : 'EUR';
  const asset: CashoutAsset = parsed.success ? parsed.data.asset : 'USDC';
  const amount = parsed.success ? parsed.data.amount : 500;

  const routes = getOffRampsForFiat(fiat);
  const sellAssets = routes
    .filter((r) => !(asset !== 'SOL' && r.sellAsset === 'SOL'))
    .map((r) => r.sellAsset);

  const [market, swapQuotes] = await Promise.all([
    getMarketSnapshot(),
    getNeededSwapQuotes(asset, amount, sellAssets),
  ]);

  const receipt = evaluateCashoutRoutes({
    fiat,
    inputAsset: asset,
    inputAmount: amount,
    userRegion: fiat === 'EUR' ? 'EEA' : 'GLOBAL',
    market,
    swapQuotes,
  });

  const best = receipt.rankedRoutes[0] ?? null;
  const corridor = FIAT_CORRIDORS[fiat];
  const origin = url.origin;

  const description = best && best.breakdown
    ? `${receipt.summary.headline} Indicative only — powered by live CoinGecko orderbook depth & spreads.`
    : `No verified Solana off-ramp currently passes all safety checks for ${amount} ${asset} -> ${fiat}. Open TakeHome to inspect quarantined orderbook traps.`;

  return NextResponse.json(
    {
      type: 'action',
      icon: `${origin}/icon.svg`,
      title: `TakeHome — Cash Out ${amount} ${asset} to ${corridor.name} (${fiat})`,
      description,
      label: 'Compare & Safe Cashout',
      links: {
        actions: [
          {
            type: 'external-link',
            label: best
              ? `Open Safe Cashout Plan (${best.exchangeName})`
              : `Inspect ${fiat} Traps in TakeHome`,
            href: `${origin}/api/actions/takehome?fiat=${fiat}&asset=${asset}&amount=${amount}`,
          },
          {
            type: 'external-link',
            label: 'Check Custom Amount',
            href: `${origin}/api/actions/takehome?fiat={fiat}&asset={asset}&amount={amount}`,
            parameters: [
              {
                name: 'amount',
                label: 'Amount to cash out (e.g. 500)',
                required: true,
              },
              {
                name: 'asset',
                label: 'Solana asset',
                type: 'select',
                required: true,
                options: [
                  { label: 'USDC', value: 'USDC', selected: asset === 'USDC' },
                  { label: 'SOL', value: 'SOL', selected: asset === 'SOL' },
                  { label: 'USDT', value: 'USDT', selected: asset === 'USDT' },
                ],
              },
              {
                name: 'fiat',
                label: 'Local bank currency',
                type: 'select',
                required: true,
                options: [
                  { label: 'EUR (SEPA)', value: 'EUR', selected: fiat === 'EUR' },
                  { label: 'TWD (Taiwan)', value: 'TWD', selected: fiat === 'TWD' },
                  { label: 'GBP (UK FPS)', value: 'GBP', selected: fiat === 'GBP' },
                  { label: 'USD (ACH)', value: 'USD', selected: fiat === 'USD' },
                  { label: 'BRL (PIX)', value: 'BRL', selected: fiat === 'BRL' },
                  { label: 'TRY (FAST)', value: 'TRY', selected: fiat === 'TRY' },
                  { label: 'AUD (PayID)', value: 'AUD', selected: fiat === 'AUD' },
                  { label: 'INR (IMPS)', value: 'INR', selected: fiat === 'INR' },
                ],
              },
            ],
          },
        ],
      },
    },
    { status: 200, headers: ACTIONS_HEADERS },
  );
}

/**
 * Solana Actions POST handler returning an `external-link` response so users finish the
 * deposit-address entry and test-deposit stepper privately in TakeHome (never leaking
 * personal CEX deposit addresses into shared Blink URLs).
 */
export async function POST(request: Request): Promise<NextResponse> {
  const url = new URL(request.url);
  const fiat = url.searchParams.get('fiat')?.toUpperCase() || 'EUR';
  const asset = url.searchParams.get('asset')?.toUpperCase() || 'USDC';
  const amount = url.searchParams.get('amount') || '500';
  const origin = url.origin;

  return NextResponse.json(
    {
      type: 'external-link',
      externalLink: `${origin}/?fiat=${encodeURIComponent(fiat)}&asset=${encodeURIComponent(asset)}&amount=${encodeURIComponent(amount)}`,
    },
    { status: 200, headers: ACTIONS_HEADERS },
  );
}
