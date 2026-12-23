import { createEnv } from '@t3-oss/env-core';
import { utils as ethersUtils } from 'ethers';
import { z } from 'zod';

import { zkTLSWindowMinutesSchema } from './shared/scheduler-config.js';

export const successMonitorEnv = createEnv({
  server: {
    APPRISE_NOTIFY_URL: z.url(),
    APPRISE_PASSWORD: z.string().min(1, 'APPRISE_PASSWORD cannot be empty'),
    APPRISE_USERNAME: z.string().min(1, 'APPRISE_USERNAME cannot be empty'),
    MONGO_URI: z.string().min(1, 'MONGO_URI cannot be empty'),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
    PRIMUS_CHAIN_ID: z.coerce.number().int().positive().default(84532),
    PRIMUS_USER_ADDRESS: z
      .string()
      .refine(ethersUtils.isAddress, 'PRIMUS_USER_ADDRESS must be a valid EVM address'),
    RPC_URL: z.url().default('https://sepolia.base.org'),
    ZKTLS_WINDOW_MINUTES: zkTLSWindowMinutesSchema,
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});
