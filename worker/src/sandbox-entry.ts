
import { readFile } from "node:fs/promises";
import path from "node:path";
import { runInSandbox } from "./sandbox-local";
import type { JobData } from "./sandbox-local";

async function main(): Promise<void> {
  const input = await readFile(
    path.join(__dirname, "job.json"),
    "utf8"
  );

  const job = JSON.parse(input) as Pick<
    JobData,
    "language" | "code" | "stdin"
  >;

  const result = await runInSandbox({
    ...job,
    userId: "",
    roomSlug: "",
  });

  process.stdout.write(JSON.stringify(result));
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error
      ? error.message
      : "Sandbox execution failed"
  );

  process.exitCode = 1;
});
