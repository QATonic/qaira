# Qaira 60-second hero demo (W11-T3 / D5).
#
# The "what is Qaira" elevator pitch in a single GIF — no LLM calls,
# no real generation. Goal: under 60 seconds at 1.0× playback.
#
# Self-contained: Hide-block defines qaira + cd's to a fresh
# temp dir. The visible recording starts with `qaira --version`.
#
# To record:
#   1. Build the CLI: `pnpm build` in the repo root.
#   2. Run: `vhs 60-second.tape` from docs/demos (the setup finds the CLI from there).
#   3. The generated 60-second.gif lands beside this tape.

# Quoted: VHS cannot parse a bare file name that starts with a digit. Typed text stays
# ASCII: a shell without a UTF-8 locale scrambles anything else.
Output "60-second.gif"

Set Theme "Dracula"
Set FontSize 14
Set Width 1200
Set Height 700
Set TypingSpeed 50ms
Set PlaybackSpeed 1.0

# Silent setup: define `qaira` as the built CLI, init a fresh temp
# project. The user never sees this — they see a primed terminal
# ready to demo.
Hide
Type `CLI="$(cd ../.. && pwd)/packages/cli/dist/index.js"; qaira() { node "$CLI" "$@"; }; cd "$(mktemp -d)" && qaira init . --non-interactive --force >/dev/null 2>&1; clear`
Enter
Sleep 4s
Show

# Cold open — name the product.
Type@30ms "# Qaira: an AI QA engineer in your terminal."
Sleep 1.5s
Enter

# Surface area: version + help (the full command list).
Type@30ms "qaira --version"
Sleep 500ms
Enter
Sleep 1.5s

Type@30ms "qaira --help"
Sleep 500ms
Enter
Sleep 5s

# Audit chain — the security property that's central to Qaira.
Type@30ms "qaira history --verify"
Sleep 500ms
Enter
Sleep 3s

# The closer: where to learn more.
Type@30ms "# 13 skills, Anthropic or OpenAI, MIT, local-first"
Enter
Sleep 1s
Type@30ms "# npm i -g qaira"
Enter
Sleep 1s
Type@30ms "# https://github.com/QATonic/qaira"
Enter
Sleep 3s
