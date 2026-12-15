package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestProjectChannelsMentionRoutingAndThreadedTurnBinding(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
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
	resetProjectsForTest([]string{})
	t.Cleanup(func() {
		resetProjectsForTest(nil)
		registry = oldRegistry
		eventsMu.Lock()
		events = oldEvents
		eventCounter = oldCounter
		eventsMu.Unlock()
		activeThreadMu.Lock()
		activeThreadByAgent = map[string]int64{}
		activeThreadMu.Unlock()
		authConfig = oldAuth
	})

	owDir := "/workspace/options-whisper"
	magDir := "/workspace/magnus"
	deer := &Contact{ID: "c-deer", Name: "wise-deer", Directory: owDir, Status: "offline", Health: "offline"}
	wren := &Contact{ID: "c-wren", Name: "quick-wren", Directory: owDir, Status: "offline", Health: "offline"}
	crow := &Contact{ID: "c-crow", Name: "bright-crow", Directory: owDir, Status: "offline", Health: "offline"}
	lone := &Contact{ID: "c-lone", Name: "ludwig", Directory: magDir, Status: "offline", Health: "offline"}
	for _, c := range []*Contact{deer, wren, crow, lone} {
		registry.contacts[c.ID] = c
	}

	// Pure explicit channels: before creating any channel, even 3 agents sharing
	// owDir produce ONLY #crew (no auto-guessed #options-whisper or #magnus).
	if initial := roomList(); len(initial) != 1 || initial[0].ID != roomCrewID {
		t.Fatalf("initial roomList() before explicit channel creation = %+v, want only #crew", initial)
	}

	createBody, _ := json.Marshal(map[string]any{
		"action":  "create",
		"name":    "#options-whisper",
		"folders": []string{owDir},
	})
	createW := httptest.NewRecorder()
	handleProjectsPost(createW, httptest.NewRequest(http.MethodPost, "/api/projects", bytes.NewReader(createBody)), "hrishi@test")
	if createW.Code != http.StatusOK {
		t.Fatalf("create explicit #options-whisper = %d %s", createW.Code, createW.Body.String())
	}

	rooms := roomList()
	// #crew + explicit #options-whisper (3 members); ludwig's magDir has no channel.
	if len(rooms) != 2 || rooms[0].ID != roomCrewID || rooms[1].Name != "#options-whisper" || rooms[1].Kind != "project" {
		t.Fatalf("roomList() = %+v", rooms)
	}
	owRoom := rooms[1]
	if len(owRoom.Members) != 3 {
		t.Fatalf("owRoom.Members = %+v", owRoom.Members)
	}

	postSend := func(body map[string]any) *httptest.ResponseRecorder {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		handleSend(w, httptest.NewRequest(http.MethodPost, "/api/send", bytes.NewReader(data)), "hrishi@test")
		return w
	}

	// 1. Unmentioned send in #options-whisper delivers to ALL 3 project members (and NOT ludwig).
	w1 := postSend(map[string]any{
		"agent":     owRoom.ID,
		"text":      "Status check for today's release?",
		"client_id": "cid-ow-all",
	})
	if w1.Code != http.StatusOK {
		t.Fatalf("unmentioned room send = %d %s", w1.Code, w1.Body.String())
	}
	for _, id := range []string{deer.ID, wren.ID, crow.ID} {
		if len(registry.mailbox[id]) != 1 || registry.mailbox[id][0].Room != "#options-whisper" {
			t.Fatalf("mailbox[%s] = %+v, want 1 #options-whisper msg", id, registry.mailbox[id])
		}
	}
	if len(registry.mailbox[lone.ID]) != 0 {
		t.Fatalf("ludwig in another project unexpectedly received mail: %+v", registry.mailbox[lone.ID])
	}

	// Clear mailboxes for targeted @mention test.
	registry.mailbox = map[string][]MailMessage{}

	// 2. @-mention send wakes ONLY the mentioned project members.
	w2 := postSend(map[string]any{
		"agent":     owRoom.ID,
		"text":      "Hey @wise-deer and @quick-wren please cross-check cache TTL",
		"client_id": "cid-ow-mention",
	})
	if w2.Code != http.StatusOK {
		t.Fatalf("@mention room send = %d %s", w2.Code, w2.Body.String())
	}
	if len(registry.mailbox[deer.ID]) != 1 || len(registry.mailbox[wren.ID]) != 1 {
		t.Fatalf("mentioned agents missing mail: deer=%d wren=%d", len(registry.mailbox[deer.ID]), len(registry.mailbox[wren.ID]))
	}
	if len(registry.mailbox[crow.ID]) != 0 {
		t.Fatalf("unmentioned bright-crow unexpectedly received @mention mail: %+v", registry.mailbox[crow.ID])
	}

	// 3. Threaded reply routes to thread participant + binds agent reply turn to ThreadID.
	registry.mailbox = map[string][]MailMessage{}
	rootEv := Emit("reply", deer.ID, deer.Name, "Round 1 boundary audit complete: 2 findings.")
	w3 := postSend(map[string]any{
		"agent":     owRoom.ID,
		"text":      "Can you double-check worker/src/cache.ts?",
		"client_id": "cid-ow-thread-1",
		"thread_id": rootEv.ID,
	})
	if w3.Code != http.StatusOK {
		t.Fatalf("thread send = %d %s", w3.Code, w3.Body.String())
	}
	// Only wise-deer participated in rootEv, so only wise-deer gets woken!
	if len(registry.mailbox[deer.ID]) != 1 || len(registry.mailbox[wren.ID]) != 0 || len(registry.mailbox[crow.ID]) != 0 {
		t.Fatalf("thread participant routing wrong: deer=%d wren=%d crow=%d",
			len(registry.mailbox[deer.ID]), len(registry.mailbox[wren.ID]), len(registry.mailbox[crow.ID]))
	}
	queued := registry.mailbox[deer.ID][0]
	if queued.ThreadID != rootEv.ID || !strings.Contains(queued.Text, `(re wise-deer: "Round 1 boundary audit complete`) {
		t.Fatalf("queued thread mail = %+v", queued)
	}

	// Simulate flushMailbox setting active thread when delivering to wise-deer,
	// then wise-deer replying via /local/send.
	setContactActiveThread(deer.ID, queued.ThreadID)
	replyBody, _ := json.Marshal(map[string]any{
		"contact": deer.ID,
		"text":    "Checked cache.ts — TTL is 300s and session-scoped.",
	})
	localW := httptest.NewRecorder()
	handleLocalSend(localW, httptest.NewRequest(http.MethodPost, "/local/send", bytes.NewReader(replyBody)))
	if localW.Code != http.StatusOK {
		t.Fatalf("handleLocalSend = %d %s", localW.Code, localW.Body.String())
	}
	evs := eventsSince(0)
	lastEv := evs[len(evs)-1]
	if lastEv.Type != "reply" || lastEv.Agent != deer.ID || lastEv.ThreadID != rootEv.ID {
		t.Fatalf("bound reply event = %+v, want thread_id=%d", lastEv, rootEv.ID)
	}

	// Delivering a top-level (ThreadID=0) turn clears active thread binding.
	setContactActiveThread(deer.ID, 0)
	topReplyBody, _ := json.Marshal(map[string]any{
		"contact": deer.ID,
		"text":    "Top-level update back in main stream.",
	})
	topW := httptest.NewRecorder()
	handleLocalSend(topW, httptest.NewRequest(http.MethodPost, "/local/send", bytes.NewReader(topReplyBody)))
	evs2 := eventsSince(lastEv.ID)
	if len(evs2) != 1 || evs2[0].ThreadID != 0 {
		t.Fatalf("top-level reply after clear = %+v", evs2)
	}

	// 4. Cross-conversation / missing thread_id rejection (WD-B4):
	// A private ludwig event from /workspace/magnus MUST NOT be quotable or
	// routable inside #options-whisper, #crew, or wise-deer's 1:1 DM.
	registry.mailbox[deer.ID] = nil
	registry.mailbox[wren.ID] = nil
	registry.mailbox[crow.ID] = nil
	registry.mailbox[lone.ID] = nil

	privateLoneEv := Emit("reply", lone.ID, lone.Name, "private magnus-only secret context")
	for _, badTarget := range []string{owRoom.ID, roomCrewID, deer.ID} {
		wBad := postSend(map[string]any{
			"agent":     badTarget,
			"text":      "Try smuggling cross-room thread quote",
			"client_id": "cid-bad-thread-" + badTarget,
			"thread_id": privateLoneEv.ID,
		})
		if wBad.Code != http.StatusBadRequest {
			t.Fatalf("cross-conversation thread_id to %s returned %d (%s), want 400", badTarget, wBad.Code, wBad.Body.String())
		}
	}
	// Missing thread_id and negative thread_id also fail closed with 400.
	wMissing := postSend(map[string]any{
		"agent":     owRoom.ID,
		"text":      "Unknown root",
		"client_id": "cid-missing-thread",
		"thread_id": 999999,
	})
	if wMissing.Code != http.StatusBadRequest {
		t.Fatalf("missing thread_id = %d, want 400", wMissing.Code)
	}
	wNeg := postSend(map[string]any{
		"agent":     owRoom.ID,
		"text":      "Negative root",
		"client_id": "cid-neg-thread",
		"thread_id": -5,
	})
	if wNeg.Code != http.StatusBadRequest {
		t.Fatalf("negative thread_id = %d, want 400", wNeg.Code)
	}
	for _, id := range []string{deer.ID, wren.ID, crow.ID, lone.ID} {
		if len(registry.mailbox[id]) != 0 {
			t.Fatalf("rejected thread_id unexpectedly queued mail to %s: %+v", id, registry.mailbox[id])
		}
	}
}
