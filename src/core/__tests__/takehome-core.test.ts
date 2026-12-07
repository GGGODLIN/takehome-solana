import { describe, expect, it } from 'vitest';
import {
  applyOnChainProbeResult,
  attestExchangeCreditReceived,
  buildSolanaPayUri,
  CASHOUT_ASSETS,
  computeSafeProbeAmount,
  createSafeCashoutPlan,
  evaluateCashoutRoutes,
  getOffRampById,
  isRemainderUnlocked,
  isValidSolanaAddress,
  OFFRAMP_REGISTRY,
  replayQuoteReceipt,
  toAtomicUnits,
  updateDepositAddressAndResetProbe,
  verifyProbeTransactions,
  type ExchangeTickerSnapshot,
  type JupiterSwapQuote,
  type MarketSnapshot,
  type ParsedSolanaTxForVerification,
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

function makeMarket(tickers: ExchangeTickerSnapshot[]): MarketSnapshot {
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
  };
}

describe('TakeHome pure core — off-ramp calculator & quarantine rules', () => {
  it('ranks EUR USDC routes accurately by net take-home after half-spread, taker fee, bank fee, and network fee', () => {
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
    expect(receipt.rankedRoutes.length).toBe(3);
    expect(receipt.rankedRoutes[0]?.exchangeId).toBe('okex');
    expect(receipt.rankedRoutes[1]?.exchangeId).toBe('kraken');
    expect(receipt.rankedRoutes[2]?.exchangeId).toBe('gdax');
    expect(receipt.summary.spreadSavingsLocal).toBeGreaterThan(0);

    // Exact arithmetic check on OKX (taker 10 bps, withdrawal €0, half-spread 0.02%, network 0.00015 * 165.6)
    const okx = receipt.rankedRoutes[0]!;
    expect(okx.breakdown!.grossLocal).toBeCloseTo(460.5, 2);
    expect(okx.breakdown!.halfSpreadCostLocal).toBeCloseTo(0.09, 2);
    expect(okx.breakdown!.takerFeeLocal).toBeCloseTo(0.46, 2);
    expect(okx.breakdown!.withdrawalFeeLocal).toBe(0);
    expect(okx.breakdown!.netTakeHomeLocal).toBeCloseTo(459.92, 1);

    // Deterministic offline replay must match with zero mismatches
    const replay = replayQuoteReceipt(receipt);
    expect(replay.matched).toBe(true);
    expect(replay.mismatches).toEqual([]);
  });

  it('quarantines BitoPro Solana USDC and MAX Solana USDT as UNSUPPORTED_SOLANA_DEPOSIT in TWD corridor', () => {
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
        last: 32.62, // Higher headline price — trap!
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

    // Only MAX USDC/TWD should be ranked; BitoPro USDC/TWD must NEVER win despite higher price
    expect(receipt.rankedRoutes.map((r) => r.offRampId)).toEqual(['max-twd-usdc']);
    // Stablecoin holders must never be routed through volatile SOL/TWD books
    expect(receipt.rankedRoutes.every((r) => r.sellAsset !== 'SOL')).toBe(true);
    expect(receipt.quarantinedRoutes.every((r) => r.sellAsset !== 'SOL')).toBe(true);
    const bitopro = receipt.quarantinedRoutes.find((r) => r.offRampId === 'bitopro-twd-usdc');
    expect(bitopro).toBeDefined();
    expect(bitopro?.exclusionReasons).toContain('UNSUPPORTED_SOLANA_DEPOSIT');
  });

  it('quarantines negative spread (CoinDCX), $0 depth + >5% spread (WazirX USDC), and depth cliff (WazirX SOL)', () => {
    const market = makeMarket([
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
        costToMoveDownUsd: 291, // < $540 (3 SOL) -> DEPTH_LIMIT_EXCEEDED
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
    ]);

    const swapSolToUsdc: JupiterSwapQuote = {
      inputAsset: 'SOL',
      outputAsset: 'USDC',
      inputMint: CASHOUT_ASSETS.SOL.mint,
      outputMint: CASHOUT_ASSETS.USDC.mint,
      inAmountAtomic: '3000000000', // 3 SOL
      outAmountAtomic: '539500000', // 539.50 USDC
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

    const coindcx = receipt.quarantinedRoutes.find((r) => r.offRampId === 'coindcx-inr-usdc');
    expect(coindcx?.exclusionReasons).toContain('ANOMALY_NEGATIVE_SPREAD');

    const wazirxUsdc = receipt.quarantinedRoutes.find((r) => r.offRampId === 'wazirx-inr-usdc');
    expect(wazirxUsdc?.exclusionReasons).toContain('ANOMALY_EXTREME_SPREAD');
    expect(wazirxUsdc?.exclusionReasons).toContain('DEPTH_UNKNOWN');

    const wazirxSol = receipt.quarantinedRoutes.find((r) => r.offRampId === 'wazirx-inr-sol');
    expect(wazirxSol?.exclusionReasons).toContain('DEPTH_LIMIT_EXCEEDED');

    // Coinbase USDC/INR via Jupiter SOL->USDC survives safely
    expect(receipt.rankedRoutes.map((r) => r.offRampId)).toEqual(['coinbase-inr-usdc']);
    expect(receipt.rankedRoutes[0]?.requiresSwap).toBe(true);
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
    const krakenUsdt = eeaReceipt.quarantinedRoutes.find((r) => r.offRampId === 'kraken-eur-usdt');
    expect(krakenUsdt?.exclusionReasons).toContain('REGION_RESTRICTED');

    // Same market evaluated after config expiry (2027-01-05) -> CONFIG_EXPIRED
    const expiredReceipt = evaluateCashoutRoutes({
      fiat: 'EUR',
      inputAsset: 'USDT',
      inputAmount: 200,
      userRegion: 'GLOBAL',
      market,
      nowIso: '2027-01-05T00:00:00.000Z',
    });
    expect(expiredReceipt.rankedRoutes).toHaveLength(0);
    expect(
      expiredReceipt.quarantinedRoutes.every((r) => r.exclusionReasons.includes('CONFIG_EXPIRED')),
    ).toBe(true);
  });

  it('compares SOL direct cashout vs Jupiter SOL->USDC cashout and reports exact savings', () => {
    const market = makeMarket([
      makeTicker({
        exchangeId: 'kraken',
        exchangeName: 'Kraken',
        coinId: 'solana',
        base: 'SOL',
        target: 'EUR',
        last: 164.0, // Slightly worse direct SOL/EUR rate + 40 bps taker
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
        last: 0.922, // Tighter USDC/EUR book + 10 bps taker + €0 withdrawal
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
      inAmountAtomic: '5000000000', // 5 SOL
      outAmountAtomic: '899500000', // 899.5 USDC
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

describe('TakeHome pure core — Safe Cashout State Machine & Solana Pay verification', () => {
  const DEPOSIT_ADDR = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const DEPOSIT_ADDR_2 = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
  const PROBE_REF = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
  const REM_REF = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
  const PROBE_REF_2 = '6NcdQ5WtnrPoMLbP4kvpLYa4YARKHjNcwP8n8w6hM1xV';
  const REM_REF_2 = '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR';

  it('respects exchange minimum deposit when computing probe amount and blocks splitting too-small amounts', () => {
    const krakenEur = getOffRampById('kraken-eur-usdc')!;
    // Kraken min deposit = 5 USDC, so probe must be 5 USDC (not hardcoded 1 USDC!)
    const ok = computeSafeProbeAmount(krakenEur, 500);
    expect(ok.eligible).toBe(true);
    expect(ok.probeAmount).toBe(5);
    expect(ok.remainderAmount).toBe(495);

    // Total 8 USDC: probe 5 leaves 3 < min 5 -> PROBE_INELIGIBLE
    const tooSmall = computeSafeProbeAmount(krakenEur, 8);
    expect(tooSmall.eligible).toBe(false);
    expect(tooSmall.probeAmount).toBeNull();
  });

  it('keeps remainder locked after on-chain finality until explicit user credit attestation, and resets on address change', () => {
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

    expect(plan.probeAmount).toBe(5);
    expect(plan.remainderAmount).toBe(495);
    expect(isRemainderUnlocked(plan)).toBe(false);

    // Cannot attest before on-chain verification
    expect(() => attestExchangeCreditReceived(plan, MOCK_NOW)).toThrow();

    // On-chain verification reaches ONCHAIN_VERIFIED_AWAITING_CREDIT — remainder STILL locked!
    const onchainDone = applyOnChainProbeResult(plan, {
      status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
      signature: '5FakeSig11111111111111111111111111111111111111111111111111111111111111111111111111111111',
      slot: 310_000_010,
      detail: 'Finalized on Solana.',
      checkedAt: MOCK_NOW,
    });
    expect(onchainDone.probeStatus).toBe('ONCHAIN_VERIFIED_AWAITING_CREDIT');
    expect(isRemainderUnlocked(onchainDone)).toBe(false);

    // Explicit user credit attestation unlocks remainder
    const attested = attestExchangeCreditReceived(onchainDone, '2026-12-07T03:02:00.000Z');
    expect(attested.probeStatus).toBe('CREDIT_USER_ATTESTED');
    expect(isRemainderUnlocked(attested)).toBe(true);

    // Changing deposit address IMMEDIATELY invalidates attestation and forces fresh probe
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

  it('builds valid Solana Pay URIs for both SPL USDC and native SOL and validates addresses', () => {
    expect(isValidSolanaAddress(DEPOSIT_ADDR)).toBe(true);
    expect(isValidSolanaAddress('not-an-address!')).toBe(false);

    const usdcUri = buildSolanaPayUri({
      recipient: DEPOSIT_ADDR,
      asset: 'USDC',
      amount: 5,
      reference: PROBE_REF,
      label: 'TakeHome Test Deposit',
      message: '5 USDC test deposit to Kraken',
    });
    expect(usdcUri).toContain(`solana:${DEPOSIT_ADDR}?`);
    expect(usdcUri).toContain(`spl-token=${CASHOUT_ASSETS.USDC.mint}`);
    expect(usdcUri).toContain(`reference=${PROBE_REF}`);
    expect(usdcUri).toContain('amount=5');

    const solUri = buildSolanaPayUri({
      recipient: DEPOSIT_ADDR,
      asset: 'SOL',
      amount: 0.02,
      reference: PROBE_REF,
      label: 'TakeHome Test Deposit',
      message: '0.02 SOL test deposit',
    });
    expect(solUri).not.toContain('spl-token=');
    expect(solUri).toContain('amount=0.02');
  });

  it('verifies SPL USDC probe transactions strictly (finalized, mint, amount, reference, mismatch, ambiguous)', () => {
    const expectedAtomic = toAtomicUnits(5, 6); // 5_000_000n

    const validTx: ParsedSolanaTxForVerification = {
      signature: '3ValidProbeSig11111111111111111111111111111111111111111111111111111111111111111111111',
      slot: 310_000_500,
      confirmationStatus: 'finalized',
      metaErr: null,
      accountKeys: ['SenderWallet1111111111111111111111111111111', 'RecipientATA111111111111111111111111111111', PROBE_REF],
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
    };

    const ok = verifyProbeTransactions({
      candidates: [validTx],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
    });
    expect(ok.status).toBe('ONCHAIN_VERIFIED_AWAITING_CREDIT');
    expect(ok.signature).toBe(validTx.signature);

    // Unfinalized -> PENDING (must not unlock early!)
    const unfinalized = verifyProbeTransactions({
      candidates: [{ ...validTx, confirmationStatus: 'confirmed' }],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
    });
    expect(unfinalized.status).toBe('PENDING');

    // Wrong mint (USDT instead of USDC) -> MISMATCH
    const wrongMint = verifyProbeTransactions({
      candidates: [
        {
          ...validTx,
          preTokenBalances: [{ ...validTx.preTokenBalances[0]!, mint: CASHOUT_ASSETS.USDT.mint }],
          postTokenBalances: [{ ...validTx.postTokenBalances[0]!, mint: CASHOUT_ASSETS.USDT.mint }],
        },
      ],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
    });
    expect(wrongMint.status).toBe('MISMATCH');

    // Wrong amount (4 USDC instead of 5) -> MISMATCH
    const wrongAmount = verifyProbeTransactions({
      candidates: [
        {
          ...validTx,
          postTokenBalances: [
            { ...validTx.postTokenBalances[0]!, uiTokenAmount: { amount: '5000000', decimals: 6 } },
          ],
        },
      ],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
    });
    expect(wrongAmount.status).toBe('MISMATCH');

    // Duplicate finalized transfers under same reference -> AMBIGUOUS (fail closed!)
    const ambiguous = verifyProbeTransactions({
      candidates: [validTx, { ...validTx, signature: '4SecondSig1111111111111111111111111111111111111111111111111111111111111111111111111' }],
      expectedRecipient: DEPOSIT_ADDR,
      expectedReference: PROBE_REF,
      expectedAsset: 'USDC',
      expectedAtomic,
    });
    expect(ambiguous.status).toBe('AMBIGUOUS');
  });
});
