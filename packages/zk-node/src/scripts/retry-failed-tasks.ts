import mongoose from 'mongoose';
import { z } from 'zod';

import { Task, type TaskType } from '../db/task.js';
import { env } from '../env.js';

// Usage:
//   pnpm tasks:retry
//   pnpm tasks:retry --type=zkTLS
//   pnpm tasks:retry --type=zkTLS,noir
//   pnpm tasks:retry --type=zkTLS --since=2026-11-06T10:00:00Z   (window start)
const ALLOWED_TYPES: TaskType[] = ['zkTLS', 'noir', 'zkVerify'];

const TYPE_PREFIX = '--type=';
const SINCE_PREFIX = '--since=';

interface CliArgs {
  types: TaskType[];
  since: Date | null;
}

function parseTypes(raw: string): TaskType[] {
  const types = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean) as TaskType[];

  const invalid = types.filter((type) => !ALLOWED_TYPES.includes(type));
  if (invalid.length > 0) {
    throw new Error(`Invalid task type: ${invalid.join(', ')}`);
  }

  return types.length > 0 ? types : ALLOWED_TYPES;
}

function parseSince(raw: string): Date {
  if (!z.iso.datetime({ offset: true }).safeParse(raw).success) {
    throw new Error(`Invalid --since value: ${raw} (expected e.g. 2026-11-06T10:00:00Z)`);
  }

  return new Date(raw);
}

// Unknown arguments are an error, not ignored: a mistyped --since would
// otherwise retry every failed task ever recorded.
function parseArgs(): CliArgs {
  const args: CliArgs = { types: ALLOWED_TYPES, since: null };

  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(TYPE_PREFIX)) args.types = parseTypes(arg.slice(TYPE_PREFIX.length));
    else if (arg.startsWith(SINCE_PREFIX)) args.since = parseSince(arg.slice(SINCE_PREFIX.length));
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return args;
}

async function main(): Promise<void> {
  const { types, since } = parseArgs();

  await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });

  const result = await Task.updateMany(
    {
      type: { $in: types },
      status: 'FAILED',
      ...(since && { 'input.startTime': { $gte: since } }),
    },
    {
      $set: {
        status: 'PENDING',
        deferCount: 0,
        error: {
          message: '[manual retry] task moved back to PENDING',
          retriedAt: new Date(),
        },
      },
      $unset: {
        finishedAt: 1,
      },
    },
  );

  console.log(`Retried ${result.modifiedCount} failed task(s) for type(s): ${types.join(', ')}`);
  await mongoose.disconnect();
}

await main();
