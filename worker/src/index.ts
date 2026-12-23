
import "dotenv/config";

import { Worker } from "bullmq";

import {
  runInSandbox,
  runBatchInSandbox,
} from "./sandbox";

import type {
  JobData,
  RunResult,
} from "./sandbox";

// ============================================
// Configuration
// ============================================

const concurrency =
  Number(process.env.WORKER_CONCURRENCY) || 2;

const redisUrl = process.env.REDIS_URL;

if (!redisUrl && process.env.NODE_ENV === "production") {
  throw new Error("REDIS_URL is not configured");
}

const url = new URL(
  redisUrl || "redis://127.0.0.1:6379",
);

const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  username: decodeURIComponent(url.username) || undefined,
  password: decodeURIComponent(url.password) || undefined,
  family: 0 as const,
  maxRetriesPerRequest: null,
};

// ============================================
// Worker
// ============================================

const worker = new Worker<
  JobData,
  RunResult | RunResult[]
>(
  "code-runs",

  async (job) => {
    const startedAt = Date.now();

    console.log(
      `[job ${job.id}] Started | ` +
      `language=${job.data.language} | ` +
      `chars=${job.data.code.length}`,
    );

    try {
      let result: RunResult | RunResult[];

      if (Array.isArray(job.data.inputs)) {
        console.log(
          `[job ${job.id}] Batch grading started | ` +
          `tests=${job.data.inputs.length}`,
        );

        result = await runBatchInSandbox({
          language: job.data.language,
          code: job.data.code,
          userId: job.data.userId,
          roomSlug: job.data.roomSlug,
          inputs: job.data.inputs,
        });

        const passed = result.filter(
          (item) =>
            item.exitCode === 0 &&
            !item.timedOut &&
            !item.compileError &&
            !item.memoryExceeded,
        ).length;

        console.log(
          `[job ${job.id}] Batch completed | ` +
          `${passed}/${result.length} passed`,
        );
      } else {
        result = await runInSandbox(job.data);

        console.log(
          `[job ${job.id}] Run completed | ` +
          `exit=${result.exitCode} | ` +
          `timeout=${result.timedOut} | ` +
          `execution=${result.timeMs}ms`,
        );
      }

      console.log(
        `[job ${job.id}] Completed in ${Date.now() - startedAt}ms`,
      );

      return result;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : String(error);

      console.error(
        `[job ${job.id}] Failed after ${Date.now() - startedAt}ms`,
        message,
      );

      throw error;
    }
  },

  {
    connection,
    concurrency,

    // Keep completed/failed job handling explicit.
    stalledInterval: 30000,
    maxStalledCount: 1,
  },
);

// ============================================
// Events
// ============================================

worker.on("ready", () => {
  console.log(
    `[worker] Ready | concurrency=${concurrency}`,
  );
});

worker.on("active", (job) => {
  console.log(
    `[worker] Job ${job.id} active`,
  );
});

worker.on("completed", (job) => {
  console.log(
    `[worker] Job ${job.id} completed`,
  );
});

worker.on("failed", (job, error) => {
  console.error(
    `[worker] Job ${job?.id ?? "unknown"} failed:`,
    error.message,
  );
});

worker.on("error", (error) => {
  console.error(
    "[worker] Worker infrastructure error:",
    error.message,
  );
});

worker.on("stalled", (jobId) => {
  console.warn(
    `[worker] Job ${jobId} stalled`,
  );
});

// ============================================
// Graceful shutdown
// ============================================

let shuttingDown = false;

async function shutdown(signal: string) {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log(
    `[worker] Received ${signal}. Closing worker...`,
  );

  try {
    await worker.close();

    console.log(
      "[worker] Shutdown complete",
    );

    process.exit(0);
  } catch (error) {
    console.error(
      "[worker] Shutdown failed:",
      error,
    );

    process.exit(1);
  }
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

console.log(
  `[worker] Starting | concurrency=${concurrency}`,
);
