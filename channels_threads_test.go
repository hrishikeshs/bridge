package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestProjectChannelsAndMentionRouting(t *testing.T) {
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
}
