import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { evaluateCashoutRoutes } from '../core/calculator';
import type { CashoutAsset, JupiterSwapQuote } from '../core/types';
import { getMarketSnapshot } from '../server/coingecko';
import { getJupiterSwapQuote } from '../server/jupiter';

async function main(): Promise<void> {
  const dataDir = path.join(process.cwd(), 'data');
  await mkdir(dataDir, { recursive: true });

  console.log('[TakeHome] Fetching live CoinGecko market snapshot (4 batched requests)...');
  const snapshot = await getMarketSnapshot({ forceRefresh: true });
  console.log(
    `[TakeHome] Snapshot tier=${snapshot.sourceTier}, tickers=${snapshot.tickers.length}, fetchedAt=${snapshot.fetchedAt}`,
  );

  await writeFile(
    path.join(dataDir, 'recorded-market-snapshot.json'),
    `${JSON.stringify(snapshot, null, 2)}\n`,
    'utf8',
  );

  const pairs: Array<{ input: CashoutAsset; output: CashoutAsset; amount: number }> = [
    { input: 'SOL', output: 'USDC', amount: 3 },
    { input: 'SOL', output: 'USDT', amount: 3 },
    { input: 'USDC', output: 'SOL', amount: 500 },
    { input: 'USDC', output: 'USDT', amount: 500 },
    { input: 'USDT', output: 'USDC', amount: 500 },
    { input: 'USDT', output: 'SOL', amount: 500 },
  ];

  console.log('[TakeHome] Fetching live Jupiter swap reference quotes...');
  const swapQuotes: JupiterSwapQuote[] = [];
  for (const p of pairs) {
    const q = await getJupiterSwapQuote(p.input, p.output, p.amount);
    if (q) swapQuotes.push(q);
  }

  await writeFile(
    path.join(dataDir, 'recorded-swap-quotes.json'),
    `${JSON.stringify(swapQuotes, null, 2)}\n`,
    'utf8',
  );

  // Produce an auditable sample QuoteReceipt (EUR 500 USDC) verifiable offline with `npm run cli:replay`
  const sampleReceipt = evaluateCashoutRoutes({
    fiat: 'EUR',
    inputAsset: 'USDC',
    inputAmount: 500,
    userRegion: 'EEA',
    market: snapshot,
    swapQuotes,
    quoteId: 'th-sample-eur-500-usdc',
  });

  await writeFile(
    path.join(dataDir, 'sample-quote-receipt.json'),
    `${JSON.stringify(sampleReceipt, null, 2)}\n`,
    'utf8',
  );

  console.log(`[TakeHome] Wrote recorded-market-snapshot.json, recorded-swap-quotes.json, and sample-quote-receipt.json`);
  console.log(`[TakeHome] Sample headline: ${sampleReceipt.summary.headline}`);
}

main().catch((err) => {
  console.error('[TakeHome] Snapshot failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
