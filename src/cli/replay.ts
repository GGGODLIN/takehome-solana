import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { replayQuoteReceipt } from '../core/calculator';
import type { QuoteReceipt } from '../core/types';

async function main(): Promise<void> {
  const targetArg = process.argv[2] ?? 'data/sample-quote-receipt.json';
  const targetPath = path.isAbsolute(targetArg) ? targetArg : path.join(process.cwd(), targetArg);

  const raw = await readFile(targetPath, 'utf8');
  const receipt = JSON.parse(raw) as QuoteReceipt;
  const result = replayQuoteReceipt(receipt);

  console.log('=== TakeHome Offline Quote Receipt Verification ===');
  console.log(`Receipt ID : ${receipt.quoteId}`);
  console.log(`Input      : ${receipt.input.inputAmount} ${receipt.input.inputAsset} -> ${receipt.input.fiat} (region=${receipt.input.userRegion})`);
  console.log(`Source Tier: ${receipt.marketSource.sourceTier} @ ${receipt.marketSource.fetchedAt}`);
  console.log(`Config Ver : ${receipt.configVersion} | Calculator Ver: ${receipt.calculatorVersion}`);
  console.log(`Headline   : ${receipt.summary.headline}`);
  console.log(`Ranked     : ${receipt.rankedRoutes.length} | Quarantined: ${receipt.quarantinedRoutes.length}`);

  for (const r of receipt.rankedRoutes) {
    console.log(
      `  [RANKED]      ${r.exchangeName.padEnd(18)} ${r.sellAsset}/${r.fiat} ${r.requiresSwap ? '(via Jupiter) ' : '(direct)      '}net=${r.breakdown?.netTakeHomeLocal} (spread=${r.breakdown?.halfSpreadCostLocal}, taker=${r.breakdown?.takerFeeLocal}, bank=${r.breakdown?.withdrawalFeeLocal})`,
    );
  }
  for (const q of receipt.quarantinedRoutes) {
    console.log(
      `  [QUARANTINED] ${q.exchangeName.padEnd(18)} ${q.sellAsset}/${q.fiat} reasons=${q.exclusionReasons.join(',')}`,
    );
  }

  if (!result.matched) {
    console.error('\nREPLAY FAILED — deterministic mismatch detected:');
    for (const m of result.mismatches) {
      console.error(`  - ${m}`);
    }
    process.exit(1);
  }

  console.log('\nPASS: 100% deterministic parity verified offline (0 network calls, 0 API keys).');
}

main().catch((err) => {
  console.error('[TakeHome] Replay failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
