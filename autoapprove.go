package main

// autoapprove.go — learned smart auto-approve for safe, project-scoped
// permission prompts across terminal (v1) and structured semantic (v2) lanes.
// Enforces:
//   - bare trusted executable names with zero leading environment overrides,
//   - canonical project-root containment (including symlink resolution) for
//     every read-only tool and file/directory argument,
//   - strict read-only per-command flag/subcommand grammars (rejecting mutating
//     or output-writing flags like `go env -w`, `go fmt`, `git diff --output`,
//     `sort -o`, `uniq IN OUT`, `rg --pre`, `find -fprint/-delete/-exec`),
//   - per-contact loop circuit-breaker (max 5 consecutive auto-approvals in 2m
//     without an intervening reply or human send),
//   - quiet collapsed `auto-approved` feed chips with 1-tap Revoke and full
//     wipe on `bridge lockdown`.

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

func isAutoApproveInflight(contactID, sig string) bool {
	if contactID == "" || sig == "" {
		return false
	}
	autoApproveMu.Lock()
	defer autoApproveMu.Unlock()
	return autoApproveInflight[contactID] == sig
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

func recordApprovedCandidate(cand safePromptCandidate, forceLearn bool) *AutoApproveRule {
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

// recordApprovedPrompt records a human affirmative approval ("1" or "2") on c's
// open terminal prompt snapshot.
func recordApprovedPrompt(c *Contact, snapshot string, forceLearn bool) *AutoApproveRule {
	if c == nil || snapshot == "" {
		return nil
	}
	cand, ok := extractSafePromptCandidate(c, snapshot)
	if !ok {
		return nil
	}
	return recordApprovedCandidate(cand, forceLearn)
}

// recordApprovedSemanticPrompt records a human affirmative approval on a
// protocol-v2 structured semantic approval request.
func recordApprovedSemanticPrompt(c *Contact, pending semanticApproval, forceLearn bool) *AutoApproveRule {
	if c == nil {
		return nil
	}
	cand, ok := extractSafeSemanticCandidate(c, pending.Command, pending.Cwd, pending.Kind, pending.Permissions)
	if !ok {
		return nil
	}
	return recordApprovedCandidate(cand, forceLearn)
}

func matchAutoApproveCandidate(c *Contact, cand safePromptCandidate, sig string) (*AutoApproveRule, bool) {
	id := autoApproveRuleID(cand.ProjectDir, cand.Kind, cand.Pattern)
	now := promptNow()

	autoApproveMu.Lock()
	defer autoApproveMu.Unlock()

	if !autoApproveEnabled {
		return nil, false
	}
	if inflightSig, busy := autoApproveInflight[c.ID]; busy {
		if inflightSig == sig {
			return nil, true
		}
		return nil, false
	}
	rule := autoApproveRules[id]
	if rule == nil || !rule.Graduated || !rule.Enabled {
		return nil, false
	}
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

func matchAutoApproveRule(c *Contact, snapshot, sig string) (*AutoApproveRule, bool) {
	if c == nil || c.Status != "live" || snapshot == "" {
		return nil, false
	}
	cand, ok := extractSafePromptCandidate(c, snapshot)
	if !ok {
		return nil, false
	}
	return matchAutoApproveCandidate(c, cand, sig)
}

// tryAutoApprovePrompt intercepts terminal raiseOrRefreshPrompt when an active
// learned rule matches.
func tryAutoApprovePrompt(c *Contact, snapshot, caption, sig string) bool {
	rule, handled := matchAutoApproveRule(c, snapshot, sig)
	if !handled {
		return false
	}
	if rule == nil {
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

// tryAutoApproveSemanticPrompt intercepts structured protocol-v2
// SemanticEventApprovalRequested events when an active learned rule matches.
func tryAutoApproveSemanticPrompt(c *Contact, ev SemanticEvent, caption, body string) bool {
	if c == nil || c.Status != "live" || ev.RequestID == "" {
		return false
	}
	cand, ok := extractSafeSemanticCandidate(c, ev.Command, ev.Cwd, ev.ApprovalKind, ev.Permissions)
	if !ok {
		return false
	}
	sig := "sem:" + ev.RequestID
	rule, handled := matchAutoApproveCandidate(c, cand, sig)
	if !handled {
		return false
	}
	if rule == nil {
		return true
	}

	autoApproveWG.Add(1)
	go func(contact *Contact, r AutoApproveRule, capLine, bodyText, signature string) {
		defer autoApproveWG.Done()
		defer func() {
			autoApproveMu.Lock()
			if autoApproveInflight[contact.ID] == signature {
				delete(autoApproveInflight, contact.ID)
			}
			autoApproveMu.Unlock()
		}()

		if err := deliverLegacySemanticApproval(contact, "1"); err != nil {
			audit("auto-approve-failed", contact.Name+": "+err.Error(), "daemon")
			registry.MarkPrompt(contact.ID, capLine)
			Emit("attention", contact.ID, contact.Name, bodyText)
			notifyPush(contact.Name+" needs you", capLine, "attn-"+contact.ID, contact.ID)
			markAttnPushed(contact.ID)
			return
		}
		audit("auto-approve", contact.Name+" <- accept ("+r.Pattern+")", "daemon")
		emitEvent(Event{
			Type:        "auto-approved",
			Agent:       contact.ID,
			Name:        contact.Name,
			Text:        capLine,
			RuleID:      r.ID,
			RulePattern: r.Label,
		})
	}(c, *rule, caption, body, sig)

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
// Canonical Project-Root Path Containment (with Symlink Resolution)
// ---------------------------------------------------------------------------

func resolvePathWithExistingAncestor(absPath string) (string, bool) {
	cleaned := filepath.Clean(absPath)
	if !filepath.IsAbs(cleaned) {
		return "", false
	}
	cur := cleaned
	var suffix []string
	for {
		fi, err := os.Lstat(cur)
		if err == nil {
			resolved, evalErr := filepath.EvalSymlinks(cur)
			if evalErr != nil {
				if fi.Mode()&os.ModeSymlink != 0 {
					return "", false
				}
				return "", false
			}
			for i := len(suffix) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, suffix[i])
			}
			return filepath.Clean(resolved), true
		}
		if !os.IsNotExist(err) {
			return "", false
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			res := cur
			for i := len(suffix) - 1; i >= 0; i-- {
				res = filepath.Join(res, suffix[i])
			}
			return filepath.Clean(res), true
		}
		suffix = append(suffix, filepath.Base(cur))
		cur = parent
	}
}

func canonicalHomeRoot() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	if resolved, ok := resolvePathWithExistingAncestor(home); ok {
		return resolved
	}
	return filepath.Clean(home)
}

func canonicalAutoApproveProjectRoot(rawDir string) (string, bool) {
	p := canonicalProjectDir(rawDir)
	if p == "" || !filepath.IsAbs(p) {
		return "", false
	}
	resolved, ok := resolvePathWithExistingAncestor(p)
	if !ok || resolved == "" || resolved == "/" {
		return "", false
	}
	if home := canonicalHomeRoot(); home != "" && resolved == home {
		return "", false
	}
	return resolved, true
}

func expandTargetPath(baseDir, raw string) (string, bool) {
	t := strings.TrimSpace(raw)
	if t == "" || strings.Contains(t, "://") {
		return "", false
	}
	for i := 0; i < len(t); i++ {
		if t[i] < 0x20 || t[i] == 0x7f {
			return "", false
		}
	}
	if t == "~" || strings.HasPrefix(t, "~/") {
		home := canonicalHomeRoot()
		if home == "" {
			return "", false
		}
		if t == "~" {
			t = home
		} else {
			t = filepath.Join(home, t[2:])
		}
	} else if strings.HasPrefix(t, "~") {
		// Reject ~otheruser expansion.
		return "", false
	}
	if filepath.IsAbs(t) {
		return filepath.Clean(t), true
	}
	if baseDir == "" || !filepath.IsAbs(baseDir) {
		return "", false
	}
	return filepath.Join(baseDir, t), true
}

func resolveSubdirInsideProject(projRoot, baseDir, rawTarget string) (string, bool) {
	if projRoot == "" || containsSensitiveTarget(rawTarget) {
		return "", false
	}
	absTarget, ok := expandTargetPath(baseDir, rawTarget)
	if !ok {
		return "", false
	}
	realTarget, ok := resolvePathWithExistingAncestor(absTarget)
	if !ok || containsSensitiveTarget(realTarget) {
		return "", false
	}
	if realTarget == projRoot || strings.HasPrefix(realTarget, projRoot+string(filepath.Separator)) {
		return realTarget, true
	}
	return "", false
}

func isPathInsideProject(projRoot, baseDir, rawTarget string) bool {
	_, ok := resolveSubdirInsideProject(projRoot, baseDir, rawTarget)
	return ok
}

// isGlobOrPathInsideProject strips trailing wildcard segments (e.g. "test/*.js"
// -> "test") and verifies the static target directory/path stays inside projRoot
// with no escaping ".." segments.
func isGlobOrPathInsideProject(projRoot, baseDir, raw string) bool {
	t := strings.TrimSpace(raw)
	if t == "" || containsSensitiveTarget(t) {
		return false
	}
	wildcardIdx := strings.IndexAny(t, "*?[")
	if wildcardIdx < 0 {
		return isPathInsideProject(projRoot, baseDir, t)
	}
	// Reject any ".." anywhere after a wildcard too (e.g. "*/../../etc/passwd").
	for _, seg := range strings.Split(strings.ReplaceAll(t, "\\", "/"), "/") {
		if seg == ".." {
			return false
		}
	}
	prefix := t[:wildcardIdx]
	if slash := strings.LastIndex(prefix, "/"); slash >= 0 {
		prefix = prefix[:slash]
		if prefix == "" {
			prefix = "/"
		}
	} else {
		prefix = "."
	}
	return isPathInsideProject(projRoot, baseDir, prefix)
}

// ---------------------------------------------------------------------------
// Prompt Subject Extraction & Strict Safety Classifier
// ---------------------------------------------------------------------------

var (
	numberedOptLineRe = regexp.MustCompile(`^\s*(?:[❯›>]\s*)?([1-4])\.\s*(.+?)\s*$`)
	claudeToolStartRe = regexp.MustCompile(`^[⏺\s]*([A-Z][A-Za-z0-9_]*)\((.*)$`)
	wantsToRunRe      = regexp.MustCompile(`(?i)\bwants to run:\s*(.+)$`)
	envVarNameRe      = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)
)

func extractSafeSemanticCandidate(c *Contact, cmd, cwd, kind string, perms json.RawMessage) (safePromptCandidate, bool) {
	var zero safePromptCandidate
	if c == nil || strings.TrimSpace(cmd) == "" {
		return zero, false
	}
	// Never auto-approve elevated permission profile requests.
	if strings.EqualFold(strings.TrimSpace(kind), "permissions") {
		return zero, false
	}
	if trimmedPerms := strings.TrimSpace(string(perms)); trimmedPerms != "" && trimmedPerms != "null" && trimmedPerms != "{}" {
		return zero, false
	}
	projRoot, ok := canonicalAutoApproveProjectRoot(c.Directory)
	if !ok {
		return zero, false
	}
	baseDir := projRoot
	if strings.TrimSpace(cwd) != "" {
		sub, okSub := resolveSubdirInsideProject(projRoot, projRoot, cwd)
		if !okSub {
			return zero, false
		}
		baseDir = sub
	}
	pat, ok := classifySafeShellCommandInProject(cmd, projRoot, baseDir)
	if !ok {
		return zero, false
	}
	return safePromptCandidate{
		ProjectDir:  projRoot,
		ProjectName: projectDisplayName(projRoot),
		Kind:        "cmd",
		Pattern:     pat,
		Label:       pat,
	}, true
}

func extractSafePromptCandidate(c *Contact, snapshot string) (safePromptCandidate, bool) {
	var zero safePromptCandidate
	if c == nil {
		return zero, false
	}
	projRoot, okProj := canonicalAutoApproveProjectRoot(c.Directory)
	if !okProj {
		return zero, false
	}
	projName := projectDisplayName(projRoot)

	lines := promptTailWindow(snapshot, 26)
	if len(lines) == 0 {
		return zero, false
	}
	tailLow := strings.ToLower(strings.Join(lines, "\n"))
	if strings.Contains(tailLow, "accessing workspace:") ||
		strings.Contains(tailLow, "do you trust") ||
		strings.Contains(tailLow, "yes, i trust") {
		return zero, false
	}

	// Verify active numbered option 1 literally starts with "Yes".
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

	// Structured semantic approval card format ("Command: ..." / "Directory: ..."):
	// does not carry a terminal cursor character when emitted via semantic.go,
	// while terminal snapshots must satisfy looksLikePrompt(snapshot).
	if cand, handled := extractFormattedSemanticCardCandidate(lines[:opt1Idx], projRoot, projName); handled {
		return cand, cand.Pattern != ""
	}
	if !looksLikePrompt(snapshot) {
		return zero, false
	}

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

	// 1. Antigravity: "Requesting permission for:\n   <full multi-line command>"
	for i := endIdx - 1; i >= 0; i-- {
		if strings.Contains(strings.ToLower(lines[i]), "requesting permission for:") {
			full := joinNonEmptyLines(lines[i+1 : endIdx])
			pat, ok := classifySafeShellCommandInProject(full, projRoot, projRoot)
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projRoot, ProjectName: projName,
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
			pat, ok := classifySafeShellCommandInProject(strings.Join(parts, " "), projRoot, projRoot)
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projRoot, ProjectName: projName,
				Kind: "cmd", Pattern: pat, Label: pat,
			}, true
		}
	}

	// 3. Claude tool header: "⏺ Bash(...)" or "⏺ Read(...)"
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
			pat, ok := classifySafeShellCommandInProject(inner, projRoot, projRoot)
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projRoot, ProjectName: projName,
				Kind: "cmd", Pattern: pat, Label: pat,
			}, true
		}
		if validateSafeReadToolArgs(toolName, inner, projRoot) {
			return safePromptCandidate{
				ProjectDir: projRoot, ProjectName: projName,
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
			pat, ok := classifySafeShellCommandInProject(strings.Join(parts, " "), projRoot, projRoot)
			if !ok {
				return zero, false
			}
			return safePromptCandidate{
				ProjectDir: projRoot, ProjectName: projName,
				Kind: "cmd", Pattern: pat, Label: pat,
			}, true
		}
	}

	return zero, false
}

// extractFormattedSemanticCardCandidate parses formatSemanticApproval output:
//
//	<caption>
//	Command: <cmd>       (optional when caption itself is the command)
//	Directory: <cwd>     (optional)
func extractFormattedSemanticCardCandidate(headerLines []string, projRoot, projName string) (safePromptCandidate, bool) {
	var zero safePromptCandidate
	cmd := ""
	cwd := ""
	hasSemanticChrome := false
	nonEmpty := []string{}
	for _, ln := range headerLines {
		t := strings.TrimSpace(ln)
		if t == "" {
			continue
		}
		if strings.HasPrefix(t, "Command: ") {
			cmd = strings.TrimSpace(strings.TrimPrefix(t, "Command: "))
			hasSemanticChrome = true
			continue
		}
		if strings.HasPrefix(t, "Directory: ") {
			cwd = strings.TrimSpace(strings.TrimPrefix(t, "Directory: "))
			hasSemanticChrome = true
			continue
		}
		nonEmpty = append(nonEmpty, t)
	}
	if !hasSemanticChrome {
		return zero, false
	}
	if cmd == "" && len(nonEmpty) == 1 {
		cmd = nonEmpty[0]
	}
	if cmd == "" {
		return zero, true
	}
	baseDir := projRoot
	if cwd != "" {
		sub, okSub := resolveSubdirInsideProject(projRoot, projRoot, cwd)
		if !okSub {
			return zero, true
		}
		baseDir = sub
	}
	pat, ok := classifySafeShellCommandInProject(cmd, projRoot, baseDir)
	if !ok {
		return zero, true
	}
	return safePromptCandidate{
		ProjectDir: projRoot, ProjectName: projName,
		Kind: "cmd", Pattern: pat, Label: pat,
	}, true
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

// validateSafeReadToolArgs enforces canonical project-root containment on
// Read / LS / View / Glob / Grep tool invocations.
func validateSafeReadToolArgs(toolName, inner, projRoot string) bool {
	switch toolName {
	case "Read", "LS", "View", "Glob", "Grep":
	default:
		return false
	}
	arg := strings.TrimSpace(inner)
	if arg == "" || len(arg) > 300 || containsSensitiveTarget(arg) {
		return false
	}
	if strings.ContainsAny(arg, "`\r\n") || strings.Contains(arg, "$(") || strings.Contains(arg, "${") {
		return false
	}

	// Split comma-separated fields respecting single/double quotes so both bare
	// `Read(internal/foo.go)` and `Grep(pattern="foo", path="internal")` parse.
	fields, ok := splitToolFields(arg)
	if !ok || len(fields) == 0 {
		return false
	}

	switch toolName {
	case "Read", "LS", "View":
		checkedPath := false
		for _, f := range fields {
			k, v, hasKey := splitToolKeyValue(f)
			if hasKey {
				switch k {
				case "file_path", "path", "directory", "dir", "target":
					if !isPathInsideProject(projRoot, projRoot, v) {
						return false
					}
					checkedPath = true
				case "offset", "limit", "start_line", "end_line":
					// harmless integer windowing params
				default:
					return false
				}
			} else {
				if !isPathInsideProject(projRoot, projRoot, v) {
					return false
				}
				checkedPath = true
			}
		}
		return checkedPath

	case "Glob":
		checked := false
		for _, f := range fields {
			k, v, hasKey := splitToolKeyValue(f)
			if hasKey {
				switch k {
				case "pattern", "glob", "path", "directory", "dir":
					if !isGlobOrPathInsideProject(projRoot, projRoot, v) {
						return false
					}
					checked = true
				default:
					return false
				}
			} else {
				if !isGlobOrPathInsideProject(projRoot, projRoot, v) {
					return false
				}
				checked = true
			}
		}
		return checked

	case "Grep":
		for i, f := range fields {
			k, v, hasKey := splitToolKeyValue(f)
			if hasKey {
				switch k {
				case "path", "directory", "dir", "file_path", "include", "glob":
					if !isGlobOrPathInsideProject(projRoot, projRoot, v) {
						return false
					}
				case "pattern", "query", "type", "output_mode", "case_insensitive":
					// non-path search pattern/options
				default:
					return false
				}
			} else if i > 0 {
				// 1st positional arg is pattern; 2nd+ positional args are target paths.
				if !isGlobOrPathInsideProject(projRoot, projRoot, v) {
					return false
				}
			}
		}
		return true
	}
	return false
}

func splitToolFields(s string) ([]string, bool) {
	var fields []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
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
		case '"':
			inDouble = true
		case ',':
			if t := strings.TrimSpace(cur.String()); t != "" {
				fields = append(fields, t)
			}
			cur.Reset()
		default:
			cur.WriteByte(ch)
		}
	}
	if inSingle || inDouble {
		return nil, false
	}
	if t := strings.TrimSpace(cur.String()); t != "" {
		fields = append(fields, t)
	}
	return fields, true
}

func splitToolKeyValue(field string) (string, string, bool) {
	for _, sep := range []string{"=", ":"} {
		idx := strings.Index(field, sep)
		if idx <= 0 {
			continue
		}
		// Do not misparse Windows drive or git "HEAD:path" as a named parameter:
		// tool parameter names are lowercase snake_case identifiers.
		key := strings.TrimSpace(field[:idx])
		validKey := len(key) > 0
		for i := 0; i < len(key); i++ {
			c := key[i]
			if !((c >= 'a' && c <= 'z') || c == '_') {
				validKey = false
				break
			}
		}
		if validKey {
			val := strings.Trim(strings.TrimSpace(field[idx+1:]), `"'`)
			return key, val, true
		}
	}
	return "", strings.Trim(strings.TrimSpace(field), `"'`), false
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
	"eval": true, "exec": true, "source": true, "xargs": true, "nohup": true, "env": true,
	"tmux": true, "screen": true, "crontab": true, "at": true,
	"python": true, "python3": true, "perl": true, "ruby": true, "php": true, "lua": true, "awk": true, "sed": true,
}

func classifySafeShellCommandInProject(raw, projRoot, baseDir string) (string, bool) {
	if projRoot == "" {
		return "", false
	}
	if resolvedRoot, ok := resolvePathWithExistingAncestor(projRoot); ok {
		projRoot = resolvedRoot
	}
	if baseDir == "" {
		baseDir = projRoot
	} else if resolvedBase, ok := resolvePathWithExistingAncestor(baseDir); ok {
		baseDir = resolvedBase
	}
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

	// WD-B1: Reject ALL leading VAR=val environment assignments and require a
	// bare trusted executable name with zero path separators ('/' or '\') and no
	// leading dot. This prevents `/tmp/git diff`, `./git`, `GIT_EXTERNAL_DIFF=...`,
	// `GOFLAGS=-exec=...`, and `NODE_PATH=...` bypasses.
	bin := tokens[0]
	if bin == "" || strings.Contains(bin, "=") || strings.ContainsAny(bin, "/\\") ||
		strings.HasPrefix(bin, ".") || deniedBinaries[bin] {
		return "", false
	}

	args := tokens[1:]
	for _, arg := range args {
		if containsSensitiveTarget(arg) {
			return "", false
		}
	}

	return deriveSafeCommandPatternInProject(bin, args, projRoot, baseDir)
}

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
	if strings.Contains(low, ".git/hooks") || strings.Contains(low, ".git/config") {
		return true
	}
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

func hasOnlyShortFlags(arg, allowedChars string) bool {
	if len(arg) < 2 || arg[0] != '-' || arg[1] == '-' {
		return false
	}
	for i := 1; i < len(arg); i++ {
		if !strings.ContainsRune(allowedChars, rune(arg[i])) {
			return false
		}
	}
	return true
}

var allowedGitFlags = map[string]bool{
	"-s": true, "--short": true, "-b": true, "--branch": true, "--porcelain": true,
	"--porcelain=v1": true, "--porcelain=v2": true, "-u": true, "-uno": true,
	"-unormal": true, "-uall": true, "--untracked-files": true, "--ignored": true,
	"--stat": true, "--numstat": true, "--shortstat": true, "--name-only": true,
	"--name-status": true, "--summary": true, "--check": true, "--cached": true,
	"--staged": true, "--no-color": true, "--color=never": true, "--oneline": true,
	"--graph": true, "--decorate": true, "--all": true, "-p": true, "-w": true,
	"-q": true, "--quiet": true, "-v": true, "-r": true, "-d": true, "-t": true,
	"-c": true, "-m": true, "-l": true, "--long": true, "--abbrev-commit": true,
	"--verify": true, "--abbrev-ref": true, "--show-toplevel": true,
	"--is-inside-work-tree": true, "--others": true, "--modified": true,
	"--deleted": true, "--exclude-standard": true, "--full-name": true,
	"-n": true, "-i": true, "-F": true, "-E": true, "-P": true, "-L": true,
	"-h": true, "-H": true, "-I": true, "--line-number": true, "--ignore-case": true,
	"--fixed-strings": true, "--files-with-matches": true, "--count": true,
	"--untracked": true, "--tags": true, "--always": true, "--dirty": true,
	"--exact-match": true, "-e": true, "-A": true, "-B": true, "-C": true,
}

var gitDigitsFlagRe = regexp.MustCompile(`^-(?:n|U)?\d+$`)

func isAllowedGitFlag(sub, arg string) bool {
	if sub != "ls-files" && arg == "-o" {
		return false
	}
	if sub == "ls-files" && arg == "-o" {
		return true
	}
	if allowedGitFlags[arg] || gitDigitsFlagRe.MatchString(arg) {
		return true
	}
	for _, pfx := range []string{
		"--max-count=", "--unified=", "--pretty=", "--format=",
		"--since=", "--until=", "--author=", "--grep=", "--abbrev=",
	} {
		if strings.HasPrefix(arg, pfx) {
			return true
		}
	}
	return false
}

func validateGitArgInProject(sub, projRoot, baseDir, arg string, afterDoubleDash bool) bool {
	if arg == "" || strings.HasPrefix(arg, ":(") {
		return false
	}
	if afterDoubleDash {
		return isGlobOrPathInsideProject(projRoot, baseDir, arg)
	}
	if strings.HasPrefix(arg, "-") {
		return isAllowedGitFlag(sub, arg)
	}
	// Commit:path syntax like "HEAD:internal/foo.go"
	if colon := strings.Index(arg, ":"); colon >= 0 {
		pathPart := arg[colon+1:]
		if pathPart == "" {
			return true
		}
		return isPathInsideProject(projRoot, baseDir, pathPart)
	}
	// Explicit path-like tokens (leading '/', '~', '.') must live in projRoot.
	if strings.HasPrefix(arg, "/") || strings.HasPrefix(arg, "~") || strings.HasPrefix(arg, ".") {
		return isGlobOrPathInsideProject(projRoot, baseDir, arg)
	}
	return true
}

func deriveSafeCommandPatternInProject(bin string, args []string, projRoot, baseDir string) (string, bool) {
	switch bin {
	case "git":
		subIdx := 0
		for subIdx < len(args) {
			a := args[subIdx]
			if a == "-C" {
				if subIdx+1 >= len(args) {
					return "", false
				}
				subDir, okSub := resolveSubdirInsideProject(projRoot, baseDir, args[subIdx+1])
				if !okSub {
					return "", false
				}
				baseDir = subDir
				subIdx += 2
				continue
			}
			if a == "--no-pager" {
				subIdx++
				continue
			}
			// Reject all other pre-subcommand git flags (-c, --git-dir, --exec-path, etc.).
			if strings.HasPrefix(a, "-") {
				return "", false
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
			afterDD := false
			for _, r := range rest {
				if r == "--" {
					afterDD = true
					continue
				}
				if !validateGitArgInProject(sub, projRoot, baseDir, r, afterDD) {
					return "", false
				}
			}
			return "git " + sub, true
		case "worktree":
			if len(rest) == 1 && rest[0] == "list" {
				return "git worktree list", true
			}
			if len(rest) == 2 && rest[0] == "list" && rest[1] == "--porcelain" {
				return "git worktree list", true
			}
			return "", false
		case "branch":
			for _, r := range rest {
				switch r {
				case "--show-current", "-a", "-l", "--list", "-v", "-vv", "-r", "--remotes":
				default:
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
		rest := args[1:]
		switch sub {
		case "version":
			if len(rest) != 0 {
				return "", false
			}
			return "go version", true

		case "env":
			// WD-B3: allow ONLY `-json` and bare uppercase variable names;
			// reject `-w`, `-u`, and `KEY=VAL`.
			for _, a := range rest {
				if a == "-json" {
					continue
				}
				if !envVarNameRe.MatchString(a) {
					return "", false
				}
			}
			return "go env", true

		case "doc":
			for _, a := range rest {
				switch a {
				case "-all", "-cmd", "-short", "-src", "-u":
					continue
				}
				if strings.HasPrefix(a, "-") {
					return "", false
				}
				if strings.HasPrefix(a, "/") || strings.HasPrefix(a, "~") || strings.HasPrefix(a, ".") {
					if !isPathInsideProject(projRoot, baseDir, a) {
						return "", false
					}
				}
			}
			return "go doc", true

		case "test", "vet", "list":
			for i := 0; i < len(rest); i++ {
				a := rest[i]
				switch a {
				case "-v", "-race", "-short", "-failfast", "-vet=off", "-json", "-e", "-deps", "-test":
					continue
				case "-run", "-bench", "-skip", "-count", "-timeout", "-parallel", "-tags", "-f", "-m":
					if i+1 >= len(rest) {
						return "", false
					}
					i++
					continue
				}
				if strings.HasPrefix(a, "-run=") || strings.HasPrefix(a, "-bench=") ||
					strings.HasPrefix(a, "-skip=") || strings.HasPrefix(a, "-count=") ||
					strings.HasPrefix(a, "-timeout=") || strings.HasPrefix(a, "-parallel=") ||
					strings.HasPrefix(a, "-tags=") || strings.HasPrefix(a, "-f=") {
					continue
				}
				if strings.HasPrefix(a, "-") {
					return "", false
				}
				pkg := strings.TrimSuffix(a, "/...")
				if pkg == "" || pkg == "..." {
					pkg = "."
				}
				if !isPathInsideProject(projRoot, baseDir, pkg) {
					return "", false
				}
			}
			return "go " + sub, true

		default:
			return "", false
		}

	case "node":
		if len(args) == 0 || args[0] != "--test" {
			return "", false
		}
		for i := 1; i < len(args); i++ {
			a := args[i]
			if a == "--test-only" || a == "--test-reporter=spec" || a == "--test-reporter=tap" || a == "--test-reporter=dot" ||
				strings.HasPrefix(a, "--test-name-pattern=") {
				continue
			}
			if a == "--test-name-pattern" {
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if strings.HasPrefix(a, "-") {
				return "", false
			}
			if !isGlobOrPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return "node --test", true

	case "npm", "pnpm", "yarn", "bun":
		if len(args) == 1 && args[0] == "test" {
			return bin + " test", true
		}
		if len(args) == 2 && args[0] == "run" {
			switch args[1] {
			case "test", "lint", "typecheck", "check":
				return bin + " run " + args[1], true
			}
		}
		return "", false

	case "cargo":
		if len(args) == 0 {
			return "", false
		}
		sub := args[0]
		if sub != "test" && sub != "check" && sub != "clippy" {
			return "", false
		}
		for i := 1; i < len(args); i++ {
			a := args[i]
			switch a {
			case "--lib", "--bins", "--tests", "--all-targets", "--workspace", "-q", "--quiet", "-v", "--", "--nocapture":
				continue
			case "-p", "--package", "--test", "--bin":
				if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") {
					return "", false
				}
				i++
				continue
			}
			return "", false
		}
		return "cargo " + sub, true

	case "make":
		if len(args) == 0 {
			return "", false
		}
		targets := []string{}
		for i := 0; i < len(args); i++ {
			a := args[i]
			if strings.Contains(a, "=") {
				return "", false
			}
			if a == "-C" {
				if i+1 >= len(args) {
					return "", false
				}
				subDir, okSub := resolveSubdirInsideProject(projRoot, baseDir, args[i+1])
				if !okSub {
					return "", false
				}
				baseDir = subDir
				i++
				continue
			}
			if a == "-n" || a == "--dry-run" || a == "-s" || a == "-q" {
				continue
			}
			if strings.HasPrefix(a, "-") {
				return "", false
			}
			switch a {
			case "test", "check", "checkdoc", "lint", "vet":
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
		hasNoEmit := false
		for i := 0; i < len(args); i++ {
			a := args[i]
			switch a {
			case "--noEmit":
				hasNoEmit = true
			case "--pretty", "--strict", "--skipLibCheck":
			case "-p", "--project":
				if i+1 >= len(args) || !isPathInsideProject(projRoot, baseDir, args[i+1]) {
					return "", false
				}
				i++
			default:
				if strings.HasPrefix(a, "-") || !isPathInsideProject(projRoot, baseDir, a) {
					return "", false
				}
			}
		}
		if !hasNoEmit {
			return "", false
		}
		return "tsc --noEmit", true

	case "pytest":
		for i := 0; i < len(args); i++ {
			a := args[i]
			switch a {
			case "-q", "-v", "-vv", "-x", "-s":
				continue
			case "-k", "-m":
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if strings.HasPrefix(a, "-k=") || strings.HasPrefix(a, "--maxfail=") {
				continue
			}
			if strings.HasPrefix(a, "-") {
				return "", false
			}
			target := a
			if idx := strings.Index(target, "::"); idx >= 0 {
				target = target[:idx]
			}
			if target != "" && !isGlobOrPathInsideProject(projRoot, baseDir, target) {
				return "", false
			}
		}
		return "pytest", true

	case "ruff":
		if len(args) == 0 {
			return "", false
		}
		sub := args[0]
		if sub != "check" && sub != "format" {
			return "", false
		}
		hasCheck := sub == "check"
		for _, a := range args[1:] {
			if sub == "format" && a == "--check" {
				hasCheck = true
				continue
			}
			if a == "-q" || a == "-v" || a == "--preview" ||
				strings.HasPrefix(a, "--select=") || strings.HasPrefix(a, "--ignore=") {
				continue
			}
			if strings.HasPrefix(a, "-") || !isGlobOrPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		if !hasCheck {
			return "", false
		}
		return "ruff " + sub, true

	case "mypy", "eslint", "shellcheck":
		for _, a := range args {
			if a == "-q" || a == "-v" || a == "--strict" || a == "--no-error-summary" ||
				strings.HasPrefix(a, "--max-warnings=") || a == "-x" || strings.HasPrefix(a, "-s=") {
				continue
			}
			if strings.HasPrefix(a, "-") || !isGlobOrPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return bin, true

	case "find":
		i := 0
		for i < len(args) && !strings.HasPrefix(args[i], "-") {
			if args[i] == "!" || !isPathInsideProject(projRoot, baseDir, args[i]) {
				return "", false
			}
			i++
		}
		for ; i < len(args); i++ {
			a := args[i]
			switch a {
			case "-print", "-print0", "-empty", "-not", "-and", "-or", "-a", "-o":
				continue
			case "-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-size", "-mtime":
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			default:
				return "", false
			}
		}
		return "find", true

	case "sort":
		for i := 0; i < len(args); i++ {
			a := args[i]
			if hasOnlyShortFlags(a, "rnufhVcsb") {
				continue
			}
			if a == "-k" || a == "-t" {
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if strings.HasPrefix(a, "-k") && len(a) > 2 {
				continue
			}
			if strings.HasPrefix(a, "-") || !isPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return "sort", true

	case "uniq":
		files := 0
		for i := 0; i < len(args); i++ {
			a := args[i]
			if hasOnlyShortFlags(a, "cdui") {
				continue
			}
			if a == "-f" || a == "-s" || a == "-w" {
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if strings.HasPrefix(a, "-") {
				return "", false
			}
			files++
			if files > 1 || !isPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return "uniq", true

	case "rg", "grep":
		usedExplicitPattern := false
		filesMode := false
		pos := 0
		afterDD := false
		for i := 0; i < len(args); i++ {
			a := args[i]
			if !afterDD && a == "--" {
				afterDD = true
				continue
			}
			if !afterDD && strings.HasPrefix(a, "-") {
				if hasOnlyShortFlags(a, "niwFlcvHhrREPSIq") {
					continue
				}
				switch a {
				case "--hidden", "--no-heading", "--line-number", "--smart-case", "--fixed-strings", "--files-with-matches", "--count":
					continue
				case "--files":
					filesMode = true
					continue
				case "-e", "--regexp":
					if i+1 >= len(args) {
						return "", false
					}
					usedExplicitPattern = true
					i++
					continue
				case "-A", "-B", "-C", "-m", "-g", "--glob", "-t", "--type", "--max-count":
					if i+1 >= len(args) {
						return "", false
					}
					i++
					continue
				}
				if strings.HasPrefix(a, "--glob=") || strings.HasPrefix(a, "--type=") || strings.HasPrefix(a, "--max-count=") {
					continue
				}
				return "", false
			}
			pos++
			if pos == 1 && !usedExplicitPattern && !filesMode {
				continue // search pattern
			}
			if !isGlobOrPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return bin, true

	case "jq":
		pos := 0
		for i := 0; i < len(args); i++ {
			a := args[i]
			if hasOnlyShortFlags(a, "rceSMnjs") {
				continue
			}
			if a == "--arg" || a == "--argjson" {
				if i+2 >= len(args) {
					return "", false
				}
				i += 2
				continue
			}
			if strings.HasPrefix(a, "-") {
				return "", false
			}
			pos++
			if pos == 1 {
				continue // jq filter expression
			}
			if !isPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return "jq", true

	case "head", "tail":
		for i := 0; i < len(args); i++ {
			a := args[i]
			if a == "-q" || a == "-v" {
				continue
			}
			if a == "-n" || a == "-c" {
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if (strings.HasPrefix(a, "-n") || strings.HasPrefix(a, "-c")) && len(a) > 2 {
				continue
			}
			if len(a) > 1 && a[0] == '-' && a[1] >= '0' && a[1] <= '9' {
				continue
			}
			if strings.HasPrefix(a, "-") || !isGlobOrPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return bin, true

	case "ls", "wc", "cat", "stat", "file", "du", "diff", "realpath", "basename", "dirname", "shasum", "sha256sum", "md5":
		allowedShort := map[string]string{
			"ls":        "lahtrS1FdG",
			"wc":        "lwcLm",
			"cat":       "nbstveET",
			"stat":      "fLt",
			"file":      "bIikLNhnv",
			"du":        "shckmxd",
			"diff":      "uNrqBwbi",
			"realpath":  "eqs",
			"basename":  "a",
			"dirname":   "",
			"shasum":    "a",
			"sha256sum": "bct",
			"md5":       "qr",
		}[bin]
		for i := 0; i < len(args); i++ {
			a := args[i]
			if (bin == "shasum" && a == "-a") || (bin == "du" && a == "-d") || (bin == "stat" && a == "-f") {
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if allowedShort != "" && hasOnlyShortFlags(a, allowedShort) {
				continue
			}
			if strings.HasPrefix(a, "-") || !isGlobOrPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return bin, true

	case "cut":
		for i := 0; i < len(args); i++ {
			a := args[i]
			if a == "-s" {
				continue
			}
			if a == "-d" || a == "-f" || a == "-c" {
				if i+1 >= len(args) {
					return "", false
				}
				i++
				continue
			}
			if (strings.HasPrefix(a, "-d") || strings.HasPrefix(a, "-f") || strings.HasPrefix(a, "-c")) && len(a) > 2 {
				continue
			}
			if strings.HasPrefix(a, "-") || !isPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return "cut", true

	case "tr":
		pos := 0
		for _, a := range args {
			if hasOnlyShortFlags(a, "dscC") {
				continue
			}
			if strings.HasPrefix(a, "-") {
				return "", false
			}
			pos++
		}
		if pos < 1 || pos > 2 {
			return "", false
		}
		return "tr", true

	case "pwd":
		for _, a := range args {
			if a != "-L" && a != "-P" {
				return "", false
			}
		}
		return "pwd", true

	case "whoami":
		if len(args) != 0 {
			return "", false
		}
		return "whoami", true

	case "uname":
		for _, a := range args {
			if !hasOnlyShortFlags(a, "amnprsv") {
				return "", false
			}
		}
		return "uname", true

	case "date":
		for _, a := range args {
			if a == "-u" || strings.HasPrefix(a, "+") {
				continue
			}
			return "", false
		}
		return "date", true

	case "df":
		for _, a := range args {
			if hasOnlyShortFlags(a, "hPkTi") {
				continue
			}
			if strings.HasPrefix(a, "-") || !isPathInsideProject(projRoot, baseDir, a) {
				return "", false
			}
		}
		return "df", true

	case "which":
		if len(args) == 0 {
			return "", false
		}
		for _, a := range args {
			if a == "-a" {
				continue
			}
			if strings.HasPrefix(a, "-") || strings.ContainsAny(a, "/\\") {
				return "", false
			}
		}
		return "which", true

	case "echo", "printf":
		return bin, true
	}

	return "", false
}
