import { describe, expect, it } from 'vitest';
import { GET as actionsJsonGet } from '@/app/actions.json/route';
import { GET as actionsGet, POST as actionsPost } from '@/app/api/actions/takehome/route';
import { POST as attributionPost } from '@/app/api/actions/takehome/attribution/route';

describe('Solana Actions v2.4.2 routes — schema & PII protection', () => {
  it('exposes official v2.4.2 CORS headers and explicit root mapping on /actions.json', async () => {
    const res = await actionsJsonGet();
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Action-Version')).toBe('2.4.2');
    expect(res.headers.get('Access-Control-Expose-Headers')).toContain('X-Action-Version');
    const body = (await res.json()) as { rules: Array<{ pathPattern: string; apiPath: string }> };
    expect(body.rules.some((r) => r.pathPattern === '/')).toBe(true);
  });

  it('rejects unvalidated PII strings, extra query params, and hex amounts in Actions GET & POST with 400', async () => {
    const badReq = new Request(
      'https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=fixture@example.invalid',
      { method: 'POST' },
    );
    const badRes = await actionsPost(badReq);
    expect(badRes.status).toBe(400);
    expect(await badRes.text()).not.toContain('fixture@example.invalid');

    const hexPost = await actionsPost(
      new Request('https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=0x10', {
        method: 'POST',
      }),
    );
    expect(hexPost.status).toBe(400);

    const extraPiiPost = await actionsPost(
      new Request(
        'https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=500&note=user@example.invalid',
        { method: 'POST' },
      ),
    );
    expect(extraPiiPost.status).toBe(400);

    const extraPiiGet = await actionsGet(
      new Request(
        'https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=500&note=user@example.invalid',
        { method: 'GET' },
      ),
    );
    expect(extraPiiGet.status).toBe(400);

    const hexGet = await actionsGet(
      new Request('https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=0x10', {
        method: 'GET',
      }),
    );
    expect(hexGet.status).toBe(400);

    const dupGet = await actionsGet(
      new Request('https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=500&amount=600', {
        method: 'GET',
      }),
    );
    expect(dupGet.status).toBe(400);

    const dupPost = await actionsPost(
      new Request('https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=500&amount=600', {
        method: 'POST',
      }),
    );
    expect(dupPost.status).toBe(400);

    const okReq = new Request(
      'https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=500',
      { method: 'POST' },
    );
    const okRes = await actionsPost(okReq);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('X-Action-Version')).toBe('2.4.2');
    const okBody = (await okRes.json()) as { type: string; externalLink: string };
    expect(okBody.type).toBe('external-link');
    expect(okBody.externalLink).toBe('https://takehome.example/?fiat=EUR&asset=USDC&amount=500');
  });

  it('attributes CoinGecko with a clickable linked action that resolves to the CoinGecko API page', async () => {
    const attrRes = await attributionPost();
    expect(attrRes.status).toBe(200);
    expect(attrRes.headers.get('X-Action-Version')).toBe('2.4.2');
    const attrBody = (await attrRes.json()) as { type: string; externalLink: string };
    expect(attrBody).toEqual({ type: 'external-link', externalLink: 'https://www.coingecko.com/en/api' });
  });
});
