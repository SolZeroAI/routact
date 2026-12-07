import * as Cookies from "effect/http/Cookies";
import type { ResponseInit } from "./effect/request.ts";

// What the shared route handlers (src/routes) use for redirects and cookies, on the answer's
// status and headers (ResponseInit) that the Effect API sends.

export type CookieOptions = NonNullable<Cookies.Cookie["options"]>;

/** A Set-Cookie header value for `name`, with its value URI-encoded. */
export function cookieHeader(name: string, value: string, options?: CookieOptions) {
  return Cookies.serializeCookie(Cookies.makeCookieUnsafe(name, value, options));
}

/** A 302 to `location`, carrying the headers (set-cookie) the handler set so far. */
export function redirect(response: ResponseInit, location: string) {
  const headers = new Headers(response.headers);

  headers.set("location", location);

  return new Response(null, { status: 302, headers });
}

/** The request's `name` cookie, URI-decoded. */
export function readCookie(headers: Headers, name: string): string | undefined {
  return Cookies.parseHeader(headers.get("cookie") ?? "")[name];
}

/** Sets a cookie on the answer. */
export function writeCookie(
  response: ResponseInit,
  name: string,
  value: string,
  options?: CookieOptions,
) {
  response.headers.append("set-cookie", cookieHeader(name, value, options));
}

/** Clears a cookie on the answer. */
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
