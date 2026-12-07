import { NextResponse } from 'next/server';
import { ACTIONS_CORS_HEADERS } from '@/server/actions-headers';

export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, { status: 204, headers: ACTIONS_CORS_HEADERS });
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json(
    {
      rules: [
        {
          pathPattern: '/',
          apiPath: '/api/actions/takehome',
        },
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
    { status: 200, headers: ACTIONS_CORS_HEADERS },
  );
}
