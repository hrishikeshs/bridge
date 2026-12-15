package main

// rooms.go — Party Line (#crew) and Project Channels (#<project>).
//
// A room is a shared thread the human and a set of registered agents see at
// once. Every room lives in the "room:" id namespace so it can never collide
// with a contact uuid or name, and it is never registered as a contact — so
// registry.Resolve returns nil for it, keeping pane-keyed endpoints
// (approve/interrupt) refusing room IDs by construction.
//
// Project channels ("room:project:<id>", display "#<slug>") are pure explicit
// user-created channels persisted in ~/.bridge/projects.json (projects.go),
// letting the phone watch all 2–4 agents in a project's allowlisted folder(s)
// advance together, target specific agents via @-mentions, hold threaded
// sub-conversations, and spawn new agents directly into empty channels.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

const (
	// roomCrewID is the thread/event key for the built-in whole-roster party line.
	roomCrewID = "room:crew"
	// roomCrewName is the crew room's display handle. Daemon-authored only (H9).
	roomCrewName = "#crew"
	// roomProjectPrefix namespaces auto-discovered per-project channels.
	roomProjectPrefix = "room:project:"
)

// isRoom reports whether a target handle addresses a room rather than a contact.
func isRoom(id string) bool { return strings.HasPrefix(id, "room:") }

// isRoomTarget reports whether a `bridge send --to` value names the crew room.
func isRoomTarget(to string) bool {
	return to == roomCrewName || to == "crew" || to == roomCrewID
}

// roomInfo is the shape /api/status advertises so the phone renders both #crew
// and explicit per-project channels without hardcoding IDs, names, or membership.
type roomInfo struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Kind      string   `json:"kind,omitempty"`
	Directory string   `json:"directory,omitempty"`
	Folders   []string `json:"folders,omitempty"`
	Members   []string `json:"members,omitempty"`
}

// MarshalJSON keeps #crew compact ({"id":"room:crew","name":"#crew"}) while
// guaranteeing that every kind:"project" room always carries non-null JSON
// arrays for "folders" and "members" (even at 0 members, so Array.isArray
// checks in the PWA never fall back to the whole #crew roster).
func (r roomInfo) MarshalJSON() ([]byte, error) {
	if r.Kind == "project" {
		folders := r.Folders
		if folders == nil {
			folders = []string{}
		}
		members := r.Members
		if members == nil {
			members = []string{}
		}
		return json.Marshal(struct {
			ID        string   `json:"id"`
			Name      string   `json:"name"`
			Kind      string   `json:"kind"`
			Directory string   `json:"directory,omitempty"`
			Folders   []string `json:"folders"`
			Members   []string `json:"members"`
		}{
			ID:        r.ID,
			Name:      r.Name,
			Kind:      r.Kind,
			Directory: r.Directory,
			Folders:   folders,
			Members:   members,
		})
	}
	return json.Marshal(struct {
		ID      string   `json:"id"`
		Name    string   `json:"name"`
		Kind    string   `json:"kind,omitempty"`
		Members []string `json:"members,omitempty"`
	}{
		ID:      r.ID,
		Name:    r.Name,
		Kind:    r.Kind,
		Members: r.Members,
	})
}

func canonicalProjectDir(dir string) string {
	d := strings.TrimSpace(dir)
	if d == "" {
		return ""
	}
	if d == "~" || strings.HasPrefix(d, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if d == "~" {
				d = home
			} else {
				d = filepath.Join(home, d[2:])
			}
		}
	}
	d = filepath.Clean(d)
	if d == "" || d == "." || d == "/" || d == "~" {
		return ""
	}
	return d
}

// roomList returns #crew followed by all explicit user-created project channels
// (including channels that currently have 0 registered members). Bridge never
// auto-guesses #<cwd> channels from contact working directories.
func roomList() []roomInfo {
	out := []roomInfo{{ID: roomCrewID, Name: roomCrewName}}
	if len(snapshotProjectChannels()) == 0 {
		return out
	}
	channels, _, containers := buildProjectsView()
	roster := registry.Roster()

	membersByChannel := make(map[string][]string, len(channels))
	for _, c := range roster {
		if ownerID := contactChannelOwner(c.Directory, channels, containers); ownerID != "" {
			membersByChannel[ownerID] = append(membersByChannel[ownerID], c.ID)
		}
	}

	for _, ch := range channels {
		members := membersByChannel[ch.ID]
		if members == nil {
			members = []string{}
		} else {
			sort.Strings(members)
		}
		primaryDir := ""
		if len(ch.Folders) > 0 {
			primaryDir = ch.Folders[0]
		}
		folders := make([]string, len(ch.Folders))
		copy(folders, ch.Folders)
		out = append(out, roomInfo{
			ID:        ch.ID,
			Name:      ch.Name,
			Kind:      "project",
			Directory: primaryDir,
			Folders:   folders,
			Members:   members,
		})
	}
	return out
}

// resolveRoom looks up a room by internal ID ("room:crew", "room:project:..."),
// "#name" ("#options-whisper"), or bare slug ("options-whisper").
func resolveRoom(target string) (roomInfo, bool) {
	t := strings.TrimSpace(target)
	if t == "" {
		return roomInfo{}, false
	}
	if isRoomTarget(t) {
		return roomInfo{ID: roomCrewID, Name: roomCrewName}, true
	}
	low := strings.ToLower(t)
	for _, r := range roomList() {
		if r.ID == t || strings.ToLower(r.Name) == low || strings.TrimPrefix(strings.ToLower(r.Name), "#") == low {
			return r, true
		}
	}
	return roomInfo{}, false
}

func roomContacts(r roomInfo) []*Contact {
	roster := registry.Roster()
	if r.ID == roomCrewID {
		return roster
	}
	allow := make(map[string]bool, len(r.Members))
	for _, id := range r.Members {
		allow[id] = true
	}
	out := make([]*Contact, 0, len(r.Members))
	for _, c := range roster {
		if allow[c.ID] {
			out = append(out, c)
		}
	}
	return out
}

var roomMentionRe = regexp.MustCompile(`(?:^|[\s(])@([A-Za-z0-9][A-Za-z0-9_-]{0,63})\b`)

// extractRoomMentions resolves @-mentions in text against a room's member
// contacts. @all / @channel / @here selects every member in the room.
func extractRoomMentions(text string, members []*Contact) (targets []*Contact, mentionNames []string, mentionAll bool) {
	matches := roomMentionRe.FindAllStringSubmatch(text, -1)
	if len(matches) == 0 {
		return nil, nil, false
	}
	byName := make(map[string]*Contact, len(members))
	for _, c := range members {
		byName[strings.ToLower(c.Name)] = c
	}
	seenID := map[string]bool{}
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		raw := strings.ToLower(m[1])
		if raw == "all" || raw == "channel" || raw == "here" {
			return members, []string{"all"}, true
		}
		if c := byName[raw]; c != nil && !seenID[c.ID] {
			seenID[c.ID] = true
			targets = append(targets, c)
			mentionNames = append(mentionNames, c.Name)
		}
	}
	return targets, mentionNames, false
}

// threadParticipantContacts returns the subset of members that authored or
// replied in threadID. Falls back to all members when no member is on the
// thread yet (e.g. a human-started root message).
func threadParticipantContacts(threadID int64, members []*Contact) []*Contact {
	if threadID <= 0 {
		return members
	}
	ids := threadParticipantIDs(threadID)
	if len(ids) == 0 {
		return members
	}
	inThread := make(map[string]bool, len(ids))
	for _, id := range ids {
		inThread[id] = true
	}
	var out []*Contact
	for _, c := range members {
		if inThread[c.ID] {
			out = append(out, c)
		}
	}
	if len(out) == 0 {
		return members
	}
	return out
}

// fanoutContacts delivers one room message to the selected target contacts
// (skipping skipID), using direct holdInbound when targeting a single live
// agent and staggered holdInboundStaggered across multiple live recipients to
// prevent API thundering herds.
func fanoutContacts(targets []*Contact, from, via, roomName, text, skipID string, threadID int64) bool {
	var recipients []*Contact
	for _, c := range targets {
		if c.ID != skipID {
			recipients = append(recipients, c)
		}
	}
	singleTarget := len(recipients) == 1
	anyLive := false
	liveIndex := 0
	for _, c := range recipients {
		m := MailMessage{
			From: from, Via: via, Text: text, TS: nowUTC(),
			Room: roomName, ThreadID: threadID, Emitted: true,
		}
		if c.Status == "live" {
			if singleTarget {
				holdInbound(c, m)
			} else {
				holdInboundStaggered(c, m, fanoutOffset(liveIndex))
			}
			liveIndex++
			anyLive = true
		} else {
			registry.Queue(c.ID, m)
		}
	}
	return anyLive
}

// fanoutRoom preserves the original #crew broadcast helper on top of fanoutContacts.
func fanoutRoom(from, via, text, skipID string) bool {
	return fanoutContacts(registry.Roster(), from, via, roomCrewName, text, skipID, 0)
}

// ---------------------------------------------------------------------------
// Room cooldown — per-room one-post-per-human-turn guard against agent loops.
// ---------------------------------------------------------------------------

var (
	roomCooldownMu  sync.Mutex
	spokeSinceHuman = map[string]map[string]bool{} // room id -> contact id -> spoke this turn
)

// roomHumanSpoke resets a room's cooldown: a human message opens one new
// speaking slot for every agent in that room.
func roomHumanSpoke(room string) {
	roomCooldownMu.Lock()
	delete(spokeSinceHuman, room)
	roomCooldownMu.Unlock()
}

// roomAgentMaySpeak consumes an agent's speaking slot for the current human
// turn in the specified room.
func roomAgentMaySpeak(room, contact string) bool {
	roomCooldownMu.Lock()
	defer roomCooldownMu.Unlock()
	m := spokeSinceHuman[room]
	if m == nil {
		m = map[string]bool{}
		spokeSinceHuman[room] = m
	}
	if m[contact] {
		return false
	}
	m[contact] = true
	return true
}
