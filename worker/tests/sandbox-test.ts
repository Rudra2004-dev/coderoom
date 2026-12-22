
import { Sandbox } from "railway";

async function main(): Promise<void> {
  console.log("Creating Railway sandbox...");

  const sandbox = await Sandbox.create({
    networkIsolation: "ISOLATED",
    idleTimeoutMinutes: 5,
  });

  try {
    console.log("Sandbox created:", sandbox.id);

    const docker = await sandbox.exec("docker info", {
      timeoutSec: 60,
    });

    if (docker.exitCode !== 0) {
      throw new Error(docker.stderr);
    }

    console.log("Docker is working");

    const result = await sandbox.exec(
      'docker run --rm --network none ' +
      '--memory 128m --cpus 0.5 --pids-limit 64 ' +
      '--read-only --cap-drop ALL ' +
      '--security-opt no-new-privileges ' +
      '--user 65534:65534 ' +
      'python:3.12-alpine python -c "print(2 + 3)"',
      { timeoutSec: 120 }
    );

    console.log("Output:", result.stdout);
    console.log("Errors:", result.stderr);
    console.log("Exit code:", result.exitCode);

    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error("Execution test failed");
    }

    console.log("Execution test passed!");
  } finally {
    console.log("Destroying sandbox...");
    await sandbox.destroy();
    console.log("Sandbox destroyed");
  }
}

main().catch((error: unknown) => {
  console.error("Sandbox test failed:", error);
  process.exitCode = 1;
});
