import { NextResponse } from 'next/server';
import { ACTIONS_CORS_HEADERS, COINGECKO_API_URL } from '@/server/actions-headers';

export const dynamic = 'force-dynamic';

export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, { status: 204, headers: ACTIONS_CORS_HEADERS });
}

/**
 * Linked-action target for the Blink's "Powered by CoinGecko API" button: Blink clients POST to a
 * linked action's href, so the clickable attribution must answer with an `external-link` response.
 */
export async function POST(): Promise<NextResponse> {
  return NextResponse.json(
    { type: 'external-link', externalLink: COINGECKO_API_URL },
    { status: 200, headers: ACTIONS_CORS_HEADERS },
  );
}
