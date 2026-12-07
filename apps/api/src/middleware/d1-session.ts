import { generateCookie } from "hono/cookie";
import { readCookie } from "../web-response.ts";
import type { RequestInput } from "../effect/request.ts";
import type { RequestContext } from "../request-context.ts";
import { createDb } from "../db/index.ts";

// D1 read replication (https://developers.cloudflare.com/d1/best-practices/read-replication/).
// c.var.db reads through a D1 session, so reads can go to a nearby replica. The session's bookmark
// rides back in a cookie and the next request starts from it, so the dashboard always sees its own
// writes. Code that reads rows another request has just written (auth, the CLI's machine routes,
// Durable Objects, queues and crons) uses `createDb(env.DB)` on the primary instead.
export const BOOKMARK_COOKIE = "rr_d1_bookmark";

/**
 * Opens this request's D1 session for c.var.db. `bookmarkCookie` runs after the response is ready
 * and gives the bookmark's Set-Cookie, or undefined when the bookmark hasn't moved.
 */
export const d1Session = (c: Pick<RequestContext, "env">, input: RequestInput) => {
  const sent = readCookie(input.headers, BOOKMARK_COOKIE);
  const session = c.env.DB.withSession(sent ?? "first-unconstrained");

  const bookmarkCookie = () => {
    const bookmark = session.getBookmark();

    if (!bookmark || bookmark === sent) return undefined;

    return generateCookie(BOOKMARK_COOKIE, bookmark, {
      path: "/api",
      httpOnly: true,
      secure: input.url.protocol === "https:",
      sameSite: "Lax",
      maxAge: 60 * 60,
    });
  };

  return { db: createDb(session), bookmarkCookie };
};
