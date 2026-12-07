import { NextResponse } from 'next/server';
import { evaluateCashoutRoutes } from '@/core/calculator';
import { FIAT_CORRIDORS, getOffRampsForFiat } from '@/core/offramp-registry';
import type { CashoutAsset, FiatCode } from '@/core/types';
import { ACTIONS_CORS_HEADERS, strictQuoteInputSchema } from '@/server/actions-headers';
import { getMarketSnapshot } from '@/server/coingecko';
import { getNeededSwapQuotes } from '@/server/jupiter';
import { checkRateLimit, getClientIp } from '@/server/rate-limit';

export const dynamic = 'force-dynamic';

export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, { status: 204, headers: ACTIONS_CORS_HEADERS });
}

/**
 * Solana Actions v2.4.2 GET metadata endpoint.
 * Intentionally carries zero PII or personal deposit addresses in public Blink URLs.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`actions-get:${ip}`, 60, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { message: 'Rate limit exceeded. Please retry in a few seconds.' },
      { status: 429, headers: { ...ACTIONS_CORS_HEADERS, 'Retry-After': String(rl.retryAfterSec) } },
    );
  }

  const url = new URL(request.url);
  const hasExplicitParams =
    url.searchParams.has('fiat') || url.searchParams.has('asset') || url.searchParams.has('amount');

  let fiat: FiatCode = 'EUR';
  let asset: CashoutAsset = 'USDC';
  let amount = 500;

  if (hasExplicitParams) {
    const parsed = strictQuoteInputSchema.safeParse({
      fiat: (url.searchParams.get('fiat') ?? 'EUR').toUpperCase(),
      asset: (url.searchParams.get('asset') ?? 'USDC').toUpperCase(),
      amount: url.searchParams.get('amount') ?? '500',
    });
    if (!parsed.success) {
      return NextResponse.json(
        { message: 'Invalid query parameters. Specify supported fiat, asset (USDC/USDT/SOL), and positive amount.' },
        { status: 400, headers: ACTIONS_CORS_HEADERS },
      );
    }
    fiat = parsed.data.fiat;
    asset = parsed.data.asset;
    amount = parsed.data.amount;
  }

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
    nowIso: new Date().toISOString(),
  });

  const best = receipt.rankedRoutes[0] ?? null;
  const corridor = FIAT_CORRIDORS[fiat];
  const origin = url.origin;

  const description =
    best && best.breakdown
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
    { status: 200, headers: ACTIONS_CORS_HEADERS },
  );
}

/**
 * Solana Actions v2.4.2 POST handler returning a strictly validated `external-link` response.
 * Rejects unvalidated or non-numeric query parameters (prevents PII reflection in URLs).
 */
export async function POST(request: Request): Promise<NextResponse> {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`actions-post:${ip}`, 60, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { message: 'Rate limit exceeded. Please retry in a few seconds.' },
      { status: 429, headers: { ...ACTIONS_CORS_HEADERS, 'Retry-After': String(rl.retryAfterSec) } },
    );
  }

  const url = new URL(request.url);
  const parsed = strictQuoteInputSchema.safeParse({
    fiat: (url.searchParams.get('fiat') ?? 'EUR').toUpperCase(),
    asset: (url.searchParams.get('asset') ?? 'USDC').toUpperCase(),
    amount: url.searchParams.get('amount') ?? '500',
  });

  if (!parsed.success) {
    return NextResponse.json(
      { message: 'Invalid cashout parameters. Provide valid fiat, asset, and positive numeric amount.' },
      { status: 400, headers: ACTIONS_CORS_HEADERS },
    );
  }

  const { fiat, asset, amount } = parsed.data;
  const origin = url.origin;

  return NextResponse.json(
    {
      type: 'external-link',
      externalLink: `${origin}/?fiat=${fiat}&asset=${asset}&amount=${amount}`,
    },
    { status: 200, headers: ACTIONS_CORS_HEADERS },
  );
}
