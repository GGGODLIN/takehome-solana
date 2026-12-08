// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyOnChainProbeResult,
  attestExchangeCreditReceived,
  buildCompletedFlowKey,
  buildPlanStorageKey,
  createSafeCashoutPlan,
  evaluateCashoutRoutes,
  LEGACY_V3_MAP_KEY,
  loadPlanForReference,
  loadPlanForSlot,
  markRemainderCompleted,
  savePlanToStorage,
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

const FIXED_NOW_ISO = '2026-12-07T12:00:00.000Z';
const DEPOSIT_ADDR = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const PROBE_REF_A = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const REM_REF_A = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
const PROBE_REF_B = '5oNDL3swdJJF1g9DzJiZ4ynHXgszjAEpUkxVYejchzrY';
const REM_REF_B = '2q7pyhUdiLP3p4G3M6x7U1rY8yQ9a3K2nX4m7W8v5Z1b';

function buildFixtureReceipt(): QuoteReceipt {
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
    timestamp: FIXED_NOW_ISO,
    tradeUrl: 'https://www.okx.com',
    ...overrides,
  });

  const market: MarketSnapshot = {
    schemaVersion: '1.0.0',
    sourceTier: 'pro',
    fetchedAt: FIXED_NOW_ISO,
    expiresAt: '2026-12-07T12:05:00.000Z',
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
    nowIso: FIXED_NOW_ISO,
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

function getStepperSection(container: HTMLElement): HTMLElement {
  const section = container.querySelector<HTMLElement>('#safe-cashout-stepper');
  if (!section) {
    throw new Error('SafeCashoutStepper section not found.');
  }
  return section;
}

describe('TakeHomeApp + SafeCashoutStepper route-switch remount & tombstone regressions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW_ISO));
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
    vi.useRealTimers();
  });

  it('keeps a newly started Real Solana Pay plan (exact URI & reference) across route-switch remounts after completing Judge Walkthrough', async () => {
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

    // Advance clock by 2 seconds so the fresh real plan has a strictly newer timestamp
    vi.setSystemTime(new Date('2026-12-07T12:00:02.000Z'));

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

    // Capture the mounted OKX stepper DOM node and exact full Solana Pay URI (including reference)
    const okxSectionBefore = getStepperSection(container);
    expect(okxSectionBefore.textContent).toContain('3-Step Protected Transfer to OKX');
    const probeHrefBefore = container.querySelector<HTMLAnchorElement>('a[href^="solana:"]')?.getAttribute('href');
    expect(probeHrefBefore).toBeTruthy();
    expect(probeHrefBefore).toContain(`solana:${DEPOSIT_ADDR}`);
    expect(probeHrefBefore).toContain('reference=');

    // 3. Switch to Kraken — assert Kraken stepper actually mounted AND prior OKX DOM node detached
    await act(async () => {
      findRouteRow(container, 'Kraken').click();
    });
    expect(container.contains(okxSectionBefore)).toBe(false);
    const krakenSection = getStepperSection(container);
    expect(krakenSection.textContent).toContain('3-Step Protected Transfer to Kraken');
    expect(krakenSection.textContent).not.toContain('3-Step Protected Transfer to OKX');

    // 4. Switch back to OKX — assert Kraken detached and exact same Real Solana Pay plan & URI survived
    await act(async () => {
      findRouteRow(container, 'OKX').click();
    });
    expect(container.contains(krakenSection)).toBe(false);
    const okxSectionAfter = getStepperSection(container);
    expect(okxSectionAfter.textContent).toContain('3-Step Protected Transfer to OKX');
    expect(okxSectionAfter.textContent).not.toContain('Cashout Checklist Complete');
    const probeHrefAfter = container.querySelector<HTMLAnchorElement>('a[href^="solana:"]')?.getAttribute('href');
    expect(probeHrefAfter).toBe(probeHrefBefore);
  });

  it('preserves completed state across route-switch remounts even when localStorage.setItem throws QuotaExceededError', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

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
          probeReference: PROBE_REF_A,
          remainderReference: REM_REF_A,
          nowIso: FIXED_NOW_ISO,
        }),
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'Sig111111111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_001,
          detail: 'verified',
          checkedAt: FIXED_NOW_ISO,
        },
      ),
      FIXED_NOW_ISO,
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

    // Mark withdrawal completed (fails to write to localStorage, saved in page-level refs)
    await act(async () => {
      findButtonByText(container, 'Mark Bank Withdrawal Initiated').click();
    });
    const okxSectionBefore = getStepperSection(container);
    expect(okxSectionBefore.textContent).toContain('Cashout Checklist Complete');
    expect(container.querySelector('a[href^="solana:"]')).toBeNull();

    // Switch to Kraken — assert OKX unmounted & Kraken mounted
    await act(async () => {
      findRouteRow(container, 'Kraken').click();
    });
    expect(container.contains(okxSectionBefore)).toBe(false);
    const krakenSection = getStepperSection(container);
    expect(krakenSection.textContent).toContain('3-Step Protected Transfer to Kraken');

    // Switch back to OKX — assert Kraken unmounted & completed state survived with ZERO payment links
    await act(async () => {
      findRouteRow(container, 'OKX').click();
    });
    expect(container.contains(krakenSection)).toBe(false);
    const okxSectionAfter = getStepperSection(container);
    expect(okxSectionAfter.textContent).toContain('3-Step Protected Transfer to OKX');
    expect(okxSectionAfter.textContent).toContain('Cashout Checklist Complete');
    expect(container.querySelector('a[href^="solana:"]')).toBeNull();
  });

  it('never resurrects Send Remainder across a 3-tier storage merge (v3 single completed A, v3 map B, v4 unlocked A)', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;
    const storageKey = buildPlanStorageKey(okxRoute.routeKey, '500000000');

    const flowAUnlocked = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        createSafeCashoutPlan({
          planId: 'plan-flow-a-real',
          mode: 'real',
          route: okxRoute,
          inputAmount: 500,
          swapAmountConfirmedByUser: true,
          totalSellAmount: 500,
          depositAddress: DEPOSIT_ADDR,
          probeReference: PROBE_REF_A,
          remainderReference: REM_REF_A,
          nowIso: '2026-12-07T11:50:00.000Z',
        }),
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'SigA11111111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_010,
          detail: 'verified',
          checkedAt: '2026-12-07T11:51:00.000Z',
        },
      ),
      '2026-12-07T11:52:00.000Z',
    );
    const flowACompleted = markRemainderCompleted(flowAUnlocked, null, '2026-12-07T11:53:00.000Z');
    const flowBWalkthrough = createSafeCashoutPlan({
      planId: 'plan-flow-b-sim',
      mode: 'simulated_walkthrough',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_B,
      remainderReference: REM_REF_B,
      nowIso: '2026-12-07T11:55:00.000Z',
    });
    const flowAStaleUnlockedV4 = {
      ...flowAUnlocked,
      updatedAt: '2026-12-07T11:58:00.000Z',
    };

    window.localStorage.setItem('takehome_safe_cashout_plan_v3', JSON.stringify(flowACompleted));
    window.localStorage.setItem(LEGACY_V3_MAP_KEY, JSON.stringify({ [storageKey]: flowBWalkthrough }));
    window.localStorage.setItem(STORAGE_MAP_KEY, JSON.stringify({ [storageKey]: flowAStaleUnlockedV4 }));

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });

    const okxSection = getStepperSection(container);
    expect(okxSection.textContent).toContain('Cashout Checklist Complete');
    expect(okxSection.textContent).toContain('Payment controls stay hidden across page reloads');
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    expect(Array.from(container.querySelectorAll('a')).some((a) => a.textContent?.includes('Send Remainder'))).toBe(
      false,
    );
  });

  it('prevents a stale second tab from re-unlocking an already completed real flow after Tab 1 switched to Walkthrough', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    // Tab 2 mounts with flow A at ONCHAIN_VERIFIED_AWAITING_CREDIT
    const flowAAwaitingCredit = applyOnChainProbeResult(
      createSafeCashoutPlan({
        planId: 'plan-flow-a-crosstab',
        mode: 'real',
        route: okxRoute,
        inputAmount: 500,
        swapAmountConfirmedByUser: true,
        totalSellAmount: 500,
        depositAddress: DEPOSIT_ADDR,
        probeReference: PROBE_REF_A,
        remainderReference: REM_REF_A,
        nowIso: '2026-12-07T11:50:00.000Z',
      }),
      {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'SigA22222222222222222222222222222222222222222222222222222222222222222222222222222222222',
        slot: 310_000_020,
        detail: 'verified',
        checkedAt: '2026-12-07T11:51:00.000Z',
      },
    );
    savePlanToStorage(window.localStorage, flowAAwaitingCredit);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });

    // Meanwhile, Tab 1 completes flow A and then switches to a fresh Walkthrough flow B on disk
    const flowACompleted = markRemainderCompleted(
      attestExchangeCreditReceived(flowAAwaitingCredit, '2026-12-07T11:52:00.000Z'),
      null,
      '2026-12-07T11:53:00.000Z',
    );
    savePlanToStorage(window.localStorage, flowACompleted);
    const flowBWalkthrough = createSafeCashoutPlan({
      planId: 'plan-flow-b-crosstab',
      mode: 'simulated_walkthrough',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_B,
      remainderReference: REM_REF_B,
      nowIso: '2026-12-07T11:55:00.000Z',
    });
    savePlanToStorage(window.localStorage, flowBWalkthrough);

    // Now stale Tab 2 clicks "Credited in OKX" at a strictly newer timestamp!
    vi.setSystemTime(new Date('2026-12-07T12:00:10.000Z'));
    await act(async () => {
      findButtonByText(container, 'Credited in OKX').click();
    });

    // Stale Tab 2 MUST immediately reconcile to completed with ZERO Send Remainder links!
    const okxSection = getStepperSection(container);
    expect(okxSection.textContent).toContain('Cashout Checklist Complete');
    expect(okxSection.textContent).toContain('Payment controls stay hidden across page reloads');
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    expect(Array.from(container.querySelectorAll('a')).some((a) => a.textContent?.includes('Send Remainder'))).toBe(
      false,
    );
  });

  it('tears down unlocked Send Remainder controls in Tab 2 immediately on StorageEvent when Tab 1 completes the same flow', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    const unlockedOkx = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        createSafeCashoutPlan({
          planId: 'plan-live-dual-tab',
          mode: 'real',
          route: okxRoute,
          inputAmount: 500,
          swapAmountConfirmedByUser: true,
          totalSellAmount: 500,
          depositAddress: DEPOSIT_ADDR,
          probeReference: PROBE_REF_A,
          remainderReference: REM_REF_A,
          nowIso: FIXED_NOW_ISO,
        }),
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'SigDual111111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_040,
          detail: 'verified',
          checkedAt: FIXED_NOW_ISO,
        },
      ),
      FIXED_NOW_ISO,
    );
    savePlanToStorage(window.localStorage, unlockedOkx);

    // Mount Tab 1 and Tab 2 simultaneously showing the same unlocked 499 USDC remainder
    const tab2Container = document.createElement('div');
    document.body.appendChild(tab2Container);
    const tab2Root = createRoot(tab2Container);
    try {
      await act(async () => {
        root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
        tab2Root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
      });
      expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(1);
      expect(tab2Container.querySelectorAll('a[href^="solana:"]').length).toBe(1);

      // Tab 1 completes the flow and writes the disjoint per-flow tombstone
      await act(async () => {
        findButtonByText(container, 'Mark Bank Withdrawal Initiated').click();
      });
      expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);

      // Browser delivers StorageEvent to Tab 2
      await act(async () => {
        window.dispatchEvent(
          new StorageEvent('storage', {
            key: buildCompletedFlowKey(PROBE_REF_A),
            newValue: FIXED_NOW_ISO,
          }),
        );
      });

      // Tab 2 MUST immediately close Send Remainder link, QR, and URI copy controls!
      const tab2Section = getStepperSection(tab2Container);
      expect(tab2Section.textContent).toContain('Cashout Checklist Complete');
      expect(tab2Container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    } finally {
      act(() => {
        tab2Root.unmount();
      });
      tab2Container.remove();
    }
  });

  it('blocks Send Remainder click and Copy URI even before StorageEvent if another tab already completed the flow', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    const unlockedOkx = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        createSafeCashoutPlan({
          planId: 'plan-click-guard',
          mode: 'real',
          route: okxRoute,
          inputAmount: 500,
          swapAmountConfirmedByUser: true,
          totalSellAmount: 500,
          depositAddress: DEPOSIT_ADDR,
          probeReference: PROBE_REF_A,
          remainderReference: REM_REF_A,
          nowIso: FIXED_NOW_ISO,
        }),
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'SigClick11111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_050,
          detail: 'verified',
          checkedAt: FIXED_NOW_ISO,
        },
      ),
      FIXED_NOW_ISO,
    );
    savePlanToStorage(window.localStorage, unlockedOkx);

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    const sendLink = container.querySelector<HTMLAnchorElement>('a[href^="solana:"]');
    expect(sendLink).not.toBeNull();

    // Another tab completes the flow on disk WITHOUT dispatching a StorageEvent
    savePlanToStorage(window.localStorage, markRemainderCompleted(unlockedOkx, null, '2026-12-07T12:00:05.000Z'));

    // Clicking Send Remainder MUST preventDefault AND immediately lock Tab 2 UI!
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => {
      sendLink!.dispatchEvent(clickEvent);
    });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(container.textContent).toContain('Cashout Checklist Complete');
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);

    // Repeat the same test for the Copy URI button
    window.localStorage.clear();
    savePlanToStorage(window.localStorage, unlockedOkx);
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    const copyBtn = findButtonByText(container, 'URI');
    savePlanToStorage(window.localStorage, markRemainderCompleted(unlockedOkx, null, '2026-12-07T12:00:06.000Z'));
    await act(async () => {
      copyBtn.click();
    });
    expect(writeTextMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Cashout Checklist Complete');
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
  });

  it('preserves on-chain probeSignature, probeSlot, and probeCheckedAt on disk when a stale Step 2 tab receives StorageEvent completion', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    // Tab 2 starts at Step 2 (PROBE_REQUIRED, probeSignature=null, probeSlot=null, probeCheckedAt=null)
    const step2Plan = createSafeCashoutPlan({
      planId: 'plan-step2-audit-preserve',
      mode: 'real',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_A,
      remainderReference: REM_REF_A,
      nowIso: '2026-12-07T11:50:00.000Z',
    });
    savePlanToStorage(window.localStorage, step2Plan);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(1);

    // Tab 1 verifies probe on-chain (recording probeSignature, probeSlot, probeCheckedAt) and completes the cashout!
    const expectedSig = 'SigPreserve111111111111111111111111111111111111111111111111111111111111111111111111111';
    const expectedSlot = 310_000_099;
    const expectedCheckedAt = '2026-12-07T11:51:00.000Z';
    const completedByTab1 = markRemainderCompleted(
      attestExchangeCreditReceived(
        applyOnChainProbeResult(step2Plan, {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: expectedSig,
          slot: expectedSlot,
          detail: 'Finalized on Solana mainnet.',
          checkedAt: expectedCheckedAt,
        }),
        '2026-12-07T11:52:00.000Z',
      ),
      null,
      '2026-12-07T11:53:00.000Z',
    );
    savePlanToStorage(window.localStorage, completedByTab1);

    // Stale Step 2 Tab 2 receives StorageEvent completion
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: buildCompletedFlowKey(PROBE_REF_A),
          newValue: '2026-12-07T11:53:00.000Z',
        }),
      );
    });

    // Tab 2 UI locks immediately AND on-disk audit fields MUST NOT be overwritten with null!
    expect(container.textContent).toContain('Cashout Checklist Complete');
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    const persisted = loadPlanForSlot(window.localStorage, okxRoute.routeKey, '500000000');
    expect(persisted?.remainderCompletedAt).toBe('2026-12-07T11:53:00.000Z');
    expect(persisted?.probeSignature).toBe(expectedSig);
    expect(persisted?.probeSlot).toBe(expectedSlot);
    expect(persisted?.probeCheckedAt).toBe(expectedCheckedAt);
  });

  it('refuses to unlock remainder when stale Tab 2 clicks Credited in OKX after Tab 1 recorded AMBIGUOUS duplicate transfers', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    // Tab 2 mounts with single-match ONCHAIN_VERIFIED_AWAITING_CREDIT
    const verifiedPlan = applyOnChainProbeResult(
      createSafeCashoutPlan({
        planId: 'plan-ambiguous-crosstab-dom',
        mode: 'real',
        route: okxRoute,
        inputAmount: 500,
        swapAmountConfirmedByUser: true,
        totalSellAmount: 500,
        depositAddress: DEPOSIT_ADDR,
        probeReference: PROBE_REF_A,
        remainderReference: REM_REF_A,
        nowIso: '2026-12-07T11:50:00.000Z',
      }),
      {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'SigAmbDom111111111111111111111111111111111111111111111111111111111111111111111111111111',
        slot: 310_000_055,
        detail: 'Single match',
        checkedAt: '2026-12-07T11:51:00.000Z',
      },
    );
    savePlanToStorage(window.localStorage, verifiedPlan);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });

    // Meanwhile Tab 1 detects a second duplicate transfer on-chain and saves AMBIGUOUS
    const ambiguousPlan = applyOnChainProbeResult(verifiedPlan, {
      status: 'AMBIGUOUS',
      signature: null,
      slot: null,
      detail: '2 duplicate transfers matched reference — locked fail-closed.',
      checkedAt: '2026-12-07T11:52:00.000Z',
    });
    savePlanToStorage(window.localStorage, ambiguousPlan);

    // Stale Tab 2 clicks "Credited in OKX" at a strictly later timestamp
    vi.setSystemTime(new Date('2026-12-07T12:00:20.000Z'));
    await act(async () => {
      findButtonByText(container, 'Credited in OKX').click();
    });

    // Stale Tab 2 MUST adopt AMBIGUOUS fail-closed and NEVER render Send Remainder!
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    expect(container.textContent).toContain('2 duplicate transfers matched reference');
    expect(loadPlanForSlot(window.localStorage, okxRoute.routeKey, '500000000')?.probeStatus).toBe('AMBIGUOUS');
  });

  it('closes Step 2 Open Wallet link and blocks clicks on Flow A even after another tab locked A as AMBIGUOUS and started Flow B', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    // Tab 2 mounts showing Step 2 Open Wallet link for Flow A
    const step2FlowA = createSafeCashoutPlan({
      planId: 'plan-r16-amb-then-b',
      mode: 'real',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_A,
      remainderReference: REM_REF_A,
      nowIso: '2026-12-07T11:50:00.000Z',
    });
    savePlanToStorage(window.localStorage, step2FlowA);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    const openWalletLink = container.querySelector<HTMLAnchorElement>('a[href^="solana:"]');
    expect(openWalletLink).not.toBeNull();

    // Tab 1 marks Flow A as AMBIGUOUS, and THEN starts a brand-new Flow B in the same slot!
    const ambFlowA = applyOnChainProbeResult(step2FlowA, {
      status: 'AMBIGUOUS',
      signature: null,
      slot: null,
      detail: 'Duplicate probe transfers detected for Flow A.',
      checkedAt: '2026-12-07T11:51:00.000Z',
    });
    savePlanToStorage(window.localStorage, ambFlowA);
    const flowB = createSafeCashoutPlan({
      planId: 'plan-r16-flow-b',
      mode: 'simulated_walkthrough',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_B,
      remainderReference: REM_REF_B,
      nowIso: '2026-12-07T11:52:00.000Z',
    });
    savePlanToStorage(window.localStorage, flowB);

    // Even before StorageEvent, clicking Open Wallet on Tab 2 MUST be prevented and immediately lock Flow A!
    const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => {
      openWalletLink!.dispatchEvent(clickEv);
    });
    expect(clickEv.defaultPrevented).toBe(true);
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    expect(container.textContent).toContain('Duplicate probe transfers detected for Flow A.');
  });

  it('prevents an already-unlocked stale Tab 2 from marking an AMBIGUOUS-locked flow as completed', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    const unlockedFlowA = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        createSafeCashoutPlan({
          planId: 'plan-r16-amb-no-complete',
          mode: 'real',
          route: okxRoute,
          inputAmount: 500,
          swapAmountConfirmedByUser: true,
          totalSellAmount: 500,
          depositAddress: DEPOSIT_ADDR,
          probeReference: PROBE_REF_A,
          remainderReference: REM_REF_A,
          nowIso: '2026-12-07T11:50:00.000Z',
        }),
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'SigR1631111111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_066,
          detail: 'Single match',
          checkedAt: '2026-12-07T11:51:00.000Z',
        },
      ),
      '2026-12-07T11:52:00.000Z',
    );
    savePlanToStorage(window.localStorage, unlockedFlowA);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(1);

    // Another tab discovers duplicate transfers on Flow A and persists AMBIGUOUS before Tab 2 receives StorageEvent
    const ambLock: typeof unlockedFlowA = {
      ...unlockedFlowA,
      probeStatus: 'AMBIGUOUS',
      probeSignature: null,
      probeSlot: null,
      creditAttestedAt: null,
      probeCheckedAt: '2026-12-07T11:53:00.000Z',
      probeDetail: 'Duplicate transfers locked Flow A fail-closed.',
      updatedAt: '2026-12-07T11:53:00.000Z',
    };
    savePlanToStorage(window.localStorage, ambLock);

    // Stale Tab 2 clicks "Mark Bank Withdrawal Initiated" before StorageEvent arrives
    await act(async () => {
      findButtonByText(container, 'Mark Bank Withdrawal Initiated').click();
    });

    // Flow A MUST stay AMBIGUOUS (NOT completed!) on disk and in UI!
    expect(container.textContent).not.toContain('Cashout Checklist Complete');
    expect(container.textContent).toContain('Duplicate transfers locked Flow A fail-closed.');
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    const refState = loadPlanForReference(window.localStorage, okxRoute.routeKey, '500000000', PROBE_REF_A);
    expect(refState?.probeStatus).toBe('AMBIGUOUS');
    expect(refState?.remainderCompletedAt).toBeNull();
  });

  it('tears down Flow A Open Wallet link on StorageEvent even when Flow A draft failed quota and only takehome_fact_ambiguous_v1 exists while slot moved to Flow B', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    const step2FlowA = createSafeCashoutPlan({
      planId: 'plan-r17-amb-fact-only',
      mode: 'real',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_A,
      remainderReference: REM_REF_A,
      nowIso: '2026-12-07T11:50:00.000Z',
    });
    savePlanToStorage(window.localStorage, step2FlowA);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(1);

    // Simulate Flow A's draft record being missing/evicted while ONLY `takehome_fact_ambiguous_v1:<refA>` succeeded,
    // and the slot moved to Flow B!
    window.localStorage.clear();
    window.localStorage.setItem(
      `takehome_fact_ambiguous_v1:${PROBE_REF_A}`,
      JSON.stringify({
        checkedAt: '2026-12-07T11:51:00.000Z',
        detail: 'Fact-only AMBIGUOUS lock after draft quota eviction.',
      }),
    );
    const flowB = createSafeCashoutPlan({
      planId: 'plan-r17-flow-b-after-evict',
      mode: 'simulated_walkthrough',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_B,
      remainderReference: REM_REF_B,
      nowIso: '2026-12-07T11:52:00.000Z',
    });
    savePlanToStorage(window.localStorage, flowB);

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: `takehome_fact_ambiguous_v1:${PROBE_REF_A}`,
        }),
      );
    });

    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
    expect(container.textContent).toContain('Fact-only AMBIGUOUS lock after draft quota eviction.');
  });

  it('prevents Open Wallet click (defaultPrevented === true) when AMBIGUOUS fact lands mid-lookup with no Flow A draft on disk', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    const step2FlowA = createSafeCashoutPlan({
      planId: 'plan-r18-midlookup-amb',
      mode: 'real',
      route: okxRoute,
      inputAmount: 500,
      swapAmountConfirmedByUser: true,
      totalSellAmount: 500,
      depositAddress: DEPOSIT_ADDR,
      probeReference: PROBE_REF_A,
      remainderReference: REM_REF_A,
      nowIso: '2026-12-07T11:50:00.000Z',
    });
    savePlanToStorage(window.localStorage, step2FlowA);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    const walletLink = container.querySelector('a[href^="solana:"]') as HTMLAnchorElement;
    expect(walletLink).not.toBeNull();

    // Evict Flow A's draft from disk, then inject `takehome_fact_ambiguous_v1:<refA>` INSIDE `resolveCanonicalCompletionForRef`
    // (right when `takehome_completed_plan_v1:<refA>` is read, AFTER the initial `readWinningAmbiguousFact` check!)
    window.localStorage.clear();
    const origGetItem = Storage.prototype.getItem;
    let injectedMidLookup = false;
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      if (!injectedMidLookup && k === `takehome_completed_plan_v1:${PROBE_REF_A}`) {
        injectedMidLookup = true;
        Storage.prototype.setItem.call(
          this,
          `takehome_fact_ambiguous_v1:${PROBE_REF_A}`,
          JSON.stringify({
            checkedAt: '2026-12-07T11:51:00.000Z',
            detail: 'Mid-lookup AMBIGUOUS blocked Open Wallet click.',
          }),
        );
      }
      return origGetItem.call(this, k);
    });

    try {
      const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true });
      await act(async () => {
        walletLink.dispatchEvent(clickEv);
      });
      expect(clickEv.defaultPrevented).toBe(true);
      expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
      expect(container.textContent).toContain('Mid-lookup AMBIGUOUS blocked Open Wallet click.');
    } finally {
      getSpy.mockRestore();
    }
  });

  it('replaces session-only completion (when all completion writes failed quota) with disk AMBIGUOUS lock on StorageEvent and clears session tombstone', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;

    const unlockedFlowA = attestExchangeCreditReceived(
      applyOnChainProbeResult(
        {
          ...createSafeCashoutPlan({
            planId: 'plan-r20-session-only-done',
            mode: 'real',
            route: okxRoute,
            inputAmount: 500,
            swapAmountConfirmedByUser: true,
            totalSellAmount: 500,
            depositAddress: DEPOSIT_ADDR,
            probeReference: PROBE_REF_A,
            remainderReference: REM_REF_A,
            nowIso: '2026-12-07T11:50:00.000Z',
          }),
          swapCompleted: true,
        },
        {
          status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
          signature: 'SigR20Dom1111111111111111111111111111111111111111111111111111111111111111111111111111',
          slot: 310_000_202,
          detail: 'Verified on mainnet',
          checkedAt: '2026-12-07T11:51:00.000Z',
        },
      ),
      '2026-12-07T11:52:00.000Z',
    );
    savePlanToStorage(window.localStorage, unlockedFlowA);

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });

    // Block ALL localStorage writes while user clicks "Mark Bank Withdrawal Initiated" -> session-only completion!
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    await act(async () => {
      findButtonByText(container, 'Mark Bank Withdrawal Initiated').click();
    });
    expect(container.textContent).toContain('Cashout Checklist Complete');
    setSpy.mockRestore();

    // Another tab discovers duplicate transfers on disk (`AMBIGUOUS`) and fires StorageEvent
    window.localStorage.setItem(
      `takehome_fact_ambiguous_v1:${PROBE_REF_A}`,
      JSON.stringify({
        checkedAt: '2026-12-07T11:55:00.000Z',
        detail: 'Disk AMBIGUOUS overrode unpersisted session-only completion.',
      }),
    );
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: `takehome_fact_ambiguous_v1:${PROBE_REF_A}`,
        }),
      );
    });

    expect(container.textContent).not.toContain('Cashout Checklist Complete');
    expect(container.textContent).toContain('Disk AMBIGUOUS overrode unpersisted session-only completion.');
    expect(container.querySelectorAll('a[href^="solana:"]').length).toBe(0);
  });

  it('heals temporary fail-closed AMBIGUOUS view on SafeCashoutStepper auto-save after transient ambKey read error recovers without minting ambKey', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;
    const verifiedFlowA = applyOnChainProbeResult(
      {
        ...createSafeCashoutPlan({
          planId: 'plan-r33-autosave-heal',
          mode: 'real',
          route: okxRoute,
          inputAmount: 500,
          swapAmountConfirmedByUser: true,
          totalSellAmount: 500,
          depositAddress: DEPOSIT_ADDR,
          probeReference: PROBE_REF_A,
          remainderReference: REM_REF_A,
          nowIso: '2026-12-07T11:50:00.000Z',
        }),
        swapCompleted: true,
      },
      {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'SigR33Heal111111111111111111111111111111111111111111111111111111111111111111111111111',
        slot: 310_000_303,
        detail: 'Verified probe awaiting exchange credit',
        checkedAt: '2026-12-07T11:51:00.000Z',
      },
    );
    savePlanToStorage(window.localStorage, verifiedFlowA);

    const targetAmbKey = `takehome_fact_ambiguous_v1:${PROBE_REF_A}`;
    const origGetItem = Storage.prototype.getItem;
    const origKey = Storage.prototype.key;
    let throwDuringInitialRestore = true;
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      if (throwDuringInitialRestore && k === targetAmbKey) {
        // Throw ONLY during initial `loadPlanForSlot`, then recover right before `SafeCashoutStepper` auto-save!
        throwDuringInitialRestore = false;
        throw new Error('SecurityError: transient ambKey read error during initial restore');
      }
      return origGetItem.call(this, k);
    });
    // Also block enumeration confirmation during that single transient throw so `ambKey` is genuinely `'unreadable'`!
    let blockKeyOnce = true;
    const keySpy = vi.spyOn(Storage.prototype, 'key').mockImplementation(function (this: Storage, idx: number) {
      if (blockKeyOnce && !throwDuringInitialRestore) {
        blockKeyOnce = false;
        throw new Error('SecurityError: transient key() failure');
      }
      return origKey.call(this, idx);
    });

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });

    getSpy.mockRestore();
    keySpy.mockRestore();

    expect(window.localStorage.getItem(targetAmbKey)).toBeNull();
    expect(container.textContent).not.toContain('Ambiguous probe state locked fail-closed');
    expect(container.textContent).toContain('I See 1 USDC Credited in OKX');
  });

  it('refreshes SafeCashoutStepper UI from temporary unreadable lock to persisted AMBIGUOUS detail on auto-save recovery', async () => {
    const receipt = buildFixtureReceipt();
    const okxRoute = receipt.rankedRoutes.find((r) => r.exchangeId === 'okex')!;
    const verifiedFlowA = applyOnChainProbeResult(
      {
        ...createSafeCashoutPlan({
          planId: 'plan-r34-amb-detail-refresh',
          mode: 'real',
          route: okxRoute,
          inputAmount: 500,
          swapAmountConfirmedByUser: true,
          totalSellAmount: 500,
          depositAddress: DEPOSIT_ADDR,
          probeReference: PROBE_REF_A,
          remainderReference: REM_REF_A,
          nowIso: '2026-12-07T11:50:00.000Z',
        }),
        swapCompleted: true,
      },
      {
        status: 'ONCHAIN_VERIFIED_AWAITING_CREDIT',
        signature: 'SigR34AmbD111111111111111111111111111111111111111111111111111111111111111111111111111',
        slot: 310_000_404,
        detail: 'Verified probe before duplicate transfer',
        checkedAt: '2026-12-07T11:51:00.000Z',
      },
    );
    savePlanToStorage(window.localStorage, verifiedFlowA);
    const targetAmbKey = `takehome_fact_ambiguous_v1:${PROBE_REF_A}`;
    window.localStorage.setItem(
      targetAmbKey,
      JSON.stringify({
        checkedAt: '2026-12-07T11:52:00.000Z',
        detail: 'Persisted duplicate 1 USDC transfer detected on-chain.',
      }),
    );

    const origGetItem = Storage.prototype.getItem;
    let throwOnceOnRestore = true;
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
      if (throwOnceOnRestore && k === targetAmbKey) {
        throwOnceOnRestore = false;
        throw new Error('SecurityError: one-time ambKey failure during initial loadPlanForSlot');
      }
      return origGetItem.call(this, k);
    });

    await act(async () => {
      root.render(React.createElement(TakeHomeApp, { initialReceipt: receipt }));
    });
    getSpy.mockRestore();

    expect(container.textContent).not.toContain('Ambiguous probe state locked fail-closed');
    expect(container.textContent).toContain('Persisted duplicate 1 USDC transfer detected on-chain.');
  });
});
