package main

// magnus.go — the read-only Mobile Magnus projection.
//
// A Magnus-aware remote adapter owns the authoritative snapshot. It posts the
// snapshot under its existing local transport lease; Bridge validates that the
// lease is fresh and still current, orders replacements by a lease-scoped
// sequence, and exposes a compact paired-device API. The projection is memory
// only: a daemon restart or expired lease is honestly unavailable until Magnus
// republishes it.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	magnusSchemaVersion  = 1
	magnusMaxAgents      = 500
	magnusMaxReviews     = 500
	magnusMaxProjects          = 250
	magnusMaxModelsPerProvider = 64
	magnusMaxRounds            = 100
	magnusMaxFindings    = 500
	magnusMaxExpertise   = 32
	magnusMaxMarkdown    = 512 * 1024
	magnusMaxDetailBytes = 4 * 1024 * 1024
)

type magnusAgent struct {
	ID              string   `json:"id"`
	BridgeContactID *string  `json:"bridge_contact_id"`
	Name            string   `json:"name"`
	Directory       string   `json:"directory"`
	ProjectID       string   `json:"project_id"`
	Provider        string   `json:"provider"`
	Model           *string  `json:"model"`
	Kind            string   `json:"kind"`
	Status          string   `json:"status"`
	Health          *string  `json:"health"`
	Expertise       []string `json:"expertise"`
	AttentionCount  int      `json:"attention_count"`
	Busy            bool     `json:"busy"`
	CreatedAt       *string  `json:"created_at"`
	PurgedAt        *string  `json:"purged_at"`
}

type magnusReviewSummary struct {
	ID               string  `json:"id"`
	ProjectID        string  `json:"project_id"`
	AuthorAgentID    *string `json:"author_agent_id"`
	AuthorName       *string `json:"author_name"`
	ReviewerAgentID  *string `json:"reviewer_agent_id"`
	ReviewerName     *string `json:"reviewer_name"`
	ReviewerProvider *string `json:"reviewer_provider"`
	Title            string  `json:"title"`
	State            string  `json:"state"`
	Unread           bool    `json:"unread"`
	RoundCount       int     `json:"round_count"`
	LatestRound      int     `json:"latest_round"`
	FindingCount     int     `json:"finding_count"`
	UpdatedAt        *string `json:"updated_at"`
}

type magnusCoordSummary struct {
	Available      bool    `json:"available"`
	UpdatedAt      *string `json:"updated_at"`
	ActiveWork     int     `json:"active_work_count"`
	DecisionCount  int     `json:"decision_count"`
	DiscoveryCount int     `json:"discovery_count"`
}

type magnusProject struct {
	ID             string             `json:"id"`
	Name           string             `json:"name"`
	Directory      string             `json:"directory"`
	AgentCount     int                `json:"agent_count"`
	ActiveCount    int                `json:"active_count"`
	AttentionCount int                `json:"attention_count"`
	Coord          magnusCoordSummary `json:"coord"`
}

type magnusFinding struct {
	ID       string `json:"id"`
	Severity string `json:"severity"`
	Title    string `json:"title"`
	Body     string `json:"body"`
	Status   string `json:"status"`
}

type magnusReviewRound struct {
	Number    int             `json:"number"`
	State     string          `json:"state"`
	CreatedAt *string         `json:"created_at"`
	Markdown  string          `json:"markdown"`
	Findings  []magnusFinding `json:"findings"`
}

type magnusReviewDetail struct {
	ID     string              `json:"id"`
	Rounds []magnusReviewRound `json:"rounds"`
}

type magnusModelOption struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Default bool   `json:"default"`
}

type magnusSnapshotRequest struct {
	Lease          string                         `json:"lease"`
	SchemaVersion  int                            `json:"schema_version"`
	Seq            int64                          `json:"seq"`
	GeneratedAt    string                         `json:"generated_at"`
	DND            bool                           `json:"dnd"`
	AttentionCount int                            `json:"attention_count"`
	Agents         []magnusAgent                  `json:"agents"`
	Reviews        []magnusReviewSummary          `json:"reviews"`
	Projects       []magnusProject                `json:"projects"`
	Models         map[string][]magnusModelOption `json:"models,omitempty"`
	ReviewDetails  []magnusReviewDetail           `json:"review_details"`
}

type magnusPublicResponse struct {
	SchemaVersion  int                            `json:"schema_version"`
	Available      bool                           `json:"available"`
	Reason         *string                        `json:"reason"`
	SourceEpoch    *string                        `json:"source_epoch"`
	Seq            int64                          `json:"seq"`
	GeneratedAt    *string                        `json:"generated_at"`
	LeaseAgeS      *int64                         `json:"lease_age_s"`
	DND            bool                           `json:"dnd"`
	AttentionCount int                            `json:"attention_count"`
	Agents         []magnusAgent                  `json:"agents"`
	Reviews        []magnusReviewSummary          `json:"reviews"`
	Projects       []magnusProject                `json:"projects"`
	Models         map[string][]magnusModelOption `json:"models"`
}

type magnusProjection struct {
	Lease       string
	SourceEpoch string
	Seq         int64
	ReceivedAt  time.Time
	GeneratedAt string
	DND         bool
	Attention   int
	Agents      []magnusAgent
	Reviews     []magnusReviewSummary
	Projects    []magnusProject
	Models      map[string][]magnusModelOption
	Details     map[string]magnusReviewDetail
}

var (
	magnusMu   sync.RWMutex
	magnusView magnusProjection
)

func magnusString(s string) *string { return &s }
func magnusInt64(n int64) *int64    { return &n }

func magnusEmpty(reason string) magnusPublicResponse {
	return magnusPublicResponse{
		SchemaVersion: magnusSchemaVersion,
		Available:     false,
		Reason:        magnusString(reason),
		Agents:        []magnusAgent{},
		Reviews:       []magnusReviewSummary{},
		Projects:      []magnusProject{},
		Models:        map[string][]magnusModelOption{},
	}
}

// magnusLeaseCurrentLocked reports whether token names a fresh Emacs remote
// lease that still owns its projection lane: either at least one of its contact
// mappings is still current, or (when 0 active contacts are hosted so Mobile
// Magnus stays available across archive-all / idle transitions) token is the
// newest Emacs lease. remoteMu is held.
func magnusLeaseCurrentLocked(token string) (*remoteLease, bool) {
	l := remoteLeases[token]
	if l == nil || l.stale() || l.flavor != "emacs" {
		return l, false
	}
	if len(l.agents) == 0 {
		return l, remoteLatestEmacsLease == token
	}
	for id := range l.agents {
		if remoteLeaseByContact[id] == token {
			return l, true
		}
	}
	return l, false
}

func magnusPublicView() magnusPublicResponse {
	// Copy the identity without nesting magnusMu under remoteMu. A replacement
	// between the two reads is detected and retried.
	for attempt := 0; attempt < 3; attempt++ {
		magnusMu.RLock()
		lease, epoch, seq := magnusView.Lease, magnusView.SourceEpoch, magnusView.Seq
		magnusMu.RUnlock()
		if lease == "" {
			return magnusEmpty("no-magnus-lease")
		}

		remoteMu.Lock()
		l, fresh := magnusLeaseCurrentLocked(lease)
		var age int64
		if l != nil {
			age = max(0, int64(time.Since(l.lastSeen).Seconds()))
		}
		remoteMu.Unlock()
		if !fresh {
			out := magnusEmpty("stale")
			out.SourceEpoch = magnusString(epoch)
			out.Seq = seq
			out.LeaseAgeS = magnusInt64(age)
			return out
		}

		magnusMu.RLock()
		if magnusView.Lease != lease || magnusView.SourceEpoch != epoch || magnusView.Seq != seq {
			magnusMu.RUnlock()
			continue
		}
		generated := magnusView.GeneratedAt
		out := magnusPublicResponse{
			SchemaVersion:  magnusSchemaVersion,
			Available:      true,
			Reason:         nil,
			SourceEpoch:    magnusString(epoch),
			Seq:            seq,
			GeneratedAt:    magnusString(generated),
			LeaseAgeS:      magnusInt64(age),
			DND:            magnusView.DND,
			AttentionCount: magnusView.Attention,
			Agents:         magnusView.Agents,
			Reviews:        magnusView.Reviews,
			Projects:       magnusView.Projects,
			Models:         magnusView.Models,
		}
		magnusMu.RUnlock()
		return out
	}
	return magnusEmpty("no-snapshot")
}

func magnusBroadcastReplace(snapshot magnusPublicResponse) {
	payload, _ := json.Marshal(map[string]any{
		"schema_version": magnusSchemaVersion,
		"source_epoch":   snapshot.SourceEpoch,
		"seq":            snapshot.Seq,
		"op":             "replace",
		"snapshot":       snapshot,
	})
	broadcast(fmt.Sprintf("event: magnus\ndata: %s\n\n", payload))
}

func magnusBroadcastUnavailable(epoch string, seq int64, reason string) {
	payload, _ := json.Marshal(map[string]any{
		"schema_version": magnusSchemaVersion,
		"source_epoch":   epoch,
		"seq":            seq,
		"op":             "unavailable",
		"reason":         reason,
	})
	broadcast(fmt.Sprintf("event: magnus\ndata: %s\n\n", payload))
}

// magnusDropLeaseLocked invalidates the projection owned by token. remoteMu is
// held by remoteDeleteLeaseLocked, preserving the remoteMu -> magnusMu order.
func magnusDropLeaseLocked(token string) {
	magnusMu.Lock()
	if magnusView.Lease != token {
		magnusMu.Unlock()
		return
	}
	epoch, seq := magnusView.SourceEpoch, magnusView.Seq+1
	magnusView = magnusProjection{}
	magnusMu.Unlock()
	magnusBroadcastUnavailable(epoch, seq, "no-magnus-lease")
}

func handleMagnusSnapshot(w http.ResponseWriter, r *http.Request) {
	data, ok := readBody(w, r)
	if !ok {
		return
	}
	var req magnusSnapshotRequest
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-request"})
		return
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-request"})
		return
	}
	if err := validateMagnusSnapshot(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid-snapshot", "detail": err.Error()})
		return
	}

	remoteMu.Lock()
	remoteReapLocked()
	l, fresh := magnusLeaseCurrentLocked(req.Lease)
	if !fresh {
		if l != nil && l.stale() {
			remoteDeleteLeaseLocked(req.Lease)
		}
		remoteMu.Unlock()
		writeJSON(w, http.StatusGone, map[string]string{"error": "lease-expired"})
		return
	}
	for _, agent := range req.Agents {
		if agent.BridgeContactID != nil && !l.agents[*agent.BridgeContactID] {
			remoteMu.Unlock()
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "contact-not-hosted"})
			return
		}
	}

	magnusMu.Lock()
	if magnusView.Lease == req.Lease && req.Seq <= magnusView.Seq {
		magnusMu.Unlock()
		remoteMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "applied": false})
		return
	}
	epoch := magnusView.SourceEpoch
	if magnusView.Lease != req.Lease || epoch == "" {
		epoch = randomHex(16)
	}
	details := make(map[string]magnusReviewDetail, len(req.ReviewDetails))
	for _, detail := range req.ReviewDetails {
		details[detail.ID] = detail
	}
	magnusView = magnusProjection{
		Lease: req.Lease, SourceEpoch: epoch, Seq: req.Seq,
		ReceivedAt: time.Now(), GeneratedAt: req.GeneratedAt,
		DND: req.DND, Attention: req.AttentionCount,
		Agents: req.Agents, Reviews: req.Reviews, Projects: req.Projects,
		Models: req.Models, Details: details,
	}
	magnusMu.Unlock()
	remoteMu.Unlock()

	snapshot := magnusPublicView()
	if snapshot.Available {
		magnusBroadcastReplace(snapshot)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "applied": true, "source_epoch": epoch, "seq": req.Seq,
	})
}

func handleMagnusStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, magnusPublicView())
}

func handleMagnusReview(w http.ResponseWriter, r *http.Request) {
	raw := strings.TrimPrefix(r.URL.Path, "/api/magnus/reviews/")
	id, err := url.PathUnescape(raw)
	if err != nil || !validMagnusID(id) || strings.Contains(id, "/") {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
		return
	}

	var detail magnusReviewDetail
	var epoch string
	var seq int64
	var ok bool
	for attempt := 0; attempt < 3; attempt++ {
		public := magnusPublicView()
		if !public.Available {
			writeJSON(w, http.StatusServiceUnavailable, public)
			return
		}
		magnusMu.RLock()
		stable := public.SourceEpoch != nil &&
			magnusView.SourceEpoch == *public.SourceEpoch &&
			magnusView.Seq == public.Seq
		if stable {
			detail, ok = magnusView.Details[id]
			epoch, seq = magnusView.SourceEpoch, magnusView.Seq
		}
		magnusMu.RUnlock()
		if stable {
			break
		}
	}
	if epoch == "" {
		writeJSON(w, http.StatusServiceUnavailable, magnusEmpty("no-snapshot"))
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
		return
	}

	round := 0
	if rawRound := r.URL.Query().Get("round"); rawRound != "" {
		round, err = strconv.Atoi(rawRound)
		if err != nil || round <= 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-round"})
			return
		}
	}
	selected, found := selectMagnusRound(detail.Rounds, round)
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "round-not-found"})
		return
	}

	h := sha256.Sum256([]byte(fmt.Sprintf("%s:%d:%s:%d", epoch, seq, id, selected.Number)))
	etag := `"` + hex.EncodeToString(h[:16]) + `"`
	w.Header().Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"schema_version": magnusSchemaVersion,
		"available":      true,
		"source_epoch":   epoch,
		"seq":            seq,
		"id":             id,
		"rounds":         detail.Rounds,
		"round":          selected,
	})
}

func selectMagnusRound(rounds []magnusReviewRound, wanted int) (magnusReviewRound, bool) {
	if len(rounds) == 0 {
		return magnusReviewRound{}, false
	}
	if wanted == 0 {
		best := rounds[0]
		for _, round := range rounds[1:] {
			if round.Number > best.Number {
				best = round
			}
		}
		return best, true
	}
	for _, round := range rounds {
		if round.Number == wanted {
			return round, true
		}
	}
	return magnusReviewRound{}, false
}

func validateMagnusSnapshot(req *magnusSnapshotRequest) error {
	if req.SchemaVersion != magnusSchemaVersion {
		return fmt.Errorf("unsupported schema_version")
	}
	if req.Lease == "" || len(req.Lease) > 256 || req.Seq <= 0 {
		return fmt.Errorf("invalid lease or seq")
	}
	if _, err := time.Parse(time.RFC3339Nano, req.GeneratedAt); err != nil {
		return fmt.Errorf("invalid generated_at")
	}
	if req.AttentionCount < 0 || len(req.Agents) > magnusMaxAgents ||
		len(req.Reviews) > magnusMaxReviews || len(req.Projects) > magnusMaxProjects ||
		len(req.ReviewDetails) > magnusMaxReviews {
		return fmt.Errorf("count out of range")
	}
	if req.Agents == nil {
		req.Agents = []magnusAgent{}
	}
	if req.Reviews == nil {
		req.Reviews = []magnusReviewSummary{}
	}
	if req.Projects == nil {
		req.Projects = []magnusProject{}
	}
	if req.ReviewDetails == nil {
		req.ReviewDetails = []magnusReviewDetail{}
	}
	normalizedModels := map[string][]magnusModelOption{}
	for prov, list := range req.Models {
		if !oneOf(prov, "claude", "codex", "agy") || len(list) > magnusMaxModelsPerProvider {
			return fmt.Errorf("invalid models")
		}
		seenModel := map[string]bool{}
		clean := make([]magnusModelOption, 0, len(list))
		for _, opt := range list {
			if !validMagnusModelID(opt.ID) || seenModel[opt.ID] || !boundedMagnusText(opt.Label, 128) {
				return fmt.Errorf("invalid model option")
			}
			label := opt.Label
			if label == "" {
				label = opt.ID
			}
			seenModel[opt.ID] = true
			clean = append(clean, magnusModelOption{ID: opt.ID, Label: label, Default: opt.Default})
		}
		normalizedModels[prov] = clean
	}
	req.Models = normalizedModels

	agentIDs, reviewIDs, projectIDs := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for i := range req.Projects {
		p := &req.Projects[i]
		if !validMagnusID(p.ID) || !boundedMagnusText(p.Name, 256) ||
			!boundedMagnusText(p.Directory, 4096) || projectIDs[p.ID] ||
			p.AgentCount < 0 || p.ActiveCount < 0 || p.AttentionCount < 0 ||
			p.Coord.ActiveWork < 0 || p.Coord.DecisionCount < 0 || p.Coord.DiscoveryCount < 0 ||
			!validMagnusTimestamp(p.Coord.UpdatedAt) {
			return fmt.Errorf("invalid project")
		}
		projectIDs[p.ID] = true
	}
	for i := range req.Agents {
		a := &req.Agents[i]
		if a.Expertise == nil {
			a.Expertise = []string{}
		}
		if !validMagnusID(a.ID) || agentIDs[a.ID] || !validMagnusID(a.ProjectID) ||
			!projectIDs[a.ProjectID] || !boundedMagnusText(a.Name, 256) ||
			!boundedMagnusText(a.Directory, 4096) ||
			!oneOf(a.Provider, "claude", "codex", "agy") ||
			!oneOf(a.Kind, "interactive", "headless") ||
			!oneOf(a.Status, "running", "stopped", "suspended", "finished", "errored", "purged") ||
			a.AttentionCount < 0 || len(a.Expertise) > magnusMaxExpertise ||
			!validMagnusOptional(a.BridgeContactID, 160) || !validMagnusOptional(a.Model, 128) ||
			!validMagnusOptional(a.Health, 64) || !validMagnusTimestamp(a.CreatedAt) ||
			!validMagnusTimestamp(a.PurgedAt) {
			return fmt.Errorf("invalid agent")
		}
		for _, expertise := range a.Expertise {
			if !boundedMagnusText(expertise, 128) {
				return fmt.Errorf("invalid expertise")
			}
		}
		agentIDs[a.ID] = true
	}
	for i := range req.Reviews {
		r := &req.Reviews[i]
		if !validMagnusID(r.ID) || reviewIDs[r.ID] || !validMagnusID(r.ProjectID) ||
			!projectIDs[r.ProjectID] || !boundedMagnusText(r.Title, 512) ||
			!boundedMagnusText(r.State, 64) || r.RoundCount < 0 || r.LatestRound < 0 ||
			r.FindingCount < 0 || !validMagnusOptional(r.AuthorAgentID, 160) ||
			!validMagnusOptional(r.AuthorName, 256) || !validMagnusOptional(r.ReviewerAgentID, 160) ||
			!validMagnusOptional(r.ReviewerName, 256) || !validMagnusOptional(r.ReviewerProvider, 32) ||
			!validMagnusTimestamp(r.UpdatedAt) {
			return fmt.Errorf("invalid review")
		}
		reviewIDs[r.ID] = true
	}
	totalDetail := 0
	detailIDs := map[string]bool{}
	for i := range req.ReviewDetails {
		d := &req.ReviewDetails[i]
		if d.Rounds == nil {
			d.Rounds = []magnusReviewRound{}
		}
		if !validMagnusID(d.ID) || !reviewIDs[d.ID] || detailIDs[d.ID] || len(d.Rounds) > magnusMaxRounds {
			return fmt.Errorf("invalid review detail")
		}
		roundIDs := map[int]bool{}
		for j := range d.Rounds {
			round := &d.Rounds[j]
			if round.Findings == nil {
				round.Findings = []magnusFinding{}
			}
			if round.Number <= 0 || roundIDs[round.Number] || !boundedMagnusText(round.State, 64) ||
				!validMagnusTimestamp(round.CreatedAt) || len(round.Markdown) > magnusMaxMarkdown ||
				len(round.Findings) > magnusMaxFindings {
				return fmt.Errorf("invalid review round")
			}
			totalDetail += len(round.Markdown)
			for _, finding := range round.Findings {
				if !validMagnusID(finding.ID) || !boundedMagnusText(finding.Severity, 32) ||
					!boundedMagnusText(finding.Title, 512) || !boundedMagnusText(finding.Body, 32*1024) ||
					!boundedMagnusText(finding.Status, 64) {
					return fmt.Errorf("invalid finding")
				}
				totalDetail += len(finding.Body)
			}
			roundIDs[round.Number] = true
		}
		detailIDs[d.ID] = true
	}
	if totalDetail > magnusMaxDetailBytes {
		return fmt.Errorf("review detail too large")
	}

	// Stable ordering makes fixtures, ETags, and replacement comparisons
	// deterministic even when Magnus registries were assembled from hash maps.
	sort.Slice(req.Agents, func(i, j int) bool { return req.Agents[i].ID < req.Agents[j].ID })
	sort.Slice(req.Reviews, func(i, j int) bool { return req.Reviews[i].ID < req.Reviews[j].ID })
	sort.Slice(req.Projects, func(i, j int) bool { return req.Projects[i].ID < req.Projects[j].ID })
	sort.Slice(req.ReviewDetails, func(i, j int) bool { return req.ReviewDetails[i].ID < req.ReviewDetails[j].ID })
	return nil
}

func validMagnusID(s string) bool {
	if len(s) < 1 || len(s) > 160 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-') {
			return false
		}
	}
	return true
}

func validMagnusModelID(s string) bool {
	if len(s) < 1 || len(s) > 128 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if i == 0 {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) {
				return false
			}
			continue
		}
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || c == '_' || c == '.' || c == ':' || c == '/' || c == '-') {
			return false
		}
	}
	return true
}

func boundedMagnusText(s string, maxBytes int) bool {
	return len(s) <= maxBytes && !strings.ContainsRune(s, 0)
}

func validMagnusOptional(s *string, maxBytes int) bool {
	return s == nil || boundedMagnusText(*s, maxBytes)
}

func validMagnusTimestamp(s *string) bool {
	if s == nil {
		return true
	}
	_, err := time.Parse(time.RFC3339Nano, *s)
	return err == nil
}

func oneOf(value string, allowed ...string) bool {
	for _, candidate := range allowed {
		if value == candidate {
			return true
		}
	}
	return false
}
