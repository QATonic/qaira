# Qaira 5-minute "Visual regression magic" demo (W11-T3).
#
# The wow shot. Captures baselines for the sample app, edits the
# CSS to introduce a deliberate change, runs `snapshot check`,
# shows the LLM classify the diff as `intentional` vs a real
# regression, and walks the review TUI.
#
# Real LLM calls (~$0.10). Re-record on minor bumps.

Output "5-min.gif"
Output "5-min.mp4"

Set Theme "Dracula"
Set FontSize 14
Set Width 1280
Set Height 800
Set TypingSpeed 40ms

# Setup.
Type@30ms "# Boot the sample app"
Enter
Type@30ms "node examples/sample-web-app/server.mjs &"
Enter
Sleep 2s

Type@30ms "mkdir -p /tmp/qaira-visual-demo && cd /tmp/qaira-visual-demo"
Enter
Type@30ms "qaira init --non-interactive"
Enter
Sleep 4s

# Step 1 — capture baselines.
Type@30ms "# 1. Capture visual baselines for the sample app"
Enter
Type@30ms "qaira snapshot capture --base-url http://localhost:3000"
Sleep 500ms
Enter
Sleep 15s

Type@30ms "ls .qaira/baselines/"
Enter
Sleep 3s

# Step 2 — introduce a deliberate CSS change.
Type@30ms "# 2. Make a deliberate CSS change in the sample app"
Enter
Type@30ms "# (changing the primary button background: an intentional restyle)"
Enter
Type@30ms "sed -i.bak 's/#0a84ff/#22c55e/g' \\"
Enter
Type@30ms "  ${REPO}/examples/sample-web-app/public/style.css"
Sleep 500ms
Enter
Sleep 2s

# Step 3 — run snapshot check.
Type@30ms "# 3. Run snapshot check: Qaira will diff and classify"
Enter
Type@30ms "qaira snapshot check --base-url http://localhost:3000"
Sleep 500ms
Enter
Sleep 30s

# Step 4 — review the LLM-classified diff.
Type@30ms "# 4. Review the classified diff (LLM verdict + side-by-side)"
Enter
Type@30ms "qaira snapshot review"
Sleep 500ms
Enter
Sleep 5s

# Approve the intentional change.
Type "a"
Sleep 3s

# Show audit + verify chain.
Type@30ms "qaira history | head -20"
Enter
Sleep 4s

Type@30ms "qaira history --verify"
Sleep 500ms
Enter
Sleep 3s

# Restore + cleanup.
Type@30ms "mv ${REPO}/examples/sample-web-app/public/style.css.bak \\"
Enter
Type@30ms "  ${REPO}/examples/sample-web-app/public/style.css"
Enter
Type@30ms "kill %1 2>/dev/null"
Enter
Sleep 1s
