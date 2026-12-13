package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func magnusTestString(s string) *string { return &s }

func magnusTestSnapshot(lease, contact string, seq int64) magnusSnapshotRequest {
	now := "2026-12-12T23:59:00Z"
	return magnusSnapshotRequest{
		Lease: lease, SchemaVersion: magnusSchemaVersion, Seq: seq,
		GeneratedAt: now, DND: true, AttentionCount: 1,
		Projects: []magnusProject{{
			ID: "project-1", Name: "OptionsWhisper", Directory: "/workspace/options-whisper",
			AgentCount: 2, ActiveCount: 1, AttentionCount: 1,
			Coord: magnusCoordSummary{Available: true, UpdatedAt: &now, ActiveWork: 1, DecisionCount: 2, DiscoveryCount: 3},
		}},
		Agents: []magnusAgent{{
			ID: "agent-wise-deer", BridgeContactID: &contact, Name: "wise-deer",
			Directory: "/workspace/options-whisper", ProjectID: "project-1",
			Provider: "codex", Model: nil, Kind: "interactive", Status: "running",
			Health: magnusTestString("ok"), Expertise: []string{"review", "security"},
			AttentionCount: 1, Busy: true, CreatedAt: &now,
		}, {
			ID: "agent-archived", BridgeContactID: nil, Name: "old-friend",
			Directory: "/workspace/options-whisper", ProjectID: "project-1",
			Provider: "claude", Model: nil, Kind: "interactive", Status: "purged",
			Health: nil, Expertise: []string{}, CreatedAt: &now, PurgedAt: &now,
		}},
		Reviews: []magnusReviewSummary{{
			ID: "review-1", ProjectID: "project-1", AuthorAgentID: magnusTestString("agent-wise-deer"),
			AuthorName: magnusTestString("wise-deer"), ReviewerAgentID: nil,
			ReviewerName: magnusTestString("wise-wren"), ReviewerProvider: magnusTestString("claude"),
			Title: "AUTH review", State: "complete", Unread: true,
			RoundCount: 2, LatestRound: 2, FindingCount: 1, UpdatedAt: &now,
		}},
		ReviewDetails: []magnusReviewDetail{{
			ID: "review-1",
			Rounds: []magnusReviewRound{{
				Number: 1, State: "changes-requested", CreatedAt: &now,
				Markdown: "First pass", Findings: []magnusFinding{{
					ID: "B1", Severity: "high", Title: "First issue", Body: "Fix it", Status: "resolved",
				}},
			}, {
				Number: 2, State: "accepted", CreatedAt: &now,
				Markdown: "All green", Findings: []magnusFinding{},
			}},
		}},
	}
}

func setupMagnusProjectionTest(t *testing.T) (string, string, *sseClient) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	oldRegistry := registry
	registry = &Registry{contacts: map[string]*Contact{}, mailbox: map[string][]MailMessage{}, flushing: map[string]bool{}}
	contact, lease := "contact-wise-deer", "lease-magnus-one"
	registry.contacts[contact] = &Contact{
		ID: contact, Name: "wise-deer", Status: "live", Health: "ok", Transport: "remote", TransportFlavor: "emacs",
	}
	remoteMu.Lock()
	remoteLeases[lease] = &remoteLease{
		token: lease, flavor: "emacs", lastSeen: time.Now(),
		agents: map[string]bool{contact: true}, states: map[string]remoteState{},
	}
	remoteLeaseByContact[contact] = lease
	remoteMu.Unlock()
	magnusMu.Lock()
	magnusView = magnusProjection{}
	magnusMu.Unlock()
	client := &sseClient{ch: make(chan string, 16)}
	addSSEClient(client)
	t.Cleanup(func() {
		removeSSEClient(client)
		remoteMu.Lock()
		remoteDeleteLeaseLocked(lease)
		remoteMu.Unlock()
		magnusMu.Lock()
		magnusView = magnusProjection{}
		magnusMu.Unlock()
		registry = oldRegistry
	})
	return lease, contact, client
}

func postMagnusSnapshot(t *testing.T, req magnusSnapshotRequest) *httptest.ResponseRecorder {
	t.Helper()
	data, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	handleMagnusSnapshot(w, httptest.NewRequest(http.MethodPost, "/local/transport/magnus/snapshot", bytes.NewReader(data)))
	return w
}

func readMagnusFrame(t *testing.T, client *sseClient) string {
	t.Helper()
	select {
	case frame := <-client.ch:
		return frame
	case <-time.After(time.Second):
		t.Fatal("missing Magnus SSE frame")
		return ""
	}
}

func TestMagnusSnapshotPublishesBoundedReadModelAndReviewDetails(t *testing.T) {
	lease, contact, client := setupMagnusProjectionTest(t)
	w := postMagnusSnapshot(t, magnusTestSnapshot(lease, contact, 1))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"applied":true`) {
		t.Fatalf("snapshot = %d %s", w.Code, w.Body.String())
	}
	frame := readMagnusFrame(t, client)
	if !strings.HasPrefix(frame, "event: magnus\n") || !strings.Contains(frame, `"op":"replace"`) ||
		strings.Contains(frame, "First pass") {
		t.Fatalf("replacement frame leaked detail or has wrong shape: %s", frame)
	}

	status := httptest.NewRecorder()
	handleMagnusStatus(status, httptest.NewRequest(http.MethodGet, "/api/magnus", nil))
	var got magnusPublicResponse
	if err := json.Unmarshal(status.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if status.Code != http.StatusOK || !got.Available || got.Seq != 1 || got.SourceEpoch == nil ||
		*got.SourceEpoch == lease || len(got.Agents) != 2 || len(got.Reviews) != 1 || len(got.Projects) != 1 {
		t.Fatalf("status = %d %#v", status.Code, got)
	}
	if bytes.Contains(status.Body.Bytes(), []byte("review_details")) || bytes.Contains(status.Body.Bytes(), []byte("First pass")) {
		t.Fatalf("roster leaked review details: %s", status.Body.String())
	}

	detail := httptest.NewRecorder()
	handleMagnusReview(detail, httptest.NewRequest(http.MethodGet, "/api/magnus/reviews/review-1", nil))
	if detail.Code != http.StatusOK || !strings.Contains(detail.Body.String(), `"number":2`) ||
		!strings.Contains(detail.Body.String(), "All green") ||
		!strings.Contains(detail.Body.String(), "First pass") ||
		!strings.Contains(detail.Body.String(), `"rounds"`) ||
		detail.Header().Get("ETag") == "" {
		t.Fatalf("detail = %d %s headers=%v", detail.Code, detail.Body.String(), detail.Header())
	}
	etag := detail.Header().Get("ETag")
	notModifiedReq := httptest.NewRequest(http.MethodGet, "/api/magnus/reviews/review-1?round=2", nil)
	notModifiedReq.Header.Set("If-None-Match", etag)
	notModified := httptest.NewRecorder()
	handleMagnusReview(notModified, notModifiedReq)
	if notModified.Code != http.StatusNotModified || notModified.Body.Len() != 0 {
		t.Fatalf("etag result = %d %q", notModified.Code, notModified.Body.String())
	}
}

func TestMagnusSnapshotOrderingAndLeaseEpochFence(t *testing.T) {
	lease, contact, client := setupMagnusProjectionTest(t)
	if got := postMagnusSnapshot(t, magnusTestSnapshot(lease, contact, 2)); got.Code != http.StatusOK {
		t.Fatalf("first = %d %s", got.Code, got.Body.String())
	}
	_ = readMagnusFrame(t, client)
	magnusMu.RLock()
	firstEpoch := magnusView.SourceEpoch
	magnusMu.RUnlock()

	stale := magnusTestSnapshot(lease, contact, 1)
	stale.DND = false
	w := postMagnusSnapshot(t, stale)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"applied":false`) {
		t.Fatalf("stale = %d %s", w.Code, w.Body.String())
	}
	select {
	case frame := <-client.ch:
		t.Fatalf("stale sequence broadcast %q", frame)
	default:
	}

	newLease := "lease-magnus-two"
	remoteMu.Lock()
	remoteLeases[newLease] = &remoteLease{
		token: newLease, flavor: "emacs", lastSeen: time.Now(),
		agents: map[string]bool{contact: true}, states: map[string]remoteState{},
	}
	remoteLeaseByContact[contact] = newLease
	remoteMu.Unlock()
	t.Cleanup(func() {
		remoteMu.Lock()
		remoteDeleteLeaseLocked(newLease)
		remoteMu.Unlock()
	})
	oldWriter := postMagnusSnapshot(t, magnusTestSnapshot(lease, contact, 3))
	if oldWriter.Code != http.StatusGone {
		t.Fatalf("superseded lease = %d %s", oldWriter.Code, oldWriter.Body.String())
	}
	newWriter := postMagnusSnapshot(t, magnusTestSnapshot(newLease, contact, 1))
	if newWriter.Code != http.StatusOK {
		t.Fatalf("new lease = %d %s", newWriter.Code, newWriter.Body.String())
	}
	_ = readMagnusFrame(t, client)
	magnusMu.RLock()
	secondEpoch := magnusView.SourceEpoch
	magnusMu.RUnlock()
	if secondEpoch == "" || secondEpoch == firstEpoch {
		t.Fatalf("epoch did not rotate: first=%q second=%q", firstEpoch, secondEpoch)
	}
}

func TestMagnusUnavailableIsHonestAndLeaseDeletionBroadcasts(t *testing.T) {
	lease, contact, client := setupMagnusProjectionTest(t)
	if got := postMagnusSnapshot(t, magnusTestSnapshot(lease, contact, 1)); got.Code != http.StatusOK {
		t.Fatalf("snapshot = %d %s", got.Code, got.Body.String())
	}
	_ = readMagnusFrame(t, client)
	remoteMu.Lock()
	remoteLeases[lease].lastSeen = time.Now().Add(-2 * remoteTTL())
	remoteMu.Unlock()
	status := magnusPublicView()
	if status.Available || status.Reason == nil || *status.Reason != "stale" ||
		len(status.Agents) != 0 || status.SourceEpoch == nil {
		t.Fatalf("stale status = %#v", status)
	}

	remoteMu.Lock()
	remoteDeleteLeaseLocked(lease)
	remoteMu.Unlock()
	frame := readMagnusFrame(t, client)
	if !strings.Contains(frame, `"op":"unavailable"`) || !strings.Contains(frame, "no-magnus-lease") {
		t.Fatalf("unavailable frame = %q", frame)
	}
	status = magnusPublicView()
	if status.Available || status.Reason == nil || *status.Reason != "no-magnus-lease" {
		t.Fatalf("deleted status = %#v", status)
	}
}

func TestMagnusSnapshotRejectsUnknownFieldsContactsAndOversizedDetails(t *testing.T) {
	lease, contact, _ := setupMagnusProjectionTest(t)
	unknown := []byte(`{"lease":"` + lease + `","schema_version":1,"seq":1,"generated_at":"2026-12-12T23:59:00Z","dnd":false,"attention_count":0,"agents":[],"reviews":[],"projects":[],"review_details":[],"surprise":true}`)
	w := httptest.NewRecorder()
	handleMagnusSnapshot(w, httptest.NewRequest(http.MethodPost, "/local/transport/magnus/snapshot", bytes.NewReader(unknown)))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("unknown field = %d %s", w.Code, w.Body.String())
	}

	wrongContact := magnusTestSnapshot(lease, contact, 1)
	wrongContact.Agents[0].BridgeContactID = magnusTestString("some-other-contact")
	if got := postMagnusSnapshot(t, wrongContact); got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "contact-not-hosted") {
		t.Fatalf("wrong contact = %d %s", got.Code, got.Body.String())
	}

	oversized := magnusTestSnapshot(lease, contact, 1)
	oversized.ReviewDetails[0].Rounds[0].Markdown = strings.Repeat("x", magnusMaxMarkdown+1)
	if got := postMagnusSnapshot(t, oversized); got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "invalid-snapshot") {
		t.Fatalf("oversized = %d %s", got.Code, got.Body.String())
	}
}

func TestMagnusRoutesRequireLocalAndPairedDeviceAuthentication(t *testing.T) {
	lease, contact, _ := setupMagnusProjectionTest(t)
	oldLocalToken, oldAuth := localToken, authConfig
	localToken = "local-magnus-token"
	authConfig = bridgeConfig{RequireIdentity: true, AllowedLogins: []string{"hrishi@example.test"}}
	tokensMu.Lock()
	oldTokens := tokens
	tokens = map[string]deviceToken{"phone-token": {Device: "phone", Created: "2026-12-12T23:59:00Z"}}
	tokensMu.Unlock()
	t.Cleanup(func() {
		localToken, authConfig = oldLocalToken, oldAuth
		tokensMu.Lock()
		tokens = oldTokens
		tokensMu.Unlock()
	})

	data, err := json.Marshal(magnusTestSnapshot(lease, contact, 1))
	if err != nil {
		t.Fatal(err)
	}
	unauthLocal := httptest.NewRecorder()
	handleLocal(unauthLocal, httptest.NewRequest(http.MethodPost, "/local/transport/magnus/snapshot", bytes.NewReader(data)))
	if unauthLocal.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated local post = %d", unauthLocal.Code)
	}
	authLocalReq := httptest.NewRequest(http.MethodPost, "/local/transport/magnus/snapshot", bytes.NewReader(data))
	authLocalReq.Header.Set("Authorization", "Bearer "+localToken)
	authLocal := httptest.NewRecorder()
	handleLocal(authLocal, authLocalReq)
	if authLocal.Code != http.StatusOK {
		t.Fatalf("authenticated local post = %d %s", authLocal.Code, authLocal.Body.String())
	}

	noIdentity := httptest.NewRecorder()
	route(noIdentity, httptest.NewRequest(http.MethodGet, "/api/magnus", nil))
	if noIdentity.Code != http.StatusForbidden {
		t.Fatalf("no identity = %d", noIdentity.Code)
	}
	noDeviceReq := httptest.NewRequest(http.MethodGet, "/api/magnus", nil)
	noDeviceReq.Header.Set("Tailscale-User-Login", "hrishi@example.test")
	noDevice := httptest.NewRecorder()
	route(noDevice, noDeviceReq)
	if noDevice.Code != http.StatusUnauthorized {
		t.Fatalf("no device token = %d", noDevice.Code)
	}
	authedReq := httptest.NewRequest(http.MethodGet, "/api/magnus", nil)
	authedReq.Header.Set("Tailscale-User-Login", "hrishi@example.test")
	authedReq.Header.Set("Authorization", "Bearer phone-token")
	authed := httptest.NewRecorder()
	route(authed, authedReq)
	if authed.Code != http.StatusOK || !strings.Contains(authed.Body.String(), `"available":true`) {
		t.Fatalf("paired API = %d %s", authed.Code, authed.Body.String())
	}
}

func TestMagnusZeroAgentEmacsLeaseStaysAvailableAndSupersedes(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	oldRegistry := registry
	registry = &Registry{contacts: map[string]*Contact{}, mailbox: map[string][]MailMessage{}, flushing: map[string]bool{}}
	magnusMu.Lock()
	magnusView = magnusProjection{}
	magnusMu.Unlock()
	var createdLeases []string
	t.Cleanup(func() {
		remoteMu.Lock()
		for _, tok := range createdLeases {
			remoteDeleteLeaseLocked(tok)
		}
		remoteMu.Unlock()
		magnusMu.Lock()
		magnusView = magnusProjection{}
		magnusMu.Unlock()
		registry = oldRegistry
	})

	// Non-Emacs empty hello still fails with 400 no-agents.
	simW := httptest.NewRecorder()
	handleTransportHello(simW, httptest.NewRequest(http.MethodPost, "/local/transport/hello",
		bytes.NewReader([]byte(`{"transport":"sim","agents":[]}`))))
	if simW.Code != http.StatusBadRequest || !strings.Contains(simW.Body.String(), `"no-agents"`) {
		t.Fatalf("sim empty hello = %d %s", simW.Code, simW.Body.String())
	}

	// Emacs empty hello succeeds so Mobile Magnus stays online when 0 active agents are running.
	hello1 := httptest.NewRecorder()
	handleTransportHello(hello1, httptest.NewRequest(http.MethodPost, "/local/transport/hello",
		bytes.NewReader([]byte(`{"transport":"emacs","agents":[]}`))))
	if hello1.Code != http.StatusOK {
		t.Fatalf("emacs empty hello = %d %s", hello1.Code, hello1.Body.String())
	}
	var resp1 struct {
		Lease string `json:"lease"`
	}
	if err := json.Unmarshal(hello1.Body.Bytes(), &resp1); err != nil || resp1.Lease == "" {
		t.Fatalf("unmarshal hello1 = %v %+v", err, resp1)
	}
	createdLeases = append(createdLeases, resp1.Lease)

	now := "2026-12-13T00:15:00Z"
	idleSnap := magnusSnapshotRequest{
		Lease: resp1.Lease, SchemaVersion: magnusSchemaVersion, Seq: 1,
		GeneratedAt: now, DND: false, AttentionCount: 0,
		Projects: []magnusProject{{
			ID: "project-1", Name: "workspace", Directory: "/workspace",
			AgentCount: 1, ActiveCount: 0, AttentionCount: 0,
		}},
		Agents: []magnusAgent{{
			ID: "agent-archived", BridgeContactID: nil, Name: "old-friend",
			Directory: "/workspace", ProjectID: "project-1",
			Provider: "claude", Kind: "interactive", Status: "purged",
			Expertise: []string{}, CreatedAt: &now, PurgedAt: &now,
		}},
		Reviews:       []magnusReviewSummary{},
		ReviewDetails: []magnusReviewDetail{},
	}
	snapW := postMagnusSnapshot(t, idleSnap)
	if snapW.Code != http.StatusOK || !strings.Contains(snapW.Body.String(), `"applied":true`) {
		t.Fatalf("idle snapshot = %d %s", snapW.Code, snapW.Body.String())
	}
	if view := magnusPublicView(); !view.Available || len(view.Agents) != 1 || len(view.Projects) != 1 {
		t.Fatalf("idle public view = %+v", view)
	}

	// Empty attest refreshes the 0-agent lease cleanly.
	attW := httptest.NewRecorder()
	handleTransportAttest(attW, httptest.NewRequest(http.MethodPost, "/local/transport/attest",
		bytes.NewReader([]byte(`{"lease":"`+resp1.Lease+`","states":[]}`))))
	if attW.Code != http.StatusOK {
		t.Fatalf("idle attest = %d %s", attW.Code, attW.Body.String())
	}

	// A newer Emacs hello immediately supersedes the old 0-agent lease.
	hello2 := httptest.NewRecorder()
	handleTransportHello(hello2, httptest.NewRequest(http.MethodPost, "/local/transport/hello",
		bytes.NewReader([]byte(`{"transport":"emacs","agents":[]}`))))
	var resp2 struct {
		Lease string `json:"lease"`
	}
	_ = json.Unmarshal(hello2.Body.Bytes(), &resp2)
	createdLeases = append(createdLeases, resp2.Lease)

	idleSnap.Seq = 2
	staleW := postMagnusSnapshot(t, idleSnap)
	if staleW.Code != http.StatusGone {
		t.Fatalf("superseded 0-agent lease snapshot = %d %s, want 410", staleW.Code, staleW.Body.String())
	}
}
