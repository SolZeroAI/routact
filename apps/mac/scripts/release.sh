#!/usr/bin/env bash
# Releases Kinhin Relay for Mac from this Mac, at apps/mac/package.json's version (Tegami bumps it),
# from a commit on main. Needs, in this Mac's keychain: a Developer ID Application certificate, a
# notarytool profile named "kinhin-relay" (xcrun notarytool store-credentials) and Sparkle's private
# key (setup-sparkle.sh's bin/generate_keys). Also gh, signed in.
#
#   apps/mac/scripts/release.sh            build, notarize and publish
#   apps/mac/scripts/release.sh --dry-run  build and notarize only, into apps/mac/dist
#
# Publishing makes the mac-v<version> GitHub release with the DMG and the update zip, bumps the cask in
# rabinapps/homebrew-tap, and opens a PR with the new apps/site/public/mac/appcast.xml. Apps
# see the update once that PR merges and the site deploys.
set -euo pipefail

cd "$(dirname "$0")/.."
root="$(cd ../.. && pwd)"
dry_run=false
[[ "${1:-}" == "--dry-run" ]] && dry_run=true

repo=RabinApps/kinhin-relay
version="$(node -p "require('./package.json').version")"
cli_version="$(node -p "require('$root/apps/cli/package.json').version")"
tag="mac-v$version"
dmg="dist/Kinhin-Relay-$version.dmg"
zip="dist/Kinhin-Relay-$version.zip"
profile="${KINHIN_RELAY_NOTARY_PROFILE:-kinhin-relay}"
step() { printf '\n==> %s\n' "$*"; }
fail() { echo "error: $*" >&2; exit 1; }

step "Checking what the release needs"
identity="$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"/\1/p' | head -1)"
[[ -n "$identity" ]] || fail "no Developer ID Application certificate in the keychain."
xcrun notarytool history --keychain-profile "$profile" >/dev/null ||
  fail "no notarytool profile \"$profile\": run xcrun notarytool store-credentials $profile."
if ! $dry_run; then
  gh auth status >/dev/null 2>&1 || fail "gh isn't signed in: run gh auth login."
  gh release view "$tag" --repo "$repo" >/dev/null 2>&1 &&
    fail "$tag is out already. Merge a Tegami entry for @kinhin-relay/mac and its version PR first."
  [[ -z "$(git -C "$root" status --porcelain)" ]] || fail "the checkout has uncommitted changes."
  git -C "$root" fetch --quiet origin main
  git -C "$root" merge-base --is-ancestor HEAD origin/main ||
    fail "this commit isn't on main. Release from main, after the version PR merges."
fi
echo "Version $version (CLI $cli_version), signed by $identity"

step "Building"
KINHIN_RELAY_SIGN_IDENTITY="$identity" bash scripts/build-app.sh
app=dist/KinhinRelay.app

notarize() {
  xcrun notarytool submit "$1" --keychain-profile "$profile" --wait --timeout 30m
}

step "Notarizing the app"
ditto -c -k --keepParent "$app" dist/notarize.zip
notarize dist/notarize.zip
rm dist/notarize.zip
xcrun stapler staple "$app"

step "Making the DMG"
staging="$(mktemp -d)"
ditto "$app" "$staging/KinhinRelay.app"
ln -s /Applications "$staging/Applications"
rm -f "$dmg" "$zip"
hdiutil create -quiet -fs APFS -format ULFO -volname "Kinhin Relay" -srcfolder "$staging" "$dmg"
codesign --force --timestamp --sign "$identity" "$dmg"
notarize "$dmg"
xcrun stapler staple "$dmg"
spctl --assess --type install --verbose "$dmg"
spctl --assess --type execute --verbose "$app"

step "Signing the update"
ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
sparkle="$(bash scripts/setup-sparkle.sh)"
# Prints sparkle:edSignature="…" length="…", with the private key from the keychain.
signature="$("$sparkle/bin/sign_update" "$zip")"
# The release notes are this version's section of apps/mac/CHANGELOG.md, without commit ids and with
# plain headings. The appcast carries them inline as Markdown, which Sparkle shows as native text
# (no web view), in the system font and appearance.
notes="$(awk -v v="## $version" '$0 == v { found=1; next } found && /^## / { exit } found { print }' \
  CHANGELOG.md 2>/dev/null |
  sed -E 's/^- [0-9a-f]{7,}: /- /; s/^### Major Changes$/### Breaking changes/;
    s/^### Minor Changes$/### New/; s/^### Patch Changes$/### Fixes and improvements/' || true)"
notes="${notes:-Kinhin Relay for Mac $version}"$'\n\n'"Includes the kinhin-relay CLI $cli_version."
appcast="$root/apps/site/public/mac/appcast.xml"
mkdir -p "$(dirname "$appcast")"
cat >"$appcast" <<XML
<?xml version="1.0" encoding="utf-8"?>
<!-- Written by apps/mac/scripts/release.sh: the newest Kinhin Relay for Mac, for Sparkle. -->
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Kinhin Relay for Mac</title>
    <item>
      <title>$version</title>
      <pubDate>$(LC_ALL=C date -u "+%a, %d %b %Y %H:%M:%S +0000")</pubDate>
      <sparkle:version>$version</sparkle:version>
      <sparkle:shortVersionString>$version</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
      <description sparkle:format="markdown"><![CDATA[
$notes
]]></description>
      <sparkle:fullReleaseNotesLink>https://github.com/$repo/blob/main/apps/mac/CHANGELOG.md</sparkle:fullReleaseNotesLink>
      <enclosure url="https://github.com/$repo/releases/download/$tag/Kinhin-Relay-$version.zip" $signature type="application/octet-stream"/>
    </item>
  </channel>
</rss>
XML

if $dry_run; then
  git -C "$root" checkout -- apps/site/public/mac/appcast.xml 2>/dev/null || rm -f "$appcast"
  echo
  echo "Dry run: built and notarized $dmg and $zip. Nothing was published."
  exit 0
fi

step "Making the $tag release"
# Not marked latest, so the CLI's release stays the one GitHub shows first.
gh release create "$tag" "$dmg" "$zip" --repo "$repo" --target "$(git -C "$root" rev-parse HEAD)" \
  --title "Kinhin Relay for Mac $version" --latest=false \
  --notes "$notes"

step "Bumping the Homebrew cask"
sha="$(shasum -a 256 "$dmg" | cut -d' ' -f1)"
tap="$(mktemp -d)/homebrew-tap"
gh repo clone rabinapps/homebrew-tap "$tap" -- --quiet
mkdir -p "$tap/Casks"
cat >"$tap/Casks/kinhin-relay.rb" <<RUBY
cask "kinhin-relay" do
  version "$version"
  sha256 "$sha"

  url "https://github.com/$repo/releases/download/mac-v#{version}/Kinhin-Relay-#{version}.dmg"
  name "Kinhin Relay"
  desc "Take GitHub Actions jobs on your Mac from the menu bar"
  homepage "https://relay.kinhin.dev/"

  livecheck do
    url "https://relay.kinhin.dev/mac/appcast.xml"
    strategy :sparkle
  end

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: ">= :sonoma"

  app "KinhinRelay.app"

  # ~/.kinhin-relay is shared with the kinhin-relay CLI, so it stays.
  zap trash: "~/Library/Preferences/dev.kinhin.relay.mac.plist"
end
RUBY
git -C "$tap" add Casks/kinhin-relay.rb
git -C "$tap" commit --quiet -m "kinhin-relay $version"
git -C "$tap" push --quiet

step "Opening the appcast PR"
branch="release/$tag"
git -C "$root" checkout -B "$branch"
git -C "$root" add apps/site/public/mac/appcast.xml
git -C "$root" commit --quiet -m "chore(mac): release Kinhin Relay for Mac $version"
git -C "$root" push --quiet -u origin "$branch"
gh pr create --repo "$repo" --head "$branch" --title "chore(mac): release Kinhin Relay for Mac $version" \
  --body "Points the Mac app's update feed at $version. The DMG and update zip are on the [$tag release](https://github.com/$repo/releases/tag/$tag), and the Homebrew cask is bumped. Apps get the update once this merges and the site deploys."

echo
echo "Released Kinhin Relay for Mac $version. Merge the appcast PR to ship the update to existing installs."
