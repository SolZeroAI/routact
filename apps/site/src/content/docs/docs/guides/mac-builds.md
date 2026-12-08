---
title: Run macOS and iOS builds for GitHub Actions on your own Mac
description: macOS minutes on GitHub Actions cost about ten times Linux minutes. Run Xcode and iOS builds on a Mac you own, and on a hosted Mac when yours is busy or asleep.
sidebar:
  label: macOS builds
head:
  - tag: title
    content: "Run macOS and iOS builds on your own Mac | Kinhin Relay"
---

macOS minutes on GitHub cost about ten times Linux minutes, so iOS and Mac builds are often most of a CI bill. A Mac mini or the MacBook you already use can run the same jobs for free.

## 1. Connect the Mac

On the Mac:

```sh
npx kinhin-relay connect --macos
```

`--macos` matters on a Mac with Apple silicon, which otherwise runs its jobs in Linux VMs. With it, macOS jobs run on the Mac itself, where Xcode is, and Linux jobs still run in VMs.

Leave it running. A Mac mini that stays on makes a good dedicated runner; set it to not sleep in System Settings.

## 2. Route the macOS jobs

```sh
npx kinhin-relay init
```

`init` gives each `macos-*` job a relay like this:

```yaml
relay-build:
  uses: RabinApps/kinhin-relay-actions/.github/workflows/relay.yml@v1
  with:
    os: macos
```

`os: macos` means only Macs take it: yours when it's free, a hosted Mac otherwise. Add `arch: arm64` to require Apple silicon.

## 3. Set the order

Keep **Self-hosted** above **GitHub-hosted** on the Router page. The Mac takes the job when it's free, and a hosted Mac takes it otherwise.

## Things to check

- **Xcode.** The job uses whatever Xcode is installed on the Mac. Select a version in the job, such as with `xcode-select`, rather than relying on the default.
- **Signing.** Keychains and certificates on the Mac are visible to the job. Route signing and release jobs only to a Mac you trust, or keep them on GitHub.
- **Simulators** and caches persist on the Mac between jobs, which makes later runs faster. Clean them up now and then.
- **Several Macs.** Connect each one. Each job goes to an idle one.

## A Mac you don't own

A leased or cloud Mac works the same way: run `kinhin-relay connect` on it.
