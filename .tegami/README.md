# Tegami

Pending releases of the `kinhin-relay` npm package (the CLI in `apps/cli`) and of
`@kinhin-relay/mac`, the Mac app in `apps/mac`, which has its own version. Release tooling is
[Tegami](https://github.com/fuma-nama/tegami), configured in `scripts/tegami.mts`.

## Adding an entry

A PR that changes what the CLI does for people who install it adds a file here:

```sh
nub run tegami
```

Or write `.tegami/<slug>.md` by hand:

```md
---
packages:
  "npm:kinhin-relay": minor
---

## Changes

What changed, written for someone who runs the CLI.
```

A PR that changes the Mac app names `"npm:@kinhin-relay/mac"` instead (or as well), written for
someone who uses the app. The text needs a heading over it, or Tegami skips the entry.

Use `patch` for fixes, `minor` for new features and `major` for breaking changes. The CLI and
the Mac app are the only packages an entry may name. The API, web app and other workspace
packages are private and deploy as Workers, so they never get an entry. `nub run tegami:lint`
(run in CI) rejects anything else.

## Release flow

1. Merge PRs with entries to `master`.
2. The **Release** workflow (`.github/workflows/publish-npm.yml`) runs `tegami version`, which
   opens or updates the `tegami/version-packages` PR. It bumps `apps/cli/package.json` and writes
   `apps/cli/CHANGELOG.md`, and does the same for the Mac app when it has entries.
3. Merging that PR publishes `kinhin-relay` to npm with trusted publishing (no npm token), then
   tags `v<version>` and creates a GitHub release.
4. When the version PR bumped the Mac app, release it by hand: the workflow can't, because it has
   to be signed and notarized. On a Mac whose keychain holds the release credentials (see
   [apps/mac/README.md](../apps/mac/README.md#release)), run `nub run release:mac`. It makes the
   `mac-v<version>` GitHub release, bumps the Homebrew cask and opens a PR with the new appcast.
5. Merge the appcast PR. Installed apps offer the update once the site deploys.

Don't edit the `version` in `apps/cli/package.json` or `apps/mac/package.json` by hand; Tegami
owns them.
