import { Worker } from "bullmq";

import type {Prisma,PrismaClient,} from "@prisma/client";

import {connection,} from "./queue";

import type {GradeJobData,GradeJobResult,} from "./queue";

import {gradeSubmission,} from "./grading";

import type {GradeResult,} from "./grading";

export function startGradingWorker(
  prisma: Pick<PrismaClient, "submission">
) {
  const worker = new Worker<
    GradeJobData,
    GradeJobResult
  >(
    "grade-submissions",

    async (job) => {
      const submissionId = job.id;

      if (!submissionId) {
        throw new Error("Missing grading job ID");
      }

      console.log(
        `[grading ${submissionId}] Started`
      );

      // Recover an already saved result after a restart
      const existing =
        await prisma.submission.findUnique({
          where: {
            id: submissionId,
          },
        });

      if (existing) {
        if (
          existing.roomId !== job.data.roomId ||
          existing.userId !== job.data.userId
        ) {
          throw new Error(
            "Submission ownership mismatch"
          );
        }

        return {
          ...(existing.results as unknown as GradeResult),
          submissionId,
        };
      }

      const {
        roomId,
        roomSlug,
        userId,
        language,
        code,
        tests,
      } = job.data;

      // Coordinate execution jobs
      const result = await gradeSubmission(
        {
          language,
          code,
          userId,
          roomSlug,
        },
        tests,
        submissionId,
        async (completed, total) => {
          await job.updateProgress(
            Math.round(
              (completed / total) * 100
            )
          );
        }
      );

      // Idempotent persistence prevents duplicate submissions
      const saved = await prisma.submission.upsert({
        where: {
          id: submissionId,
        },

        update: {},

        create: {
          id: submissionId,
          roomId,
          userId,
          language,
          code,
          results:
            result as unknown as Prisma.InputJsonValue,
          passedCount: result.passedCount,
          totalCount: result.totalCount,
        },
      });

      await job.updateProgress(100);

      console.log(
        `[grading ${submissionId}] Completed`
      );

      return {
        ...(saved.results as unknown as GradeResult),
        submissionId: saved.id,
      };
    },

    {
      connection: {
        ...connection,
        maxRetriesPerRequest: null,
      },

      // One submission coordinator at a time
      concurrency: 1,
    }
  );

  worker.on("ready", () => {
    console.log("Grading worker ready");
  });

  worker.on("failed", (job) => {
    console.error(
      `[grading ${job?.id}] Failed`
    );
  });

  worker.on("error", (err) => {
    console.error(
      "Grading worker error:",
      err.message
    );
  });

  return worker;
}