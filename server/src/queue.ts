
import "dotenv/config";
import { Queue, QueueEvents } from "bullmq";

import type {
  GradeResult,
  TestInput,
} from "./grading";

const redisUrl = process.env.REDIS_URL;

if (!redisUrl && process.env.NODE_ENV === "production") {
  throw new Error("REDIS_URL is not configured");
}

const url = new URL(
  redisUrl || "redis://127.0.0.1:6379"
);

export const connection = {
  host: url.hostname,
  port: Number(url.port || 6379),
  username: decodeURIComponent(url.username) || undefined,
  password: decodeURIComponent(url.password) || undefined,
  family: 0,
};

export interface GradeJobData {
  roomId: string;
  roomSlug: string;
  userId: string;
  language: string;
  code: string;
  tests: TestInput[];
}

export interface GradeJobResult extends GradeResult {
  submissionId: string;
}

// Existing code execution queue
export const runQueue = new Queue("code-runs", {
  connection,
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { age: 600 },
    removeOnFail: { age: 600 },
  },
});

// Events for waiting on execution results
export const queueEvents = new QueueEvents(
  "code-runs",
  { connection }
);

// New asynchronous submission grading queue
export const gradingQueue = new Queue<
  GradeJobData,
  GradeJobResult
>("grade-submissions", {
  connection,
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: {
      age: 3600,
      count: 1000,
    },
    removeOnFail: {
      age: 3600,
      count: 1000,
    },
  },
});