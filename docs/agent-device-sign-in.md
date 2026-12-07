# Agent sign-in with a device code

A command-line client that wants to read a workspace or change its settings signs in as an agent, the same way MCP clients do, but with the OAuth device grant (RFC 8628) instead of a browser redirect. It works over SSH and on machines without a browser. The tokens are agent tokens: the person picks the workspaces, changes need "Allow changes" in Settings › Agents, every change is logged in Activity, and disconnecting there ends the sign-in. The machine token in `~/.kinhin-relay/machine.json` is never used for this.

All endpoints are on the API host (`https://api.relayrunner.dev`).

1. **Register once.** `POST /api/auth/oauth2/register` with JSON:

   ```json
   {
     "client_name": "Kinhin Relay CLI",
     "token_endpoint_auth_method": "none",
     "grant_types": ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
     "response_types": []
   }
   ```

   Keep the returned `client_id` and reuse it. Signing in again with the same `client_id` replaces its previous grant instead of adding a second agent.

2. **Ask for a code.** `POST /api/auth/device/code`, form-encoded: `client_id`, `scope=workspace:read offline_access`, and `resource=https://agents.relayrunner.app/mcp` (the agent API's audience). Show `user_code` and open `verification_uri_complete`, where the person picks workspaces and approves.

3. **Poll.** `POST /api/auth/oauth2/token`, form-encoded: `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id`. Wait `interval` seconds between polls; `authorization_pending` and `slow_down` mean keep waiting. Success returns `access_token` (15 minutes) and `refresh_token`.

4. **Call the API** with `Authorization: Bearer <access_token>`, plus `x-kinhin-relay-workspace: <id>` when the grant covers more than one workspace. Agent tokens reach the routes in `AGENT_ROUTES_BY_METHOD` (`apps/api/src/auth/agent-auth.ts`), for example `GET`, `PUT` and `DELETE /api/workspaces/:id/runner-order`.

5. **Refresh** with `grant_type=refresh_token`, `refresh_token`, `client_id` and the same `resource`. A refresh fails once the person disconnects the agent or leaves every workspace it covers: sign in again.

Store the tokens in their own file, readable only by the user, apart from `machine.json`.
