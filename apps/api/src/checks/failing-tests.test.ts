import { describe, expect, test } from "vitest";
import {
  COMMENT_MARKER,
  failedTests,
  failingTestsComment,
  fixedTests,
  testFromAnnotation,
  testsFromLog,
  type WorkflowFailures,
} from "./failing-tests.ts";

describe("testFromAnnotation", () => {
  test("takes a test reporter's title on a test file", () => {
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: "test/ban.spec.ts",
        title: "test/ban.spec.ts > gate > refuses a guest",
        message: "AssertionError",
      }),
    ).toBe("test/ban.spec.ts > gate > refuses a guest");
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: "src/a.test.ts",
        title: "a › works",
      }),
    ).toBe("src/a.test.ts > a › works");
  });

  test("ignores annotations that aren't about a test", () => {
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: ".github",
        message: "Process completed with exit code 1.",
      }),
    ).toBeNull();
    expect(
      testFromAnnotation({
        annotation_level: "failure",
        path: "src/a.ts",
        title: "no-unused-vars",
      }),
    ).toBeNull();
    expect(
      testFromAnnotation({ annotation_level: "warning", path: "src/a.test.ts", title: "slow" }),
    ).toBeNull();
  });
});

describe("testsFromLog", () => {
  test("reads each runner's way of naming a failed test", () => {
    const log = [
      "2026-12-04T10:00:00.0000000Z  FAIL  |unit| test/a.spec.ts > suite > case one",
      "\u001b[31m FAIL \u001b[39m src/b.test.ts (2.1 s)",
      "  ● Thing › does it",
      "FAILED tests/test_c.py::test_case - AssertionError: 1 != 2",
      "--- FAIL: TestRoute (0.02s)",
      "test router::picks_first ... FAILED",
      "rspec ./spec/d_spec.rb:12 # Thing does it",
      "test router::passes ... ok",
      "  ✓ passes",
    ].join("\n");

    expect(testsFromLog(log)).toEqual([
      "test/a.spec.ts > suite > case one",
      "src/b.test.ts › Thing › does it",
      "tests/test_c.py::test_case",
      "TestRoute",
      "router::picks_first",
      "./spec/d_spec.rb:12 # Thing does it",
    ]);
  });
});

describe("testsFromLog for go test", () => {
  test("names a test with the file its messages point at, after or before its FAIL line", () => {
    const plain = [
      "--- FAIL: TestAdds (0.00s)",
      "    math_test.go:7: want 2",
      "--- FAIL: TestQuiet (0.00s)",
      "FAIL",
    ];

    const verbose = [
      "=== RUN   TestSubtracts",
      "    math_test.go:13: want 1",
      "--- FAIL: TestSubtracts (0.00s)",
      "=== RUN   TestSilent",
      "--- FAIL: TestSilent (0.00s)",
    ];

    expect(testsFromLog([...plain, ...verbose].join("\n"))).toEqual([
      "math_test.go > TestAdds",
      "TestQuiet",
      "math_test.go > TestSubtracts",
      "TestSilent",
    ]);
  });
});

describe("failedTests", () => {
  test("prefers annotations, reads the log only without them, and lists each once", async () => {
    const annotation = {
      annotation_level: "failure",
      path: "test/a.spec.ts",
      title: "test/a.spec.ts > x",
    };

    let logReads = 0;

    const readLog = (text: string | null) => async () => {
      logReads += 1;

      return text;
    };

    expect(
      await failedTests([annotation, annotation], readLog("--- FAIL: TestOther (0s)")),
    ).toEqual(["test/a.spec.ts > x"]);
    expect(logReads).toBe(0);
    expect(
      await failedTests([], readLog("--- FAIL: TestOther (0s)\n--- FAIL: TestOther (0s)")),
    ).toEqual(["TestOther"]);
    expect(await failedTests([], readLog(null))).toEqual([]);
  });
});

const test1 = {
  name: "a > one",
  job: "Unit",
  url: "https://github.com/acme/app/actions/runs/1/job/10",
};

const test2 = {
  name: "a > two",
  job: "Unit",
  url: "https://github.com/acme/app/actions/runs/1/job/10",
};

describe("fixedTests", () => {
  test("counts tests that stopped failing as fixed, until they fail again", () => {
    expect(fixedTests(null, [test1, test2])).toEqual([]);

    const second = {
      failing: [test2],
      fixed: fixedTests({ failing: [test1, test2], fixed: [] }, [test2]),
    };

    expect(second.fixed).toEqual(["a > one"]);
    expect(fixedTests(second, [test1])).toEqual(["a > two"]);
  });
});

function workflow(overrides: Partial<WorkflowFailures>): WorkflowFailures {
  return {
    workflow: "1",
    headSha: "aaaaaaa1111",
    runId: 1,
    runAttempt: 1,
    failing: [],
    fixed: [],
    ...overrides,
  };
}

describe("failingTestsComment", () => {
  test("lists failing tests with their logs and notes ones from an older commit", () => {
    const body = failingTestsComment([
      workflow({ failing: [test1] }),
      workflow({ workflow: "2", headSha: "bbbbbbb2222", runId: 2, failing: [test2] }),
    ])!;

    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain("**2 failing tests** as of bbbbbbb");
    expect(body).toContain(`| \`a > one\` | [Unit](${test1.url}) (aaaaaaa) |`);
    expect(body).toContain(`| \`a > two\` | [Unit](${test2.url}) |`);
  });

  test("says when everything passes and strikes through what was fixed", () => {
    const body = failingTestsComment([workflow({ fixed: ["a > one"] })])!;
    expect(body).toContain("**All tests pass** as of aaaaaaa.");
    expect(body).toContain("| Fixed test |\n| --- |\n| ~~`a > one`~~ |");
  });

  test("has nothing to say before anything failed", () => {
    expect(failingTestsComment([workflow({})])).toBeNull();
  });
});
