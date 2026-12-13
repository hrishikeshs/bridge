package main

// prompt.go — reading a permission dialog off a captured pane: is one open
// (looksLikePrompt), is the pane safe to type into (paneReadyForDelivery),
// and what one line should the push notification carry (firstPromptLine).

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strings"
	"sync"
	"time"
)

// approvedPromptSuppressionTTL bounds how long a just-approved dialog signature
// stays suppressed when no clean (dialog-free) attest frame arrives in between.
// Two attest intervals (~25s) absorb a stale scrollback tail after approval,
// while ensuring an identical follow-up prompt (or a dropped key) can never
// wedge delivery behind "held — at-prompt" indefinitely.
const approvedPromptSuppressionTTL = 25 * time.Second

// promptNow is overridden in tests for deterministic TTL checks.
var promptNow = time.Now

type promptSuppressionEntry struct {
	sig   string
	until time.Time
}

// A terminal approval may leave the just-answered dialog in a client's
// scrollback-derived screen tail for an attest or two. Remember its full-dialog
// fingerprint until either one clean snapshot is observed or the short TTL
// expires, so stale evidence cannot reopen the card while a new prompt (even
// one sharing a wrapped first line) raises immediately.
var approvedPromptSuppression = struct {
	sync.Mutex
	byContact map[string]promptSuppressionEntry
}{byContact: map[string]promptSuppressionEntry{}}

func suppressApprovedPrompt(contactID, sig string) {
	if contactID == "" || sig == "" {
		return
	}
	approvedPromptSuppression.Lock()
	approvedPromptSuppression.byContact[contactID] = promptSuppressionEntry{
		sig:   sig,
		until: promptNow().Add(approvedPromptSuppressionTTL),
	}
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
	if sig == "" {
		return false
	}
	entry, ok := approvedPromptSuppression.byContact[contactID]
	if !ok {
		return false
	}
	if promptNow().After(entry.until) {
		delete(approvedPromptSuppression.byContact, contactID)
		return false
	}
	return entry.sig == sig
}

func hasApprovedPromptSuppression(contactID string) bool {
	approvedPromptSuppression.Lock()
	defer approvedPromptSuppression.Unlock()
	entry, ok := approvedPromptSuppression.byContact[contactID]
	if !ok {
		return false
	}
	if promptNow().After(entry.until) {
		delete(approvedPromptSuppression.byContact, contactID)
		return false
	}
	return true
}

// promptTailWindow returns the last maxLines lines of pane after stripping
// trailing blank or whitespace-only rows. Both tmux capture-pane and Emacs
// vterm often pad empty rows below a dialog with spaces to terminal width,
// which would otherwise push the top of a dialog out of the tail window.
func promptTailWindow(pane string, maxLines int) []string {
	raw := strings.Split(strings.ReplaceAll(pane, "\r\n", "\n"), "\n")
	end := len(raw)
	for end > 0 && strings.TrimSpace(raw[end-1]) == "" {
		end--
	}
	lines := raw[:end]
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return lines
}

// hasASCIIDialogFrame reports whether lines contain an Antigravity-style ASCII
// '>' selection menu while rejecting markdown blockquotes ("> 1.\n> 2.") and
// bare user-input lines ("> 1. fix bug").
func hasASCIIDialogFrame(lines []string) bool {
	tail := strings.Join(lines, "\n")
	low := strings.ToLower(tail)
	hasAgyChrome := strings.Contains(low, "↑/↓ navigate") ||
		strings.Contains(low, "requesting permission for:") ||
		strings.Contains(low, "run this command?") ||
		strings.Contains(low, "do you trust the contents")

	// 1. Numbered ASCII cursor menu (e.g. "> 1. Yes, run command" + "  2. ...").
	// Reject markdown blockquotes where multiple lines start with "> N.".
	selectedIdx := -1
	selectedCount := 0
	for i, ln := range lines {
		if asciiNumberedOptionRe.MatchString(ln) {
			selectedIdx = i
			selectedCount++
		}
	}
	if selectedCount == 1 {
		hasSibling := false
		for j := selectedIdx - 6; j <= selectedIdx+6; j++ {
			if j < 0 || j >= len(lines) || j == selectedIdx {
				continue
			}
			if plainNumberedOptionRe.MatchString(lines[j]) {
				hasSibling = true
				break
			}
		}
		if hasSibling || hasAgyChrome {
			return true
		}
	}

	// 2. Unnumbered ASCII choice menu (e.g. Antigravity folder trust:
	// "> Yes, I trust this folder\n  No, exit\n  ↑/↓ Navigate · enter Confirm").
	if strings.Contains(low, "↑/↓ navigate") && strings.Contains(low, "enter confirm") {
		for i, ln := range lines {
			if asciiChoiceOptionRe.MatchString(ln) {
				for j := i + 1; j < len(lines) && j <= i+3; j++ {
					if indentedChoiceOptionRe.MatchString(lines[j]) {
						return true
					}
				}
			}
		}
	}
	return false
}

// looksLikePrompt reports whether a captured pane is showing an interactive
// permission or trust dialog right now (Claude Code, Codex, or Antigravity) —
// the gate that keeps routine idle/waiting output from raising a false card.
func looksLikePrompt(pane string) bool {
	if pane == "" {
		return false
	}
	lines := promptTailWindow(pane, 22)
	if len(lines) == 0 {
		return false
	}
	tail := strings.Join(lines, "\n")
	if !dialogFrameMatches(lines, tail) {
		return false
	}
	low := strings.ToLower(tail)
	return strings.Contains(low, "do you want") ||
		strings.Contains(low, "esc to cancel") ||
		strings.Contains(low, "no, and tell") ||
		strings.Contains(low, "yes, and") ||
		strings.Contains(low, "do you trust") ||
		strings.Contains(low, "enter to confirm") ||
		strings.Contains(low, "would you like") ||
		strings.Contains(low, "run this command?") ||
		strings.Contains(low, "requesting permission for:") ||
		strings.Contains(low, "yes, proceed") ||
		strings.Contains(low, "yes, run") ||
		strings.Contains(low, "yes, i trust") ||
		(strings.Contains(low, "↑/↓ navigate") && strings.Contains(low, "enter confirm"))
}

// dialogFrameMatches is the shared frame test backing both paneShowsDialog and
// looksLikePrompt: Claude (❯) or Codex (›) cursor on a numbered option, or an
// Antigravity (>) selection menu with sibling/chrome disambiguation.
func dialogFrameMatches(lines []string, tail string) bool {
	return dialogFrameRe.MatchString(tail) || hasASCIIDialogFrame(lines)
}

// paneShowsDialog is the conservative DELIVERY gate: does the pane's last
// screenful show the FRAME of an interactive dialog (Claude ❯, Codex ›, or
// Antigravity > selection menu)? Delivery refuses on the frame alone, without
// the proceed vocabulary looksLikePrompt (the card gate) also wants, because a
// trailing Enter would blind-select whatever option is highlighted.
// looksLikePrompt is a strict SUBSET of paneShowsDialog, so anything that
// raises an attention card also blocks blind delivery.
func paneShowsDialog(pane string) bool {
	if pane == "" {
		return false
	}
	lines := promptTailWindow(pane, 22)
	if len(lines) == 0 {
		return false
	}
	return dialogFrameMatches(lines, strings.Join(lines, "\n"))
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

// dialogFrameRe matches a dialog's SELECTED numbered option for Claude (❯) or
// Codex (›) on the SAME line as its numbered option ("❯ 1. Yes", "› 1. Yes").
// The cursor is REQUIRED and adjacent to the number, so a bare idle input caret
// paired with a distant numbered list (agent prose) does not read as a dialog.
var dialogFrameRe = regexp.MustCompile(`(?m)^\s*[❯›]\s*\d+\.\s`)

// Antigravity (agy) renders selection menus with an ASCII '>' cursor. These
// helpers require sibling options or dialog chrome (see hasASCIIDialogFrame) so
// markdown blockquotes ("> 1.\n> 2.") and idle "> " input never trip the gate.
var (
	asciiNumberedOptionRe  = regexp.MustCompile(`^\s*>\s*\d+\.\s+\S`)
	plainNumberedOptionRe  = regexp.MustCompile(`^\s+\d+\.\s+\S`)
	asciiChoiceOptionRe    = regexp.MustCompile(`^\s*>\s+\S`)
	indentedChoiceOptionRe = regexp.MustCompile(`^\s{2,}\S`)
)

// timeNowUnix returns the current unix time in seconds.
func timeNowUnix() int64 { return time.Now().Unix() }

// firstPromptLine pulls the most informative line out of a permission-dialog
// capture for a push body and MarkPrompt dedup signature:
//  1. Claude tool invocation: Bash(git push) / Write(file.go)
//  2. Antigravity command/permission subject: line after "Requesting permission for:"
//  3. Codex shell command: "$ <cmd>"
//  4. "don't ask again for: <cmd>" command family
//  5. Antigravity workspace trust path: line after "Accessing workspace:"
//  6. First meaningful line above an approval question
func firstPromptLine(pane string) string {
	lines := promptTailWindow(pane, 30)
	// 1. Claude tool invocation like Bash(git push) / Write(file.go) (prefer bottom-most in tail)
	for i := len(lines) - 1; i >= 0; i-- {
		t := strings.TrimSpace(strings.TrimLeft(lines[i], "⏺ "))
		if toolCallRe.MatchString(t) {
			return t
		}
	}
	// 2. Antigravity: "Requesting permission for:\n   <command>"
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.Contains(strings.ToLower(lines[i]), "requesting permission for:") {
			for j := i + 1; j < len(lines); j++ {
				if t := strings.TrimSpace(lines[j]); t != "" {
					return t
				}
			}
		}
	}
	// 3. Codex: "$ <command>"
	for i := len(lines) - 1; i >= 0; i-- {
		t := strings.TrimSpace(lines[i])
		if strings.HasPrefix(t, "$ ") && len(strings.TrimSpace(t[2:])) > 0 {
			return t
		}
	}
	// 4. the "don't ask again for: <cmd>" hint names the command family
	for i := len(lines) - 1; i >= 0; i-- {
		ln := lines[i]
		if idx := strings.Index(strings.ToLower(ln), "don't ask again for:"); idx >= 0 {
			if cmd := strings.TrimSpace(ln[idx+len("don't ask again for:"):]); cmd != "" {
				return strings.TrimSuffix(cmd, " *")
			}
		}
	}
	// 5. Antigravity folder trust: "Accessing workspace:\n\n/path"
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.Contains(strings.ToLower(lines[i]), "accessing workspace:") {
			for j := i + 1; j < len(lines); j++ {
				if t := strings.TrimSpace(lines[j]); t != "" {
					return "Trust workspace: " + t
				}
			}
		}
	}
	// 6. the first meaningful line above the approval ask is the command
	for i := len(lines) - 1; i >= 0; i-- {
		low := strings.ToLower(lines[i])
		if strings.Contains(low, "requires approval") ||
			strings.Contains(low, "do you want to proceed") ||
			strings.Contains(low, "run this command?") ||
			strings.Contains(low, "would you like to run") {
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
// promptSignature returns a stable fingerprint of the active permission dialog
// block (header/question, Reason, ALL wrapped command lines, and options) while
// excluding scrollback/spinner lines above the dialog. Using the dialog block
// instead of only firstPromptLine prevents two distinct wrapped commands that
// share their first `$ ...` line from colliding and suppressing each other.
func promptSignature(pane string) string {
	lines := promptTailWindow(pane, 22)
	if len(lines) == 0 {
		return ""
	}
	start := -1
	for i := len(lines) - 1; i >= 0; i-- {
		trimmed := strings.TrimSpace(lines[i])
		low := strings.ToLower(trimmed)
		if strings.HasPrefix(low, "would you like to") ||
			strings.HasPrefix(low, "requesting permission for:") ||
			strings.HasPrefix(low, "accessing workspace:") ||
			strings.HasPrefix(low, "do you trust") ||
			toolCallRe.MatchString(strings.TrimSpace(strings.TrimLeft(trimmed, "⏺ "))) {
			start = i
			break
		}
		if strings.HasPrefix(low, "do you want to") {
			start = i
			for k := i - 1; k >= 0 && k >= i-5; k-- {
				kt := strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(lines[k]), "⏺ "))
				if toolCallRe.MatchString(kt) || wantsToRunRe.MatchString(strings.TrimSpace(lines[k])) {
					start = k
					break
				}
			}
			break
		}
	}
	if start < 0 {
		start = len(lines) - 12
		if start < 0 {
			start = 0
		}
	}
	norm := make([]string, 0, len(lines)-start)
	for _, line := range lines[start:] {
		norm = append(norm, strings.TrimRight(line, " \t"))
	}
	sum := sha256.Sum256([]byte(strings.Join(norm, "\n")))
	return "fp:" + hex.EncodeToString(sum[:12])
}

func raiseOrRefreshPrompt(c *Contact, snapshot string) {
	if !looksLikePrompt(snapshot) {
		clearApprovedPromptSuppression(c.ID)
		return
	}
	caption := firstPromptLine(snapshot)
	sig := promptSignature(snapshot)
	if sig == "" {
		sig = caption
	}
	if isApprovedPromptSuppressed(c.ID, sig) {
		return
	}
	if tryAutoApprovePrompt(c, snapshot, caption, sig) {
		return
	}
	raiseManualPrompt(c, snapshot, caption, sig)
}

func raiseManualPrompt(c *Contact, snapshot, caption, sig string) {
	switch registry.MarkPrompt(c.ID, sig) {
	case promptRaised, promptRefreshed:
		Emit("attention", c.ID, c.Name, snapshot)
		notifyPush(c.Name+" needs you", caption, "attn-"+c.ID, c.ID)
		markAttnPushed(c.ID)
		dispatchPluginEvent("permission.prompt", c, map[string]any{"prompt": caption})
	}
}

var toolCallRe = regexp.MustCompile(`^[A-Z][A-Za-z]*\(.+\)`)
