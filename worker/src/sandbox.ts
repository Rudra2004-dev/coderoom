import { Sandbox } from "railway";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
  JobData,
  RunResult,
  Language,
} from "./sandbox-local";

export type {
  JobData,
  RunResult,
  Language,
} from "./sandbox-local";

const REMOTE_DIR = "/tmp/coderoom-runner";

const SETUP_TIMEOUT = 180;
const EXECUTION_TIMEOUT = 60;
const MAX_INPUT_BYTES = 128 * 1024;

// Run a trusted sandbox preparation command
async function runSetupCommand(
  sandbox: Sandbox,
  command: string,
  stage: string
): Promise<void> {
  const result = await sandbox.exec(command, {
    timeoutSec: SETUP_TIMEOUT,
    maxOutputBytes: 64 * 1024,
  });

  if (result.timedOut) {
    throw new Error(`${stage} timed out`);
  }

  if (result.exitCode !== 0) {
    throw new Error(
      `${stage} failed with exit code ${result.exitCode}`
    );
  }
}

// Prepare the Docker image before execution
async function prepareImage(
  sandbox: Sandbox,
  language: Language
): Promise<void> {
  switch (language) {
    case "python":
      await runSetupCommand(
        sandbox,
        "docker pull python:3.12-alpine",
        "Python image preparation"
      );
      break;

    case "cpp":
      await sandbox.files.write(
        `${REMOTE_DIR}/Dockerfile.cpp`,
        [
          "FROM alpine:3.22",
          "RUN apk add --no-cache g++",
          "",
        ].join("\n")
      );

      await runSetupCommand(
        sandbox,
        `docker build -t coderoom-cpp - < ${REMOTE_DIR}/Dockerfile.cpp`,
        "C++ image preparation"
      );
      break;

    case "java":
      await runSetupCommand(
        sandbox,
        "docker pull eclipse-temurin:21-jdk-alpine",
        "Java image preparation"
      );
      break;

    default:
      throw new Error("Unsupported language");
  }
}

// Validate the result returned by the remote runner
function isRunResult(value: unknown): value is RunResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const result = value as Record<string, unknown>;

  return (
    typeof result.stdout === "string" &&
    typeof result.stderr === "string" &&
    (
      result.exitCode === null ||
      (
        typeof result.exitCode === "number" &&
        Number.isInteger(result.exitCode)
      )
    ) &&
    typeof result.timedOut === "boolean" &&
    typeof result.compileTimedOut === "boolean" &&
    typeof result.truncated === "boolean" &&
    typeof result.compileError === "boolean" &&
    typeof result.memoryExceeded === "boolean" &&
    typeof result.timeMs === "number" &&
    Number.isFinite(result.timeMs) &&
    result.timeMs >= 0
  );
}

export async function runInSandbox(
  data: JobData
): Promise<RunResult> {
  // Validate configuration
  if (!process.env.RAILWAY_TOKEN) {
    throw new Error("RAILWAY_TOKEN is not configured");
  }

  // Validate the execution request
  if (
    !["python", "cpp", "java"].includes(data.language)
  ) {
    throw new Error("Unsupported language");
  }

  if (
    typeof data.code !== "string" ||
    typeof data.stdin !== "string"
  ) {
    throw new Error("Invalid execution input");
  }

  if (
    Buffer.byteLength(data.code, "utf8") > MAX_INPUT_BYTES ||
    Buffer.byteLength(data.stdin, "utf8") > MAX_INPUT_BYTES
  ) {
    throw new Error("Execution input exceeds size limit");
  }

  // Read compiled runner files before creating a sandbox
  const distDir = path.resolve(__dirname, "../dist");

  const [entryCode, localEngine] = await Promise.all([
    readFile(
      path.join(distDir, "sandbox-entry.js"),
      "utf8"
    ),
    readFile(
      path.join(distDir, "sandbox-local.js"),
      "utf8"
    ),
  ]);

  console.log(`[sandbox] Creating ${data.language} sandbox`);

  const sandbox = await Sandbox.create({
    networkIsolation: "ISOLATED",
  });

  console.log(`[sandbox ${sandbox.id}] Created`);

  try {
    if (sandbox.networkIsolation !== "ISOLATED") {
      throw new Error("Sandbox isolation is not configured");
    }

    // Create the trusted runner directory
    await runSetupCommand(
      sandbox,
      `mkdir -p ${REMOTE_DIR} && chmod 700 ${REMOTE_DIR}`,
      "Runner directory preparation"
    );

    // Prepare Docker image before candidate execution
    await prepareImage(sandbox, data.language);

    // Upload the trusted execution engine
    await sandbox.files.write(
      `${REMOTE_DIR}/sandbox-entry.js`,
      entryCode
    );

    await sandbox.files.write(
      `${REMOTE_DIR}/sandbox-local.js`,
      localEngine
    );

    // Explicitly identify CommonJS modules
    await sandbox.files.write(
      `${REMOTE_DIR}/package.json`,
      JSON.stringify({
        type: "commonjs",
      })
    );

    // Transfer candidate code as data, not shell commands
    await sandbox.files.write(
      `${REMOTE_DIR}/job.json`,
      JSON.stringify({
        language: data.language,
        code: data.code,
        stdin: data.stdin,
      }),
      { mode: 0o600 }
    );

    console.log(`[sandbox ${sandbox.id}] Executing code`);

    // Execute the trusted runner
    const execution = await sandbox.exec(
      `node ${REMOTE_DIR}/sandbox-entry.js`,
      {
        timeoutSec: EXECUTION_TIMEOUT,
        maxOutputBytes: 1024 * 1024,
      }
    );

    if (execution.timedOut) {
      throw new Error("Remote execution timed out");
    }

    if (execution.exitCode !== 0) {
      throw new Error(
        `Sandbox runner failed with exit code ${execution.exitCode}`
      );
    }

    if (execution.truncated) {
      throw new Error("Sandbox runner response was truncated");
    }

    const result: unknown = JSON.parse(
      execution.stdout.trim()
    );

    if (!isRunResult(result)) {
      throw new Error("Invalid sandbox execution result");
    }

    console.log(
      `[sandbox ${sandbox.id}] Execution completed`
    );

    return result;
  } finally {
    // Request cleanup even when execution fails
    console.log(`[sandbox ${sandbox.id}] Destroying`);

    try {
      await sandbox.destroy();

      console.log(`[sandbox ${sandbox.id}] Destroyed`);
    } catch {
      console.error(
        `[sandbox ${sandbox.id}] Cleanup failed. Check Railway dashboard.`
      );
    }
  }
}