# Cloudflare Access

Cloudflare Access keeps dashboard preview URLs and the operator admin views private, while agents get in with a service token instead of a browser login.

## What is protected

| Hostname                                                             | Access          | Why                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<alias>-kinhin-relay-app.relayrun.workers.dev` (dashboard previews) | Yes, whole host | Previews run unreviewed code against production data.                                                                                                                                                                                                                              |
| `<alias>-kinhin-relay-site.relayrun.workers.dev` (site previews)     | Yes, whole host | Previews run unreviewed code and receive the session cookie shared across `relayrun.workers.dev`.                                                                                                                                                                                  |
| `kinhin-relay-app.relayrun.workers.dev` (dashboard)                  | No              | Production workers.dev. `relay.kinhin.dev` is the live host.                                                                                                                                                                                                                       |
| `relay.kinhin.dev` (site, dashboard, API, MCP, webhooks)             | Only `/admin`   | Same Worker as above, fronting the others. `/admin` and `/api/admin` sit behind the `kinhin-relay-app admin views` app; the API also checks the Access JWT on `/api/admin/*` itself. GitHub posts webhooks to `/api/webhooks/*` and can't log in; the signature check protects it. |

The API, webhooks, agents and site Workers set `"workers_dev": false` and `"preview_urls": false`, so they have no hostnames under `relayrun.workers.dev`. Keep it that way: the session cookie is shared across `relayrun.workers.dev` (`SESSION_COOKIE_DOMAIN`), so every host there either runs reviewed production code or sits behind Access.

## Admin views

Paths under `/admin` and `/api/admin` on the dashboard Worker are for Kinhin Relay operators. Operators see an Admin section in the dashboard sidebar. Operators are users whose `role` column in the D1 `user` table is `operator`, which Better Auth puts on `session.user.role`. A change shows up within five minutes, the session cookie cache's lifetime. Grant the first operator with SQL, for example `wrangler d1 execute kinhin-relay --remote --command "update user set role = 'operator' where email = '...'"`. After that, operators grant and revoke each other on `/admin/users`. That list only decides who sees the links and who may use the D1 admin routes. Access decides who gets in. The old `/dev/*` paths redirect to `/admin/*`.

`packages/access` checks the `Cf-Access-Jwt-Assertion` JWT that Access adds to each request it lets through:

- If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is unset, the path returns 404.
- If the JWT is missing or invalid, the path returns 403 with a `reason`. This is what happens on the production `workers.dev` host, which has no Access app to add a JWT.
- If the JWT is valid, the request continues. `GET /admin/access` returns the caller's identity, either a person's email or a service token's Client ID.

The Worker checks the JWT in addition to the Access edge check. If the Access app is removed or misconfigured, these paths stay closed.

To add an admin view, put its page under `/admin/` (`apps/web/src/routes/_authed/_workspace/admin.*.tsx`, plus a link in `adminNav`) and its data under `/api/admin/`. The API Worker's own `workers.dev` URL is public. `apps/api/src/app.ts` runs `requireAccess` (which calls `gateAdmin`) on all of `/api/admin/*`, so a new admin router there is gated without doing anything. It must not trust a header set by the dashboard Worker. Add `requireUser` and `requireOperator` to routes that touch D1 data.

## Users and workspaces

`/admin/users` lists everyone who has signed in, with a Role control (User or Operator). `/admin/workspaces` lists every workspace with its members, their workspace roles and its connected GitHub accounts. Their routes need an operator session as well as Access, so the agents' service token alone can't read or change them:

| Route                              | What it does                                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/users`             | Every user, newest first, with `role` and how many workspaces they belong to.                                                                                           |
| `PATCH /api/admin/users/:id`       | Sets `{ "role": "operator" }` or `{ "role": null }`. Operators can't demote themselves. Logged.                                                                         |
| `GET /api/admin/workspaces`        | Every workspace, newest first, with its members and their roles, and its GitHub accounts.                                                                               |
| `DELETE /api/admin/workspaces/:id` | Deletes a workspace. Body `{ "uninstallGitHubApp": true }` also uninstalls the App from its GitHub accounts. Logged.                                                    |
| `DELETE /api/admin/users/:id`      | Deletes a user and the workspaces where they're the only member. Same body. `409` with the list when they share a workspace. Operators can't delete themselves. Logged. |

### Deleting test accounts

The two deletes exist to repeat new-user sign-up and onboarding tests. They aren't a user-facing feature. Both pages have a Delete button that asks you to type the workspace slug or the user's email.

A workspace delete disconnects its machines, wipes the Router and MachineLink Durable Objects that nothing would call again, takes Kinhin Relay's routing label off adopted GitHub runners, clears other members' active workspace, and deletes the row. Foreign keys remove its members, invites, machines, activity and route decisions. Without the uninstall box, its GitHub installations stay as unclaimed connections with their repos and job history, which a workspace can claim again. With it, the App is uninstalled on GitHub and those rows go too, so the next sign-up sees GitHub's first-install screen.

A user delete also removes their sessions, GitHub sign-in and device codes, so a CLI signed in as them (for example with `KINHIN_RELAY_HOME=~/.kinhin-relay-test`) stops authenticating. GitHub still remembers that the user authorized the App. To see GitHub's consent screen again, revoke it under GitHub Settings, Applications, Authorized GitHub Apps.

## Runner prices

`/admin/prices` lists each provider rate's prices by the day they took effect: the base list in code (`packages/providers/src/prices.ts`) and the rows operators add here (D1 `provider_price`). Jobs are priced at the rate on the day they ran, so a price change is a new row from its own day, never an edit. A new row applies to reports within a minute. To correct a mistake, remove the row and add it again. Operator session and Access, as above:

| Route                                | What it does                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `GET /api/admin/prices`              | Every rate, with today's price and its rows, oldest first.                                                         |
| `POST /api/admin/prices`             | Adds `{ "provider", "rate", "usd", "from", "source" }`. `usd` is per vCPU or per runner, as the rate says. Logged. |
| `DELETE /api/admin/prices/:id`       | Removes a row operators added. Logged.                                                                             |
| `POST /api/admin/prices/:id/approve` | Adds a found price as a row, from the day it was found. Logged.                                                    |
| `POST /api/admin/prices/:id/dismiss` | Turns a found price down. The check won't raise the same price again. Logged.                                      |
| `POST /api/admin/prices/check`       | Runs the price check now.                                                                                          |

Once a day (06:30 UTC, its own cron in `wrangler.jsonc`) the API reads each provider's price page, listed with its parser in `packages/providers/src/price-sources.ts`. A price that differs from the one jobs are priced at is saved to D1 `price_finding`, which prices nothing until an operator approves it on `/admin/prices`. The check emails `OPERATOR_ALERT_EMAIL`, and any operator who turned on Price changes in Account settings, when it finds a change or when a page stops reading (a parser throws rather than guess when a page changes shape). Each page's last check and error are in D1 `price_check`.

## Webhook dead letters

`/admin/webhooks` is the first admin view. It lists GitHub webhook deliveries that failed every retry and reached `kinhin-relay-github-webhooks-dlq`, with Replay and Discard buttons and a bulk replay by event or repository. The API's DLQ consumer archives each one to the R2 bucket `kinhin-relay-webhook-dead-letters` as `YYYY/MM/DD/<delivery-id>.json`, and acks only after that write succeeds. A lifecycle rule deletes objects after 30 days. The archive is in R2, not D1, because D1 failing is the likeliest reason a delivery dead-letters.

Agents can call these routes on `relay.kinhin.dev` with the service token. The API accepts only the admin views app's JWT, so `/api/admin/*` answers 403 through a preview host, where unreviewed code runs:

| Route                                              | What it does                                                                                                     |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/webhooks/dead-letters`             | Newest first. `?cursor=` takes the `nextCursor` of the last page; `?event=` and `?repository=` filter.           |
| `POST /api/admin/webhooks/dead-letters/:id/replay` | Sends the original message, with its delivery ID, back to the main queue, then deletes the dead letter.          |
| `POST /api/admin/webhooks/dead-letters/replay`     | Bulk replay of up to 100 dead letters matching a JSON body of `{ "event", "repository" }`. A filter is required. |
| `DELETE /api/admin/webhooks/dead-letters/:id`      | Discards one.                                                                                                    |

Replaying acts on production. Fix the cause first, then replay what failed. An hourly cron logs `webhook dead letters rising` when `DEAD_LETTER_ALERT_THRESHOLD` (10) or more land in an hour, and posts to `DEAD_LETTER_ALERT_WEBHOOK_URL` if that secret is set.

Every 15 minutes the API also posts operator pings to `OPERATOR_SLACK_WEBHOOK_URL` (a Slack incoming webhook, a Worker secret set with `cf workers secrets update`): new signups, App installs, a workspace's first machine, its first run routed to a machine, someone's first use of the Mac app (once per person, from `mac_app_first_use`), and runs that couldn't be routed (one ping per workspace per window). Workspaces an operator is a member of or installed, and operators' own signups, are left out (`apps/api/src/operator/operator-pings.ts`). Test accounts that aren't operators (like `ajwhitetest`) are left out by GitHub user id in `OPERATOR_PINGS_IGNORE_GITHUB_IDS` (wrangler.jsonc vars).

## Account setup

All of this is already set up in the Kinhin Relay Zero Trust organization (team domain `kinhin-relay.cloudflareaccess.com`). Look in Zero Trust > Access to find each item.

- **Application** `kinhin-relay-app previews`: self-hosted, with the destinations `*-kinhin-relay-app.relayrun.workers.dev` and `*-kinhin-relay-site.relayrun.workers.dev` and 24-hour sessions. Its AUD tag is in `previews.vars.ACCESS_AUD` in `apps/web/wrangler.jsonc`.
- **Application** `kinhin-relay-app admin views`: self-hosted, with the destinations `relay.kinhin.dev/admin` and `relay.kinhin.dev/api/admin`, 24-hour sessions, and the same login methods and policies. Its AUD is the second entry of `vars.ACCESS_AUD` in `apps/web/wrangler.jsonc`, and the only entry in `apps/api/wrangler.jsonc`.
- **Login methods**: GitHub (the `Kinhin Relay Cloudflare` OAuth app in the kinhin-relay org), Cloudflare login (limited to members of the Kinhin Relay account), and One-time PIN.
- **Policy** `Kinhin Relay team` (Allow): members of the `kinhin-relay` GitHub org, plus the team's email addresses as a fallback. Adding someone to the GitHub org gives them access.
- **Policy** `Kinhin Relay agents` (Service Auth): the `kinhin-relay-agents` service token. The token expires after one year.

To rebuild the setup, create the application with the same domain and attach both policies, then copy the new AUD into `wrangler.jsonc`. Copy the admin views AUD (never the previews one) into `vars.ACCESS_AUD` in `apps/api/wrangler.jsonc`, which checks the JWT on `/api/admin/*`. Deploy `api`, `webhooks`, `agents`, `site` and `web` so that the `preview_urls` settings apply.

## Agent access

Store the token where agents read their environment, and never in the repository:

```sh
CF_ACCESS_CLIENT_ID=...
CF_ACCESS_CLIENT_SECRET=...
```

Send both headers with every request:

```sh
curl -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
     -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
     https://relay.kinhin.dev/admin/access
```

For a browser, such as Playwright, set the headers as `extraHTTPHeaders` on the context. Access then sets a `CF_Authorization` cookie for the host.

To rotate the token, create a new one, add it to the Service Auth policy, update the agents, and then revoke the old token.

## Custom domains

The dashboard Worker serves `relay.kinhin.dev` and fronts every other Worker on it. `kinhin-relay-app admin views` covers its admin paths. For each new host, add a destination to that app, or add a self-hosted Access application for the paths `<host>/admin` and `<host>/api/admin`, with the same two policies. Add any new AUD to the top-level `vars.ACCESS_AUD` in both `apps/web/wrangler.jsonc` and `apps/api/wrangler.jsonc`, separated by a comma from the AUDs already there. Admin views then work in production for allowed people and agents.
