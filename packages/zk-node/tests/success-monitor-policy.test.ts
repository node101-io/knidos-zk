import { utils as ethersUtils } from 'ethers';
import { describe, expect, it } from 'vitest';

import {
  CHECK_INTERVAL_MS,
  HEALTHY_STATE,
  decideNotification,
  getSuccessMonitorPolicy,
  isWalletLow,
} from '../src/services/success-monitor-policy.js';

describe('success monitor policy', () => {
  it('uses two scheduler windows and requires one proof per window', () => {
    expect(getSuccessMonitorPolicy(360)).toEqual({
      lookbackMinutes: 720,
      lookbackMs: 43_200_000,
      minimumSuccess: 1,
    });
  });

  it('tracks scheduler configuration changes', () => {
    expect(getSuccessMonitorPolicy(60)).toEqual({
      lookbackMinutes: 120,
      lookbackMs: 7_200_000,
      minimumSuccess: 1,
    });
  });
});

describe('success monitor notifications', () => {
  const start = Date.parse('2026-12-22T15:00:00.000Z');

  it('stays silent while healthy', () => {
    expect(decideNotification(HEALTHY_STATE, [], start)).toEqual({
      action: 'none',
      nextState: HEALTHY_STATE,
    });
  });

  it('alerts once, reminds after a day, and reports the recovery', () => {
    let state = HEALTHY_STATE;
    const actions: string[] = [];
    for (let check = 0; check <= 25; check++) {
      // Every check runs a little early or late.
      const now = start + check * CHECK_INTERVAL_MS - (check % 2) * 1_000;
      const decision = decideNotification(state, check === 25 ? [] : ['zkTLS'], now);
      state = decision.nextState;
      actions.push(decision.action);
    }

    expect(actions).toEqual(['alert', ...Array(23).fill('none'), 'alert', 'recovered']);
    expect(state).toEqual(HEALTHY_STATE);
  });

  it('alerts again for a pipeline that recovered and broke during an ongoing outage', () => {
    const broken = decideNotification(HEALTHY_STATE, ['zkTLS', 'zkVerify'], start);
    const partial = decideNotification(broken.nextState, ['zkVerify'], start + CHECK_INTERVAL_MS);
    const again = decideNotification(
      partial.nextState,
      ['zkTLS', 'zkVerify'],
      start + 2 * CHECK_INTERVAL_MS,
    );

    expect([broken.action, partial.action, again.action]).toEqual(['alert', 'none', 'alert']);
  });
});

describe('wallet balance threshold', () => {
  it.each([
    { eth: '0.02', wasLow: false, low: false },
    { eth: '0.0199', wasLow: false, low: true },
    // Reclaimed fees lift the balance over the threshold without a top-up.
    { eth: '0.0209', wasLow: true, low: true },
    { eth: '0.025', wasLow: true, low: false },
  ])('$eth ETH after low=$wasLow is low=$low', ({ eth, wasLow, low }) => {
    expect(isWalletLow(ethersUtils.parseEther(eth), wasLow)).toBe(low);
  });
});
