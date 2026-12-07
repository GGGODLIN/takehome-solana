const MAX_BUCKETS = 2_000;
const buckets = new Map<string, number[]>();

function pruneBuckets(now: number, windowMs: number): void {
  const cutoff = now - windowMs;
  for (const [key, timestamps] of buckets.entries()) {
    const active = timestamps.filter((ts) => ts >= cutoff);
    if (active.length === 0) {
      buckets.delete(key);
    } else if (active.length !== timestamps.length) {
      buckets.set(key, active);
    }
  }
  while (buckets.size >= MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) break;
    buckets.delete(oldestKey);
  }
}

export function checkRateLimit(
  key: string,
  limitPerWindow = 60,
  windowMs = 60_000,
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  const now = Date.now();
  if (buckets.size > MAX_BUCKETS / 2) {
    pruneBuckets(now, windowMs);
  }

  const cutoff = now - windowMs;
  const existing = (buckets.get(key) ?? []).filter((ts) => ts >= cutoff);

  if (existing.length >= limitPerWindow) {
    const oldest = existing[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    buckets.set(key, existing);
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  existing.push(now);
  buckets.set(key, existing);
  return {
    allowed: true,
    remaining: Math.max(0, limitPerWindow - existing.length),
    retryAfterSec: 0,
  };
}

export function getClientIp(request: Request): string {
  // Prefer Vercel/edge-provided trusted client IP headers over arbitrary raw lists
  const vercelIp = request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim();
  if (vercelIp) return vercelIp;
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (forwarded) return forwarded;
  return 'local';
}
