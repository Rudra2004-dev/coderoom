import { Worker } from "bullmq";
import { runInSandbox } from "./sandbox";
import type { JobData, RunResult } from "./sandbox";

// On startup, remove sandbox containers left behind by an earlier crash


const concurrency = Number(process.env.WORKER_CONCURRENCY) || 2;


const redisUrl = process.env.REDIS_URL;

if (!redisUrl && process.env.NODE_ENV === "production") {
  throw new Error("REDIS_URL is not configured");
}

const url = new URL(
  redisUrl || "redis://127.0.0.1:6379"
);

const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  username: decodeURIComponent(url.username) || undefined,
  password: decodeURIComponent(url.password) || undefined,
  family: 0,
  maxRetriesPerRequest: null,
};


const worker = new Worker<JobData, RunResult>(
  "code-runs",
  async (job) => {
    console.log(`[job ${job.id}] ${job.data.language}, ${job.data.code.length} chars`);
    const result = await runInSandbox(job.data);
    console.log(`[job ${job.id}] exit=${result.exitCode} timedOut=${result.timedOut} ${result.timeMs}ms`);
    return result;
  },
  { connection, concurrency }
);

worker.on("failed", (job, err) => console.error(`[job ${job?.id}] failed:`, err.message));
worker.on("error", (err) => console.error("worker error:", err.message));

// Finish the current job before exiting on Ctrl+C
process.on("SIGINT", async () => {
  await worker.close();
  process.exit(0);
});

console.log(`Worker ready (concurrency ${concurrency}), waiting for jobs...`);
