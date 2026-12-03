# Changelog: @traces-host/code (Traces Code)

User-visible changes to Traces Code. Feature PRs add a line under **Unreleased**; the release PR
moves it into a dated version section (see [AGENTS.md](../../AGENTS.md#5-versions-and-releases)).

## Unreleased

## 0.2.0 - 2026-12-03

- `/traces upload` and `/traces publish` need traces CLI 0.4.0 or newer and ask you to update an older one
  (`npm install -g @traces-host/cli@latest`). Older CLIs could publish without the name detector.
- Published from GitHub Actions with npm provenance (trusted publishing), so npm shows which commit and
  workflow built each package.
- `/traces publish` asks what to do when the name detector didn't run on the session: download it and redact again, publish without name detection, or upload a private draft.
- `/traces publish` asks before publishing a session with more text than the name detector scans (about 2 MB): publish anyway or upload a private draft.
- `/traces upload` uploads the session again after a redaction setting changed, instead of reporting it as unchanged. Sessions uploaded before upload once more.

## 0.1.1

- `/traces upload` and `/traces publish` upload the current session through the `traces` CLI.

## 0.1.0

First release.
