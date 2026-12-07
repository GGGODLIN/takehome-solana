import { describe, expect, it } from 'vitest';
import { GET as actionsJsonGet } from '@/app/actions.json/route';
import { POST as actionsPost } from '@/app/api/actions/takehome/route';

describe('Solana Actions v2.4.2 routes — schema & PII protection', () => {
  it('exposes official v2.4.2 CORS headers and explicit root mapping on /actions.json', async () => {
    const res = await actionsJsonGet();
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Action-Version')).toBe('2.4.2');
    expect(res.headers.get('Access-Control-Expose-Headers')).toContain('X-Action-Version');
    const body = (await res.json()) as { rules: Array<{ pathPattern: string; apiPath: string }> };
    expect(body.rules.some((r) => r.pathPattern === '/')).toBe(true);
  });

  it('rejects unvalidated or PII strings in Actions POST with 400 and never reflects them', async () => {
    const badReq = new Request(
      'https://takehome.example/api/actions/takehome?fiat=EUR&asset=USDC&amount=fixture@example.invalid',
      { method: 'POST' },
    );
    const badRes = await actionsPost(badReq);
    expect(badRes.status).toBe(400);
    const badText = await badRes.text();
    expect(badText).not.toContain('fixture@example.invalid');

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
});
