
import { Sandbox } from "railway";

async function main(): Promise<void> {
  const sandbox = await Sandbox.create({
    networkIsolation: "ISOLATED",
    idleTimeoutMinutes: 5,
  });

  try {
    console.log("Sandbox created:", sandbox.id);

    async function exec(command: string) {
      const result = await sandbox.exec(command, {
        timeoutSec: 180,
        maxOutputBytes: 65536,
      });

      if (result.exitCode !== 0 || result.timedOut) {
        throw new Error(result.stderr || "Command failed");
      }

      return result.stdout.trim();
    }

    // Upload trusted test programs
    await sandbox.files.write(
      "/tmp/cr-test/main.py",
      "print(int(input()) * 2)\n"
    );

    await sandbox.files.write(
      "/tmp/cr-test/main.cpp",
      `#include <iostream>
int main() {
    int n;
    std::cin >> n;
    std::cout << n * 2;
    return 0;
}`
    );

    await sandbox.files.write(
      "/tmp/cr-test/Main.java",
      `import java.util.Scanner;
public class Main {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        System.out.println(sc.nextInt() * 2);
    }
}`
    );

    await sandbox.files.write(
      "/tmp/cr-input.txt",
      "5\n"
    );

    // Prepare CodeRoom's C++ image
    await sandbox.files.write(
      "/tmp/cr-build/Dockerfile",
      `FROM alpine:3.20
RUN apk add --no-cache g++ musl-dev
USER 65534:65534
`
    );

    console.log("Preparing Docker images...");

    await exec("docker pull python:3.12-alpine");
    await exec("docker pull eclipse-temurin:21-jdk-alpine");
    await exec("docker build -t coderoom-cpp /tmp/cr-build");

    const flags = [
      "--rm",
      "-i",
      "--network none",
      "--memory 512m",
      "--memory-swap 512m",
      "--cpus 1",
      "--pids-limit 256",
      "--read-only",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--user 65534:65534",
      "--tmpfs /tmp:rw,exec,nosuid,size=64m",
      "-v /tmp/cr-test:/app:ro",
    ].join(" ");

    const tests = [
      {
        language: "Python",
        command:
          "python:3.12-alpine python /app/main.py",
      },
      {
        language: "C++",
        command:
          "coderoom-cpp sh -c " +
          "'g++ -std=c++17 /app/main.cpp -o /tmp/main && /tmp/main'",
      },
      {
        language: "Java",
        command:
          "eclipse-temurin:21-jdk-alpine sh -c " +
          "'javac -J-Xmx256m -d /tmp /app/Main.java && java -Xmx256m -cp /tmp Main'",
      },
    ];

    for (const test of tests) {
      console.log(`Testing ${test.language}...`);

      const output = await exec(
        `docker run ${flags} ${test.command} < /tmp/cr-input.txt`
      );

      if (output !== "10") {
        throw new Error(
          `${test.language}: unexpected output ${output}`
        );
      }

      console.log(`${test.language}: PASS (${output})`);
    }

    console.log("All language tests passed!");
  } finally {
    console.log("Destroying sandbox...");
    await sandbox.destroy();
    console.log("Sandbox destroyed");
  }
}

main().catch((error: unknown) => {
  console.error("Test failed:", error);
  process.exitCode = 1;
});
