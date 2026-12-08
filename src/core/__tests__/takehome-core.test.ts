import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  applyCompletedTombstone,
  applyOnChainProbeResult,
  attestExchangeCreditReceived,
  buildDonePlanSlotKey,
  buildDraftPlanSlotKey,
  buildPlanSlotItemKey,
  buildPlanStorageKey,
  buildSolanaPayUri,
  CASHOUT_ASSETS,
  computeIndicativeNetTakeHomeLocal,
  computeSafeProbeAmount,
  computeSellAssetUsdPrice,
  createSafeCashoutPlan,
  doesPlanMatchQuote,
  evaluateCashoutRoutes,
  getOffRampById,
  getCompletedFlowTimestamp,
  isRemainderUnlocked,
  isTemporaryUnreadableAmbiguousLock,
  isValidSolanaAddress,
  LEGACY_V3_MAP_KEY,
  loadCompletedFlowsFromStorage,
  loadCompletedPlanByRef,
  loadLegacySwapPlanForRoute,
  loadPlanForReference,
  loadPlanForSlot,
  loadPlansMapFromStorage,
  markRemainderCompleted,
  OFFRAMP_REGISTRY,
  parseDecimalToAtomic,
  replayQuoteReceipt,
  savedPlanV3Schema,
  savePlanToStorage,
  selectPreferredPlan,
  STORAGE_MAP_KEY,
  toAtomicUnits,
  updateDepositAddressAndResetProbe,
  verifyProbeTransactions,
  type ExchangeTickerSnapshot,
  type JupiterSwapQuote,
  type MarketSnapshot,
  type ParsedSolanaTxForVerification,
  type SafeCashoutPlan,
  type StorageLike,
} from '../index';

const MOCK_NOW = '2026-12-07T03:00:00.000Z';

function makeTicker(overrides: Partial<ExchangeTickerSnapshot>): ExchangeTickerSnapshot {
  return {
    exchangeId: 'kraken',
    exchangeName: 'Kraken',
    coinId: 'usd-coin',
    base: 'USDC',
    target: 'EUR',
    last: 0.92,
    convertedLastUsd: 1.0,
    bidAskSpreadPct: 0.05,
    costToMoveDownUsd: 250_000,
    volumeUsd: 5_000_000,
    isStale: false,
    isAnomaly: false,
    timestamp: MOCK_NOW,
    tradeUrl: 'https://pro.kraken.com',
    ...overrides,
  };
}

function makeMarket(tickers: ExchangeTickerSnapshot[], overrides?: Partial<MarketSnapshot>): MarketSnapshot {
  return {
    schemaVersion: '1.0.0',
    sourceTier: 'pro',
    fetchedAt: MOCK_NOW,
    expiresAt: '2026-12-07T03:05:00.000Z',
    cacheAgeMs: 0,
    simplePrices: {
      'usd-coin': { usd: 1.0, eur: 0.92, twd: 32.5, inr: 84.5 },
      tether: { usd: 1.0, eur: 0.92, twd: 32.5, inr: 84.5 },
      solana: { usd: 180.0, eur: 165.6, twd: 5850, inr: 15210 },
    },
    tickers,
    warnings: [],
    ...overrides,
  };
}

describe('TakeHome pure core — off-ramp calculator & quarantine rules', () => {
  it('ranks EUR USDC routes accurately by net take-home and verifies full-field offline replay', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'okex',
        exchangeName: 'OKX',
        target: 'EUR',
        last: 0.921,
        bidAskSpreadPct: 0.04,
        costToMoveDownUsd: 500_000,
      }),
      makeTicker({
        exchangeId: 'kraken',
        exchangeName: 'Kraken',
        target: 'EUR',
        last: 0.92,
        bidAskSpreadPct: 0.06,
        costToMoveDownUsd: 400_000,
      }),
      makeTicker({
        exchangeId: 'gdax',
        exchangeName: 'Coinbase Exchange',
        target: 'EUR',
        last: 0.919,
        bidAskSpreadPct: 0.1,
        costToMoveDownUsd: 350_000,
      }),
    ]);

    const receipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'USDC',
      inputAmount: 500,
      userRegion: 'EEA',
      market,
      nowIso: MOCK_NOW,
    });

    expect(receipt.quoteMode).toBe('INDICATIVE_ONLY');
    expect(receipt.marketStale).toBe(false);
    expect(receipt.rankedRoutes.length).toBe(3);
    expect(receipt.rankedRoutes[0]?.exchangeId).toBe('okex');
    expect(receipt.rankedRoutes[1]?.exchangeId).toBe('kraken');
    expect(receipt.rankedRoutes[2]?.exchangeId).toBe('gdax');
    expect(receipt.summary.spreadSavingsLocal).toBeGreaterThan(0);

    const replay = replayQuoteReceipt(receipt);
    expect(replay.matched).toBe(true);
    expect(replay.mismatches).toEqual([]);

    // Tampering withdrawal fee MUST fail replay
    const tamperedFee = structuredClone(receipt);
    tamperedFee.rankedRoutes[0]!.breakdown!.withdrawalFeeLocal = 99;
    expect(replayQuoteReceipt(tamperedFee).matched).toBe(false);

    // Tampering quarantined exclusionReasons MUST fail replay
    const tamperedQuarantine = structuredClone(receipt);
    tamperedQuarantine.quarantinedRoutes[0]!.exclusionReasons = [];
    expect(replayQuoteReceipt(tamperedQuarantine).matched).toBe(false);

    // Tampering rankedCount, marketStale, or savingsVsWorstLocal MUST fail replay
    const tamperedSummary = structuredClone(receipt);
    tamperedSummary.summary.rankedCount = 99;
    expect(replayQuoteReceipt(tamperedSummary).matched).toBe(false);

    const tamperedStale = structuredClone(receipt);
    tamperedStale.marketStale = true;
    expect(replayQuoteReceipt(tamperedStale).matched).toBe(false);

    const tamperedSavings = structuredClone(receipt);
    tamperedSavings.rankedRoutes[0]!.savingsVsWorstLocal = 999;
    expect(replayQuoteReceipt(tamperedSavings).matched).toBe(false);
  });

  it('quarantines BitoPro Solana USDC and MAX Solana USDT as UNSUPPORTED_SOLANA_DEPOSIT and blocks USDC->SOL routing', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'max_maicoin',
        exchangeName: 'MAX (MaiCoin)',
        coinId: 'usd-coin',
        base: 'USDC',
        target: 'TWD',
        last: 32.55,
        bidAskSpreadPct: 0.12,
        costToMoveDownUsd: 180_000,
      }),
      makeTicker({
        exchangeId: 'bitopro',
        exchangeName: 'BitoPro',
        coinId: 'usd-coin',
        base: 'USDC',
        target: 'TWD',
        last: 32.62,
        bidAskSpreadPct: 0.06,
        costToMoveDownUsd: 250_000,
      }),
      makeTicker({
        exchangeId: 'max_maicoin',
        exchangeName: 'MAX (MaiCoin)',
        coinId: 'tether',
        base: 'USDT',
        target: 'TWD',
        last: 32.65,
        bidAskSpreadPct: 0.05,
        costToMoveDownUsd: 500_000,
      }),
    ]);

    const receipt = evaluateCashoutRoutes({
      fiat: 'TWD',
      inputAsset: 'USDC',
      inputAmount: 500,
      userRegion: 'TW',
      market,
      nowIso: MOCK_NOW,
    });

    expect(receipt.rankedRoutes.map((r) => r.offRampId)).toEqual(['max-twd-usdc']);
    expect(receipt.rankedRoutes.every((r) => r.sellAsset !== 'SOL')).toBe(true);
    expect(receipt.quarantinedRoutes.every((r) => r.sellAsset !== 'SOL')).toBe(true);
    const bitopro = receipt.quarantinedRoutes.find((r) => r.offRampId === 'bitopro-twd-usdc');
    expect(bitopro?.exclusionReasons).toContain('UNSUPPORTED_SOLANA_DEPOSIT');
  });

  it('quarantines negative spread, extreme spread, missing spread, $0 depth, depth cliff, and marks stale snapshots', () => {
    const market = makeMarket(
      [
        makeTicker({
          exchangeId: 'coindcx',
          exchangeName: 'CoinDCX',
          coinId: 'usd-coin',
          base: 'USDC',
          target: 'INR',
          last: 88.5,
          bidAskSpreadPct: -800.12,
          costToMoveDownUsd: 100_000,
        }),
        makeTicker({
          exchangeId: 'wazirx',
          exchangeName: 'WazirX',
          coinId: 'usd-coin',
          base: 'USDC',
          target: 'INR',
          last: 87.2,
          bidAskSpreadPct: 7.31,
          costToMoveDownUsd: 0,
        }),
        makeTicker({
          exchangeId: 'wazirx',
          exchangeName: 'WazirX',
          coinId: 'solana',
          base: 'SOL',
          target: 'INR',
          last: 15_200,
          convertedLastUsd: 180,
          bidAskSpreadPct: 0.8,
          costToMoveDownUsd: 291,
        }),
        makeTicker({
          exchangeId: 'koinpark',
          exchangeName: 'Koinpark',
          coinId: 'solana',
          base: 'SOL',
          target: 'INR',
          last: 15_100,
          convertedLastUsd: 180,
          bidAskSpreadPct: null, // missing spread -> MUST quarantine!
          costToMoveDownUsd: 50_000,
        }),
        makeTicker({
          exchangeId: 'gdax',
          exchangeName: 'Coinbase Exchange',
          coinId: 'usd-coin',
          base: 'USDC',
          target: 'INR',
          last: 84.4,
          bidAskSpreadPct: 0.12,
          costToMoveDownUsd: 40_000,
        }),
      ],
      { sourceTier: 'recorded-snapshot' },
    );

    const swapSolToUsdc: JupiterSwapQuote = {
      inputAsset: 'SOL',
      outputAsset: 'USDC',
      inputMint: CASHOUT_ASSETS.SOL.mint,
      outputMint: CASHOUT_ASSETS.USDC.mint,
      inAmountAtomic: '3000000000',
      outAmountAtomic: '539500000',
      otherAmountThresholdAtomic: '536800000',
      priceImpactPct: 0.01,
      slippageBps: 50,
      contextSlot: 310_000_000,
      fetchedAt: MOCK_NOW,
      source: 'live-jupiter',
    };

    const receipt = evaluateCashoutRoutes({
      fiat: 'INR',
      inputAsset: 'SOL',
      inputAmount: 3,
      market,
      swapQuotes: [swapSolToUsdc],
      nowIso: MOCK_NOW,
    });

    expect(receipt.marketStale).toBe(true);
    expect(receipt.quarantinedRoutes.find((r) => r.offRampId === 'coindcx-inr-usdc')?.exclusionReasons).toContain(
      'ANOMALY_NEGATIVE_SPREAD',
    );
    expect(receipt.quarantinedRoutes.find((r) => r.offRampId === 'wazirx-inr-usdc')?.exclusionReasons).toEqual(
      expect.arrayContaining(['ANOMALY_EXTREME_SPREAD', 'DEPTH_UNKNOWN']),
    );
    expect(receipt.quarantinedRoutes.find((r) => r.offRampId === 'wazirx-inr-sol')?.exclusionReasons).toContain(
      'DEPTH_LIMIT_EXCEEDED',
    );
    expect(receipt.quarantinedRoutes.find((r) => r.offRampId === 'koinpark-inr-sol')?.exclusionReasons).toContain(
      'MISSING_SPREAD',
    );
    expect(receipt.rankedRoutes.map((r) => r.offRampId)).toEqual(['coinbase-inr-usdc']);
  });

  it('quarantines Kraken EUR USDT under EEA region restriction and fails closed when config expires', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'kraken',
        exchangeName: 'Kraken',
        coinId: 'tether',
        base: 'USDT',
        target: 'EUR',
        last: 0.921,
        bidAskSpreadPct: 0.04,
        costToMoveDownUsd: 300_000,
      }),
    ]);

    const eeaReceipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'USDT',
      inputAmount: 200,
      userRegion: 'EEA',
      market,
      nowIso: MOCK_NOW,
    });
    expect(eeaReceipt.quarantinedRoutes.find((r) => r.offRampId === 'kraken-eur-usdt')?.exclusionReasons).toContain(
      'REGION_RESTRICTED',
    );

    const expiredReceipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'USDT',
      inputAmount: 200,
      userRegion: 'GLOBAL',
      market,
      nowIso: '2027-01-05T00:00:00.000Z',
    });
    expect(expiredReceipt.rankedRoutes).toHaveLength(0);
    expect(expiredReceipt.quarantinedRoutes.every((r) => r.exclusionReasons.includes('CONFIG_EXPIRED'))).toBe(true);
  });

  it('compares SOL direct cashout vs Jupiter SOL->USDC cashout and reports exact savings', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'kraken',
        exchangeName: 'Kraken',
        coinId: 'solana',
        base: 'SOL',
        target: 'EUR',
        last: 164.0,
        convertedLastUsd: 180,
        bidAskSpreadPct: 0.25,
        costToMoveDownUsd: 200_000,
      }),
      makeTicker({
        exchangeId: 'okex',
        exchangeName: 'OKX',
        coinId: 'usd-coin',
        base: 'USDC',
        target: 'EUR',
        last: 0.922,
        convertedLastUsd: 1.0,
        bidAskSpreadPct: 0.04,
        costToMoveDownUsd: 500_000,
      }),
    ]);

    const swapQuote: JupiterSwapQuote = {
      inputAsset: 'SOL',
      outputAsset: 'USDC',
      inputMint: CASHOUT_ASSETS.SOL.mint,
      outputMint: CASHOUT_ASSETS.USDC.mint,
      inAmountAtomic: '5000000000',
      outAmountAtomic: '899500000',
      otherAmountThresholdAtomic: '895000000',
      priceImpactPct: 0.01,
      slippageBps: 50,
      contextSlot: 310_000_000,
      fetchedAt: MOCK_NOW,
      source: 'live-jupiter',
    };

    const receipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'SOL',
      inputAmount: 5,
      market,
      swapQuotes: [swapQuote],
      nowIso: MOCK_NOW,
    });

    expect(receipt.rankedRoutes[0]?.offRampId).toBe('okx-eur-usdc');
    expect(receipt.rankedRoutes[0]?.requiresSwap).toBe(true);
    expect(receipt.summary.bestSwapVsDirectSavingsLocal).toBeGreaterThan(5);
  });

  it('enforces single authoritative registry integrity across all 8 corridors', () => {
    const fiats = new Set(OFFRAMP_REGISTRY.map((r) => r.fiat));
    expect(Array.from(fiats).sort()).toEqual(['AUD', 'BRL', 'EUR', 'GBP', 'INR', 'TRY', 'TWD', 'USD']);
    for (const r of OFFRAMP_REGISTRY) {
      expect(r.sourceUrl.startsWith('https://')).toBe(true);
      expect(r.takerFeeBps).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('TakeHome pure core — Exact Atomic Splitting, State Machine & Solana Pay Verification', () => {
  const DEPOSIT_ADDR = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const DEPOSIT_ADDR_2 = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
  const DEST_ATA = '3emsAVdmGKERbHjmGfQ6oZ1e35dkf5iYcS6U4CPKFVaa';
  const PROBE_REF = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
  const REM_REF = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
  const PROBE_REF_2 = '6NcdQ5WtnrPoMLbP4kvpLYa4YARKHjNcwP8n8w6hM1xV';
  const REM_REF_2 = '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR';

  it('splits amounts in exact atomic units without ever over-committing or accepting NaN', () => {
    const krakenEur = getOffRampById('kraken-eur-usdc')!;
    // 100.006 USDC MUST split into 5 + 95.006 (NEVER 5 + 95.01 = 100.01!)
    const exact = computeSafeProbeAmount(krakenEur, '100.006');
    expect(exact.eligible).toBe(true);
    expect(exact.probeAmountAtomic).toBe('5000000');
    expect(exact.remainderAmountAtomic).toBe('95006000');
    expect(BigInt(exact.probeAmountAtomic!) + BigInt(exact.remainderAmountAtomic!)).toBe(100_006_000n);

    // NaN / Infinity / 0 / sub-atomic / over-precision JS numbers MUST be rejected (NO silent rounding!)
    expect(computeSafeProbeAmount(krakenEur, Number.NaN).eligible).toBe(false);
    expect(computeSafeProbeAmount(krakenEur, 0).eligible).toBe(false);
    expect(parseDecimalToAtomic('0.0000001', 6)).toBeNull();
    expect(parseDecimalToAtomic(0.0000009, 6)).toBeNull();
    expect(parseDecimalToAtomic(100.0060009, 6)).toBeNull();
    expect(parseDecimalToAtomic('0.000000001', 9)).toBe(1n);

    // Total 8 USDC: probe 5 leaves 3 < min 5 -> PROBE_INELIGIBLE
    expect(computeSafeProbeAmount(krakenEur, 8).eligible).toBe(false);
  });

  it('validates strict 32-byte Base58 Solana addresses and rejects non-32-byte lookalikes', () => {
    expect(isValidSolanaAddress(DEPOSIT_ADDR)).toBe(true);
    expect(isValidSolanaAddress('not-an-address!')).toBe(false);
    // 32 characters of 'z' decodes to <32 bytes or >32 bytes (not exact 32 bytes!)
    expect(isValidSolanaAddress('111111111111111111111111111111111')).toBe(false); // 33 zero bytes!
    expect(isValidSolanaAddress('22222222222222222222222222222222')).toBe(false); // < 32 bytes!
  });

  it('keeps remainder locked until explicit credit attestation, collapses after completion, and resets on address change', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'kraken',
        exchangeName: 'Kraken',
        target: 'EUR',
        last: 0.92,
        bidAskSpreadPct: 0.05,
        costToMoveDownUsd: 400_000,
      }),
    ]);
    const receipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'USDC',
      inputAmount: 500,
      market,
      nowIso: MOCK_NOW,
    });
    const route = receipt.rankedRoutes[0]!;

    const plan = createSafeCashoutPlan({
      planId: 'plan-1',
      mode: 'real',
      route,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF,
      remainderReference: REM_REF,
      nowIso: MOCK_NOW,
    });

    expect(isRemainderUnlocked(plan)).toBe(false);
    expect(() => attestExchangeCreditReceived(plan, MOCK_NOW)).toThrow();

    const onchainDone = applyOnChainProbeResult(plan, {
      status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
      signature: '5FakeSig11111111111111111111111111111111111111111111111111111111111111111111111111111111',
      slot: 310_000_010,
      detail: 'Finalized on Solana.',
      checkedAt: MOCK_NOW,
    });
    expect(isRemainderUnlocked(onchainDone)).toBe(false);

    const attested = attestExchangeCreditReceived(onchainDone, '2026-12-07T03:02:00.000Z');
    expect(isRemainderUnlocked(attested)).toBe(true);

    // Completing remainder locks payment UI against duplicate sends
    const done = markRemainderCompleted(attested, '6RemSig11111', '2026-12-07T03:02:30.000Z');
    expect(isRemainderUnlocked(done)).toBe(false);
    expect(done.remainderCompletedAt).toBe('2026-12-07T03:02:30.000Z');

    // Changing deposit address IMMEDIATELY invalidates everything and forces fresh probe
    const reset = updateDepositAddressAndResetProbe(
      attested,
      DEPOSIT_ADDR_2,
      PROBE_REF_2,
      REM_REF_2,
      '2026-12-07T03:03:00.000Z',
    );
    expect(reset.probeStatus).toBe('PROBE_REQUIRED');
    expect(reset.probeSignature).toBeNull();
    expect(reset.creditAttestedAt).toBeNull();
    expect(isRemainderUnlocked(reset)).toBe(false);
  });

  it('preserves full 9-decimal precision for SOL Solana Pay URIs', () => {
    const solUri = buildSolanaPayUri({
      recipient: DEPOSIT_ADDR,
      asset: 'SOL',
      amount: '0.020000001',
      reference: PROBE_REF,
      label: 'TakeHome Test Deposit',
      message: 'SOL test deposit',
    });
    expect(solUri).toContain('amount=0.020000001');
    expect(solUri).not.toContain('spl-token=');
  });

  it('strictly verifies SPL probe tx instruction, ATA, metaErr===null, searchIncomplete, and rejects multi-account aggregation', () => {
    const expectedAtomic = toAtomicUnits(5, 6);

    const validTx: ParsedSolanaTxForVerification = {
      signature: '3ValidProbeSig11111111111111111111111111111111111111111111111111111111111111111111111',
      slot: 310_000_500,
      confirmationStatus: 'finalized',
      metaErr: null,
      accountKeys: [DEPOSIT_ADDR_2, DEST_ATA, PROBE_REF],
      preBalances: [1_000_000_000, 2_039_280, 0],
      postBalances: [999_995_000, 2_039_280, 0],
      preTokenBalances: [
        {
          accountIndex: 1,
          mint: CASHOUT_ASSETS.USDC.mint,
          owner: DEPOSIT_ADDR,
          uiTokenAmount: { amount: '1000000', decimals: 6 },
        },
      ],
      postTokenBalances: [
        {
          accountIndex: 1,
          mint: CASHOUT_ASSETS.USDC.mint,
          owner: DEPOSIT_ADDR,
          uiTokenAmount: { amount: '6000000', decimals: 6 },
        },
      ],
      parsedTransfers: [
        {
          kind: 'spl-transfer',
          destination: DEST_ATA,
          destinationOwner: DEPOSIT_ADDR,
          mint: CASHOUT_ASSETS.USDC.mint,
          amountAtomic: '5000000',
          readonlyReferenceKeys: [PROBE_REF],
        },
      ],
    };

    const ok = verifyProbeTransactions({
      candidates: [validTx],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
      expectedDestinationAta: DEST_ATA,
    });
    expect(ok.status).toBe('ONCHAIN_VERIFIED_AWAITING_CREDIT');

    // Incomplete RPC search MUST fail closed even if 1 visible match exists
    const incomplete = verifyProbeTransactions({
      candidates: [validTx],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
      expectedDestinationAta: DEST_ATA,
      searchIncomplete: true,
    });
    expect(incomplete.status).toBe('RPC_UNAVAILABLE');

    // Indeterminate metaErr (undefined) MUST fail closed
    const undefErr = verifyProbeTransactions({
      candidates: [{ ...validTx, metaErr: undefined }],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
    });
    expect(undefErr.status).toBe('MISMATCH');

    // Multiple token accounts for same owner MUST NOT be summed (keep valid instruction so balance guard is exercised!)
    const multiAccount = verifyProbeTransactions({
      candidates: [
        {
          ...validTx,
          accountKeys: [DEPOSIT_ADDR_2, DEST_ATA, PROBE_REF, 'OtherATA1111111111111111111111111111111111'],
          preTokenBalances: [
            { accountIndex: 1, mint: CASHOUT_ASSETS.USDC.mint, owner: DEPOSIT_ADDR, uiTokenAmount: { amount: '0', decimals: 6 } },
            { accountIndex: 3, mint: CASHOUT_ASSETS.USDC.mint, owner: DEPOSIT_ADDR, uiTokenAmount: { amount: '0', decimals: 6 } },
          ],
          postTokenBalances: [
            { accountIndex: 1, mint: CASHOUT_ASSETS.USDC.mint, owner: DEPOSIT_ADDR, uiTokenAmount: { amount: '3000000', decimals: 6 } },
            { accountIndex: 3, mint: CASHOUT_ASSETS.USDC.mint, owner: DEPOSIT_ADDR, uiTokenAmount: { amount: '2000000', decimals: 6 } },
          ],
        },
      ],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
    });
    expect(multiAccount.status).toBe('MISMATCH');
    expect(multiAccount.detail).toContain('multiple');

    // Missing parsed transfer instructions MUST fail closed (never fall back to balance-only!)
    const noInstr = verifyProbeTransactions({
      candidates: [{ ...validTx, parsedTransfers: [] }],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
      expectedDestinationAta: DEST_ATA,
    });
    expect(noInstr.status).toBe('MISMATCH');

    // Duplicate finalized matches -> AMBIGUOUS
    const ambiguous = verifyProbeTransactions({
      candidates: [validTx, { ...validTx, signature: '4SecondSig1111111111111111111111111111111111111111111111111111111111111111111111111' }],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
      expectedDestinationAta: DEST_ATA,
    });
    expect(ambiguous.status).toBe('AMBIGUOUS');
  });
});

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { store: Record<string, string> } {
  const store: Record<string, string> = { ...initial };
  return {
    store,
    getItem: (k: string) => (k in store ? store[k]! : null),
    setItem: (k: string, v: string) => {
      store[k] = v;
    },
  };
}

describe('TakeHome R4 regression suite — plan storage, quote matching, shared USD & fee parity', () => {
  const DEPOSIT_ADDR = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const PROBE_REF = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
  const REM_REF = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';

  it('rejects reusing a 3 SOL confirmed swap plan for a 1 SOL re-quote, while preserving unconfirmed real swap plans for the same 3 SOL amount', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'okex',
        exchangeName: 'OKX',
        coinId: 'usd-coin',
        base: 'USDC',
        target: 'EUR',
        last: 0.925,
        bidAskSpreadPct: 0.04,
        costToMoveDownUsd: 500_000,
      }),
    ]);
    const swap3Sol: JupiterSwapQuote = {
      inputAsset: 'SOL',
      outputAsset: 'USDC',
      inputMint: CASHOUT_ASSETS.SOL.mint,
      outputMint: CASHOUT_ASSETS.USDC.mint,
      inAmountAtomic: '3000000000',
      outAmountAtomic: '300000000',
      otherAmountThresholdAtomic: '298500000',
      priceImpactPct: 0.01,
      slippageBps: 50,
      contextSlot: 310_000_000,
      fetchedAt: MOCK_NOW,
      source: 'live-jupiter',
    };
    const receipt3Sol = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'SOL',
      inputAmount: 3,
      userRegion: 'EEA',
      market,
      swapQuotes: [swap3Sol],
      nowIso: MOCK_NOW,
    });
    const route = receipt3Sol.rankedRoutes[0]!;

    // Confirmed 3 SOL swap plan MUST NOT match a 1 SOL quote (prevents stale 299 USDC link!)
    const confirmed3SolPlan = createSafeCashoutPlan({
      planId: 'plan-3sol-confirmed',
      mode: 'real',
      route,
      inputAmount: 3,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 300,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF,
      remainderReference: REM_REF,
      nowIso: MOCK_NOW,
    });
    expect(doesPlanMatchQuote(confirmed3SolPlan, route, '3000000000', '300000000')).toBe(true);
    expect(doesPlanMatchQuote(confirmed3SolPlan, route, '1000000000', '100000000')).toBe(false);

    // Unconfirmed real swap plan with locked address MUST restore on reload for the SAME 3 SOL amount
    const pendingSwapPlan = createSafeCashoutPlan({
      planId: 'plan-3sol-pending',
      mode: 'real',
      route,
      inputAmount: 3,
      swapAmountConfirmedByUser: false,
      totalSellAmount: 300,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF,
      remainderReference: REM_REF,
      nowIso: MOCK_NOW,
    });
    expect(doesPlanMatchQuote(pendingSwapPlan, route, '3000000000', '300000000')).toBe(true);
    expect(doesPlanMatchQuote(pendingSwapPlan, route, '1000000000', '100000000')).toBe(false);
  });

  it('gives legacy v3 precedence over v2 and isolates corrupt legacy JSON without erasing other routes', () => {
    const market = makeMarket([
      makeTicker({ exchangeId: 'okex', exchangeName: 'OKX', target: 'EUR', last: 0.92 }),
      makeTicker({ exchangeId: 'kraken', exchangeName: 'Kraken', target: 'EUR', last: 0.919 }),
    ]);
    const receipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'USDC',
      inputAmount: 500,
      userRegion: 'EEA',
      market,
      nowIso: MOCK_NOW,
    });
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;
    const krakenRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'kraken')!;

    const basePlan = createSafeCashoutPlan({
      planId: 'plan-okx',
      mode: 'real',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF,
      remainderReference: REM_REF,
      nowIso: MOCK_NOW,
    });
    const unlockedPlan = attestExchangeCreditReceived(
      applyOnChainProbeResult(basePlan, {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'Sig111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
        slot: 310_000_001,
        detail: 'verified',
        checkedAt: MOCK_NOW,
      }),
      MOCK_NOW,
    );
    const completedV3 = markRemainderCompleted(unlockedPlan, null, MOCK_NOW);
    // Strip v3-only fields to simulate an older unlocked v2 record for the exact same route
    const legacyV2 = { ...unlockedPlan } as Record<string, unknown>;
    delete legacyV2.inputAmountAtomic;
    delete legacyV2.swapAmountConfirmedByUser;

    // Case 1: Both legacy v2 (unlocked) and legacy v3 (completed) exist -> completed v3 MUST win!
    const storage1 = createMemoryStorage({
      takehome_safe_cashout_plan_v2: JSON.stringify(legacyV2),
      takehome_safe_cashout_plan_v3: JSON.stringify(completedV3),
    });
    const loaded1 = loadPlansMapFromStorage(storage1);
    const restoredOkx = loaded1[buildPlanStorageKey(okxRoute.routeKey, '500000000')];
    expect(restoredOkx?.remainderCompletedAt).toBe(MOCK_NOW);

    // Case 2: Corrupt v2 JSON alongside valid current map -> saving another route MUST preserve OKX completed record!
    const krakenPlan = createSafeCashoutPlan({
      planId: 'plan-kraken',
      mode: 'real',
      route: krakenRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF,
      remainderReference: REM_REF,
      nowIso: MOCK_NOW,
    });
    const storage2 = createMemoryStorage({
      takehome_safe_cashout_plan_v2: '{not-valid-json',
      [STORAGE_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(okxRoute.routeKey, '500000000')]: completedV3,
      }),
    });
    savePlanToStorage(storage2, krakenPlan);
    const reloaded2 = loadPlansMapFromStorage(storage2);
    expect(reloaded2[buildPlanStorageKey(okxRoute.routeKey, '500000000')]?.remainderCompletedAt).toBe(MOCK_NOW);
    expect(reloaded2[buildPlanStorageKey(krakenRoute.routeKey, '500000000')]?.planId).toBe('plan-kraken');
  });

  it('uses shared simplePrices USD valuation for depth checks and exact unrounded network fee for Step 3 parity', () => {
    const simplePrices: MarketSnapshot['simplePrices'] = {
      'usd-coin': { usd: 1.02, eur: 0.925 },
      tether: { usd: 1.0, eur: 0.92 },
      solana: { usd: 180.0, eur: 165.6 },
    };
    // When ticker.convertedLastUsd is null, shared helper MUST use simplePrices ($1.02), catching 99 * 1.02 = $100.98 > $100 depth!
    const tickerNoUsd = makeTicker({
      exchangeId: 'okex',
      exchangeName: 'OKX',
      target: 'EUR',
      last: 0.925,
      convertedLastUsd: null,
      bidAskSpreadPct: 0.04,
      costToMoveDownUsd: 100,
    });
    const unitUsd = computeSellAssetUsdPrice(simplePrices, 'USDC', tickerNoUsd);
    expect(unitUsd).toBe(1.02);
    expect(99 * unitUsd!).toBeGreaterThan(100);

    // Step 3 recomputed net for 290 USDC MUST match evaluateCashoutRoutes(290 USDC) down to the exact cent!
    const deepMarket = makeMarket(
      [
        makeTicker({
          exchangeId: 'okex',
          exchangeName: 'OKX',
          target: 'EUR',
          last: 0.925,
          bidAskSpreadPct: 0.04,
          costToMoveDownUsd: 500_000,
        }),
      ],
      { simplePrices },
    );
    const direct290 = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'USDC',
      inputAmount: 290,
      userRegion: 'EEA',
      market: deepMarket,
      nowIso: MOCK_NOW,
    });
    const expectedNet = direct290.rankedRoutes[0]!.breakdown!.netTakeHomeLocal;
    const step3Net = computeIndicativeNetTakeHomeLocal({
      route: direct290.rankedRoutes[0]!,
      sellAmount: 290,
      simplePrices,
    });
    expect(step3Net).toBe(expectedNet);
  });

  it('never migrates legacy v2 swap plans into payable quotes (blocks 300 USDC vs 0.3 SOL atomic collision) and tolerates unavailable storage', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'okex',
        exchangeName: 'OKX',
        coinId: 'usd-coin',
        base: 'USDC',
        target: 'EUR',
        last: 0.925,
        bidAskSpreadPct: 0.04,
        costToMoveDownUsd: 500_000,
      }),
    ]);
    const swap3Sol: JupiterSwapQuote = {
      inputAsset: 'SOL',
      outputAsset: 'USDC',
      inputMint: CASHOUT_ASSETS.SOL.mint,
      outputMint: CASHOUT_ASSETS.USDC.mint,
      inAmountAtomic: '3000000000',
      outAmountAtomic: '300000000',
      otherAmountThresholdAtomic: '298500000',
      priceImpactPct: 0.01,
      slippageBps: 50,
      contextSlot: 310_000_000,
      fetchedAt: MOCK_NOW,
      source: 'live-jupiter',
    };
    const receipt3Sol = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'SOL',
      inputAmount: 3,
      userRegion: 'EEA',
      market,
      swapQuotes: [swap3Sol],
      nowIso: MOCK_NOW,
    });
    const swapRoute = receipt3Sol.rankedRoutes[0]!;
    const v3SwapUnlocked = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        {
          ...createSafeCashoutPlan({
            planId: 'plan-v2-swap',
            mode: 'real',
            route: swapRoute,
            inputAmount: 3,
            swapAmountConfirmedByUser: true,
            totalSellAmount: 300, // 300 USDC = 300000000 atomic (same string as 0.3 SOL in lamports!)
            depositAddress: DEPOSIT_ADDR,
            probeReference: PROBE_REF,
            remainderReference: REM_REF,
            nowIso: MOCK_NOW,
          }),
          swapCompleted: true,
        },
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'Sig111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_001,
          detail: 'verified',
          checkedAt: MOCK_NOW,
        },
      ),
      MOCK_NOW,
    );
    const legacyV2Swap = { ...v3SwapUnlocked } as Record<string, unknown>;
    delete legacyV2Swap.inputAmountAtomic;
    delete legacyV2Swap.swapAmountConfirmedByUser;

    // Simulate a tainted copy previously migrated into legacy v3 map by R5 (inputAmountAtomic === totalSellAmountAtomic)
    const taintedV3Copy = {
      ...v3SwapUnlocked,
      inputAmountAtomic: v3SwapUnlocked.totalSellAmountAtomic, // "300000000" colliding with 0.3 SOL!
    };

    // Even when an older tab later OVERWRITES takehome_safe_cashout_plan_v2 with a completely different plan,
    // the tainted legacy v3 map entry MUST STILL be rejected from active payable plans!
    const otherDirectV2 = {
      ...legacyV2Swap,
      planId: 'plan-other-overwritten-v2',
      routeKey: 'kraken_usdc_eur',
      offRampId: 'kraken_usdc_eur',
      inputAsset: 'USDC',
      sellAsset: 'USDC',
      requiresSwap: false,
      totalSellAmountAtomic: '500000000',
      totalSellAmount: 500,
      probeReference: 'OtherRef11111111111111111111111111111111111',
    };

    const storage = createMemoryStorage({
      takehome_safe_cashout_plan_v2: JSON.stringify(otherDirectV2),
      [LEGACY_V3_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '300000000')]: taintedV3Copy,
      }),
    });

    // MUST reject tainted legacy v3 map copy for 0.3 SOL (300000000 lamports) even after v2 key was overwritten!
    const activeMap = loadPlansMapFromStorage(storage);
    expect(activeMap[buildPlanStorageKey(swapRoute.routeKey, '300000000')]).toBeUndefined();
    expect(activeMap[buildPlanStorageKey('kraken_usdc_eur', '500000000')]?.planId).toBe('plan-other-overwritten-v2');

    // Historical tainted swap record MUST still be surfaced read-only
    const archived = loadLegacySwapPlanForRoute(storage, swapRoute.routeKey);
    expect(archived?.probeReference).toBe(PROBE_REF);
    expect(archived?.totalSellAmount).toBe(300);
    expect(archived?.swapCompleted).toBe(true);

    // When localStorage.setItem throws QuotaExceededError after marking completion, in-memory completed plan
    // MUST win over stale unlocked disk record on same-route re-quote (prevents double payment!)
    const completedInMemory = markRemainderCompleted(v3SwapUnlocked, null, '2026-12-07T03:05:00.000Z');
    const readOnlyQuotaStorage: StorageLike = {
      getItem: (k: string) =>
        k === STORAGE_MAP_KEY
          ? JSON.stringify({
              [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: v3SwapUnlocked,
            })
          : null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    savePlanToStorage(readOnlyQuotaStorage, completedInMemory); // fails silently on QuotaExceededError
    const diskStale = loadPlansMapFromStorage(readOnlyQuotaStorage)[
      buildPlanStorageKey(swapRoute.routeKey, '3000000000')
    ]!;
    expect(diskStale.remainderCompletedAt).toBeNull();
    const chosen = selectPreferredPlan(completedInMemory, diskStale);
    expect(chosen?.remainderCompletedAt).toBe('2026-12-07T03:05:00.000Z');
    expect(isRemainderUnlocked(chosen!)).toBe(false);

    // Unconfirmed walkthrough swap plan MUST preserve identity across live re-quotes on the same inputAmountAtomic
    const walkthroughPending = createSafeCashoutPlan({
      planId: 'plan-walkthrough-1sol',
      mode: 'simulated_walkthrough',
      route: swapRoute,
      inputAmount: 1,
      swapAmountConfirmedByUser: false,
      totalSellAmount: 120,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF,
      remainderReference: REM_REF,
      nowIso: MOCK_NOW,
    });
    expect(doesPlanMatchQuote(walkthroughPending, swapRoute, '1000000000', '95000000')).toBe(true);
    expect(doesPlanMatchQuote(walkthroughPending, swapRoute, '2000000000', '190000000')).toBe(false);

    // Unavailable storage (e.g. SecurityError returning null) MUST NOT throw
    expect(loadPlansMapFromStorage(null)).toEqual({});
    expect(loadLegacySwapPlanForRoute(null, swapRoute.routeKey)).toBeNull();
    expect(() => savePlanToStorage(null, v3SwapUnlocked)).not.toThrow();

    // R8 #1: Completed record written later to legacy v3 map by an older open tab MUST win over an older unlocked v4 copy
    const v3CompletedLater = markRemainderCompleted(v3SwapUnlocked, null, '2026-12-07T04:00:00.000Z');
    const raceStorage = createMemoryStorage({
      [LEGACY_V3_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: v3CompletedLater,
      }),
      [STORAGE_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: v3SwapUnlocked,
      }),
    });
    const mergedRace = loadPlansMapFromStorage(raceStorage);
    expect(mergedRace[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]?.remainderCompletedAt).toBe(
      '2026-12-07T04:00:00.000Z',
    );
    expect(isRemainderUnlocked(mergedRace[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]!)).toBe(false);

    // R8 #1b: Saving another route MUST write ONLY its own disjoint v5 slot key and NEVER clone untouched v3 routes!
    const v3OnlyStorage = createMemoryStorage({
      [LEGACY_V3_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: v3SwapUnlocked,
      }),
    });
    const otherV4Plan = createSafeCashoutPlan({
      planId: 'plan-other-v4',
      mode: 'real',
      route: swapRoute,
      inputAmount: 2,
      swapAmountConfirmedByUser: false,
      totalSellAmount: 200,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF,
      remainderReference: REM_REF,
      nowIso: MOCK_NOW,
    });
    savePlanToStorage(v3OnlyStorage, otherV4Plan);
    expect(v3OnlyStorage.store[buildDraftPlanSlotKey(swapRoute.routeKey, '3000000000', PROBE_REF)]).toBeUndefined();
    expect(
      v3OnlyStorage.store[buildDraftPlanSlotKey(swapRoute.routeKey, '2000000000', otherV4Plan.probeReference)],
    ).toBeDefined();
    expect(v3OnlyStorage.store[STORAGE_MAP_KEY]).toBeUndefined();

    // R8 #3: Quarantined suspicious swap record sitting ONLY in legacy single key `takehome_safe_cashout_plan_v3`
    // MUST be excluded from payable map AND surfaced read-only by loadLegacySwapPlanForRoute
    const singleV3Storage = createMemoryStorage({
      takehome_safe_cashout_plan_v3: JSON.stringify(taintedV3Copy),
    });
    expect(loadPlansMapFromStorage(singleV3Storage)[buildPlanStorageKey(swapRoute.routeKey, '300000000')]).toBeUndefined();
    expect(loadLegacySwapPlanForRoute(singleV3Storage, swapRoute.routeKey)?.probeReference).toBe(PROBE_REF);

    // R9 #1: Explicitly starting a NEW real plan (distinct planId & probeReference) after completing
    // an older walkthrough plan on the same route & amount MUST replace the completed walkthrough!
    const completedSim = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          {
            ...createSafeCashoutPlan({
              planId: 'plan-sim-old',
              mode: 'simulated_walkthrough',
              route: swapRoute,
              inputAmount: 3,
              swapAmountConfirmedByUser: true,
              totalSellAmount: 300,
              depositAddress: DEPOSIT_ADDR,
              probeReference: PROBE_REF,
              remainderReference: REM_REF,
              nowIso: '2026-12-07T03:00:00.000Z',
            }),
            swapCompleted: true,
          },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: 'SimSig111111111111111111111111111111111111111111111111111111111111111111111111111111111',
            slot: 310_000_002,
            detail: 'sim',
            checkedAt: '2026-12-07T03:00:01.000Z',
          },
        ),
        '2026-12-07T03:00:02.000Z',
      ),
      'SimRem',
      '2026-12-07T03:00:03.000Z',
    );
    const freshRealPlan = createSafeCashoutPlan({
      planId: 'plan-real-new',
      mode: 'real',
      route: swapRoute,
      inputAmount: 3,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 300,
      depositAddress: DEPOSIT_ADDR,
      probeReference: '6NcdQ5WtnrPoMLbP4kvpLYa4YARKHjNcwP8n8w6hM1xV',
      remainderReference: '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
      nowIso: '2026-12-07T03:01:00.000Z',
    });
    expect(selectPreferredPlan(freshRealPlan, completedSim)?.planId).toBe('plan-real-new');
    const simThenRealStorage = createMemoryStorage();
    savePlanToStorage(simThenRealStorage, completedSim);
    savePlanToStorage(simThenRealStorage, freshRealPlan);
    expect(
      loadPlansMapFromStorage(simThenRealStorage)[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]?.planId,
    ).toBe('plan-real-new');

    // R10 #1a (3-tier associativity): v3 single holds completed real flow A (T1), v3 map holds newer walkthrough B (T2),
    // and v4 map holds a stale unlocked copy of flow A (T3 > T2). Tombstones collected across all tiers MUST prevent
    // flow A from resurrecting as unlocked!
    const flowACompleted = markRemainderCompleted(v3SwapUnlocked, null, '2026-12-07T03:10:00.000Z');
    const flowBWalkthrough = createSafeCashoutPlan({
      planId: 'plan-flow-b-walkthrough',
      mode: 'simulated_walkthrough',
      route: swapRoute,
      inputAmount: 3,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 300,
      depositAddress: DEPOSIT_ADDR,
      probeReference: '5oNDL3swdJJF1g9DzJiZ4ynHXgszjAEpUkxVYejchzrY',
      remainderReference: '2q7pyhUdiLP3p4G3M6x7U1rY8yQ9a3K2nX4m7W8v5Z1b',
      nowIso: '2026-12-07T03:20:00.000Z',
    });
    const flowAUnlockedLater = {
      ...v3SwapUnlocked,
      updatedAt: '2026-12-07T03:30:00.000Z',
    };
    const threeTierStorage = createMemoryStorage({
      takehome_safe_cashout_plan_v3: JSON.stringify(flowACompleted),
      [LEGACY_V3_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: flowBWalkthrough,
      }),
      [STORAGE_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: flowAUnlockedLater,
      }),
    });
    const threeTierLoaded = loadPlansMapFromStorage(threeTierStorage)[
      buildPlanStorageKey(swapRoute.routeKey, '3000000000')
    ]!;
    expect(threeTierLoaded.remainderCompletedAt).toBe('2026-12-07T03:10:00.000Z');
    expect(isRemainderUnlocked(threeTierLoaded)).toBe(false);

    // R10 #1b (Cross-tab stale write): Tab 1 completes real flow A and then switches to walkthrough B
    // (overwriting the single route slot in v4), then stale Tab 2 attempts to save an unlocked copy of flow A
    // with a newer updatedAt. Tombstones MUST stamp flow A completed both in return value and on disk!
    const crossTabStorage = createMemoryStorage();
    savePlanToStorage(crossTabStorage, flowACompleted);
    savePlanToStorage(crossTabStorage, flowBWalkthrough);
    const savedStale = savePlanToStorage(crossTabStorage, flowAUnlockedLater);
    expect(savedStale.remainderCompletedAt).toBe('2026-12-07T03:10:00.000Z');
    expect(isRemainderUnlocked(savedStale)).toBe(false);
    const reloadedCrossTab = loadPlansMapFromStorage(crossTabStorage)[
      buildPlanStorageKey(swapRoute.routeKey, '3000000000')
    ]!;
    // Stale Tab 2 MUST NOT unlock flow A OR clobber Tab 1's newer active Walkthrough B; flow A stays completed in its immutable receipt!
    expect(reloadedCrossTab.probeReference).toBe(flowBWalkthrough.probeReference);
    expect(isRemainderUnlocked(reloadedCrossTab)).toBe(false);
    expect(loadCompletedPlanByRef(crossTabStorage, flowACompleted.probeReference)?.remainderCompletedAt).toBe(
      '2026-12-07T03:10:00.000Z',
    );

    // R11 #2 (Quota recovery + refusal to erase un-tombstoned v4 completion):
    // Step A: tombstone write fails due to quota while v4 write succeeds (only v4 holds completion).
    let failTombstoneWrites = true;
    const rawQuotaStore: Record<string, string> = {};
    const flakyQuotaStorage: StorageLike = {
      getItem: (k: string) => (k in rawQuotaStore ? rawQuotaStore[k]! : null),
      setItem: (k: string, v: string) => {
        if (
          failTombstoneWrites &&
          (k.startsWith('takehome_completed_flow_v1:') || k.startsWith('takehome_completed_plan_v1:'))
        ) {
          throw new Error('QuotaExceededError');
        }
        rawQuotaStore[k] = v;
      },
    };
    savePlanToStorage(flakyQuotaStorage, flowACompleted);
    expect(rawQuotaStore[`takehome_completed_flow_v1:${flowACompleted.probeReference}`]).toBeUndefined();
    expect(
      loadPlansMapFromStorage(flakyQuotaStorage)[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]
        ?.remainderCompletedAt,
    ).toBe('2026-12-07T03:10:00.000Z');

    // Step B: even while tombstone writes STILL fail, switching to Walkthrough B writes ONLY B's disjoint per-flow key
    // without touching A's disjoint per-flow key (`takehome_plan_v5:<slot>::<refA>`), so stale unlocked A STILL cannot re-unlock!
    savePlanToStorage(flakyQuotaStorage, flowBWalkthrough);
    expect(
      rawQuotaStore[buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', flowACompleted.probeReference)],
    ).toBeDefined();
    const staleDuringQuotaFailure = savePlanToStorage(flakyQuotaStorage, flowAUnlockedLater);
    expect(staleDuringQuotaFailure.remainderCompletedAt).toBe('2026-12-07T03:10:00.000Z');
    expect(isRemainderUnlocked(staleDuringQuotaFailure)).toBe(false);

    // Step C: once quota recovers, saving stale/completed A or switching flows flushes A's disjoint tombstone too!
    failTombstoneWrites = false;
    const staleAfterRecovery = savePlanToStorage(flakyQuotaStorage, flowAUnlockedLater);
    expect(staleAfterRecovery.remainderCompletedAt).toBe('2026-12-07T03:10:00.000Z');
    expect(isRemainderUnlocked(staleAfterRecovery)).toBe(false);

    // R11 #3 (Concurrent completions use disjoint per-flow keys -> zero lost updates across tabs):
    const concurrentStore = createMemoryStorage();
    const flowBUnlocked = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        {
          ...flowBWalkthrough,
          mode: 'real',
          swapCompleted: true,
        },
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'SigB11111111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_030,
          detail: 'verified',
          checkedAt: '2026-12-07T03:21:00.000Z',
        },
      ),
      '2026-12-07T03:22:00.000Z',
    );
    const flowBCompleted = markRemainderCompleted(flowBUnlocked, null, '2026-12-07T03:23:00.000Z');
    savePlanToStorage(concurrentStore, flowACompleted);
    savePlanToStorage(concurrentStore, flowBCompleted);
    expect(concurrentStore.store[`takehome_completed_flow_v1:${flowACompleted.probeReference}`]).toBe(
      '2026-12-07T03:10:00.000Z',
    );
    expect(concurrentStore.store[`takehome_completed_flow_v1:${flowBCompleted.probeReference}`]).toBe(
      '2026-12-07T03:23:00.000Z',
    );

    // R11 #4 (Legacy planId collision across distinct routes MUST NOT cross-complete another route):
    const collidingPlanId = 'plan-1700000000000-1';
    const okxLegacyCompleted = markRemainderCompleted(
      { ...v3SwapUnlocked, planId: collidingPlanId },
      null,
      '2026-12-07T03:40:00.000Z',
    );
    const krakenLegacyUnlocked = {
      ...flowBUnlocked,
      planId: collidingPlanId,
      routeKey: 'kraken_usdc_eur',
      offRampId: 'kraken_usdc_eur',
      exchangeName: 'Kraken',
      inputAsset: 'USDC' as const,
      sellAsset: 'USDC' as const,
      requiresSwap: false,
      inputAmountAtomic: '500000000',
      totalSellAmountAtomic: '500000000',
      totalSellAmount: 500,
    };
    const collisionStorage = createMemoryStorage();
    savePlanToStorage(collisionStorage, okxLegacyCompleted);
    const savedKraken = savePlanToStorage(collisionStorage, krakenLegacyUnlocked);
    expect(savedKraken.remainderCompletedAt).toBeNull();
    expect(isRemainderUnlocked(savedKraken)).toBe(true);
    expect(
      loadPlansMapFromStorage(collisionStorage)[buildPlanStorageKey('kraken_usdc_eur', '500000000')]
        ?.remainderCompletedAt,
    ).toBeNull();

    // R12 #1 (Disjoint per-slot v5 keys under tombstone quota failure):
    // Tab A completes route A while its tombstone hits quota (only route A's slot holds completion).
    // Tab B concurrently writes route B (even after reading storage before A completed).
    // Route B MUST NEVER touch or clobber route A's disjoint slot key!
    const disjointStore: Record<string, string> = {};
    const disjointQuotaStorage: StorageLike = {
      getItem: (k: string) => (k in disjointStore ? disjointStore[k]! : null),
      setItem: (k: string, v: string) => {
        if (k === `takehome_completed_flow_v1:${flowACompleted.probeReference}`) {
          throw new Error('QuotaExceededError');
        }
        disjointStore[k] = v;
      },
      get length() {
        return Object.keys(disjointStore).length;
      },
      key: (i: number) => Object.keys(disjointStore)[i] ?? null,
    };
    // Both routes start unlocked
    savePlanToStorage(disjointQuotaStorage, v3SwapUnlocked);
    savePlanToStorage(disjointQuotaStorage, krakenLegacyUnlocked);
    // Tab A completes route A (tombstone fails quota, v5 slot succeeds)
    savePlanToStorage(disjointQuotaStorage, flowACompleted);
    expect(disjointStore[`takehome_completed_flow_v1:${flowACompleted.probeReference}`]).toBeUndefined();
    // Tab B writes route B concurrently
    savePlanToStorage(disjointQuotaStorage, markRemainderCompleted(krakenLegacyUnlocked, null, '2026-12-07T03:45:00.000Z'));
    // Route A MUST remain strictly completed!
    const reloadedRouteA = loadPlanForSlot(disjointQuotaStorage, swapRoute.routeKey, '3000000000');
    expect(reloadedRouteA?.remainderCompletedAt).toBe('2026-12-07T03:10:00.000Z');
    expect(isRemainderUnlocked(reloadedRouteA!)).toBe(false);

    // R13 #1 (Independent immutable completion receipt survives same-slot stale overwrites when 24B tombstone hits quota):
    const receiptStore: Record<string, string> = {};
    const receiptOnlyQuotaStorage: StorageLike = {
      getItem: (k: string) => (k in receiptStore ? receiptStore[k]! : null),
      setItem: (k: string, v: string) => {
        if (k === `takehome_completed_flow_v1:${flowACompleted.probeReference}`) {
          throw new Error('QuotaExceededError');
        }
        receiptStore[k] = v;
      },
      get length() {
        return Object.keys(receiptStore).length;
      },
      key: (i: number) => Object.keys(receiptStore)[i] ?? null,
    };
    savePlanToStorage(receiptOnlyQuotaStorage, flowACompleted);
    // Simulate an interleaved stale Tab 2 directly overwriting the mutable v5 slot with unlocked flow A
    receiptStore[buildPlanSlotItemKey(swapRoute.routeKey, '3000000000')] = JSON.stringify(flowAUnlockedLater);
    const recoveredFromReceipt = loadPlanForSlot(receiptOnlyQuotaStorage, swapRoute.routeKey, '3000000000');
    expect(recoveredFromReceipt?.remainderCompletedAt).toBe('2026-12-07T03:10:00.000Z');
    expect(isRemainderUnlocked(recoveredFromReceipt!)).toBe(false);

    // R13 #2 (Atomic proof tuple + earliest creditAttestedAt preserved when stale Step 2 RPC_UNAVAILABLE snapshot merges):
    const auditStorage = createMemoryStorage();
    const auditBase = createSafeCashoutPlan({
      planId: 'plan-audit-tuple',
      mode: 'real',
      route: swapRoute,
      inputAmount: 3,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 300,
      depositAddress: DEPOSIT_ADDR,
      probeReference: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
      remainderReference: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
      nowIso: '2026-12-07T11:50:00.000Z',
    });
    const auditCompleted = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          { ...auditBase, swapCompleted: true },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: 'SigAuditTuple1111111111111111111111111111111111111111111111111111111111111111111111111',
            slot: 310_000_077,
            detail: 'Verified on Solana mainnet.',
            checkedAt: '2026-12-07T11:50:01.000Z',
          },
        ),
        '2026-12-07T11:50:02.000Z',
      ),
      null,
      '2026-12-07T11:50:03.000Z',
    );
    savePlanToStorage(auditStorage, auditCompleted);
    const staleRpcUnavailable = applyOnChainProbeResult(
      { ...auditBase, swapCompleted: true },
      {
        status: 'RPC_UNAVAILABLE',
        signature: null,
        slot: null,
        detail: 'Temporary RPC timeout.',
        checkedAt: '2026-12-07T11:50:04.000Z',
      },
    );
    const mergedAudit = savePlanToStorage(auditStorage, staleRpcUnavailable);
    expect(mergedAudit.creditAttestedAt).toBe('2026-12-07T11:50:02.000Z');
    expect(mergedAudit.remainderCompletedAt).toBe('2026-12-07T11:50:03.000Z');
    expect(mergedAudit.probeSignature).toBe(auditCompleted.probeSignature);
    expect(mergedAudit.probeSlot).toBe(310_000_077);
    expect(mergedAudit.probeCheckedAt).toBe('2026-12-07T11:50:01.000Z');

    // R13 #3 (Strict single-slot isolation: savePlanToStorage(B) and loadPlanForSlot(B) NEVER touch route A or shared index):
    const isoRaw: Record<string, string> = {};
    const readLog: string[] = [];
    const writeLog: string[] = [];
    let keyEnumCalls = 0;
    const isoStorage: StorageLike = {
      getItem: (k: string) => {
        readLog.push(k);
        return k in isoRaw ? isoRaw[k]! : null;
      },
      setItem: (k: string, v: string) => {
        writeLog.push(k);
        isoRaw[k] = v;
      },
      get length() {
        return Object.keys(isoRaw).length;
      },
      key: (i: number) => {
        keyEnumCalls += 1;
        return Object.keys(isoRaw)[i] ?? null;
      },
    };
    savePlanToStorage(isoStorage, flowACompleted);
    readLog.length = 0;
    writeLog.length = 0;
    keyEnumCalls = 0;

    const routeASlotKey = buildPlanSlotItemKey(swapRoute.routeKey, '3000000000');
    const routeAFlowKey = `takehome_completed_flow_v1:${flowACompleted.probeReference}`;
    savePlanToStorage(isoStorage, krakenLegacyUnlocked);
    loadPlanForSlot(isoStorage, 'kraken_usdc_eur', '500000000');

    expect(keyEnumCalls).toBe(0);
    expect(readLog).not.toContain(routeASlotKey);
    // R39: `getLegacyR33AmbItemKeysForRef` audits non-null presence of all tracked keys (including `routeAFlowKey`)
    // so equal-length `delete(completed_flow_v1:A) + set(fact_amb_item_v1:B)` cannot bypass `AMBIGUOUS` lock on B;
    // Route A remains strictly read-only (`writeLog` untouched, `keyEnumCalls === 0`, `routeASlotKey` untouched).
    expect(isoRaw[routeAFlowKey]).toBe('2026-12-07T03:10:00.000Z');
    expect(writeLog).not.toContain(routeASlotKey);
    expect(writeLog).not.toContain(routeAFlowKey);
    expect(writeLog).not.toContain('takehome_plan_v5_index');

    // R14 #1: Uncompleted stale tab write interleaved AFTER reading receipt MUST NEVER overwrite or degrade
    // `takehome_completed_plan_v1:<ref>`'s probeSignature, probeSlot, creditAttestedAt, or remainderSentSignature!
    const r14ReceiptRaw: Record<string, string> = {};
    const auditWithRemSig = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          { ...auditBase, swapCompleted: true },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: 'SigAuditFull11111111111111111111111111111111111111111111111111111111111111111111111111',
            slot: 310_000_088,
            detail: 'Finalized single match.',
            checkedAt: '2026-12-07T11:50:01.000Z',
          },
        ),
        '2026-12-07T11:50:02.000Z',
      ),
      'RemSigFull111111111111111111111111111111111111111111111111111111111111111111111111111',
      '2026-12-07T11:50:03.000Z',
    );
    let injectedFullReceipt = false;
    const interleavedReceiptStorage: StorageLike = {
      getItem: (k: string) => {
        const val = k in r14ReceiptRaw ? r14ReceiptRaw[k]! : null;
        if (!injectedFullReceipt && k === `takehome_completed_plan_v1:${auditBase.probeReference}`) {
          injectedFullReceipt = true;
          // Another tab writes the full completed receipt right after stale tab read null
          r14ReceiptRaw[`takehome_completed_plan_v1:${auditBase.probeReference}`] = JSON.stringify(auditWithRemSig);
        }
        return val;
      },
      setItem: (k: string, v: string) => {
        if (k.startsWith('takehome_completed_flow_v1:')) {
          throw new Error('QuotaExceededError');
        }
        r14ReceiptRaw[k] = v;
      },
    };
    savePlanToStorage(interleavedReceiptStorage, staleRpcUnavailable);
    const preservedReceipt = loadCompletedPlanByRef(interleavedReceiptStorage, auditBase.probeReference)!;
    expect(preservedReceipt.probeSignature).toBe(auditWithRemSig.probeSignature);
    expect(preservedReceipt.probeSlot).toBe(310_000_088);
    expect(preservedReceipt.probeCheckedAt).toBe('2026-12-07T11:50:01.000Z');
    expect(preservedReceipt.creditAttestedAt).toBe('2026-12-07T11:50:02.000Z');
    expect(preservedReceipt.remainderSentSignature).toBe(auditWithRemSig.remainderSentSignature);

    // Even if a stale tab saves an already-stamped (synthesized) completed snapshot lacking probeSignature,
    // it MUST NEVER write to or overwrite `takehome_completed_plan_v1:<ref>`!
    const synthesizedDegradedCompleted = {
      ...staleRpcUnavailable,
      probeStatus: 'CREDIT_USER_ATTESTED' as const,
      creditAttestedAt: '2026-12-07T11:50:03.000Z',
      remainderCompletedAt: '2026-12-07T11:50:03.000Z',
    };
    savePlanToStorage(interleavedReceiptStorage, synthesizedDegradedCompleted);
    const stillIntactReceipt = loadCompletedPlanByRef(interleavedReceiptStorage, auditBase.probeReference)!;
    expect(stillIntactReceipt.probeSignature).toBe(auditWithRemSig.probeSignature);
    expect(stillIntactReceipt.probeSlot).toBe(310_000_088);
    expect(stillIntactReceipt.probeCheckedAt).toBe('2026-12-07T11:50:01.000Z');
    expect(stillIntactReceipt.creditAttestedAt).toBe('2026-12-07T11:50:02.000Z');
    expect(stillIntactReceipt.remainderSentSignature).toBe(auditWithRemSig.remainderSentSignature);

    // R14 #2: Newer v4 flow B masking legacy unscoped v5 completed A while independent completion keys fail quota
    // MUST NOT erase A's completion record!
    const maskRaw: Record<string, string> = {
      [STORAGE_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: flowBWalkthrough,
      }),
      [buildPlanSlotItemKey(swapRoute.routeKey, '3000000000')]: JSON.stringify(flowACompleted),
    };
    const maskQuotaStorage: StorageLike = {
      getItem: (k: string) => (k in maskRaw ? maskRaw[k]! : null),
      setItem: (k: string, v: string) => {
        if (k.startsWith('takehome_completed_flow_v1:') || k.startsWith('takehome_completed_plan_v1:')) {
          throw new Error('QuotaExceededError');
        }
        maskRaw[k] = v;
      },
    };
    savePlanToStorage(maskQuotaStorage, flowBWalkthrough);
    expect(
      getCompletedFlowTimestamp(maskQuotaStorage, flowACompleted.probeReference, undefined, {
        routeKey: swapRoute.routeKey,
        inputAmountAtomic: '3000000000',
      }),
    ).toBe('2026-12-07T03:10:00.000Z');

    // R14 #3 (Fail-closed): Newer AMBIGUOUS probe result on an uncompleted flow MUST override older
    // ONCHAIN_VERIFIED_AWAITING_CREDIT and clear probeSignature so remainder CANNOT be unlocked!
    const ambStorage = createMemoryStorage();
    const verifiedOnce = applyOnChainProbeResult(
      { ...auditBase, swapCompleted: true },
      {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'SigOnce11111111111111111111111111111111111111111111111111111111111111111111111111111',
        slot: 310_000_011,
        detail: 'Single match',
        checkedAt: '2026-12-07T11:51:00.000Z',
      },
    );
    savePlanToStorage(ambStorage, verifiedOnce);
    const ambiguousLater = applyOnChainProbeResult(verifiedOnce, {
      status: 'AMBIGUOUS',
      signature: null,
      slot: null,
      detail: '2 duplicate transfers matched reference — locked fail-closed.',
      checkedAt: '2026-12-07T11:52:00.000Z',
    });
    expect(ambiguousLater.probeSignature).toBeNull();
    savePlanToStorage(ambStorage, ambiguousLater);
    const reloadedAmb = loadPlanForSlot(ambStorage, swapRoute.routeKey, '3000000000')!;
    expect(reloadedAmb.probeStatus).toBe('AMBIGUOUS');
    expect(reloadedAmb.probeSignature).toBeNull();
    expect(() => attestExchangeCreditReceived(reloadedAmb, '2026-12-07T11:53:00.000Z')).toThrow();

    // R14 #4 & #5: Transient RPC_UNAVAILABLE after verification never overwrites verified probeCheckedAt/probeDetail;
    // and earlier 11:04 tombstone + 11:08 completed snapshot converge to 11:04 across ALL read entry points!
    const keptVerified = applyOnChainProbeResult(verifiedOnce, {
      status: 'RPC_UNAVAILABLE',
      signature: null,
      slot: null,
      detail: 'RPC timeout',
      checkedAt: '2026-12-07T11:55:00.000Z',
    });
    expect(keptVerified.probeStatus).toBe('ONCHAIN_VERIFIED_AWAITING_CREDIT');
    expect(keptVerified.probeCheckedAt).toBe('2026-12-07T11:51:00.000Z');
    expect(keptVerified.probeDetail).toBe('Single match');

    const tsConsistencyStorage = createMemoryStorage({
      [`takehome_completed_flow_v1:${auditBase.probeReference}`]: '2026-12-07T11:04:00.000Z',
    });
    const completedAt1108 = markRemainderCompleted(
      attestExchangeCreditReceived(verifiedOnce, '2026-12-07T11:07:00.000Z'),
      null,
      '2026-12-07T11:08:00.000Z',
    );
    savePlanToStorage(tsConsistencyStorage, completedAt1108);
    expect(getCompletedFlowTimestamp(tsConsistencyStorage, auditBase.probeReference)).toBe(
      '2026-12-07T11:04:00.000Z',
    );
    expect(loadCompletedPlanByRef(tsConsistencyStorage, auditBase.probeReference)?.remainderCompletedAt).toBe(
      '2026-12-07T11:04:00.000Z',
    );
    expect(loadPlanForSlot(tsConsistencyStorage, swapRoute.routeKey, '3000000000')?.remainderCompletedAt).toBe(
      '2026-12-07T11:04:00.000Z',
    );
    // R15 #6b: Real recorded creditAttestedAt (11:07) MUST NOT be overwritten by an earlier bare tombstone (11:04)!
    expect(loadPlanForSlot(tsConsistencyStorage, swapRoute.routeKey, '3000000000')?.creditAttestedAt).toBe(
      '2026-12-07T11:07:00.000Z',
    );

    // R14 #6 (Direct safeParse spy): loadLegacySwapPlanForRoute filters LEGACY_V3_MAP_KEY by routeKey prefix BEFORE schema parsing
    const v3PrefixStorage = createMemoryStorage({
      [LEGACY_V3_MAP_KEY]: JSON.stringify({
        'unrelated_route_1::300000000': taintedV3Copy,
        'unrelated_route_2::300000000': taintedV3Copy,
        [`${swapRoute.routeKey}::300000000`]: taintedV3Copy,
      }),
    });
    const safeParseSpy = vi.spyOn(savedPlanV3Schema, 'safeParse');
    try {
      const foundLegacy = loadLegacySwapPlanForRoute(v3PrefixStorage, swapRoute.routeKey);
      expect(foundLegacy?.probeReference).toBe(PROBE_REF);
      // 0 legacy v3 single key + ONLY 1 matching entry in LEGACY_V3_MAP_KEY (2 unrelated routes skipped!)
      expect(safeParseSpy).toHaveBeenCalledTimes(1);
    } finally {
      safeParseSpy.mockRestore();
    }

    // R15 #1: Two completed snapshots WITH probeSignature interleaving on `takehome_completed_plan_v1:<ref>`
    // MUST preserve `remainderSentSignature` and earlier `probeCheckedAt` via disjoint single-fact atomic keys;
    // AND a `probeAmountAtomic === null` real-mode snapshot lacking probeSignature MUST NOT write a full receipt!
    const r15InterleaveRaw: Record<string, string> = {};
    const snapWithoutRemSig = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          { ...auditBase, swapCompleted: true },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: auditWithRemSig.probeSignature,
            slot: 310_000_088,
            detail: 'Later check',
            checkedAt: '2026-12-07T11:50:05.000Z',
          },
        ),
        '2026-12-07T11:50:06.000Z',
      ),
      null,
      '2026-12-07T11:50:07.000Z',
    );
    let injectedRichCompleted = false;
    const twoCompletedInterleaveStorage: StorageLike = {
      getItem: (k: string) => {
        const val = k in r15InterleaveRaw ? r15InterleaveRaw[k]! : null;
        if (!injectedRichCompleted && k === `takehome_completed_plan_v1:${auditBase.probeReference}`) {
          injectedRichCompleted = true;
          savePlanToStorage(
            {
              getItem: (ik) => (ik in r15InterleaveRaw ? r15InterleaveRaw[ik]! : null),
              setItem: (ik, iv) => {
                r15InterleaveRaw[ik] = iv;
              },
            },
            auditWithRemSig,
          );
        }
        return val;
      },
      setItem: (k: string, v: string) => {
        r15InterleaveRaw[k] = v;
      },
    };
    savePlanToStorage(twoCompletedInterleaveStorage, snapWithoutRemSig);
    const rehydratedAfterDualCompleted = loadCompletedPlanByRef(
      twoCompletedInterleaveStorage,
      auditBase.probeReference,
    )!;
    expect(rehydratedAfterDualCompleted.remainderSentSignature).toBe(auditWithRemSig.remainderSentSignature);
    expect(rehydratedAfterDualCompleted.probeCheckedAt).toBe('2026-12-07T11:50:01.000Z');
    expect(rehydratedAfterDualCompleted.creditAttestedAt).toBe('2026-12-07T11:50:02.000Z');

    const nullProbeAmtStorage = createMemoryStorage();
    const prooflessNullProbeAmtReal: SafeCashoutPlan = {
      ...auditBase,
      mode: 'real',
      probeAmountAtomic: null,
      probeAmount: null,
      remainderAmountAtomic: null,
      remainderAmount: null,
      probeStatus: 'CREDIT_USER_ATTESTED',
      probeSignature: null,
      creditAttestedAt: '2026-12-07T11:50:03.000Z',
      remainderCompletedAt: '2026-12-07T11:50:03.000Z',
    };
    savePlanToStorage(nullProbeAmtStorage, prooflessNullProbeAmtReal);
    expect(nullProbeAmtStorage.store[`takehome_completed_plan_v1:${auditBase.probeReference}`]).toBeUndefined();

    // R15 #2: Uncompleted write interleaved AFTER last read when global completion keys fail quota
    // MUST NEVER overwrite the sole completed record (disjoint `takehome_done_plan_v6:` vs `takehome_draft_v6:`)!
    const r15DisjointRaw: Record<string, string> = {};
    let injectedDoneAfterDraftRead = false;
    const sameFlowQuotaRaceStorage: StorageLike = {
      getItem: (k: string) => {
        const val = k in r15DisjointRaw ? r15DisjointRaw[k]! : null;
        if (
          !injectedDoneAfterDraftRead &&
          k === buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', flowACompleted.probeReference)
        ) {
          injectedDoneAfterDraftRead = true;
          // Tab 1 completes flow A after Tab 2 already checked doneKey, while global completion keys hit quota
          r15DisjointRaw[buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', flowACompleted.probeReference)] =
            JSON.stringify(flowACompleted);
        }
        return val;
      },
      setItem: (k: string, v: string) => {
        if (k.startsWith('takehome_completed_flow_v1:') || k.startsWith('takehome_completed_plan_v1:')) {
          throw new Error('QuotaExceededError');
        }
        r15DisjointRaw[k] = v;
      },
    };
    savePlanToStorage(sameFlowQuotaRaceStorage, flowAUnlockedLater);
    const reloadedAfterSameFlowRace = loadPlanForSlot(sameFlowQuotaRaceStorage, swapRoute.routeKey, '3000000000')!;
    expect(reloadedAfterSameFlowRace.remainderCompletedAt).toBe('2026-12-07T03:10:00.000Z');
    expect(isRemainderUnlocked(reloadedAfterSameFlowRace)).toBe(false);

    // R15 #3: Stale tab attesting credit with a newer updatedAt AFTER another tab saved AMBIGUOUS
    // MUST stay locked fail-closed as AMBIGUOUS!
    const crossTabAmbStorage = createMemoryStorage();
    savePlanToStorage(crossTabAmbStorage, verifiedOnce);
    savePlanToStorage(crossTabAmbStorage, ambiguousLater);
    const staleTabAttested = attestExchangeCreditReceived(verifiedOnce, '2026-12-07T11:59:00.000Z');
    const savedStaleAttested = savePlanToStorage(crossTabAmbStorage, staleTabAttested);
    expect(savedStaleAttested.probeStatus).toBe('AMBIGUOUS');
    expect(isRemainderUnlocked(savedStaleAttested)).toBe(false);
    const reloadedCrossTabAmb = loadPlanForSlot(crossTabAmbStorage, swapRoute.routeKey, '3000000000')!;
    expect(reloadedCrossTabAmb.probeStatus).toBe('AMBIGUOUS');
    expect(isRemainderUnlocked(reloadedCrossTabAmb)).toBe(false);

    // R15 #4: When flow B's plan record fails quota, `activeRefKey` MUST NOT switch to B (must keep returning A, not null!)
    const ptrGuardRaw: Record<string, string> = {};
    let blockFlowBDraft = false;
    const ptrGuardStorage: StorageLike = {
      getItem: (k: string) => (k in ptrGuardRaw ? ptrGuardRaw[k]! : null),
      setItem: (k: string, v: string) => {
        if (blockFlowBDraft && k.includes(flowBWalkthrough.probeReference) && !k.startsWith('takehome_active_ref_v1:')) {
          throw new Error('QuotaExceededError');
        }
        ptrGuardRaw[k] = v;
      },
    };
    savePlanToStorage(ptrGuardStorage, v3SwapUnlocked);
    blockFlowBDraft = true;
    savePlanToStorage(ptrGuardStorage, flowBWalkthrough);
    const loadedAfterFailedB = loadPlanForSlot(ptrGuardStorage, swapRoute.routeKey, '3000000000');
    expect(loadedAfterFailedB).not.toBeNull();
    expect(loadedAfterFailedB?.probeReference).toBe(v3SwapUnlocked.probeReference);

    // R15 #5: Legacy `RPC_UNAVAILABLE` snapshot carrying a leftover `probeSignature` MUST NOT be promoted into
    // a verified receipt (`takehome_completed_plan_v1:<ref>`) when stamped by a bare tombstone!
    const legacyDirtyRpcStorage = createMemoryStorage({
      [`takehome_completed_flow_v1:${auditBase.probeReference}`]: '2026-12-07T11:56:00.000Z',
    });
    const legacyDirtyRpcPlan: SafeCashoutPlan = {
      ...verifiedOnce,
      probeStatus: 'RPC_UNAVAILABLE',
      probeCheckedAt: '2026-12-07T11:55:00.000Z',
      probeDetail: 'Legacy RPC failure carrying old signature',
    };
    const stampedDirty = applyCompletedTombstone(legacyDirtyRpcPlan, {}, legacyDirtyRpcStorage)!;
    expect(stampedDirty.probeSignature).toBeNull();
    savePlanToStorage(legacyDirtyRpcStorage, stampedDirty);
    expect(legacyDirtyRpcStorage.store[`takehome_completed_plan_v1:${auditBase.probeReference}`]).toBeUndefined();

    // R15 #6a: When global receipt has `03:03` and per-flow done slot has `03:02`, ALL FOUR read entry points
    // (`getCompletedFlowTimestamp`, `loadCompletedPlanByRef`, `applyCompletedTombstone`, `loadPlanForSlot`)
    // MUST return `03:02`!
    const fourEntryStorage = createMemoryStorage({
      [`takehome_completed_plan_v1:${auditBase.probeReference}`]: JSON.stringify({
        ...auditWithRemSig,
        remainderCompletedAt: '2026-12-07T03:03:00.000Z',
      }),
      [buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', auditBase.probeReference)]: JSON.stringify({
        ...auditWithRemSig,
        remainderCompletedAt: '2026-12-07T03:02:00.000Z',
      }),
      [`takehome_active_ref_v1:${buildPlanStorageKey(swapRoute.routeKey, '3000000000')}`]: auditBase.probeReference,
    });
    expect(getCompletedFlowTimestamp(fourEntryStorage, auditBase.probeReference)).toBe('2026-12-07T03:02:00.000Z');
    expect(loadCompletedPlanByRef(fourEntryStorage, auditBase.probeReference)?.remainderCompletedAt).toBe(
      '2026-12-07T03:02:00.000Z',
    );
    expect(applyCompletedTombstone(auditBase, {}, fourEntryStorage)?.remainderCompletedAt).toBe(
      '2026-12-07T03:02:00.000Z',
    );
    expect(loadPlanForSlot(fourEntryStorage, swapRoute.routeKey, '3000000000')?.remainderCompletedAt).toBe(
      '2026-12-07T03:02:00.000Z',
    );

    // R16 High #1: Even if a concurrent worker overwrites primary `takehome_fact_proof_v1:<ref>`, global receipt,
    // AND `done_plan_v6` with a later `probeCheckedAt` (11:05), time-sharded proof subkeys MUST preserve 11:01!
    const shardRaw: Record<string, string> = {};
    const shardStorage = createMemoryStorage(shardRaw);
    const done1101 = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          { ...auditBase, swapCompleted: true },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: auditWithRemSig.probeSignature,
            slot: 310_000_088,
            detail: 'Early check 11:01',
            checkedAt: '2026-12-07T11:01:00.000Z',
          },
        ),
        '2026-12-07T11:02:00.000Z',
      ),
      auditWithRemSig.remainderSentSignature,
      '2026-12-07T11:03:00.000Z',
    );
    const done1105 = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          { ...auditBase, swapCompleted: true },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: auditWithRemSig.probeSignature,
            slot: 310_000_088,
            detail: 'Late check 11:05',
            checkedAt: '2026-12-07T11:05:00.000Z',
          },
        ),
        '2026-12-07T11:06:00.000Z',
      ),
      null,
      '2026-12-07T11:07:00.000Z',
    );
    savePlanToStorage(shardStorage, done1101);
    // Simulate Worker 2 clobbering the primary fact key, global receipt, and done slot key directly after reading stale null
    shardStorage.store[`takehome_fact_proof_v1:${auditBase.probeReference}`] = JSON.stringify({
      probeSignature: done1105.probeSignature,
      probeSlot: done1105.probeSlot,
      probeCheckedAt: '2026-12-07T11:05:00.000Z',
      probeDetail: 'Late check 11:05',
    });
    shardStorage.store[`takehome_completed_plan_v1:${auditBase.probeReference}`] = JSON.stringify(done1105);
    shardStorage.store[buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', auditBase.probeReference)] =
      JSON.stringify(done1105);
    const recoveredShard = loadCompletedPlanByRef(shardStorage, auditBase.probeReference)!;
    expect(recoveredShard.probeCheckedAt).toBe('2026-12-07T11:01:00.000Z');
    expect(recoveredShard.creditAttestedAt).toBe('2026-12-07T11:02:00.000Z');
    expect(recoveredShard.remainderCompletedAt).toBe('2026-12-07T11:03:00.000Z');
    expect(recoveredShard.remainderSentSignature).toBe(auditWithRemSig.remainderSentSignature);

    // R16 Medium #1: Saving a bare-tombstone-stamped unverified snapshot (`11:04`) MUST NOT persist `11:04` as a
    // real attestation fact; later saving a real verified attestation (`11:07`) MUST yield `creditAttestedAt === 11:07`!
    const bareThenRealStorage = createMemoryStorage({
      [`takehome_completed_flow_v1:${auditBase.probeReference}`]: '2026-12-07T11:04:00.000Z',
    });
    const stampedUnverified = applyCompletedTombstone(auditBase, {}, bareThenRealStorage)!;
    savePlanToStorage(bareThenRealStorage, stampedUnverified);
    savePlanToStorage(bareThenRealStorage, completedAt1108);
    expect(loadCompletedPlanByRef(bareThenRealStorage, auditBase.probeReference)?.creditAttestedAt).toBe(
      '2026-12-07T11:07:00.000Z',
    );

    // R16 Medium #2: Saving `11:10` first, then applying & saving an incoming completed snapshot with `11:08`
    // MUST return AND persist `11:08`!
    const lateThenEarlyStorage = createMemoryStorage();
    const completedAt1110 = { ...completedAt1108, remainderCompletedAt: '2026-12-07T11:10:00.000Z' };
    savePlanToStorage(lateThenEarlyStorage, completedAt1110);
    const applied1108 = applyCompletedTombstone(completedAt1108, {}, lateThenEarlyStorage)!;
    expect(applied1108.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
    const saved1108 = savePlanToStorage(lateThenEarlyStorage, applied1108);
    expect(saved1108.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
    expect(loadCompletedPlanByRef(lateThenEarlyStorage, auditBase.probeReference)?.remainderCompletedAt).toBe(
      '2026-12-07T11:08:00.000Z',
    );

    // R16 Medium #3: When BOTH global completion keys hit quota so ONLY `done_plan_v6` exists on disk,
    // ref-only `getCompletedFlowTimestamp` and `loadCompletedPlanByRef` (without `hintSlot`) MUST STILL return `11:08`!
    const doneOnlyRaw: Record<string, string> = {};
    const doneOnlyQuotaStorage: StorageLike = {
      getItem: (k: string) => (k in doneOnlyRaw ? doneOnlyRaw[k]! : null),
      setItem: (k: string, v: string) => {
        if (
          k.startsWith('takehome_completed_flow_v1:') ||
          k.startsWith('takehome_completed_plan_v1:') ||
          k.startsWith('takehome_fact_done_ts_v1:')
        ) {
          throw new Error('QuotaExceededError');
        }
        doneOnlyRaw[k] = v;
      },
    };
    savePlanToStorage(doneOnlyQuotaStorage, completedAt1108);
    expect(getCompletedFlowTimestamp(doneOnlyQuotaStorage, auditBase.probeReference)).toBe('2026-12-07T11:08:00.000Z');
    expect(loadCompletedPlanByRef(doneOnlyQuotaStorage, auditBase.probeReference)?.remainderCompletedAt).toBe(
      '2026-12-07T11:08:00.000Z',
    );

    // R16 Medium #4: Flow A completes at `11:08`, Flow B starts at `11:20`, then stale tab submits uncompleted draft
    // of Flow A with `updatedAt: 11:30` -> active slot on reload MUST stay Flow B (not revert to completed Flow A)!
    const pointerStealStorage = createMemoryStorage();
    savePlanToStorage(pointerStealStorage, { ...completedAt1108, updatedAt: '2026-12-07T11:08:00.000Z' });
    savePlanToStorage(pointerStealStorage, { ...flowBWalkthrough, updatedAt: '2026-12-07T11:20:00.000Z' });
    savePlanToStorage(pointerStealStorage, { ...auditBase, updatedAt: '2026-12-07T11:30:00.000Z' });
    expect(loadPlanForSlot(pointerStealStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowBWalkthrough.probeReference,
    );
    expect(
      loadPlansMapFromStorage(pointerStealStorage)[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]
        ?.probeReference,
    ).toBe(flowBWalkthrough.probeReference);

    // R16 Low #1: 2-method `StorageLike` adapter with bare v5 shorthand entry in `takehome_plan_v5_index`
    const shorthandSlot = buildPlanStorageKey(swapRoute.routeKey, '3000000000');
    const twoMethodShorthandStorage = createMemoryStorage({
      takehome_plan_v5_index: JSON.stringify([shorthandSlot]),
      [`takehome_plan_v5:${shorthandSlot}`]: JSON.stringify(v3SwapUnlocked),
    });
    expect(loadPlansMapFromStorage(twoMethodShorthandStorage)[shorthandSlot]?.planId).toBe(v3SwapUnlocked.planId);

    // R17 High #1 + Verifier #11 (48-bit 16-ary hex prefix trie):
    // Test BOTH 16-minute delta (`11:01:00.000Z` vs `11:17:00.000Z`) AND 16-ms delta (`11:01:00.000Z` vs `11:01:00.016Z`)
    // where two concurrent workers both execute full `savePlanToStorage` from an empty read snapshot (buffered writes committed
    // in early -> late order so every shared key is overwritten by the late worker). Earlier timestamps MUST survive 100%!
    for (const [earlyCheck, earlyAtt, earlyDone, lateCheck, lateAtt, lateDone] of [
      [
        '2026-12-07T11:01:00.000Z',
        '2026-12-07T11:01:01.000Z',
        '2026-12-07T11:01:02.000Z',
        '2026-12-07T11:17:00.000Z',
        '2026-12-07T11:17:01.000Z',
        '2026-12-07T11:17:02.000Z',
      ],
      [
        '2026-12-07T11:01:00.000Z',
        '2026-12-07T11:01:01.000Z',
        '2026-12-07T11:01:02.000Z',
        '2026-12-07T11:01:00.016Z',
        '2026-12-07T11:01:01.016Z',
        '2026-12-07T11:01:02.016Z',
      ],
    ] as const) {
      const earlyPlan = markRemainderCompleted(
        attestExchangeCreditReceived(
          applyOnChainProbeResult(
            { ...auditBase, swapCompleted: true },
            {
              status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
              signature: auditWithRemSig.probeSignature,
              slot: 310_000_088,
              detail: 'Early proof',
              checkedAt: earlyCheck,
            },
          ),
          earlyAtt,
        ),
        auditWithRemSig.remainderSentSignature,
        earlyDone,
      );
      const latePlan = markRemainderCompleted(
        attestExchangeCreditReceived(
          applyOnChainProbeResult(
            { ...auditBase, swapCompleted: true },
            {
              status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
              signature: auditWithRemSig.probeSignature,
              slot: 310_000_088,
              detail: 'Late proof',
              checkedAt: lateCheck,
            },
          ),
          lateAtt,
        ),
        null,
        lateDone,
      );

      // Both workers read from their own isolated snapshot (before the other commits) and buffer writes,
      // then commit early writes followed by late writes onto shared disk!
      const worker1Buf: Record<string, string> = {};
      const worker2Buf: Record<string, string> = {};
      savePlanToStorage(
        { getItem: (k) => worker1Buf[k] ?? null, setItem: (k, v) => { worker1Buf[k] = v; } },
        earlyPlan,
      );
      savePlanToStorage(
        { getItem: (k) => worker2Buf[k] ?? null, setItem: (k, v) => { worker2Buf[k] = v; } },
        latePlan,
      );
      const committedShared = createMemoryStorage({ ...worker1Buf, ...worker2Buf });
      const recoveredTrie = loadCompletedPlanByRef(committedShared, auditBase.probeReference)!;
      expect(recoveredTrie.probeCheckedAt).toBe(earlyCheck);
      expect(recoveredTrie.creditAttestedAt).toBe(earlyAtt);
      expect(recoveredTrie.remainderCompletedAt).toBe(earlyDone);
      expect(recoveredTrie.remainderSentSignature).toBe(auditWithRemSig.remainderSentSignature);
    }

    // R17 High #3: AMBIGUOUS persisted right AFTER pre-check and right BEFORE first completion-key write
    // MUST still lock the flow as AMBIGUOUS (never returning CREDIT_USER_ATTESTED or non-null completion)!
    const ambRaceRaw: Record<string, string> = {};
    let injectedAmbBeforeFirstDoneWrite = false;
    const ambPreWriteRaceStorage: StorageLike = {
      getItem: (k) => (k in ambRaceRaw ? ambRaceRaw[k]! : null),
      setItem: (k, v) => {
        if (
          !injectedAmbBeforeFirstDoneWrite &&
          (k.startsWith('takehome_completed_') || k.startsWith('takehome_fact_done_ts_v1:') || k.startsWith('takehome_done_plan_v6:'))
        ) {
          injectedAmbBeforeFirstDoneWrite = true;
          ambRaceRaw[`takehome_fact_ambiguous_v1:${auditBase.probeReference}`] = JSON.stringify({
            checkedAt: '2026-12-07T11:51:30.000Z',
            detail: 'Concurrent AMBIGUOUS landed before first completion write',
          });
        }
        ambRaceRaw[k] = v;
      },
    };
    const ambRaceRes = savePlanToStorage(ambPreWriteRaceStorage, completedAt1108);
    expect(ambRaceRes.probeStatus).toBe('AMBIGUOUS');
    expect(ambRaceRes.remainderCompletedAt).toBeNull();
    expect(getCompletedFlowTimestamp(ambPreWriteRaceStorage, auditBase.probeReference)).toBeNull();
    const refAfterAmbRace = loadPlanForReference(
      ambPreWriteRaceStorage,
      swapRoute.routeKey,
      '3000000000',
      auditBase.probeReference,
      undefined,
      auditBase,
    );
    expect(refAfterAmbRace?.probeStatus).toBe('AMBIGUOUS');
    expect(refAfterAmbRace?.remainderCompletedAt).toBeNull();

    // R17 Medium #1: Saving verified Step-2 snapshot FIRST, then applying `11:04` bare tombstone and saving it,
    // MUST NOT persist `11:04` as a real attestation fact; saving real `11:07` attestation later MUST yield `11:07`!
    const verifiedThenBareStorage = createMemoryStorage();
    savePlanToStorage(verifiedThenBareStorage, verifiedOnce);
    verifiedThenBareStorage.store[`takehome_completed_flow_v1:${auditBase.probeReference}`] = '2026-12-07T11:04:00.000Z';
    const stampedWithProof = applyCompletedTombstone(verifiedOnce, {}, verifiedThenBareStorage)!;
    expect(stampedWithProof.probeSignature).toBe(verifiedOnce.probeSignature);
    savePlanToStorage(verifiedThenBareStorage, stampedWithProof);
    savePlanToStorage(verifiedThenBareStorage, completedAt1108);
    expect(loadCompletedPlanByRef(verifiedThenBareStorage, auditBase.probeReference)?.creditAttestedAt).toBe(
      '2026-12-07T11:07:00.000Z',
    );

    // R17 Medium #2: When ONLY `done_plan_v6` succeeds (global keys, `activeRefKey`, AND `takehome_plan_v5_index` ALL fail quota!),
    // ALL FOUR entry points MUST STILL return `11:08` on BOTH enumerable Storage AND 2-method StorageLike!
    for (const enumerable of [true, false]) {
      const strictDoneRaw: Record<string, string> = {};
      const strictDoneOnlyStorage: StorageLike = enumerable
        ? {
            getItem: (k) => (k in strictDoneRaw ? strictDoneRaw[k]! : null),
            setItem: (k, v) => {
              if (!k.startsWith('takehome_done_plan_v6:')) throw new Error('QuotaExceededError');
              strictDoneRaw[k] = v;
            },
            get length() {
              return Object.keys(strictDoneRaw).length;
            },
            key: (i) => Object.keys(strictDoneRaw)[i] ?? null,
          }
        : {
            getItem: (k) => (k in strictDoneRaw ? strictDoneRaw[k]! : null),
            setItem: (k, v) => {
              if (!k.startsWith('takehome_done_plan_v6:')) throw new Error('QuotaExceededError');
              strictDoneRaw[k] = v;
            },
          };
      savePlanToStorage(strictDoneOnlyStorage, completedAt1108);
      expect(getCompletedFlowTimestamp(strictDoneOnlyStorage, auditBase.probeReference)).toBe(
        '2026-12-07T11:08:00.000Z',
      );
      expect(loadCompletedPlanByRef(strictDoneOnlyStorage, auditBase.probeReference)?.remainderCompletedAt).toBe(
        '2026-12-07T11:08:00.000Z',
      );
      expect(applyCompletedTombstone(auditBase, {}, strictDoneOnlyStorage)?.remainderCompletedAt).toBe(
        '2026-12-07T11:08:00.000Z',
      );
      expect(loadPlanForSlot(strictDoneOnlyStorage, swapRoute.routeKey, '3000000000')?.remainderCompletedAt).toBe(
        '2026-12-07T11:08:00.000Z',
      );
    }

    // R17 Medium #3 + Verifier #14: Even when Flow A is STILL UNCOMPLETED (`11:00`), once Flow B is started (`11:20`),
    // a stale tab saving an uncompleted Flow A draft with a newer `updatedAt` (`11:30`) MUST NOT steal `activeRefKey` from B!
    // And legacy v4 holding an A draft with newer `updatedAt` MUST agree with `loadPlanForSlot` returning Flow B!
    const uncompletedPointerStorage = createMemoryStorage({
      [STORAGE_MAP_KEY]: JSON.stringify({
        [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: {
          ...auditBase,
          updatedAt: '2026-12-07T11:40:00.000Z',
        },
      }),
    });
    savePlanToStorage(uncompletedPointerStorage, { ...auditBase, updatedAt: '2026-12-07T11:00:00.000Z' });
    savePlanToStorage(uncompletedPointerStorage, { ...flowBWalkthrough, updatedAt: '2026-12-07T11:20:00.000Z' });
    savePlanToStorage(uncompletedPointerStorage, { ...auditBase, updatedAt: '2026-12-07T11:30:00.000Z' });
    expect(
      uncompletedPointerStorage.store[`takehome_active_ref_v1:${buildPlanStorageKey(swapRoute.routeKey, '3000000000')}`],
    ).toBe(flowBWalkthrough.probeReference);
    expect(loadPlanForSlot(uncompletedPointerStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowBWalkthrough.probeReference,
    );
    expect(
      loadPlansMapFromStorage(uncompletedPointerStorage)[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]
        ?.probeReference,
    ).toBe(flowBWalkthrough.probeReference);

    // R18 High #1a (Upgrade from fd316a5 `:0..15` modulo shards):
    // Earlier `11:08` facts living ONLY in legacy `:8` modulo shards MUST beat `11:20` on primary keys,
    // and `getCompletedFlowTimestamp` MUST read shard-only `takehome_fact_done_ts_v1:<ref>:8` (not return null)!
    const legacyShardRef = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
    const fd316a5UpgradeStorage = createMemoryStorage({
      [`takehome_fact_proof_v1:${legacyShardRef}`]: JSON.stringify({
        probeSignature: auditWithRemSig.probeSignature,
        probeSlot: 310_000_088,
        probeCheckedAt: '2026-12-07T11:20:00.000Z',
        probeDetail: 'Later primary 11:20',
      }),
      [`takehome_fact_proof_v1:${legacyShardRef}:8`]: JSON.stringify({
        probeSignature: auditWithRemSig.probeSignature,
        probeSlot: 310_000_088,
        probeCheckedAt: '2026-12-07T11:08:00.000Z',
        probeDetail: 'Earlier shard 11:08',
      }),
      [`takehome_fact_attested_v1:${legacyShardRef}`]: '2026-12-07T11:20:00.000Z',
      [`takehome_fact_attested_v1:${legacyShardRef}:8`]: '2026-12-07T11:08:00.000Z',
      [`takehome_fact_done_ts_v1:${legacyShardRef}:8`]: '2026-12-07T11:08:00.000Z',
      [`takehome_completed_plan_v1:${legacyShardRef}`]: JSON.stringify({
        ...auditWithRemSig,
        probeReference: legacyShardRef,
        probeCheckedAt: '2026-12-07T11:20:00.000Z',
        creditAttestedAt: '2026-12-07T11:20:00.000Z',
        remainderCompletedAt: '2026-12-07T11:20:00.000Z',
      }),
    });
    expect(getCompletedFlowTimestamp(fd316a5UpgradeStorage, legacyShardRef)).toBe('2026-12-07T11:08:00.000Z');
    const upgradedFromShard = loadCompletedPlanByRef(fd316a5UpgradeStorage, legacyShardRef)!;
    expect(upgradedFromShard.probeCheckedAt).toBe('2026-12-07T11:08:00.000Z');
    expect(upgradedFromShard.creditAttestedAt).toBe('2026-12-07T11:08:00.000Z');
    expect(upgradedFromShard.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');

    const shardOnlyDoneStorage = createMemoryStorage({
      [`takehome_fact_done_ts_v1:${legacyShardRef}:8`]: '2026-12-07T11:08:00.000Z',
    });
    expect(getCompletedFlowTimestamp(shardOnlyDoneStorage, legacyShardRef)).toBe('2026-12-07T11:08:00.000Z');

    // R18 High #1b (Orphaned trie leaf `:L:` when `:B:` branch markers & primary/shard keys fail quota at `11:08`,
    // followed by `11:40` persisting full `:B:` branches): MUST still select `11:08` even via a fresh wrapper!
    const orphanRef = '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj';
    const orphanRaw: Record<string, string> = {};
    let onlyAllowTrieLeaves = true;
    const orphanQuotaWriter: StorageLike = {
      getItem: (k) => (k in orphanRaw ? orphanRaw[k]! : null),
      setItem: (k, v) => {
        if (onlyAllowTrieLeaves && !k.includes(':L:')) {
          throw new Error('QuotaExceededError');
        }
        orphanRaw[k] = v;
      },
    };
    const orphan1108 = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          { ...auditBase, probeReference: orphanRef, swapCompleted: true },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: auditWithRemSig.probeSignature,
            slot: 310_000_088,
            detail: 'Orphan leaf 11:08',
            checkedAt: '2026-12-07T11:08:00.000Z',
          },
        ),
        '2026-12-07T11:08:01.000Z',
      ),
      auditWithRemSig.remainderSentSignature,
      '2026-12-07T11:08:02.000Z',
    );
    const full1140 = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(
          { ...auditBase, probeReference: orphanRef, swapCompleted: true },
          {
            status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
            signature: auditWithRemSig.probeSignature,
            slot: 310_000_088,
            detail: 'Full branches 11:40',
            checkedAt: '2026-12-07T11:40:00.000Z',
          },
        ),
        '2026-12-07T11:40:01.000Z',
      ),
      null,
      '2026-12-07T11:40:02.000Z',
    );
    savePlanToStorage(orphanQuotaWriter, orphan1108);
    onlyAllowTrieLeaves = false;
    savePlanToStorage(orphanQuotaWriter, full1140);

    const freshReaderWrapper = createMemoryStorage(orphanRaw);
    expect(
      getCompletedFlowTimestamp(freshReaderWrapper, orphanRef, undefined, {
        routeKey: swapRoute.routeKey,
        inputAmountAtomic: '3000000000',
      }),
    ).toBe('2026-12-07T11:08:02.000Z');
    const recoveredOrphan = loadCompletedPlanByRef(freshReaderWrapper, orphanRef, undefined, {
      routeKey: swapRoute.routeKey,
      inputAmountAtomic: '3000000000',
    })!;
    expect(recoveredOrphan.probeCheckedAt).toBe('2026-12-07T11:08:00.000Z');
    expect(recoveredOrphan.creditAttestedAt).toBe('2026-12-07T11:08:01.000Z');
    expect(recoveredOrphan.remainderCompletedAt).toBe('2026-12-07T11:08:02.000Z');

    // R18 High #2 (`storage === null` honors `extraCompletedFlows`, and mid-query AMBIGUOUS propagates to fallbackPlan):
    const nullStorageCompleted = loadPlanForReference(
      null,
      swapRoute.routeKey,
      '3000000000',
      auditBase.probeReference,
      { [auditBase.probeReference]: '2026-12-07T11:04:00.000Z' },
      auditBase,
    );
    expect(nullStorageCompleted?.remainderCompletedAt).toBe('2026-12-07T11:04:00.000Z');

    // R18 High #3 (Reverse interleaving: completion `11:08` lands FIRST after Tab A's pre-check, then Tab A writes AMBIGUOUS):
    // Test BOTH `getItem`-interleaved completion AND `setItem(fact_ambiguous_v1)`-interleaved completion!
    for (const hookPoint of ['after_precheck_get', 'inside_amb_set'] as const) {
      const revRef = `RevRef${hookPoint === 'after_precheck_get' ? 'Get111111111111111111111111111111' : 'Set111111111111111111111111111111'}`;
      const revRaw: Record<string, string> = {};
      const directRevStorage: StorageLike = {
        getItem: (k) => (k in revRaw ? revRaw[k]! : null),
        setItem: (k, v) => {
          revRaw[k] = v;
        },
      };
      const revDone1108 = { ...completedAt1108, probeReference: revRef };
      const revAmb1120 = { ...ambiguousLater, probeReference: revRef };
      let injectedCompletion = false;
      let v4Reads = 0;
      const revInterleavedStorage: StorageLike = {
        getItem: (k) => {
          const val = k in revRaw ? revRaw[k]! : null;
          if (k === 'takehome_safe_cashout_plans_v4') {
            v4Reads += 1;
          }
          if (
            hookPoint === 'after_precheck_get' &&
            !injectedCompletion &&
            k === 'takehome_safe_cashout_plans_v4' &&
            v4Reads === 2
          ) {
            // 2nd v4 read is the final read inside `getCompletedFlowTimestamp` pre-check!
            injectedCompletion = true;
            savePlanToStorage(directRevStorage, revDone1108);
          }
          return val;
        },
        setItem: (k, v) => {
          if (
            hookPoint === 'inside_amb_set' &&
            !injectedCompletion &&
            k === `takehome_fact_ambiguous_v1:${revRef}`
          ) {
            injectedCompletion = true;
            savePlanToStorage(directRevStorage, revDone1108);
          }
          revRaw[k] = v;
        },
      };
      const revSaved = savePlanToStorage(revInterleavedStorage, revAmb1120);
      expect(revSaved.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
      expect(getCompletedFlowTimestamp(revInterleavedStorage, revRef)).toBe('2026-12-07T11:08:00.000Z');
      expect(
        loadPlanForReference(revInterleavedStorage, swapRoute.routeKey, '3000000000', revRef, undefined, auditBase)
          ?.remainderCompletedAt,
      ).toBe('2026-12-07T11:08:00.000Z');
    }

    // R18 Medium #4: Session bare tombstone (`11:04`) + verified Step-2 snapshot when quota ONLY allows `done_plan_v6`
    // (WeakSet lost across JSON serialization, zero bare tombstone on disk); after quota recovers, saving real `11:07`
    // attestation MUST yield `creditAttestedAt === 11:07` (NOT `11:04`)!
    const serialRef = '3yFwqXBfZY4jBVUafQ1YEXw189y2dN3V5KQq9uzBDy1E';
    const serialRaw: Record<string, string> = {};
    let onlyDoneV6Quota = true;
    const serialQuotaStorage: StorageLike = {
      getItem: (k) => (k in serialRaw ? serialRaw[k]! : null),
      setItem: (k, v) => {
        if (onlyDoneV6Quota && !k.startsWith('takehome_done_plan_v6:')) {
          throw new Error('QuotaExceededError');
        }
        serialRaw[k] = v;
      },
      get length() {
        return Object.keys(serialRaw).length;
      },
      key: (i) => Object.keys(serialRaw)[i] ?? null,
    };
    const serialVerifiedOnce = { ...verifiedOnce, probeReference: serialRef };
    const sessionStamped = applyCompletedTombstone(
      serialVerifiedOnce,
      { [serialRef]: '2026-12-07T11:04:00.000Z' },
      serialQuotaStorage,
    )!;
    savePlanToStorage(serialQuotaStorage, sessionStamped, { [serialRef]: '2026-12-07T11:04:00.000Z' });
    // Re-read from fresh JSON parse (simulating tab reload: WeakSet marker is gone and no bare tombstone exists on disk!)
    const reloadedFromJsonOnly = loadPlanForSlot(serialQuotaStorage, swapRoute.routeKey, '3000000000')!;
    expect(reloadedFromJsonOnly.remainderCompletedAt).toBe('2026-12-07T11:04:00.000Z');
    onlyDoneV6Quota = false;
    const realAttested1107 = { ...completedAt1108, probeReference: serialRef };
    savePlanToStorage(serialQuotaStorage, realAttested1107);
    expect(loadCompletedPlanByRef(serialQuotaStorage, serialRef)?.creditAttestedAt).toBe('2026-12-07T11:07:00.000Z');
    expect(loadPlanForSlot(serialQuotaStorage, swapRoute.routeKey, '3000000000')?.creditAttestedAt).toBe(
      '2026-12-07T11:07:00.000Z',
    );

    // R18 Medium #5: Slot ALREADY holds an older legacy v4 draft B (`11:00`), then A (`11:08`) only fits `done_plan_v6`!
    // On BOTH enumerable StorageLike AND 2-method StorageLike, `loadPlanForSlot` AND `loadPlansMapFromStorage` MUST return A!
    for (const enumerable of [true, false]) {
      const preV4Raw: Record<string, string> = {
        [STORAGE_MAP_KEY]: JSON.stringify({
          [buildPlanStorageKey(swapRoute.routeKey, '3000000000')]: {
            ...flowBWalkthrough,
            updatedAt: '2026-12-07T11:00:00.000Z',
          },
        }),
      };
      const preV4DoneOnlyStorage: StorageLike = enumerable
        ? {
            getItem: (k) => (k in preV4Raw ? preV4Raw[k]! : null),
            setItem: (k, v) => {
              if (!k.startsWith('takehome_done_plan_v6:')) throw new Error('QuotaExceededError');
              preV4Raw[k] = v;
            },
            get length() {
              return Object.keys(preV4Raw).length;
            },
            key: (i) => Object.keys(preV4Raw)[i] ?? null,
          }
        : {
            getItem: (k) => (k in preV4Raw ? preV4Raw[k]! : null),
            setItem: (k, v) => {
              if (!k.startsWith('takehome_done_plan_v6:')) throw new Error('QuotaExceededError');
              preV4Raw[k] = v;
            },
          };
      savePlanToStorage(preV4DoneOnlyStorage, completedAt1108);
      expect(loadPlanForSlot(preV4DoneOnlyStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
        completedAt1108.probeReference,
      );
      expect(loadPlanForSlot(preV4DoneOnlyStorage, swapRoute.routeKey, '3000000000')?.remainderCompletedAt).toBe(
        '2026-12-07T11:08:00.000Z',
      );
      expect(
        loadPlansMapFromStorage(preV4DoneOnlyStorage)[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]
          ?.probeReference,
      ).toBe(completedAt1108.probeReference);
    }

    // R18 Medium #6a & #6b:
    // #6a: Upgrade from R17 where A already has `takehome_draft_v6` on disk WITHOUT `takehome_flow_born_v1`,
    // B becomes active at `11:20`, then A saves `updatedAt: 11:30` -> B MUST remain active!
    const r17UpgradeRefA = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    const r17UpgradeStorage = createMemoryStorage({
      [`takehome_draft_v6:${buildPlanStorageKey(swapRoute.routeKey, '3000000000')}::${r17UpgradeRefA}`]: JSON.stringify({
        ...auditBase,
        probeReference: r17UpgradeRefA,
        updatedAt: '2026-12-07T11:00:00.000Z',
      }),
    });
    savePlanToStorage(r17UpgradeStorage, { ...flowBWalkthrough, updatedAt: '2026-12-07T11:20:00.000Z' });
    savePlanToStorage(r17UpgradeStorage, {
      ...auditBase,
      probeReference: r17UpgradeRefA,
      updatedAt: '2026-12-07T11:30:00.000Z',
    });
    expect(
      r17UpgradeStorage.store[`takehome_active_ref_v1:${buildPlanStorageKey(swapRoute.routeKey, '3000000000')}`],
    ).toBe(flowBWalkthrough.probeReference);
    expect(loadPlanForSlot(r17UpgradeStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowBWalkthrough.probeReference,
    );

    // #6b: Read-then-write interleaving on `activeRefKey` when BOTH flows have birth records:
    // A (`born 11:00`) reads old `activeRefKey`, pauses while B (`born 11:20`) writes `activeRefKey = refB`,
    // and then A resumes -> `activeRefKey`, `loadPlanForSlot`, and `loadPlansMapFromStorage` MUST ALL stay B!
    const racePtrRefA = '2wmVCSfPxGPjrnMMn7rchp4uaeoTqN39mXFC2zhPdri9';
    const racePtrRefB = '7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj';
    const racePtrRaw: Record<string, string> = {};
    const directPtrStorage: StorageLike = {
      getItem: (k) => (k in racePtrRaw ? racePtrRaw[k]! : null),
      setItem: (k, v) => {
        racePtrRaw[k] = v;
      },
      get length() {
        return Object.keys(racePtrRaw).length;
      },
      key: (i) => Object.keys(racePtrRaw)[i] ?? null,
    };
    savePlanToStorage(directPtrStorage, {
      ...auditBase,
      probeReference: racePtrRefA,
      updatedAt: '2026-12-07T11:00:00.000Z',
    });
    const activePointerKey = `takehome_active_ref_v1:${buildPlanStorageKey(swapRoute.routeKey, '3000000000')}`;
    let activeRefReads = 0;
    let injectedB = false;
    const interleavedPtrStorage: StorageLike = {
      getItem: (k) => {
        const val = k in racePtrRaw ? racePtrRaw[k]! : null;
        if (k === activePointerKey) {
          activeRefReads += 1;
          // Right after A's final `freshestActiveRef` read returns `refA`, Tab B commits!
          if (!injectedB && activeRefReads >= 2) {
            injectedB = true;
            savePlanToStorage(directPtrStorage, {
              ...flowBWalkthrough,
              probeReference: racePtrRefB,
              updatedAt: '2026-12-07T11:20:00.000Z',
            });
          }
        }
        return val;
      },
      setItem: (k, v) => {
        racePtrRaw[k] = v;
      },
      get length() {
        return Object.keys(racePtrRaw).length;
      },
      key: (i) => Object.keys(racePtrRaw)[i] ?? null,
    };
    savePlanToStorage(interleavedPtrStorage, {
      ...auditBase,
      probeReference: racePtrRefA,
      updatedAt: '2026-12-07T11:30:00.000Z',
    });
    expect(racePtrRaw[activePointerKey]).toBe(racePtrRefB);
    expect(loadPlanForSlot(interleavedPtrStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(racePtrRefB);
    expect(
      loadPlansMapFromStorage(interleavedPtrStorage)[buildPlanStorageKey(swapRoute.routeKey, '3000000000')]
        ?.probeReference,
    ).toBe(racePtrRefB);
  });

  it('seals R19 terminal ordering, cross-runtime orphan leaf reload, 513-item batch harvest, session-tombstone mid-resolver AMBIGUOUS, and same-ms cross-runtime birth order', async () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'okex',
        exchangeName: 'OKX',
        coinId: 'usd-coin',
        base: 'USDC',
        target: 'EUR',
        last: 0.925,
        bidAskSpreadPct: 0.04,
        costToMoveDownUsd: 500_000,
      }),
    ]);
    const swap3Sol: JupiterSwapQuote = {
      inputAsset: 'SOL',
      outputAsset: 'USDC',
      inputMint: CASHOUT_ASSETS.SOL.mint,
      outputMint: CASHOUT_ASSETS.USDC.mint,
      inAmountAtomic: '3000000000',
      outAmountAtomic: '300000000',
      otherAmountThresholdAtomic: '298500000',
      priceImpactPct: 0.01,
      slippageBps: 50,
      contextSlot: 310_000_000,
      fetchedAt: MOCK_NOW,
      source: 'live-jupiter',
    };
    const receipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'SOL',
      inputAmount: 3,
      userRegion: 'EEA',
      market,
      swapQuotes: [swap3Sol],
      nowIso: MOCK_NOW,
    });
    const swapRoute = receipt.rankedRoutes[0]!;
    const DEPOSIT_ADDR = 'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg';
    const baseA = createSafeCashoutPlan({
      planId: 'plan-r19-a',
      mode: 'real',
      route: swapRoute,
      inputAmount: 3,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 300,
      depositAddress: DEPOSIT_ADDR,
      probeReference: '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPG',
      remainderReference: '6dM4Tq2xY7kLp9vN3rW8sB1cH5jF4gD2zQ9aE7mK3pRx',
      nowIso: '2026-12-07T11:00:00.000Z',
    });
    const verifiedA = applyOnChainProbeResult(
      { ...baseA, swapCompleted: true },
      {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'SigR19A1111111111111111111111111111111111111111111111111111111111111111111111111111111',
        slot: 310_000_101,
        detail: 'Verified R19',
        checkedAt: '2026-12-07T11:01:00.000Z',
      },
    );
    const ambA = applyOnChainProbeResult(verifiedA, {
      status: 'AMBIGUOUS',
      signature: null,
      slot: null,
      detail: 'Duplicate probe detected before completion',
      checkedAt: '2026-12-07T11:02:00.000Z',
    });
    const doneA = markRemainderCompleted(
      attestExchangeCreditReceived(verifiedA, '2026-12-07T11:07:00.000Z'),
      'RemSigR19A1111111111111111111111111111111111111111111111111111111111111111111111111111',
      '2026-12-07T11:08:00.000Z',
    );

    // 1a. R19 High #1a: `AMBIGUOUS` lands FIRST (`raw[ambKey] = v`), and before `setItem(ambKey)` returns,
    // first completion shard lands (`raw[doneShard] = '11:08'`). MUST remain AMBIGUOUS (NOT COMPLETED)!
    const postHookRaw: Record<string, string> = {};
    let postHookInjected = false;
    const postHookStorage: StorageLike = {
      getItem: (k) => (k in postHookRaw ? postHookRaw[k]! : null),
      setItem: (k, v) => {
        postHookRaw[k] = v;
        if (!postHookInjected && k === `takehome_fact_ambiguous_v1:${baseA.probeReference}`) {
          postHookInjected = true;
          postHookRaw[`takehome_fact_done_ts_v1:${baseA.probeReference}:8`] = '2026-12-07T11:08:00.000Z';
        }
      },
      get length() {
        return Object.keys(postHookRaw).length;
      },
      key: (i) => Object.keys(postHookRaw)[i] ?? null,
    };
    const postHookRes = savePlanToStorage(postHookStorage, ambA);
    expect(postHookRes.probeStatus).toBe('AMBIGUOUS');
    expect(postHookRes.remainderCompletedAt).toBeNull();
    expect(getCompletedFlowTimestamp(postHookStorage, baseA.probeReference)).toBeNull();
    expect(
      loadPlanForReference(postHookStorage, swapRoute.routeKey, '3000000000', baseA.probeReference, undefined, baseA)
        ?.probeStatus,
    ).toBe('AMBIGUOUS');

    // 1b. R19 High #1b: Quota ONLY allows `takehome_first_terminal_v1:` while ALL completion data keys fail quota ->
    // MUST NOT write phantom `'COMPLETED'`, and after quota recovers `savePlanToStorage(ambA)` MUST persist AMBIGUOUS!
    const phantomRef = '9m5kFDqgpf7Ckzbox91RYcADqcmvxW4MmuNvroD5H2r9';
    const phantomRaw: Record<string, string> = {};
    let onlyAllowTerminalMarker = true;
    const phantomQuotaStorage: StorageLike = {
      getItem: (k) => (k in phantomRaw ? phantomRaw[k]! : null),
      setItem: (k, v) => {
        if (onlyAllowTerminalMarker && !k.startsWith('takehome_first_terminal_v1:')) {
          throw new Error('QuotaExceededError');
        }
        phantomRaw[k] = v;
      },
      get length() {
        return Object.keys(phantomRaw).length;
      },
      key: (i) => Object.keys(phantomRaw)[i] ?? null,
    };
    savePlanToStorage(phantomQuotaStorage, { ...baseA, probeReference: phantomRef });
    savePlanToStorage(phantomQuotaStorage, { ...doneA, probeReference: phantomRef });
    expect(phantomRaw[`takehome_first_terminal_v1:${phantomRef}`]).toBeUndefined();
    onlyAllowTerminalMarker = false;
    savePlanToStorage(phantomQuotaStorage, { ...baseA, probeReference: phantomRef });
    savePlanToStorage(phantomQuotaStorage, { ...ambA, probeReference: phantomRef });
    expect(loadPlanForSlot(phantomQuotaStorage, swapRoute.routeKey, '3000000000')?.probeStatus).toBe('AMBIGUOUS');

    // 2a. R19 High #2a: Runtime 1 writes leaf-only `:L:` at `11:08`; Runtime 2 writes full-branch + global receipt `11:40`;
    // isolated Runtime 3 (`vi.resetModules()`) calls `loadCompletedPlanByRef` WITHOUT `hintSlot` -> MUST return `11:08`!
    const crossRtRaw: Record<string, string> = {};
    const crossRtRef = '4fabb111111111111111111111111111111111111111';
    vi.resetModules();
    const rt1 = await import('../plan-storage');
    rt1.savePlanToStorage(
      {
        getItem: (k) => (k in crossRtRaw ? crossRtRaw[k]! : null),
        setItem: (k, v) => {
          if (!k.includes(':L:')) throw new Error('QuotaExceededError');
          crossRtRaw[k] = v;
        },
      },
      markRemainderCompleted(
        attestExchangeCreditReceived(
          applyOnChainProbeResult(
            { ...baseA, probeReference: crossRtRef, swapCompleted: true },
            {
              status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
              signature: verifiedA.probeSignature,
              slot: 310_000_101,
              detail: 'RT1 11:08',
              checkedAt: '2026-12-07T11:08:00.000Z',
            },
          ),
          '2026-12-07T11:08:01.000Z',
        ),
        doneA.remainderSentSignature,
        '2026-12-07T11:08:02.000Z',
      ),
    );
    vi.resetModules();
    const rt2 = await import('../plan-storage');
    const fullCrossStorage: StorageLike = {
      getItem: (k) => (k in crossRtRaw ? crossRtRaw[k]! : null),
      setItem: (k, v) => {
        crossRtRaw[k] = v;
      },
      get length() {
        return Object.keys(crossRtRaw).length;
      },
      key: (i) => Object.keys(crossRtRaw)[i] ?? null,
    };
    rt2.savePlanToStorage(
      fullCrossStorage,
      markRemainderCompleted(
        attestExchangeCreditReceived(
          applyOnChainProbeResult(
            { ...baseA, probeReference: crossRtRef, swapCompleted: true },
            {
              status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
              signature: verifiedA.probeSignature,
              slot: 310_000_101,
              detail: 'RT2 11:40',
              checkedAt: '2026-12-07T11:40:00.000Z',
            },
          ),
          '2026-12-07T11:40:01.000Z',
        ),
        null,
        '2026-12-07T11:40:02.000Z',
      ),
    );
    vi.resetModules();
    const rt3 = await import('../plan-storage');
    const rt3Loaded = rt3.loadCompletedPlanByRef(fullCrossStorage, crossRtRef)!;
    expect(rt3Loaded.probeCheckedAt).toBe('2026-12-07T11:08:00.000Z');
    expect(rt3Loaded.creditAttestedAt).toBe('2026-12-07T11:08:01.000Z');
    expect(rt3Loaded.remainderCompletedAt).toBe('2026-12-07T11:08:02.000Z');

    // 2b. R19 High #2b: 513 orphaned completion leaves on disk -> `loadCompletedFlowsFromStorage` returns ALL 513!
    const batch513Raw: Record<string, string> = {};
    const hexTs = Date.parse('2026-12-07T11:08:00.000Z').toString(16).padStart(12, '0');
    for (let idx = 0; idx < 513; idx += 1) {
      batch513Raw[`takehome_fact_done_ts_v1:RefBatch${idx}:L:${hexTs}`] = '2026-12-07T11:08:00.000Z';
    }
    const batch513Storage: StorageLike = {
      getItem: (k) => (k in batch513Raw ? batch513Raw[k]! : null),
      setItem: (k, v) => {
        batch513Raw[k] = v;
      },
      get length() {
        return Object.keys(batch513Raw).length;
      },
      key: (i) => Object.keys(batch513Raw)[i] ?? null,
    };
    const all513 = rt3.loadCompletedFlowsFromStorage(batch513Storage);
    expect(Object.keys(all513).length).toBe(513);

    // 3. R19 Medium #3: Flow A has NO disk draft, session `extraCompletedFlows` has completion timestamp, and AMBIGUOUS
    // lands AFTER resolver's first check (during `getItem(takehome_completed_plan_v1:<ref>)`). FIRST query MUST return AMBIGUOUS!
    const midResRef = '8fabb222222222222222222222222222222222222222';
    const midResRaw: Record<string, string> = {};
    let midResInjected = false;
    const midResStorage: StorageLike = {
      getItem: (k) => {
        if (!midResInjected && k === `takehome_completed_plan_v1:${midResRef}`) {
          midResInjected = true;
          midResRaw[`takehome_fact_ambiguous_v1:${midResRef}`] = JSON.stringify({
            checkedAt: '2026-12-07T11:09:00.000Z',
            detail: 'Late AMBIGUOUS during global receipt lookup',
          });
        }
        return k in midResRaw ? midResRaw[k]! : null;
      },
      setItem: (k, v) => {
        midResRaw[k] = v;
      },
    };
    const firstQueryRes = loadPlanForReference(
      midResStorage,
      swapRoute.routeKey,
      '3000000000',
      midResRef,
      { [midResRef]: '2026-12-07T11:04:00.000Z' },
      { ...baseA, probeReference: midResRef },
    );
    expect(firstQueryRes?.probeStatus).toBe('AMBIGUOUS');
    expect(firstQueryRes?.remainderCompletedAt).toBeNull();

    // 4a. R19 Medium #4a: Flow A (`11:00`) is in birth trie; Flow B (`11:20`) fails ONLY `takehome_slot_birth_v1:` writes
    // while B's draft, birth record, and `activeRefKey = B` succeed -> active pointer and `loadPlanForSlot` MUST stay B!
    const incTrieRaw: Record<string, string> = {};
    let blockBirthTrie = false;
    const incTrieStorage: StorageLike = {
      getItem: (k) => (k in incTrieRaw ? incTrieRaw[k]! : null),
      setItem: (k, v) => {
        if (blockBirthTrie && k.startsWith('takehome_slot_birth_v1:')) {
          throw new Error('QuotaExceededError');
        }
        incTrieRaw[k] = v;
      },
      get length() {
        return Object.keys(incTrieRaw).length;
      },
      key: (i) => Object.keys(incTrieRaw)[i] ?? null,
    };
    const flowB = createSafeCashoutPlan({
      planId: 'plan-r19-b',
      mode: 'simulated_walkthrough',
      route: swapRoute,
      inputAmount: 3,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 300,
      depositAddress: DEPOSIT_ADDR,
      probeReference: '3fabb333333333333333333333333333333333333333',
      remainderReference: '2fabb444444444444444444444444444444444444444',
      nowIso: '2026-12-07T11:20:00.000Z',
    });
    savePlanToStorage(incTrieStorage, baseA);
    blockBirthTrie = true;
    savePlanToStorage(incTrieStorage, flowB);
    expect(incTrieRaw[`takehome_active_ref_v1:${buildPlanStorageKey(swapRoute.routeKey, '3000000000')}`]).toBe(
      flowB.probeReference,
    );
    expect(loadPlanForSlot(incTrieStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowB.probeReference,
    );

    // 4b. R19 Medium #4b: Two independent module runtimes (`vi.resetModules()`) create their first flow in the
    // EXACT SAME MILLISECOND (`2026-12-07T11:20:00.000Z`) -> second-created Flow B MUST become active and stay active!
    const sameMsRaw: Record<string, string> = {};
    const sameMsStorage: StorageLike = {
      getItem: (k) => (k in sameMsRaw ? sameMsRaw[k]! : null),
      setItem: (k, v) => {
        sameMsRaw[k] = v;
      },
      get length() {
        return Object.keys(sameMsRaw).length;
      },
      key: (i) => Object.keys(sameMsRaw)[i] ?? null,
    };
    vi.resetModules();
    const tab1Mod = await import('../plan-storage');
    tab1Mod.savePlanToStorage(sameMsStorage, { ...baseA, updatedAt: '2026-12-07T11:20:00.000Z' });
    vi.resetModules();
    const tab2Mod = await import('../plan-storage');
    tab2Mod.savePlanToStorage(sameMsStorage, { ...flowB, updatedAt: '2026-12-07T11:20:00.000Z' });
    expect(sameMsRaw[`takehome_active_ref_v1:${buildPlanStorageKey(swapRoute.routeKey, '3000000000')}`]).toBe(
      flowB.probeReference,
    );
    expect(tab2Mod.loadPlanForSlot(sameMsStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowB.probeReference,
    );
    // Even if Tab 1 later edits Flow A at `11:30`, Flow B stays active!
    tab1Mod.savePlanToStorage(sameMsStorage, { ...baseA, updatedAt: '2026-12-07T11:30:00.000Z' });
    expect(tab2Mod.loadPlanForSlot(sameMsStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowB.probeReference,
    );

    // 5a. R20 High #1: Reverse-enumerating `Storage.key()` (WHATWG Web Storage allows arbitrary UA enumeration order!)
    // + pre-existing legacy phantom `takehome_first_terminal_v1:<ref> = 'COMPLETED'` (with NO completion data on disk)
    // + `AMBIGUOUS` written FIRST and completion shard written in post-hook before `setItem(ambKey)` returns ->
    // MUST still lock `AMBIGUOUS` (never flipped to `COMPLETED`)!
    const revEnumRef = '6fabb555555555555555555555555555555555555555';
    const revEnumRaw: Record<string, string> = {
      [`takehome_first_terminal_v1:${revEnumRef}`]: 'COMPLETED', // Pre-existing phantom marker!
    };
    let revEnumPostHookFired = false;
    const reverseKeyOrderStorage: StorageLike = {
      getItem: (k) => (k in revEnumRaw ? revEnumRaw[k]! : null),
      setItem: (k, v) => {
        revEnumRaw[k] = v;
        if (!revEnumPostHookFired && k === `takehome_fact_ambiguous_v1:${revEnumRef}`) {
          revEnumPostHookFired = true;
          revEnumRaw[`takehome_fact_done_ts_v1:${revEnumRef}:8`] = '2026-12-07T11:08:00.000Z';
        }
      },
      get length() {
        return Object.keys(revEnumRaw).length;
      },
      key: (i) => Object.keys(revEnumRaw).reverse()[i] ?? null,
    };
    const revEnumRes = savePlanToStorage(reverseKeyOrderStorage, { ...ambA, probeReference: revEnumRef });
    expect(revEnumRes.probeStatus).toBe('AMBIGUOUS');
    expect(revEnumRes.remainderCompletedAt).toBeNull();
    expect(getCompletedFlowTimestamp(reverseKeyOrderStorage, revEnumRef)).toBeNull();
    expect(
      loadPlanForReference(
        reverseKeyOrderStorage,
        swapRoute.routeKey,
        '3000000000',
        revEnumRef,
        undefined,
        { ...baseA, probeReference: revEnumRef },
      )?.probeStatus,
    ).toBe('AMBIGUOUS');

    // 5b. R20 High #2: Runtime 1 only fits orphan completion leaf `:L:` (`11:08`) + `COMPLETED` marker.
    // Isolated Runtime 2 (`vi.resetModules()`) reads `'11:08'` by reference, then calls `savePlanToStorage(amb)` ->
    // MUST NOT overwrite `COMPLETED` with `AMBIGUOUS` or lose `'11:08'`!
    const orphanCompletedRef = '7fabb666666666666666666666666666666666666666';
    const orphanCompletedRaw: Record<string, string> = {};
    vi.resetModules();
    const orphanWriterRt = await import('../plan-storage');
    orphanWriterRt.savePlanToStorage(
      {
        getItem: (k) => (k in orphanCompletedRaw ? orphanCompletedRaw[k]! : null),
        setItem: (k, v) => {
          if (!k.startsWith(`takehome_fact_done_ts_v1:${orphanCompletedRef}:L:`) && !k.startsWith('takehome_first_terminal_v1:')) {
            throw new Error('QuotaExceededError');
          }
          orphanCompletedRaw[k] = v;
        },
        get length() {
          return Object.keys(orphanCompletedRaw).length;
        },
        key: (i) => Object.keys(orphanCompletedRaw)[i] ?? null,
      },
      { ...doneA, probeReference: orphanCompletedRef },
    );
    expect(orphanCompletedRaw[`takehome_first_terminal_v1:${orphanCompletedRef}`]).toBe('COMPLETED');

    vi.resetModules();
    const orphanReaderRt = await import('../plan-storage');
    const orphanFullStorage: StorageLike = {
      getItem: (k) => (k in orphanCompletedRaw ? orphanCompletedRaw[k]! : null),
      setItem: (k, v) => {
        orphanCompletedRaw[k] = v;
      },
      get length() {
        return Object.keys(orphanCompletedRaw).length;
      },
      key: (i) => Object.keys(orphanCompletedRaw)[i] ?? null,
    };
    expect(orphanReaderRt.getCompletedFlowTimestamp(orphanFullStorage, orphanCompletedRef)).toBe(
      '2026-12-07T11:08:00.000Z',
    );
    const savedAmbOverOrphan = orphanReaderRt.savePlanToStorage(orphanFullStorage, {
      ...ambA,
      probeReference: orphanCompletedRef,
    });
    expect(savedAmbOverOrphan.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
    expect(orphanCompletedRaw[`takehome_first_terminal_v1:${orphanCompletedRef}`]).toBe('COMPLETED');
    expect(orphanReaderRt.getCompletedFlowTimestamp(orphanFullStorage, orphanCompletedRef)).toBe(
      '2026-12-07T11:08:00.000Z',
    );

    // 5c. R20 Medium #1: Legacy R19 (`2d7342f`) 16-hex birth trie leaf for newer Flow B while `activeRefKey` failed quota
    // and still points to older Flow A -> `loadPlanForSlot` MUST read 16-hex leaf and return Flow B!
    const slotKey = buildPlanStorageKey(swapRoute.routeKey, '3000000000');
    const bornAMs = Date.parse('2026-12-07T11:00:00.000Z');
    const bornBMs = Date.parse('2026-12-07T11:20:00.000Z');
    const hex16B = `${bornBMs.toString(16).padStart(12, '0')}0002`;
    const r19CompatRaw: Record<string, string> = {
      [`takehome_draft_v6:${slotKey}::${baseA.probeReference}`]: JSON.stringify(baseA),
      [`takehome_draft_v6:${slotKey}::${flowB.probeReference}`]: JSON.stringify(flowB),
      [`takehome_flow_born_v1:${baseA.probeReference}`]: JSON.stringify({ bornMs: bornAMs, seq: 1 }),
      [`takehome_flow_born_v1:${flowB.probeReference}`]: JSON.stringify({ bornMs: bornBMs, seq: 2 }),
      [`takehome_active_ref_v1:${slotKey}`]: baseA.probeReference, // stale activeRefKey after B's pointer write hit quota
      [`takehome_slot_birth_v1:${slotKey}:L:${hex16B}`]: flowB.probeReference,
    };
    for (let d = 1; d < 16; d += 1) {
      r19CompatRaw[`takehome_slot_birth_v1:${slotKey}:B:${hex16B.slice(0, d)}`] = '1';
    }
    const r19CompatStorage = createMemoryStorage(r19CompatRaw);
    expect(loadPlanForSlot(r19CompatStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowB.probeReference,
    );

    // 5d. R20 Medium #2: Same-millisecond counter interleaving (`seq: 1` for BOTH flows across two runtimes)
    // WITH two `probeReference` strings intentionally colliding on 8-bit FNV-1a hash -> second-committed Flow B
    // MUST still become active and stay active!
    const fnv8 = (s: string) => {
      let h = 0x811c9dc5;
      for (let i = 0; i < s.length; i += 1) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
      }
      return (h >>> 0) & 0xff;
    };
    const collideRefA = '9fabb777777777777777777777777777777777777771';
    let collideRefB = '';
    for (let n = 100; n < 9999; n += 1) {
      const candidate = `1fabb77777777777777777777777777777777777${String(n).padStart(4, '0')}`;
      if (fnv8(candidate) === fnv8(collideRefA)) {
        collideRefB = candidate;
        break;
      }
    }
    expect(collideRefB.length).toBeGreaterThan(0);
    // Note `collideRefB` starts with `'1'` < `collideRefA` `'9'` AND has identical 8-bit FNV-1a hash!
    const collideRaw: Record<string, string> = {};
    vi.resetModules();
    const cMod1 = await import('../plan-storage');
    vi.resetModules();
    const cMod2 = await import('../plan-storage');
    let interleavedOnCounter = false;
    const counterInterleaveStorage: StorageLike = {
      getItem: (k) => {
        // Force `takehome_slot_seq_v1:` read by B to return `null` (simulating counter read before A's counter write!)
        if (interleavedOnCounter && k.startsWith('takehome_slot_seq_v1:')) {
          return null;
        }
        return k in collideRaw ? collideRaw[k]! : null;
      },
      setItem: (k, v) => {
        collideRaw[k] = v;
      },
      get length() {
        return Object.keys(collideRaw).length;
      },
      key: (i) => Object.keys(collideRaw)[i] ?? null,
    };
    // Simulate activeRefKey also missing when B starts so `maxObservedSlotSeq` is 0 and both get `seq: 1`!
    cMod1.savePlanToStorage(counterInterleaveStorage, {
      ...baseA,
      probeReference: collideRefA,
      updatedAt: '2026-12-07T11:20:00.000Z',
    });
    delete collideRaw[`takehome_active_ref_v1:${slotKey}`];
    interleavedOnCounter = true;
    cMod2.savePlanToStorage(counterInterleaveStorage, {
      ...flowB,
      probeReference: collideRefB,
      updatedAt: '2026-12-07T11:20:00.000Z',
    });
    interleavedOnCounter = false;
    expect(JSON.parse(collideRaw[`takehome_flow_born_v1:${collideRefA}`]!).seq).toBe(1);
    expect(JSON.parse(collideRaw[`takehome_flow_born_v1:${collideRefB}`]!).seq).toBe(1);
    expect(collideRaw[`takehome_active_ref_v1:${slotKey}`]).toBe(collideRefB);
    expect(cMod2.loadPlanForSlot(counterInterleaveStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      collideRefB,
    );
    // Even if Tab 1 later edits `collideRefA` at `11:30`, `collideRefB` stays active!
    cMod1.savePlanToStorage(counterInterleaveStorage, {
      ...baseA,
      probeReference: collideRefA,
      updatedAt: '2026-12-07T11:30:00.000Z',
    });
    expect(cMod2.loadPlanForSlot(counterInterleaveStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      collideRefB,
    );

    // 6a. R21 High #1a: Completion timestamp `11:08` lands BEFORE `ambKey` via another isolated module whose quota
    // ONLY allows completion time (`done_ts` OR `completed_flow_v1`) and blocks `takehome_first_terminal_v1:`,
    // under BOTH forward AND reverse `Storage.key()` enumeration -> MUST preserve `11:08` completion (never lock AMBIGUOUS)!
    for (const reverseKeys of [false, true]) {
      for (const allowedDonePrefix of ['takehome_fact_done_ts_v1:', 'takehome_completed_flow_v1:'] as const) {
        const preDoneRef = `PreDone${reverseKeys ? 'Rev' : 'Fwd'}${allowedDonePrefix.includes('fact') ? 'Fact' : 'Flow'}11111111111111111111`;
        const preDoneRaw: Record<string, string> = {};
        vi.resetModules();
        const doneOnlyMod = await import('../plan-storage');
        const doneTimeOnlyStorage: StorageLike = {
          getItem: (k) => (k in preDoneRaw ? preDoneRaw[k]! : null),
          setItem: (k, v) => {
            if (!k.startsWith(allowedDonePrefix)) {
              throw new Error('QuotaExceededError');
            }
            preDoneRaw[k] = v;
          },
          get length() {
            return Object.keys(preDoneRaw).length;
          },
          key: (i) => (reverseKeys ? Object.keys(preDoneRaw).reverse()[i] : Object.keys(preDoneRaw)[i]) ?? null,
        };
        let preHookFired = false;
        const preAmbStorage: StorageLike = {
          getItem: (k) => (k in preDoneRaw ? preDoneRaw[k]! : null),
          setItem: (k, v) => {
            if (!preHookFired && k === `takehome_fact_ambiguous_v1:${preDoneRef}`) {
              preHookFired = true;
              // Completion lands BEFORE `preDoneRaw[ambKey] = v`, with `COMPLETED` terminal marker blocked by quota!
              doneOnlyMod.savePlanToStorage(doneTimeOnlyStorage, { ...doneA, probeReference: preDoneRef });
            }
            preDoneRaw[k] = v;
          },
          get length() {
            return Object.keys(preDoneRaw).length;
          },
          key: (i) => (reverseKeys ? Object.keys(preDoneRaw).reverse()[i] : Object.keys(preDoneRaw)[i]) ?? null,
        };
        const preRes = savePlanToStorage(preAmbStorage, { ...ambA, probeReference: preDoneRef });
        expect(preRes.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
        expect(getCompletedFlowTimestamp(preAmbStorage, preDoneRef)).toBe('2026-12-07T11:08:00.000Z');
      }
    }

    // 6b. R21 High #1b: Pre-existing phantom `takehome_first_terminal_v1:<ref> = 'COMPLETED'` (with 0 completion data),
    // AND quota REJECTS modifying `takehome_first_terminal_v1:` to `'AMBIGUOUS_PENDING'`, while `ambKey` persists FIRST
    // and a completion shard lands afterwards -> MUST stay `AMBIGUOUS` (phantom marker neutralized inside `ambKey`)!
    const lockedPhantomRef = 'LockedPhantomRef111111111111111111111111111';
    const lockedPhantomRaw: Record<string, string> = {
      [`takehome_first_terminal_v1:${lockedPhantomRef}`]: 'COMPLETED',
    };
    const lockedPhantomStorage: StorageLike = {
      getItem: (k) => (k in lockedPhantomRaw ? lockedPhantomRaw[k]! : null),
      setItem: (k, v) => {
        if (k.startsWith('takehome_first_terminal_v1:')) {
          throw new Error('QuotaExceededError');
        }
        lockedPhantomRaw[k] = v;
      },
      get length() {
        return Object.keys(lockedPhantomRaw).length;
      },
      key: (i) => Object.keys(lockedPhantomRaw)[i] ?? null,
    };
    savePlanToStorage(lockedPhantomStorage, { ...ambA, probeReference: lockedPhantomRef });
    // Now a completion shard lands AFTER `ambKey` while old phantom `'COMPLETED'` is still on disk
    lockedPhantomRaw[`takehome_fact_done_ts_v1:${lockedPhantomRef}:8`] = '2026-12-07T11:08:00.000Z';
    expect(getCompletedFlowTimestamp(lockedPhantomStorage, lockedPhantomRef)).toBeNull();
    expect(
      loadPlanForReference(
        lockedPhantomStorage,
        swapRoute.routeKey,
        '3000000000',
        lockedPhantomRef,
        undefined,
        { ...baseA, probeReference: lockedPhantomRef },
      )?.probeStatus,
    ).toBe('AMBIGUOUS');

    // 6c. R21 Medium #2: Same-ms leaf read-write interleaving where BOTH isolated modules read empty leaf `:L:<16-hex>`
    // (as well as `seq: 1` and identical 8-bit FNV-1a hash) so B's leaf write overwrites A's leaf entry ->
    // B (`collideRefB`, which starts with `'1'` < `'9'`) MUST still win `activeRefKey` and `loadPlanForSlot`!
    const leafInterleaveRaw: Record<string, string> = {};
    vi.resetModules();
    const leafMod1 = await import('../plan-storage');
    vi.resetModules();
    const leafMod2 = await import('../plan-storage');
    let forceEmptyLeafAndCounterRead = false;
    const leafInterleaveStorage: StorageLike = {
      getItem: (k) => {
        if (
          forceEmptyLeafAndCounterRead &&
          (k.startsWith('takehome_slot_seq_v1:') || k.startsWith(`takehome_slot_birth_v1:${slotKey}:L:`))
        ) {
          return null;
        }
        return k in leafInterleaveRaw ? leafInterleaveRaw[k]! : null;
      },
      setItem: (k, v) => {
        leafInterleaveRaw[k] = v;
      },
      get length() {
        return Object.keys(leafInterleaveRaw).length;
      },
      key: (i) => Object.keys(leafInterleaveRaw)[i] ?? null,
    };
    leafMod1.savePlanToStorage(leafInterleaveStorage, {
      ...baseA,
      probeReference: collideRefA,
      updatedAt: '2026-12-07T11:20:00.000Z',
    });
    // Force B to read empty counter (`seq: 1`) AND empty `:L:<16-hex>` leaf during its birth write, while `activeRefKey` still points to `collideRefA`!
    let leafReadsByB = 0;
    const bInterleavedView: StorageLike = {
      getItem: (k) => {
        if (k.startsWith('takehome_slot_seq_v1:')) return null;
        if (k === `takehome_active_ref_v1:${slotKey}` && leafReadsByB === 0) {
          // On B's initial `previousActiveRef` read, pretend A hasn't written `activeRefKey` yet (`maxObservedSlotSeq = 0` -> `seq: 1`),
          // while by B's final pointer comparison `activeRefKey` IS `collideRefA`!
          return null;
        }
        if (k.startsWith(`takehome_slot_birth_v1:${slotKey}:L:`)) {
          leafReadsByB += 1;
          if (leafReadsByB === 1) return null; // First read inside `writeSlotBirthTrieRef` sees empty leaf!
        }
        return k in leafInterleaveRaw ? leafInterleaveRaw[k]! : null;
      },
      setItem: (k, v) => {
        leafInterleaveRaw[k] = v;
      },
      get length() {
        return Object.keys(leafInterleaveRaw).length;
      },
      key: (i) => Object.keys(leafInterleaveRaw)[i] ?? null,
    };
    forceEmptyLeafAndCounterRead = false;
    leafMod2.savePlanToStorage(bInterleavedView, {
      ...flowB,
      probeReference: collideRefB,
      updatedAt: '2026-12-07T11:20:00.000Z',
    });
    expect(leafInterleaveRaw[`takehome_active_ref_v1:${slotKey}`]).toBe(collideRefB);
    expect(leafMod2.loadPlanForSlot(leafInterleaveStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      collideRefB,
    );

    // 6d. R21 Medium #3: Upgrade from R20 (`d465e26`) 18-hex birth trie leaf when B's `activeRefKey` write failed quota
    // (so `activeRefKey` still points to older Flow A) -> MUST read 18-hex birth trie and return Flow B!
    const hex18B = `${bornBMs.toString(16).padStart(12, '0')}0002${fnv8(flowB.probeReference).toString(16).padStart(2, '0')}`;
    const r20CompatRaw: Record<string, string> = {
      [`takehome_draft_v6:${slotKey}::${baseA.probeReference}`]: JSON.stringify(baseA),
      [`takehome_draft_v6:${slotKey}::${flowB.probeReference}`]: JSON.stringify(flowB),
      [`takehome_flow_born_v1:${baseA.probeReference}`]: JSON.stringify({ bornMs: bornAMs, seq: 1 }),
      [`takehome_flow_born_v1:${flowB.probeReference}`]: JSON.stringify({ bornMs: bornBMs, seq: 2 }),
      [`takehome_active_ref_v1:${slotKey}`]: baseA.probeReference,
      [`takehome_slot_birth_v1:${slotKey}:L:${hex18B}`]: flowB.probeReference,
    };
    for (let d = 1; d < 18; d += 1) {
      r20CompatRaw[`takehome_slot_birth_v1:${slotKey}:B:${hex18B.slice(0, d)}`] = '1';
    }
    vi.resetModules();
    const r20UpgradeMod = await import('../plan-storage');
    const r20CompatStorage = createMemoryStorage(r20CompatRaw);
    expect(r20UpgradeMod.loadPlanForSlot(r20CompatStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      flowB.probeReference,
    );

    // 7a. R22 High #1: Byte-length-capped quota (`v.length <= 24`, rejecting ANY +1 byte suffix like `|FIRST`!)
    // + `takehome_first_terminal_v1:` blocked by quota. `11:08` lands BEFORE `ambKey` via isolated module ->
    // MUST preserve `'2026-12-07T11:08:00.000Z'` under BOTH forward and reverse `Storage.key()` enumeration!
    for (const reverseKeys of [false, true]) {
      for (const allowedDonePrefix of ['takehome_fact_done_ts_v1:', 'takehome_completed_flow_v1:'] as const) {
        const byteCapRef = `ByteCap${reverseKeys ? 'Rev' : 'Fwd'}${allowedDonePrefix.includes('fact') ? 'Fact' : 'Flow'}111111111111111111`;
        const byteCapRaw: Record<string, string> = {};
        vi.resetModules();
        const byteCapDoneMod = await import('../plan-storage');
        const strict24ByteDoneStorage: StorageLike = {
          getItem: (k) => (k in byteCapRaw ? byteCapRaw[k]! : null),
          setItem: (k, v) => {
            // Strictly reject anything other than `allowedDonePrefix` OR any value > 24 chars!
            if (!k.startsWith(allowedDonePrefix) || v.length > 24) {
              throw new Error('QuotaExceededError');
            }
            byteCapRaw[k] = v;
          },
          get length() {
            return Object.keys(byteCapRaw).length;
          },
          key: (i) => (reverseKeys ? Object.keys(byteCapRaw).reverse()[i] : Object.keys(byteCapRaw)[i]) ?? null,
        };
        let firedPreAmb = false;
        const preAmbByteCapStorage: StorageLike = {
          getItem: (k) => (k in byteCapRaw ? byteCapRaw[k]! : null),
          setItem: (k, v) => {
            if (k.startsWith('takehome_first_terminal_v1:')) {
              throw new Error('QuotaExceededError');
            }
            if (!firedPreAmb && k === `takehome_fact_ambiguous_v1:${byteCapRef}`) {
              firedPreAmb = true;
              byteCapDoneMod.savePlanToStorage(strict24ByteDoneStorage, { ...doneA, probeReference: byteCapRef });
            }
            byteCapRaw[k] = v;
          },
          get length() {
            return Object.keys(byteCapRaw).length;
          },
          key: (i) => (reverseKeys ? Object.keys(byteCapRaw).reverse()[i] : Object.keys(byteCapRaw)[i]) ?? null,
        };
        const byteCapRes = savePlanToStorage(preAmbByteCapStorage, { ...ambA, probeReference: byteCapRef });
        expect(byteCapRes.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
        expect(getCompletedFlowTimestamp(preAmbByteCapStorage, byteCapRef)).toBe('2026-12-07T11:08:00.000Z');
      }
    }

    // 7b. R22 High #2: `ambKey` lands FIRST right before an already-prechecked completion writer persists
    // `takehome_completed_flow_v1:`, `takehome_completed_plan_v1:`, OR `takehome_done_plan_v6:` while
    // `takehome_first_terminal_v1:` is blocked by quota (tested both WITH and WITHOUT pre-existing phantom `COMPLETED`) ->
    // ALL 6 combinations MUST stay `AMBIGUOUS` (never flip to `'11:08'`)!
    for (const withPhantom of [false, true]) {
      for (const allowedCredPrefix of [
        'takehome_completed_flow_v1:',
        'takehome_completed_plan_v1:',
        'takehome_done_plan_v6:',
      ] as const) {
        const lateCredRef = `LateCred${withPhantom ? 'Ph' : 'No'}${allowedCredPrefix.slice(9, 19)}1111111111111111`;
        const lateCredRaw: Record<string, string> = withPhantom
          ? { [`takehome_first_terminal_v1:${lateCredRef}`]: 'COMPLETED' }
          : {};
        let ambInjectedBeforeCred = false;
        const lateCredStorage: StorageLike = {
          getItem: (k) => (k in lateCredRaw ? lateCredRaw[k]! : null),
          setItem: (k, v) => {
            if (!k.startsWith(allowedCredPrefix)) {
              throw new Error('QuotaExceededError');
            }
            if (!ambInjectedBeforeCred) {
              ambInjectedBeforeCred = true;
              // `ambKey` lands on disk FIRST before the credential write commits!
              lateCredRaw[`takehome_fact_ambiguous_v1:${lateCredRef}`] = JSON.stringify({
                checkedAt: '2026-12-07T11:05:00.000Z',
                detail: 'AMBIGUOUS landed before completion credential',
                ...(withPhantom ? { hadPhantomCompletedMarker: true } : {}),
              });
            }
            lateCredRaw[k] = v;
          },
          get length() {
            return Object.keys(lateCredRaw).length;
          },
          key: (i) => Object.keys(lateCredRaw)[i] ?? null,
        };
        const lateRes = savePlanToStorage(lateCredStorage, { ...doneA, probeReference: lateCredRef });
        expect(lateRes.probeStatus).toBe('AMBIGUOUS');
        expect(lateRes.remainderCompletedAt).toBeNull();
        expect(getCompletedFlowTimestamp(lateCredStorage, lateCredRef)).toBeNull();
        expect(
          loadPlanForReference(
            lateCredStorage,
            swapRoute.routeKey,
            '3000000000',
            lateCredRef,
            undefined,
            { ...baseA, probeReference: lateCredRef },
          )?.probeStatus,
        ).toBe('AMBIGUOUS');
      }
    }

    // 7c. R22 Medium #3: Upgrade from R20 (`d465e26`) with TWO same-millisecond, same-`seq: 1` 18-hex leaves
    // where B's 8-bit FNV-1a hash > A's 8-bit FNV-1a hash while `refB < refA` lexicographically AND B's
    // `activeRefKey` write failed quota -> MUST honor R20's 18-hex hash tie-breaker and load Flow B!
    const tieR20RefA = '9tieR20A111111111111111111111111111111111111';
    const hashA = fnv8(tieR20RefA);
    let tieR20RefB = '';
    for (let n = 100; n < 9999; n += 1) {
      const cand = `1tieR20B11111111111111111111111111111111${String(n).padStart(4, '0')}`;
      if (fnv8(cand) > hashA) {
        tieR20RefB = cand;
        break;
      }
    }
    expect(tieR20RefB.length).toBeGreaterThan(0);
    expect(tieR20RefB < tieR20RefA).toBe(true);
    const sameTieMs = Date.parse('2026-12-07T11:20:00.000Z');
    const hex16Tie = `${sameTieMs.toString(16).padStart(12, '0')}0001`;
    const hex18TieA = `${hex16Tie}${hashA.toString(16).padStart(2, '0')}`;
    const hex18TieB = `${hex16Tie}${fnv8(tieR20RefB).toString(16).padStart(2, '0')}`;
    const r20TieRaw: Record<string, string> = {
      [`takehome_draft_v6:${slotKey}::${tieR20RefA}`]: JSON.stringify({ ...baseA, probeReference: tieR20RefA }),
      [`takehome_draft_v6:${slotKey}::${tieR20RefB}`]: JSON.stringify({ ...flowB, probeReference: tieR20RefB }),
      [`takehome_flow_born_v1:${tieR20RefA}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_flow_born_v1:${tieR20RefB}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_active_ref_v1:${slotKey}`]: tieR20RefA,
      [`takehome_slot_birth_v1:${slotKey}:L:${hex18TieA}`]: tieR20RefA,
      [`takehome_slot_birth_v1:${slotKey}:L:${hex18TieB}`]: tieR20RefB,
    };
    for (const h18 of [hex18TieA, hex18TieB]) {
      for (let d = 1; d < 18; d += 1) {
        r20TieRaw[`takehome_slot_birth_v1:${slotKey}:B:${h18.slice(0, d)}`] = '1';
      }
    }
    vi.resetModules();
    const r20TieMod = await import('../plan-storage');
    const r20TieStorage = createMemoryStorage(r20TieRaw);
    expect(r20TieMod.loadPlanForSlot(r20TieStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      tieR20RefB,
    );

    // 8a. R23 High #1: Retrying or updating (`11:04` < `11:08`) an already pre-`ambKey`-sealed completion
    // after a losing `ambKey` exists (with `takehome_first_terminal_v1:` blocked by quota) MUST preserve its
    // `'t'` witness seal across ALL 4 completion prefixes (including ref-only `loadCompletedPlanByRef` on `done_plan_v6`)!
    const validSealRefs = [
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP1',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP2',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP3',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP4',
    ] as const;
    const completionPrefixes = [
      'takehome_done_plan_v6:',
      'takehome_completed_flow_v1:',
      'takehome_completed_plan_v1:',
      'takehome_fact_done_ts_v1:',
    ] as const;
    for (let idx = 0; idx < completionPrefixes.length; idx += 1) {
      const prefix = completionPrefixes[idx]!;
      const retrySealRef = validSealRefs[idx]!;
      const retrySealRaw: Record<string, string> = {};
      const retrySealStorage: StorageLike = {
        getItem: (k) => (k in retrySealRaw ? retrySealRaw[k]! : null),
        setItem: (k, v) => {
          if (!k.startsWith(prefix) && !k.startsWith('takehome_fact_ambiguous_v1:') && !k.startsWith('takehome_fallback_index_')) {
            throw new Error('QuotaExceededError');
          }
          retrySealRaw[k] = v;
        },
        get length() {
          return Object.keys(retrySealRaw).length;
        },
        key: (i) => Object.keys(retrySealRaw)[i] ?? null,
      };
      // 1. Completion `11:08` lands and seals BEFORE `ambKey`.
      const firstDone = savePlanToStorage(retrySealStorage, { ...doneA, probeReference: retrySealRef });
      expect(firstDone.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
      // 2. Late losing `ambKey` lands on disk (without `takehome_first_terminal_v1:`).
      retrySealRaw[`takehome_fact_ambiguous_v1:${retrySealRef}`] = JSON.stringify({
        checkedAt: '2026-12-07T11:09:00.000Z',
        detail: 'Late ambiguous after sealed completion',
      });
      // 3. Same-timestamp retry AND earlier-timestamp (`11:04`) update MUST BOTH preserve the pre-amb seal!
      const retriedSame = savePlanToStorage(retrySealStorage, {
        ...doneA,
        probeReference: retrySealRef,
        remainderSentSignature: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d11111111111111111111111111111111111111111111',
      });
      expect(retriedSame.probeStatus).not.toBe('AMBIGUOUS');
      expect(retriedSame.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');

      const retriedEarlier = savePlanToStorage(retrySealStorage, {
        ...doneA,
        probeReference: retrySealRef,
        remainderCompletedAt: '2026-12-07T11:04:00.000Z',
      });
      expect(retriedEarlier.probeStatus).not.toBe('AMBIGUOUS');
      expect(retriedEarlier.remainderCompletedAt).toBe('2026-12-07T11:04:00.000Z');
      expect(getCompletedFlowTimestamp(retrySealStorage, retrySealRef)).toBe('2026-12-07T11:04:00.000Z');
      if (prefix === 'takehome_done_plan_v6:' || prefix === 'takehome_completed_plan_v1:') {
        expect(loadCompletedPlanByRef(retrySealStorage, retrySealRef)?.remainderCompletedAt).toBe(
          '2026-12-07T11:04:00.000Z',
        );
      }
      expect(loadCompletedFlowsFromStorage(retrySealStorage)[retrySealRef]).toBe('2026-12-07T11:04:00.000Z');
    }

    // 8b. R23 High #2: Caller-supplied RFC-3339 lowercase `'t'` timestamp (`2026-12-07t11:08:00.000Z`) arriving
    // AFTER `ambKey` has already persisted MUST be normalized at entry and NEVER mistaken for an internal pre-amb seal!
    const validSpoofRefs = [
      '6dM4Tq2xY7kLp9vN3rW8sB1cH5jF4gD2zQ9aE7mK3pR5',
      '6dM4Tq2xY7kLp9vN3rW8sB1cH5jF4gD2zQ9aE7mK3pR6',
      '6dM4Tq2xY7kLp9vN3rW8sB1cH5jF4gD2zQ9aE7mK3pR7',
      '6dM4Tq2xY7kLp9vN3rW8sB1cH5jF4gD2zQ9aE7mK3pR8',
    ] as const;
    for (let idx = 0; idx < completionPrefixes.length; idx += 1) {
      const prefix = completionPrefixes[idx]!;
      const spoofRef = validSpoofRefs[idx]!;
      const spoofRaw: Record<string, string> = {};
      let ambInjected = false;
      const spoofStorage: StorageLike = {
        getItem: (k) => (k in spoofRaw ? spoofRaw[k]! : null),
        setItem: (k, v) => {
          if (!ambInjected && k.startsWith(prefix)) {
            ambInjected = true;
            spoofRaw[`takehome_fact_ambiguous_v1:${spoofRef}`] = JSON.stringify({
              checkedAt: '2026-12-07T11:07:30.000Z',
              detail: 'Ambiguous won before caller-supplied lowercase t write',
            });
          }
          if (!k.startsWith(prefix)) {
            throw new Error('QuotaExceededError');
          }
          spoofRaw[k] = v;
        },
        get length() {
          return Object.keys(spoofRaw).length;
        },
        key: (i) => Object.keys(spoofRaw)[i] ?? null,
      };
      const spoofRes = savePlanToStorage(spoofStorage, {
        ...doneA,
        probeReference: spoofRef,
        remainderCompletedAt: '2026-12-07t11:08:00.000Z',
      });
      expect(spoofRes.probeStatus).toBe('AMBIGUOUS');
      expect(spoofRes.remainderCompletedAt).toBeNull();
      expect(getCompletedFlowTimestamp(spoofStorage, spoofRef)).toBeNull();
    }

    // 8c. R23 Medium #3:
    // (i) Re-saving older R20 flow `tieR20RefA` after upgrade MUST NOT backfill a partial 16-hex leaf that hijacks `tieR20RefB`!
    r20TieMod.savePlanToStorage(r20TieStorage, {
      ...baseA,
      probeReference: tieR20RefA,
      updatedAt: '2026-12-07T11:35:00.000Z',
    });
    expect(r20TieMod.loadPlanForSlot(r20TieStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      tieR20RefB,
    );
    // (ii) Pre-upgrade R20 state where ONLY older `tieR20RefA` persisted an 18-hex leaf while newer `tieR20RefB`
    // (`fnv8(B) > fnv8(A)`) failed leaf quota and persisted `activeRefKey = tieR20RefB` -> MUST still select `tieR20RefB`!
    const single18Raw: Record<string, string> = {
      [`takehome_draft_v6:${slotKey}::${tieR20RefA}`]: JSON.stringify({ ...baseA, probeReference: tieR20RefA }),
      [`takehome_draft_v6:${slotKey}::${tieR20RefB}`]: JSON.stringify({ ...flowB, probeReference: tieR20RefB }),
      [`takehome_flow_born_v1:${tieR20RefA}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_flow_born_v1:${tieR20RefB}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_active_ref_v1:${slotKey}`]: tieR20RefB,
      [`takehome_slot_birth_v1:${slotKey}:L:${hex18TieA}`]: tieR20RefA,
    };
    for (let d = 1; d < 18; d += 1) {
      single18Raw[`takehome_slot_birth_v1:${slotKey}:B:${hex18TieA.slice(0, d)}`] = '1';
    }
    const single18Storage = createMemoryStorage(single18Raw);
    expect(r20TieMod.loadPlanForSlot(single18Storage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      tieR20RefB,
    );

    // 8d. R23 Low #4: `loadCompletedFlowsFromStorage` normalizes sealed lowercase `'t'` on `completed_flow_v1` to `'T'`!
    const normMapRaw: Record<string, string> = {
      'takehome_completed_flow_v1:5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP9': '2026-12-07t11:08:00.000Z',
    };
    const normMapStorage: StorageLike = {
      getItem: (k) => (k in normMapRaw ? normMapRaw[k]! : null),
      setItem: (k, v) => {
        normMapRaw[k] = v;
      },
      get length() {
        return Object.keys(normMapRaw).length;
      },
      key: (i) => Object.keys(normMapRaw)[i] ?? null,
    };
    expect(loadCompletedFlowsFromStorage(normMapStorage)['5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP9']).toBe(
      '2026-12-07T11:08:00.000Z',
    );

    // 9a. R24 High #1a: Interleaved writer seals `11:08` + `ambKey` lands MID-SAVE (after initial pre-amb check,
    // right when `savePlanToStorage(11:04)` reads `doneKey` / `readAttestedFact`) while quota ONLY allows `done_plan_v6:`!
    const midSaveSealRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPa';
    const midSaveDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', midSaveSealRef);
    const midSaveRaw: Record<string, string> = {};
    let midInterleaved = false;
    let inInnerWriter = false;
    let sawInitialDoneKeyRead = false;
    const midSaveStorage: StorageLike = {
      getItem: (k) => {
        if (!inInnerWriter && k === midSaveDoneKey && !(k in midSaveRaw)) {
          sawInitialDoneKeyRead = true;
        }
        if (
          sawInitialDoneKeyRead &&
          !midInterleaved &&
          !inInnerWriter &&
          k.startsWith('takehome_fact_attested_v1:') &&
          k.includes(midSaveSealRef)
        ) {
          // Fires right AFTER `doneKey` was initially read as `null` inside `savePlanToStorage`'s `doneKey` block!
          midInterleaved = true;
          inInnerWriter = true;
          savePlanToStorage(midSaveStorage, { ...doneA, probeReference: midSaveSealRef });
          midSaveRaw[`takehome_fact_ambiguous_v1:${midSaveSealRef}`] = JSON.stringify({
            checkedAt: '2026-12-07T11:09:00.000Z',
            detail: 'Interleaved ambiguous after 11:08 sealed mid-save',
          });
          inInnerWriter = false;
        }
        return k in midSaveRaw ? midSaveRaw[k]! : null;
      },
      setItem: (k, v) => {
        if (!k.startsWith('takehome_done_plan_v6:') && !k.startsWith('takehome_fact_ambiguous_v1:')) {
          throw new Error('QuotaExceededError');
        }
        midSaveRaw[k] = v;
      },
      get length() {
        return Object.keys(midSaveRaw).length;
      },
      key: (i) => Object.keys(midSaveRaw)[i] ?? null,
    };
    const midSaveRes = savePlanToStorage(midSaveStorage, {
      ...doneA,
      probeReference: midSaveSealRef,
      remainderCompletedAt: '2026-12-07T11:04:00.000Z',
    });
    expect(midInterleaved).toBe(true);
    expect(midSaveRes.probeStatus).not.toBe('AMBIGUOUS');
    expect(midSaveRes.remainderCompletedAt).toBe('2026-12-07T11:04:00.000Z');
    expect(getCompletedFlowTimestamp(midSaveStorage, midSaveSealRef)).toBe('2026-12-07T11:04:00.000Z');
    expect(loadCompletedPlanByRef(midSaveStorage, midSaveSealRef)?.remainderCompletedAt).toBe(
      '2026-12-07T11:04:00.000Z',
    );
    expect(loadCompletedFlowsFromStorage(midSaveStorage)[midSaveSealRef]).toBe('2026-12-07T11:04:00.000Z');

    // 9b. R24 High #1b: Only `flowKey` sealed before `ambKey`, then quota restores `planKey` (while `done_ts` still
    // fails quota): newly written `planKey` MUST ALSO carry the `'t'` seal (not `'T'`), surviving `flowKey` eviction!
    const crossKeySealRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPb';
    const crossKeyRaw: Record<string, string> = {};
    let allowPlanKey = false;
    const crossKeyStorage: StorageLike = {
      getItem: (k) => (k in crossKeyRaw ? crossKeyRaw[k]! : null),
      setItem: (k, v) => {
        const okFlow = k.startsWith('takehome_completed_flow_v1:');
        const okPlan = allowPlanKey && k.startsWith('takehome_completed_plan_v1:');
        if (!okFlow && !okPlan) {
          throw new Error('QuotaExceededError');
        }
        crossKeyRaw[k] = v;
      },
      get length() {
        return Object.keys(crossKeyRaw).length;
      },
      key: (i) => Object.keys(crossKeyRaw)[i] ?? null,
    };
    savePlanToStorage(crossKeyStorage, { ...doneA, probeReference: crossKeySealRef });
    crossKeyRaw[`takehome_fact_ambiguous_v1:${crossKeySealRef}`] = JSON.stringify({
      checkedAt: '2026-12-07T11:09:00.000Z',
      detail: 'Late ambiguous after flowKey sealed',
    });
    allowPlanKey = true;
    savePlanToStorage(crossKeyStorage, { ...doneA, probeReference: crossKeySealRef });
    const rawPlanAfterRestore = crossKeyRaw[`takehome_completed_plan_v1:${crossKeySealRef}`]!;
    expect(JSON.parse(rawPlanAfterRestore).remainderCompletedAt).toBe('2026-12-07t11:08:00.000Z');
    delete crossKeyRaw[`takehome_completed_flow_v1:${crossKeySealRef}`];
    expect(getCompletedFlowTimestamp(crossKeyStorage, crossKeySealRef)).toBe('2026-12-07T11:08:00.000Z');

    // 9c. R24 Medium #2: Two R20 flows at same `(bornMs, seq)` where A (`hashA`) holds `activeRefKey` and NO 18-hex leaf,
    // while B (`hashB > hashA`) holds the ONLY 18-hex leaf (even without `:B:${hex16}`): re-saving A MUST keep B active!
    const asym18Raw: Record<string, string> = {
      [`takehome_draft_v6:${slotKey}::${tieR20RefA}`]: JSON.stringify({ ...baseA, probeReference: tieR20RefA }),
      [`takehome_draft_v6:${slotKey}::${tieR20RefB}`]: JSON.stringify({ ...flowB, probeReference: tieR20RefB }),
      [`takehome_flow_born_v1:${tieR20RefA}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_flow_born_v1:${tieR20RefB}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_active_ref_v1:${slotKey}`]: tieR20RefA,
      [`takehome_slot_birth_v1:${slotKey}:L:${hex18TieB}`]: tieR20RefB,
    };
    for (let d = 1; d < 16; d += 1) {
      asym18Raw[`takehome_slot_birth_v1:${slotKey}:B:${hex18TieB.slice(0, d)}`] = '1';
    }
    // Intentionally omit depth-16 `:B:${hex16Tie}` AND still keep `:B:${hex18TieB.slice(0, 17)}` + `:B:${hex16Tie}` tested both ways:
    const asym18WithB16 = createMemoryStorage({
      ...asym18Raw,
      [`takehome_slot_birth_v1:${slotKey}:B:${hex16Tie}`]: '1',
      [`takehome_slot_birth_v1:${slotKey}:B:${hex18TieB.slice(0, 17)}`]: '1',
    });
    expect(r20TieMod.loadPlanForSlot(asym18WithB16, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      tieR20RefB,
    );
    r20TieMod.savePlanToStorage(asym18WithB16, {
      ...baseA,
      probeReference: tieR20RefA,
      updatedAt: '2026-12-07T11:40:00.000Z',
    });
    expect(r20TieMod.loadPlanForSlot(asym18WithB16, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      tieR20RefB,
    );
    // Even if `:L:${hex16Tie}` was already backfilled with ONLY `tieR20RefA`, B's 18-hex leaf (`hashB > hashA`) STILL wins!
    const asym18Backfilled = createMemoryStorage({
      ...asym18Raw,
      [`takehome_slot_birth_v1:${slotKey}:B:${hex16Tie}`]: '1',
      [`takehome_slot_birth_v1:${slotKey}:B:${hex18TieB.slice(0, 17)}`]: '1',
      [`takehome_slot_birth_v1:${slotKey}:L:${hex16Tie}`]: tieR20RefA,
    });
    expect(r20TieMod.loadPlanForSlot(asym18Backfilled, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      tieR20RefB,
    );
    // And even when `:B:${hex16Tie}` was missing from quota and A is re-saved directly on live `asym18NoB16.store`, B STILL wins!
    const asym18NoB16 = createMemoryStorage({
      ...asym18Raw,
      [`takehome_slot_birth_v1:${slotKey}:B:${hex18TieB.slice(0, 17)}`]: '1',
    });
    expect(asym18NoB16.store[`takehome_slot_birth_v1:${slotKey}:B:${hex16Tie}`]).toBeUndefined();
    r20TieMod.savePlanToStorage(asym18NoB16, {
      ...baseA,
      probeReference: tieR20RefA,
      updatedAt: '2026-12-07T11:45:00.000Z',
    });
    expect(asym18NoB16.store[`takehome_slot_birth_v1:${slotKey}:L:${hex16Tie}`]).toBeUndefined();
    asym18NoB16.store[`takehome_slot_birth_v1:${slotKey}:B:${hex16Tie}`] = '1';
    expect(r20TieMod.loadPlanForSlot(asym18NoB16, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      tieR20RefB,
    );

    // 9d. R24 Medium #3: Storage adapter where `getItem(doneKey)` throws while `doneKey` is confirmed absent
    // and `setItem(doneKey)` succeeds MUST NOT throw an uncaught error out of `savePlanToStorage`!
    const secErrRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPc';
    const secErrDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', secErrRef);
    const secErrRaw: Record<string, string> = {};
    const secErrStorage: StorageLike = {
      getItem: (k) => {
        if (k === secErrDoneKey) {
          throw new Error('ReadError: blocked doneKey read');
        }
        return k in secErrRaw ? secErrRaw[k]! : null;
      },
      setItem: (k, v) => {
        secErrRaw[k] = v;
      },
      get length() {
        return Object.keys(secErrRaw).length;
      },
      key: (i) => Object.keys(secErrRaw)[i] ?? null,
    };
    const secSaved = savePlanToStorage(secErrStorage, { ...doneA, probeReference: secErrRef });
    expect(secSaved.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');
    expect(secErrRaw[secErrDoneKey]).toBeDefined();

    // 10a. R25 Medium #1: Re-read & merge before 2nd sealing `setItem` on `doneKey` AND `planKey` so an inner
    // `11:04` completion saved between the outer writer's 1st unsealed `11:08` write and 2nd sealing write is NEVER overwritten!
    const nestedSealRefs = [
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPd',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPe',
    ] as const;
    const nestedPrefixes = ['takehome_done_plan_v6:', 'takehome_completed_plan_v1:'] as const;
    for (let idx = 0; idx < nestedPrefixes.length; idx += 1) {
      const prefix = nestedPrefixes[idx]!;
      const nestedRef = nestedSealRefs[idx]!;
      const nestedRaw: Record<string, string> = {};
      let firstSetFired = false;
      let inNestedSave = false;
      const nestedStorage: StorageLike = {
        getItem: (k) => (k in nestedRaw ? nestedRaw[k]! : null),
        setItem: (k, v) => {
          if (!k.startsWith(prefix)) {
            throw new Error('QuotaExceededError');
          }
          nestedRaw[k] = v;
          if (!firstSetFired && !inNestedSave) {
            firstSetFired = true;
            inNestedSave = true;
            savePlanToStorage(nestedStorage, {
              ...doneA,
              probeReference: nestedRef,
              remainderCompletedAt: '2026-12-07T11:04:00.000Z',
            });
            inNestedSave = false;
          }
        },
        get length() {
          return Object.keys(nestedRaw).length;
        },
        key: (i) => Object.keys(nestedRaw)[i] ?? null,
      };
      const outerRes = savePlanToStorage(nestedStorage, { ...doneA, probeReference: nestedRef });
      expect(outerRes.remainderCompletedAt).toBe('2026-12-07T11:04:00.000Z');
      expect(getCompletedFlowTimestamp(nestedStorage, nestedRef)).toBe('2026-12-07T11:04:00.000Z');
      expect(loadCompletedPlanByRef(nestedStorage, nestedRef)?.remainderCompletedAt).toBe(
        '2026-12-07T11:04:00.000Z',
      );
    }

    // 10b. R25 Medium #2: Transitive total order across mixed 16-hex leaf (`A\nB`) + 18-hex leaf (`C`) at same `(bornMs, seq)`
    // with `fnv8(A) > fnv8(C) > fnv8(B)` -> `loadPlanForSlot` MUST select `B` regardless of whether `activeRefKey` is `B`, `A`, or `C`!
    let mixRefA = '';
    let mixRefC = '';
    let mixRefB = '';
    for (let n = 100; n < 9999; n += 1) {
      const cand = `5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshp${String(n).padStart(4, '1').replace(/0/g, '2')}`;
      if (!isValidSolanaAddress(cand)) continue;
      const h = fnv8(cand);
      if (!mixRefB && h < 80) mixRefB = cand;
      else if (!mixRefC && h >= 100 && h <= 160) mixRefC = cand;
      else if (!mixRefA && h > 190) mixRefA = cand;
      if (mixRefA && mixRefB && mixRefC) break;
    }
    expect(fnv8(mixRefA)).toBeGreaterThan(fnv8(mixRefC));
    expect(fnv8(mixRefC)).toBeGreaterThan(fnv8(mixRefB));
    const hex18MixC = `${hex16Tie}${fnv8(mixRefC).toString(16).padStart(2, '0')}`;
    for (const ptrCand of [mixRefB, mixRefA, mixRefC]) {
      const mixRaw: Record<string, string> = {
        [`takehome_draft_v6:${slotKey}::${mixRefA}`]: JSON.stringify({ ...baseA, probeReference: mixRefA }),
        [`takehome_draft_v6:${slotKey}::${mixRefB}`]: JSON.stringify({ ...flowB, probeReference: mixRefB }),
        [`takehome_draft_v6:${slotKey}::${mixRefC}`]: JSON.stringify({ ...baseA, probeReference: mixRefC }),
        [`takehome_flow_born_v1:${mixRefA}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
        [`takehome_flow_born_v1:${mixRefB}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
        [`takehome_flow_born_v1:${mixRefC}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
        [`takehome_active_ref_v1:${slotKey}`]: ptrCand,
        [`takehome_slot_birth_v1:${slotKey}:L:${hex16Tie}`]: `${mixRefA}\n${mixRefB}`,
        [`takehome_slot_birth_v1:${slotKey}:L:${hex18MixC}`]: mixRefC,
      };
      for (let d = 1; d < 18; d += 1) {
        mixRaw[`takehome_slot_birth_v1:${slotKey}:B:${hex18MixC.slice(0, d)}`] = '1';
      }
      vi.resetModules();
      const mixMod = await import('../plan-storage');
      const mixStore = createMemoryStorage(mixRaw);
      expect(mixMod.loadPlanForSlot(mixStore, swapRoute.routeKey, '3000000000')?.probeReference).toBe(mixRefB);
    }

    // 10c. R25 Medium #3: When a flow is ALREADY recorded in `:L:${hex16}` with missing depth-15 `:B:` ancestor marker
    // AND a stale depth-16 `:B:${hex16}` marker exists alongside stale `activeRefKey`, re-saving repairs `:B:` ancestors!
    const repairRaw: Record<string, string> = {
      [`takehome_draft_v6:${slotKey}::${mixRefA}`]: JSON.stringify({ ...baseA, probeReference: mixRefA }),
      [`takehome_draft_v6:${slotKey}::${mixRefB}`]: JSON.stringify({ ...flowB, probeReference: mixRefB }),
      [`takehome_flow_born_v1:${mixRefA}`]: JSON.stringify({ bornMs: sameTieMs - 5000, seq: 1 }),
      [`takehome_flow_born_v1:${mixRefB}`]: JSON.stringify({ bornMs: sameTieMs, seq: 2 }),
      [`takehome_active_ref_v1:${slotKey}`]: mixRefA,
    };
    const hex16RepairB = `${sameTieMs.toString(16).padStart(12, '0')}0002`;
    repairRaw[`takehome_slot_birth_v1:${slotKey}:L:${hex16RepairB}`] = mixRefB;
    for (let d = 1; d < 15; d += 1) {
      repairRaw[`takehome_slot_birth_v1:${slotKey}:B:${hex16RepairB.slice(0, d)}`] = '1';
    }
    // Depth-15 `:B:` is missing while stale depth-16 `:B:${hex16RepairB}` exists:
    repairRaw[`takehome_slot_birth_v1:${slotKey}:B:${hex16RepairB}`] = '1';
    const repairStore = createMemoryStorage(repairRaw);
    savePlanToStorage(repairStore, {
      ...flowB,
      probeReference: mixRefB,
      updatedAt: '2026-12-07T11:50:00.000Z',
    });
    vi.resetModules();
    const freshRepairMod = await import('../plan-storage');
    repairStore.store[`takehome_active_ref_v1:${slotKey}`] = mixRefA;
    expect(freshRepairMod.loadPlanForSlot(repairStore, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
      mixRefB,
    );

    // 10d. R25 Medium #4: Transient `getItem(doneKey)` error when `doneKey` ALREADY holds an earlier `11:04` receipt
    // MUST NOT overwrite the existing `11:04` receipt with `11:08`!
    const preserveErrRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPf';
    const preserveDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', preserveErrRef);
    const preserveRaw: Record<string, string> = {};
    let throwOnDoneRead = false;
    const preserveStorage: StorageLike = {
      getItem: (k) => {
        if (throwOnDoneRead && k === preserveDoneKey) {
          throw new Error('ReadError: transient doneKey read failure');
        }
        return k in preserveRaw ? preserveRaw[k]! : null;
      },
      setItem: (k, v) => {
        if (k !== preserveDoneKey) {
          throw new Error('QuotaExceededError');
        }
        preserveRaw[k] = v;
      },
      get length() {
        return Object.keys(preserveRaw).length;
      },
      key: (i) => Object.keys(preserveRaw)[i] ?? null,
    };
    savePlanToStorage(preserveStorage, {
      ...doneA,
      probeReference: preserveErrRef,
      remainderCompletedAt: '2026-12-07T11:04:00.000Z',
    });
    throwOnDoneRead = true;
    expect(() =>
      savePlanToStorage(preserveStorage, {
        ...doneA,
        probeReference: preserveErrRef,
        remainderCompletedAt: '2026-12-07T11:08:00.000Z',
      }),
    ).not.toThrow();
    throwOnDoneRead = false;
    expect(loadPlanForSlot(preserveStorage, swapRoute.routeKey, '3000000000')?.remainderCompletedAt).toBe(
      '2026-12-07T11:04:00.000Z',
    );
    expect(loadCompletedPlanByRef(preserveStorage, preserveErrRef)?.remainderCompletedAt).toBe(
      '2026-12-07T11:04:00.000Z',
    );

    // 11a. R26 Medium #1: Inner `11:04` completion saved DURING the final `ambKey` check right before the 2nd
    // sealing `setItem` across ALL 4 completion prefixes (`done_plan_v6`, `completed_plan_v1`, `completed_flow_v1`,
    // `fact_done_ts_v1`) MUST re-verify and preserve `11:04` (never overwriting back to `11:08`)!
    const ambHookRefs = [
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPg',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPh',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPj',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPk',
    ] as const;
    for (let idx = 0; idx < completionPrefixes.length; idx += 1) {
      const prefix = completionPrefixes[idx]!;
      const ambHookRef = ambHookRefs[idx]!;
      const ambHookRaw: Record<string, string> = {};
      let firstUnsealedStored = false;
      let postStoreTargetReads = 0;
      let ambHookFired = false;
      let inInner = false;
      const isAllowedTargetKey = (k: string) =>
        prefix === 'takehome_fact_done_ts_v1:' ? k.startsWith(prefix) && k.endsWith(':0') : k.startsWith(prefix);
      // `completed_flow_v1` and `completed_plan_v1` perform 1 immediate `verified` read right after `setItem`
      // before entering the sealing loop, so their `prevSnap` read inside the sealing loop is post-store read #2!
      const requiredPostStoreReads =
        prefix === 'takehome_completed_flow_v1:' || prefix === 'takehome_completed_plan_v1:' ? 2 : 1;
      const ambHookStorage: StorageLike = {
        getItem: (k) => {
          if (!inInner && firstUnsealedStored && isAllowedTargetKey(k)) {
            postStoreTargetReads += 1;
          }
          if (
            !inInner &&
            !ambHookFired &&
            postStoreTargetReads >= requiredPostStoreReads &&
            k === `takehome_fact_ambiguous_v1:${ambHookRef}`
          ) {
            ambHookFired = true;
            inInner = true;
            savePlanToStorage(ambHookStorage, {
              ...doneA,
              probeReference: ambHookRef,
              remainderCompletedAt: '2026-12-07T11:04:00.000Z',
            });
            inInner = false;
          }
          return k in ambHookRaw ? ambHookRaw[k]! : null;
        },
        setItem: (k, v) => {
          if (!isAllowedTargetKey(k)) {
            throw new Error('QuotaExceededError');
          }
          ambHookRaw[k] = v;
          if (!inInner) {
            firstUnsealedStored = true;
          }
        },
        get length() {
          return Object.keys(ambHookRaw).length;
        },
        key: (i) => Object.keys(ambHookRaw)[i] ?? null,
      };
      const ambHookOut = savePlanToStorage(ambHookStorage, { ...doneA, probeReference: ambHookRef });
      expect(ambHookFired).toBe(true);
      expect(ambHookOut.remainderCompletedAt).toBe('2026-12-07T11:04:00.000Z');
      expect(getCompletedFlowTimestamp(ambHookStorage, ambHookRef)).toBe('2026-12-07T11:04:00.000Z');
      for (const rawVal of Object.values(ambHookRaw)) {
        expect(rawVal).toContain('2026-12-07t11:04:00.000Z');
      }
    }

    // 11b. R26 Medium #2: Sole 16-hex leaf (`mixRefB`) + residual `:B:${hex16Tie}` branch marker with ZERO 18-hex
    // leaves + stale `activeRefKey` (`mixRefA`, whose hash > `mixRefB`'s hash) MUST still select `mixRefB`!
    const orphanBranchRaw: Record<string, string> = {
      [`takehome_draft_v6:${slotKey}::${mixRefA}`]: JSON.stringify({ ...baseA, probeReference: mixRefA }),
      [`takehome_draft_v6:${slotKey}::${mixRefB}`]: JSON.stringify({ ...flowB, probeReference: mixRefB }),
      [`takehome_flow_born_v1:${mixRefA}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_flow_born_v1:${mixRefB}`]: JSON.stringify({ bornMs: sameTieMs, seq: 1 }),
      [`takehome_active_ref_v1:${slotKey}`]: mixRefA,
      [`takehome_slot_birth_v1:${slotKey}:L:${hex16Tie}`]: mixRefB,
      [`takehome_slot_birth_v1:${slotKey}:B:${hex16Tie}`]: '1',
    };
    for (let d = 1; d < 16; d += 1) {
      orphanBranchRaw[`takehome_slot_birth_v1:${slotKey}:B:${hex16Tie.slice(0, d)}`] = '1';
    }
    vi.resetModules();
    const orphanBranchMod = await import('../plan-storage');
    expect(
      orphanBranchMod.loadPlanForSlot(createMemoryStorage(orphanBranchRaw), swapRoute.routeKey, '3000000000')
        ?.probeReference,
    ).toBe(mixRefB);

    // 11c. R26 Medium #3: Incomplete enumeration (`key(i)` returning `null` at a valid index OR `length` shrinking
    // mid-enumeration inside `canConfirmKeyAbsentWithoutGetItem`) when `doneKey` temporarily fails `getItem` MUST fail closed!
    for (const mode of ['sparse-null', 'shrink-mid-scan'] as const) {
      const enumErrRef =
        mode === 'sparse-null'
          ? '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPm'
          : '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPn';
      const enumDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', enumErrRef);
      const enumRaw: Record<string, string> = {
        dummy_first_key: '1',
      };
      let failDoneRead = false;
      let pastPersistIndependent = false;
      let armedConfirmScan = false;
      const enumStorage: StorageLike = {
        getItem: (k) => {
          if (failDoneRead && pastPersistIndependent && k === enumDoneKey) {
            armedConfirmScan = true;
            throw new Error('ReadError: transient doneKey failure');
          }
          return k in enumRaw ? enumRaw[k]! : null;
        },
        setItem: (k, v) => {
          if (failDoneRead && k.startsWith('takehome_completed_plan_v1:')) {
            pastPersistIndependent = true;
          }
          if (k !== enumDoneKey) {
            throw new Error('QuotaExceededError');
          }
          enumRaw[k] = v;
        },
        get length() {
          return Object.keys(enumRaw).length;
        },
        key: (i) => {
          if (armedConfirmScan && mode === 'sparse-null' && i === 1) {
            return null;
          }
          if (armedConfirmScan && mode === 'shrink-mid-scan' && i === 0 && 'dummy_first_key' in enumRaw) {
            const k0 = Object.keys(enumRaw)[0] ?? null;
            delete enumRaw.dummy_first_key;
            return k0;
          }
          return Object.keys(enumRaw)[i] ?? null;
        },
      };
      savePlanToStorage(enumStorage, {
        ...doneA,
        probeReference: enumErrRef,
        remainderCompletedAt: '2026-12-07T11:04:00.000Z',
      });
      failDoneRead = true;
      pastPersistIndependent = false;
      armedConfirmScan = false;
      savePlanToStorage(enumStorage, {
        ...doneA,
        probeReference: enumErrRef,
        remainderCompletedAt: '2026-12-07T11:08:00.000Z',
      });
      expect(armedConfirmScan).toBe(true);
      failDoneRead = false;
      armedConfirmScan = false;
      expect(loadCompletedPlanByRef(enumStorage, enumErrRef)?.remainderCompletedAt).toBe(
        '2026-12-07T11:04:00.000Z',
      );
    }

    const isDirectCallFromWriter = (writerFnName: string) => {
      const stack = new Error().stack ?? '';
      return (
        stack.includes(writerFnName) &&
        !stack.includes('hasRawCompletionOnDisk') &&
        !stack.includes('inspectRawCompletionPresence') &&
        !stack.includes('hasPreAmbCompletionEvidence') &&
        !stack.includes('resolveCanonicalCompletionForRef') &&
        !stack.includes('readAllPerFlowRecordsForRefInSlot') &&
        !stack.includes('readDirectFlowTombstone') &&
        !stack.includes('readSinglePlanItem')
      );
    };

    // 12a. R27 Medium #1: First-write `ambKey` query interleaving directly inside `writeTrieAndShardDoneTimestamp`
    // (`shardKey`) AND `persistIndependentCompletion` (`flowKey`) MUST re-read target key and preserve inner `11:04`!
    for (const mode of ['shard-only', 'flow-only'] as const) {
      const firstAmbRef =
        mode === 'shard-only'
          ? '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPp'
          : '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPq';
      const writerFn =
        mode === 'shard-only' ? 'writeTrieAndShardDoneTimestamp' : 'persistIndependentCompletion';
      const firstAmbRaw: Record<string, string> = {};
      let sawDirectInitialRead = false;
      let firstAmbHookFired = false;
      let inInnerFirst = false;
      const isAllowedFirst = (k: string) =>
        mode === 'shard-only'
          ? k.startsWith('takehome_fact_done_ts_v1:') && k.endsWith(':0')
          : k.startsWith('takehome_completed_flow_v1:');
      const firstAmbStorage: StorageLike = {
        getItem: (k) => {
          if (!inInnerFirst && isAllowedFirst(k) && isDirectCallFromWriter(writerFn)) {
            sawDirectInitialRead = true;
          }
          if (
            !inInnerFirst &&
            !firstAmbHookFired &&
            sawDirectInitialRead &&
            k === `takehome_fact_ambiguous_v1:${firstAmbRef}` &&
            (new Error().stack ?? '').includes(writerFn)
          ) {
            firstAmbHookFired = true;
            inInnerFirst = true;
            savePlanToStorage(firstAmbStorage, {
              ...doneA,
              probeReference: firstAmbRef,
              remainderCompletedAt: '2026-12-07T11:04:00.000Z',
            });
            inInnerFirst = false;
          }
          return k in firstAmbRaw ? firstAmbRaw[k]! : null;
        },
        setItem: (k, v) => {
          if (!isAllowedFirst(k)) {
            throw new Error('QuotaExceededError');
          }
          firstAmbRaw[k] = v;
        },
        get length() {
          return Object.keys(firstAmbRaw).length;
        },
        key: (i) => Object.keys(firstAmbRaw)[i] ?? null,
      };
      const firstAmbRes = savePlanToStorage(firstAmbStorage, { ...doneA, probeReference: firstAmbRef });
      expect(firstAmbHookFired).toBe(true);
      expect(firstAmbRes.remainderCompletedAt).toBe('2026-12-07T11:04:00.000Z');
      expect(getCompletedFlowTimestamp(firstAmbStorage, firstAmbRef)).toBe('2026-12-07T11:04:00.000Z');
    }

    // 12b. R27 Medium #2: Exact 8-spin stabilize loop exhaustion on `planKey` AND `doneKey` (`directTargetReads === 1`
    // is `initialRead`, `2..9` are `spin = 0..7` `verifyBeforeFirst*` reads) MUST skip writing (`outerSetCalls === 0`)!
    for (const prefix of ['takehome_completed_plan_v1:', 'takehome_done_plan_v6:'] as const) {
      const spinRef =
        prefix === 'takehome_completed_plan_v1:'
          ? '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPr'
          : '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPs';
      const spinWriterFn =
        prefix === 'takehome_completed_plan_v1:' ? 'persistIndependentCompletion' : 'savePlanToStorage';
      const spinTargetKey =
        prefix === 'takehome_completed_plan_v1:'
          ? `takehome_completed_plan_v1:${spinRef}`
          : buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', spinRef);
      const spinRaw: Record<string, string> = {};
      let directTargetReads = 0;
      let armedForRebuildMutation = false;
      let spinCount = 0;
      let outerSetCalls = 0;
      let hookActive = true;
      const spinStorage: StorageLike = {
        getItem: (k) => {
          if (hookActive && k === spinTargetKey && isDirectCallFromWriter(spinWriterFn)) {
            directTargetReads += 1;
            // `directTargetReads === 1` is `initialPlanRead` / `initialDoneRead` (returns `null`);
            // `directTargetReads === 2..9` are the exact 8 `verifyBeforeFirst*` checks inside `for (spin = 0..7)`!
            if (directTargetReads >= 2 && spinCount < 8) {
              spinCount += 1;
              armedForRebuildMutation = spinCount === 8;
              const syntheticSec = String(50 - spinCount).padStart(2, '0');
              const mutated = JSON.stringify({
                ...doneA,
                probeReference: spinRef,
                remainderCompletedAt: `2026-12-07t11:09:${syntheticSec}.000Z`,
              });
              spinRaw[spinTargetKey] = mutated;
              return mutated;
            }
          }
          if (armedForRebuildMutation && spinCount === 8 && k.startsWith('takehome_fact_attested_v1:')) {
            armedForRebuildMutation = false;
            spinRaw[spinTargetKey] = JSON.stringify({
              ...doneA,
              probeReference: spinRef,
              remainderCompletedAt: '2026-12-07t11:04:00.000Z',
            });
          }
          return k in spinRaw ? spinRaw[k]! : null;
        },
        setItem: (k, v) => {
          if (k !== spinTargetKey) {
            throw new Error('QuotaExceededError');
          }
          outerSetCalls += 1;
          spinRaw[k] = v;
        },
        get length() {
          return Object.keys(spinRaw).length;
        },
        key: (i) => Object.keys(spinRaw)[i] ?? null,
      };
      savePlanToStorage(spinStorage, { ...doneA, probeReference: spinRef });
      expect(directTargetReads).toBe(9);
      expect(spinCount).toBe(8);
      expect(outerSetCalls).toBe(0);
      hookActive = false;
      expect(loadCompletedPlanByRef(spinStorage, spinRef)?.remainderCompletedAt).toBe(
        '2026-12-07T11:04:00.000Z',
      );
    }

    // 13a. R28 Medium #1 + R29 Medium #2: `AMBIGUOUS` lands specifically during the final `verify*` read (`directReads === 2`)
    // of the 1st-write stabilize loop (so 1st unsealed `'11:08'` write runs!), AND `getItem(ambKey)` temporarily throws
    // during BOTH the sealing checks AND `finalizeCompletionTerminalOrder` EVEN WHEN `takehome_first_terminal_v1:` IS WRITABLE!
    const ambReadErrRefs = [
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPt',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPu',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPv',
      '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPw',
    ] as const;
    for (let idx = 0; idx < completionPrefixes.length; idx += 1) {
      const prefix = completionPrefixes[idx]!;
      const errRef = ambReadErrRefs[idx]!;
      const writerFn =
        prefix === 'takehome_fact_done_ts_v1:'
          ? 'writeTrieAndShardDoneTimestamp'
          : prefix === 'takehome_done_plan_v6:'
            ? 'savePlanToStorage'
            : 'persistIndependentCompletion';
      const ambKey = `takehome_fact_ambiguous_v1:${errRef}`;
      const markerKey = `takehome_first_terminal_v1:${errRef}`;
      const errRaw: Record<string, string> = {};
      const isAllowedTargetOnly = (k: string) =>
        prefix === 'takehome_fact_done_ts_v1:' ? k.startsWith(prefix) && k.endsWith(':0') : k.startsWith(prefix);
      let directReads = 0;
      let firstWriteExecuted = false;
      let throwOnAmbRead = false;
      const errStorage: StorageLike = {
        getItem: (k) => {
          if (throwOnAmbRead && k === ambKey) {
            throw new Error('ReadError: transient ambKey read error');
          }
          if (isAllowedTargetOnly(k) && isDirectCallFromWriter(writerFn)) {
            directReads += 1;
            // `directReads === 1` is `initial*Read`; `directReads === 2` is the final `verify*` right before 1st `setItem`!
            if (directReads === 2 && !(ambKey in errRaw)) {
              errRaw[ambKey] = JSON.stringify({
                checkedAt: '2026-12-07T11:07:30.000Z',
                detail: 'Ambiguous persisted during final verify read before first unsealed write',
              });
              throwOnAmbRead = true;
            }
          }
          return k in errRaw ? errRaw[k]! : null;
        },
        setItem: (k, v) => {
          // Allow BOTH the target completion key AND `takehome_first_terminal_v1:` (testing R29 Medium #2 simultaneously!)
          if (!isAllowedTargetOnly(k) && k !== markerKey) {
            throw new Error('QuotaExceededError');
          }
          if (isAllowedTargetOnly(k)) {
            firstWriteExecuted = true;
          }
          errRaw[k] = v;
        },
        get length() {
          return Object.keys(errRaw).length;
        },
        key: (i) => Object.keys(errRaw)[i] ?? null,
      };
      savePlanToStorage(errStorage, { ...doneA, probeReference: errRef });
      expect(firstWriteExecuted).toBe(true);
      expect(errRaw[markerKey]).not.toBe('COMPLETED');
      throwOnAmbRead = false;
      expect(getCompletedFlowTimestamp(errStorage, errRef)).toBeNull();
      expect(
        loadPlanForReference(
          errStorage,
          swapRoute.routeKey,
          '3000000000',
          errRef,
          undefined,
          { ...baseA, probeReference: errRef },
        )?.probeStatus,
      ).toBe('AMBIGUOUS');
    }

    // 14a. R29 Medium #1: Inject `AMBIGUOUS` right on `initialFlowRead` inside `persistIndependentCompletion` (after
    // top-of-`savePlanToStorage` pre-checks passed!) and test transient `ambKey` read failure on EITHER read #1
    // (single-read throw) OR read #3 (`d009d0c`'s 3rd-read throw inside `readWinningAmbiguousFact`)!
    for (const throwOnReadNum of [1, 3] as const) {
      const altErrRef =
        throwOnReadNum === 1
          ? '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPx'
          : '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP1';
      const altAmbKey = `takehome_fact_ambiguous_v1:${altErrRef}`;
      const altFlowKey = `takehome_completed_flow_v1:${altErrRef}`;
      const altRaw: Record<string, string> = {};
      let armedInFlowWriter = false;
      let ambReadsInFlowWriter = 0;
      let enableSingleThrow = true;
      const altStorage: StorageLike = {
        getItem: (k) => {
          if (!armedInFlowWriter && k === altFlowKey && isDirectCallFromWriter('persistIndependentCompletion')) {
            armedInFlowWriter = true;
            altRaw[altAmbKey] = JSON.stringify({
              checkedAt: '2026-12-07T11:07:00.000Z',
              detail: 'Injected AMBIGUOUS right on initialFlowRead',
            });
          }
          if (enableSingleThrow && armedInFlowWriter && k === altAmbKey) {
            ambReadsInFlowWriter += 1;
            if (ambReadsInFlowWriter === throwOnReadNum) {
              throw new Error('ReadError: transient ambKey read failure inside flowKey check');
            }
          }
          return k in altRaw ? altRaw[k]! : null;
        },
        setItem: (k, v) => {
          if (k !== altFlowKey) {
            throw new Error('QuotaExceededError');
          }
          altRaw[k] = v;
        },
        get length() {
          return Object.keys(altRaw).length;
        },
        key: (i) => Object.keys(altRaw)[i] ?? null,
      };
      savePlanToStorage(altStorage, { ...doneA, probeReference: altErrRef });
      expect(armedInFlowWriter).toBe(true);
      expect(altRaw[altFlowKey]).toBeUndefined();
      enableSingleThrow = false;
      expect(getCompletedFlowTimestamp(altStorage, altErrRef)).toBeNull();
      expect(
        loadPlanForReference(
          altStorage,
          swapRoute.routeKey,
          '3000000000',
          altErrRef,
          undefined,
          { ...baseA, probeReference: altErrRef },
        )?.probeStatus,
      ).toBe('AMBIGUOUS');
    }

    // 15a. R30 Medium #1: Transient read error on the sole completion key AFTER `finalizeCompletionTerminalOrder`
    // already confirmed `doneDurable` (or while non-phantom `markerKey === 'COMPLETED'` + losing `ambKey` exist)
    // MUST NEVER overwrite `markerKey = 'COMPLETED'` with `'AMBIGUOUS'`!
    const preserveTermRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPy';
    const preserveFlowKey = `takehome_completed_flow_v1:${preserveTermRef}`;
    const preserveAmbKey = `takehome_fact_ambiguous_v1:${preserveTermRef}`;
    const preserveMarkerKey = `takehome_first_terminal_v1:${preserveTermRef}`;
    const preserveTermRaw: Record<string, string> = {
      [preserveFlowKey]: '2026-12-07T11:08:00.000Z',
      [preserveMarkerKey]: 'COMPLETED',
      [preserveAmbKey]: JSON.stringify({
        checkedAt: '2026-12-07T11:09:00.000Z',
        detail: 'Late ambiguous after COMPLETED terminal marker',
      }),
    };
    let finalizeFlowReads = 0;
    let enableFinalizeFlowThrow = true;
    const preserveTermStorage: StorageLike = {
      getItem: (k) => {
        if (
          enableFinalizeFlowThrow &&
          k === preserveFlowKey &&
          (new Error().stack ?? '').includes('finalizeCompletionTerminalOrder')
        ) {
          finalizeFlowReads += 1;
          if (finalizeFlowReads >= 2) {
            throw new Error('ReadError: transient flowKey failure during second scan');
          }
        }
        return k in preserveTermRaw ? preserveTermRaw[k]! : null;
      },
      setItem: (k, v) => {
        if (k !== preserveFlowKey && k !== preserveMarkerKey) {
          throw new Error('QuotaExceededError');
        }
        preserveTermRaw[k] = v;
      },
      get length() {
        return Object.keys(preserveTermRaw).length;
      },
      key: (i) => Object.keys(preserveTermRaw)[i] ?? null,
    };
    savePlanToStorage(preserveTermStorage, { ...doneA, probeReference: preserveTermRef });
    enableFinalizeFlowThrow = false;
    expect(preserveTermRaw[preserveMarkerKey]).toBe('COMPLETED');
    expect(getCompletedFlowTimestamp(preserveTermStorage, preserveTermRef)).toBe('2026-12-07T11:08:00.000Z');

    // 15b. R30 Medium #2: `tryCommitAmbiguousFact` repairing a phantom `'COMPLETED'` marker when `ambKey` ALREADY
    // exists on disk (temporarily unreadable) and an unsealed completion appears on the post-`AMBIGUOUS_PENDING`
    // re-check MUST NOT write `'COMPLETED'` back to `markerKey`, preserving `AMBIGUOUS` once readable!
    const phantomRepairRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPz';
    const phantomFlowKey = `takehome_completed_flow_v1:${phantomRepairRef}`;
    const phantomAmbKey = `takehome_fact_ambiguous_v1:${phantomRepairRef}`;
    const phantomMarkerKey = `takehome_first_terminal_v1:${phantomRepairRef}`;
    const phantomRepairRaw: Record<string, string> = {
      [phantomMarkerKey]: 'COMPLETED',
      [phantomAmbKey]: JSON.stringify({
        checkedAt: '2026-12-07T11:07:00.000Z',
        detail: 'Existing AMBIGUOUS before unsealed completion and transient ambKey error',
        hadPhantomCompletedMarker: true,
      }),
    };
    let throwOnPhantomAmb = true;
    const phantomRepairStorage: StorageLike = {
      getItem: (k) => {
        if (throwOnPhantomAmb && k === phantomAmbKey) {
          throw new Error('ReadError: transient ambKey read error during phantom repair');
        }
        return k in phantomRepairRaw ? phantomRepairRaw[k]! : null;
      },
      setItem: (k, v) => {
        phantomRepairRaw[k] = v;
        if (k === phantomMarkerKey && v === 'AMBIGUOUS_PENDING') {
          // Unsealed completion arrives right after phantom marker was set to `AMBIGUOUS_PENDING`!
          phantomRepairRaw[phantomFlowKey] = '2026-12-07T11:08:00.000Z';
        }
      },
      get length() {
        return Object.keys(phantomRepairRaw).length;
      },
      key: (i) => Object.keys(phantomRepairRaw)[i] ?? null,
    };
    const ambRepairPlan = applyOnChainProbeResult(
      { ...baseA, probeReference: phantomRepairRef, swapCompleted: true },
      {
        status: 'AMBIGUOUS',
        signature: null,
        slot: null,
        detail: 'Re-saving ambiguous while ambKey temporarily unreadable',
        checkedAt: '2026-12-07T11:07:30.000Z',
      },
    );
    savePlanToStorage(phantomRepairStorage, ambRepairPlan);
    expect(phantomRepairRaw[phantomMarkerKey]).not.toBe('COMPLETED');
    throwOnPhantomAmb = false;
    expect(getCompletedFlowTimestamp(phantomRepairStorage, phantomRepairRef)).toBeNull();
    expect(loadPlanForSlot(phantomRepairStorage, swapRoute.routeKey, '3000000000')?.probeStatus).toBe('AMBIGUOUS');

    // 16a. R31 Medium #1: (i) Sole `flowKey` throws on the FIRST TWO reads inside `finalizeCompletionTerminalOrder`
    // and recovers on read #3, AND (ii) `savePlanToStorage(..., ambPlan)` runs while `flowKey` is continuously
    // unreadable alongside non-phantom `markerKey === 'COMPLETED'` -> BOTH MUST preserve `COMPLETED`!
    const twoFailRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP2';
    const twoFailFlowKey = `takehome_completed_flow_v1:${twoFailRef}`;
    const twoFailAmbKey = `takehome_fact_ambiguous_v1:${twoFailRef}`;
    const twoFailMarkerKey = `takehome_first_terminal_v1:${twoFailRef}`;
    const twoFailRaw: Record<string, string> = {
      [twoFailFlowKey]: '2026-12-07T11:08:00.000Z',
      [twoFailMarkerKey]: 'COMPLETED',
      [twoFailAmbKey]: JSON.stringify({
        checkedAt: '2026-12-07T11:09:00.000Z',
        detail: 'Losing ambiguous after COMPLETED marker',
      }),
    };
    let finalizerFlowReads16a = 0;
    const twoFailStorage: StorageLike = {
      getItem: (k) => {
        if (k === twoFailFlowKey && (new Error().stack ?? '').includes('finalizeCompletionTerminalOrder')) {
          finalizerFlowReads16a += 1;
          if (finalizerFlowReads16a <= 2) {
            throw new Error('ReadError: flowKey fails first 2 reads in finalizer then recovers');
          }
        }
        return k in twoFailRaw ? twoFailRaw[k]! : null;
      },
      setItem: (k, v) => {
        if (k !== twoFailFlowKey && k !== twoFailMarkerKey) {
          throw new Error('QuotaExceededError');
        }
        twoFailRaw[k] = v;
      },
      get length() {
        return Object.keys(twoFailRaw).length;
      },
      key: (i) => Object.keys(twoFailRaw)[i] ?? null,
    };
    savePlanToStorage(twoFailStorage, { ...doneA, probeReference: twoFailRef });
    expect(twoFailRaw[twoFailMarkerKey]).toBe('COMPLETED');
    expect(getCompletedFlowTimestamp(twoFailStorage, twoFailRef)).toBe('2026-12-07T11:08:00.000Z');

    const ambDuringOutageRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP3';
    const ambOutageFlowKey = `takehome_completed_flow_v1:${ambDuringOutageRef}`;
    const ambOutageMarkerKey = `takehome_first_terminal_v1:${ambDuringOutageRef}`;
    const ambOutageRaw: Record<string, string> = {
      [ambOutageFlowKey]: '2026-12-07T11:08:00.000Z',
      [ambOutageMarkerKey]: 'COMPLETED',
    };
    let blockFlowKeyDuringAmbSave = true;
    const ambOutageStorage: StorageLike = {
      getItem: (k) => {
        if (blockFlowKeyDuringAmbSave && k === ambOutageFlowKey) {
          throw new Error('ReadError: flowKey continuously unreadable during AMBIGUOUS save');
        }
        return k in ambOutageRaw ? ambOutageRaw[k]! : null;
      },
      setItem: (k, v) => {
        ambOutageRaw[k] = v;
      },
      get length() {
        return Object.keys(ambOutageRaw).length;
      },
      key: (i) => Object.keys(ambOutageRaw)[i] ?? null,
    };
    savePlanToStorage(
      ambOutageStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: ambDuringOutageRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Late AMBIGUOUS while winning flowKey is temporarily unreadable',
          checkedAt: '2026-12-07T11:10:00.000Z',
        },
      ),
    );
    expect(ambOutageRaw[ambOutageMarkerKey]).toBe('COMPLETED');
    blockFlowKeyDuringAmbSave = false;
    expect(getCompletedFlowTimestamp(ambOutageStorage, ambDuringOutageRef)).toBe('2026-12-07T11:08:00.000Z');
    expect(
      loadPlanForReference(
        ambOutageStorage,
        swapRoute.routeKey,
        '3000000000',
        ambDuringOutageRef,
        undefined,
        { ...baseA, probeReference: ambDuringOutageRef },
      )?.probeStatus,
    ).toBe('CREDIT_USER_ATTESTED');

    // 16b. R31 Medium #2: While `ambKey` is unreadable (without any pre-ambiguous `'t'` seal), BOTH `loadPlanForSlot`
    // AND `loadPlanForReference` MUST fail closed to `AMBIGUOUS` even when an unsealed late `done_plan_v6` exists in
    // the slot (whether `markerKey` is `'AMBIGUOUS_PENDING'` OR a phantom `'COMPLETED'` marker remains on disk)!
    for (const markerMode of ['ambiguous-pending', 'phantom-completed'] as const) {
      const unreadAmbRef =
        markerMode === 'ambiguous-pending'
          ? '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP4'
          : '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP5';
      const unreadDoneSlotKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', unreadAmbRef);
      const unreadAmbKey = `takehome_fact_ambiguous_v1:${unreadAmbRef}`;
      const unreadMarkerKey = `takehome_first_terminal_v1:${unreadAmbRef}`;
      const unreadRaw: Record<string, string> = {
        [`takehome_active_ref_v1:${slotKey}`]: unreadAmbRef,
        [unreadDoneSlotKey]: JSON.stringify({
          ...doneA,
          probeReference: unreadAmbRef,
          remainderCompletedAt: '2026-12-07T11:08:00.000Z',
        }),
        [unreadMarkerKey]: markerMode === 'ambiguous-pending' ? 'AMBIGUOUS_PENDING' : 'COMPLETED',
        [unreadAmbKey]: JSON.stringify({
          checkedAt: '2026-12-07T11:07:00.000Z',
          detail: 'Persisted AMBIGUOUS temporarily unreadable during slot/ref read',
          hadPhantomCompletedMarker: true,
        }),
      };
      let failAmbRead = true;
      const unreadStorage: StorageLike = {
        getItem: (k) => {
          if (failAmbRead && k === unreadAmbKey) {
            throw new Error('ReadError: transient ambKey read failure during slot/ref load');
          }
          return k in unreadRaw ? unreadRaw[k]! : null;
        },
        setItem: (k, v) => {
          unreadRaw[k] = v;
        },
        get length() {
          return Object.keys(unreadRaw).length;
        },
        key: (i) => Object.keys(unreadRaw)[i] ?? null,
      };
      expect(getCompletedFlowTimestamp(unreadStorage, unreadAmbRef)).toBeNull();
      expect(loadCompletedPlanByRef(unreadStorage, unreadAmbRef)).toBeNull();
      expect(loadCompletedFlowsFromStorage(unreadStorage)[unreadAmbRef]).toBeUndefined();
      const slotLoadedDuringOutage = loadPlanForSlot(unreadStorage, swapRoute.routeKey, '3000000000');
      expect(slotLoadedDuringOutage?.probeStatus).toBe('AMBIGUOUS');
      expect(slotLoadedDuringOutage?.remainderCompletedAt).toBeNull();
      const refLoadedDuringOutage = loadPlanForReference(
        unreadStorage,
        swapRoute.routeKey,
        '3000000000',
        unreadAmbRef,
        { [unreadAmbRef]: '2026-12-07T11:08:00.000Z' },
      );
      expect(refLoadedDuringOutage?.probeStatus).toBe('AMBIGUOUS');
      expect(refLoadedDuringOutage?.remainderCompletedAt).toBeNull();
      failAmbRead = false;
      expect(loadPlanForSlot(unreadStorage, swapRoute.routeKey, '3000000000')?.probeStatus).toBe('AMBIGUOUS');
    }

    // 16c. R31 Medium #3: Write-once `ambKey` MUST NEVER overwrite an existing (temporarily unreadable) `ambKey`
    // carrying `hadPhantomCompletedMarker: true` when a late unsealed completion arrives while `markerKey` also throws!
    const keepWitnessRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP6';
    const keepWitnessFlowKey = `takehome_completed_flow_v1:${keepWitnessRef}`;
    const keepWitnessAmbKey = `takehome_fact_ambiguous_v1:${keepWitnessRef}`;
    const keepWitnessMarkerKey = `takehome_first_terminal_v1:${keepWitnessRef}`;
    const originalWitnessJson = JSON.stringify({
      checkedAt: '2026-12-07T11:07:00.000Z',
      detail: 'Original ambiguous witness with phantom marker flag',
      hadPhantomCompletedMarker: true,
    });
    const keepWitnessRaw: Record<string, string> = {
      [keepWitnessMarkerKey]: 'COMPLETED',
      [keepWitnessAmbKey]: originalWitnessJson,
    };
    let failWitnessReads = true;
    let injectedLateOnMarkerRead = false;
    const keepWitnessStorage: StorageLike = {
      getItem: (k) => {
        if (failWitnessReads && k === keepWitnessAmbKey) {
          throw new Error('ReadError: ambKey temporarily unreadable');
        }
        if (failWitnessReads && k === keepWitnessMarkerKey) {
          if (!injectedLateOnMarkerRead) {
            injectedLateOnMarkerRead = true;
            keepWitnessRaw[keepWitnessFlowKey] = '2026-12-07T11:08:00.000Z';
          }
          throw new Error('ReadError: markerKey temporarily unreadable');
        }
        return k in keepWitnessRaw ? keepWitnessRaw[k]! : null;
      },
      setItem: (k, v) => {
        keepWitnessRaw[k] = v;
      },
      get length() {
        return Object.keys(keepWitnessRaw).length;
      },
      key: (i) => Object.keys(keepWitnessRaw)[i] ?? null,
    };
    savePlanToStorage(
      keepWitnessStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: keepWitnessRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Second ambiguous save during outage must not clobber witness',
          checkedAt: '2026-12-07T11:12:00.000Z',
        },
      ),
    );
    expect(keepWitnessRaw[keepWitnessAmbKey]).toBe(originalWitnessJson);
    failWitnessReads = false;
    expect(getCompletedFlowTimestamp(keepWitnessStorage, keepWitnessRef)).toBeNull();
    const recoveredWitnessPlan = loadPlanForSlot(keepWitnessStorage, swapRoute.routeKey, '3000000000');
    expect(recoveredWitnessPlan?.probeStatus).toBe('AMBIGUOUS');
    expect(recoveredWitnessPlan?.probeCheckedAt).toBe('2026-12-07T11:07:00.000Z');
    expect(recoveredWitnessPlan?.probeDetail).toBe('Original ambiguous witness with phantom marker flag');

    // 16d. R31 Low #4: When an authoritative winning `ambKey` and a late unsealed completion already exist on disk,
    // saving a subsequent `AMBIGUOUS` update MUST return the persisted authoritative `checkedAt` and `detail`!
    const authDetailRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP7';
    const authDetailStorage = createMemoryStorage({
      [`takehome_fact_ambiguous_v1:${authDetailRef}`]: JSON.stringify({
        checkedAt: '2026-12-07T11:02:00.000Z',
        detail: 'First persisted ambiguous detail',
      }),
      [`takehome_first_terminal_v1:${authDetailRef}`]: 'AMBIGUOUS',
      [`takehome_completed_flow_v1:${authDetailRef}`]: '2026-12-07T11:08:00.000Z',
    });
    const returnedAmbPlan = savePlanToStorage(
      authDetailStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: authDetailRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Later transient ambiguous detail',
          checkedAt: '2026-12-07T11:15:00.000Z',
        },
      ),
    );
    const reloadedAmbPlan = loadPlanForSlot(authDetailStorage, swapRoute.routeKey, '3000000000');
    expect(returnedAmbPlan.probeStatus).toBe('AMBIGUOUS');
    expect(returnedAmbPlan.probeCheckedAt).toBe('2026-12-07T11:02:00.000Z');
    expect(returnedAmbPlan.probeDetail).toBe('First persisted ambiguous detail');
    expect(reloadedAmbPlan?.probeCheckedAt).toBe(returnedAmbPlan.probeCheckedAt);
    expect(reloadedAmbPlan?.probeDetail).toBe(returnedAmbPlan.probeDetail);

    // 17a. R32 Medium #1: (i) Throwing `storage.length` getter MUST NOT throw out of `getCompletedFlowTimestamp`,
    // and (ii) non-enumerable `{ getItem, setItem }` adapter where sole `done_plan_v6` receipt throws on read #1
    // and recovers on read #2 alongside `COMPLETED` marker + losing `ambKey` MUST still return `'11:08'`!
    const lenThrowRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP8';
    const lenThrowRaw: Record<string, string> = {
      [`takehome_completed_flow_v1:${lenThrowRef}`]: '2026-12-07T11:08:00.000Z',
      [`takehome_first_terminal_v1:${lenThrowRef}`]: 'COMPLETED',
      [`takehome_fact_ambiguous_v1:${lenThrowRef}`]: JSON.stringify({
        checkedAt: '2026-12-07T11:09:00.000Z',
        detail: 'Losing ambiguous with throwing length getter',
      }),
    };
    const lenThrowStorage: StorageLike = {
      getItem: (k) => (k in lenThrowRaw ? lenThrowRaw[k]! : null),
      setItem: (k, v) => {
        lenThrowRaw[k] = v;
      },
      get length(): number {
        throw new Error('SecurityError: storage.length getter blocked');
      },
      key: () => {
        throw new Error('SecurityError: storage.key blocked');
      },
    };
    expect(() => getCompletedFlowTimestamp(lenThrowStorage, lenThrowRef)).not.toThrow();
    expect(getCompletedFlowTimestamp(lenThrowStorage, lenThrowRef)).toBe('2026-12-07T11:08:00.000Z');

    const nonEnumRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqP9';
    const nonEnumDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', nonEnumRef);
    const nonEnumMarkerKey = `takehome_first_terminal_v1:${nonEnumRef}`;
    const nonEnumAmbKey = `takehome_fact_ambiguous_v1:${nonEnumRef}`;
    const nonEnumRaw: Record<string, string> = {};
    let failFirstDoneRead = false;
    let nonEnumDoneReads = 0;
    const nonEnumStorage: StorageLike = {
      getItem: (k) => {
        if (failFirstDoneRead && k === nonEnumDoneKey) {
          nonEnumDoneReads += 1;
          if (nonEnumDoneReads === 1) {
            throw new Error('ReadError: transient 1st read failure on tracked non-enumerable doneKey');
          }
        }
        return k in nonEnumRaw ? nonEnumRaw[k]! : null;
      },
      setItem: (k, v) => {
        if (k !== nonEnumDoneKey && k !== nonEnumMarkerKey) {
          throw new Error('QuotaExceededError');
        }
        nonEnumRaw[k] = v;
      },
    };
    savePlanToStorage(nonEnumStorage, { ...doneA, probeReference: nonEnumRef });
    // Remove sealed `'t'` so precedence relies strictly on `donePresence === 'unreadable'` + `markerKey === 'COMPLETED'`!
    nonEnumRaw[nonEnumDoneKey] = JSON.stringify({
      ...doneA,
      probeReference: nonEnumRef,
      remainderCompletedAt: '2026-12-07T11:08:00.000Z',
    });
    nonEnumRaw[nonEnumAmbKey] = JSON.stringify({
      checkedAt: '2026-12-07T11:09:00.000Z',
      detail: 'Losing ambiguous on non-enumerable adapter',
    });
    failFirstDoneRead = true;
    expect(getCompletedFlowTimestamp(nonEnumStorage, nonEnumRef)).toBe('2026-12-07T11:08:00.000Z');

    // 17b. R32 Medium #2: Temporary fail-closed `AMBIGUOUS` lock on transient `ambKey` read failure (i) mid-`savePlanToStorage`
    // MUST NOT persist synthetic `AMBIGUOUS` into `draftKey`, and (ii) auto-saving a loaded temporary lock after recovery
    // MUST unwrap to the real state without minting a phantom `ambKey`!
    const midSaveOutageRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPA';
    const midSaveAmbKey = `takehome_fact_ambiguous_v1:${midSaveOutageRef}`;
    const midSaveDraftKey = `takehome_draft_v6:${slotKey}::${midSaveOutageRef}`;
    const midSaveOutageRaw: Record<string, string> = {};
    let midSaveAmbReads = 0;
    let enableMidSaveAmbThrow = false;
    const midSaveOutageStorage: StorageLike = {
      getItem: (k) => {
        if (enableMidSaveAmbThrow && k === midSaveAmbKey) {
          midSaveAmbReads += 1;
          // Succeeds on initial checks (`1..2`), then throws on the late `applyCompletedTombstone` check!
          if (midSaveAmbReads >= 3) {
            throw new Error('ReadError: late ambKey failure mid-save');
          }
        }
        return k in midSaveOutageRaw ? midSaveOutageRaw[k]! : null;
      },
      setItem: (k, v) => {
        midSaveOutageRaw[k] = v;
      },
    };
    savePlanToStorage(midSaveOutageStorage, { ...verifiedA, probeReference: midSaveOutageRef });
    enableMidSaveAmbThrow = true;
    const midOutageRes = savePlanToStorage(midSaveOutageStorage, {
      ...verifiedA,
      probeReference: midSaveOutageRef,
      updatedAt: '2026-12-07T11:05:00.000Z',
    });
    expect(midOutageRes.probeStatus).toBe('AMBIGUOUS');
    expect(JSON.parse(midSaveOutageRaw[midSaveDraftKey]!).probeStatus).toBe('ONCHAIN_VERIFIED_AWAITING_CREDIT');
    enableMidSaveAmbThrow = false;
    expect(loadPlanForSlot(midSaveOutageStorage, swapRoute.routeKey, '3000000000')?.probeStatus).toBe(
      'ONCHAIN_VERIFIED_AWAITING_CREDIT',
    );
    // Auto-saving `midOutageRes` after recovery MUST unwrap and NEVER create `midSaveAmbKey`!
    const healedRes = savePlanToStorage(midSaveOutageStorage, midOutageRes);
    expect(healedRes.probeStatus).toBe('ONCHAIN_VERIFIED_AWAITING_CREDIT');
    expect(midSaveOutageRaw[midSaveAmbKey]).toBeUndefined();

    // 17c. R32 Medium #3: (i) Truncated/corrupt non-null JSON in `ambKey` MUST NEVER be overwritten, AND
    // (ii) an interleaved writer committing inside an outer writer's final `getItem(ambKey)` check before `setItem`
    // MUST win and keep its first-committed `checkedAt` and `detail`!
    const truncAmbRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPB';
    const truncAmbKey = `takehome_fact_ambiguous_v1:${truncAmbRef}`;
    const truncatedJson = '{"checkedAt":"2026-12-07T11:00:00.000Z","hadPhantomCompletedMarker":tr';
    const truncStorage = createMemoryStorage({
      [truncAmbKey]: truncatedJson,
      [`takehome_first_terminal_v1:${truncAmbRef}`]: 'COMPLETED',
      [`takehome_completed_flow_v1:${truncAmbRef}`]: '2026-12-07T11:08:00.000Z',
    });
    savePlanToStorage(
      truncStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: truncAmbRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Must not overwrite truncated ambKey',
          checkedAt: '2026-12-07T11:12:00.000Z',
        },
      ),
    );
    expect(truncStorage.store[truncAmbKey]).toBe(truncatedJson);
    expect(getCompletedFlowTimestamp(truncStorage, truncAmbRef)).toBeNull();

    const raceAmbRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPC';
    const raceAmbKey = `takehome_fact_ambiguous_v1:${raceAmbRef}`;
    const raceAmbRaw: Record<string, string> = {};
    const directAmbRaceStorage: StorageLike = {
      getItem: (k) => (k in raceAmbRaw ? raceAmbRaw[k]! : null),
      setItem: (k, v) => {
        raceAmbRaw[k] = v;
      },
      get length() {
        return Object.keys(raceAmbRaw).length;
      },
      key: (i) => Object.keys(raceAmbRaw)[i] ?? null,
    };
    let outerAmbReadsInCommit = 0;
    let innerAmbCommitted = false;
    const interleavedAmbStorage: StorageLike = {
      getItem: (k) => {
        const val = k in raceAmbRaw ? raceAmbRaw[k]! : null;
        if (
          !innerAmbCommitted &&
          k === raceAmbKey &&
          (new Error().stack ?? '').includes('tryCommitAmbiguousFact')
        ) {
          outerAmbReadsInCommit += 1;
          // Fire specifically on the final `pre2` read (`outerAmbReadsInCommit === 3`) right before `setItem(ambKey)`!
          if (outerAmbReadsInCommit === 3) {
            innerAmbCommitted = true;
            savePlanToStorage(
              directAmbRaceStorage,
              applyOnChainProbeResult(
                { ...baseA, probeReference: raceAmbRef, swapCompleted: true },
                {
                  status: 'AMBIGUOUS',
                  signature: null,
                  slot: null,
                  detail: 'First committed inner writer detail',
                  checkedAt: '2026-12-07T11:06:00.000Z',
                },
              ),
            );
          }
        }
        return val;
      },
      setItem: (k, v) => {
        raceAmbRaw[k] = v;
      },
      get length() {
        return Object.keys(raceAmbRaw).length;
      },
      key: (i) => Object.keys(raceAmbRaw)[i] ?? null,
    };
    const outerAmbRes = savePlanToStorage(
      interleavedAmbStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: raceAmbRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Second committed outer writer detail',
          checkedAt: '2026-12-07T11:02:00.000Z',
        },
      ),
    );
    expect(innerAmbCommitted).toBe(true);
    expect(outerAmbRes.probeDetail).toBe('First committed inner writer detail');
    expect(outerAmbRes.probeCheckedAt).toBe('2026-12-07T11:06:00.000Z');
    expect(loadPlanForSlot(directAmbRaceStorage, swapRoute.routeKey, '3000000000')?.probeDetail).toBe(
      'First committed inner writer detail',
    );

    // 17d. R32 Low #4: Single transient `getItem(ambKey)` throw at the start of `tryCommitAmbiguousFact` followed by
    // immediate recovery in the same `savePlanToStorage` call MUST return the persisted `'11:00'` detail (not `'11:02'`)!
    const singleThrowAmbRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPD';
    const singleThrowAmbKey = `takehome_fact_ambiguous_v1:${singleThrowAmbRef}`;
    const singleThrowRaw: Record<string, string> = {
      [singleThrowAmbKey]: JSON.stringify({
        checkedAt: '2026-12-07T11:00:00.000Z',
        detail: 'Persisted 11:00 ambiguous detail',
      }),
      [`takehome_first_terminal_v1:${singleThrowAmbRef}`]: 'AMBIGUOUS',
    };
    let threwInTryCommitOnce = false;
    const singleThrowAmbStorage: StorageLike = {
      getItem: (k) => {
        if (
          !threwInTryCommitOnce &&
          k === singleThrowAmbKey &&
          (new Error().stack ?? '').includes('tryCommitAmbiguousFact')
        ) {
          threwInTryCommitOnce = true;
          throw new Error('ReadError: one-time ambKey failure on initial tryCommitAmbiguousFact read');
        }
        return k in singleThrowRaw ? singleThrowRaw[k]! : null;
      },
      setItem: (k, v) => {
        singleThrowRaw[k] = v;
      },
      get length() {
        return Object.keys(singleThrowRaw).length;
      },
      key: (i) => Object.keys(singleThrowRaw)[i] ?? null,
    };
    const singleThrowRet = savePlanToStorage(
      singleThrowAmbStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: singleThrowAmbRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Incoming 11:02 ambiguous detail',
          checkedAt: '2026-12-07T11:02:00.000Z',
        },
      ),
    );
    expect(threwInTryCommitOnce).toBe(true);
    expect(singleThrowRet.probeCheckedAt).toBe('2026-12-07T11:00:00.000Z');
    expect(singleThrowRet.probeDetail).toBe('Persisted 11:00 ambiguous detail');
    expect(loadPlanForSlot(singleThrowAmbStorage, swapRoute.routeKey, '3000000000')?.probeDetail).toBe(
      'Persisted 11:00 ambiguous detail',
    );

    // 18a. R33 High #1: Two isolated module instances (`vi.resetModules()`) sharing storage where Worker 2 (`11:06`)
    // completes ALL pre-checks before Worker 1 (`11:02`) commits `ambKey` + `amb_slot:0` MUST BOTH return `11:02`!
    const twoWorkerRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPE';
    const twoWorkerAmbKey = `takehome_fact_ambiguous_v1:${twoWorkerRef}`;
    const twoWorkerRaw: Record<string, string> = {};
    const worker1DirectStorage: StorageLike = {
      getItem: (k) => (k in twoWorkerRaw ? twoWorkerRaw[k]! : null),
      setItem: (k, v) => {
        twoWorkerRaw[k] = v;
      },
      get length() {
        return Object.keys(twoWorkerRaw).length;
      },
      key: (i) => Object.keys(twoWorkerRaw)[i] ?? null,
    };
    vi.resetModules();
    const worker1Mod = await import('../plan-storage');
    vi.resetModules();
    const worker2Mod = await import('../plan-storage');
    let worker1CommittedInsidePreHook = false;
    const worker1Results: Array<ReturnType<typeof savePlanToStorage>> = [];
    const worker2InterleavedStorage: StorageLike = {
      getItem: (k) => (k in twoWorkerRaw ? twoWorkerRaw[k]! : null),
      setItem: (k, v) => {
        // Worker 2 ALREADY finished all pre-checks and reached `setItem(ambKey)` — let Worker 1 commit FIRST!
        if (!worker1CommittedInsidePreHook && k === twoWorkerAmbKey) {
          worker1CommittedInsidePreHook = true;
          worker1Results.push(
            worker1Mod.savePlanToStorage(
              worker1DirectStorage,
              applyOnChainProbeResult(
                { ...baseA, probeReference: twoWorkerRef, swapCompleted: true },
                {
                  status: 'AMBIGUOUS',
                  signature: null,
                  slot: null,
                  detail: 'Worker 1 first committed 11:02 detail',
                  checkedAt: '2026-12-07T11:02:00.000Z',
                },
              ),
            ),
          );
        }
        twoWorkerRaw[k] = v;
      },
      get length() {
        return Object.keys(twoWorkerRaw).length;
      },
      key: (i) => Object.keys(twoWorkerRaw)[i] ?? null,
    };
    const worker2Result = worker2Mod.savePlanToStorage(
      worker2InterleavedStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: twoWorkerRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Worker 2 second committed 11:06 detail',
          checkedAt: '2026-12-07T11:06:00.000Z',
        },
      ),
    );
    expect(worker1CommittedInsidePreHook).toBe(true);
    expect(worker1Results[0]?.probeCheckedAt).toBe('2026-12-07T11:02:00.000Z');
    expect(worker1Results[0]?.probeDetail).toBe('Worker 1 first committed 11:02 detail');
    expect(worker2Result.probeCheckedAt).toBe('2026-12-07T11:02:00.000Z');
    expect(worker2Result.probeDetail).toBe('Worker 1 first committed 11:02 detail');
    expect(worker1Mod.loadPlanForSlot(worker1DirectStorage, swapRoute.routeKey, '3000000000')?.probeDetail).toBe(
      'Worker 1 first committed 11:02 detail',
    );

    // 18b. R33 Medium #2: Adapter whose `setItem(ambKey, v)` leaves a truncated prefix and throws MUST NOT write
    // `amb_slot:0` or overwrite the truncated string in post-write healing!
    const partialWriteRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPF';
    const partialAmbKey = `takehome_fact_ambiguous_v1:${partialWriteRef}`;
    const partialSlot0Key = `takehome_fact_amb_slot_v1:${partialWriteRef}:0`;
    const partialRaw: Record<string, string> = {};
    let partialWriteCalls = 0;
    const partialWriteStorage: StorageLike = {
      getItem: (k) => (k in partialRaw ? partialRaw[k]! : null),
      setItem: (k, v) => {
        if (k === partialAmbKey) {
          partialWriteCalls += 1;
          if (partialWriteCalls === 1) {
            partialRaw[k] = v.slice(0, 38);
            throw new Error('QuotaExceededError: partial write left truncated string');
          }
        }
        partialRaw[k] = v;
      },
      get length() {
        return Object.keys(partialRaw).length;
      },
      key: (i) => Object.keys(partialRaw)[i] ?? null,
    };
    savePlanToStorage(
      partialWriteStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: partialWriteRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Partial write ambiguous test',
          checkedAt: '2026-12-07T11:03:00.000Z',
        },
      ),
    );
    expect(partialWriteCalls).toBe(1);
    expect(partialRaw[partialAmbKey]?.length).toBe(38);
    expect(partialRaw[partialSlot0Key]).toBeUndefined();

    // 18c. R33 Medium #3: Storage WITH `key()` method whose `length` getter throws AND whose ONLY completion record
    // is tracked per-slot `done_plan_v6` MUST return `'11:08'` on ref-only `getCompletedFlowTimestamp(storage, ref)`!
    const enumFailSlotOnlyRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPG';
    const enumFailDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', enumFailSlotOnlyRef);
    const enumFailRaw: Record<string, string> = {};
    let throwLengthGetter = false;
    const enumFailSlotOnlyStorage: StorageLike = {
      getItem: (k) => (k in enumFailRaw ? enumFailRaw[k]! : null),
      setItem: (k, v) => {
        if (k !== enumFailDoneKey) {
          throw new Error('QuotaExceededError');
        }
        enumFailRaw[k] = v;
      },
      get length(): number {
        if (throwLengthGetter) {
          throw new Error('SecurityError: length getter blocked');
        }
        return Object.keys(enumFailRaw).length;
      },
      key: (i) => Object.keys(enumFailRaw)[i] ?? null,
    };
    savePlanToStorage(enumFailSlotOnlyStorage, { ...doneA, probeReference: enumFailSlotOnlyRef });
    throwLengthGetter = true;
    expect(getCompletedFlowTimestamp(enumFailSlotOnlyStorage, enumFailSlotOnlyRef)).toBe('2026-12-07T11:08:00.000Z');

    // 18d. R33 Medium #4: Memory-only plan (draft write blocked by quota) temporarily locked by a transient `ambKey`
    // read error MUST unwrap back to `ONCHAIN_VERIFIED_AWAITING_CREDIT` via `loadPlanForReference(..., fallbackPlan)`!
    const memOnlyRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPH';
    const memOnlyAmbKey = `takehome_fact_ambiguous_v1:${memOnlyRef}`;
    let failMemOnlyAmbOnce = true;
    const quotaBlockedDraftStorage: StorageLike = {
      getItem: (k) => {
        if (failMemOnlyAmbOnce && k === memOnlyAmbKey) {
          failMemOnlyAmbOnce = false;
          throw new Error('ReadError: transient ambKey error with no persisted draft');
        }
        return null;
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const memPlan = { ...verifiedA, probeReference: memOnlyRef };
    const tempLockedMem = loadPlanForReference(
      quotaBlockedDraftStorage,
      swapRoute.routeKey,
      '3000000000',
      memOnlyRef,
      undefined,
      memPlan,
    );
    expect(tempLockedMem?.probeStatus).toBe('AMBIGUOUS');
    const recoveredRefLoad = loadPlanForReference(
      quotaBlockedDraftStorage,
      swapRoute.routeKey,
      '3000000000',
      memOnlyRef,
      undefined,
      tempLockedMem,
    );
    expect(recoveredRefLoad?.probeStatus).toBe('ONCHAIN_VERIFIED_AWAITING_CREDIT');

    // 18e. R33 Medium #5: When `COMPLETED` (`11:08` + `COMPLETED` marker) beat a losing `ambKey` on disk, and `ambKey`
    // throws temporarily during early `savePlanToStorage(..., ambPlan)` reads before recovering inside `tryCommitAmbiguousFact`,
    // `savePlanToStorage` MUST re-adjudicate and return the completed `11:08` plan (matching immediate reload)!
    const losingAmbRecoverRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPJ';
    const losingAmbKey = `takehome_fact_ambiguous_v1:${losingAmbRecoverRef}`;
    const losingAmbRaw: Record<string, string> = {
      [`takehome_completed_flow_v1:${losingAmbRecoverRef}`]: '2026-12-07T11:08:00.000Z',
      [`takehome_first_terminal_v1:${losingAmbRecoverRef}`]: 'COMPLETED',
      [losingAmbKey]: JSON.stringify({
        checkedAt: '2026-12-07T11:09:00.000Z',
        detail: 'Losing ambiguous that lost to COMPLETED',
      }),
    };
    let ambThrowCount18e = 0;
    const losingAmbRecoverStorage: StorageLike = {
      getItem: (k) => {
        if (k === losingAmbKey && ambThrowCount18e < 2) {
          // Throw on `priorCompletedAt` (#1) AND initial `tryCommitAmbiguousFact` read (#2), then recover!
          ambThrowCount18e += 1;
          throw new Error('ReadError: transient ambKey failure before recovery');
        }
        return k in losingAmbRaw ? losingAmbRaw[k]! : null;
      },
      setItem: (k, v) => {
        losingAmbRaw[k] = v;
      },
      get length() {
        return Object.keys(losingAmbRaw).length;
      },
      key: (i) => Object.keys(losingAmbRaw)[i] ?? null,
    };
    const reAdjudicatedSave = savePlanToStorage(
      losingAmbRecoverStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: losingAmbRecoverRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Incoming ambiguous save during transient ambKey recovery',
          checkedAt: '2026-12-07T11:12:00.000Z',
        },
      ),
    );
    expect(reAdjudicatedSave.probeStatus).toBe('CREDIT_USER_ATTESTED');
    expect(reAdjudicatedSave.remainderCompletedAt).toBe('2026-12-07T11:08:00.000Z');

    // 19a. R34 High #1: Brand-new `AMBIGUOUS` save where `ambKey` is genuinely absent (`null`) on disk and throws
    // transiently on read #1 inside `tryCommitAmbiguousFact` (or recovers at `savePlanToStorage` checkpoint) MUST
    // still durably persist `ambKey`, `amb_slot:0`, and `AMBIGUOUS` marker so a subsequent completion CANNOT win!
    const absentRecoverRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPK';
    const absentRecoverAmbKey = `takehome_fact_ambiguous_v1:${absentRecoverRef}`;
    const absentRecoverRaw: Record<string, string> = {};
    let threwFirstAbsentAmbRead = false;
    const absentRecoverStorage: StorageLike = {
      getItem: (k) => {
        if (
          !threwFirstAbsentAmbRead &&
          k === absentRecoverAmbKey &&
          (new Error().stack ?? '').includes('tryCommitAmbiguousFact')
        ) {
          threwFirstAbsentAmbRead = true;
          throw new Error('ReadError: transient 1st getItem(ambKey) failure when ambKey is absent');
        }
        return k in absentRecoverRaw ? absentRecoverRaw[k]! : null;
      },
      setItem: (k, v) => {
        absentRecoverRaw[k] = v;
      },
      get length() {
        return Object.keys(absentRecoverRaw).length;
      },
      key: (i) => Object.keys(absentRecoverRaw)[i] ?? null,
    };
    const committedAfterAbsentRecover = savePlanToStorage(
      absentRecoverStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: absentRecoverRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Durable ambiguous lock after transient absent read error',
          checkedAt: '2026-12-07T11:03:00.000Z',
        },
      ),
    );
    expect(threwFirstAbsentAmbRead).toBe(true);
    expect(committedAfterAbsentRecover.probeStatus).toBe('AMBIGUOUS');
    expect(committedAfterAbsentRecover.probeDetail).toBe(
      'Durable ambiguous lock after transient absent read error',
    );
    expect(absentRecoverRaw[absentRecoverAmbKey]).toBeDefined();
    expect(absentRecoverRaw[`takehome_fact_amb_slot_v1:${absentRecoverRef}:0`]).toBeDefined();
    expect(absentRecoverRaw[`takehome_first_terminal_v1:${absentRecoverRef}`]).toBe('AMBIGUOUS');
    const blockedSubsequentComplete = savePlanToStorage(absentRecoverStorage, {
      ...doneA,
      probeReference: absentRecoverRef,
      remainderCompletedAt: '2026-12-07T11:10:00.000Z',
    });
    expect(blockedSubsequentComplete.probeStatus).toBe('AMBIGUOUS');
    expect(blockedSubsequentComplete.remainderCompletedAt).toBeNull();
    expect(getCompletedFlowTimestamp(absentRecoverStorage, absentRecoverRef)).toBeNull();

    // 19a(ii): `ambKey` throws throughout initial `tryCommitAmbiguousFact` and recovers to `null` at `existingAmbState`
    const checkpointRecoverRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPL';
    const checkpointRecoverAmbKey = `takehome_fact_ambiguous_v1:${checkpointRecoverRef}`;
    const checkpointRecoverRaw: Record<string, string> = {};
    let checkpointAmbThrows = 0;
    const checkpointRecoverStorage: StorageLike = {
      getItem: (k) => {
        if (k === checkpointRecoverAmbKey && checkpointAmbThrows < 6) {
          checkpointAmbThrows += 1;
          throw new Error('ReadError: transient outage throughout initial tryCommitAmbiguousFact');
        }
        return k in checkpointRecoverRaw ? checkpointRecoverRaw[k]! : null;
      },
      setItem: (k, v) => {
        checkpointRecoverRaw[k] = v;
      },
      get length() {
        return Object.keys(checkpointRecoverRaw).length;
      },
      key: (i) => Object.keys(checkpointRecoverRaw)[i] ?? null,
    };
    const checkpointCommitted = savePlanToStorage(
      checkpointRecoverStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: checkpointRecoverRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Committed on savePlanToStorage recovery checkpoint',
          checkedAt: '2026-12-07T11:04:00.000Z',
        },
      ),
    );
    expect(checkpointCommitted.probeStatus).toBe('AMBIGUOUS');
    expect(checkpointCommitted.probeDetail).toBe('Committed on savePlanToStorage recovery checkpoint');
    expect(checkpointRecoverRaw[checkpointRecoverAmbKey]).toBeDefined();
    expect(checkpointRecoverRaw[`takehome_first_terminal_v1:${checkpointRecoverRef}`]).toBe('AMBIGUOUS');

    // 19a(iii): Non-enumerable `{ getItem, setItem }` adapter (no `key`/`length`) where `ambKey` throws on 1st read
    // inside `tryCommitAmbiguousFact` (`ambAlreadyExistsUnreadable = true`) and recovers to `null` on `reAdjudicateUnreadableAmb`!
    const nonEnumAbsentRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPS';
    const nonEnumAbsentAmbKey = `takehome_fact_ambiguous_v1:${nonEnumAbsentRef}`;
    const nonEnumAbsentRaw: Record<string, string> = {};
    let threwNonEnumAbsentOnce = false;
    const nonEnumAbsentStorage: StorageLike = {
      getItem: (k) => {
        if (
          !threwNonEnumAbsentOnce &&
          k === nonEnumAbsentAmbKey &&
          (new Error().stack ?? '').includes('tryCommitAmbiguousFact')
        ) {
          threwNonEnumAbsentOnce = true;
          throw new Error('ReadError: non-enumerable transient 1st ambKey read failure');
        }
        return k in nonEnumAbsentRaw ? nonEnumAbsentRaw[k]! : null;
      },
      setItem: (k, v) => {
        nonEnumAbsentRaw[k] = v;
      },
    };
    const nonEnumCommitted = savePlanToStorage(
      nonEnumAbsentStorage,
      applyOnChainProbeResult(
        { ...baseA, probeReference: nonEnumAbsentRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          detail: 'Non-enumerable recovered-absent durable lock',
          checkedAt: '2026-12-07T11:04:30.000Z',
        },
      ),
    );
    expect(threwNonEnumAbsentOnce).toBe(true);
    expect(nonEnumCommitted.probeStatus).toBe('AMBIGUOUS');
    expect(nonEnumCommitted.probeDetail).toBe('Non-enumerable recovered-absent durable lock');
    expect(nonEnumAbsentRaw[nonEnumAbsentAmbKey]).toBeDefined();
    expect(nonEnumAbsentRaw[`takehome_fact_amb_slot_v1:${nonEnumAbsentRef}:0`]).toBeDefined();
    expect(nonEnumAbsentRaw[`takehome_first_terminal_v1:${nonEnumAbsentRef}`]).toBe('AMBIGUOUS');

    // 19b. R34 High #2: Real two-OS-thread (`node:worker_threads`) concurrency over a SharedArrayBuffer-backed
    // `StorageLike` adapter where both workers start on a simultaneous `Atomics.wait` barrier and contend on
    // `withCrossWorkerAmbLock` (Lamport 1987 Fast Mutual Exclusion): `ambKey` and `amb_slot:0` MUST NEVER be
    // overwritten by the second worker, and BOTH workers MUST return the exact same winning `checkedAt` & `detail`!
    const sab = new SharedArrayBuffer(256 * 1024);
    const sabCtrl = new Int32Array(sab, 0, 8); // [0]=spinlock, [1]=byteLen, [2]=readyCount, [3]=goFlag
    const planStorageFileUrl = new URL('../plan-storage.ts', import.meta.url);
    const planStoragePath = fileURLToPath(planStorageFileUrl);
    const realThreadRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPM';
    const workerScript = `
      import { workerData, parentPort } from 'node:worker_threads';
      import { savePlanToStorage } from ${JSON.stringify(planStoragePath)};

      const { sab, planToSave, delayInAmbSetMs } = workerData;
      const ctrl = new Int32Array(sab, 0, 8);
      const dataBytes = new Uint8Array(sab, 32);
      const enc = new TextEncoder();
      const dec = new TextDecoder();

      function withSabSpin(fn) {
        while (Atomics.compareExchange(ctrl, 0, 0, 1) !== 0) {
          // spin
        }
        try {
          return fn();
        } finally {
          Atomics.store(ctrl, 0, 0);
        }
      }
      function readMap() {
        const len = ctrl[1];
        if (len === 0) return {};
        return JSON.parse(dec.decode(dataBytes.slice(0, len)));
      }
      function writeMap(obj) {
        const bytes = enc.encode(JSON.stringify(obj));
        dataBytes.set(bytes, 0);
        ctrl[1] = bytes.byteLength;
      }

      const sharedStorage = {
        getItem(k) {
          return withSabSpin(() => {
            const m = readMap();
            return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null;
          });
        },
        setItem(k, v) {
          if (delayInAmbSetMs > 0 && k.startsWith('takehome_fact_ambiguous_v1:')) {
            const end = Date.now() + delayInAmbSetMs;
            while (Date.now() < end) {
              // Hold inside critical section between setItem(ambKey) and recordAmbSlotWitness
              // so Worker 2 hits live Lamport lock contention and MUST wait rather than clobbering amb_slot:0!
            }
          }
          withSabSpin(() => {
            const m = readMap();
            m[k] = String(v);
            writeMap(m);
          });
        },
        get length() {
          return withSabSpin(() => Object.keys(readMap()).length);
        },
        key(i) {
          return withSabSpin(() => Object.keys(readMap())[i] ?? null);
        },
      };

      Atomics.add(ctrl, 2, 1);
      Atomics.notify(ctrl, 2);
      while (Atomics.load(ctrl, 3) === 0) {
        Atomics.wait(ctrl, 3, 0, 50);
      }

      const saved = savePlanToStorage(sharedStorage, planToSave);
      parentPort.postMessage({
        probeStatus: saved.probeStatus,
        probeCheckedAt: saved.probeCheckedAt,
        probeDetail: saved.probeDetail,
      });
    `;

    const spawnAmbWorker = (detail: string, checkedAt: string, delayInAmbSetMs: number) =>
      new Promise<{ probeStatus: string; probeCheckedAt: string | null; probeDetail: string | null }>(
        (resolve, reject) => {
          const planToSave = applyOnChainProbeResult(
            { ...baseA, probeReference: realThreadRef, swapCompleted: true },
            {
              status: 'AMBIGUOUS',
              signature: null,
              slot: null,
              detail,
              checkedAt,
            },
          );
          const w = new Worker(workerScript, {
            eval: true,
            execArgv: ['--import', 'tsx'],
            workerData: {
              sab,
              planToSave,
              delayInAmbSetMs,
            },
          });
          w.once('message', (msg) => {
            void w.terminate();
            resolve(msg);
          });
          w.once('error', (err) => {
            void w.terminate();
            reject(err);
          });
        },
      );

    const pW1 = spawnAmbWorker('Worker-Thread-1 detail (11:02)', '2026-12-07T11:02:00.000Z', 40);
    const pW2 = spawnAmbWorker('Worker-Thread-2 detail (11:06)', '2026-12-07T11:06:00.000Z', 0);
    let workerFailure: unknown = null;
    pW1.catch((e) => {
      workerFailure = e;
    });
    pW2.catch((e) => {
      workerFailure = e;
    });
    const waitReadyDeadline = Date.now() + 10_000;
    while (Atomics.load(sabCtrl, 2) < 2 && workerFailure === null && Date.now() < waitReadyDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    if (workerFailure !== null) {
      throw workerFailure;
    }
    expect(Atomics.load(sabCtrl, 2)).toBe(2);
    Atomics.store(sabCtrl, 3, 1);
    Atomics.notify(sabCtrl, 3);

    const [resW1, resW2] = await Promise.all([pW1, pW2]);
    const finalSabJson = new TextDecoder().decode(new Uint8Array(sab, 32, sabCtrl[1]));
    const finalSabMap = JSON.parse(finalSabJson) as Record<string, string>;
    const slot0Fact = JSON.parse(finalSabMap[`takehome_fact_amb_slot_v1:${realThreadRef}:0`]!) as {
      checkedAt: string;
      detail: string;
    };
    expect(finalSabMap[`takehome_fact_amb_slot_v1:${realThreadRef}:1`]).toBeUndefined();
    expect(resW1.probeStatus).toBe('AMBIGUOUS');
    expect(resW2.probeStatus).toBe('AMBIGUOUS');
    expect(resW1.probeDetail).toBe(slot0Fact.detail);
    expect(resW2.probeDetail).toBe(slot0Fact.detail);
    expect(resW1.probeCheckedAt).toBe(slot0Fact.checkedAt);
    expect(resW2.probeCheckedAt).toBe(slot0Fact.checkedAt);
    expect(JSON.parse(finalSabMap[`takehome_fact_ambiguous_v1:${realThreadRef}`]!).detail).toBe(
      slot0Fact.detail,
    );

    // 19c. R34 Medium #3: (i) `length` works while `key(i)` throws + quota allows ONLY `done_plan_v6` and
    // `takehome_plan_v5_index`; (ii) `key(i)` returns duplicate keys with unchanged `length` — a fresh wrapper
    // object (empty WeakMap) calling unhinted `getCompletedFlowTimestamp` MUST still find `'11:08'` via fallback index!
    const keyThrowIdxRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPN';
    const keyThrowIdxDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', keyThrowIdxRef);
    const keyThrowIdxRaw: Record<string, string> = {};
    const makeKeyThrowIdxAdapter = (): StorageLike => ({
      getItem: (k) => (k in keyThrowIdxRaw ? keyThrowIdxRaw[k]! : null),
      setItem: (k, v) => {
        if (k !== keyThrowIdxDoneKey && k !== 'takehome_plan_v5_index') {
          throw new Error('QuotaExceededError: only doneKey and fallback index fit');
        }
        keyThrowIdxRaw[k] = v;
      },
      get length() {
        return Object.keys(keyThrowIdxRaw).length;
      },
      key: () => {
        throw new Error('SecurityError: storage.key() blocked while length works');
      },
    });
    savePlanToStorage(makeKeyThrowIdxAdapter(), { ...doneA, probeReference: keyThrowIdxRef });
    expect(keyThrowIdxRaw['takehome_plan_v5_index']).toContain(keyThrowIdxDoneKey);
    // Query through a brand-new adapter instance so `ADAPTER_KNOWN_SLOT_KEYS` WeakMap has zero entries!
    expect(getCompletedFlowTimestamp(makeKeyThrowIdxAdapter(), keyThrowIdxRef)).toBe(
      '2026-12-07T11:08:00.000Z',
    );

    const dupKeyIdxRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPP';
    const dupKeyIdxDoneKey = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', dupKeyIdxRef);
    const dupKeyIdxRaw: Record<string, string> = {
      dummy_key_0: '1',
      [dupKeyIdxDoneKey]: JSON.stringify({
        ...doneA,
        probeReference: dupKeyIdxRef,
        remainderCompletedAt: '2026-12-07T11:08:00.000Z',
      }),
      takehome_plan_v5_index: JSON.stringify([dupKeyIdxDoneKey]),
    };
    const dupKeyAdapter: StorageLike = {
      getItem: (k) => (k in dupKeyIdxRaw ? dupKeyIdxRaw[k]! : null),
      setItem: (k, v) => {
        dupKeyIdxRaw[k] = v;
      },
      get length() {
        return 3;
      },
      // Buggy custom `key(i)` returns `'dummy_key_0'` for all indices 0..2 (duplicate keys, never null, stable length)!
      key: () => 'dummy_key_0',
    };
    expect(getCompletedFlowTimestamp(dupKeyAdapter, dupKeyIdxRef)).toBe('2026-12-07T11:08:00.000Z');

    // 19d. R34 Medium #4: Read-only upgrade compatibility for R33 (`c86a961`) stores containing legacy
    // `takehome_fact_amb_item_v1:<ref>:<seq>:<hash>` witnesses where primary `ambKey` held a second writer's
    // value before healing hit quota (and no `amb_slot` exists yet)!
    const makeEnumerableStorage = (initial: Record<string, string>): StorageLike => {
      const store = { ...initial };
      return {
        getItem: (k) => (k in store ? store[k]! : null),
        setItem: (k, v) => {
          store[k] = v;
        },
        get length() {
          return Object.keys(store).length;
        },
        key: (i) => Object.keys(store)[i] ?? null,
      };
    };
    const legacyR33Ref = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPQ';
    const legacyR33Storage = makeEnumerableStorage({
      [buildDraftPlanSlotKey(swapRoute.routeKey, '3000000000', legacyR33Ref)]: JSON.stringify({
        ...baseA,
        probeReference: legacyR33Ref,
        swapCompleted: true,
      }),
      [`takehome_active_ref_v1:${slotKey}`]: legacyR33Ref,
      [`takehome_first_terminal_v1:${legacyR33Ref}`]: 'AMBIGUOUS',
      [`takehome_fact_ambiguous_v1:${legacyR33Ref}`]: JSON.stringify({
        checkedAt: '2026-12-07T11:06:00.000Z',
        detail: 'Second writer unhealed primary ambKey from R33',
      }),
      [`takehome_fact_amb_item_v1:${legacyR33Ref}:00000001:deadbeef`]: JSON.stringify({
        checkedAt: '2026-12-07T11:02:00.000Z',
        detail: 'First writer R33 legacy amb_item witness',
      }),
      [`takehome_fact_amb_item_v1:${legacyR33Ref}:00000002:cafebabe`]: JSON.stringify({
        checkedAt: '2026-12-07T11:06:00.000Z',
        detail: 'Second writer R33 legacy amb_item witness',
      }),
    });
    const upgradedR33Loaded = loadPlanForSlot(legacyR33Storage, swapRoute.routeKey, '3000000000');
    expect(upgradedR33Loaded?.probeStatus).toBe('AMBIGUOUS');
    expect(upgradedR33Loaded?.probeCheckedAt).toBe('2026-12-07T11:02:00.000Z');
    expect(upgradedR33Loaded?.probeDetail).toBe('First writer R33 legacy amb_item witness');

    // 19d(ii): R33 store where `ambKey` itself hit quota and ONLY `takehome_fact_amb_item_v1` + `first_terminal` landed!
    const legacyR33ItemOnlyRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPR';
    const legacyR33ItemOnlyStorage = makeEnumerableStorage({
      [buildDraftPlanSlotKey(swapRoute.routeKey, '3000000000', legacyR33ItemOnlyRef)]: JSON.stringify({
        ...baseA,
        probeReference: legacyR33ItemOnlyRef,
        swapCompleted: true,
      }),
      [`takehome_active_ref_v1:${slotKey}`]: legacyR33ItemOnlyRef,
      [`takehome_first_terminal_v1:${legacyR33ItemOnlyRef}`]: 'AMBIGUOUS_PENDING',
      [`takehome_fact_amb_item_v1:${legacyR33ItemOnlyRef}:00000001:deadbeef`]: JSON.stringify({
        checkedAt: '2026-12-07T11:01:00.000Z',
        detail: 'Quota-surviving R33 legacy amb_item without primary ambKey',
      }),
    });
    const upgradedR33ItemOnlyLoaded = loadPlanForSlot(
      legacyR33ItemOnlyStorage,
      swapRoute.routeKey,
      '3000000000',
    );
    expect(upgradedR33ItemOnlyLoaded?.probeStatus).toBe('AMBIGUOUS');
    expect(upgradedR33ItemOnlyLoaded?.probeCheckedAt).toBe('2026-12-07T11:01:00.000Z');
    expect(upgradedR33ItemOnlyLoaded?.probeDetail).toBe(
      'Quota-surviving R33 legacy amb_item without primary ambKey',
    );
  });

  it(
    'seals R36 cross-worker lock timeout & 1400ms contention, unpersisted AMBIGUOUS draft guard, R33 amb_item-only upgrade, and concurrent fallback index writes',
    async () => {
      const market = makeMarket([
        makeTicker({
          exchangeId: 'okex',
          exchangeName: 'OKX',
          coinId: 'usd-coin',
          base: 'USDC',
          target: 'EUR',
          last: 0.925,
          bidAskSpreadPct: 0.04,
          costToMoveDownUsd: 500_000,
        }),
      ]);
      const jupiterQuote: JupiterSwapQuote = {
        inputAsset: 'SOL',
        outputAsset: 'USDC',
        inputMint: CASHOUT_ASSETS.SOL.mint,
        outputMint: CASHOUT_ASSETS.USDC.mint,
        inAmountAtomic: '3000000000',
        outAmountAtomic: '300000000',
        otherAmountThresholdAtomic: '298500000',
        priceImpactPct: 0.01,
        slippageBps: 50,
        contextSlot: 310_000_000,
        fetchedAt: '2026-12-07T11:00:00.000Z',
        source: 'live-jupiter',
      };
      const receipt = evaluateCashoutRoutes({
        fiat: 'EUR',
        inputAsset: 'SOL',
        inputAmount: 3,
        userRegion: 'EEA',
        market,
        swapQuotes: [jupiterQuote],
        nowIso: '2026-12-07T11:00:00.000Z',
      });
      const swapRoute = receipt.rankedRoutes[0]!;
      const slotKey = buildPlanStorageKey(swapRoute.routeKey, '3000000000');
      const basePlan = createSafeCashoutPlan({
        planId: 'plan-r36-base',
        mode: 'real',
        route: swapRoute,
        inputAmount: 3,
        swapAmountConfirmedByUser: true,
        totalSellAmount: 300,
        depositAddress: DEPOSIT_ADDR,
        probeReference: PROBE_REF,
        remainderReference: REM_REF,
        nowIso: '2026-12-07T11:00:00.000Z',
      });
      const donePlan = markRemainderCompleted(
        attestExchangeCreditReceived(
          applyOnChainProbeResult(
            { ...basePlan, swapCompleted: true },
            {
              status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
              signature:
                'SigR36Base1111111111111111111111111111111111111111111111111111111111111111111111111111',
              slot: 310_000_900,
              detail: 'Verified single probe transfer',
              checkedAt: '2026-12-07T11:05:00.000Z',
            },
          ),
          '2026-12-07T11:06:00.000Z',
        ),
        null,
        '2026-12-07T11:08:00.000Z',
      );

      // 20a. R35 High #1 & Verifier 2b:
      // (i) 1,400 ms real two-Worker contention (< 2,500 ms wait budget): Worker 2 waits until Worker 1 releases
      //     the lock, `primaryWrites === 1`, `slot1 === undefined`, and BOTH workers return Worker 1's detail!
      // (ii) 2,750 ms real two-Worker contention (> 2,500 ms wait budget while 10s lease is still live): Worker 2
      //      times out (`acquired === false`), NEVER enters the write path (`primaryWrites === 1`, `slot1 === undefined`,
      //      `slot0` remains Worker 1's detail!), and returns a temporary fail-closed lock!
      const planStoragePath = fileURLToPath(new URL('../plan-storage.ts', import.meta.url));
      const runTwoWorkerContentionProbe = async (ref: string, holdMs: number) => {
        const sab = new SharedArrayBuffer(256 * 1024);
        // ctrl: [0]=spinlock, [1]=byteLen, [2]=w1EnteredSetAmb, [3]=primaryWrites
        const ctrl = new Int32Array(sab, 0, 8);
        const workerCode = `
          import { workerData, parentPort } from 'node:worker_threads';
          import { isTemporaryUnreadableAmbiguousLock, savePlanToStorage } from ${JSON.stringify(planStoragePath)};

          const { sab, planToSave, role, holdMs } = workerData;
          const ctrl = new Int32Array(sab, 0, 8);
          const dataBytes = new Uint8Array(sab, 32);
          const enc = new TextEncoder();
          const dec = new TextDecoder();

          function withSpin(fn) {
            while (Atomics.compareExchange(ctrl, 0, 0, 1) !== 0) {}
            try {
              return fn();
            } finally {
              Atomics.store(ctrl, 0, 0);
            }
          }
          function readMap() {
            const len = ctrl[1];
            if (len === 0) return {};
            return JSON.parse(dec.decode(dataBytes.slice(0, len)));
          }
          function writeMap(obj) {
            const bytes = enc.encode(JSON.stringify(obj));
            dataBytes.set(bytes, 0);
            ctrl[1] = bytes.byteLength;
          }

          const sharedStorage = {
            getItem(k) {
              return withSpin(() => {
                const m = readMap();
                return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null;
              });
            },
            setItem(k, v) {
              if (k.startsWith('takehome_fact_ambiguous_v1:')) {
                Atomics.add(ctrl, 3, 1);
                if (role === 1 && holdMs > 0) {
                  // Signal Worker 2 to begin contending WHILE Worker 1 holds the lock mid-write!
                  Atomics.store(ctrl, 2, 1);
                  Atomics.notify(ctrl, 2);
                  const end = Date.now() + holdMs;
                  while (Date.now() < end) {}
                }
              }
              withSpin(() => {
                const m = readMap();
                m[k] = String(v);
                writeMap(m);
              });
            },
            get length() {
              return withSpin(() => Object.keys(readMap()).length);
            },
            key(i) {
              return withSpin(() => Object.keys(readMap())[i] ?? null);
            },
          };

          if (role === 2) {
            while (Atomics.load(ctrl, 2) === 0) {
              Atomics.wait(ctrl, 2, 0, 50);
            }
          }
          const saved = savePlanToStorage(sharedStorage, planToSave);
          parentPort.postMessage({
            probeStatus: saved.probeStatus,
            probeCheckedAt: saved.probeCheckedAt,
            probeDetail: saved.probeDetail,
            isTemporary: isTemporaryUnreadableAmbiguousLock(saved),
          });
        `;

        const launch = (role: 1 | 2, detail: string, checkedAt: string) =>
          new Promise<{
            probeStatus: string;
            probeCheckedAt: string | null;
            probeDetail: string | null;
            isTemporary: boolean;
          }>((resolve, reject) => {
            const planToSave = applyOnChainProbeResult(
              { ...basePlan, probeReference: ref, swapCompleted: true },
              { status: 'AMBIGUOUS', signature: null, slot: null, detail, checkedAt },
            );
            const w = new Worker(workerCode, {
              eval: true,
              execArgv: ['--import', 'tsx'],
              workerData: { sab, planToSave, role, holdMs },
            });
            w.once('message', (msg) => {
              void w.terminate();
              resolve(msg);
            });
            w.once('error', (err) => {
              void w.terminate();
              reject(err);
            });
          });

        const [w1, w2] = await Promise.all([
          launch(1, 'Worker-1 authoritative first detail', '2026-12-07T11:02:00.000Z'),
          launch(2, 'Worker-2 contending second detail', '2026-12-07T11:06:00.000Z'),
        ]);
        const finalMap = JSON.parse(
          new TextDecoder().decode(new Uint8Array(sab, 32, ctrl[1])),
        ) as Record<string, string>;
        return { w1, w2, primaryWrites: Atomics.load(ctrl, 3), finalMap };
      };

      const probe1400 = await runTwoWorkerContentionProbe(
        '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPT',
        1_400,
      );
      expect(probe1400.primaryWrites).toBe(1);
      expect(
        probe1400.finalMap['takehome_fact_amb_slot_v1:5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPT:1'],
      ).toBeUndefined();
      expect(probe1400.w1.probeDetail).toBe('Worker-1 authoritative first detail');
      expect(probe1400.w2.probeDetail).toBe('Worker-1 authoritative first detail');
      expect(probe1400.w1.probeCheckedAt).toBe('2026-12-07T11:02:00.000Z');
      expect(probe1400.w2.probeCheckedAt).toBe('2026-12-07T11:02:00.000Z');
      expect(probe1400.w2.isTemporary).toBe(false);

      const probe2750 = await runTwoWorkerContentionProbe(
        '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPU',
        2_750,
      );
      expect(probe2750.primaryWrites).toBe(1);
      expect(
        probe2750.finalMap['takehome_fact_amb_slot_v1:5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPU:1'],
      ).toBeUndefined();
      expect(
        JSON.parse(
          probe2750.finalMap['takehome_fact_amb_slot_v1:5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPU:0']!,
        ).detail,
      ).toBe('Worker-1 authoritative first detail');
      expect(
        JSON.parse(
          probe2750.finalMap['takehome_fact_ambiguous_v1:5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPU']!,
        ).detail,
      ).toBe('Worker-1 authoritative first detail');
      expect(probe2750.w1.probeDetail).toBe('Worker-1 authoritative first detail');
      expect(probe2750.w2.probeStatus).toBe('AMBIGUOUS');
      expect(probe2750.w2.isTemporary).toBe(true);

      // 20a(iii): Mid-handshake lock write throw while a live peer holds `lockY` MUST NOT enter critical section!
      const hsFailRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPV';
      const hsFailDraftKey = buildDraftPlanSlotKey(swapRoute.routeKey, '3000000000', hsFailRef);
      const hsFailRaw: Record<string, string> = {
        [`takehome_amb_lock_y_v1:${hsFailRef}`]: `live-peer-holder|${Date.now()}`,
      };
      const hsFailStorage: StorageLike = {
        getItem: (k) => (k in hsFailRaw ? hsFailRaw[k]! : null),
        setItem: (k, v) => {
          if (k.startsWith('takehome_amb_lock_x_v1:')) {
            throw new Error('QuotaExceededError: mid-handshake lockX write failed');
          }
          hsFailRaw[k] = v;
        },
        get length() {
          return Object.keys(hsFailRaw).length;
        },
        key: (i) => Object.keys(hsFailRaw)[i] ?? null,
      };
      const hsFailRes = savePlanToStorage(
        hsFailStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: hsFailRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            detail: 'Must not write while peer holds live lock and handshake throws',
            checkedAt: '2026-12-07T11:06:00.000Z',
          },
        ),
      );
      expect(hsFailRes.probeStatus).toBe('AMBIGUOUS');
      expect(isTemporaryUnreadableAmbiguousLock(hsFailRes)).toBe(true);
      expect(hsFailRaw[`takehome_fact_ambiguous_v1:${hsFailRef}`]).toBeUndefined();
      expect(hsFailRaw[`takehome_fact_amb_slot_v1:${hsFailRef}:0`]).toBeUndefined();
      expect(JSON.parse(hsFailRaw[hsFailDraftKey]!).probeStatus).toBe('PROBE_REQUIRED');

      // 20b. R35 High #2 + R36 Low: Across direct write AND all 3 recovery checkpoints (`existingAmbState`,
      // `midAmbState`, `lateAmbState`, blocking `key()` enumeration while `ambReadOutage` is active so each
      // checkpoint genuinely triggers the first `ambKey` write attempt!), if `ambKey` recovers to `null` on read
      // and `setItem(ambKey)` fails `QuotaExceededError`, `draftKey` MUST NEVER be written as `'AMBIGUOUS'`!
      const distinctCheckpointSites = new Set<string>();
      for (const throwReadsBeforeNull of [0, 6, 7, 8] as const) {
        const quotaAmbRef = `5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpA${throwReadsBeforeNull}W`;
        const quotaAmbKey = `takehome_fact_ambiguous_v1:${quotaAmbRef}`;
        const quotaDraftKey = buildDraftPlanSlotKey(swapRoute.routeKey, '3000000000', quotaAmbRef);
        const quotaAmbRaw: Record<string, string> = {};
        let ambReadsSoFar = 0;
        let ambReadOutage = throwReadsBeforeNull > 0;
        let blockAmbWrites = true;
        let firstAttemptSite = '';
        const quotaAmbStorage: StorageLike = {
          getItem: (k) => {
            if (k === quotaAmbKey) {
              if (ambReadsSoFar < throwReadsBeforeNull) {
                ambReadsSoFar += 1;
                throw new Error('ReadError: transient ambKey outage before checkpoint recovery');
              }
              ambReadOutage = false;
            }
            return k in quotaAmbRaw ? quotaAmbRaw[k]! : null;
          },
          setItem: (k, v) => {
            if (
              blockAmbWrites &&
              (k.startsWith('takehome_fact_ambiguous_v1:') || k.startsWith('takehome_fact_amb_slot_v1:'))
            ) {
              if (!firstAttemptSite && k === quotaAmbKey) {
                firstAttemptSite =
                  (new Error().stack ?? '')
                    .split('\n')
                    .find((line) => line.includes('savePlanToStorage'))
                    ?.trim() ?? 'unknown';
              }
              throw new Error('QuotaExceededError: ambKey write blocked');
            }
            quotaAmbRaw[k] = v;
          },
          get length() {
            return Object.keys(quotaAmbRaw).length;
          },
          key: (i) => {
            if (ambReadOutage) {
              throw new Error('SecurityError: enumeration temporarily unavailable during read outage');
            }
            return Object.keys(quotaAmbRaw)[i] ?? null;
          },
        };
        const unpersistedAmb = savePlanToStorage(
          quotaAmbStorage,
          applyOnChainProbeResult(
            { ...basePlan, probeReference: quotaAmbRef, swapCompleted: true },
            {
              status: 'AMBIGUOUS',
              signature: null,
              slot: null,
              detail: `Deferred ambiguous detail (throws=${throwReadsBeforeNull})`,
              checkedAt: '2026-12-07T11:04:00.000Z',
            },
          ),
        );
        distinctCheckpointSites.add(firstAttemptSite);
        expect(unpersistedAmb.probeStatus).toBe('AMBIGUOUS');
        expect(isTemporaryUnreadableAmbiguousLock(unpersistedAmb)).toBe(true);
        expect(quotaAmbRaw[quotaAmbKey]).toBeUndefined();
        expect(JSON.parse(quotaAmbRaw[quotaDraftKey]!).probeStatus).toBe('PROBE_REQUIRED');

        // Once quota recovers, retrying `savePlanToStorage(storage, unpersistedAmb)` commits `ambKey` + `draftKey`!
        blockAmbWrites = false;
        const retriedCommitted = savePlanToStorage(quotaAmbStorage, unpersistedAmb);
        expect(retriedCommitted.probeStatus).toBe('AMBIGUOUS');
        expect(isTemporaryUnreadableAmbiguousLock(retriedCommitted)).toBe(false);
        expect(retriedCommitted.probeDetail).toBe(
          `Deferred ambiguous detail (throws=${throwReadsBeforeNull})`,
        );
        expect(quotaAmbRaw[quotaAmbKey]).toBeDefined();
        expect(JSON.parse(quotaAmbRaw[quotaDraftKey]!).probeStatus).toBe('AMBIGUOUS');
      }
      // Verify all 4 distinct call sites (direct + 3 checkpoints in `savePlanToStorage`) were genuinely exercised!
      expect(distinctCheckpointSites.size).toBe(4);

      // 20c. R35 High #3: Upgraded R33 (`c86a961`) store where quota allowed ONLY `takehome_fact_amb_item_v1`
      // (with NO `ambKey`, NO `amb_slot`, AND NO `takehome_first_terminal_v1` marker!) MUST load as `AMBIGUOUS`
      // AND block subsequent completion writes — while a fresh empty storage still uses 0 `storage.key()` calls!
      const bareR33Ref = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPX';
      const bareR33Raw: Record<string, string> = {
        [buildDraftPlanSlotKey(swapRoute.routeKey, '3000000000', bareR33Ref)]: JSON.stringify({
          ...basePlan,
          probeReference: bareR33Ref,
          swapCompleted: true,
        }),
        [`takehome_active_ref_v1:${slotKey}`]: bareR33Ref,
        [`takehome_fact_amb_item_v1:${bareR33Ref}:00000001_deadbeef`]: JSON.stringify({
          checkedAt: '2026-12-07T11:01:00.000Z',
          detail: 'R33 bare amb_item witness without marker or primary ambKey',
        }),
      };
      const bareR33Storage: StorageLike = {
        getItem: (k) => (k in bareR33Raw ? bareR33Raw[k]! : null),
        setItem: (k, v) => {
          bareR33Raw[k] = v;
        },
        get length() {
          return Object.keys(bareR33Raw).length;
        },
        key: (i) => Object.keys(bareR33Raw)[i] ?? null,
      };
      const bareR33Loaded = loadPlanForSlot(bareR33Storage, swapRoute.routeKey, '3000000000');
      expect(bareR33Loaded?.probeStatus).toBe('AMBIGUOUS');
      expect(bareR33Loaded?.probeCheckedAt).toBe('2026-12-07T11:01:00.000Z');
      expect(bareR33Loaded?.probeDetail).toBe(
        'R33 bare amb_item witness without marker or primary ambKey',
      );
      const blockedByBareR33 = savePlanToStorage(bareR33Storage, {
        ...donePlan,
        probeReference: bareR33Ref,
        remainderCompletedAt: '2026-12-07T11:10:00.000Z',
      });
      expect(blockedByBareR33.probeStatus).toBe('AMBIGUOUS');
      expect(blockedByBareR33.remainderCompletedAt).toBeNull();
      expect(getCompletedFlowTimestamp(bareR33Storage, bareR33Ref)).toBeNull();

      // Verify brand-new empty storage normal draft save + load STILL makes 0 `storage.key()` calls!
      const freshDraftRaw: Record<string, string> = {};
      let freshKeyCalls = 0;
      const freshDraftStorage: StorageLike = {
        getItem: (k) => (k in freshDraftRaw ? freshDraftRaw[k]! : null),
        setItem: (k, v) => {
          freshDraftRaw[k] = v;
        },
        get length() {
          return Object.keys(freshDraftRaw).length;
        },
        key: (i) => {
          freshKeyCalls += 1;
          return Object.keys(freshDraftRaw)[i] ?? null;
        },
      };
      savePlanToStorage(freshDraftStorage, basePlan);
      expect(loadPlanForSlot(freshDraftStorage, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
        PROBE_REF,
      );
      expect(freshKeyCalls).toBe(0);

      // 20d. R35 Medium #4: Two overlapping completion writes reading the same initial `takehome_plan_v5_index`
      // on an adapter whose `key()` throws (and quota allows ONLY `done_plan_v6` + `takehome_plan_v5_index`)
      // MUST preserve BOTH entries when queried unhinted from a brand-new adapter wrapper!
      const idxRaceRefA = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPY';
      const idxRaceRefB = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqPZ';
      const idxRaceDoneKeyA = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', idxRaceRefA);
      const idxRaceDoneKeyB = buildDonePlanSlotKey('okex_usdc_eur', '500000000', idxRaceRefB);
      const idxRaceRaw: Record<string, string> = {};
      let interleavedSecondDone = false;
      const makeStrictIdxAdapter = (interleaveOnFirstIndexSet: boolean): StorageLike => ({
        getItem: (k) => (k in idxRaceRaw ? idxRaceRaw[k]! : null),
        setItem: (k, v) => {
          if (k !== idxRaceDoneKeyA && k !== idxRaceDoneKeyB && k !== 'takehome_plan_v5_index') {
            throw new Error('QuotaExceededError: strict done_plan_v6 + fallback index only');
          }
          if (interleaveOnFirstIndexSet && !interleavedSecondDone && k === 'takehome_plan_v5_index') {
            interleavedSecondDone = true;
            // Writer B completes synchronously right as Writer A attempts its initial index write!
            savePlanToStorage(makeStrictIdxAdapter(false), {
              ...donePlan,
              routeKey: 'okex_usdc_eur',
              inputAmountAtomic: '500000000',
              probeReference: idxRaceRefB,
              remainderCompletedAt: '2026-12-07T11:09:00.000Z',
            });
          }
          idxRaceRaw[k] = v;
        },
        get length() {
          return Object.keys(idxRaceRaw).length;
        },
        key: () => {
          throw new Error('SecurityError: storage.key() blocked');
        },
      });
      savePlanToStorage(makeStrictIdxAdapter(true), {
        ...donePlan,
        probeReference: idxRaceRefA,
        remainderCompletedAt: '2026-12-07T11:08:00.000Z',
      });
      expect(interleavedSecondDone).toBe(true);
      // Brand-new adapter wrapper (empty WeakMap) MUST resolve BOTH unhinted completion timestamps!
      const freshQueryAdapter = makeStrictIdxAdapter(false);
      expect(getCompletedFlowTimestamp(freshQueryAdapter, idxRaceRefA)).toBe('2026-12-07T11:08:00.000Z');
      expect(getCompletedFlowTimestamp(freshQueryAdapter, idxRaceRefB)).toBe('2026-12-07T11:09:00.000Z');

      // 20d(ii): Two concurrent `node:worker_threads` Workers completing distinct flows on a SharedArrayBuffer
      // storage whose `key()` throws (and quota blocks direct `completed_flow_v1`/`completed_plan_v1`/`fact_done_ts`)
      // MUST preserve BOTH entries in `takehome_plan_v5_index` when queried from a fresh main-thread adapter!
      const idxSab = new SharedArrayBuffer(256 * 1024);
      const idxCtrl = new Int32Array(idxSab, 0, 8);
      const wIdxRef1 = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ1';
      const wIdxRef2 = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ2';
      const idxWorkerScript = `
        import { workerData, parentPort } from 'node:worker_threads';
        import { savePlanToStorage } from ${JSON.stringify(planStoragePath)};

        const { sab, planToSave } = workerData;
        const ctrl = new Int32Array(sab, 0, 8);
        const dataBytes = new Uint8Array(sab, 32);
        const enc = new TextEncoder();
        const dec = new TextDecoder();

        function withSpin(fn) {
          while (Atomics.compareExchange(ctrl, 0, 0, 1) !== 0) {}
          try {
            return fn();
          } finally {
            Atomics.store(ctrl, 0, 0);
          }
        }
        function readMap() {
          const len = ctrl[1];
          if (len === 0) return {};
          return JSON.parse(dec.decode(dataBytes.slice(0, len)));
        }
        function writeMap(obj) {
          const bytes = enc.encode(JSON.stringify(obj));
          dataBytes.set(bytes, 0);
          ctrl[1] = bytes.byteLength;
        }

        const storage = {
          getItem(k) {
            return withSpin(() => {
              const m = readMap();
              return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null;
            });
          },
          setItem(k, v) {
            if (
              k.startsWith('takehome_completed_flow_v1:') ||
              k.startsWith('takehome_completed_plan_v1:') ||
              k.startsWith('takehome_fact_done_ts_v1:') ||
              k === 'takehome_completed_cashout_flows_v1'
            ) {
              throw new Error('QuotaExceededError: only done_plan_v6 + fallback index + lock keys fit');
            }
            withSpin(() => {
              const m = readMap();
              m[k] = String(v);
              writeMap(m);
            });
          },
          get length() {
            return withSpin(() => Object.keys(readMap()).length);
          },
          key() {
            throw new Error('SecurityError: storage.key() blocked');
          },
        };

        Atomics.add(ctrl, 2, 1);
        Atomics.notify(ctrl, 2);
        while (Atomics.load(ctrl, 3) === 0) {
          Atomics.wait(ctrl, 3, 0, 50);
        }
        savePlanToStorage(storage, planToSave);
        parentPort.postMessage({ ok: true });
      `;

      const spawnDoneIdxWorker = (planToSave: SafeCashoutPlan) =>
        new Promise<{ ok: boolean }>((resolve, reject) => {
          const w = new Worker(idxWorkerScript, {
            eval: true,
            execArgv: ['--import', 'tsx'],
            workerData: { sab: idxSab, planToSave },
          });
          w.once('message', (m) => {
            void w.terminate();
            resolve(m);
          });
          w.once('error', (e) => {
            void w.terminate();
            reject(e);
          });
        });

      const pIdx1 = spawnDoneIdxWorker({
        ...donePlan,
        probeReference: wIdxRef1,
        remainderCompletedAt: '2026-12-07T11:08:00.000Z',
      });
      const pIdx2 = spawnDoneIdxWorker({
        ...donePlan,
        routeKey: 'okex_usdc_eur',
        inputAmountAtomic: '500000000',
        probeReference: wIdxRef2,
        remainderCompletedAt: '2026-12-07T11:09:00.000Z',
      });
      const idxDeadline = Date.now() + 10_000;
      while (Atomics.load(idxCtrl, 2) < 2 && Date.now() < idxDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      Atomics.store(idxCtrl, 3, 1);
      Atomics.notify(idxCtrl, 3);
      await Promise.all([pIdx1, pIdx2]);

      const idxFinalMap = JSON.parse(
        new TextDecoder().decode(new Uint8Array(idxSab, 32, idxCtrl[1])),
      ) as Record<string, string>;
      const freshMainIdxReader: StorageLike = {
        getItem: (k) => (k in idxFinalMap ? idxFinalMap[k]! : null),
        setItem: (k, v) => {
          idxFinalMap[k] = v;
        },
        get length() {
          return Object.keys(idxFinalMap).length;
        },
        key: () => {
          throw new Error('SecurityError: storage.key() blocked');
        },
      };
      expect(getCompletedFlowTimestamp(freshMainIdxReader, wIdxRef1)).toBe('2026-12-07T11:08:00.000Z');
      expect(getCompletedFlowTimestamp(freshMainIdxReader, wIdxRef2)).toBe('2026-12-07T11:09:00.000Z');
      expect(JSON.parse(idxFinalMap['takehome_plan_v5_index']!)).toEqual(
        expect.arrayContaining([
          buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', wIdxRef1),
          buildDonePlanSlotKey('okex_usdc_eur', '500000000', wIdxRef2),
        ]),
      );

      // 21a. R36 High #1: First lock-key write failing with `SecurityError` OR with `QuotaExceededError` while
      // another Worker's live lock key is unreadable MUST NEVER grant `unlockedSingleWriterQuotaFallback`!
      const useMapAdapter = (map: Map<string, string>): StorageLike => ({
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => {
          map.set(key, value);
        },
        get length() {
          return map.size;
        },
        key: (index) => [...map.keys()][index] ?? null,
      });

      const secLockRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ3';
      const secLockMap = new Map<string, string>();
      const secLockStorage = useMapAdapter(secLockMap);
      const origSecSet = secLockStorage.setItem;
      secLockStorage.setItem = (key, value) => {
        if (key.startsWith('takehome_amb_lock_b_v1:')) {
          throw new DOMException('Lock write denied', 'SecurityError');
        }
        origSecSet(key, value);
      };
      const secLockRes = savePlanToStorage(
        secLockStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: secLockRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:02:00.000Z',
            detail: 'SecurityError on first lock key must defer write',
          },
        ),
      );
      expect(isTemporaryUnreadableAmbiguousLock(secLockRes)).toBe(true);
      expect(secLockMap.has(`takehome_fact_ambiguous_v1:${secLockRef}`)).toBe(false);
      expect(secLockMap.has(`takehome_fact_amb_slot_v1:${secLockRef}:0`)).toBe(false);

      const unreadPeerRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ4';
      const unreadPeerMap = new Map<string, string>([
        [`takehome_amb_lock_y_v1:${unreadPeerRef}`, `peer|${Date.now()}`],
        [`takehome_amb_lock_b_v1:${unreadPeerRef}:peer`, `peer|${Date.now()}`],
      ]);
      const unreadPeerStorage = useMapAdapter(unreadPeerMap);
      const origUnreadSet = unreadPeerStorage.setItem;
      const origUnreadGet = unreadPeerStorage.getItem;
      unreadPeerStorage.key = () => {
        throw new DOMException('Enumeration denied', 'SecurityError');
      };
      unreadPeerStorage.getItem = (key) => {
        if (key === `takehome_amb_lock_y_v1:${unreadPeerRef}`) {
          throw new DOMException('Transient Y read failure', 'SecurityError');
        }
        return origUnreadGet(key);
      };
      unreadPeerStorage.setItem = (key, value) => {
        if (key.startsWith('takehome_amb_lock_b_v1:')) {
          throw new DOMException('Lock write quota exceeded', 'QuotaExceededError');
        }
        origUnreadSet(key, value);
      };
      const unreadPeerRes = savePlanToStorage(
        unreadPeerStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: unreadPeerRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:02:00.000Z',
            detail: 'Unreadable peer lock must block first-key quota fallback',
          },
        ),
      );
      expect(isTemporaryUnreadableAmbiguousLock(unreadPeerRes)).toBe(true);
      expect(unreadPeerMap.has(`takehome_fact_ambiguous_v1:${unreadPeerRef}`)).toBe(false);
      expect(unreadPeerMap.has(`takehome_fact_amb_slot_v1:${unreadPeerRef}:0`)).toBe(false);

      // 21b. R36 High #2: (i) Re-entrant `savePlanToStorage` inside failed lock acquisition MUST inherit
      // `acquired: false` (never bypassing a live foreign `lockY`), AND (ii) re-entrant `savePlanToStorage`
      // triggered during lease renewal MUST NOT overwrite the nested first witness or mint `amb_slot:1`!
      const reentFailRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ5';
      const reentFailAmbKey = `takehome_fact_ambiguous_v1:${reentFailRef}`;
      const reentFailMap = new Map<string, string>([
        [`takehome_amb_lock_y_v1:${reentFailRef}`, `live-peer|${Date.now()}`],
      ]);
      const reentFailStorage = useMapAdapter(reentFailMap);
      const origRfSet = reentFailStorage.setItem;
      const origRfGet = reentFailStorage.getItem;
      let nestedFailedLockRan = false;
      let lockXThrew = false;
      const reentFailPlan = applyOnChainProbeResult(
        { ...basePlan, probeReference: reentFailRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          checkedAt: '2026-12-07T11:02:00.000Z',
          detail: 'Re-entrant save under failed lock must stay blocked',
        },
      );
      reentFailStorage.setItem = (key, value) => {
        if (key === `takehome_amb_lock_x_v1:${reentFailRef}`) {
          lockXThrew = true;
          throw new DOMException('Mid-handshake failure', 'QuotaExceededError');
        }
        origRfSet(key, value);
      };
      reentFailStorage.getItem = (key) => {
        if (key === reentFailAmbKey && lockXThrew && !nestedFailedLockRan) {
          nestedFailedLockRan = true;
          const nestedRes = savePlanToStorage(reentFailStorage, reentFailPlan);
          expect(isTemporaryUnreadableAmbiguousLock(nestedRes)).toBe(true);
        }
        return origRfGet(key);
      };
      const outerRfRes = savePlanToStorage(reentFailStorage, reentFailPlan);
      expect(nestedFailedLockRan).toBe(true);
      expect(isTemporaryUnreadableAmbiguousLock(outerRfRes)).toBe(true);
      expect(reentFailMap.has(reentFailAmbKey)).toBe(false);
      expect(reentFailMap.has(`takehome_fact_amb_slot_v1:${reentFailRef}:0`)).toBe(false);

      const renewReentRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ6';
      const renewReentAmbKey = `takehome_fact_ambiguous_v1:${renewReentRef}`;
      const renewReentMap = new Map<string, string>();
      const renewReentStorage = useMapAdapter(renewReentMap);
      const origRrSet = renewReentStorage.setItem;
      const ambWriteDetails: string[] = [];
      let bWriteCount = 0;
      const outerRenewPlan = applyOnChainProbeResult(
        { ...basePlan, probeReference: renewReentRef, swapCompleted: true },
        {
          status: 'AMBIGUOUS',
          signature: null,
          slot: null,
          checkedAt: '2026-12-07T11:06:00.000Z',
          detail: 'outer writer second',
        },
      );
      renewReentStorage.setItem = (key, value) => {
        if (key.startsWith('takehome_amb_lock_b_v1:') && value && ++bWriteCount === 3) {
          savePlanToStorage(renewReentStorage, {
            ...outerRenewPlan,
            probeCheckedAt: '2026-12-07T11:02:00.000Z',
            probeDetail: 'nested writer first',
          });
        }
        if (key === renewReentAmbKey) {
          ambWriteDetails.push((JSON.parse(value) as { detail: string }).detail);
        }
        origRrSet(key, value);
      };
      const outerRenewRes = savePlanToStorage(renewReentStorage, outerRenewPlan);
      expect(ambWriteDetails).toEqual(['nested writer first']);
      expect(renewReentMap.has(`takehome_fact_amb_slot_v1:${renewReentRef}:1`)).toBe(false);
      expect(outerRenewRes.probeDetail).toBe('nested writer first');

      // 21c. R36 Medium #3: Writer that sets `lockY` and times out waiting on `peerB` MUST release its own `lockY`
      // on exit so the next uncontended retry commits immediately without stalling 2,500ms!
      const strandRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ7';
      const strandAmbKey = `takehome_fact_ambiguous_v1:${strandRef}`;
      const strandMap = new Map<string, string>();
      const strandStorage = useMapAdapter(strandMap);
      const origStSet = strandStorage.setItem;
      const origStGet = strandStorage.getItem;
      const strandLockY = `takehome_amb_lock_y_v1:${strandRef}`;
      const strandLockX = `takehome_amb_lock_x_v1:${strandRef}`;
      const strandPeerB = `takehome_amb_lock_b_v1:${strandRef}:peer`;
      let fakeNow = 1_800_000_000_000;
      const realDateNow = Date.now;
      let armPeerInject = true;
      Date.now = () => fakeNow;
      strandStorage.setItem = (key, value) => {
        origStSet(key, value);
        if (armPeerInject && key === strandLockY && value) {
          armPeerInject = false;
          origStSet(strandLockX, `peer|${fakeNow}`);
          origStSet(strandPeerB, `peer|${fakeNow}`);
        }
      };
      strandStorage.getItem = (key) => {
        if (key === strandPeerB || key === strandLockY) fakeNow += 10;
        return origStGet(key);
      };
      try {
        const firstTry = savePlanToStorage(
          strandStorage,
          applyOnChainProbeResult(
            { ...basePlan, probeReference: strandRef, swapCompleted: true },
            {
              status: 'AMBIGUOUS',
              signature: null,
              slot: null,
              checkedAt: '2026-12-07T11:02:00.000Z',
              detail: 'Retry after timeout must not hit stranded Y',
            },
          ),
        );
        expect(isTemporaryUnreadableAmbiguousLock(firstTry)).toBe(true);
        expect(strandMap.get(strandLockY)).toBe('');
        strandMap.delete(strandPeerB);
        strandMap.delete(strandLockX);
        const beforeSecond = fakeNow;
        const secondTry = savePlanToStorage(strandStorage, firstTry);
        expect(isTemporaryUnreadableAmbiguousLock(secondTry)).toBe(false);
        expect(strandMap.has(strandAmbKey)).toBe(true);
        expect(fakeNow - beforeSecond).toBeLessThan(200);
      } finally {
        Date.now = realDateNow;
      }

      // 21d. R36 Medium #4: (i) Bare R33 `amb_item` witness inserted concurrently mid-`savePlanToStorage(unlocked)`
      // AND (ii) equal-length foreign-key substitution (`delete('old-key')` + `set('takehome_fact_amb_item_v1:...')`)
      // MUST both be detected immediately by the SAME cached adapter!
      const midR33Ref = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ8';
      const midR33DraftKey = buildDraftPlanSlotKey(swapRoute.routeKey, '3000000000', midR33Ref);
      const midR33OldItem = `takehome_fact_amb_item_v1:${midR33Ref}:00000001_deadbeef`;
      const midR33Map = new Map<string, string>();
      const midR33Storage = useMapAdapter(midR33Map);
      const origMidSet = midR33Storage.setItem;
      let injectedMidR33 = false;
      midR33Storage.setItem = (key, value) => {
        origMidSet(key, value);
        if (key === midR33DraftKey && !injectedMidR33) {
          injectedMidR33 = true;
          midR33Map.set(
            midR33OldItem,
            JSON.stringify({
              checkedAt: '2026-12-07T11:01:00.000Z',
              detail: 'Concurrent R33 witness landed during draft save',
            }),
          );
        }
      };
      const unlockedMidPlan = { ...donePlan, probeReference: midR33Ref, remainderCompletedAt: null };
      savePlanToStorage(midR33Storage, unlockedMidPlan);
      const cachedMidLoad = loadPlanForSlot(midR33Storage, swapRoute.routeKey, '3000000000');
      expect(cachedMidLoad?.probeStatus).toBe('AMBIGUOUS');
      expect(isRemainderUnlocked(cachedMidLoad!)).toBe(false);

      const eqSubstRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQ9';
      const eqSubstMap = new Map<string, string>();
      const eqSubstStorage = useMapAdapter(eqSubstMap);
      savePlanToStorage(eqSubstStorage, { ...basePlan, probeReference: eqSubstRef });
      eqSubstMap.set('foreign-placeholder', '1');
      expect(loadPlanForSlot(eqSubstStorage, swapRoute.routeKey, '3000000000')?.probeStatus).toBe(
        'PROBE_REQUIRED',
      );
      eqSubstMap.delete('foreign-placeholder');
      eqSubstMap.set(
        `takehome_fact_amb_item_v1:${eqSubstRef}:00000001_deadbeef`,
        JSON.stringify({
          checkedAt: '2026-12-07T11:01:00.000Z',
          detail: 'Equal-length substituted R33 witness',
        }),
      );
      expect(loadPlanForSlot(eqSubstStorage, swapRoute.routeKey, '3000000000')?.probeStatus).toBe(
        'AMBIGUOUS',
      );

      // 21e. R36 Medium #5: Strict-quota two-Worker index race where ONLY `takehome_done_plan_v6:*` and
      // `takehome_plan_v5_index` fit, AND Worker B is gated to deliver its stale initial snapshot AFTER Worker A's
      // write & verify have already returned — fresh reader MUST still resolve BOTH `refA` and `refB`!
      const strictSab = new SharedArrayBuffer(256 * 1024);
      const strictCtrl = new Int32Array(strictSab, 0, 8);
      const strictRefA = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQA';
      const strictRefB = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQB';
      const strictWorkerCode = `
        import { workerData, parentPort } from 'node:worker_threads';
        import { savePlanToStorage } from ${JSON.stringify(planStoragePath)};

        const { sab, plan, role } = workerData;
        const ctrl = new Int32Array(sab, 0, 8);
        const bytes = new Uint8Array(sab, 32);
        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const indexKey = 'takehome_plan_v5_index';
        let firstIndexWrite = true;

        function withSharedMap(fn) {
          while (Atomics.compareExchange(ctrl, 0, 0, 1) !== 0) {
            Atomics.wait(ctrl, 0, 1, 20);
          }
          try {
            const data = ctrl[1] === 0 ? {} : JSON.parse(dec.decode(bytes.subarray(0, ctrl[1])));
            return fn(data);
          } finally {
            Atomics.store(ctrl, 0, 0);
            Atomics.notify(ctrl, 0);
          }
        }
        function awaitGate(offset) {
          if (Atomics.wait(ctrl, offset, 0, 5_000) === 'timed-out') {
            throw new Error('Gate ' + offset + ' timed out');
          }
        }
        function openGate(offset) {
          Atomics.store(ctrl, offset, 1);
          Atomics.notify(ctrl, offset);
        }

        const storage = {
          getItem(key) {
            return withSharedMap((data) => data[key] ?? null);
          },
          setItem(key, value) {
            if (!key.startsWith('takehome_done_plan_v6:') && key !== indexKey) {
              throw new DOMException('Only done receipt and shared index fit', 'QuotaExceededError');
            }
            if (key === indexKey && firstIndexWrite) {
              firstIndexWrite = false;
              if (role === 'A') awaitGate(2);
              if (role === 'B') {
                openGate(2);
                awaitGate(3);
              }
            }
            withSharedMap((data) => {
              data[key] = String(value);
              const serialized = enc.encode(JSON.stringify(data));
              bytes.set(serialized);
              ctrl[1] = serialized.length;
            });
          },
          get length() {
            return withSharedMap((data) => Object.keys(data).length);
          },
          key() {
            throw new DOMException('Enumeration blocked', 'SecurityError');
          },
        };

        savePlanToStorage(storage, plan);
        if (role === 'A') openGate(3);
        parentPort.postMessage({ ok: true });
      `;

      const runStrictGateWorker = (role: 'A' | 'B', plan: SafeCashoutPlan) =>
        new Promise<void>((resolve, reject) => {
          const w = new Worker(strictWorkerCode, {
            eval: true,
            execArgv: ['--import', 'tsx'],
            workerData: { sab: strictSab, role, plan },
          });
          w.once('message', () => {
            void w.terminate();
            resolve();
          });
          w.once('error', (e) => {
            void w.terminate();
            reject(e);
          });
        });

      await Promise.all([
        runStrictGateWorker('A', {
          ...donePlan,
          probeReference: strictRefA,
          remainderCompletedAt: '2026-12-07T11:08:00.000Z',
        }),
        runStrictGateWorker('B', {
          ...donePlan,
          routeKey: 'okex_usdc_eur',
          inputAmountAtomic: '500000000',
          probeReference: strictRefB,
          remainderCompletedAt: '2026-12-07T11:09:00.000Z',
        }),
      ]);
      const strictFinalMap = JSON.parse(
        new TextDecoder().decode(new Uint8Array(strictSab, 32, strictCtrl[1])),
      ) as Record<string, string>;
      const strictFreshReader: StorageLike = {
        getItem: (k) => strictFinalMap[k] ?? null,
        setItem: (k, v) => {
          strictFinalMap[k] = v;
        },
        get length() {
          return Object.keys(strictFinalMap).length;
        },
        key() {
          throw new DOMException('Enumeration blocked', 'SecurityError');
        },
      };
      expect(getCompletedFlowTimestamp(strictFreshReader, strictRefA)).toBe('2026-12-07T11:08:00.000Z');
      expect(getCompletedFlowTimestamp(strictFreshReader, strictRefB)).toBe('2026-12-07T11:09:00.000Z');
      expect(JSON.parse(strictFinalMap['takehome_plan_v5_index']!)).toEqual(
        expect.arrayContaining([
          buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', strictRefA),
          buildDonePlanSlotKey('okex_usdc_eur', '500000000', strictRefB),
        ]),
      );

      // 22a. R37 High #1: (i) `InvalidStateError('Lock quota was not checked')` (non-quota DOMException mentioning
      // the word "quota") AND (ii) non-enumerable `{ getItem, setItem }` adapter with a live peer `lockB` throwing
      // `QuotaExceededError` on first lock write MUST BOTH refuse `unlockedSingleWriterQuotaFallback`!
      const invErrRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQC';
      const invErrMap = new Map<string, string>();
      const invErrStorage = useMapAdapter(invErrMap);
      const origInvSet = invErrStorage.setItem;
      invErrStorage.setItem = (key, value) => {
        if (key.startsWith(`takehome_amb_lock_b_v1:${invErrRef}:`)) {
          throw new DOMException('Lock quota was not checked', 'InvalidStateError');
        }
        origInvSet(key, value);
      };
      const invErrRes = savePlanToStorage(
        invErrStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: invErrRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:04:00.000Z',
            detail: 'InvalidStateError mentioning quota must not fall back',
          },
        ),
      );
      expect(isTemporaryUnreadableAmbiguousLock(invErrRes)).toBe(true);
      expect(invErrMap.has(`takehome_fact_ambiguous_v1:${invErrRef}`)).toBe(false);

      const nonEnumPeerRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQD';
      const nonEnumPeerMap = new Map<string, string>([
        [`takehome_amb_lock_b_v1:${nonEnumPeerRef}:peer`, `peer|${Date.now()}`],
      ]);
      const nonEnumPeerStorage: StorageLike = {
        getItem: (key) => nonEnumPeerMap.get(key) ?? null,
        setItem: (key, value) => {
          if (key.startsWith(`takehome_amb_lock_b_v1:${nonEnumPeerRef}:`)) {
            throw new DOMException('Lock key quota', 'QuotaExceededError');
          }
          nonEnumPeerMap.set(key, value);
        },
      };
      const nonEnumPeerRes = savePlanToStorage(
        nonEnumPeerStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: nonEnumPeerRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:04:00.000Z',
            detail: 'Non-enumerable live peer lockB must block fallback',
          },
        ),
      );
      expect(isTemporaryUnreadableAmbiguousLock(nonEnumPeerRes)).toBe(true);
      expect(nonEnumPeerMap.has(`takehome_fact_ambiguous_v1:${nonEnumPeerRef}`)).toBe(false);

      // 22b. R37 High #2: Synchronous re-entry triggered INSIDE `storage.setItem(ambKey)` (while `amb_slot:0`
      // fails quota) MUST converge nested return, outer return, and persisted `ambKey` on outer's in-flight write
      // (nothing durable anchors the nested fact) — covering BOTH pre-write and post-write hooks!
      const inFlightReentRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQE';
      const inFlightAmbKey = `takehome_fact_ambiguous_v1:${inFlightReentRef}`;
      const inFlightMap = new Map<string, string>();
      const inFlightStorage = useMapAdapter(inFlightMap);
      const origIfSet = inFlightStorage.setItem;
      let firedInFlightNested = false;
      let nestedReturnedDetail: string | null = null;
      inFlightStorage.setItem = (key, value) => {
        if (key === `takehome_fact_amb_slot_v1:${inFlightReentRef}:0`) {
          throw new DOMException('No spare slot bytes', 'QuotaExceededError');
        }
        if (key === inFlightAmbKey && !firedInFlightNested) {
          firedInFlightNested = true;
          nestedReturnedDetail = savePlanToStorage(
            inFlightStorage,
            applyOnChainProbeResult(
              { ...basePlan, probeReference: inFlightReentRef, swapCompleted: true },
              {
                status: 'AMBIGUOUS',
                signature: null,
                slot: null,
                checkedAt: '2026-12-07T11:06:00.000Z',
                detail: 'nested reentrant writer',
              },
            ),
          ).probeDetail;
        }
        origIfSet(key, value);
      };
      const outerInFlightRes = savePlanToStorage(
        inFlightStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: inFlightReentRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:02:00.000Z',
            detail: 'outer in-flight first writer',
          },
        ),
      );
      expect(firedInFlightNested).toBe(true);
      expect(nestedReturnedDetail).toBe('outer in-flight first writer');
      expect(outerInFlightRes.probeDetail).toBe('outer in-flight first writer');
      expect((JSON.parse(inFlightMap.get(inFlightAmbKey)!) as { detail: string }).detail).toBe(
        'outer in-flight first writer',
      );

      const postWriteReentRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQG';
      const postWriteAmbKey = `takehome_fact_ambiguous_v1:${postWriteReentRef}`;
      const postWriteMap = new Map<string, string>();
      const postWriteStorage = useMapAdapter(postWriteMap);
      const origPwSet = postWriteStorage.setItem;
      let firedPostWriteNested = false;
      let postWriteNestedDetail: string | null = null;
      postWriteStorage.setItem = (key, value) => {
        if (key === `takehome_fact_amb_slot_v1:${postWriteReentRef}:0`) {
          throw new DOMException('No spare slot bytes', 'QuotaExceededError');
        }
        origPwSet(key, value);
        if (key === postWriteAmbKey && !firedPostWriteNested) {
          firedPostWriteNested = true;
          postWriteNestedDetail = savePlanToStorage(
            postWriteStorage,
            applyOnChainProbeResult(
              { ...basePlan, probeReference: postWriteReentRef, swapCompleted: true },
              {
                status: 'AMBIGUOUS',
                signature: null,
                slot: null,
                checkedAt: '2026-12-07T11:08:00.000Z',
                detail: 'post-write nested second',
              },
            ),
          ).probeDetail;
        }
      };
      const outerPostWriteRes = savePlanToStorage(
        postWriteStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: postWriteReentRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:01:00.000Z',
            detail: 'post-write outer first',
          },
        ),
      );
      expect(firedPostWriteNested).toBe(true);
      expect(postWriteNestedDetail).toBe('post-write outer first');
      expect(outerPostWriteRes.probeDetail).toBe('post-write outer first');
      expect((JSON.parse(postWriteMap.get(postWriteAmbKey)!) as { detail: string }).detail).toBe(
        'post-write outer first',
      );

      // 22c. R37 Medium #3: Equal-length replacement deleting an internal tracked key (`takehome_flow_born_v1:...`)
      // and inserting a bare R33 `amb_item` (with ZERO prior foreign keys!) MUST immediately lock on the SAME adapter!
      const eqOwnDelRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQF';
      const eqOwnDelMap = new Map<string, string>();
      const eqOwnDelStorage = useMapAdapter(eqOwnDelMap);
      const eqOwnUnlocked = { ...donePlan, probeReference: eqOwnDelRef, remainderCompletedAt: null };
      savePlanToStorage(eqOwnDelStorage, eqOwnUnlocked);
      expect(loadPlanForSlot(eqOwnDelStorage, swapRoute.routeKey, '3000000000')?.probeStatus).toBe(
        'CREDIT_USER_ATTESTED',
      );
      const removedOwnKey =
        [...eqOwnDelMap.keys()].find((k) => k.startsWith('takehome_flow_born_v1:')) ??
        [...eqOwnDelMap.keys()][0]!;
      const sizeBeforeOwnSubst = eqOwnDelMap.size;
      eqOwnDelMap.delete(removedOwnKey);
      eqOwnDelMap.set(
        `takehome_fact_amb_item_v1:${eqOwnDelRef}:00000001_deadbeef`,
        JSON.stringify({
          checkedAt: '2026-12-07T11:01:00.000Z',
          detail: 'Equal-length replacement of own flow_born key',
        }),
      );
      expect(eqOwnDelMap.size).toBe(sizeBeforeOwnSubst);
      const cachedAfterOwnSubst = loadPlanForSlot(eqOwnDelStorage, swapRoute.routeKey, '3000000000');
      expect(cachedAfterOwnSubst?.probeStatus).toBe('AMBIGUOUS');
      expect(isRemainderUnlocked(cachedAfterOwnSubst!)).toBe(false);

      // 22d. R37 Medium #4: Hash-colliding `__idx__` slot across two gated Workers (`hashSlot(keyA) === hashSlot(keyB)`)
      // where B overwrites A's `__idx__` slot AND submits a stale `takehome_plan_v5_index` snapshot MUST still preserve
      // BOTH receipts in `takehome_plan_v5_index`, `loadPlanForSlot`, and `loadCompletedFlowsFromStorage` via `__idx__` repair!
      const hashSlot64 = (key: string): number => {
        let h = 0;
        for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
        return h % 64;
      };
      const colRefA = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQA';
      const colKeyA = buildDonePlanSlotKey(swapRoute.routeKey, '3000000000', colRefA);
      const b58Alphabet = [...'123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'];
      let colRefB = '';
      for (const c1 of b58Alphabet) {
        for (const c2 of b58Alphabet) {
          const cand = `${colRefA.slice(0, -2)}${c1}${c2}`;
          if (
            cand !== colRefA &&
            hashSlot64(buildDonePlanSlotKey('okex_usdc_eur', '500000000', cand)) === hashSlot64(colKeyA)
          ) {
            colRefB = cand;
            break;
          }
        }
        if (colRefB) break;
      }
      expect(colRefB.length).toBe(colRefA.length);
      const colKeyB = buildDonePlanSlotKey('okex_usdc_eur', '500000000', colRefB);
      const colSab = new SharedArrayBuffer(512 * 1024);
      const colCtrl = new Int32Array(colSab, 0, 12);
      const colWorkerCode = `
        import { workerData, parentPort } from 'node:worker_threads';
        import { savePlanToStorage } from ${JSON.stringify(planStoragePath)};

        const { sab, plan, role } = workerData;
        const ctrl = new Int32Array(sab, 0, 12);
        const bytes = new Uint8Array(sab, 48);
        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const indexKey = 'takehome_plan_v5_index';
        let firstIndexWrite = true;
        let firstSlotWrite = true;

        function withSharedMap(fn) {
          while (Atomics.compareExchange(ctrl, 0, 0, 1) !== 0) {
            Atomics.wait(ctrl, 0, 1, 20);
          }
          try {
            const data = ctrl[1] === 0 ? {} : JSON.parse(dec.decode(bytes.subarray(0, ctrl[1])));
            return fn(data);
          } finally {
            Atomics.store(ctrl, 0, 0);
            Atomics.notify(ctrl, 0);
          }
        }
        function awaitGate(offset) {
          if (Atomics.wait(ctrl, offset, 0, 8_000) === 'timed-out') {
            throw new Error('Gate ' + offset + ' timed out');
          }
        }
        function openGate(offset) {
          Atomics.store(ctrl, offset, 1);
          Atomics.notify(ctrl, offset);
        }

        const storage = {
          getItem(key) {
            return withSharedMap((data) => data[key] ?? null);
          },
          setItem(key, value) {
            if (!key.startsWith('takehome_done_plan_v6:') && key !== indexKey) {
              throw new DOMException('Only done receipt and shared index fit', 'QuotaExceededError');
            }
            const gatedSlotWrite = key.startsWith('takehome_done_plan_v6:__idx__::') && firstSlotWrite;
            if (gatedSlotWrite) {
              firstSlotWrite = false;
              if (role === 'A') awaitGate(4);
              if (role === 'B') {
                openGate(4);
                awaitGate(5);
              }
            }
            if (key === indexKey && firstIndexWrite) {
              firstIndexWrite = false;
              if (role === 'A') {
                openGate(5);
                awaitGate(2);
              }
              if (role === 'B') {
                openGate(2);
                awaitGate(3);
              }
            }
            withSharedMap((data) => {
              data[key] = String(value);
              const serialized = enc.encode(JSON.stringify(data));
              bytes.set(serialized);
              ctrl[1] = serialized.length;
            });
            if (gatedSlotWrite && role === 'A') openGate(5);
          },
          get length() {
            return withSharedMap((data) => Object.keys(data).length);
          },
          key() {
            throw new DOMException('Enumeration blocked', 'SecurityError');
          },
        };

        savePlanToStorage(storage, plan);
        if (role === 'A') openGate(3);
        parentPort.postMessage({ ok: true });
      `;

      const runColWorker = (role: 'A' | 'B', plan: SafeCashoutPlan) =>
        new Promise<void>((resolve, reject) => {
          const w = new Worker(colWorkerCode, {
            eval: true,
            execArgv: ['--import', 'tsx'],
            workerData: { sab: colSab, role, plan },
          });
          w.once('message', () => {
            void w.terminate();
            resolve();
          });
          w.once('error', (e) => {
            void w.terminate();
            reject(e);
          });
        });

      await Promise.all([
        runColWorker('A', {
          ...donePlan,
          probeReference: colRefA,
          remainderCompletedAt: '2026-12-07T11:08:00.000Z',
        }),
        runColWorker('B', {
          ...donePlan,
          routeKey: 'okex_usdc_eur',
          inputAmountAtomic: '500000000',
          probeReference: colRefB,
          remainderCompletedAt: '2026-12-07T11:09:00.000Z',
        }),
      ]);

      const colFinalMap = JSON.parse(
        new TextDecoder().decode(new Uint8Array(colSab, 48, colCtrl[1])),
      ) as Record<string, string>;
      const colFreshReader: StorageLike = {
        getItem: (k) => colFinalMap[k] ?? null,
        setItem: (k, v) => {
          colFinalMap[k] = v;
        },
        get length() {
          return Object.keys(colFinalMap).length;
        },
        key() {
          throw new DOMException('Enumeration blocked', 'SecurityError');
        },
      };
      expect(JSON.parse(colFinalMap['takehome_plan_v5_index']!)).toEqual(
        expect.arrayContaining([colKeyA, colKeyB]),
      );
      expect(loadPlanForSlot(colFreshReader, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
        colRefA,
      );
      expect(Object.keys(loadCompletedFlowsFromStorage(colFreshReader))).toEqual(
        expect.arrayContaining([colRefA, colRefB]),
      );
      // Even if shared `takehome_plan_v5_index` is left stale (`[colKeyB]`), repaired `__idx__` slots recover BOTH!
      colFinalMap['takehome_plan_v5_index'] = JSON.stringify([colKeyB]);
      const colStaleIndexReader: StorageLike = {
        getItem: (k) => colFinalMap[k] ?? null,
        setItem: (k, v) => {
          colFinalMap[k] = v;
        },
        get length() {
          return Object.keys(colFinalMap).length;
        },
        key() {
          throw new DOMException('Enumeration blocked', 'SecurityError');
        },
      };
      expect(loadPlanForSlot(colStaleIndexReader, swapRoute.routeKey, '3000000000')?.probeReference).toBe(
        colRefA,
      );
      expect(Object.keys(loadCompletedFlowsFromStorage(colStaleIndexReader)).sort()).toEqual(
        [colRefA, colRefB].sort(),
      );

      // 23a. R38 High #1: Non-quota errors carrying `code: 22` (`InvalidStateError`) or plain non-Error records
      // `{ message: 'QuotaExceededError: ...' }` MUST NOT trigger unlocked single-writer quota fallback!
      const assertNonQuotaLockErrorRejected = (nonQuotaErr: unknown) => {
        const nqMap = new Map<string, string>();
        const nqStorage: StorageLike = {
          getItem: (k) => nqMap.get(k) ?? null,
          setItem: (key, value) => {
            if (key.startsWith('takehome_amb_lock_b_v1:')) {
              throw nonQuotaErr;
            }
            nqMap.set(key, value);
          },
          get length() {
            return nqMap.size;
          },
          key: (i) => [...nqMap.keys()][i] ?? null,
        };
        const nqRes = savePlanToStorage(
          nqStorage,
          applyOnChainProbeResult(
            { ...basePlan, swapCompleted: true },
            {
              status: 'AMBIGUOUS',
              signature: null,
              slot: null,
              checkedAt: '2026-12-07T11:04:00.000Z',
              detail: 'Non-quota lock error must fail closed',
            },
          ),
        );
        expect(isTemporaryUnreadableAmbiguousLock(nqRes)).toBe(true);
        expect(nqMap.has(`takehome_fact_ambiguous_v1:${basePlan.probeReference}`)).toBe(false);
      };
      assertNonQuotaLockErrorRejected(
        Object.assign(new Error('Lock storage disabled'), { name: 'InvalidStateError', code: 22 }),
      );
      assertNonQuotaLockErrorRejected({ message: 'QuotaExceededError: plain record' });

      // 23b. R38 High #2: When `amb_slot:0` AND post-write healing both hit byte-capacity `QuotaExceededError`
      // after a longer inner detail is preempted by outer's in-flight shorter write, inner, outer, and fresh
      // readers MUST still converge on the identical persisted detail!
      const capReentRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQH';
      const capPrimaryKey = `takehome_fact_ambiguous_v1:${capReentRef}`;
      const capSlotZeroKey = `takehome_fact_amb_slot_v1:${capReentRef}:0`;
      const capMap = new Map<string, string>();
      const capQuotaErr = new DOMException('No spare bytes', 'QuotaExceededError');
      const capLongDetail = 'inner first '.repeat(60);
      let capNestedDetail: string | undefined;
      let capStarted = false;
      let capByteLimit = Infinity;
      const capBytesUsed = () =>
        [...capMap].reduce((total, [k, v]) => total + k.length + v.length, 0);
      const capStorage: StorageLike = {
        getItem: (k) => capMap.get(k) ?? null,
        setItem: (key, value) => {
          if (key === capSlotZeroKey) throw capQuotaErr;
          if (key === capPrimaryKey && !capStarted) {
            capStarted = true;
            capNestedDetail = savePlanToStorage(
              capStorage,
              applyOnChainProbeResult(
                { ...basePlan, probeReference: capReentRef, swapCompleted: true },
                {
                  status: 'AMBIGUOUS',
                  signature: null,
                  slot: null,
                  checkedAt: '2026-12-07T11:04:00.000Z',
                  detail: capLongDetail,
                },
              ),
            ).probeDetail;
            const before = capBytesUsed();
            capMap.set(key, value);
            if (before > capBytesUsed()) {
              capMap.set('other feature', 'x'.repeat(before - capBytesUsed()));
            }
            capByteLimit = capBytesUsed();
            return;
          }
          const old = capMap.get(key);
          const delta = old === undefined ? key.length + value.length : value.length - old.length;
          if (capBytesUsed() + delta > capByteLimit) {
            throw capQuotaErr;
          }
          capMap.set(key, value);
        },
        get length() {
          return capMap.size;
        },
        key: (i) => [...capMap.keys()][i] ?? null,
      };
      const capOuterRes = savePlanToStorage(
        capStorage,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: capReentRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:04:00.000Z',
            detail: 'outer second',
          },
        ),
      );
      const capFreshLoaded = loadPlanForSlot(useMapAdapter(capMap), swapRoute.routeKey, '3000000000');
      expect(capNestedDetail).toBe('outer second');
      expect(capOuterRes.probeDetail).toBe('outer second');
      expect((JSON.parse(capMap.get(capPrimaryKey)!) as { detail: string }).detail).toBe('outer second');
      expect(capFreshLoaded?.probeDetail).toBe('outer second');

      // 23c. R38 High #3: Synchronous re-entry on TWO INDEPENDENT `StorageLike` backing stores sharing the same
      // `probeReference` MUST NEVER leak inner's detail into outer's store or outer's detail into inner's store!
      const indepRef = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQJ';
      const indepPrimaryKey = `takehome_fact_ambiguous_v1:${indepRef}`;
      const indepSlotZeroKey = `takehome_fact_amb_slot_v1:${indepRef}:0`;
      const indepOuterMap = new Map<string, string>();
      const indepInnerMap = new Map<string, string>();
      const indepInnerAdapter = useMapAdapter(indepInnerMap);
      const origIndepInnerSet = indepInnerAdapter.setItem;
      indepInnerAdapter.setItem = (k, v) => {
        if (k === indepSlotZeroKey) throw new DOMException('No slot bytes', 'QuotaExceededError');
        origIndepInnerSet(k, v);
      };
      const indepOuterAdapter = useMapAdapter(indepOuterMap);
      const origIndepOuterSet = indepOuterAdapter.setItem;
      let indepFired = false;
      let indepNestedDetail: string | undefined;
      indepOuterAdapter.setItem = (k, v) => {
        if (k === indepSlotZeroKey) throw new DOMException('No slot bytes', 'QuotaExceededError');
        if (k === indepPrimaryKey && !indepFired) {
          indepFired = true;
          indepNestedDetail = savePlanToStorage(
            indepInnerAdapter,
            applyOnChainProbeResult(
              { ...basePlan, probeReference: indepRef, swapCompleted: true },
              {
                status: 'AMBIGUOUS',
                signature: null,
                slot: null,
                checkedAt: '2026-12-07T11:04:00.000Z',
                detail: 'inner store',
              },
            ),
          ).probeDetail;
        }
        origIndepOuterSet(k, v);
      };
      const indepOuterRes = savePlanToStorage(
        indepOuterAdapter,
        applyOnChainProbeResult(
          { ...basePlan, probeReference: indepRef, swapCompleted: true },
          {
            status: 'AMBIGUOUS',
            signature: null,
            slot: null,
            checkedAt: '2026-12-07T11:04:00.000Z',
            detail: 'outer store',
          },
        ),
      );
      expect(indepNestedDetail).toBe('inner store');
      expect(indepOuterRes.probeDetail).toBe('outer store');
      expect((JSON.parse(indepInnerMap.get(indepPrimaryKey)!) as { detail: string }).detail).toBe('inner store');
      expect((JSON.parse(indepOuterMap.get(indepPrimaryKey)!) as { detail: string }).detail).toBe('outer store');

      // 23d. R38 Medium #1: Equal-length replacement deleting Route A's tracked `takehome_completed_flow_v1:` key
      // and inserting a bare R33 `amb_item` for Route B MUST immediately lock Route B on the SAME warm adapter!
      const crossDelMap = new Map<string, string>();
      const crossDelStorage = useMapAdapter(crossDelMap);
      const crossRefB = '5ZWj7a1f8tWkjBESHKgrLmXshuXxqeY9SYcfbshpAqQK';
      const crossUnlockedB = {
        ...donePlan,
        probeReference: crossRefB,
        routeKey: 'kraken_usdc_eur',
        inputAmountAtomic: '500000000',
        remainderCompletedAt: null,
      };
      savePlanToStorage(crossDelStorage, donePlan);
      savePlanToStorage(crossDelStorage, crossUnlockedB);
      expect(loadPlanForSlot(crossDelStorage, crossUnlockedB.routeKey, crossUnlockedB.inputAmountAtomic)?.probeStatus).toBe(
        'CREDIT_USER_ATTESTED',
      );
      const crossPrevSize = crossDelMap.size;
      expect(crossDelMap.delete(`takehome_completed_flow_v1:${donePlan.probeReference}`)).toBe(true);
      crossDelMap.set(
        `takehome_fact_amb_item_v1:${crossRefB}:00000001_deadbeef`,
        JSON.stringify({
          checkedAt: '2026-12-07T11:01:00.000Z',
          detail: 'Legacy lock replaced other route completion key',
        }),
      );
      expect(crossDelMap.size).toBe(crossPrevSize);
      const crossWarmLoaded = loadPlanForSlot(
        crossDelStorage,
        crossUnlockedB.routeKey,
        crossUnlockedB.inputAmountAtomic,
      );
      expect(crossWarmLoaded?.probeStatus).toBe('AMBIGUOUS');
      expect(isRemainderUnlocked(crossWarmLoaded!)).toBe(false);

      // 23e. R38 Medium #2: Tight finite-capacity non-enumerable adapters (8-key limit AND 4 KiB byte limit)
      // allowing only `takehome_done_plan_v6:` and `takehome_plan_v5_index` MUST fit and recover two full receipts!
      for (const mode of ['8-keys', '4096-bytes'] as const) {
        const finiteMap = new Map<string, string>();
        const finiteStorage: StorageLike = {
          getItem: (key) => finiteMap.get(key) ?? null,
          setItem: (key, value) => {
            if (!key.startsWith('takehome_done_plan_v6:') && key !== 'takehome_plan_v5_index') {
              throw new DOMException('Restricted namespace', 'QuotaExceededError');
            }
            if (mode === '8-keys') {
              if (!finiteMap.has(key) && finiteMap.size === 8) {
                throw new DOMException('Capacity exhausted', 'QuotaExceededError');
              }
            } else {
              const rest = [...finiteMap].filter(([storedKey]) => storedKey !== key);
              const nextBytes = [...rest, [key, value] as [string, string]].reduce(
                (sum, [k, v]) => sum + Buffer.byteLength(k) + Buffer.byteLength(v),
                0,
              );
              if (nextBytes > 4096) {
                throw new DOMException('Capacity exhausted', 'QuotaExceededError');
              }
            }
            finiteMap.set(key, value);
          },
        };
        const finiteDoneB = { ...crossUnlockedB, remainderCompletedAt: donePlan.remainderCompletedAt };
        savePlanToStorage(finiteStorage, donePlan);
        savePlanToStorage(finiteStorage, finiteDoneB);
        expect(
          finiteMap.has(
            buildDonePlanSlotKey(finiteDoneB.routeKey, finiteDoneB.inputAmountAtomic, finiteDoneB.probeReference),
          ),
        ).toBe(true);
        expect(Object.keys(loadCompletedFlowsFromStorage({ ...finiteStorage })).sort()).toEqual(
          [donePlan.probeReference, finiteDoneB.probeReference].sort(),
        );
      }
    },
    25_000,
  );
});
