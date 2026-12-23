
import { spawn } from "node:child_process";
import {
  mkdtemp,
  writeFile,
  rm,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";

// ============================================
// Types
// ============================================

export type Language = "python" | "cpp" | "java";

export interface JobData {
  language: Language;
  code: string;
  stdin: string;
  inputs?: string[];
  userId: string;
  roomSlug: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  compileTimedOut: boolean;
  truncated: boolean;
  compileError: boolean;
  memoryExceeded: boolean;
  timeMs: number;
}

// ============================================
// Configuration
// ============================================

const MAX_OUTPUT = 64 * 1024;
const MAX_BATCH_TESTS = 100;
const MAX_INPUT_BYTES = 128 * 1024;

const MEMORY_HINT =
  /OutOfMemoryError|MemoryError|bad_alloc/;

interface LangConfig {
  image: string;
  file: string;
  compile?: string;
  run: string;
  memory: string;
  pids: string;
  cpus: string;
  tmpfs: string;
  compileMs: number;
  runMs: number;
}

const LANGS: Record<Language, LangConfig> = {
  python: {
    image: "python:3.12-alpine",
    file: "main.py",
    run: "python /app/main.py",
    memory: "128m",
    pids: "64",
    cpus: "0.5",
    tmpfs: "/tmp:rw,noexec,nosuid,size=16m",
    compileMs: 0,
    runMs: 7000,
  },

  cpp: {
    image: "coderoom-cpp",
    file: "main.cpp",
    compile:
      "g++ -O2 -std=c++17 /app/main.cpp -o /tmp/main",
    run: "/tmp/main",
    memory: "512m",
    pids: "128",
    cpus: "1",
    tmpfs: "/tmp:rw,exec,nosuid,size=64m",
    compileMs: 15000,
    runMs: 5000,
  },

  java: {
    image: "eclipse-temurin:21-jdk-alpine",
    file: "Main.java",
    compile:
      "mkdir -p /tmp/out && javac -J-Xmx256m -J-XX:-UsePerfData -d /tmp/out /app/Main.java",
    run:
      "java -Xmx256m -Xss512k -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:-UsePerfData -cp /tmp/out Main",
    memory: "512m",
    pids: "256",
    cpus: "1",
    tmpfs: "/tmp:rw,noexec,nosuid,size=64m",
    compileMs: 20000,
    runMs: 7000,
  },
};

// ============================================
// Performance logging
// ============================================

function logDuration(
  stage: string,
  startedAt: number,
): void {
  // Use stderr so runner JSON on stdout stays clean.
  console.error(
    `[performance] ${stage}: ${Date.now() - startedAt}ms`,
  );
}

// ============================================
// Process execution
// ============================================

interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  spawnError?: string;
}

function runProcess(
  command: string,
  args: string[],
  stdin: string | undefined,
  timeoutMs: number,
  maxOutput = MAX_OUTPUT,
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let truncated = false;
    let settled = false;

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const append = (
      current: string,
      chunk: Buffer,
    ): string => {
      const value = chunk.toString("utf8");

      const remaining = Math.max(
        0,
        maxOutput - current.length,
      );

      if (value.length > remaining) {
        truncated = true;
        child.kill("SIGKILL");
      }

      return current + value.slice(0, remaining);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (!truncated) {
        stdout = append(stdout, chunk);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (!truncated) {
        stderr = append(stderr, chunk);
      }
    });

    child.stdin.on("error", () => {});

    if (stdin === undefined) {
      child.stdin.end();
    } else {
      child.stdin.end(stdin);
    }

    const finish = (
      exitCode: number | null,
      spawnError?: string,
    ) => {
      if (settled) return;

      settled = true;

      clearTimeout(timer);

      resolve({
        stdout,
        stderr,
        exitCode,
        timedOut,
        truncated,
        spawnError,
      });
    };

    child.on("error", (error) => {
      finish(
        null,
        `Could not start ${command}: ${error.message}`,
      );
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}

// ============================================
// Batch execution
// ============================================

/**
 * Executes one submission inside one isolated
 * Docker container.
 *
 * C++ and Java compile once per submission.
 * Every test case runs separately in that container.
 */

export async function runInSandboxBatch(
  data: Omit<JobData, "stdin"> & {
    inputs: string[];
  },
): Promise<RunResult[]> {
  const totalStartedAt = Date.now();

  // ------------------------------------------
  // Validate input
  // ------------------------------------------

  if (
    !["python", "cpp", "java"].includes(data.language)
  ) {
    throw new Error("Unsupported language");
  }

  const cfg = LANGS[data.language];

  if (
    !Array.isArray(data.inputs) ||
    data.inputs.length < 1 ||
    data.inputs.length > MAX_BATCH_TESTS
  ) {
    throw new Error(
      `A grading batch must contain 1-${MAX_BATCH_TESTS} test cases`,
    );
  }

  if (
    typeof data.code !== "string" ||
    Buffer.byteLength(data.code, "utf8") > MAX_INPUT_BYTES
  ) {
    throw new Error("Code exceeds size limit");
  }

  if (
    data.inputs.some(
      (input) =>
        typeof input !== "string" ||
        Buffer.byteLength(input, "utf8") > MAX_INPUT_BYTES,
    )
  ) {
    throw new Error("Test input exceeds size limit");
  }

  console.error(
    `[runner] Starting ${data.language} batch with ${data.inputs.length} tests`,
  );

  // ------------------------------------------
  // Create temporary source directory
  // ------------------------------------------

  const directoryStartedAt = Date.now();

  const dir = await mkdtemp(
    path.join(tmpdir(), "coderoom-"),
  );

  const name = `cr-${crypto.randomBytes(8).toString("hex")}`;

  try {
    await chmod(dir, 0o755);

    await writeFile(
      path.join(dir, cfg.file),
      data.code,
      { mode: 0o644 },
    );

    logDuration(
      "Temporary directory and source file",
      directoryStartedAt,
    );

    // ----------------------------------------
    // Create isolated Docker container
    // ----------------------------------------

    const createStartedAt = Date.now();

    const createArgs = [
      "run",
      "--detach",

      "--name",
      name,

      "--hostname",
      "sandbox",

      "--network",
      "none",

      "--memory",
      cfg.memory,

      "--memory-swap",
      cfg.memory,

      "--cpus",
      cfg.cpus,

      "--pids-limit",
      cfg.pids,

      "--ulimit",
      "nofile=256:256",

      "--ulimit",
      "core=0",

      "--read-only",

      "--tmpfs",
      cfg.tmpfs,

      "--cap-drop",
      "ALL",

      "--security-opt",
      "no-new-privileges",

      "--user",
      "65534:65534",

      "-e",
      "PYTHONDONTWRITEBYTECODE=1",

      "--mount",
      `type=bind,source=${dir},target=/app,readonly`,

      cfg.image,

      "sh",
      "-c",
      "while :; do sleep 3600; done",
    ];

    const created = await runProcess(
      "docker",
      createArgs,
      undefined,
      15000,
      4096,
    );

    logDuration(
      "Docker container creation",
      createStartedAt,
    );

    if (created.exitCode !== 0) {
      throw new Error(
        created.spawnError ??
          created.stderr ??
          "Could not create execution container",
      );
    }

    try {
      // --------------------------------------
      // Compile once per submission
      // --------------------------------------

      if (cfg.compile) {
        const compileStartedAt = Date.now();

        const compile = await runProcess(
          "docker",
          [
            "exec",
            name,
            "sh",
            "-c",
            cfg.compile,
          ],
          undefined,
          cfg.compileMs + 2000,
          MAX_OUTPUT,
        );

        logDuration(
          "Compilation",
          compileStartedAt,
        );

        if (
          compile.timedOut ||
          compile.exitCode !== 0 ||
          compile.truncated
        ) {
          console.error(
            `[runner] Compilation failed: ${
              compile.spawnError ?? compile.stderr
            }`,
          );

          const failed: RunResult = {
            stdout: "",
            stderr:
              compile.spawnError ?? compile.stderr,

            exitCode: compile.exitCode,

            timedOut: false,
            compileTimedOut: compile.timedOut,
            truncated: compile.truncated,

            compileError:
              !compile.timedOut &&
              compile.exitCode !== 0,

            memoryExceeded: false,

            timeMs:
              Date.now() - compileStartedAt,
          };

          return [failed];
        }
      }

      // --------------------------------------
      // Execute test cases separately
      // --------------------------------------

      const results: RunResult[] = [];

      for (
        let index = 0;
        index < data.inputs.length;
        index++
      ) {
        const input = data.inputs[index];

        const testStartedAt = Date.now();

        const seconds = Math.ceil(
          cfg.runMs / 1000,
        );

        const run = await runProcess(
          "docker",
          [
            "exec",
            "-i",
            name,
            "sh",
            "-c",
            `timeout -s KILL ${seconds}s sh -c '${cfg.run}'`,
          ],
          input,
          cfg.runMs + 2500,
          MAX_OUTPUT,
        );

        const timeMs =
          Date.now() - testStartedAt;

        const timedOut =
          run.timedOut ||
          run.exitCode === 124;

        const memoryExceeded =
          !timedOut &&
          !run.truncated &&
          (
            run.exitCode === 137 ||
            MEMORY_HINT.test(run.stderr)
          );

        const result: RunResult = {
          stdout: run.stdout,

          stderr:
            run.spawnError ?? run.stderr,

          exitCode: run.exitCode,

          timedOut,

          compileTimedOut: false,

          truncated: run.truncated,

          compileError: false,

          memoryExceeded,

          timeMs,
        };

        results.push(result);

        console.error(
          `[performance] Test ${index + 1}: ${timeMs}ms | exit=${run.exitCode} | timeout=${timedOut}`,
        );

        if (
          run.truncated ||
          timedOut
        ) {
          console.error(
            `[runner] Stopping batch after test ${index + 1}`,
          );

          break;
        }
      }

      // --------------------------------------
      // Batch summary
      // --------------------------------------

      const passed = results.filter(
        (result) =>
          result.exitCode === 0 &&
          !result.timedOut &&
          !result.compileError &&
          !result.memoryExceeded,
      ).length;

      console.error(
        `[runner] Batch completed: ${passed}/${results.length} passed`,
      );

      logDuration(
        "TOTAL local execution",
        totalStartedAt,
      );

      return results;
    } finally {
      // --------------------------------------
      // Remove Docker container
      // --------------------------------------

      const cleanupStartedAt = Date.now();

      const removed = await runProcess(
        "docker",
        ["rm", "-f", name],
        undefined,
        10000,
        4096,
      );

      logDuration(
        "Docker container cleanup",
        cleanupStartedAt,
      );

      if (removed.exitCode !== 0) {
        console.error(
          `[runner] Container cleanup warning: ${
            removed.stderr || removed.spawnError
          }`,
        );
      }
    }
  } finally {
    // ----------------------------------------
    // Remove temporary directory
    // ----------------------------------------

    const directoryCleanupStartedAt = Date.now();

    await rm(dir, {
      recursive: true,
      force: true,
    });

    logDuration(
      "Temporary directory cleanup",
      directoryCleanupStartedAt,
    );

    logDuration(
      "TOTAL local runner time",
      totalStartedAt,
    );
  }
}

// ============================================
// Single execution compatibility
// ============================================

export async function runInSandbox(
  data: JobData,
): Promise<RunResult> {
  const [result] = await runInSandboxBatch({
    language: data.language,
    code: data.code,
    userId: data.userId,
    roomSlug: data.roomSlug,
    inputs: [data.stdin],
  });

  if (!result) {
    throw new Error(
      "Sandbox returned no execution result",
    );
  }

  return result;
}
