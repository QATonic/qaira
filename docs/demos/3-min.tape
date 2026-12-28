# Qaira 3-minute "Generate your first test" demo (W11-T3).
#
# Boots the bundled sample-web-app, runs `qaira init` + `qaira test`
# against it, shows the design gate, approves it via `qaira review`,
# and runs the generated spec.
#
# Real LLM calls (~$0.05). Re-record on minor bumps.

Output "3-min.gif"
Output "3-min.mp4"

Set Theme "Dracula"
Set FontSize 14
Set Width 1200
Set Height 800
Set TypingSpeed 40ms

# Setup: fresh temp project + sample app on a free port.
Type@30ms "# 1. Boot the bundled sample app"
Enter
Sleep 1s
Type@30ms "node examples/sample-web-app/server.mjs &"
Enter
Sleep 2s

Type@30ms "mkdir -p /tmp/qaira-demo && cd /tmp/qaira-demo"
Enter
Sleep 1s

Type@30ms "# 2. Init the project"
Enter
Type@30ms "qaira init --non-interactive"
Sleep 500ms
Enter
Sleep 4s

Type@30ms "qaira doctor"
Sleep 500ms
Enter
Sleep 3s

# The main act.
Type@30ms "# 3. Generate a test from natural language"
Enter
Type@30ms "qaira test --base-url http://localhost:3000 \\"
Enter
Type@30ms "  'user can sign in with valid credentials'"
Sleep 500ms
Enter

# Wait for the workflow to run and pause at the design_review gate.
Sleep 25s

# Walk the gate.
Type@30ms "# 4. Approve the design at the review gate"
Enter
Type@30ms "qaira review"
Sleep 500ms
Enter
Sleep 3s
Type "a"
Sleep 2s

# Wait for write phase + workflow completion.
Sleep 20s

# Show the produced artifact.
Type@30ms "ls tests/"
Enter
Sleep 2s

Type@30ms "head -20 tests/auth/signup.spec.ts || head -20 tests/*/*.spec.ts"
Enter
Sleep 4s

# Show the audit chain.
Type@30ms "qaira history --verify"
Sleep 500ms
Enter
Sleep 3s

# Cleanup.
Type@30ms "kill %1 2>/dev/null"
Enter
Sleep 1s
