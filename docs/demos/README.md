# Demo recordings

The three demo videos called for by W11-T3, scripted as
[VHS](https://github.com/charmbracelet/vhs) `.tape` files. VHS
records a terminal session deterministically from a script — the
same `.tape` file produces the same GIF / MP4 every time, which is
the property we want for "ship the recording, don't ship the recording
of a flaky session".

| File             | Length target | Audience                                     |
| ---------------- | ------------- | -------------------------------------------- |
| `60-second.tape` | ≤ 60s         | "What is Qaira" — top-of-README hero GIF     |
| `3-min.tape`     | ≤ 3m          | "Generate your first test" — getting started |
| `5-min.tape`     | ≤ 5m          | "Visual regression demo" — the wow shot      |

## Recording

Once-per-machine setup:

```bash
# install vhs (https://github.com/charmbracelet/vhs#installation)
brew install vhs            # macOS
go install github.com/charmbracelet/vhs@latest    # Go-anywhere
```

Then from this directory:

```bash
vhs 60-second.tape          # → 60-second.gif
vhs 3-min.tape              # → 3-min.gif + 3-min.mp4
vhs 5-min.tape              # → 5-min.gif + 5-min.mp4
```

The tapes assume:

1. The repo is built (`pnpm build` from the root).
2. The sample app is **not** running on `:3000` — the tapes start
   it themselves so they can `kill` it on cleanup.
3. `ANTHROPIC_API_KEY` is set in your shell. The 3-min and 5-min
   tapes make real LLM calls (~$0.05 each); the 60-second tape is
   offline and free.

## Re-recording on each release

`.github/workflows/demo.yml` records the 60-second hero GIF. `release.yml` calls it on every
`v*` tag push and attaches the GIF to the GitHub Release; a failed recording never blocks the
release. The same workflow validates all three tapes and records the GIF on pull requests that
touch `docs/demos/`, and keeps the result as the `demo-gif` artifact, so a broken tape is found
before a release.

The 3-min and 5-min tapes are recorded on demand by the maintainer
(they need a real `ANTHROPIC_API_KEY` and ~$0.10 of LLM spend, so
they're not in the per-release loop). To record manually:

```bash
cd docs/demos
vhs 3-min.tape    # → 3-min.gif + 3-min.mp4
vhs 5-min.tape    # → 5-min.gif + 5-min.mp4
```

The `.tape` files are the source of truth. Re-record on every
minor bump (any CLI-surface change) so the demos don't show
stale flags.

## VHS install — Windows note

On Windows, VHS needs `ttyd` which doesn't have a clean package.
Easiest paths:

- WSL2 + `apt install ttyd ffmpeg` then `go install …vhs@latest`
- Or let CI record the GIF on tag push (the canonical path).

## Why VHS not asciinema

asciinema is great for shareable terminal links, but `.cast` files
embed timing metadata that makes diffs noisy. VHS gives us a
plain-text DSL that lints cleanly and re-renders deterministically
— which matters when the demos are part of the release artifact.
