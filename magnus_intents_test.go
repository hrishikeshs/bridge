package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMagnusIntentConcurrentClientIDIsAtomic(t *testing.T) {
	_, _, _ = setupMagnusIntentTest(t)
	const count = 32
	start := make(chan struct{})
	results := make(chan *httptest.ResponseRecorder, count)
	var wg sync.WaitGroup
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			results <- postMagnusIntent(t, "client-concurrent", "create_agent", map[string]any{
				"project_id": "project-1", "provider": "codex",
			})
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	ids := map[string]bool{}
	for result := range results {
		if result.Code != http.StatusAccepted && result.Code != http.StatusOK {
			t.Fatalf("concurrent submit = %d %s", result.Code, result.Body.String())
		}
		ids[decodeMagnusReceipt(t, result).IntentID] = true
	}
	if len(ids) != 1 {
		t.Fatalf("concurrent client_id created %d intents: %#v", len(ids), ids)
	}
	magnusIntentMu.Lock()
	stored := len(magnusIntents)
	magnusIntentMu.Unlock()
	if stored != 1 {
		t.Fatalf("stored intents = %d, want 1", stored)
	}
}

func setupMagnusIntentTest(t *testing.T) (string, string, *sseClient) {
	t.Helper()
	lease, contact, client := setupMagnusProjectionTest(t)
	magnusIntentMu.Lock()
	magnusIntents = map[string]*magnusIntentEntry{}
	magnusIntentByClient = map[string]string{}
	magnusIntentRates = map[string]*magnusIntentRate{}
	magnusIntentMu.Unlock()
	if got := postMagnusSnapshot(t, magnusTestSnapshot(lease, contact, 1)); got.Code != http.StatusOK {
		t.Fatalf("snapshot = %d %s", got.Code, got.Body.String())
	}
	_ = readMagnusFrame(t, client)
	t.Cleanup(func() {
		magnusIntentMu.Lock()
		magnusIntents = map[string]*magnusIntentEntry{}
		magnusIntentByClient = map[string]string{}
		magnusIntentRates = map[string]*magnusIntentRate{}
		magnusIntentMu.Unlock()
	})
	return lease, contact, client
}

func postMagnusIntent(t *testing.T, clientID, action string, args any) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"schema_version": 1,
		"client_id":      clientID,
		"action":         action,
		"args":           args,
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/magnus/intents", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer phone-test-token")
	w := httptest.NewRecorder()
	handleMagnusIntentSubmit(w, req)
	return w
}

func decodeMagnusReceipt(t *testing.T, w *httptest.ResponseRecorder) magnusIntentReceipt {
	t.Helper()
	var out struct {
		Receipt magnusIntentReceipt `json:"receipt"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode receipt: %v (%s)", err, w.Body.String())
	}
	return out.Receipt
}

func pullMagnusIntents(t *testing.T, lease string) (*httptest.ResponseRecorder, []magnusIntentDispatch) {
	t.Helper()
	w := httptest.NewRecorder()
	handleMagnusIntentPull(w, httptest.NewRequest(http.MethodGet, "/local/transport/magnus/intents?lease="+lease, nil))
	var out struct {
		Intents []magnusIntentDispatch `json:"intents"`
	}
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode pulls: %v (%s)", err, w.Body.String())
		}
	}
	return w, out.Intents
}

func postMagnusReceipt(t *testing.T, lease, id, status string, agentID, detail *string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"lease": lease, "intent_id": id, "status": status,
		"agent_id": agentID, "error": detail,
	})
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	handleMagnusIntentReceipt(w, httptest.NewRequest(http.MethodPost, "/local/transport/magnus/receipt", bytes.NewReader(body)))
	return w
}

func readMagnusIntentFrame(t *testing.T, client *sseClient) string {
	t.Helper()
	deadline := time.After(time.Second)
	for {
		select {
		case frame := <-client.ch:
			if strings.HasPrefix(frame, "event: magnus_intent\n") {
				return frame
			}
		case <-deadline:
			t.Fatal("missing Magnus intent SSE frame")
		}
	}
}

func TestMagnusIntentCreateIsAtMostOnceAcrossLeaseLoss(t *testing.T) {
	lease, _, client := setupMagnusIntentTest(t)
	args := map[string]any{
		"project_id": "project-1", "provider": "codex",
		"name": "keen-lynx", "initial_message": "Review the queue",
	}
	created := postMagnusIntent(t, "client-create-1", "create_agent", args)
	if created.Code != http.StatusAccepted {
		t.Fatalf("create = %d %s", created.Code, created.Body.String())
	}
	receipt := decodeMagnusReceipt(t, created)
	if receipt.Status != "pending" || receipt.IntentID == "" {
		t.Fatalf("create receipt = %#v", receipt)
	}

	duplicate := postMagnusIntent(t, "client-create-1", "create_agent", args)
	if duplicate.Code != http.StatusOK || decodeMagnusReceipt(t, duplicate).IntentID != receipt.IntentID {
		t.Fatalf("duplicate = %d %s", duplicate.Code, duplicate.Body.String())
	}
	conflict := postMagnusIntent(t, "client-create-1", "create_agent", map[string]any{
		"project_id": "project-1", "provider": "claude",
	})
	if conflict.Code != http.StatusConflict || !strings.Contains(conflict.Body.String(), "client-id-conflict") {
		t.Fatalf("conflict = %d %s", conflict.Code, conflict.Body.String())
	}

	pull, intents := pullMagnusIntents(t, lease)
	if pull.Code != http.StatusOK || len(intents) != 1 || intents[0].IntentID != receipt.IntentID {
		t.Fatalf("pull = %d %#v", pull.Code, intents)
	}
	_ = readMagnusIntentFrame(t, client) // dispatched
	_, again := pullMagnusIntents(t, lease)
	if len(again) != 0 {
		t.Fatalf("create redelivered: %#v", again)
	}

	remoteMu.Lock()
	remoteDeleteLeaseLocked(lease)
	remoteMu.Unlock()
	frame := readMagnusIntentFrame(t, client)
	if !strings.Contains(frame, `"status":"indeterminate"`) || !strings.Contains(frame, `"create-outcome-unknown"`) {
		t.Fatalf("indeterminate frame = %s", frame)
	}
	// Idempotent retries return the existing honest receipt even though Magnus
	// is now unavailable; they never enqueue a second create.
	retry := postMagnusIntent(t, "client-create-1", "create_agent", args)
	if retry.Code != http.StatusOK || decodeMagnusReceipt(t, retry).Status != "indeterminate" {
		t.Fatalf("retry after loss = %d %s", retry.Code, retry.Body.String())
	}
	info, err := os.Stat(magnusIntentPath())
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("intent persistence mode = %v err=%v", info, err)
	}
}

func TestMagnusIntentDesiredStateAndReceiptLifecycle(t *testing.T) {
	lease, _, client := setupMagnusIntentTest(t)
	// The test snapshot already has DND=true, so the explicit desired state is
	// applied without dispatch.
	noop := postMagnusIntent(t, "client-dnd-1", "toggle_dnd", map[string]any{"dnd": true})
	if noop.Code != http.StatusAccepted || decodeMagnusReceipt(t, noop).Status != "applied" {
		t.Fatalf("DND noop = %d %s", noop.Code, noop.Body.String())
	}
	_ = readMagnusIntentFrame(t, client)

	// Native SIGTSTP/SIGCONT are deliberately Claude-only.
	badSuspend := postMagnusIntent(t, "client-suspend-codex", "suspend_agent", map[string]any{"agent_id": "agent-wise-deer"})
	if badSuspend.Code != http.StatusConflict || !strings.Contains(badSuspend.Body.String(), "claude-only") {
		t.Fatalf("Codex suspend = %d %s", badSuspend.Code, badSuspend.Body.String())
	}

	resurrect := postMagnusIntent(t, "client-resurrect-1", "resurrect_agent", map[string]any{"agent_id": "agent-archived"})
	if resurrect.Code != http.StatusAccepted {
		t.Fatalf("resurrect = %d %s", resurrect.Code, resurrect.Body.String())
	}
	receipt := decodeMagnusReceipt(t, resurrect)
	_, intents := pullMagnusIntents(t, lease)
	if len(intents) != 1 || intents[0].Action != "resurrect_agent" {
		t.Fatalf("resurrect pull = %#v", intents)
	}
	_ = readMagnusIntentFrame(t, client) // dispatched
	agentID := "agent-archived"
	completed := postMagnusReceipt(t, lease, receipt.IntentID, "applied", &agentID, nil)
	if completed.Code != http.StatusOK || decodeMagnusReceipt(t, completed).Status != "applied" {
		t.Fatalf("complete = %d %s", completed.Code, completed.Body.String())
	}
	frame := readMagnusIntentFrame(t, client)
	if !strings.Contains(frame, `"status":"applied"`) || !strings.Contains(frame, agentID) {
		t.Fatalf("applied frame = %s", frame)
	}

	get := httptest.NewRecorder()
	handleMagnusIntentGet(get, httptest.NewRequest(http.MethodGet, "/api/magnus/intents/"+receipt.IntentID, nil))
	if get.Code != http.StatusOK || decodeMagnusReceipt(t, get).AgentID == nil {
		t.Fatalf("GET receipt = %d %s", get.Code, get.Body.String())
	}
}

func TestMagnusIntentRestartNeverReplaysDispatchedCreate(t *testing.T) {
	lease, _, _ := setupMagnusIntentTest(t)
	created := postMagnusIntent(t, "client-create-restart", "create_agent", map[string]any{
		"project_id": "project-1", "provider": "agy",
	})
	receipt := decodeMagnusReceipt(t, created)
	_, intents := pullMagnusIntents(t, lease)
	if len(intents) != 1 {
		t.Fatalf("pull = %#v", intents)
	}
	loadMagnusIntents()
	magnusIntentMu.Lock()
	entry := magnusIntents[receipt.IntentID]
	magnusIntentMu.Unlock()
	if entry == nil || entry.Receipt.Status != "indeterminate" {
		t.Fatalf("reloaded create = %#v", entry)
	}
	_, after := pullMagnusIntents(t, lease)
	if len(after) != 0 {
		t.Fatalf("reloaded create redelivered: %#v", after)
	}
}

func TestMagnusIntentRateLimitsNewActionsButNotIdempotentRetry(t *testing.T) {
	_, _, _ = setupMagnusIntentTest(t)
	for i := 0; i < 10; i++ {
		got := postMagnusIntent(t, fmt.Sprintf("client-rate-%d", i), "toggle_dnd", map[string]any{"dnd": false})
		if got.Code != http.StatusAccepted {
			t.Fatalf("action %d = %d %s", i, got.Code, got.Body.String())
		}
	}
	retry := postMagnusIntent(t, "client-rate-0", "toggle_dnd", map[string]any{"dnd": false})
	if retry.Code != http.StatusOK {
		t.Fatalf("idempotent retry = %d %s", retry.Code, retry.Body.String())
	}
	limited := postMagnusIntent(t, "client-rate-11", "toggle_dnd", map[string]any{"dnd": false})
	if limited.Code != http.StatusTooManyRequests || limited.Header().Get("Retry-After") != "60" {
		t.Fatalf("rate limit = %d retry=%q %s", limited.Code, limited.Header().Get("Retry-After"), limited.Body.String())
	}
}

func TestMagnusIntentCreateHasNarrowerRateLimit(t *testing.T) {
	_, _, _ = setupMagnusIntentTest(t)
	args := map[string]any{"project_id": "project-1", "provider": "claude"}
	for i := 0; i < 3; i++ {
		got := postMagnusIntent(t, fmt.Sprintf("client-create-rate-%d", i), "create_agent", args)
		if got.Code != http.StatusAccepted {
			t.Fatalf("create %d = %d %s", i, got.Code, got.Body.String())
		}
	}
	retry := postMagnusIntent(t, "client-create-rate-0", "create_agent", args)
	if retry.Code != http.StatusOK {
		t.Fatalf("create idempotent retry = %d %s", retry.Code, retry.Body.String())
	}
	limited := postMagnusIntent(t, "client-create-rate-3", "create_agent", args)
	if limited.Code != http.StatusTooManyRequests || limited.Header().Get("Retry-After") != "600" {
		t.Fatalf("create rate limit = %d retry=%q %s", limited.Code, limited.Header().Get("Retry-After"), limited.Body.String())
	}
}

func TestMagnusIntentRoutesRequirePairedAndLocalAuthentication(t *testing.T) {
	lease, _, _ := setupMagnusIntentTest(t)
	oldLocalToken, oldAuth := localToken, authConfig
	localToken = "local-intent-token"
	authConfig = bridgeConfig{RequireIdentity: true, AllowedLogins: []string{"hrishi@example.test"}}
	tokensMu.Lock()
	oldTokens := tokens
	tokens = map[string]deviceToken{"phone-intent-token": {Device: "phone", Created: nowUTC()}}
	tokensMu.Unlock()
	t.Cleanup(func() {
		localToken, authConfig = oldLocalToken, oldAuth
		tokensMu.Lock()
		tokens = oldTokens
		tokensMu.Unlock()
	})

	body := `{"schema_version":1,"client_id":"route-intent","action":"toggle_dnd","args":{"dnd":false}}`
	noDevice := httptest.NewRequest(http.MethodPost, "/api/magnus/intents", strings.NewReader(body))
	noDevice.Header.Set("Tailscale-User-Login", "hrishi@example.test")
	w := httptest.NewRecorder()
	route(w, noDevice)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("unpaired = %d", w.Code)
	}
	paired := httptest.NewRequest(http.MethodPost, "/api/magnus/intents", strings.NewReader(body))
	paired.Header.Set("Tailscale-User-Login", "hrishi@example.test")
	paired.Header.Set("Authorization", "Bearer phone-intent-token")
	w = httptest.NewRecorder()
	route(w, paired)
	if w.Code != http.StatusAccepted {
		t.Fatalf("paired = %d %s", w.Code, w.Body.String())
	}

	unauthPull := httptest.NewRecorder()
	handleLocal(unauthPull, httptest.NewRequest(http.MethodGet, "/local/transport/magnus/intents?lease="+lease, nil))
	if unauthPull.Code != http.StatusUnauthorized {
		t.Fatalf("unauth local = %d", unauthPull.Code)
	}
	authReq := httptest.NewRequest(http.MethodGet, "/local/transport/magnus/intents?lease="+lease, nil)
	authReq.Header.Set("Authorization", "Bearer "+localToken)
	authPull := httptest.NewRecorder()
	handleLocal(authPull, authReq)
	if authPull.Code != http.StatusOK {
		t.Fatalf("auth local = %d %s", authPull.Code, authPull.Body.String())
	}
}

func TestMagnusIntentDispatchIsBoundToProjectionOwnerLease(t *testing.T) {
	ownerLease, _, _ := setupMagnusIntentTest(t)
	otherLease, otherContact := "lease-other-emacs", "contact-other-emacs"
	remoteMu.Lock()
	remoteLeases[otherLease] = &remoteLease{
		token: otherLease, flavor: "emacs", lastSeen: time.Now(),
		agents: map[string]bool{otherContact: true}, states: map[string]remoteState{},
	}
	remoteLeaseByContact[otherContact] = otherLease
	remoteMu.Unlock()
	t.Cleanup(func() {
		remoteMu.Lock()
		remoteDeleteLeaseLocked(otherLease)
		remoteMu.Unlock()
	})

	created := postMagnusIntent(t, "client-owner-lease", "create_agent", map[string]any{
		"project_id": "project-1", "provider": "codex",
	})
	receipt := decodeMagnusReceipt(t, created)

	wrongPull, wrongIntents := pullMagnusIntents(t, otherLease)
	if wrongPull.Code != http.StatusGone || len(wrongIntents) != 0 {
		t.Fatalf("non-owner pull = %d %#v %s", wrongPull.Code, wrongIntents, wrongPull.Body.String())
	}
	ownerPull, ownerIntents := pullMagnusIntents(t, ownerLease)
	if ownerPull.Code != http.StatusOK || len(ownerIntents) != 1 {
		t.Fatalf("owner pull = %d %#v %s", ownerPull.Code, ownerIntents, ownerPull.Body.String())
	}
	agentID := "agent-created"
	wrongReceipt := postMagnusReceipt(t, otherLease, receipt.IntentID, "applied", &agentID, nil)
	if wrongReceipt.Code != http.StatusGone {
		t.Fatalf("non-owner receipt = %d %s", wrongReceipt.Code, wrongReceipt.Body.String())
	}
	ownerReceipt := postMagnusReceipt(t, ownerLease, receipt.IntentID, "applied", &agentID, nil)
	if ownerReceipt.Code != http.StatusOK {
		t.Fatalf("owner receipt = %d %s", ownerReceipt.Code, ownerReceipt.Body.String())
	}
}

func TestMagnusCreateAgentModelAllowlistAndValidation(t *testing.T) {
	lease, _, _ := setupMagnusIntentTest(t)

	// Republish snapshot with per-provider model allowlist.
	snapReq := map[string]any{
		"lease":           lease,
		"schema_version":  1,
		"seq":             2,
		"generated_at":    time.Now().UTC().Format(time.RFC3339Nano),
		"dnd":             false,
		"attention_count": 0,
		"agents":          []any{},
		"reviews":         []any{},
		"projects": []map[string]any{{
			"id": "project-1", "name": "games", "directory": "/tmp/games",
			"agent_count": 0, "active_count": 0, "attention_count": 0,
			"coord": map[string]any{"available": false, "updated_at": nil, "active_work_count": 0, "decision_count": 0, "discovery_count": 0},
		}},
		"models": map[string]any{
			"agy": []map[string]any{
				{"id": "gemini-4-neon-high", "label": "Gemini Neon (High)", "default": false},
				{"id": "gemini-4-carbon-high", "label": "Gemini Carbon (High)", "default": true},
			},
			"codex": []map[string]any{
				{"id": "gpt-6.3-astra", "label": "GPT-6.3-Astra", "default": true},
			},
		},
		"review_details": []any{},
	}
	snapBody, _ := json.Marshal(snapReq)
	snapW := httptest.NewRecorder()
	handleMagnusSnapshot(snapW, httptest.NewRequest(http.MethodPost, "/local/transport/magnus/snapshot", bytes.NewReader(snapBody)))
	if snapW.Code != http.StatusOK {
		t.Fatalf("snapshot with models = %d %s", snapW.Code, snapW.Body.String())
	}

	view := magnusPublicView()
	if len(view.Models["agy"]) != 2 || view.Models["agy"][0].ID != "gemini-4-neon-high" {
		t.Fatalf("public view models = %#v", view.Models)
	}

	// Valid allowlisted model succeeds and is preserved on dispatch.
	okW := postMagnusIntent(t, "client-model-ok", "create_agent", map[string]any{
		"project_id": "project-1", "provider": "agy", "model": "gemini-4-neon-high",
	})
	if okW.Code != http.StatusAccepted {
		t.Fatalf("valid model create = %d %s", okW.Code, okW.Body.String())
	}
	pullW, intents := pullMagnusIntents(t, lease)
	if pullW.Code != http.StatusOK || len(intents) != 1 || !strings.Contains(string(intents[0].Args), `"model":"gemini-4-neon-high"`) {
		t.Fatalf("dispatched create args = %d %#v", pullW.Code, intents)
	}

	// Unlisted model for provider with populated allowlist is rejected 409.
	unlistedW := postMagnusIntent(t, "client-model-unlisted", "create_agent", map[string]any{
		"project_id": "project-1", "provider": "agy", "model": "gpt-6.3-astra",
	})
	if unlistedW.Code != http.StatusConflict {
		t.Fatalf("unlisted model = %d %s, want 409", unlistedW.Code, unlistedW.Body.String())
	}

	// Flag-like model string is rejected 409 even when provider has no allowlist.
	flagW := postMagnusIntent(t, "client-model-flag", "create_agent", map[string]any{
		"project_id": "project-1", "provider": "claude", "model": "--bad-flag",
	})
	if flagW.Code != http.StatusConflict {
		t.Fatalf("flag model = %d %s, want 409", flagW.Code, flagW.Body.String())
	}
}
