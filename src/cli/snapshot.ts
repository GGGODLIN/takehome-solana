import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { evaluateCashoutRoutes } from '../core/calculator';
import type { CashoutAsset, JupiterSwapQuote } from '../core/types';
import { getMarketSnapshot } from '../server/coingecko';
import { getJupiterSwapQuote } from '../server/jupiter';

async function writeAtomicJson(targetPath: string, payload: unknown): Promise<void> {
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await rename(tmpPath, targetPath);
}

async function main(): Promise<void> {
  const allowFallback = process.argv.includes('--allow-fallback');
  const dataDir = path.join(process.cwd(), 'data');
  await mkdir(dataDir, { recursive: true });

  console.log('[TakeHome] Fetching live CoinGecko market snapshot...');
  const snapshot = await getMarketSnapshot({ forceRefresh: true });
  if (!allowFallback && snapshot.sourceTier === 'recorded-snapshot') {
    throw new Error('Refusing to overwrite fixtures with recorded-snapshot fallback (pass --allow-fallback to override).');
  }
  if (snapshot.tickers.length === 0) {
    throw new Error('CoinGecko snapshot returned 0 tickers.');
  }

  console.log(
    `[TakeHome] Snapshot tier=${snapshot.sourceTier}, tickers=${snapshot.tickers.length}, fetchedAt=${snapshot.fetchedAt}`,
  );

  const pairs: Array<{ input: CashoutAsset; output: CashoutAsset; amount: number }> = [
    { input: 'SOL', output: 'USDC', amount: 3 },
    { input: 'SOL', output: 'USDT', amount: 3 },
    { input: 'USDC', output: 'USDT', amount: 500 },
    { input: 'USDT', output: 'USDC', amount: 500 },
  ];

  console.log('[TakeHome] Fetching live Jupiter swap reference quotes...');
  const swapQuotes: JupiterSwapQuote[] = [];
  for (const p of pairs) {
    const q = await getJupiterSwapQuote(p.input, p.output, p.amount, {
      allowRecordedFallback: allowFallback,
    });
    if (!q) {
      throw new Error(`Missing live Jupiter quote for ${p.input}->${p.output}.`);
    }
    swapQuotes.push(q);
  }

  // Produce sample QuoteReceipt BEFORE writing any fixture to disk
  const sampleReceipt = evaluateCashoutRoutes({
    fiat: 'EUR',
    inputAsset: 'USDC',
    inputAmount: 500,
    userRegion: 'EEA',
    market: snapshot,
    swapQuotes,
    nowIso: snapshot.fetchedAt,
    quoteId: 'th-sample-eur-500-usdc',
  });

  await writeAtomicJson(path.join(dataDir, 'recorded-market-snapshot.json'), snapshot);
  await writeAtomicJson(path.join(dataDir, 'recorded-swap-quotes.json'), swapQuotes);
  await writeAtomicJson(path.join(dataDir, 'sample-quote-receipt.json'), sampleReceipt);

  console.log('[TakeHome] Atomically updated recorded-market-snapshot.json, recorded-swap-quotes.json, and sample-quote-receipt.json');
  console.log(`[TakeHome] Sample headline: ${sampleReceipt.summary.headline}`);
}

main().catch((err) => {
  console.error('[TakeHome] Snapshot failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
