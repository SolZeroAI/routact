import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseJsonc } from "../../scripts/container-images.ts";

const read = (path: string) =>
  parseJsonc(readFileSync(fileURLToPath(new URL(path, import.meta.url).href), "utf8")) as {
    vars: { ACCESS_AUD: string };
    previews?: { vars: { ACCESS_AUD: string } };
  };

const audiences = (value: string) => value.split(",").map((aud) => aud.trim());

describe("/api/admin audiences", () => {
  // Previews run unreviewed code with the visitor's previews-app JWT in hand, so that JWT must
  // never open the production admin API (docs/cloudflare-access.md).
  test("the API never accepts the dashboard previews' Access app", () => {
    const api = audiences(read("../../wrangler.jsonc").vars.ACCESS_AUD);
    const previews = audiences(read("../../../web/wrangler.jsonc").previews!.vars.ACCESS_AUD);
    expect(api.length).toBeGreaterThan(0);

    for (const aud of previews) expect(api).not.toContain(aud);
  });
});
