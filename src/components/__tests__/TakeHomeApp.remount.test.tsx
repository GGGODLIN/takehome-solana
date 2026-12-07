// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyOnChainProbeResult,
  attestExchangeCreditReceived,
  buildPlanStorageKey,
  createSafeCashoutPlan,
  evaluateCashoutRoutes,
  STORAGE_MAP_KEY,
  type ExchangeTickerSnapshot,
  type MarketSnapshot,
  type QuoteReceipt,
} from '@/core/index';
import { TakeHomeApp } from '../TakeHomeApp';

vi.mock('qrcode', () => ({
  default: {
    toDataURL: () => Promise.resolve('data:image/png;base64,stub'),
  },
}));

const DEPOSIT_ADDR = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const PROBE_REF = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const REM_REF = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';

function buildFixtureReceipt(): QuoteReceipt {
  const nowIso = new Date().toISOString();
  const makeTicker = (overrides: Partial<ExchangeTickerSnapshot>): ExchangeTickerSnapshot => ({
    exchangeId: 'okex',
    exchangeName: 'OKX',
    coinId: 'usd-coin',
    base: 'USDC',
    target: 'EUR',
    last: 0.925,
    convertedLastUsd: 1.0,
    bidAskSpreadPct: 0.04,
    costToMoveDownUsd: 500_000,
    volumeUsd: 5_000_000,
    isStale: false,
    isAnomaly: false,
    timestamp: nowIso,
    tradeUrl: 'https://www.okx.com',
    ...overrides,
  });

  const market: MarketSnapshot = {
    schemaVersion: '1.0.0',
    sourceTier: 'pro',
    fetchedAt: nowIso,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    cacheAgeMs: 0,
    simplePrices: {
      'usd-coin': { usd: 1.0, eur: 0.925 },
      tether: { usd: 1.0, eur: 0.925 },
      solana: { usd: 180.0, eur: 166.5 },
    },
    tickers: [
      makeTicker({ exchangeId: 'okex', exchangeName: 'OKX', last: 0.925 }),
      makeTicker({ exchangeId: 'kraken', exchangeName: 'Kraken', last: 0.921 }),
    ],
    warnings: [],
  };

  return evaluateCashoutRoutes({
    fiat: 'EUR',
    inputAsset: 'USDC',
    inputAmount: 500,
    userRegion: 'EEA',
    market,
    nowIso,
  });
}

function findButtonByText(container: HTMLElement, needle: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll('button'));
  const match = buttons.find((b) => b.textContent?.includes(needle));
  if (!match) {
    throw new Error(`Button containing "${needle}" not found.`);
  }
  return match;
}

function findRouteRow(container: HTMLElement, exchangeName: string): HTMLTableRowElement {
  const rows = Array.from(container.querySelectorAll<HTMLTableRowElement>('tbody tr'));
  const match = rows.find((r) => r.textContent?.includes(exchangeName));
  if (!match) {
    throw new Error(`Route row for "${exchangeName}" not found.`);
  }
  return match;
}

describe('TakeHomeApp + SafeCashoutStepper route-switch remount regressions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('keeps a newly started Real Solana Pay plan across route-switch remounts after completing Judge Walkthrough', async () => {
    const receipt = buildFixtureReceipt();

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });

    // 1. Complete Judge Walkthrough on OKX
    await act(async () => {
      findButtonByText(container, 'Simulate Solana Finalized Confirmation').click();
    });
    await act(async () => {
      findButtonByText(container, 'Credited in OKX').click();
    });
    await act(async () => {
      findButtonByText(container, 'Mark Bank Withdrawal Initiated').click();
    });
    expect(container.textContent).toContain('Cashout Checklist Complete');

    // 2. Explicitly start a brand-new Real Solana Pay plan on OKX and lock deposit address
    await act(async () => {
      findButtonByText(container, 'Real Solana Pay').click();
    });
    const addrInput = container.querySelector<HTMLInputElement>('#cex-deposit-addr');
    expect(addrInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(addrInput, DEPOSIT_ADDR);
      addrInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      findButtonByText(container, 'Lock Deposit Address').click();
    });

    // Verify real Solana Pay test deposit link is rendered
    const probeLinkBefore = container.querySelector<HTMLAnchorElement>('a[href^="solana:"]');
    expect(probeLinkBefore?.getAttribute('href')).toContain(`solana:${DEPOSIT_ADDR}`);

    // 3. Switch to Kraken (unmounts OKX Stepper) and switch back to OKX (remounts OKX Stepper)
    await act(async () => {
      findRouteRow(container, 'Kraken').click();
    });
    await act(async () => {
      findRouteRow(container, 'OKX').click();
    });

    // Real plan MUST remain active with its locked deposit link (MUST NOT revert to completed walkthrough!)
    expect(container.textContent).not.toContain('Cashout Checklist Complete');
    const probeLinkAfter = container.querySelector<HTMLAnchorElement>('a[href^="solana:"]');
    expect(probeLinkAfter?.getAttribute('href')).toContain(`solana:${DEPOSIT_ADDR}`);
  });

  it('preserves completed state across route-switch remounts even when localStorage.setItem throws QuotaExceededError', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;
    const nowIso = new Date().toISOString();

    // Seed an unlocked real OKX plan on disk before write quota fails
    const unlockedOkx = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        createSafeCashoutPlan({
          planId: 'plan-okx-quota-test',
          mode: 'real',
          route: okxRoute,
          inputAmount: 500,
          swapAmountConfirmedByUser: true,
          totalSellAmount: 500,
          depositAddress: DEPOSIT_ADDR,
          probeReference: PROBE_REF,
          remainderReference: REM_REF,
          nowIso,
        }),
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'Sig111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_001,
          detail: 'verified',
          checkedAt: nowIso,
        },
      ),
      nowIso,
    );
    window.localStorage.setItem(
      STORAGE_MAP_KEY,
      JSON.stringify({
        [buildPlanStorageKey(okxRoute.routeKey, '500000000')]: unlockedOkx,
      }),
    );

    // Simulate quota failure on all subsequent writes while reads still return the stale unlocked record
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });

    // Initially unlocked -> remainder Solana Pay link present
    expect(container.querySelector('a[href^="solana:"]')).not.toBeNull();

    // Mark withdrawal completed (fails to write to localStorage, saved in page-level sessionPlansRef)
    await act(async () => {
      findButtonByText(container, 'Mark Bank Withdrawal Initiated').click();
    });
    expect(container.textContent).toContain('Cashout Checklist Complete');
    expect(container.querySelector('a[href^="solana:"]')).toBeNull();

    // Switch to Kraken (unmounts OKX Stepper) and switch back to OKX (remounts OKX Stepper)
    await act(async () => {
      findRouteRow(container, 'Kraken').click();
    });
    await act(async () => {
      findRouteRow(container, 'OKX').click();
    });

    // Completed state MUST survive remount via TakeHomeApp's sessionPlansRef, with ZERO remainder payment links!
    expect(container.textContent).toContain('Cashout Checklist Complete');
    expect(container.querySelector('a[href^="solana:"]')).toBeNull();
  });
});
