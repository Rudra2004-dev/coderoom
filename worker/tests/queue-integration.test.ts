

import assert from "node:assert/strict";
import { Queue, QueueEvents } from "bullmq";

const connection = {
  host: "127.0.0.1",
  port: 6385,
};

const queue = new Queue("code-runs", { connection });
const events = new QueueEvents("code-runs", { connection });

async function main() {
  await events.waitUntilReady();

  const workers = await queue.getWorkers();

  assert.ok(workers.length > 0, "No worker is running");

  const job = await queue.add("run", {
    language: "python",
    code: "print(10 + 20)",
    stdin: "",
    userId: "test-user",
    roomSlug: "test-room",
  });

  console.log("Job queued:", job.id);

  const result = await job.waitUntilFinished(events, 300_000);

  console.log("Result:", result);

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), "30");

  console.log("BullMQ integration PASSED!");
}

main()
  .catch((error) => {
    console.error("Integration test failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await events.close();
    await queue.close();
  });
