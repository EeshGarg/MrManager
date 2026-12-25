# CI report-only filter (org doctrine v{{version}})

Organization rule: a push or pull request that changes only reports, competitor notes, docs or markdown must not start CI.

Add a path filter to every workflow in `.github/workflows/` that runs on `push` or `pull_request`:

```yaml
on:
  push:
    paths-ignore: ['**/*.md', 'reports/**', 'competitors/**', 'docs/**']
  pull_request:
    paths-ignore: ['**/*.md', 'reports/**', 'competitors/**', 'docs/**']
```

- A push that touches both ignored and other paths still runs; the filter skips only fully ignored changes.
- Add `concurrency: {group: ${{ github.workflow }}-${{ github.ref }}, cancel-in-progress: true}` so superseded runs stop early.
- Keep `workflow_dispatch` so a run can still be started by hand.
- If a required status check must always report, use `paths` filters in a small always-running job instead of skipping the workflow.
- Without Actions (disabled, or a spending limit refuses a run), run the same checks locally or on a worker through offload.

This check is report-only: MrManager never edits workflows. Cost visibility: `mr ci-usage` (owner).
