import { AppError } from "@kinhin-relay/errors";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { afterEach, describe, expect, test, vi } from "vitest";
import { answerAppErrors } from "./effect/request.ts";

async function answerFailing(error: unknown) {
  const request = HttpServerRequest.fromWeb(new Request("https://api.test/fail"));
  const failing = Effect.die(error).pipe(Effect.as(HttpServerResponse.empty()));

  const answer = answerAppErrors(failing).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
  );

  return HttpServerResponse.toWeb(await Effect.runPromise(answer));
}

afterEach(() => vi.restoreAllMocks());

describe("error responses", () => {
  test("an AppError keeps its code, status, details and retry time", async () => {
    const error = new AppError("RATE_LIMITED", { details: { limit: 10 }, retryAfter: 30 });
    const response = await answerFailing(error);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.json()).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests. Try again shortly.",
        details: { limit: 10 },
      },
    });
  });

  test("anything else is an INTERNAL_ERROR that keeps its message out of the response", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await answerFailing(new Error("D1 exploded"));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Something went wrong on our side." },
    });
    expect(String(log.mock.calls[0]![0])).toContain("D1 exploded");
  });
});
