import { HttpServerResponse } from "effect/http";
import { expect, test } from "vitest";
import { fromWebResponse } from "./request.ts";

test("a 101 goes back as the same Response, so the WebSocket it carries survives", () => {
  // Node can't build a 101 Response; workerd's carries the client end of the WebSocket.
  const upgraded = new Response(null);
  Object.defineProperty(upgraded, "status", { value: 101 });

  expect(HttpServerResponse.toWeb(fromWebResponse(upgraded))).toBe(upgraded);
});

test("other Responses keep their status, headers and body", async () => {
  const redirect = new Response("moved", { status: 302, headers: { location: "/login" } });
  const answered = HttpServerResponse.toWeb(fromWebResponse(redirect));

  expect(answered.status).toBe(302);
  expect(answered.headers.get("location")).toBe("/login");
  expect(await answered.text()).toBe("moved");
});
