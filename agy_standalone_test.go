package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestResolveConnectTargetAgyAndClaude(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ANTIGRAVITY_HOME", "")
	t.Setenv("ANTIGRAVITY_APP_DATA_DIR", "")
	t.Setenv("CLAUDE_CODE_SESSION_ID", "")
	t.Setenv("ANTIGRAVITY_CONVERSATION_ID", "")

	convID := "da1e5225-032b-481b-9354-7205d3a6f14b"
	convDir := filepath.Join(home, ".gemini", "antigravity-cli", "brain", convID)
	if err := os.MkdirAll(filepath.Join(convDir, ".system_generated", "logs"), 0o700); err != nil {
		t.Fatal(err)
	}

	cwd := filepath.Join(home, "repo")
	if err := os.MkdirAll(cwd, 0o700); err != nil {
		t.Fatal(err)
	}

	// 1. Auto-detect agy from ANTIGRAVITY_CONVERSATION_ID when CLAUDE_CODE_SESSION_ID is empty.
	t.Setenv("ANTIGRAVITY_CONVERSATION_ID", convID)
	prov, sid, err := resolveConnectTarget(cwd, "", "")
	if err != nil {
		t.Fatalf("auto-detect agy failed: %v", err)
	}
	if prov != "agy" || sid != convID {
		t.Fatalf("got (%q, %q), want (agy, %q)", prov, sid, convID)
	}

	// 2. Explicit --provider agy --session <id> works even outside an agy shell.
	t.Setenv("ANTIGRAVITY_CONVERSATION_ID", "")
	prov, sid, err = resolveConnectTarget(cwd, "agy", convID)
	if err != nil {
		t.Fatalf("explicit agy failed: %v", err)
	}
	if prov != "agy" || sid != convID {
		t.Fatalf("got (%q, %q), want (agy, %q)", prov, sid, convID)
	}

	// 3. Reject path traversal / invalid session IDs and missing conversations.
	for _, bad := range []string{"../escape", "a/b", "-flag", "missing-conv-id"} {
		if _, _, err := resolveConnectTarget(cwd, "agy", bad); err == nil {
			t.Errorf("resolveConnectTarget(agy, %q) succeeded, want error", bad)
		}
	}

	// 4. Reject unsupported --provider.
	if _, _, err := resolveConnectTarget(cwd, "unknown-cli", convID); err == nil {
		t.Errorf("unsupported provider succeeded, want error")
	}

	// 5. Claude still wins when CLAUDE_CODE_SESSION_ID is set and --provider is omitted.
	claudeSID := "11111111-2222-3333-4444-555555555555"
	pdir := projectDir(cwd)
	if err := os.MkdirAll(pdir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, claudeSID+".jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLAUDE_CODE_SESSION_ID", claudeSID)
	t.Setenv("ANTIGRAVITY_CONVERSATION_ID", convID)
	prov, sid, err = resolveConnectTarget(cwd, "", "")
	if err != nil {
		t.Fatalf("claude auto-detect failed: %v", err)
	}
	if prov != "claude" || sid != claudeSID {
		t.Fatalf("got (%q, %q), want (claude, %q)", prov, sid, claudeSID)
	}
}

func TestAgySessionFileAndRemoteIsolation(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ANTIGRAVITY_HOME", "")
	t.Setenv("ANTIGRAVITY_APP_DATA_DIR", "")

	convID := "5855e408-1ff1-4b6e-a101-ff2ee58f5f3c"
	transcript := agyTranscriptPath(convID)
	if err := os.MkdirAll(filepath.Dir(transcript), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(transcript, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	// Standalone tmux agy contact resolves its transcript.jsonl.
	tmuxContact := &Contact{
		ID:        "c-tmux-agy",
		Name:      "standalone-agy",
		Provider:  "agy",
		SessionID: convID,
		Status:    "live",
	}
	if got := sessionFileFor(tmuxContact); got != transcript {
		t.Fatalf("sessionFileFor(tmux agy) = %q, want %q", got, transcript)
	}

	// sessionIDFromSessionFile extracts the conversation ID, NEVER "transcript".
	if got := sessionIDFromSessionFile("agy", transcript); got != convID {
		t.Fatalf("sessionIDFromSessionFile(agy) = %q, want %q", got, convID)
	}

	// Remote agy contact (e.g. Magnus) MUST NOT be tailed by daemon tail.go.
	remoteContact := &Contact{
		ID:        "c-remote-agy",
		Name:      "magnus-agy",
		Transport: "remote",
		Provider:  "agy",
		SessionID: convID,
		Status:    "live",
	}
	if got := sessionFileFor(remoteContact); got != "" {
		t.Fatalf("sessionFileFor(remote agy) = %q, want empty (avoid double replies)", got)
	}
}

func TestAgyTailPollRepliesLifecycleAndRemoteGuard(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ANTIGRAVITY_HOME", "")
	t.Setenv("ANTIGRAVITY_APP_DATA_DIR", "")

	oldRegistry := registry
	oldTails := tails
	oldLoaded := loadedTails
	oldDirty := tailsDirty
	registry = &Registry{
		contacts: map[string]*Contact{},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	tails = map[string]*tailState{}
	loadedTails = nil
	tailsDirty = false

	client := &sseClient{ch: make(chan string, 32)}
	addSSEClient(client)
	t.Cleanup(func() {
		removeSSEClient(client)
		registry = oldRegistry
		tails = oldTails
		loadedTails = oldLoaded
		tailsDirty = oldDirty
	})

	convID := "11112222-3333-4444-5555-666677778888"
	transcript := agyTranscriptPath(convID)
	if err := os.MkdirAll(filepath.Dir(transcript), 0o700); err != nil {
		t.Fatal(err)
	}
	// Pre-existing backlog before Bridge attached must be skipped.
	initial := `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","content":"old backlog reply"}` + "\n"
	if err := os.WriteFile(transcript, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}

	c := &Contact{
		ID:        "agy-standalone-1",
		Name:      "nova",
		Directory: home,
		Provider:  "agy",
		SessionID: convID,
		Status:    "live",
		Health:    "ok",
	}
	registry.contacts[c.ID] = c

	// First poll: seeds EOF, skips backlog, preserves SessionID (never "transcript").
	pollReplies(c)
	if got := registry.Resolve(c.ID).SessionID; got != convID {
		t.Fatalf("SessionID after initial poll = %q, want %q", got, convID)
	}
	if len(client.ch) != 0 {
		t.Fatalf("initial poll emitted %d frames, want 0 (backlog must be skipped)", len(client.ch))
	}

	appendLine := func(line string) {
		f, err := os.OpenFile(transcript, os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(line + "\n"); err != nil {
			f.Close()
			t.Fatal(err)
		}
		f.Close()
	}

	// Interim planner response with tool_calls: emits reply AND stays "working".
	appendLine(`{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Checking repo...","tool_calls":[{"name":"run_command"}],"model":"gemini-4-neon-high","input_tokens":5000,"cache_read_tokens":45000}`)
	pollReplies(c)
	if got := registry.Resolve(c.ID).Health; got != "working" {
		t.Fatalf("health after tool-calling PLANNER_RESPONSE = %q, want working", got)
	}
	if got := registry.Resolve(c.ID).ContextTokens; got != 50000 {
		t.Fatalf("ContextTokens = %d, want 50000", got)
	}
	if got := registry.Resolve(c.ID).ContextModel; got != "gemini-4-neon-high" {
		t.Fatalf("ContextModel = %q, want gemini-4-neon-high", got)
	}

	// Tool output (GENERIC) keeps health "working".
	appendLine(`{"step_index":3,"type":"GENERIC","status":"DONE","content":"command output"}`)
	pollReplies(c)
	if got := registry.Resolve(c.ID).Health; got != "working" {
		t.Fatalf("health after GENERIC = %q, want working", got)
	}

	// Final DONE PLANNER_RESPONSE with no tool_calls emits reply and clears working -> ok.
	appendLine(`{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"All done!","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":90000}`)
	pollReplies(c)
	if got := registry.Resolve(c.ID).Health; got != "ok" {
		t.Fatalf("health after final reply = %q, want ok", got)
	}
	if got := contextPct(registry.Resolve(c.ID).ContextTokens, registry.Resolve(c.ID).ContextModel); got != 10 {
		t.Fatalf("contextPct(100k, gemini-4-neon-high) = %d, want 10", got)
	}

	// Verify both replies arrived on SSE and the old backlog did not.
	var frames []string
	for len(client.ch) > 0 {
		frames = append(frames, <-client.ch)
	}
	joined := strings.Join(frames, "\n")
	if strings.Contains(joined, "old backlog reply") {
		t.Errorf("SSE leaked pre-existing backlog: %s", joined)
	}
	if !strings.Contains(joined, "Checking repo...") || !strings.Contains(joined, "All done!") {
		t.Errorf("SSE missing expected replies: %s", joined)
	}

	// Remote agy contact pointing at the same transcript must NOT be tailed.
	remote := &Contact{
		ID:        "agy-remote-1",
		Name:      "magnus-nova",
		Directory: home,
		Transport: "remote",
		Provider:  "agy",
		SessionID: convID,
		Status:    "live",
		Health:    "ok",
	}
	registry.contacts[remote.ID] = remote
	appendLine(`{"step_index":5,"type":"PLANNER_RESPONSE","status":"DONE","content":"remote only"}`)
	pollReplies(remote)
	if _, exists := tails[remote.ID]; exists {
		t.Fatalf("pollReplies created tail state for remote agy contact")
	}
	if len(client.ch) != 0 {
		t.Fatalf("pollReplies emitted SSE frame for remote agy contact: %q", <-client.ch)
	}
}

func TestLocalConnectWithProviderAndRevivePreservesAgy(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	oldRegistry := registry
	registry = &Registry{
		contacts: map[string]*Contact{},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	t.Cleanup(func() { registry = oldRegistry })

	// 1. Valid provider=agy registration over /local/connect.
	body, _ := json.Marshal(map[string]string{
		"name":        "aria",
		"directory":   home,
		"session_id":  "aaaa1111-2222-3333-4444-555566667777",
		"tmux_target": "@42",
		"provider":    "agy",
	})
	rec := httptest.NewRecorder()
	handleLocalConnect(rec, httptest.NewRequest(http.MethodPost, "/local/connect", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("handleLocalConnect status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	c := registry.Resolve(resp.ID)
	if c == nil || c.Provider != "agy" {
		t.Fatalf("connected contact = %+v, want provider=agy", c)
	}

	// 2. Simulate offline + daemon-restart revive via registry.Connect (empty provider):
	// Provider="agy" must be preserved across restarts.
	registry.SetOffline(c.ID)
	revived := registry.Connect(c.Name, c.Directory, c.SessionID, "@42")
	if revived.Provider != "agy" {
		t.Fatalf("revived.Provider = %q, want agy", revived.Provider)
	}

	// 3. Invalid provider is rejected with 400.
	badBody, _ := json.Marshal(map[string]string{
		"name":        "badprov",
		"directory":   home,
		"session_id":  "sid",
		"tmux_target": "@43",
		"provider":    "bogus",
	})
	badRec := httptest.NewRecorder()
	handleLocalConnect(badRec, httptest.NewRequest(http.MethodPost, "/local/connect", bytes.NewReader(badBody)))
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("bad provider status = %d, want 400", badRec.Code)
	}
}

type fakeCaptureTransport struct {
	capture string
}

func (f *fakeCaptureTransport) Alive(*Contact) bool            { return true }
func (f *fakeCaptureTransport) Ready(*Contact) bool            { return !paneShowsDialog(f.capture) }
func (f *fakeCaptureTransport) Deliver(*Contact, string) error { return nil }
func (f *fakeCaptureTransport) Capture(*Contact) string        { return f.capture }
func (f *fakeCaptureTransport) SendKey(*Contact, string) error { return nil }

func TestVerifyPromptPollsStandaloneAgyWithoutHooks(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	oldRegistry := registry
	oldTmux := transports["tmux"]
	registry = &Registry{
		contacts: map[string]*Contact{},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	fake := &fakeCaptureTransport{}
	transports["tmux"] = fake
	t.Cleanup(func() {
		transports["tmux"] = oldTmux
		registry = oldRegistry
		delete(promptStrikes, "agy-prompt-1")
		clearApprovedPromptSuppression("agy-prompt-1")
	})

	c := &Contact{
		ID:         "agy-prompt-1",
		Name:       "aria",
		Directory:  home,
		Provider:   "agy",
		TmuxTarget: "@7",
		Status:     "live",
		Health:     "ok",
	}
	registry.contacts[c.ID] = c

	// Idle screen: no prompt raised.
	fake.capture = "> \nesc to cancel                    auto · Gemini 4 Neon · high\n"
	verifyPrompt(registry.Resolve(c.ID))
	if registry.Resolve(c.ID).PromptOpen {
		t.Fatalf("PromptOpen = true on idle screen, want false")
	}

	// Real Antigravity command approval dialog appears: verifyPrompt raises card without hooks.
	fake.capture = realAgyCommandPromptPane
	verifyPrompt(registry.Resolve(c.ID))
	if !registry.Resolve(c.ID).PromptOpen {
		t.Fatalf("PromptOpen = false on real agy prompt, want true")
	}

	// Dialog disappears (e.g. answered at desk): two misses clear PromptOpen.
	fake.capture = "> \n"
	verifyPrompt(registry.Resolve(c.ID))
	if !registry.Resolve(c.ID).PromptOpen {
		t.Fatalf("PromptOpen cleared after 1 miss, want 2-miss debounce")
	}
	verifyPrompt(registry.Resolve(c.ID))
	if registry.Resolve(c.ID).PromptOpen {
		t.Fatalf("PromptOpen stayed true after 2 clean frames, want false")
	}
}

func TestScrubbedEnvAndAgyLaunchArgs(t *testing.T) {
	env := []string{
		"PATH=/usr/bin:/bin",
		"ANTIGRAVITY_HOME=/custom/agy",
		"ANTIGRAVITY_APP_DATA_DIR=/custom/data",
		"ANTIGRAVITY_AGENT=1",
		"ANTIGRAVITY_CONVERSATION_ID=old-conv",
		"ANTIGRAVITY_LS_ADDRESS=127.0.0.1:9999",
		"ANTIGRAVITY_CSRF_TOKEN=secret",
		"CLAUDE_CODE_SESSION_ID=old-cc",
		"BRIDGE_CONTACT=old-contact",
	}
	cleaned := scrubbedEnv(env)
	for _, want := range []string{"PATH=/usr/bin:/bin", "ANTIGRAVITY_HOME=/custom/agy", "ANTIGRAVITY_APP_DATA_DIR=/custom/data"} {
		if !slices.Contains(cleaned, want) {
			t.Errorf("scrubbedEnv dropped %q, want kept", want)
		}
	}
	for _, drop := range []string{
		"ANTIGRAVITY_AGENT=1",
		"ANTIGRAVITY_CONVERSATION_ID=old-conv",
		"ANTIGRAVITY_LS_ADDRESS=127.0.0.1:9999",
		"ANTIGRAVITY_CSRF_TOKEN=secret",
		"CLAUDE_CODE_SESSION_ID=old-cc",
		"BRIDGE_CONTACT=old-contact",
	} {
		if slices.Contains(cleaned, drop) {
			t.Errorf("scrubbedEnv kept %q, want dropped", drop)
		}
	}

	args := agyLaunchArgs("@9", "/work/repo", "conv-abc", "cid-123", "/Users/test/.local/bin/agy")
	if !slices.Contains(args, "BRIDGE_CONTACT=cid-123") {
		t.Fatalf("agyLaunchArgs missing BRIDGE_CONTACT: %v", args)
	}
	sepIdx := slices.Index(args, "--")
	if sepIdx < 0 || sepIdx+1 >= len(args) || args[sepIdx+1] != "/usr/bin/env" {
		t.Fatalf("agyLaunchArgs missing `-- /usr/bin/env`: %v", args)
	}
	if n := len(args); n < 3 || args[n-3] != "/Users/test/.local/bin/agy" || args[n-2] != "--resume" || args[n-1] != "conv-abc" {
		t.Fatalf("agyLaunchArgs tail = %v, want [<agyBin> --resume conv-abc]", args[max(0, n-3):])
	}
}

func TestContextWindowForGemini(t *testing.T) {
	if got := contextWindowFor("gemini-4-neon-high"); got != 1_000_000 {
		t.Fatalf("contextWindowFor(gemini-4-neon-high) = %d, want 1000000", got)
	}
	if got := contextPct(250_000, "gemini-4-neon-high"); got != 25 {
		t.Fatalf("contextPct(250k, gemini-4-neon-high) = %d, want 25", got)
	}
}
