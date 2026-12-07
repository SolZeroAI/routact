import { generateCookie } from "hono/cookie";
import { parse } from "hono/utils/cookie";
import type { ResponseInit } from "./effect/request.ts";

// What the shared route handlers (src/routes) use in place of Hono's context helpers: redirects
// and cookies, on the answer's status and headers (ResponseInit) that the Effect API sends.

type CookieOptions = NonNullable<Parameters<typeof generateCookie>[2]>;

/** A 302 to `location`, carrying the headers (set-cookie) the handler set so far. */
export function redirect(response: ResponseInit, location: string) {
  const headers = new Headers(response.headers);

  headers.set("location", location);

  return new Response(null, { status: 302, headers });
}

/** The request's `name` cookie, like Hono's getCookie. */
export function readCookie(headers: Headers, name: string): string | undefined {
  const cookie = headers.get("cookie");

  return cookie ? parse(cookie, name)[name] : undefined;
}

/** Sets a cookie on the answer, like Hono's setCookie. */
export function writeCookie(
  response: ResponseInit,
  name: string,
  value: string,
  options?: CookieOptions,
) {
  response.headers.append("set-cookie", generateCookie(name, value, options));
}

/** Clears a cookie on the answer, like Hono's deleteCookie. */
export function clearCookie(response: ResponseInit, name: string, options?: CookieOptions) {
  writeCookie(response, name, "", { ...options, maxAge: 0 });
}

/** Passes on the cookies another response set (Better Auth's), like appending each set-cookie. */
export function passCookies(response: ResponseInit, from: Headers) {
  for (const cookie of from.getSetCookie()) response.headers.append("set-cookie", cookie);
}

/** Sets the answer's status and gives back `value`, for `c.json(value, status)`. */
export function withStatus<A>(response: ResponseInit, status: number, value: A) {
  response.status = status;

  return value;
}
