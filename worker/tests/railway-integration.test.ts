import assert from "node:assert/strict";
import { runInSandbox } from "../src/sandbox";
import type { Language } from "../src/sandbox";

const tests: {
  language: Language;
  code: string;
  stdin: string;
  expected: string;
}[] = [
  {
    language: "python",
    code: "print(2 + 3)",
    stdin: "",
    expected: "5",
  },
  {
    language: "cpp",
    code: `
#include <iostream>
using namespace std;

int main() {
    int a, b;
    cin >> a >> b;
    cout << a + b << endl;
    return 0;
}
`,
    stdin: "4 6\n",
    expected: "10",
  },
  {
    language: "java",
    code: `
import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        int a = sc.nextInt();
        int b = sc.nextInt();
        System.out.println(a + b);
    }
}
`,
    stdin: "4 6\n",
    expected: "10",
  },
];

async function main() {
  const requested = process.argv.slice(2);

  const selected = tests.filter(
    (test) =>
      requested.length === 0 ||
      requested.includes(test.language)
  );

  assert.ok(selected.length > 0, "No tests selected");

  for (const test of selected) {
    console.log(`Testing ${test.language}...`);

    const start = Date.now();

    const result = await runInSandbox({
      language: test.language,
      code: test.code,
      stdin: test.stdin,
      userId: "test-user",
      roomSlug: "test-room",
    });

    console.log("Result:", result);

    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), test.expected);
    assert.equal(result.timedOut, false);
    assert.equal(result.compileError, false);

    console.log(
      `${test.language}: PASS (${Date.now() - start} ms total)`
    );
  }

  console.log("All selected integration tests passed!");
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});