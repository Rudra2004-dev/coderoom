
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

// ============================================
// Configuration
// ============================================

const REMOTE_DIR = "/tmp/coderoom-runner";

const SETUP_TIMEOUT = 180;
const EXECUTION_TIMEOUT = 60;
const MAX_BATCH_TESTS = 100;
const MAX_INPUT_BYTES = 128 * 1024;

const MAX_RETRIES = 3;
const RETRY_DELAYS = [1000, 2000, 4000];

// ============================================
// Performance
// ============================================

function logDuration(stage: string, startedAt: number) {
  console.log(
    `[performance] ${stage}: ${Date.now() - startedAt}ms`,
  );
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error);
}

// Retry ONLY failures where Railway confirms
// that the command was not sent.
function isSafeTransientError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();

  return (
    message.includes("tcp-proxy") &&
    message.includes("websocket") &&
    message.includes("connection failed") &&
    message.includes("no command was sent")
  );
}

async function withRetry<T>(
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        !isSafeTransientError(error) ||
        attempt >= MAX_RETRIES
      ) {
        throw error;
      }

      const delay = RETRY_DELAYS[attempt];

      console.warn(
        `[retry] ${stage} failed. ` +
        `Attempt ${attempt + 1}/${MAX_RETRIES}. ` +
        `Retrying in ${delay}ms. ` +
        getErrorMessage(error),
      );

      await new Promise((resolve) =>
        setTimeout(resolve, delay),
      );
    }
  }
}

// ============================================
// Safe Railway operations
// ============================================

async function writeRemoteFile(
  sandbox: Sandbox,
  filePath: string,
  content: string,
  options?: { mode?: number },
): Promise<void> {
  await withRetry(
    `File upload: ${path.basename(filePath)}`,
    () => sandbox.files.write(
      filePath,
      content,
      options,
    ),
  );
}

async function executeRemoteCommand(
  sandbox: Sandbox,
  command: string,
  options: {
    timeoutSec: number;
    maxOutputBytes: number;
  },
) {
  return withRetry(
    "Remote command",
    () => sandbox.exec(command, options),
  );
}

// ============================================
// Setup
// ============================================

async function runSetupCommand(
  sandbox: Sandbox,
  command: string,
  stage: string,
): Promise<void> {
  const startedAt = Date.now();

  const result = await withRetry(
    stage,
    () => sandbox.exec(command, {
      timeoutSec: SETUP_TIMEOUT,
      maxOutputBytes: 64 * 1024,
    }),
  );

  logDuration(stage, startedAt);

  if (result.timedOut) {
    throw new Error(`${stage} timed out`);
  }

  if (result.exitCode !== 0) {
    throw new Error(
      `${stage} failed (${result.exitCode}): ${result.stderr}`,
    );
  }
}

async function prepareImage(
  sandbox: Sandbox,
  language: Language,
): Promise<void> {
  const startedAt = Date.now();

  switch (language) {
    case "python":
      await runSetupCommand(
        sandbox,
        "docker pull python:3.12-alpine",
        "Python image preparation",
      );
      break;

    case "cpp":
      await writeRemoteFile(
        sandbox,
        `${REMOTE_DIR}/Dockerfile.cpp`,
        [
          "FROM alpine:3.22",
          "RUN apk add --no-cache g++",
          "",
        ].join("\n"),
      );

      await runSetupCommand(
        sandbox,
        `docker build -t coderoom-cpp - < ${REMOTE_DIR}/Dockerfile.cpp`,
        "C++ image build",
      );
      break;

    case "java":
      await runSetupCommand(
        sandbox,
        "docker pull eclipse-temurin:21-jdk-alpine",
        "Java image preparation",
      );
      break;

    default:
      throw new Error("Unsupported language");
  }

  logDuration("Total image preparation", startedAt);
}

// ============================================
// Result validation
// ============================================

function isRunResult(value: unknown): value is RunResult {
  if (
    typeof value !== "object" ||
    value === null
  ) {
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

function isRunResultArray(
  value: unknown,
): value is RunResult[] {
  return (
    Array.isArray(value) &&
    value.every(isRunResult)
  );
}

// ============================================
// Remote batch execution
// ============================================

async function executeRemoteBatch(
  data: JobData,
  inputs: string[],
): Promise<RunResult[]> {
  const totalStartedAt = Date.now();

  if (!process.env.RAILWAY_TOKEN) {
    throw new Error("RAILWAY_TOKEN is not configured");
  }

  if (!["python", "cpp", "java"].includes(data.language)) {
    throw new Error("Unsupported language");
  }

  if (
    typeof data.code !== "string" ||
    inputs.some((input) => typeof input !== "string")
  ) {
    throw new Error("Invalid execution input");
  }

  if (
    Buffer.byteLength(data.code, "utf8") > MAX_INPUT_BYTES ||
    inputs.some(
      (input) =>
        Buffer.byteLength(input, "utf8") > MAX_INPUT_BYTES,
    )
  ) {
    throw new Error("Execution input exceeds size limit");
  }

  if (
    inputs.length < 1 ||
    inputs.length > MAX_BATCH_TESTS
  ) {
    throw new Error(
      `A batch must contain 1-${MAX_BATCH_TESTS} test cases`,
    );
  }

  // Read local runner files.

  const readStartedAt = Date.now();

  const distDir = path.resolve(__dirname, "../dist");

  const [entryCode, localEngine] = await Promise.all([
    readFile(
      path.join(distDir, "sandbox-entry.js"),
      "utf8",
    ),
    readFile(
      path.join(distDir, "sandbox-local.js"),
      "utf8",
    ),
  ]);

  logDuration("Read runner files", readStartedAt);

  console.log(
    `[sandbox] Starting ${data.language} submission`,
  );

  console.log(`[sandbox] Test cases: ${inputs.length}`);

  // Create sandbox.

  const createStartedAt = Date.now();

  // Do not blindly retry creation: a lost response
  // could leave an already-created sandbox running.
  const sandbox = await Sandbox.create({
    networkIsolation: "ISOLATED",
  });

  logDuration("Sandbox creation", createStartedAt);

  console.log(`[sandbox ${sandbox.id}] Created`);

  try {
    if (sandbox.networkIsolation !== "ISOLATED") {
      throw new Error(
        "Sandbox isolation is not configured",
      );
    }

    // Prepare directory.

    await runSetupCommand(
      sandbox,
      `mkdir -p ${REMOTE_DIR} && chmod 700 ${REMOTE_DIR}`,
      "Directory preparation",
    );

    // Prepare language image.

    await prepareImage(
      sandbox,
      data.language,
    );

    // Upload runner files.

    const uploadStartedAt = Date.now();

    await Promise.all([
      writeRemoteFile(
        sandbox,
        `${REMOTE_DIR}/sandbox-entry.js`,
        entryCode,
      ),

      writeRemoteFile(
        sandbox,
        `${REMOTE_DIR}/sandbox-local.js`,
        localEngine,
      ),

      writeRemoteFile(
        sandbox,
        `${REMOTE_DIR}/package.json`,
        JSON.stringify({ type: "commonjs" }),
      ),

      writeRemoteFile(
        sandbox,
        `${REMOTE_DIR}/job.json`,
        JSON.stringify({
          language: data.language,
          code: data.code,
          inputs,
        }),
        { mode: 0o600 },
      ),
    ]);

    logDuration("File uploads", uploadStartedAt);

    // Execute batch.
    // A retry here is allowed only for the explicit
    // "no command was sent" error.

    console.log(
      `[sandbox ${sandbox.id}] Executing batch`,
    );

    const executionStartedAt = Date.now();

    const execution = await executeRemoteCommand(
      sandbox,
      `node ${REMOTE_DIR}/sandbox-entry.js`,
      {
        timeoutSec:
          EXECUTION_TIMEOUT + inputs.length * 10,
        maxOutputBytes: 8 * 1024 * 1024,
      },
    );

    logDuration(
      "Remote batch execution",
      executionStartedAt,
    );

    if (execution.stderr) {
      console.log(
        `[sandbox ${sandbox.id}] Runner diagnostics:\n${execution.stderr}`,
      );
    }

    if (execution.timedOut) {
      throw new Error("Remote execution timed out");
    }

    if (execution.exitCode !== 0) {
      throw new Error(
        `Sandbox runner failed with exit code ${execution.exitCode}: ${execution.stderr}`,
      );
    }

    if (execution.truncated) {
      throw new Error(
        "Sandbox runner response was truncated",
      );
    }

    // Validate results.

    const parseStartedAt = Date.now();

    let parsed: unknown;

    try {
      parsed = JSON.parse(execution.stdout.trim());
    } catch {
      throw new Error(
        "Sandbox returned invalid JSON",
      );
    }

    if (
      !isRunResultArray(parsed) ||
      parsed.length > inputs.length
    ) {
      throw new Error(
        "Invalid sandbox batch result",
      );
    }

    logDuration("Result parsing", parseStartedAt);

    const passed = parsed.filter(
      (item) =>
        item.exitCode === 0 &&
        !item.timedOut &&
        !item.compileError &&
        !item.memoryExceeded,
    ).length;

    console.log(
      `[sandbox ${sandbox.id}] Completed: ${passed}/${parsed.length} passed`,
    );

    return parsed;
  } finally {
    console.log(
      `[sandbox ${sandbox.id}] Destroying`,
    );

    const destroyStartedAt = Date.now();

    try {
      await sandbox.destroy();

      logDuration(
        "Sandbox destruction",
        destroyStartedAt,
      );

      console.log(
        `[sandbox ${sandbox.id}] Destroyed`,
      );
    } catch (error) {
      console.error(
        `[sandbox ${sandbox.id}] Cleanup failed:`,
        getErrorMessage(error),
      );
    }

    logDuration(
      "TOTAL submission time",
      totalStartedAt,
    );
  }
}

// ============================================
// Public API
// ============================================

export async function runInSandbox(
  data: JobData,
): Promise<RunResult> {
  const results = await executeRemoteBatch(
    data,
    [data.stdin],
  );

  if (!results[0]) {
    throw new Error(
      "Sandbox returned no execution result",
    );
  }

  return results[0];
}

export async function runBatchInSandbox(
  data: Omit<JobData, "stdin"> & {
    inputs: string[];
  },
): Promise<RunResult[]> {
  return executeRemoteBatch(
    {
      ...data,
      stdin: "",
    },
    data.inputs,
  );
}
