package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExplicitProjectChannelsAllowlistIsolationAndPersistence(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := ensureBridgeDir(); err != nil {
		t.Fatal(err)
	}

	wsRoot := filepath.Join(home, "workspace")
	owRepo := filepath.Join(wsRoot, "options-whisper")
	bridgeRepo := filepath.Join(wsRoot, "bridge")
	emptyRepo := filepath.Join(wsRoot, "zero-agent-lab")
	plainFolder := filepath.Join(wsRoot, "design-notes")
	hiddenFolder := filepath.Join(wsRoot, ".claude")
	outsideFolder := filepath.Join(home, "Documents", "private-notes")

	for _, gitDir := range []string{owRepo, bridgeRepo, emptyRepo} {
		if err := os.MkdirAll(filepath.Join(gitDir, ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Simulate a git worktree (.git regular file) on emptyRepo's sibling to test both forms.
	wtRepo := filepath.Join(wsRoot, "magnus-worktree")
	if err := os.MkdirAll(wtRepo, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtRepo, ".git"), []byte("gitdir: /tmp/fake\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{plainFolder, hiddenFolder, outsideFolder} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Symlink inside ~/workspace pointing outside must NEVER enter candidates or pass POST.
	symlinkChild := filepath.Join(wsRoot, "outside-link")
	if err := os.Symlink(outsideFolder, symlinkChild); err != nil {
		t.Fatal(err)
	}
	// Symlink pointing at a valid allowlisted repo must ALSO be rejected as raw input.
	symlinkToValid := filepath.Join(home, "ow-shortcut")
	if err := os.Symlink(owRepo, symlinkToValid); err != nil {
		t.Fatal(err)
	}

	oldRegistry := registry
	registry = &Registry{
		contacts: map[string]*Contact{},
		mailbox:  map[string][]MailMessage{},
		flushing: map[string]bool{},
	}
	oldEvents := events
	oldCounter := eventCounter
	oldAuth := authConfig
	authConfig.UserMention = "Hrishi"
	events = nil
	eventCounter = 0
	resetProjectsForTest(nil) // exercises default ~/workspace root

	// Seed a live Magnus lease exporting emptyRepo so magnus_project_id binds cleanly.
	remoteMu.Lock()
	oldLeases := remoteLeases
	oldByContact := remoteLeaseByContact
	oldLatestEmacs := remoteLatestEmacsLease
	remoteLeases = map[string]*remoteLease{
		"lease-proj-test": {
			token:    "lease-proj-test",
			flavor:   "emacs",
			lastSeen: time.Now(),
			agents:   map[string]bool{},
		},
	}
	remoteLeaseByContact = map[string]string{}
	remoteLatestEmacsLease = "lease-proj-test"
	remoteMu.Unlock()

	canonEmpty := canonicalPhysicalDir(emptyRepo)
	magnusMu.Lock()
	oldMagnus := magnusView
	magnusView = magnusProjection{
		Lease:       "lease-proj-test",
		SourceEpoch: "epoch-proj-1",
		Seq:         1,
		ReceivedAt:  time.Now(),
		GeneratedAt: nowUTC(),
		Projects: []magnusProject{
			{
				ID:          "mag-proj-zero-lab",
				Name:        "zero-agent-lab",
				Directory:   canonEmpty,
				AgentCount:  0,
				ActiveCount: 0,
			},
		},
	}
	magnusMu.Unlock()

	t.Cleanup(func() {
		resetProjectsForTest(nil)
		registry = oldRegistry
		eventsMu.Lock()
		events = oldEvents
		eventCounter = oldCounter
		eventsMu.Unlock()
		authConfig = oldAuth
		remoteMu.Lock()
		remoteLeases = oldLeases
		remoteLeaseByContact = oldByContact
		remoteLatestEmacsLease = oldLatestEmacs
		remoteMu.Unlock()
		magnusMu.Lock()
		magnusView = oldMagnus
		magnusMu.Unlock()
	})

	// Contacts:
	// - calm-wolf in parent ~/workspace (container!)
	// - wise-deer in ~/workspace/options-whisper
	// - sub-worker in ~/workspace/options-whisper/packages/worker (subdir inside git repo)
	subWorkerDir := filepath.Join(owRepo, "packages", "worker")
	if err := os.MkdirAll(subWorkerDir, 0o755); err != nil {
		t.Fatal(err)
	}
	wolf := &Contact{ID: "c-wolf", Name: "calm-wolf", Directory: wsRoot, Status: "live", Health: "ok"}
	deer := &Contact{ID: "c-deer", Name: "wise-deer", Directory: owRepo, Status: "live", Health: "ok"}
	sub := &Contact{ID: "c-sub", Name: "sub-worker", Directory: subWorkerDir, Status: "live", Health: "ok"}
	for _, c := range []*Contact{wolf, deer, sub} {
		registry.contacts[c.ID] = c
	}

	// 1. GET /api/projects discovers allowlisted repos + marks ~/workspace as container.
	getProjects := func() (channels []ProjectChannel, candidates []ProjectCandidate) {
		t.Helper()
		w := httptest.NewRecorder()
		handleProjectsGet(w, httptest.NewRequest(http.MethodGet, "/api/projects", nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET /api/projects = %d %s", w.Code, w.Body.String())
		}
		var resp struct {
			Channels   []ProjectChannel   `json:"channels"`
			Candidates []ProjectCandidate `json:"candidates"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp.Channels, resp.Candidates
	}

	chs, cands := getProjects()
	if len(chs) != 0 {
		t.Fatalf("initial channels = %+v, want empty", chs)
	}
	candByName := map[string]ProjectCandidate{}
	for _, c := range cands {
		candByName[c.Name] = c
		if c.Name == ".claude" || c.Name == "outside-link" || c.Name == "private-notes" || c.Name == "worker" {
			t.Fatalf("unexpected candidate leaked into allowlist: %+v", c)
		}
	}
	for _, expected := range []string{"options-whisper", "bridge", "zero-agent-lab", "magnus-worktree", "design-notes", "workspace"} {
		if _, ok := candByName[expected]; !ok {
			t.Fatalf("missing expected candidate %q in %+v", expected, cands)
		}
	}
	if !candByName["options-whisper"].IsGitRepo || candByName["options-whisper"].IsContainer || candByName["options-whisper"].ActiveAgents != 2 {
		t.Fatalf("options-whisper candidate = %+v, want git=true container=false active=2", candByName["options-whisper"])
	}
	if candByName["options-whisper"].Display != "~/workspace/options-whisper" {
		t.Fatalf("options-whisper display = %q", candByName["options-whisper"].Display)
	}
	if !candByName["magnus-worktree"].IsGitRepo {
		t.Fatalf("magnus-worktree should be detected as git repo: %+v", candByName["magnus-worktree"])
	}
	if !candByName["workspace"].IsContainer || candByName["workspace"].ActiveAgents != 1 {
		t.Fatalf("workspace container candidate = %+v, want container=true active=1", candByName["workspace"])
	}
	if candByName["zero-agent-lab"].MagnusProjectID == nil || *candByName["zero-agent-lab"].MagnusProjectID != "mag-proj-zero-lab" {
		t.Fatalf("zero-agent-lab magnus_project_id = %v, want mag-proj-zero-lab", candByName["zero-agent-lab"].MagnusProjectID)
	}

	postProject := func(body map[string]any) *httptest.ResponseRecorder {
		t.Helper()
		data, _ := json.Marshal(body)
		w := httptest.NewRecorder()
		handleProjectsPost(w, httptest.NewRequest(http.MethodPost, "/api/projects", bytes.NewReader(data)), "hrishi@test")
		return w
	}

	// 2. Reject invalid slugs, empty folders, unlisted folders, and symlinks.
	for _, badName := range []string{"", "crew", "#crew", "-bad", "UPPER", "has space", "under_score", strings.Repeat("a", 41)} {
		w := postProject(map[string]any{"action": "create", "name": badName, "folders": []string{owRepo}})
		if w.Code != http.StatusBadRequest {
			t.Fatalf("bad name %q returned %d (%s), want 400", badName, w.Code, w.Body.String())
		}
	}
	if w := postProject(map[string]any{"action": "create", "name": "empty", "folders": []string{}}); w.Code != http.StatusBadRequest {
		t.Fatalf("empty folders = %d, want 400", w.Code)
	}
	for _, badFolder := range []string{"/etc", outsideFolder, symlinkChild, symlinkToValid, ""} {
		w := postProject(map[string]any{"action": "create", "name": "escape", "folders": []string{badFolder}})
		if w.Code != http.StatusBadRequest {
			t.Fatalf("unlisted/symlink folder %q returned %d (%s), want 400", badFolder, w.Code, w.Body.String())
		}
	}

	// 3. Create #options-whisper and #zero-agent-lab (0 active agents!) + #workspace container channel.
	wOW := postProject(map[string]any{"action": "create", "name": "#options-whisper", "folders": []string{owRepo}})
	if wOW.Code != http.StatusOK {
		t.Fatalf("create #options-whisper = %d %s", wOW.Code, wOW.Body.String())
	}
	var owResp struct {
		Channel ProjectChannel `json:"channel"`
	}
	_ = json.Unmarshal(wOW.Body.Bytes(), &owResp)
	owID := owResp.Channel.ID
	if !strings.HasPrefix(owID, "room:project:") {
		t.Fatalf("unexpected channel id %q", owID)
	}

	wZero := postProject(map[string]any{"action": "create", "name": "zero-agent-lab", "folders": []string{emptyRepo}})
	if wZero.Code != http.StatusOK {
		t.Fatalf("create #zero-agent-lab = %d %s", wZero.Code, wZero.Body.String())
	}
	wWS := postProject(map[string]any{"action": "create", "name": "workspace", "folders": []string{wsRoot}})
	if wWS.Code != http.StatusOK {
		t.Fatalf("create #workspace = %d %s", wWS.Code, wWS.Body.String())
	}

	// 4. Verify strict 1:1 folder conflict and name conflict return 409 + string conflict_channel ("#options-whisper") + conflict_channel_id.
	wNameConflict := postProject(map[string]any{"action": "create", "name": "options-whisper", "folders": []string{bridgeRepo}})
	if wNameConflict.Code != http.StatusConflict ||
		!strings.Contains(wNameConflict.Body.String(), `"name-conflict"`) ||
		!strings.Contains(wNameConflict.Body.String(), `"conflict_channel":"#options-whisper"`) ||
		!strings.Contains(wNameConflict.Body.String(), owID) {
		t.Fatalf("name conflict = %d %s, want 409 name-conflict with conflict_channel=#options-whisper", wNameConflict.Code, wNameConflict.Body.String())
	}
	wFolderConflict := postProject(map[string]any{"action": "create", "name": "ow-dup", "folders": []string{bridgeRepo, owRepo}})
	if wFolderConflict.Code != http.StatusConflict ||
		!strings.Contains(wFolderConflict.Body.String(), `"folder-already-assigned"`) ||
		!strings.Contains(wFolderConflict.Body.String(), `"conflict_channel":"#options-whisper"`) ||
		!strings.Contains(wFolderConflict.Body.String(), owID) {
		t.Fatalf("folder conflict = %d %s, want 409 folder-already-assigned with conflict_channel=#options-whisper", wFolderConflict.Code, wFolderConflict.Body.String())
	}

	// 5. Verify /api/status rooms[] membership isolation AND non-null JSON "members": [] on 0-agent channel!
	statusW := httptest.NewRecorder()
	handleStatus(statusW, httptest.NewRequest(http.MethodGet, "/api/status", nil))
	if statusW.Code != http.StatusOK {
		t.Fatalf("GET /api/status = %d", statusW.Code)
	}
	rawStatus := statusW.Body.String()
	// 0-member channel MUST serialize `"members":[]` explicitly so Array.isArray(room.members) is true in PWA.
	if !strings.Contains(rawStatus, `"name":"#zero-agent-lab"`) || !strings.Contains(rawStatus, `"members":[]`) {
		t.Fatalf("/api/status JSON missing explicit empty members:[] on 0-agent channel: %s", rawStatus)
	}

	rooms := roomList()
	roomByName := map[string]roomInfo{}
	for _, r := range rooms {
		roomByName[r.Name] = r
	}
	// #options-whisper contains wise-deer + sub-worker, and NOT calm-wolf from ~/workspace!
	if got := strings.Join(roomByName["#options-whisper"].Members, ","); got != "c-deer,c-sub" {
		t.Fatalf("#options-whisper members = %q, want c-deer,c-sub", got)
	}
	// #workspace container channel contains ONLY calm-wolf (exact ~/workspace), NEVER pulling wise-deer/sub-worker!
	if got := strings.Join(roomByName["#workspace"].Members, ","); got != "c-wolf" {
		t.Fatalf("#workspace members = %q, want c-wolf only", got)
	}
	// #zero-agent-lab persists with 0 members and accepts human messages cleanly.
	if len(roomByName["#zero-agent-lab"].Members) != 0 || len(roomByName["#zero-agent-lab"].Folders) != 1 {
		t.Fatalf("#zero-agent-lab = %+v", roomByName["#zero-agent-lab"])
	}
	sendZeroBody, _ := json.Marshal(map[string]any{
		"agent":     roomByName["#zero-agent-lab"].ID,
		"text":      "Kickoff notes before spawning our first agent",
		"client_id": "cid-zero-1",
	})
	sendZeroW := httptest.NewRecorder()
	handleSend(sendZeroW, httptest.NewRequest(http.MethodPost, "/api/send", bytes.NewReader(sendZeroBody)), "hrishi@test")
	if sendZeroW.Code != http.StatusOK {
		t.Fatalf("send to 0-member channel = %d %s", sendZeroW.Code, sendZeroW.Body.String())
	}

	// 6. Update channel (rename + add bridgeRepo) preserves durable ID + 0600 disk persistence across loadProjects().
	wUpdate := postProject(map[string]any{
		"action":  "update",
		"id":      owID,
		"name":    "ow-and-bridge",
		"folders": []string{owRepo, bridgeRepo},
	})
	if wUpdate.Code != http.StatusOK {
		t.Fatalf("update channel = %d %s", wUpdate.Code, wUpdate.Body.String())
	}
	info, err := os.Stat(projectsPath())
	if err != nil {
		t.Fatalf("projects.json stat failed: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("projects.json mode = %o, want 0600", perm)
	}

	// Simulate daemon restart by clearing in-memory map and calling loadProjects().
	resetProjectsForTest(nil)
	loadProjects()
	reloadedChs, reloadedCands := getProjects()
	if len(reloadedChs) != 3 {
		t.Fatalf("reloaded channels = %+v, want 3", reloadedChs)
	}
	foundRenamed := false
	for _, ch := range reloadedChs {
		if ch.ID == owID {
			foundRenamed = true
			if ch.Name != "#ow-and-bridge" || ch.Slug != "ow-and-bridge" || len(ch.Folders) != 2 {
				t.Fatalf("reloaded updated channel = %+v", ch)
			}
		}
	}
	if !foundRenamed {
		t.Fatalf("channel ID %s not preserved across rename + reload", owID)
	}
	for _, cand := range reloadedCands {
		if cand.Name == "bridge" && (cand.AssignedChannelID == nil || *cand.AssignedChannelID != owID) {
			t.Fatalf("bridge candidate assignment after reload = %+v", cand)
		}
	}

	// 7. Delete channel releases folder assignments and returns 404 on repeat delete.
	wDel := postProject(map[string]any{"action": "delete", "id": owID})
	if wDel.Code != http.StatusOK {
		t.Fatalf("delete channel = %d %s", wDel.Code, wDel.Body.String())
	}
	if wDelAgain := postProject(map[string]any{"action": "delete", "id": owID}); wDelAgain.Code != http.StatusNotFound {
		t.Fatalf("second delete = %d, want 404", wDelAgain.Code)
	}
	_, afterDelCands := getProjects()
	for _, cand := range afterDelCands {
		if cand.Name == "bridge" && cand.AssignedChannelID != nil {
			t.Fatalf("bridge candidate still assigned after delete: %+v", cand)
		}
	}

	// 8. Route auth perimeter gates GET/POST /api/projects (403 without tailnet, 401 without paired token).
	savedAuth := authConfig
	authConfig.AllowedLogins = []string{"hrishi@example.com"}
	authConfig.RequireIdentity = true
	defer func() { authConfig = savedAuth }()

	w403 := httptest.NewRecorder()
	route(w403, httptest.NewRequest(http.MethodGet, "/api/projects", nil))
	if w403.Code != http.StatusForbidden {
		t.Fatalf("unproxied GET /api/projects = %d, want 403", w403.Code)
	}
	reqUnpaired := httptest.NewRequest(http.MethodPost, "/api/projects", strings.NewReader(`{"action":"delete","id":"room:project:deadbeef0000"}`))
	reqUnpaired.Header.Set("Tailscale-User-Login", "hrishi@example.com")
	w401 := httptest.NewRecorder()
	route(w401, reqUnpaired)
	if w401.Code != http.StatusUnauthorized {
		t.Fatalf("unpaired POST /api/projects = %d, want 401", w401.Code)
	}
}
