package main

// prompt.go — reading a permission dialog off a captured pane: is one open
// (looksLikePrompt), is the pane safe to type into (paneReadyForDelivery),
// and what one line should the push notification carry (firstPromptLine).

import (
	"regexp"
	"strings"
	"sync"
	"time"
)

// A terminal approval may leave the just-answered dialog in a client's
// scrollback-derived screen tail for several attests. Remember its signature
// until one clean snapshot is observed so that stale evidence cannot reopen the
// card and re-ring the phone. A different signature is never suppressed.
var approvedPromptSuppression = struct {
	sync.Mutex
	byContact map[string]string
}{byContact: map[string]string{}}

func suppressApprovedPrompt(contactID, sig string) {
	if contactID == "" || sig == "" {
		return
	}
	approvedPromptSuppression.Lock()
	approvedPromptSuppression.byContact[contactID] = sig
	approvedPromptSuppression.Unlock()
}

func clearApprovedPromptSuppression(contactID string) {
	approvedPromptSuppression.Lock()
	delete(approvedPromptSuppression.byContact, contactID)
	approvedPromptSuppression.Unlock()
}

func isApprovedPromptSuppressed(contactID, sig string) bool {
	approvedPromptSuppression.Lock()
	defer approvedPromptSuppression.Unlock()
	return sig != "" && approvedPromptSuppression.byContact[contactID] == sig
}

func hasApprovedPromptSuppression(contactID string) bool {
	approvedPromptSuppression.Lock()
	defer approvedPromptSuppression.Unlock()
	_, ok := approvedPromptSuppression.byContact[contactID]
	return ok
}

// looksLikePrompt reports whether a captured pane is showing a Claude Code
// permission dialog right now — the gate that keeps routine idle/waiting
// notifications from raising a false attention card.
func looksLikePrompt(pane string) bool {
	if pane == "" {
		return false
	}
	// Judge only the pane's last screenful and demand the dialog's actual
	// FRAME, not its vocabulary: agents constantly write prose ABOUT prompts
	// ("1. Yes", "esc to cancel"), and the old substring test minted fake
	// attention cards out of agent chatter — including message text captured
	// off the pane. A real dialog has the ❯ SELECTION CURSOR sitting ON a
	// numbered option (dialogFrameRe) plus proceed vocabulary. Keying on the
	// cursor-on-the-option-line rather than a ❯ anywhere is what stops an idle
	// agent — whose bare ❯ input caret is ALWAYS on screen — from minting a false
	// card the moment it prints a numbered plan and asks "would you like to
	// proceed?" (the vocab-bearing half of the quick-wolf class; see
	// paneShowsDialog for the full story).
	lines := strings.Split(strings.TrimRight(pane, "\n"), "\n")
	if len(lines) > 18 {
		lines = lines[len(lines)-18:]
	}
	tail := strings.Join(lines, "\n")
	low := strings.ToLower(tail)
	hasProceed := strings.Contains(low, "do you want") ||
		strings.Contains(low, "esc to cancel") ||
		strings.Contains(low, "no, and tell") ||
		strings.Contains(low, "yes, and") ||
		// Real CC dialogs the strict set missed (review H7): the folder-trust
		// prompt ("Do you trust the files…" / "Enter to confirm · Esc to exit")
		// and other confirm framings. Broadened so PromptOpen is set — and so
		// the delivery guard refuses — for the dialogs an agent actually hits.
		strings.Contains(low, "do you trust") ||
		strings.Contains(low, "enter to confirm") ||
		strings.Contains(low, "would you like")
	return dialogFrameRe.MatchString(tail) && hasProceed
}

// paneShowsDialog is the conservative DELIVERY gate: does the pane's last
// screenful show the FRAME of an interactive dialog — the ❯ SELECTION CURSOR
// sitting on a numbered option line ("❯ 1. Yes")? Delivery refuses on the frame
// alone, without the proceed vocabulary looksLikePrompt (the card gate) also
// wants, because a trailing Enter would blind-select whatever option is
// highlighted — numbered trust and plan dialogs included. looksLikePrompt is a
// strict SUBSET (it ANDs this same frame with proceed vocabulary), so anything
// that raises an attention card also blocks a blind delivery.
//
// The ❯ glyph is OVERLOADED: Claude Code's IDLE input caret is a bare ❯, while a
// dialog's selection cursor is ❯ immediately before a numbered option. The old
// test (❯ ANYWHERE in the tail AND a numbered line ANYWHERE, checked
// independently) conflated the two — an idle agent with a numbered list anywhere
// in its scrollback tripped the gate and had its mail HELD as if a dialog were
// open, with zero trace (health stayed ok, no card, no audit line). That silently
// held quick-wolf's 8 messages on 2026-07-08. Requiring the cursor ON the option
// line disambiguates them and loses no real dialog: across 356 real production
// captures on BOTH transports the selected option always renders " ❯ N." with a
// plain leading space (the emacs/vterm client's buffer-substring-no-properties and
// tmux's capture-pane -p both strip ANSI/borders), and dialogFrameRe uses \d+ (not
// [123]) so a selection past option 3 is still caught.
//
// KNOWN GAP (pre-existing, not closed here; tracked separately): a dialog with a
// ❯ input field but NO numbered option — the "tell Claude what to do differently"
// free-text box reachable by choosing option 3 — matches neither gate, so a queued
// line could be typed into it. The old gate missed it too; closing it needs a
// distinct text-input-frame detector, out of scope for this delivery-gate fix.
func paneShowsDialog(pane string) bool {
	if pane == "" {
		return false
	}
	lines := strings.Split(strings.TrimRight(pane, "\n"), "\n")
	if len(lines) > 18 {
		lines = lines[len(lines)-18:]
	}
	tail := strings.Join(lines, "\n")
	return dialogFrameRe.MatchString(tail)
}

// paneReadyForDelivery reports whether it is safe to send-keys into c's pane
// right now. Two conditions, both learned from the 2026-07-06 review's four
// critical findings: (1) the pane must be running Claude Code, not the bare
// shell a fresh `bridge connect` briefly leaves before launchClaude fires —
// paneSessionID is "" for a shell (no `--resume` in its args); (2) the pane
// must not be showing a dialog, whose highlighted option a trailing Enter would
// blind-select. FAIL-SAFE: an unreadable pane (capture/ps hiccup) returns
// false, so the durable mail waits for the next reconcile tick rather than
// risking a blind delivery — waiting never loses anything.
func paneReadyForDelivery(c *Contact) bool {
	if paneSessionID(c) == "" {
		return false
	}
	return !paneShowsDialog(tmuxCapturePane(c))
}

// dialogFrameRe matches a dialog's SELECTED option — the ❯ cursor on the SAME
// line as its numbered option ("❯ 1. Yes", " ❯ 2. No"). The ❯ is REQUIRED and
// adjacent to the number, so a bare idle ❯ input caret paired with a distant
// numbered list (agent prose) no longer reads as a dialog. Both the delivery gate
// (paneShowsDialog) and the card gate (looksLikePrompt, which additionally
// requires proceed vocabulary) key off this one frame test; \d+ (not [123]) so a
// selection on option 4+ is still caught.
var dialogFrameRe = regexp.MustCompile(`(?m)^\s*❯\s*\d+\.\s`)

// timeNowUnix returns the current unix time in seconds.
func timeNowUnix() int64 { return time.Now().Unix() }

// firstPromptLine pulls the most informative line out of a permission-dialog
// capture for a push body: the tool call (Bash(...)), the "don't ask again
// for: X" command family, or the command line just above the approval ask.
func firstPromptLine(pane string) string {
	lines := strings.Split(pane, "\n")
	// 1. a tool invocation like Bash(git push) / Write(file.go)
	for _, ln := range lines {
		t := strings.TrimSpace(strings.TrimLeft(ln, "⏺ "))
		if toolCallRe.MatchString(t) {
			return t
		}
	}
	// 2. the "don't ask again for: <cmd>" hint names the command family
	for _, ln := range lines {
		if i := strings.Index(strings.ToLower(ln), "don't ask again for:"); i >= 0 {
			if cmd := strings.TrimSpace(ln[i+len("don't ask again for:"):]); cmd != "" {
				return strings.TrimSuffix(cmd, " *")
			}
		}
	}
	// 3. the first meaningful line above the approval ask is the command
	for i, ln := range lines {
		low := strings.ToLower(ln)
		if strings.Contains(low, "requires approval") || strings.Contains(low, "do you want to proceed") {
			for j := i - 1; j >= 0; j-- {
				if t := strings.TrimSpace(lines[j]); t != "" {
					return t
				}
			}
		}
	}
	return "wants your approval — tap to review"
}

// raiseOrRefreshPrompt is the single entry point for surfacing a permission
// dialog to the phone — the one judge for RAISE and REFRESH (verifyPrompt owns
// CLEAR). It is called wherever a dialog is detected on a contact's screen: the
// tmux hook (local.go), the tmux re-check and revive (reconcile.go), and the
// remote attest (remote.go). firstPromptLine is the card's caption AND its
// identity: MarkPrompt compares it against the caption currently up and decides
// atomically whether this is a new card, the same card re-captioned for a
// different command (the stale-text bug this fixes: an approval must never land
// on a command the human never read), or the same command re-detected — in
// which case nothing fires, so re-attesting an unchanged dialog every ~10s can
// never flap the card or re-ring the phone. The ceremony on a raise or refresh
// is identical, and identical to what a tmux card always ran, so a refreshed
// card is indistinguishable downstream from a freshly raised one.
//
// Caveat by construction: two DIFFERENT dialogs that both fall to
// firstPromptLine's generic fallback share a caption and so won't refresh
// between each other. Real dialogs are tool calls (captured verbatim); the
// fallback is the rare unrecognized shape, and it fails safe toward the
// existing behavior (no worse than today), never toward a wrong caption.
func raiseOrRefreshPrompt(c *Contact, snapshot string) {
	if !looksLikePrompt(snapshot) {
		clearApprovedPromptSuppression(c.ID)
		return
	}
	sig := firstPromptLine(snapshot)
	if isApprovedPromptSuppressed(c.ID, sig) {
		return
	}
	switch registry.MarkPrompt(c.ID, sig) {
	case promptRaised, promptRefreshed:
		Emit("attention", c.ID, c.Name, snapshot)
		notifyPush(c.Name+" needs you", sig, "attn-"+c.ID, c.ID)
		markAttnPushed(c.ID)
		dispatchPluginEvent("permission.prompt", c, map[string]any{"prompt": sig})
	}
}

var toolCallRe = regexp.MustCompile(`^[A-Z][A-Za-z]*\(.+\)`)
