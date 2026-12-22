import { runQueue, queueEvents } from "./queue";

const JOB_TIMEOUT_MS = 5 * 60 * 1000;
const GRADING_TIMEOUT_MS = 15 * 60 * 1000;

export interface SandboxResult {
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

export type Verdict =
  | "passed"
  | "wrong_answer"
  | "runtime_error"
  | "time_limit"
  | "memory_limit"
  | "output_limit"
  | "compile_error"
  | "not_run";

export interface TestInput {
  input: string;
  expectedOutput: string;
  isHidden: boolean;
}

export interface TestOutcome {
  index: number;
  hidden: boolean;
  verdict: Verdict;
  timeMs: number;
  input?: string;
  expected?: string;
  actual?: string;
  stderr?: string;
}

export interface GradeResult {
  passedCount: number;
  totalCount: number;
  compileError: string | null;
  tests: TestOutcome[];
}

interface SubmissionData {
  language: string;
  code: string;
  userId: string;
  roomSlug: string;
}

const clip = (s: string, max: number) =>
  s.length > max ? s.slice(0, max) + "…" : s;

export const normalize = (s: string) =>
  s
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trimEnd();

function verdictOf(
  result: SandboxResult,
  expected: string
): Verdict {
  if (
    result.compileError ||
    result.compileTimedOut
  ) {
    return "compile_error";
  }

  if (result.timedOut) {
    return "time_limit";
  }

  if (result.memoryExceeded) {
    return "memory_limit";
  }

  if (result.truncated) {
    return "output_limit";
  }

  if (result.exitCode !== 0) {
    return "runtime_error";
  }

  return normalize(result.stdout) ===
    normalize(expected)
    ? "passed"
    : "wrong_answer";
}

function outcome(
  index: number,
  test: TestInput,
  result: SandboxResult | null,
  verdict: Verdict
): TestOutcome {
  const base = {
    index,
    hidden: test.isHidden,
    verdict,
    timeMs: result?.timeMs ?? 0,
  };

  // Never expose hidden test case contents
  if (test.isHidden) {
    return base;
  }

  return {
    ...base,
    input: test.input,
    expected: test.expectedOutput,
    actual: clip(result?.stdout ?? "", 2000),
    stderr: clip(result?.stderr ?? "", 1000),
  };
}

export async function gradeSubmission(
  base: SubmissionData,
  tests: TestInput[],
  gradingJobId?: string,
  onProgress?: (
    completed: number,
    total: number
  ) => Promise<void>
): Promise<GradeResult> {
  if (tests.length === 0) {
    throw new Error("No test cases available");
  }

  await queueEvents.waitUntilReady();

  const deadline = Date.now() + GRADING_TIMEOUT_MS;

  const run = async (
    test: TestInput,
    index: number
  ): Promise<SandboxResult> => {
    if (Date.now() >= deadline) {
      throw new Error("Grading deadline exceeded");
    }

    const job = await runQueue.add(
      "run",
      {
        ...base,
        stdin: test.input,
        kind: "grade",
      },
      {
        ...(gradingJobId
          ? {
              jobId: `grade-${gradingJobId}-${index}`,
            }
          : {}),
        removeOnComplete: {
          age: 3600,
          count: 1000,
        },
        removeOnFail: {
          age: 3600,
          count: 1000,
        },
      }
    );

    try {
      const remaining = deadline - Date.now();

      if (remaining <= 0) {
        throw new Error("Grading deadline exceeded");
      }

      return (await job.waitUntilFinished(
        queueEvents,
        Math.min(JOB_TIMEOUT_MS, remaining)
      )) as SandboxResult;
    } catch (err) {
      // Remove the job if execution has not started
      try {
        const state = await job.getState();

        if (
          state === "waiting" ||
          state === "delayed" ||
          state === "prioritized"
        ) {
          await job.remove();
        }
      } catch {
        console.warn(
          `[grading] Could not remove job ${job.id}`
        );
      }

      throw err;
    }
  };

  const results: (SandboxResult | null)[] =
    tests.map(() => null);

  // Execute the first test separately
  const first = await run(tests[0], 0);

  results[0] = first;

  const compileFailed =
    first.compileError || first.compileTimedOut;

  await onProgress?.(1, tests.length);

  // Avoid remaining executions when compilation fails
  if (!compileFailed) {
    for (let i = 1; i < tests.length; i++) {
      results[i] = await run(tests[i], i);

      await onProgress?.(
        i + 1,
        tests.length
      );
    }
  }

  const outcomes = tests.map((test, index) => {
    const result = results[index];

    return outcome(
      index,
      test,
      result,
      result
        ? verdictOf(
            result,
            test.expectedOutput
          )
        : "not_run"
    );
  });

  return {
    passedCount: outcomes.filter(
      (item) => item.verdict === "passed"
    ).length,

    totalCount: tests.length,

    compileError: compileFailed
      ? first.compileTimedOut
        ? "Compilation timed out"
        : tests[0].isHidden
          ? "Compilation failed"
          : clip(first.stderr, 4000)
      : null,

    tests: outcomes,
  };
}