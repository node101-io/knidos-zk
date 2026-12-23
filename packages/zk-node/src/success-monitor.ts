import { providers, utils as ethersUtils, type BigNumber } from 'ethers';
import mongoose from 'mongoose';
import pino from 'pino';

import { sendAppriseNotification, type AppriseNotification } from './services/apprise.js';
import { getQueueStatus } from './services/queue-status.js';
import {
  CHECK_INTERVAL_MS,
  HEALTHY_STATE,
  WALLET_LOW_BELOW,
  WALLET_RECOVERED_AT,
  decideNotification,
  getSuccessMonitorPolicy,
  isWalletLow,
} from './services/success-monitor-policy.js';
import { successMonitorEnv } from './success-monitor-env.js';

const PIPELINES = ['zkTLS', 'noir', 'zkVerify'] as const;
type Pipeline = (typeof PIPELINES)[number];
const policy = getSuccessMonitorPolicy(successMonitorEnv.ZKTLS_WINDOW_MINUTES);

const logger = pino({
  base: { service: 'knidos-success-monitor', env: successMonitorEnv.NODE_ENV },
  serializers: { error: pino.stdSerializers.err },
});

// Not PrimaryFallbackJsonRpcProvider: it loads env.ts, which would require
// giving this service the wallet's private key.
const provider = new providers.StaticJsonRpcProvider(
  { url: successMonitorEnv.RPC_URL, timeout: 10_000, throttleLimit: 1 },
  successMonitorEnv.PRIMUS_CHAIN_ID,
);

// Kept in memory only: a restart during an outage repeats the alert once.
// Separate, so a low wallet cannot hide that the pipelines recovered.
let pipelineState = HEALTHY_STATE;
let walletState = HEALTHY_STATE;

async function notify(notification: AppriseNotification): Promise<void> {
  await sendAppriseNotification(successMonitorEnv.APPRISE_NOTIFY_URL, notification, {
    username: successMonitorEnv.APPRISE_USERNAME,
    password: successMonitorEnv.APPRISE_PASSWORD,
  });
}

async function checkSuccessCounts(): Promise<void> {
  const checkedAt = new Date();
  const status = await getQueueStatus(policy.lookbackMs);
  const counts = {
    zkTLS: status.zkTLS?.SUCCESS ?? 0,
    noir: status.noir?.SUCCESS ?? 0,
    zkVerify: status.zkVerify?.SUCCESS ?? 0,
  };
  const unhealthy = PIPELINES.filter((pipeline) => counts[pipeline] < policy.minimumSuccess);
  const { action, nextState } = decideNotification(pipelineState, unhealthy, checkedAt.getTime());

  if (action !== 'none') {
    await notify(buildPipelineNotification(action, counts, unhealthy, checkedAt));
  }

  // Only reached once any message is out, so a failed send is retried at
  // the next check.
  pipelineState = nextState;
  logger.info({ counts, unhealthy, notification: action }, '[success-monitor] check completed');
}

function buildPipelineNotification(
  action: 'alert' | 'recovered',
  counts: Record<Pipeline, number>,
  unhealthy: readonly Pipeline[],
  checkedAt: Date,
): AppriseNotification {
  const footer = ['', `Checked at: ${checkedAt.toISOString()}`];

  if (action === 'recovered') {
    return {
      title: 'Knidos pipeline recovered',
      body: [
        `All pipelines succeeded again in the last ${policy.lookbackMinutes} minutes:`,
        ...PIPELINES.map((pipeline) => `- ${pipeline}: ${counts[pipeline]}`),
        ...footer,
      ].join('\n'),
      type: 'success',
    };
  }

  return {
    title: 'Knidos pipeline alert',
    body: [
      `The following pipelines had fewer than ${policy.minimumSuccess} successes in the last ${policy.lookbackMinutes} minutes:`,
      ...unhealthy.map((pipeline) => `- ${pipeline}: ${counts[pipeline]}`),
      ...footer,
    ].join('\n'),
    type: 'failure',
  };
}

async function checkWalletBalance(): Promise<void> {
  const checkedAt = new Date();
  const balance = await provider.getBalance(successMonitorEnv.PRIMUS_USER_ADDRESS);
  const low = isWalletLow(balance, walletState.unhealthy.length > 0);
  const { action, nextState } = decideNotification(
    walletState,
    low ? ['wallet'] : [],
    checkedAt.getTime(),
  );

  if (action !== 'none') await notify(buildWalletNotification(action, balance, checkedAt));

  walletState = nextState;
  logger.info(
    { balanceEth: ethersUtils.formatEther(balance), low, notification: action },
    '[success-monitor] wallet check completed',
  );
}

function buildWalletNotification(
  action: 'alert' | 'recovered',
  balance: BigNumber,
  checkedAt: Date,
): AppriseNotification {
  const eth = ethersUtils.formatEther;
  const footer = ['', `Checked at: ${checkedAt.toISOString()}`];

  if (action === 'recovered') {
    return {
      title: 'Knidos wallet balance recovered',
      body: [`The Primus wallet has ${eth(balance)} ETH.`, ...footer].join('\n'),
      type: 'success',
    };
  }

  return {
    title: 'Knidos wallet balance low',
    body: [
      `The Primus wallet has ${eth(balance)} ETH left (alert below ${eth(WALLET_LOW_BELOW)} ETH).`,
      'When it runs out, every waiting zkTLS window fails.',
      `Top up to at least ${eth(WALLET_RECOVERED_AT)} ETH on chain ${successMonitorEnv.PRIMUS_CHAIN_ID}: ${successMonitorEnv.PRIMUS_USER_ADDRESS}`,
      ...footer,
    ].join('\n'),
    type: 'failure',
  };
}

let checkInProgress = false;

async function runCheck(): Promise<void> {
  if (checkInProgress) return;
  checkInProgress = true;
  // Pipelines first, so a slow RPC cannot delay their alert.
  for (const check of [checkSuccessCounts, checkWalletBalance]) {
    try {
      await check();
    } catch (error) {
      logger.error({ error, check: check.name }, '[success-monitor] check failed');
    }
  }
  checkInProgress = false;
}

try {
  await mongoose.connect(successMonitorEnv.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  await runCheck();
  const interval = setInterval(() => void runCheck(), CHECK_INTERVAL_MS);
  logger.info(
    {
      checkIntervalMinutes: CHECK_INTERVAL_MS / 60_000,
      successLookbackMinutes: policy.lookbackMinutes,
      minimumSuccess: policy.minimumSuccess,
      windowMinutes: successMonitorEnv.ZKTLS_WINDOW_MINUTES,
    },
    '[success-monitor] started',
  );

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, '[success-monitor] shutting down');
    clearInterval(interval);
    await mongoose.disconnect();
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
} catch (error) {
  logger.error({ error }, '[success-monitor] fatal error');
  await mongoose.disconnect();
  process.exitCode = 1;
}
