import mongoose from 'mongoose';
import pino from 'pino';

import { sendAppriseNotification, type AppriseNotification } from './services/apprise.js';
import { getQueueStatus } from './services/queue-status.js';
import {
  CHECK_INTERVAL_MS,
  HEALTHY_STATE,
  decideNotification,
  getSuccessMonitorPolicy,
} from './services/success-monitor-policy.js';
import { successMonitorEnv } from './success-monitor-env.js';

const PIPELINES = ['zkTLS', 'noir', 'zkVerify'] as const;
type Pipeline = (typeof PIPELINES)[number];
const policy = getSuccessMonitorPolicy(successMonitorEnv.ZKTLS_WINDOW_MINUTES);

const logger = pino({
  base: { service: 'knidos-success-monitor', env: successMonitorEnv.NODE_ENV },
  serializers: { error: pino.stdSerializers.err },
});

// Kept in memory only: a restart during an outage repeats the alert once.
let state = HEALTHY_STATE;

async function checkSuccessCounts(): Promise<void> {
  const checkedAt = new Date();
  const status = await getQueueStatus(policy.lookbackMs);
  const counts = {
    zkTLS: status.zkTLS?.SUCCESS ?? 0,
    noir: status.noir?.SUCCESS ?? 0,
    zkVerify: status.zkVerify?.SUCCESS ?? 0,
  };
  const unhealthy = PIPELINES.filter((pipeline) => counts[pipeline] < policy.minimumSuccess);
  const { action, nextState } = decideNotification(state, unhealthy, checkedAt.getTime());

  if (action !== 'none') {
    await sendAppriseNotification(
      successMonitorEnv.APPRISE_NOTIFY_URL,
      buildNotification(action, counts, unhealthy, checkedAt),
      {
        username: successMonitorEnv.APPRISE_USERNAME,
        password: successMonitorEnv.APPRISE_PASSWORD,
      },
    );
  }

  // Only reached once any message is out, so a failed send is retried at
  // the next check.
  state = nextState;
  logger.info({ counts, unhealthy, notification: action }, '[success-monitor] check completed');
}

function buildNotification(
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

let checkInProgress = false;

async function runCheck(): Promise<void> {
  if (checkInProgress) return;
  checkInProgress = true;
  try {
    await checkSuccessCounts();
  } catch (error) {
    logger.error({ error }, '[success-monitor] check failed');
  } finally {
    checkInProgress = false;
  }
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
