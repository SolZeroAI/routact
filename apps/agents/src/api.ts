import { parseError } from "@kinhin-relay/errors";
import type { Env } from "./env.ts";

export type Api = <T>(
  path: string,
  query?: Record<string, string | number | undefined>,
) => Promise<T>;

/**
 * Api for one workspace: which of the token's workspaces the request reads. A body is sent as JSON,
 * by POST unless `method` says PUT. A DELETE has no body.
 */
type WorkspaceApiOptions = {
  query?: Record<string, string | number | undefined>;
  workspaceId?: string;
  body?: unknown;
  method?: "POST" | "PUT" | "DELETE";
};

export type WorkspaceApi = <T>(path: string, options?: WorkspaceApiOptions) => Promise<T>;

// apps/api/src/auth/agent-auth.ts: AGENT_WORKSPACE_HEADER.
const WORKSPACE_HEADER = "x-kinhin-relay-workspace";

/**
 * Calls kinhin-relay-api over the service binding as the agent, with its own access token, about
 * `workspaceId` when given: a GET, or a POST when there's a body, unless `method` says otherwise. The host is a placeholder: the
 * binding ignores it.
 */
export function apiClient(env: Env, token: string): WorkspaceApi {
  return async (
    path: string,
    { query = {}, workspaceId, body, method }: WorkspaceApiOptions = {},
  ) => {
    const url = new URL(`/api${path}`, "https://kinhin-relay-api");

    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = { authorization: `Bearer ${token}` };

    if (workspaceId) headers[WORKSPACE_HEADER] = workspaceId;
    const verb = method ?? (body === undefined ? undefined : "POST");

    const response = await env.API.fetch(url, {
      ...(verb && { method: verb }),
      ...(body === undefined
        ? { headers }
        : {
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });

    if (!response.ok) {
      throw parseError(await response.json().catch(() => null), response.status);
    }

    return response.json();
  };
}

/**
 * GET /api/me for an agent token, the parts this Worker uses: its grant and the workspaces it may
 * read, with whether it may change settings in each.
 */
export interface Me {
  user: { id: string };
  agent: { grantId: string; workspaces: Workspace[] };
}

export interface Workspace {
  id: string;
  name: string;
  canWrite: boolean;
}
