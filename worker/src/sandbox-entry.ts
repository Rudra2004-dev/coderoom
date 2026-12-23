import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  runInSandbox,
  runInSandboxBatch,
} from "./sandbox-local";

import type { JobData } from "./sandbox-local";

async function main(): Promise<void> {
  const input = await readFile(
    path.join(__dirname, "job.json"),
    "utf8",
  );

  const job = JSON.parse(input) as {
    language: JobData["language"];
    code: string;
    stdin?: string;
    inputs?: string[];
  };

  if (Array.isArray(job.inputs)) {
    const results = await runInSandboxBatch({
      language: job.language,
      code: job.code,
      userId: "",
      roomSlug: "",
      inputs: job.inputs,
    });

    process.stdout.write(JSON.stringify(results));
    return;
  }

  if (typeof job.stdin !== "string") {
    throw new Error("Missing stdin for run job");
  }

  const result = await runInSandbox({
    language: job.language,
    code: job.code,
    stdin: job.stdin,
    userId: "",
    roomSlug: "",
  });

  process.stdout.write(JSON.stringify([result]));
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error
      ? error.message
      : "Sandbox execution failed",
  );

  process.exitCode = 1;
});