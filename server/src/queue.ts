
import "dotenv/config";
import { Queue, QueueEvents } from "bullmq";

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
};

export const runQueue = new Queue("code-runs", {
  connection,
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { age: 600 },
    removeOnFail: { age: 600 },
  },
});

// Lets the API wait for a job's result (used by grading)
export const queueEvents = new QueueEvents("code-runs", {
  connection,
});
