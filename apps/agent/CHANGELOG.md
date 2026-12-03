# Changelog: @traces-host/code (Traces Code)

User-visible changes to Traces Code. Feature PRs add a line under **Unreleased**; the release PR
moves it into a dated version section (see [AGENTS.md](../../AGENTS.md#5-versions-and-releases)).

## Unreleased

- Published from GitHub Actions with npm provenance (trusted publishing), so npm shows which commit and
  workflow built each package.
- `/traces publish` asks what to do when the name detector didn't run on the session: download it and redact again, publish without name detection, or upload a private draft. Needs a traces CLI that enforces name detection for publishing; older CLIs publish as before.
- `/traces publish` asks before publishing a session with more text than the name detector scans (about 2 MB): publish anyway or upload a private draft. Needs a traces CLI that reports it; older CLIs publish as before.
- `/traces upload` uploads the session again after a redaction setting changed, instead of reporting it as unchanged (with a traces CLI that reports this). Sessions uploaded before upload once more.

## 0.1.1

- `/traces upload` and `/traces publish` upload the current session through the `traces` CLI.

## 0.1.0

First release.
