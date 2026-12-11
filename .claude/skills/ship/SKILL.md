---
name: ship
description: Release the Mac app from main — check other agents' work, push, wait for CI, build a signed draft via release.sh, verify, and publish. Use only when the maintainer asks to "ship", "release", or "get it live".
---

# Ship a release

Run only when the maintainer explicitly asked to release in this conversation. Follow `AGENTS.md` ("Releases"): **never** overwrite the installed copy in `/Applications` (e.g. `/Applications/Creator Toolset/Creator Toolset.app` or `/Applications/Creator Toolset.app`) with an ad-hoc `build-app.sh` build or invent a fake `VERSION=` as a substitute for `release.sh` — that breaks Sparkle update checks.

1. **Version.** Check `gh release list --limit 1`. Use `0.<minor+1>.0` if new features are included, or `0.<minor>.<patch+1>` for fixes only. Set `CRITICAL=1` only when requested or when fixing data loss, a broken server link, or a startup crash. If `apps/captions/src/components/MacAppUpdateBanner.tsx` has a note waiting for this release above `MIN_MAC_APP`, raise `MIN_MAC_APP` to this version and turn the note into its line, in a commit pushed with the release.
2. **Check branch and other agents.** Confirm `HEAD` is on `main`. Check `git status --short` and file mtimes: recent edits are another agent's active work; older files (>30 min) may be forgotten work. List uncommitted groups and ask the maintainer which to commit vs. leave untouched. Never commit, stash, or reset another agent's files without asking.
3. **Pull.** Run `git pull --ff-only`. If uncommitted files or divergence block it, stop and ask — never stash or rebase.
4. **Push and wait for CI.** Run `git push`, then wait until `gh run list --commit "$(git rev-parse HEAD)" --workflow ci.yml` shows `success`. Fix failures in your own changes; report others with the failing test and commit. `release.sh` refuses commits without green CI.
5. **Release notes.** Inspect `git log v<last>..HEAD --format=%s` and write plain-language, one-line-per-change notes to a temporary file outside the repository.
6. **Build draft.** From `main` at the pushed commit (run in background):
   ```sh
   SIGN_IDENTITY="<Developer ID Application identity from: security find-identity -v -p codesigning>" \
   NOTARY_PROFILE=creator-toolset NOTES=<file> [CRITICAL=1] \
   apps/mac/scripts/release.sh <version>
   ```
   Confirm the log contains `check-page-opens: ok` (`grep -a`). If a release or draft for `<version>` already exists, stop and ask — never delete an existing draft to bypass the check.
7. **Verify DMG.** Open the DMG from the build output directory and confirm the app opens past the CT mark (without overwriting `/Applications`).
8. **Publish and verify.** Run `gh release edit v<version> --draft=false`, then verify the Sparkle feed:
   ```sh
   curl -sL "https://github.com/$(gh repo view --json nameWithOwner -q .nameWithOwner)/releases/latest/download/appcast.xml" | grep -a shortVersionString
   ```
   If a server deploys from `main`, verify its `/api/health` after restart. Once published, update the existing installed copy in `/Applications` (e.g. `/Applications/Creator Toolset/Creator Toolset.app` or `/Applications/Creator Toolset.app` — replace the existing bundle rather than creating a second copy) from the published DMG or via Sparkle's in-app update so it matches `appcast.xml`.
9. **Report.** Share the version, release URL, summary of changes, and which work shipped.
