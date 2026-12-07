import { NextResponse } from 'next/server';

const ACTIONS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'X-Action-Version': '2.1.3',
  'X-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
};

export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, { status: 204, headers: ACTIONS_HEADERS });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(
    {
      rules: [
        {
          pathPattern: '/*',
          apiPath: '/api/actions/takehome',
        },
        {
          pathPattern: '/api/actions/**',
          apiPath: '/api/actions/**',
        },
      ],
    },
    { status: 200, headers: ACTIONS_HEADERS },
  );
}
