package main

// prompt_test.go — the pane reader. looksLikePrompt (raises the attention
// card) and paneShowsDialog (the stricter delivery gate) are the guards the
// 2026-07-06 criticals converged on: a false negative types into an open
// dialog and blind-selects its highlighted option. They parse only text, so
// they test directly.

import (
	"strings"
	"testing"
	"time"
)

// A real Claude Code permission dialog, as capture-pane renders it: the
// option list is line-anchored (no box border ahead of the ❯/number) and the ❯
// selection cursor sits on the option line — exactly what dialogFrameRe requires.
const realPromptPane = `
⏺ Bash(git push origin master)
  ⎿  Running…

Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again this session
   3. No, and tell Claude what to do differently

   esc to cancel`

// The folder-trust dialog — a different frame the strict vocabulary set
// missed until review H7 broadened it.
const trustPane = `
Do you trust the files in this folder?
 ❯ 1. Yes, proceed
   2. No, exit
   Enter to confirm · Esc to exit`

func TestLooksLikePrompt(t *testing.T) {
	yes := map[string]string{
		"real permission dialog": realPromptPane,
		"folder-trust dialog":    trustPane,
	}
	for name, pane := range yes {
		if !looksLikePrompt(pane) {
			t.Errorf("%s: looksLikePrompt = false, want true", name)
		}
	}

	no := map[string]string{
		"empty pane": "",
		// The exact false-positive class the frame test exists to reject:
		// an agent writing PROSE about a prompt. Vocabulary is present, the
		// dialog frame (❯ + line-anchored option + proceed) is not.
		"agent prose about a prompt": "I'll show a menu with 1. Yes and 2. No, " +
			"then you press esc to cancel if you don't want to proceed.",
		"selector but no option": "❯ type your message here (do you want to continue?)",
		"option but no selector": "Here are steps:\n1. Yes we start\n2. No we stop",
		"plain reply":            "Done — pushed to master. Anything else?",
	}
	for name, pane := range no {
		if looksLikePrompt(pane) {
			t.Errorf("%s: looksLikePrompt = true, want false", name)
		}
	}
}

func TestPaneShowsDialogIsStricterGate(t *testing.T) {
	// Delivery refuses on the FRAME alone (❯ + option), without demanding the
	// proceed vocabulary looksLikePrompt wants — a text-input or plan dialog
	// with a highlighted option would still eat a blind Enter.
	framedNoVocab := `
Choose a plan
 ❯ 1. Conservative
   2. Aggressive`
	if !paneShowsDialog(framedNoVocab) {
		t.Error("paneShowsDialog = false on a framed dialog lacking proceed vocab; delivery would type into it")
	}
	if looksLikePrompt(framedNoVocab) {
		t.Error("looksLikePrompt should stay strict (no proceed vocab) — that's why delivery has its own gate")
	}
	// Anything the card gate accepts, the delivery gate must also stop.
	for _, pane := range []string{realPromptPane, trustPane} {
		if looksLikePrompt(pane) && !paneShowsDialog(pane) {
			t.Error("a pane raises the card but delivery would not refuse it — the guard has a hole")
		}
	}
}

// quickWolfIdlePane reproduces quick-wolf's real buffer on 2026-07-08: an agent
// idle at the bare ❯ input caret, with a numbered list earlier in its scrollback
// — her OWN debug prose, not a dialog. The old gate saw "❯ somewhere" AND "a N.
// line somewhere" and wrongly held 8 messages for hours with health reading ok
// and no card raised. The ❯ sits on its own line; no ❯ is adjacent to a number,
// and there is no proceed vocabulary anywhere.
const quickWolfIdlePane = `  [response]
  It's the fix for your "generator exited abnormally with code 1" — two files:

  1. magnus--headless-command was calling claude --bare --print (exit 1).
  2. Even with that fixed, replies come wrapped in [thinking]/[response] markers.

  Both files byte-compile clean, smoke-tested. Say the word and I'll push. 🐺
  [end-response]

✻ Sautéed for 18s
─────────────────────────────────────────────────────────
❯
─────────────────────────────────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents`

// TestPaneShowsDialogRejectsIdleCaretWithNumberedProse is the 2026-07-08
// quick-wolf regression: an idle ❯ caret plus a numbered list in the scrollback
// is NOT a dialog, and delivery must not be held as if it were one.
func TestPaneShowsDialogRejectsIdleCaretWithNumberedProse(t *testing.T) {
	if paneShowsDialog(quickWolfIdlePane) {
		t.Error("paneShowsDialog = true on an idle ❯ caret + numbered prose; delivery would be held with no dialog present (the quick-wolf false positive)")
	}
	// And it must not raise a card either — no proceed vocabulary.
	if looksLikePrompt(quickWolfIdlePane) {
		t.Error("looksLikePrompt = true on idle prose lacking proceed vocabulary")
	}
}

// TestPaneShowsDialogCatchesSelectionPastThree guards the \d+ (not [123]) choice:
// a real dialog whose cursor is on option 4+ (unselected options carry no ❯) must
// still block delivery. A narrower [123] would MISS this and type into the dialog.
func TestPaneShowsDialogCatchesSelectionPastThree(t *testing.T) {
	pane := `Pick a target
   1. staging
   2. canary
   3. one box
 ❯ 4. production`
	if !paneShowsDialog(pane) {
		t.Error("paneShowsDialog = false with the cursor on option 4; delivery would type into an open dialog")
	}
}

// TestGatesRejectIdlePlanWithProceedVocab closes the vocab-BEARING half of the
// quick-wolf class (2026-07-08 review, lens 3). An idle agent whose screenful is a
// numbered PLAN ending in "Would you like me to proceed?" — with the bare ❯ input
// caret always on screen — is NOT a dialog: the ❯ is not on a numbered option. The
// first fix caught only the vocab-LESS variant (quick-wolf's); this asserts BOTH
// gates now reject the vocab-bearing one too, so the agent's mail is delivered
// (not held) and no false attention card is raised.
func TestGatesRejectIdlePlanWithProceedVocab(t *testing.T) {
	pane := `Here's my plan:
  1. Refactor the parser
  2. Add tests
  3. Update docs

Would you like me to proceed?
──────────────────────────────
❯
──────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle)`
	if paneShowsDialog(pane) {
		t.Error("paneShowsDialog = true on an idle numbered plan + 'proceed?' prose; the agent's mail would be wrongly held")
	}
	if looksLikePrompt(pane) {
		t.Error("looksLikePrompt = true on an idle plan; a false attention card would be raised")
	}
}

func TestFirstPromptLine(t *testing.T) {
	if got := firstPromptLine(realPromptPane); got != "Bash(git push origin master)" {
		t.Errorf("firstPromptLine = %q, want the tool call", got)
	}
	dontAsk := "Some preamble\ndon't ask again for: git push *\n❯ 1. Yes"
	if got := firstPromptLine(dontAsk); got != "git push" {
		t.Errorf("firstPromptLine = %q, want the command family 'git push'", got)
	}
	if got := firstPromptLine("just a plain screen"); got != "wants your approval — tap to review" {
		t.Errorf("firstPromptLine fallback = %q", got)
	}
}

// TestMarkPromptRaiseRefreshNoFlap is the stale-permission-card fix (#15): the
// card's caption is the COMMAND, and MarkPrompt decides atomically whether a
// detected dialog raises a fresh card, re-captions an open one for a new
// command, or (the anti-flap case) changes nothing because it is the same
// command re-detected — the guarantee that an approval never lands on a command
// the human never read, and that a dialog re-attested every ~10s never re-rings.
func TestMarkPromptRaiseRefreshNoFlap(t *testing.T) {
	t.Setenv("HOME", t.TempDir()) // MarkPrompt/SetPrompt save() under $HOME/.bridge
	r := &Registry{
		contacts: map[string]*Contact{"c1": {ID: "c1", Name: "wolf", Status: "live", Health: "ok"}},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	c := r.contacts["c1"]

	// First detection RAISES a fresh card.
	if got := r.MarkPrompt("c1", "Bash(git push)"); got != promptRaised {
		t.Fatalf("first MarkPrompt = %v, want promptRaised", got)
	}
	if !c.PromptOpen || c.PromptSig != "Bash(git push)" || c.PromptSince == 0 {
		t.Fatalf("after raise: open=%v sig=%q since=%d", c.PromptOpen, c.PromptSig, c.PromptSince)
	}

	// Same command re-detected: NO CHANGE — the anti-flap guarantee (no re-ring).
	if got := r.MarkPrompt("c1", "Bash(git push)"); got != promptNoChange {
		t.Fatalf("re-detect same command = %v, want promptNoChange", got)
	}

	// Pin an old open-time, then a DIFFERENT command: REFRESH, and the
	// frozen-prompt clock must survive untouched (still one continuous wait).
	c.PromptSince = 12345
	if got := r.MarkPrompt("c1", "Bash(rm -rf build)"); got != promptRefreshed {
		t.Fatalf("new command = %v, want promptRefreshed", got)
	}
	if c.PromptSig != "Bash(rm -rf build)" {
		t.Fatalf("after refresh sig=%q, want the new command", c.PromptSig)
	}
	if c.PromptSince != 12345 {
		t.Fatalf("refresh restamped PromptSince to %d: the frozen-prompt clock must not reset on a re-caption", c.PromptSince)
	}
	if !c.PromptOpen {
		t.Fatal("refresh dropped PromptOpen: the approve gate must stay enabled across a re-caption")
	}

	// Clearing drops the caption so a later revival can't inherit a stale card.
	r.SetPrompt("c1", false)
	if c.PromptOpen || c.PromptSig != "" {
		t.Fatalf("after clear: open=%v sig=%q, want closed with an empty caption", c.PromptOpen, c.PromptSig)
	}

	// MarkPrompt on an unknown contact is a safe no-op.
	if got := r.MarkPrompt("ghost", "Bash(x)"); got != promptNoChange {
		t.Fatalf("MarkPrompt(unknown) = %v, want promptNoChange", got)
	}
}

func TestApprovedPromptSuppressesStaleTailUntilCleanFrame(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	oldRegistry := registry
	registry = &Registry{
		contacts: map[string]*Contact{"c1": {ID: "c1", Name: "wolf", Status: "live", Health: "ok"}},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	clearApprovedPromptSuppression("c1")
	t.Cleanup(func() {
		clearApprovedPromptSuppression("c1")
		registry = oldRegistry
	})

	c := registry.Resolve("c1")
	raiseOrRefreshPrompt(c, realPromptPane)
	opened := registry.Resolve("c1")
	if !opened.PromptOpen || opened.PromptSig == "" {
		t.Fatalf("initial prompt did not open: %#v", opened)
	}
	suppressApprovedPrompt("c1", opened.PromptSig)
	registry.SetPrompt("c1", false)

	// Magnus-Bridge can keep the answered dialog in its buffer tail for many
	// attests. That stale evidence must not reopen the card.
	raiseOrRefreshPrompt(c, realPromptPane)
	if got := registry.Resolve("c1"); got.PromptOpen {
		t.Fatal("just-approved stale tail reopened the prompt")
	}

	// One genuinely clean observation releases the tombstone. A later prompt,
	// even for the same command, is new work and must raise normally.
	raiseOrRefreshPrompt(c, "clean idle screen")
	raiseOrRefreshPrompt(c, realPromptPane)
	if got := registry.Resolve("c1"); !got.PromptOpen {
		t.Fatal("same-command prompt did not re-raise after a clean frame")
	}
}

// Real Codex CLI approval capture from wise-deer's vterm.
const realCodexPromptPane = `
  Environment: local

  Reason: May I install Node.js on the Mac mini so I can run Bridge's existing PWA behavior harness?

  $ brew install node


› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with ` + "`brew install node`" + ` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
`

// Real Antigravity CLI (agy) command approval capture from Neon's vterm.
const realAgyCommandPromptPane = `
Command
────────────────────────────────────────────────────────────────────────

Requesting permission for:
   echo hello_prompt_test

Run this command?
> 1. Yes, run command
  2. Yes, and always allow in this conversation for commands that start with 'echo'
  3. Yes, and always allow for commands that start with 'echo' (Persist to settings.json)
  4. No, cancel

  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command
esc to cancel                                              accept-edits · Gemini 4 Carbon · high
`

// Real Antigravity CLI (agy) folder-trust capture.
const realAgyTrustPromptPane = `
Accessing workspace:

/tmp

Do you trust the contents of this project?

Antigravity CLI requires permission to read, edit, and execute files here.

> Yes, I trust this folder
  No, exit

  ↑/↓ Navigate · enter Confirm
                                                           accept-edits · Gemini 4 Carbon · high
`

func TestMultiProviderPromptDetection(t *testing.T) {
	yes := map[string]string{
		"claude permission":  realPromptPane,
		"claude trust":       trustPane,
		"codex command":      realCodexPromptPane,
		"agy command":        realAgyCommandPromptPane,
		"agy folder trust":   realAgyTrustPromptPane,
		"space-padded vterm": realAgyCommandPromptPane + "\n   \n   \n   \n   \n   \n   \n   \n   \n   \n   \n",
	}
	for name, pane := range yes {
		if !paneShowsDialog(pane) {
			t.Errorf("%s: paneShowsDialog = false, want true", name)
		}
		if !looksLikePrompt(pane) {
			t.Errorf("%s: looksLikePrompt = false, want true", name)
		}
	}

	no := map[string]string{
		"markdown blockquote numbered list":     "> 1. Yes, we can ship this\n> 2. No, cancel the old flag\nWould you like to proceed?",
		"agy running footer with esc to cancel": "● Running command...\n────────────────────────────────────\n> \n────────────────────────────────────\nesc to cancel                    auto · Gemini 4 Neon · high",
		"codex idle caret with numbered plan":   "Here is the plan:\n  1. Fix prompt.go\n  2. Run tests\nWould you like to proceed?\n────────────\n› Ask Codex to do anything\n────────────",
		"agy user typed numbered prompt":        "> 1. Yes, run the tests after you finish",
	}
	for name, pane := range no {
		if paneShowsDialog(pane) {
			t.Errorf("%s: paneShowsDialog = true, want false", name)
		}
		if looksLikePrompt(pane) {
			t.Errorf("%s: looksLikePrompt = true, want false", name)
		}
	}
}

func TestFirstPromptLineMultiProvider(t *testing.T) {
	if got := firstPromptLine(realCodexPromptPane); got != "$ brew install node" {
		t.Errorf("codex firstPromptLine = %q, want %q", got, "$ brew install node")
	}
	if got := firstPromptLine(realAgyCommandPromptPane); got != "echo hello_prompt_test" {
		t.Errorf("agy command firstPromptLine = %q, want %q", got, "echo hello_prompt_test")
	}
	if got := firstPromptLine(realAgyTrustPromptPane); got != "Trust workspace: /tmp" {
		t.Errorf("agy trust firstPromptLine = %q, want %q", got, "Trust workspace: /tmp")
	}
}

func TestConsecutiveCodexAndAgyCommandsRefreshCard(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	r := &Registry{
		contacts: map[string]*Contact{"c1": {ID: "c1", Name: "Neon", Status: "live", Health: "ok"}},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	sig1 := firstPromptLine(realAgyCommandPromptPane)
	pane2 := "Requesting permission for:\n   git push origin master\n\nRun this command?\n> 1. Yes, run command\n  4. No, cancel\n  ↑/↓ Navigate"
	sig2 := firstPromptLine(pane2)
	if sig1 == sig2 {
		t.Fatalf("distinct agy commands collapsed to same signature %q", sig1)
	}
	if got := r.MarkPrompt("c1", sig1); got != promptRaised {
		t.Fatalf("first agy prompt = %v, want promptRaised", got)
	}
	if got := r.MarkPrompt("c1", sig2); got != promptRefreshed {
		t.Fatalf("second distinct agy prompt = %v, want promptRefreshed", got)
	}
}

// Regression for the wrapped-command suppression collision + unbounded TTL:
// two consecutive Codex prompts that share the exact same wrapped first `$ ...`
// line (differing only on line 2 and Reason) must NOT suppress each other, and
// even an identical prompt must automatically re-raise once the suppression TTL
// elapses if it is still on screen.
func TestWrappedPromptDoesNotCollideAndSuppressionExpires(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	oldRegistry := registry
	oldNow := promptNow
	now := time.Date(2026, 12, 12, 22, 20, 0, 0, time.UTC)
	promptNow = func() time.Time { return now }
	registry = &Registry{
		contacts: map[string]*Contact{"c1": {ID: "c1", Name: "wise-deer", Status: "live", Health: "ok"}},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	clearApprovedPromptSuppression("c1")
	t.Cleanup(func() {
		clearApprovedPromptSuppression("c1")
		registry = oldRegistry
		promptNow = oldNow
	})

	wrapped1 := `
  ▸ 2 tool calls · Running 4s

  Would you like to run the following command?

  Environment: local

  Reason: Read local contacts to find keen-lynx

  $ jq -r '.token | "header = \"Authorization: Bearer \(.)\""' /Users/hrishikeshs/.bridge/daemon.json | curl -fsS --config -
  http://127.0.0.1:8378/local/contacts | jq '[.[] | select(.name == "keen-lynx")]'

› 1. Yes, proceed (y)
  2. Yes, and don't ask again (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
`
	wrapped2 := `
  ▸ 2 tool calls · Running 9s

  Would you like to run the following command?

  Environment: local

  Reason: Inspect only the shape of local contacts

  $ jq -r '.token | "header = \"Authorization: Bearer \(.)\""' /Users/hrishikeshs/.bridge/daemon.json | curl -fsS --config -
  http://127.0.0.1:8378/local/contacts | jq '{type:type,keys:keys}'

› 1. Yes, proceed (y)
  2. Yes, and don't ask again (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
`
	// Verify spinner/scrollback noise above the dialog does NOT change signature.
	wrapped1LaterTick := strings.Replace(wrapped1, "Running 4s", "Running 14s", 1)
	if promptSignature(wrapped1) != promptSignature(wrapped1LaterTick) {
		t.Fatal("scrollback line above dialog changed promptSignature (would flap card)")
	}
	if promptSignature(wrapped1) == promptSignature(wrapped2) {
		t.Fatal("distinct wrapped commands collided on promptSignature")
	}

	c := registry.Resolve("c1")
	raiseOrRefreshPrompt(c, wrapped1)
	opened := registry.Resolve("c1")
	if !opened.PromptOpen {
		t.Fatal("wrapped1 did not open prompt")
	}
	// Approve wrapped1 (suppresses wrapped1's fingerprint).
	suppressApprovedPrompt("c1", opened.PromptSig)
	registry.SetPrompt("c1", false)

	// Immediately receiving wrapped2 (before any clean frame!) MUST raise.
	raiseOrRefreshPrompt(c, wrapped2)
	opened2 := registry.Resolve("c1")
	if !opened2.PromptOpen {
		t.Fatal("wrapped2 was wrongly suppressed by wrapped1's first-line collision")
	}

	// Now approve wrapped2; re-attesting wrapped2 within TTL stays suppressed,
	// but after TTL elapses it automatically re-raises instead of wedging forever.
	suppressApprovedPrompt("c1", opened2.PromptSig)
	registry.SetPrompt("c1", false)
	now = now.Add(10 * time.Second)
	raiseOrRefreshPrompt(c, wrapped2)
	if registry.Resolve("c1").PromptOpen {
		t.Fatal("identical stale tail reopened within suppression TTL")
	}
	now = now.Add(approvedPromptSuppressionTTL)
	raiseOrRefreshPrompt(c, wrapped2)
	if !registry.Resolve("c1").PromptOpen {
		t.Fatal("identical prompt failed to re-raise after suppression TTL expired")
	}
}
