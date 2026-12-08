import { NextResponse } from 'next/server';
import { evaluateCashoutRoutes } from '@/core/calculator';
import { FIAT_CORRIDORS, getOffRampsForFiat } from '@/core/offramp-registry';
import type { CashoutAsset, FiatCode } from '@/core/types';
import {
  ACTIONS_CORS_HEADERS,
  COINGECKO_ATTRIBUTION_TEXT,
  hasUnexpectedActionQueryParams,
  strictQuoteInputSchema,
} from '@/server/actions-headers';
import { getMarketSnapshot } from '@/server/coingecko';
import { getNeededSwapQuotes } from '@/server/jupiter';
import { checkRateLimit, getClientIp } from '@/server/rate-limit';

export const dynamic = 'force-dynamic';

export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, { status: 204, headers: ACTIONS_CORS_HEADERS });
}

/**
 * Solana Actions v2.4.2 GET metadata endpoint.
 * Strictly rejects unexpected query parameters (prevents PII or arbitrary inputs) and non-decimal amounts.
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
  if (hasUnexpectedActionQueryParams(url.searchParams)) {
    return NextResponse.json(
      { message: 'Unexpected query parameters. Only fiat, asset, and amount are permitted.' },
      { status: 400, headers: ACTIONS_CORS_HEADERS },
    );
  }

  let fiat: FiatCode = 'EUR';
  let asset: CashoutAsset = 'USDC';
  let amountStr = '500';

  if (url.searchParams.size > 0) {
    const parsed = strictQuoteInputSchema.safeParse({
      fiat: (url.searchParams.get('fiat') ?? 'EUR').toUpperCase(),
      asset: (url.searchParams.get('asset') ?? 'USDC').toUpperCase(),
      amount: url.searchParams.get('amount') ?? '500',
    });
    if (!parsed.success) {
      return NextResponse.json(
        { message: parsed.error.issues[0]?.message ?? 'Invalid query parameters.' },
        { status: 400, headers: ACTIONS_CORS_HEADERS },
      );
    }
    fiat = parsed.data.fiat;
    asset = parsed.data.asset;
    amountStr = parsed.data.amount;
  }

  const amount = Number(amountStr);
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
      ? `${receipt.summary.headline} Indicative only. ${COINGECKO_ATTRIBUTION_TEXT}`
      : `No verified Solana off-ramp currently passes all safety checks for ${amountStr} ${asset} -> ${fiat}. Open TakeHome to inspect quarantined orderbook traps. ${COINGECKO_ATTRIBUTION_TEXT}`;

  return NextResponse.json(
    {
      type: 'action',
      icon: `${origin}/icon.svg`,
      title: `TakeHome — Cash Out ${amountStr} ${asset} to ${corridor.name} (${fiat})`,
      description,
      label: 'Compare & Safe Cashout',
      links: {
        actions: [
          {
            type: 'external-link',
            label: best
              ? `Open Safe Cashout Plan (${best.exchangeName})`
              : `Inspect ${fiat} Traps in TakeHome`,
            href: `${origin}/api/actions/takehome?fiat=${fiat}&asset=${asset}&amount=${amountStr}`,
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
          {
            type: 'external-link',
            label: 'Powered by CoinGecko API',
            href: `${origin}/api/actions/takehome/attribution`,
          },
        ],
      },
    },
    { status: 200, headers: ACTIONS_CORS_HEADERS },
  );
}

/**
 * Solana Actions v2.4.2 POST handler returning a strictly validated `external-link` response.
 * Rejects extra unknown query params, hex/scientific notation, and non-numeric strings with HTTP 400.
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
  if (hasUnexpectedActionQueryParams(url.searchParams)) {
    return NextResponse.json(
      { message: 'Unexpected query parameters. Only fiat, asset, and amount are permitted.' },
      { status: 400, headers: ACTIONS_CORS_HEADERS },
    );
  }

  const parsed = strictQuoteInputSchema.safeParse({
    fiat: (url.searchParams.get('fiat') ?? 'EUR').toUpperCase(),
    asset: (url.searchParams.get('asset') ?? 'USDC').toUpperCase(),
    amount: url.searchParams.get('amount') ?? '500',
  });

  if (!parsed.success) {
    return NextResponse.json(
      { message: parsed.error.issues[0]?.message ?? 'Invalid cashout parameters.' },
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
