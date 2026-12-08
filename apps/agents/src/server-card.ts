/**
 * The MCP Server Card for this server (the MCP Server Cards extension, SEP-2127): who it is and
 * where to connect, for clients that look before they connect. This Worker serves it at
 * /mcp/server-card, the location MCP reserves for it. The site lists it in
 * https://relay.kinhin.dev/.well-known/ai-catalog.json and redirects the older well-known card paths
 * here. It names no tools: clients list those
 * after signing in.
 */
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/server";

/**
 * Also the version the server reports when a client connects (index.ts) and the version in
 * server.json. Bump both together: merging a server.json change publishes it to the MCP Registry.
 */
export const SERVER_VERSION = "0.1.0";

export const SERVER_CARD_TYPE = "application/mcp-server-card+json";

/**
 * The name in the MCP Registry. Its reverse-DNS prefix is relay.kinhin.dev, which proves ownership
 * with /.well-known/mcp-registry-auth on the site (apps/agents/server.json).
 */
export const SERVER_NAME = "dev.kinhin.relay/mcp";

export const serverCard = (mcpUrl: string) => ({
  $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
  name: SERVER_NAME,
  version: SERVER_VERSION,
  title: "Kinhin Relay",
  description:
    "Read and change your Kinhin Relay workspace: runners, workflow runs, routing and CI usage.",
  websiteUrl: "https://relay.kinhin.dev/docs/reference/mcp",
  repository: {
    url: "https://github.com/RabinApps/kinhin-relay",
    source: "github",
    subfolder: "apps/agents",
  },
  icons: [{ src: "https://relay.kinhin.dev/favicon.png", mimeType: "image/png", sizes: ["64x64"] }],
  remotes: [
    {
      type: "streamable-http",
      url: mcpUrl,
      // The SDK's list holds the 2025-era revisions; index.ts serves 2026-07-28 next to them.
      supportedProtocolVersions: ["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS],
    },
  ],
});
