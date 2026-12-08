# MCP Registry listing

The MCP server in `apps/agents` is listed in the [official MCP Registry](https://registry.modelcontextprotocol.io) as `dev.kinhin.relay/mcp`. MCP clients and directories that read the registry find it there.

- `apps/agents/server.json` is the listing. Its name, title, description, version and icon match the server card (`apps/agents/src/server-card.ts`), and a test fails if they drift.
- `.github/workflows/mcp-registry.yml` publishes it when a change to `server.json` merges to main. Run it by hand from the Actions tab to retry.
- The registry checks that we own the `dev.kinhin.relay` namespace with the Ed25519 public key in `apps/site/public/.well-known/mcp-registry-auth`, served at https://relay.kinhin.dev/.well-known/mcp-registry-auth. The workflow signs in with the matching private key from the `MCP_REGISTRY_PRIVATE_KEY_PEM` repository secret.

## Publish a new version

The registry keeps each version once, so a change to the listing needs a new version. Bump `SERVER_VERSION` in `server-card.ts` and `version` in `server.json` together, then merge.

## Set up or rotate the key

On a Mac, use OpenSSL 3 (`brew install openssl@3`), since the system LibreSSL can't make Ed25519 keys.

```sh
OPENSSL="$(brew --prefix openssl@3)/bin/openssl"
"$OPENSSL" genpkey -algorithm Ed25519 -out mcp-registry.pem
gh secret set MCP_REGISTRY_PRIVATE_KEY_PEM --repo RabinApps/kinhin-relay < mcp-registry.pem
echo "v=MCPv1; k=ed25519; p=$("$OPENSSL" pkey -in mcp-registry.pem -pubout -outform DER | tail -c 32 | base64)"
```

Put the last line in `apps/site/public/.well-known/mcp-registry-auth`, merge, then delete `mcp-registry.pem`. The workflow waits for the site to serve the new key before it signs in.
