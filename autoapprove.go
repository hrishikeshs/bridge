package main

// autoapprove.go — learned smart auto-approve for safe, project-scoped
// permission prompts. Cuts down repetitive phone interruptions (e.g. "go test",
// "git status", "node --test", "Read") after the user approves the same safe
// pattern twice in a project (or taps "⚡ Approve & always allow"), while
// enforcing strict multi-line shell/path denylists, a per-contact loop
// circuit-breaker, quiet feed chips with 1-tap Revoke, and full wipe on
// `bridge lockdown`.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	autoApproveDefaultThreshold = 2
	autoApproveLoopLimit        = 5
	autoApproveLoopWindow       = 2 * time.Minute
)

// AutoApproveRule is one project-scoped learned permission rule.
type AutoApproveRule struct {
	ID          string `json:"id"`
	ProjectDir  string `json:"project_dir"`
	ProjectName string `json:"project_name"`
	Kind        string `json:"kind"`    // "cmd" or "tool"
	Pattern     string `json:"pattern"` // e.g. "go test", "git status", "Read"
	Label       string `json:"label"`   // e.g. "go test" or "Read tool"
	Approvals   int    `json:"approvals"`
	Threshold   int    `json:"threshold"`
	AutoCount   int    `json:"auto_count"`
	Enabled     bool   `json:"enabled"`
	Graduated   bool   `json:"graduated"`
	CreatedAt   string `json:"created_at"`
	LastUsedAt  string `json:"last_used_at,omitempty"`
}

type autoApproveDiskState struct {
	Enabled bool               `json:"enabled"`
	Rules   []*AutoApproveRule `json:"rules"`
}

type autoApproveStreak struct {
	count int
	since time.Time
}

type safePromptCandidate struct {
	ProjectDir  string
	ProjectName string
	Kind        string
	Pattern     string
	Label       string
}

var (
	autoApproveMu       sync.Mutex
	autoApproveEnabled  = true
	autoApproveRules    = map[string]*AutoApproveRule{} // rule.ID -> rule
	autoApproveInflight = map[string]string{}           // contactID -> promptSig
	autoApproveStreaks  = map[string]autoApproveStreak{}
	autoApproveWG       sync.WaitGroup
)

func autoApprovePath() string { return bridgePath("auto-approve.json") }

func loadAutoApprove() {
	autoApproveMu.Lock()
	defer autoApproveMu.Unlock()
	autoApproveEnabled = true
	autoApproveRules = map[string]*AutoApproveRule{}
	autoApproveInflight = map[string]string{}
	autoApproveStreaks = map[string]autoApproveStreak{}

	data, err := os.ReadFile(autoApprovePath())
	if err != nil {
		return
	}
	var disk autoApproveDiskState
	if err := json.Unmarshal(data, &disk); err != nil {
		return
	}
	autoApproveEnabled = disk.Enabled
	for _, r := range disk.Rules {
		if r == nil || r.ID == "" || r.Pattern == "" {
			continue
		}
		if r.Threshold <= 0 {
			r.Threshold = autoApproveDefaultThreshold
		}
		cp := *r
		autoApproveRules[cp.ID] = &cp
	}
}

func saveAutoApproveLocked() {
	rules := make([]*AutoApproveRule, 0, len(autoApproveRules))
	for _, r := range autoApproveRules {
		cp := *r
		rules = append(rules, &cp)
	}
	sort.Slice(rules, func(i, j int) bool {
		if rules[i].ProjectName != rules[j].ProjectName {
			return rules[i].ProjectName < rules[j].ProjectName
		}
		return rules[i].Pattern < rules[j].Pattern
	})
	data, err := json.MarshalIndent(autoApproveDiskState{
		Enabled: autoApproveEnabled,
		Rules:   rules,
	}, "", "  ")
	if err != nil {
		return
	}
	_ = writeFilePrivate(autoApprovePath(), data)
}

func resetAutoApproveForTest() {
	autoApproveWG.Wait()
	autoApproveMu.Lock()
	autoApproveEnabled = true
	autoApproveRules = map[string]*AutoApproveRule{}
	autoApproveInflight = map[string]string{}
	autoApproveStreaks = map[string]autoApproveStreak{}
	autoApproveMu.Unlock()
}

func waitAutoApproveForTest() {
	autoApproveWG.Wait()
}

// clearAllAutoApprove wipes all learned rules and disables pending streaks
// (invoked by `bridge lockdown` and Settings "Clear all").
func clearAllAutoApprove() {
	autoApproveMu.Lock()
	autoApproveRules = map[string]*AutoApproveRule{}
	autoApproveInflight = map[string]string{}
	autoApproveStreaks = map[string]autoApproveStreak{}
	saveAutoApproveLocked()
	autoApproveMu.Unlock()
}

// resetAutoApproveStreak clears the consecutive auto-approval counter for a
// contact once a human message or agent reply occurs.
func resetAutoApproveStreak(contactID string) {
	if contactID == "" {
		return
	}
	autoApproveMu.Lock()
	delete(autoApproveStreaks, contactID)
	autoApproveMu.Unlock()
}

func autoApproveRuleID(projectDir, kind, pattern string) string {
	sum := sha256.Sum256([]byte(projectDir + "\x00" + kind + "\x00" + pattern))
	return "aa-" + hex.EncodeToString(sum[:8])
}

func projectDisplayName(projectDir string) string {
	if projectDir == "" {
		return "global"
	}
	base := filepath.Base(projectDir)
	if base == "" || base == "." || base == "/" {
		return projectDir
	}
	return base
}

// recordApprovedPrompt records a human affirmative approval ("1" or "2") on c's
// open prompt snapshot. When forceLearn is true ("⚡ Approve & always allow"),
// a safe pattern graduates immediately; otherwise it graduates once Approvals
// reaches autoApproveDefaultThreshold (2) and returns the newly-graduated rule.
func recordApprovedPrompt(c *Contact, snapshot string, forceLearn bool) *AutoApproveRule {
	if c == nil || snapshot == "" {
		return nil
	}
	cand, ok := extractSafePromptCandidate(c, snapshot)
	if !ok {
		return nil
	}
	id := autoApproveRuleID(cand.ProjectDir, cand.Kind, cand.Pattern)
	now := nowUTC()

	autoApproveMu.Lock()
	defer autoApproveMu.Unlock()

	rule, exists := autoApproveRules[id]
	wasGraduated := exists && rule.Graduated && rule.Enabled
	if !exists {
		rule = &AutoApproveRule{
			ID:          id,
			ProjectDir:  cand.ProjectDir,
			ProjectName: cand.ProjectName,
			Kind:        cand.Kind,
			Pattern:     cand.Pattern,
			Label:       cand.Label,
			Approvals:   0,
			Threshold:   autoApproveDefaultThreshold,
			CreatedAt:   now,
		}
		autoApproveRules[id] = rule
	}
	rule.Approvals++
	rule.LastUsedAt = now
	if forceLearn {
		if rule.Approvals < rule.Threshold {
			rule.Approvals = rule.Threshold
		}
		rule.Graduated = true
		rule.Enabled = true
	} else if !rule.Graduated && rule.Approvals >= rule.Threshold {
		rule.Graduated = true
		rule.Enabled = true
	}
	saveAutoApproveLocked()

	if !wasGraduated && rule.Graduated && rule.Enabled {
		cp := *rule
		return &cp
	}
	return nil
}

// matchAutoApproveRule checks whether snapshot matches an active graduated rule
// for c's project and respects the per-contact loop circuit-breaker.
func matchAutoApproveRule(c *Contact, snapshot, sig string) (*AutoApproveRule, bool) {
	if c == nil || c.Status != "live" || snapshot == "" {
		return nil, false
	}
	cand, ok := extractSafePromptCandidate(c, snapshot)
	if !ok {
		return nil, false
	}
	id := autoApproveRuleID(cand.ProjectDir, cand.Kind, cand.Pattern)
	now := promptNow()

	autoApproveMu.Lock()
	defer autoApproveMu.Unlock()

	if !autoApproveEnabled {
		return nil, false
	}
	if inflightSig, busy := autoApproveInflight[c.ID]; busy {
		if inflightSig == sig {
			return nil, true // already dispatching key "1" for this exact dialog
		}
		return nil, false
	}
	rule := autoApproveRules[id]
	if rule == nil || !rule.Graduated || !rule.Enabled {
		return nil, false
	}
	// Circuit-breaker: cap consecutive auto-approvals without an intervening
	// agent reply or human send so a stuck tool loop always surfaces to the user.
	st := autoApproveStreaks[c.ID]
	if st.count > 0 && now.Sub(st.since) <= autoApproveLoopWindow {
		if st.count >= autoApproveLoopLimit {
			audit("auto-approve-circuit-breaker", c.Name+": "+rule.Pattern, "daemon")
			return nil, false
		}
		st.count++
	} else {
		st = autoApproveStreak{count: 1, since: now}
	}
	autoApproveStreaks[c.ID] = st
	autoApproveInflight[c.ID] = sig
	rule.AutoCount++
	rule.LastUsedAt = nowUTC()
	saveAutoApproveLocked()

	cp := *rule
	return &cp, true
}

// tryAutoApprovePrompt intercepts raiseOrRefreshPrompt when an active learned
// rule matches. Returns true when handled (or already in flight), false when
// normal manual attention card + Web Push should proceed.
func tryAutoApprovePrompt(c *Contact, snapshot, caption, sig string) bool {
	rule, handled := matchAutoApproveRule(c, snapshot, sig)
	if !handled {
		return false
	}
	if rule == nil {
		// Already in-flight for (c.ID, sig).
		return true
	}

	autoApproveWG.Add(1)
	go func(contact *Contact, r AutoApproveRule, snap, capLine, signature string) {
		defer autoApproveWG.Done()
		defer func() {
			autoApproveMu.Lock()
			if autoApproveInflight[contact.ID] == signature {
				delete(autoApproveInflight, contact.ID)
			}
			autoApproveMu.Unlock()
		}()

		var err error
		if remoteUsesSemanticProtocol(contact.ID) {
			err = deliverLegacySemanticApproval(contact, "1")
		} else {
			err = transportFor(contact).SendKey(contact, "1")
		}
		if err != nil {
			audit("auto-approve-failed", contact.Name+": "+err.Error(), "daemon")
			raiseManualPrompt(contact, snap, capLine, signature)
			return
		}
		suppressApprovedPrompt(contact.ID, signature)
		registry.SetPrompt(contact.ID, false)
		audit("auto-approve", contact.Name+" <- 1 ("+r.Pattern+")", "daemon")
		emitEvent(Event{
			Type:        "auto-approved",
			Agent:       contact.ID,
			Name:        contact.Name,
			Text:        capLine,
			RuleID:      r.ID,
			RulePattern: r.Label,
		})
	}(c, *rule, snapshot, caption, sig)

	return true
}

func autoApproveSnapshot() map[string]any {
	autoApproveMu.Lock()
	defer autoApproveMu.Unlock()
	rules := make([]AutoApproveRule, 0, len(autoApproveRules))
	for _, r := range autoApproveRules {
		if !r.Graduated {
			continue
		}
		rules = append(rules, *r)
	}
	sort.Slice(rules, func(i, j int) bool {
		if rules[i].Enabled != rules[j].Enabled {
			return rules[i].Enabled
		}
		if rules[i].ProjectName != rules[j].ProjectName {
			return rules[i].ProjectName < rules[j].ProjectName
		}
		return rules[i].Pattern < rules[j].Pattern
	})
	return map[string]any{
		"enabled":   autoApproveEnabled,
		"threshold": autoApproveDefaultThreshold,
		"rules":     rules,
	}
}

func handleAutoApproveGet(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, autoApproveSnapshot())
}

func handleAutoApprovePost(w http.ResponseWriter, r *http.Request, id string) {
	data, ok := readBody(w, r)
	if !ok {
		return
	}
	var req struct {
		Action  string `json:"action"`
		Enabled *bool  `json:"enabled"`
		RuleID  string `json:"rule_id"`
	}
	if err := json.Unmarshal(data, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-json"})
		return
	}

	switch req.Action {
	case "set_enabled":
		if req.Enabled == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing-enabled"})
			return
		}
		autoApproveMu.Lock()
		autoApproveEnabled = *req.Enabled
		saveAutoApproveLocked()
		autoApproveMu.Unlock()
		audit("auto-approve-master", map[bool]string{true: "on", false: "off"}[*req.Enabled], id)

	case "revoke_rule":
		autoApproveMu.Lock()
		rule := autoApproveRules[req.RuleID]
		if rule == nil {
			autoApproveMu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown-rule"})
			return
		}
		rule.Enabled = false
		saveAutoApproveLocked()
		pat := rule.Pattern
		autoApproveMu.Unlock()
		audit("auto-approve-revoke", pat, id)

	case "toggle_rule":
		autoApproveMu.Lock()
		rule := autoApproveRules[req.RuleID]
		if rule == nil {
			autoApproveMu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown-rule"})
			return
		}
		rule.Enabled = !rule.Enabled
		saveAutoApproveLocked()
		pat := rule.Pattern
		autoApproveMu.Unlock()
		audit("auto-approve-toggle", pat, id)

	case "delete_rule":
		autoApproveMu.Lock()
		rule := autoApproveRules[req.RuleID]
		if rule == nil {
			autoApproveMu.Unlock()
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown-rule"})
			return
		}
		pat := rule.Pattern
		delete(autoApproveRules, req.RuleID)
		saveAutoApproveLocked()
		autoApproveMu.Unlock()
		audit("auto-approve-delete", pat, id)

	case "clear_all":
		clearAllAutoApprove()
		audit("auto-approve-clear", "all", id)

	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-action"})
		return
	}

	writeJSON(w, http.StatusOK, autoApproveSnapshot())
}

// ---------------------------------------------------------------------------
// Prompt Subject Extraction & Strict Safety Classifier
// ---------------------------------------------------------------------------

var (
	numberedOptLineRe = regexp.MustCompile(`^\s*(?:[❯›>]\s*)?([1-4])\.\s*(.+?)\s*$`)
	claudeToolStartRe = regexp.MustCompile(`^[⏺\s]*([A-Z][A-Za-z0-9_]*)\((.*)$`)
	wantsToRunRe      = regexp.MustCompile(`(?i)\bwants to run:\s*(.+)$`)
	safeEnvAssignRe   = regexp.MustCompile(`^([A-Z][A-Z0-9_]*)=(.*)$`)
)

func extractSafePromptCandidate(c *Contact, snapshot string) (safePromptCandidate, bool) {
	var zero safePromptCandidate
	if c == nil || !looksLikePrompt(snapshot) {
		return zero, false
	}
	lines := promptTailWindow(snapshot, 26)
	if len(lines) == 0 {
		return zero, false
	}
	tailLow := strings.ToLower(strings.Join(lines, "\n"))
	// Never auto-approve workspace or folder trust prompts.
	if strings.Contains(tailLow, "accessing workspace:") ||
		strings.Contains(tailLow, "do you trust") ||
		strings.Contains(tailLow, "yes, i trust") {
		return zero, false
	}

	// Locate the active numbered option group at the bottom and verify option 1
	// literally starts with "Yes" (since auto-approve sends key "1").
	opt1Idx := -1
	opt1Body := ""
	lastNum := 0
	for i, ln := range lines {
		m := numberedOptLineRe.FindStringSubmatch(ln)
		if m == nil {
			continue
		}
		n := int(m[1][0] - '0')
		if n <= lastNum {
			opt1Idx = -1
			opt1Body = ""
		}
		lastNum = n
		if n == 1 {
			opt1Idx = i
			opt1Body = strings.TrimSpace(m[2])
		}
	}
	if opt1Idx <= 0 || !strings.HasPrefix(strings.ToLower(opt1Body), "yes") {
		return zero, false
	}

	// Step upward past blank rows and question chrome right above option 1.
	endIdx := opt1Idx
	for endIdx > 0 {
		t := strings.TrimSpace(lines[endIdx-1])
		low := strings.ToLower(t)
		if t == "" ||
			low == "do you want to proceed?" ||
			low == "run this command?" ||
			strings.HasPrefix(low, "do you want to ") ||
			strings.HasSuffix(low, "requires approval") {
			endIdx--
			continue
		}
		break
	}
	if endIdx <= 0 {
		return zero, false
	}

	projDir := canonicalProjectDir(c.Directory)
	if projDir == "" {
		projDir = strings.TrimSpace(c.Directory)
	}
	projName := projectDisplayName(projDir)

	// 1. Antigravity: "Requesting permission for:\n   <full multi-line command>"
	for i := endIdx - 1; i >= 0; i-- {
		if strings.Contains(strings.ToLower(lines[i]), "requesting permission for:") {
			full := joinNonEmptyLines(lines[i+1 : endIdx])
			pat, ok := classifySafeShellCommand(full)
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projDir, ProjectName: projName,
				Kind: "cmd", Pattern: pat, Label: pat,
			}, true
		}
	}

	// 2. Codex: "$ <first line>\n  <wrapped continuation lines...>"
	for i := endIdx - 1; i >= 0; i-- {
		t := strings.TrimSpace(lines[i])
		if strings.HasPrefix(t, "$ ") {
			parts := []string{strings.TrimSpace(t[2:])}
			for j := i + 1; j < endIdx; j++ {
				if cont := strings.TrimSpace(lines[j]); cont != "" {
					parts = append(parts, cont)
				}
			}
			pat, ok := classifySafeShellCommand(strings.Join(parts, " "))
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projDir, ProjectName: projName,
				Kind: "cmd", Pattern: pat, Label: pat,
			}, true
		}
	}

	// 3. Claude tool header: "⏺ Bash(...)" or "⏺ Read(...)" (including multi-line args)
	for i := endIdx - 1; i >= 0; i-- {
		t := strings.TrimSpace(lines[i])
		m := claudeToolStartRe.FindStringSubmatch(t)
		if m == nil {
			continue
		}
		toolName := m[1]
		argParts := []string{m[2]}
		for j := i + 1; j < endIdx; j++ {
			cont := strings.TrimSpace(lines[j])
			if cont == "" || strings.HasPrefix(cont, "⎿") {
				continue
			}
			argParts = append(argParts, cont)
		}
		joinedArgs := strings.TrimSpace(strings.Join(argParts, " "))
		if !strings.HasSuffix(joinedArgs, ")") {
			return zero, false
		}
		inner := strings.TrimSpace(strings.TrimSuffix(joinedArgs, ")"))
		if toolName == "Bash" {
			pat, ok := classifySafeShellCommand(inner)
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projDir, ProjectName: projName,
				Kind: "cmd", Pattern: pat, Label: pat,
			}, true
		}
		if isSafeReadOnlyTool(toolName) && !containsSensitiveTarget(inner) {
			return safePromptCandidate{
				ProjectDir: projDir, ProjectName: projName,
				Kind: "tool", Pattern: toolName, Label: toolName + " tool",
			}, true
		}
		return zero, false
	}

	// 4. Explicit "<Agent> wants to run: <command>"
	for i := endIdx - 1; i >= 0; i-- {
		if m := wantsToRunRe.FindStringSubmatch(strings.TrimSpace(lines[i])); m != nil {
			parts := []string{strings.TrimSpace(m[1])}
			for j := i + 1; j < endIdx; j++ {
				if cont := strings.TrimSpace(lines[j]); cont != "" {
					parts = append(parts, cont)
				}
			}
			pat, ok := classifySafeShellCommand(strings.Join(parts, " "))
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projDir, ProjectName: projName,
				Kind: "cmd", Pattern: pat, Label: pat,
			}, true
		}
	}

	return zero, false
}

func joinNonEmptyLines(lines []string) string {
	var parts []string
	for _, ln := range lines {
		if t := strings.TrimSpace(ln); t != "" {
			parts = append(parts, t)
		}
	}
	return strings.Join(parts, " ")
}

func isSafeReadOnlyTool(toolName string) bool {
	switch toolName {
	case "Read", "Grep", "Glob", "LS", "View":
		return true
	default:
		return false
	}
}

var blockedEnvVars = map[string]bool{
	"LD_PRELOAD":            true,
	"LD_LIBRARY_PATH":       true,
	"DYLD_INSERT_LIBRARIES": true,
	"DYLD_LIBRARY_PATH":     true,
	"PATH":                  true,
	"HOME":                  true,
	"BASH_ENV":              true,
	"ENV":                   true,
	"ZDOTDIR":               true,
	"GIT_SSH_COMMAND":       true,
	"GIT_ASKPASS":           true,
	"SSH_AUTH_SOCK":         true,
	"NODE_OPTIONS":          true,
	"PYTHONPATH":            true,
	"PYTHONSTARTUP":         true,
	"RUBYOPT":               true,
	"PERL5OPT":              true,
}

var deniedBinaries = map[string]bool{
	"rm": true, "rmdir": true, "mv": true, "cp": true, "dd": true, "shred": true,
	"chmod": true, "chown": true, "chgrp": true, "chflags": true,
	"sudo": true, "su": true, "doas": true, "pkexec": true,
	"kill": true, "pkill": true, "killall": true, "launchctl": true, "systemctl": true,
	"reboot": true, "shutdown": true, "halt": true,
	"curl": true, "wget": true, "http": true, "https": true,
	"ssh": true, "scp": true, "sftp": true, "rsync": true,
	"nc": true, "ncat": true, "netcat": true, "socat": true, "telnet": true,
	"open": true, "osascript": true, "security": true, "defaults": true,
	"brew": true, "apt": true, "apt-get": true, "yum": true, "dnf": true, "pip": true, "pip3": true,
	"docker": true, "podman": true, "kubectl": true, "helm": true, "terraform": true,
	"gcloud": true, "aws": true, "az": true, "gh": true,
	"sh": true, "bash": true, "zsh": true, "fish": true, "dash": true, "csh": true, "ksh": true,
	"eval": true, "exec": true, "source": true, "xargs": true, "nohup": true,
	"tmux": true, "screen": true, "crontab": true, "at": true,
	"python": true, "python3": true, "perl": true, "ruby": true, "php": true, "lua": true, "awk": true,
}

// classifySafeShellCommand validates a full single-command invocation and
// returns its canonical learnable prefix (e.g. "go test", "git status", "rg").
func classifySafeShellCommand(raw string) (string, bool) {
	cmd := strings.TrimSpace(raw)
	if cmd == "" || len(cmd) > 300 {
		return "", false
	}
	for i := 0; i < len(cmd); i++ {
		if cmd[i] < 0x20 || cmd[i] == 0x7f {
			return "", false
		}
	}

	tokens, ok := tokenizeSimpleShell(cmd)
	if !ok || len(tokens) == 0 {
		return "", false
	}

	idx := 0
	for idx < len(tokens) {
		m := safeEnvAssignRe.FindStringSubmatch(tokens[idx])
		if m == nil {
			break
		}
		if blockedEnvVars[m[1]] || containsSensitiveTarget(m[2]) {
			return "", false
		}
		idx++
	}
	if idx >= len(tokens) {
		return "", false
	}

	binTok := tokens[idx]
	// Reject relative script execution ("./run.sh", "../x") or traversal.
	if strings.HasPrefix(binTok, ".") || strings.Contains(binTok, "..") {
		return "", false
	}
	bin := filepath.Base(binTok)
	if bin == "" || bin == "." || bin == "/" || deniedBinaries[bin] {
		return "", false
	}

	args := tokens[idx+1:]
	for _, arg := range args {
		if containsSensitiveTarget(arg) {
			return "", false
		}
		lowArg := strings.ToLower(arg)
		// Block inline eval / exec flags across all binaries.
		if lowArg == "-c" || lowArg == "--eval" || lowArg == "-exec" ||
			lowArg == "-execdir" || lowArg == "-ok" || lowArg == "-delete" {
			return "", false
		}
	}

	return deriveSafeCommandPattern(bin, args)
}

// tokenizeSimpleShell splits a single command into words while rejecting ALL
// compound operators, pipes, redirections, subshells, backticks, $()/${}
// expansions, and unclosed quotes.
func tokenizeSimpleShell(s string) ([]string, bool) {
	var tokens []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	hasChars := false

	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch == '`' {
			return nil, false
		}
		if ch == '$' && !inSingle && i+1 < len(s) && (s[i+1] == '(' || s[i+1] == '{') {
			return nil, false
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(ch)
			}
			continue
		}
		if inDouble {
			if ch == '\\' && i+1 < len(s) {
				i++
				cur.WriteByte(s[i])
				continue
			}
			if ch == '"' {
				inDouble = false
			} else {
				cur.WriteByte(ch)
			}
			continue
		}

		switch ch {
		case '\'':
			inSingle = true
			hasChars = true
		case '"':
			inDouble = true
			hasChars = true
		case '\\':
			if i+1 >= len(s) {
				return nil, false
			}
			i++
			cur.WriteByte(s[i])
			hasChars = true
		case ';', '|', '&', '>', '<', '(', ')':
			return nil, false
		case ' ', '\t':
			if hasChars {
				tokens = append(tokens, cur.String())
				cur.Reset()
				hasChars = false
			}
		default:
			cur.WriteByte(ch)
			hasChars = true
		}
	}
	if inSingle || inDouble {
		return nil, false
	}
	if hasChars {
		tokens = append(tokens, cur.String())
	}
	return tokens, true
}

func containsSensitiveTarget(s string) bool {
	if s == "" {
		return false
	}
	low := strings.ToLower(s)
	// Reject parent-directory traversal segments.
	for _, seg := range strings.FieldsFunc(low, func(r rune) bool {
		return r == '/' || r == '\\' || r == ':' || r == '=' || r == ','
	}) {
		if seg == ".." || seg == ".env" || strings.HasPrefix(seg, ".env.") ||
			seg == ".ssh" || seg == ".aws" || seg == ".gnupg" || seg == ".kube" ||
			seg == ".bridge" || seg == ".netrc" || seg == ".npmrc" || seg == ".pypirc" ||
			seg == "id_rsa" || seg == "id_ed25519" {
			return true
		}
	}
	if strings.Contains(low, "/etc/passwd") ||
		strings.Contains(low, "/etc/shadow") ||
		strings.Contains(low, "credential") ||
		strings.Contains(low, "private_key") ||
		strings.Contains(low, "api_key") ||
		strings.Contains(low, "apikey") ||
		strings.Contains(low, "secret") ||
		strings.Contains(low, "password") {
		return true
	}
	return false
}

func deriveSafeCommandPattern(bin string, args []string) (string, bool) {
	switch bin {
	case "git":
		subIdx := 0
		for subIdx < len(args) {
			a := args[subIdx]
			if a == "-C" {
				if subIdx+1 >= len(args) || containsSensitiveTarget(args[subIdx+1]) {
					return "", false
				}
				subIdx += 2
				continue
			}
			if a == "--no-pager" || a == "-p" {
				subIdx++
				continue
			}
			break
		}
		if subIdx >= len(args) {
			return "", false
		}
		sub := args[subIdx]
		rest := args[subIdx+1:]
		switch sub {
		case "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "grep", "describe", "shortlog":
			return "git " + sub, true
		case "worktree":
			if len(rest) > 0 && rest[0] == "list" {
				return "git worktree list", true
			}
			return "", false
		case "branch":
			for _, r := range rest {
				if r != "--show-current" && r != "-a" && r != "-l" && r != "--list" && r != "-v" && r != "-vv" {
					return "", false
				}
			}
			return "git branch", true
		default:
			return "", false
		}

	case "go":
		if len(args) == 0 {
			return "", false
		}
		sub := args[0]
		switch sub {
		case "test", "vet", "build", "list", "version", "env", "doc", "fmt":
			for _, a := range args[1:] {
				if a == "-exec" || strings.HasPrefix(a, "-exec=") {
					return "", false
				}
			}
			return "go " + sub, true
		default:
			return "", false
		}

	case "node":
		for _, a := range args {
			if a == "-e" || a == "--eval" || a == "-p" || a == "--print" {
				return "", false
			}
		}
		if len(args) > 0 && args[0] == "--test" {
			return "node --test", true
		}
		return "", false

	case "npm", "pnpm", "yarn", "bun":
		if len(args) == 0 {
			return "", false
		}
		if args[0] == "test" {
			return bin + " test", true
		}
		if args[0] == "run" && len(args) >= 2 {
			switch args[1] {
			case "test", "lint", "typecheck", "check", "build":
				return bin + " run " + args[1], true
			}
		}
		return "", false

	case "cargo":
		if len(args) == 0 {
			return "", false
		}
		switch args[0] {
		case "test", "check", "clippy":
			return "cargo " + args[0], true
		}
		return "", false

	case "make":
		if len(args) == 0 {
			return "", false
		}
		targets := []string{}
		for i := 0; i < len(args); i++ {
			a := args[i]
			if a == "-C" {
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if strings.HasPrefix(a, "-") {
				continue
			}
			switch a {
			case "test", "check", "compile", "checkdoc", "lint", "vet":
				targets = append(targets, a)
			default:
				return "", false
			}
		}
		if len(targets) == 0 {
			return "", false
		}
		return "make " + targets[0], true

	case "tsc":
		for _, a := range args {
			if a == "--noEmit" {
				return "tsc --noEmit", true
			}
		}
		return "", false

	case "pytest":
		for _, a := range args {
			if strings.HasPrefix(a, "--pastebin") {
				return "", false
			}
		}
		return "pytest", true

	case "ruff":
		if len(args) > 0 && (args[0] == "check" || args[0] == "format") {
			if args[0] == "format" {
				hasCheck := false
				for _, a := range args[1:] {
					if a == "--check" {
						hasCheck = true
					}
				}
				if !hasCheck {
					return "", false
				}
			}
			return "ruff " + args[0], true
		}
		return "", false

	case "mypy", "eslint", "shellcheck":
		return bin, true

	case "sed":
		for _, a := range args {
			if a == "-i" || strings.HasPrefix(a, "-i") || a == "--in-place" || strings.HasPrefix(a, "--in-place=") {
				return "", false
			}
		}
		return "sed", true

	case "find":
		for _, a := range args {
			low := strings.ToLower(a)
			if low == "-exec" || low == "-execdir" || low == "-ok" || low == "-okdir" ||
				low == "-delete" || strings.HasPrefix(low, "-fprint") || strings.HasPrefix(low, "-fls") {
				return "", false
			}
		}
		return "find", true

	case "ls", "pwd", "whoami", "uname", "date", "wc", "head", "tail", "cat",
		"stat", "file", "which", "echo", "printf", "rg", "grep", "du", "df",
		"ps", "jq", "diff", "sort", "uniq", "cut", "tr", "basename", "dirname",
		"realpath", "shasum", "sha256sum", "md5":
		return bin, true
	}

	return "", false
}
