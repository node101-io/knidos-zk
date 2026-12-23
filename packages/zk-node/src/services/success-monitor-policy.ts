import { utils as ethersUtils, type BigNumber } from 'ethers';

const MS_PER_MINUTE = 60 * 1000;

export const CHECK_INTERVAL_MS = 60 * MS_PER_MINUTE;
// Half a check short of 24 hours, so timer jitter cannot push the reminder
// to the 25th check.
const REMINDER_INTERVAL_MS = 24 * 60 * MS_PER_MINUTE - CHECK_INTERVAL_MS / 2;

export interface SuccessMonitorPolicy {
  lookbackMinutes: number;
  lookbackMs: number;
  minimumSuccess: number;
}

// One Hyperliquid window is one proof (the response covers every coin at
// once), so a healthy pipeline shows at least one success per window. The
// lookback spans two windows to absorb the settle wait and Primus latency.
const PROOFS_PER_WINDOW = 1;

export function getSuccessMonitorPolicy(windowMinutes: number): SuccessMonitorPolicy {
  const lookbackMinutes = windowMinutes * 2;
  return {
    lookbackMinutes,
    lookbackMs: lookbackMinutes * MS_PER_MINUTE,
    minimumSuccess: PROOFS_PER_WINDOW,
  };
}

export interface SuccessMonitorState {
  unhealthy: readonly string[];
  lastAlertAt: number;
}

export const HEALTHY_STATE: SuccessMonitorState = { unhealthy: [], lastAlertAt: 0 };

export interface SuccessMonitorDecision {
  action: 'alert' | 'recovered' | 'none';
  nextState: SuccessMonitorState;
}

// Checks run hourly but an outage can last days, so only changes are worth
// a message: a pipeline that was fine at the last check, a daily reminder
// while anything is still down, and the full recovery.
export function decideNotification(
  state: SuccessMonitorState,
  unhealthy: readonly string[],
  now: number,
): SuccessMonitorDecision {
  if (unhealthy.length === 0) {
    return {
      action: state.unhealthy.length > 0 ? 'recovered' : 'none',
      nextState: HEALTHY_STATE,
    };
  }

  const newlyUnhealthy = unhealthy.some((pipeline) => !state.unhealthy.includes(pipeline));
  if (newlyUnhealthy || now - state.lastAlertAt >= REMINDER_INTERVAL_MS) {
    return { action: 'alert', nextState: { unhealthy, lastAlertAt: now } };
  }

  return { action: 'none', nextState: { ...state, unhealthy } };
}

// Measured on Base Sepolia in December 2026: an attestor outage spends
// about 0.0014 ETH a day (healthy: 0.0003), so this leaves around two weeks
// to top up, or two days at our gas fee cap.
export const WALLET_LOW_BELOW = ethersUtils.parseEther('0.02');
// Reclaimed Primus fees move the balance up by as much as 0.001 ETH at
// once. Without this gap that would report a recovery and a new alert every
// few hours around the threshold.
export const WALLET_RECOVERED_AT = ethersUtils.parseEther('0.025');

export function isWalletLow(balance: BigNumber, wasLow: boolean): boolean {
  return balance.lt(wasLow ? WALLET_RECOVERED_AT : WALLET_LOW_BELOW);
}
