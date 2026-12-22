package main

// magnus_intents.go — bounded, durable Mobile Magnus Phase 2 intents.
//
// The phone submits a small allowlisted desired-state request. Bridge validates
// it against the fresh read model, persists a receipt before dispatch, and lets
// the lease-owning Emacs adapter pull and complete it. Arbitrary paths, Elisp,
// and terminal keys never cross this boundary.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	magnusIntentSchemaVersion = 1
	magnusIntentMaxStored     = 500
	magnusIntentMaxBatch      = 10
	magnusIntentMaxInitial    = 8 * 1024
	magnusIntentMaxError      = 512
	magnusIntentPendingTTL    = 15 * time.Minute
	magnusIntentCreateTTL     = 2 * time.Minute
	magnusIntentReceiptTTL    = 24 * time.Hour
	magnusIntentRetryAfter    = 2 * time.Second
)

var magnusIntentActions = map[string]bool{
	"create_agent":    true,
	"archive_agent":   true,
	"resurrect_agent": true,
	"suspend_agent":   true,
	"resume_agent":    true,
	"toggle_dnd":      true,
}

type magnusIntentReceipt struct {
	IntentID  string  `json:"intent_id"`
	ClientID  string  `json:"client_id"`
	Action    string  `json:"action"`
	Status    string  `json:"status"`
	CreatedAt string  `json:"created_at"`
	UpdatedAt string  `json:"updated_at"`
	AgentID   *string `json:"agent_id"`
	Error     *string `json:"error"`
}

type magnusIntentEntry struct {
	Receipt       magnusIntentReceipt `json:"receipt"`
	Args          json.RawMessage     `json:"args"`
	BodyHash      string              `json:"body_hash"`
	DispatchLease string              `json:"dispatch_lease,omitempty"`
	DispatchedAt  string              `json:"dispatched_at,omitempty"`
}

type magnusIntentFile struct {
	SchemaVersion int                  `json:"schema_version"`
	Intents       []*magnusIntentEntry `json:"intents"`
}

type magnusIntentDispatch struct {
	IntentID  string          `json:"intent_id"`
	Action    string          `json:"action"`
	Args      json.RawMessage `json:"args"`
	CreatedAt string          `json:"created_at"`
}

type magnusIntentRequest struct {
	SchemaVersion int             `json:"schema_version"`
	ClientID      string          `json:"client_id"`
	Action        string          `json:"action"`
	Args          json.RawMessage `json:"args"`
}

type magnusIntentRate struct {
	Actions []time.Time
	Creates []time.Time
}

var (
	magnusIntentMu       sync.Mutex
	magnusIntents        = map[string]*magnusIntentEntry{}
	magnusIntentByClient = map[string]string{}
	magnusIntentRates    = map[string]*magnusIntentRate{}
)

func magnusIntentPath() string { return bridgePath("magnus-intents.json") }

func magnusIntentString(value string) *string { return &value }

func magnusIntentTime(value string) (time.Time, bool) {
	t, err := time.Parse(time.RFC3339Nano, value)
	return t, err == nil
}

func magnusIntentNow() (time.Time, string) {
	now := time.Now().UTC()
	return now, now.Format(time.RFC3339Nano)
}

func magnusIntentTerminal(status string) bool {
	switch status {
	case "applied", "rejected", "indeterminate", "expired":
		return true
	default:
		return false
	}
}

func magnusIntentStatusValid(status string) bool {
	return status == "pending" || status == "dispatched" || magnusIntentTerminal(status)
}

func magnusIntentPersistLocked() error {
	entries := make([]*magnusIntentEntry, 0, len(magnusIntents))
	for _, entry := range magnusIntents {
		entries = append(entries, entry)
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Receipt.CreatedAt == entries[j].Receipt.CreatedAt {
			return entries[i].Receipt.IntentID < entries[j].Receipt.IntentID
		}
		return entries[i].Receipt.CreatedAt < entries[j].Receipt.CreatedAt
	})
	data, err := json.Marshal(magnusIntentFile{SchemaVersion: 1, Intents: entries})
	if err != nil {
		return err
	}
	return writeFilePrivate(magnusIntentPath(), data)
}

func magnusIntentRemoveLocked(entry *magnusIntentEntry) {
	delete(magnusIntents, entry.Receipt.IntentID)
	if magnusIntentByClient[entry.Receipt.ClientID] == entry.Receipt.IntentID {
		delete(magnusIntentByClient, entry.Receipt.ClientID)
	}
}

// magnusIntentSweepLocked advances timeouts and bounds terminal retention.
// It returns receipts whose status changed so callers can publish them after
// releasing the mutex.
func magnusIntentSweepLocked(now time.Time) (changed []magnusIntentReceipt, dirty bool) {
	for _, entry := range magnusIntents {
		updated, ok := magnusIntentTime(entry.Receipt.UpdatedAt)
		if !ok {
			updated = now
		}
		if magnusIntentTerminal(entry.Receipt.Status) {
			if now.Sub(updated) > magnusIntentReceiptTTL {
				magnusIntentRemoveLocked(entry)
				dirty = true
			}
			continue
		}
		created, ok := magnusIntentTime(entry.Receipt.CreatedAt)
		if !ok {
			created = now
		}
		if entry.Receipt.Status == "pending" && now.Sub(created) > magnusIntentPendingTTL {
			entry.Receipt.Status = "expired"
			entry.Receipt.Error = magnusIntentString("intent-expired")
			entry.Receipt.UpdatedAt = now.Format(time.RFC3339Nano)
			changed = append(changed, entry.Receipt)
			dirty = true
			continue
		}
		if entry.Receipt.Action == "create_agent" && entry.Receipt.Status == "dispatched" {
			dispatched, ok := magnusIntentTime(entry.DispatchedAt)
			if ok && now.Sub(dispatched) > magnusIntentCreateTTL {
				entry.Receipt.Status = "indeterminate"
				entry.Receipt.Error = magnusIntentString("create-outcome-unknown")
				entry.Receipt.UpdatedAt = now.Format(time.RFC3339Nano)
				changed = append(changed, entry.Receipt)
				dirty = true
			}
		}
	}
	return changed, dirty
}

func magnusIntentBroadcast(receipt magnusIntentReceipt) {
	payload, _ := json.Marshal(map[string]any{
		"schema_version": magnusIntentSchemaVersion,
		"receipt":        receipt,
	})
	broadcast(fmt.Sprintf("event: magnus_intent\ndata: %s\n\n", payload))
}

func magnusIntentBroadcastAll(receipts []magnusIntentReceipt) {
	for _, receipt := range receipts {
		magnusIntentBroadcast(receipt)
	}
}

func loadMagnusIntents() {
	magnusIntentMu.Lock()
	defer magnusIntentMu.Unlock()
	magnusIntents = map[string]*magnusIntentEntry{}
	magnusIntentByClient = map[string]string{}
	magnusIntentRates = map[string]*magnusIntentRate{}
	data, err := os.ReadFile(magnusIntentPath())
	if err != nil {
		return
	}
	var file magnusIntentFile
	if json.Unmarshal(data, &file) != nil || file.SchemaVersion != 1 || len(file.Intents) > magnusIntentMaxStored {
		_ = os.Rename(magnusIntentPath(), magnusIntentPath()+".corrupt")
		return
	}
	_, stamp := magnusIntentNow()
	dirty := false
	for _, entry := range file.Intents {
		if entry == nil || !validMagnusID(entry.Receipt.IntentID) ||
			!validMagnusClientID(entry.Receipt.ClientID) || !magnusIntentActions[entry.Receipt.Action] ||
			!magnusIntentStatusValid(entry.Receipt.Status) || len(entry.BodyHash) != 64 ||
			magnusIntents[entry.Receipt.IntentID] != nil || magnusIntentByClient[entry.Receipt.ClientID] != "" {
			continue
		}
		// A daemon restart destroys the dispatch lease. Desired-state actions can
		// safely return to pending; create cannot be replayed without risking a
		// duplicate and must surface honest uncertainty.
		if entry.Receipt.Status == "dispatched" {
			if entry.Receipt.Action == "create_agent" {
				entry.Receipt.Status = "indeterminate"
				entry.Receipt.Error = magnusIntentString("create-outcome-unknown")
			} else {
				entry.Receipt.Status = "pending"
				entry.Receipt.Error = nil
			}
			entry.Receipt.UpdatedAt = stamp
			entry.DispatchLease = ""
			entry.DispatchedAt = ""
			dirty = true
		}
		magnusIntents[entry.Receipt.IntentID] = entry
		magnusIntentByClient[entry.Receipt.ClientID] = entry.Receipt.IntentID
	}
	_, swept := magnusIntentSweepLocked(time.Now().UTC())
	if dirty || swept {
		_ = magnusIntentPersistLocked()
	}
}

func validMagnusClientID(value string) bool {
	return len(value) >= 1 && len(value) <= 128 && validMagnusID(value)
}

func validMagnusAgentName(value string) bool {
	if len(value) < 1 || len(value) > 64 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || (i > 0 && c == '-')) {
			return false
		}
	}
	return true
}

func decodeMagnusIntentArgs(raw json.RawMessage, out any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return fmt.Errorf("trailing JSON")
	}
	return nil
}

func magnusIntentSnapshotTarget(action string, raw json.RawMessage, view magnusPublicResponse) (json.RawMessage, *string, bool, error) {
	switch action {
	case "create_agent":
		var args struct {
			ProjectID      string `json:"project_id"`
			Provider       string `json:"provider"`
			Name           string `json:"name,omitempty"`
			InitialMessage string `json:"initial_message,omitempty"`
			Model          string `json:"model,omitempty"`
		}
		if decodeMagnusIntentArgs(raw, &args) != nil || !validMagnusID(args.ProjectID) ||
			(args.Provider != "claude" && args.Provider != "codex" && args.Provider != "agy") ||
			(args.Name != "" && !validMagnusAgentName(args.Name)) ||
			(args.Model != "" && !validMagnusModelID(args.Model)) ||
			!utf8.ValidString(args.InitialMessage) || strings.ContainsRune(args.InitialMessage, 0) ||
			len(args.InitialMessage) > magnusIntentMaxInitial {
			return nil, nil, false, fmt.Errorf("invalid create_agent args")
		}
		known := false
		for _, project := range view.Projects {
			if project.ID == args.ProjectID {
				known = true
				break
			}
		}
		if !known {
			return nil, nil, false, fmt.Errorf("unknown project")
		}
		if args.Model != "" {
			if options := view.Models[args.Provider]; len(options) > 0 {
				allowedModel := false
				for _, opt := range options {
					if opt.ID == args.Model {
						allowedModel = true
						break
					}
				}
				if !allowedModel {
					return nil, nil, false, fmt.Errorf("unknown model")
				}
			}
		}
		canonical, _ := json.Marshal(args)
		return canonical, nil, false, nil
	case "archive_agent", "resurrect_agent", "suspend_agent", "resume_agent":
		var args struct {
			AgentID string `json:"agent_id"`
		}
		if decodeMagnusIntentArgs(raw, &args) != nil || !validMagnusID(args.AgentID) {
			return nil, nil, false, fmt.Errorf("invalid agent args")
		}
		var agent *magnusAgent
		for i := range view.Agents {
			if view.Agents[i].ID == args.AgentID {
				agent = &view.Agents[i]
				break
			}
		}
		if agent == nil {
			return nil, nil, false, fmt.Errorf("unknown agent")
		}
		if (action == "suspend_agent" || action == "resume_agent") && agent.Provider != "claude" {
			return nil, nil, false, fmt.Errorf("suspend-resume-claude-only")
		}
		noop := (action == "archive_agent" && agent.Status == "purged") ||
			(action == "resurrect_agent" && agent.Status == "running") ||
			(action == "suspend_agent" && agent.Status == "suspended") ||
			(action == "resume_agent" && agent.Status == "running")
		if !noop {
			valid := (action == "archive_agent" && agent.Status != "purged") ||
				(action == "resurrect_agent" && agent.Status == "purged") ||
				(action == "suspend_agent" && agent.Status == "running") ||
				(action == "resume_agent" && agent.Status == "suspended")
			if !valid {
				return nil, nil, false, fmt.Errorf("invalid agent state")
			}
		}
		canonical, _ := json.Marshal(args)
		return canonical, magnusIntentString(args.AgentID), noop, nil
	case "toggle_dnd":
		var args struct {
			DND *bool `json:"dnd"`
		}
		if decodeMagnusIntentArgs(raw, &args) != nil || args.DND == nil {
			return nil, nil, false, fmt.Errorf("invalid toggle_dnd args")
		}
		canonical, _ := json.Marshal(map[string]bool{"dnd": *args.DND})
		return canonical, nil, view.DND == *args.DND, nil
	default:
		return nil, nil, false, fmt.Errorf("unknown action")
	}
}

func magnusIntentHash(action string, args json.RawMessage) string {
	sum := sha256.Sum256(append(append([]byte(action), 0), args...))
	return hex.EncodeToString(sum[:])
}

func magnusIntentCanonicalHash(action string, raw json.RawMessage) (string, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return "", err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return "", fmt.Errorf("trailing JSON")
	}
	canonical, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	return magnusIntentHash(action, canonical), nil
}

func magnusIntentRateKey(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:8])
}

func magnusIntentRateAllowedLocked(token, action string, now time.Time) (bool, int) {
	key := magnusIntentRateKey(token)
	window := magnusIntentRates[key]
	if window == nil {
		window = &magnusIntentRate{}
		magnusIntentRates[key] = window
	}
	keep := func(values []time.Time, after time.Time) []time.Time {
		out := values[:0]
		for _, value := range values {
			if value.After(after) {
				out = append(out, value)
			}
		}
		return out
	}
	window.Actions = keep(window.Actions, now.Add(-time.Minute))
	window.Creates = keep(window.Creates, now.Add(-10*time.Minute))
	for otherKey, other := range magnusIntentRates {
		if otherKey != key {
			other.Actions = keep(other.Actions, now.Add(-time.Minute))
			other.Creates = keep(other.Creates, now.Add(-10*time.Minute))
			if len(other.Actions) == 0 && len(other.Creates) == 0 {
				delete(magnusIntentRates, otherKey)
			}
		}
	}
	if len(window.Actions) >= 10 {
		return false, 60
	}
	if action == "create_agent" && len(window.Creates) >= 3 {
		return false, 600
	}
	window.Actions = append(window.Actions, now)
	if action == "create_agent" {
		window.Creates = append(window.Creates, now)
	}
	return true, 0
}

func handleMagnusIntentSubmit(w http.ResponseWriter, r *http.Request) {
	data, ok := readBody(w, r)
	if !ok {
		return
	}
	var req magnusIntentRequest
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(&struct{}{}) != io.EOF ||
		req.SchemaVersion != magnusIntentSchemaVersion || !validMagnusClientID(req.ClientID) ||
		!magnusIntentActions[req.Action] {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-request"})
		return
	}
	hash, err := magnusIntentCanonicalHash(req.Action, req.Args)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-request"})
		return
	}
	magnusIntentMu.Lock()
	changed, dirty := magnusIntentSweepLocked(time.Now().UTC())
	if existingID := magnusIntentByClient[req.ClientID]; existingID != "" {
		entry := magnusIntents[existingID]
		if dirty {
			_ = magnusIntentPersistLocked()
		}
		if entry == nil || entry.BodyHash != hash {
			magnusIntentMu.Unlock()
			magnusIntentBroadcastAll(changed)
			writeJSON(w, http.StatusConflict, map[string]string{"error": "client-id-conflict", "detail": "client_id was already used for a different intent"})
			return
		}
		receipt := entry.Receipt
		magnusIntentMu.Unlock()
		magnusIntentBroadcastAll(changed)
		writeJSON(w, http.StatusOK, map[string]any{"receipt": receipt})
		return
	}
	if dirty {
		_ = magnusIntentPersistLocked()
	}
	magnusIntentMu.Unlock()
	magnusIntentBroadcastAll(changed)
	view := magnusPublicView()
	if !view.Available {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "magnus-unavailable", "detail": "Magnus is unavailable right now."})
		return
	}
	args, agentID, noop, err := magnusIntentSnapshotTarget(req.Action, req.Args, view)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "invalid-intent", "detail": err.Error()})
		return
	}
	now, stamp := magnusIntentNow()
	magnusIntentMu.Lock()
	changed, dirty = magnusIntentSweepLocked(now)
	// Validation above intentionally runs outside the mutex.  Recheck the
	// idempotency key after reacquiring it so simultaneous phone retries cannot
	// both enqueue the same semantic action.
	if existingID := magnusIntentByClient[req.ClientID]; existingID != "" {
		entry := magnusIntents[existingID]
		if dirty {
			_ = magnusIntentPersistLocked()
		}
		if entry == nil || entry.BodyHash != hash {
			magnusIntentMu.Unlock()
			magnusIntentBroadcastAll(changed)
			writeJSON(w, http.StatusConflict, map[string]string{"error": "client-id-conflict", "detail": "client_id was already used for a different intent"})
			return
		}
		receipt := entry.Receipt
		magnusIntentMu.Unlock()
		magnusIntentBroadcastAll(changed)
		writeJSON(w, http.StatusOK, map[string]any{"receipt": receipt})
		return
	}
	if len(magnusIntents) >= magnusIntentMaxStored {
		if dirty {
			_ = magnusIntentPersistLocked()
		}
		magnusIntentMu.Unlock()
		magnusIntentBroadcastAll(changed)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "intent-capacity"})
		return
	}
	if allowed, retry := magnusIntentRateAllowedLocked(requestToken(r), req.Action, now); !allowed {
		if dirty {
			_ = magnusIntentPersistLocked()
		}
		magnusIntentMu.Unlock()
		magnusIntentBroadcastAll(changed)
		w.Header().Set("Retry-After", fmt.Sprintf("%d", retry))
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "rate-limited", "detail": "Too many actions — try again later."})
		return
	}
	status := "pending"
	if noop {
		status = "applied"
	}
	entry := &magnusIntentEntry{
		Receipt: magnusIntentReceipt{
			IntentID: randomHex(16), ClientID: req.ClientID, Action: req.Action,
			Status: status, CreatedAt: stamp, UpdatedAt: stamp, AgentID: agentID,
		},
		Args: args, BodyHash: hash,
	}
	magnusIntents[entry.Receipt.IntentID] = entry
	magnusIntentByClient[req.ClientID] = entry.Receipt.IntentID
	err = magnusIntentPersistLocked()
	if err != nil {
		magnusIntentRemoveLocked(entry)
	}
	magnusIntentMu.Unlock()
	magnusIntentBroadcastAll(changed)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "intent-persistence"})
		return
	}
	if noop {
		magnusIntentBroadcast(entry.Receipt)
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"receipt": entry.Receipt})
}

func handleMagnusIntentGet(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/magnus/intents/")
	if !validMagnusID(id) || strings.Contains(id, "/") {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
		return
	}
	magnusIntentMu.Lock()
	changed, dirty := magnusIntentSweepLocked(time.Now().UTC())
	entry := magnusIntents[id]
	if dirty {
		_ = magnusIntentPersistLocked()
	}
	var receipt magnusIntentReceipt
	if entry != nil {
		receipt = entry.Receipt
	}
	magnusIntentMu.Unlock()
	magnusIntentBroadcastAll(changed)
	if entry == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"receipt": receipt})
}

func magnusIntentLease(lease string) bool {
	remoteMu.Lock()
	remoteReapLocked()
	_, ok := magnusLeaseCurrentLocked(lease)
	// A machine may have more than one live Emacs remote transport.  Mutation
	// authority belongs only to the exact lease that published the current
	// Magnus projection, never merely to any authenticated/fresh Emacs lease.
	magnusMu.RLock()
	owner := magnusView.Lease
	magnusMu.RUnlock()
	remoteMu.Unlock()
	return ok && owner == lease
}

func handleMagnusIntentPull(w http.ResponseWriter, r *http.Request) {
	lease := r.URL.Query().Get("lease")
	if lease == "" || !magnusIntentLease(lease) {
		writeJSON(w, http.StatusGone, map[string]string{"error": "lease-expired"})
		return
	}
	now, stamp := magnusIntentNow()
	magnusIntentMu.Lock()
	changed, dirty := magnusIntentSweepLocked(now)
	entries := make([]*magnusIntentEntry, 0, len(magnusIntents))
	for _, entry := range magnusIntents {
		entries = append(entries, entry)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Receipt.CreatedAt < entries[j].Receipt.CreatedAt })
	dispatches := make([]magnusIntentDispatch, 0, magnusIntentMaxBatch)
	for _, entry := range entries {
		if len(dispatches) >= magnusIntentMaxBatch {
			break
		}
		eligible := entry.Receipt.Status == "pending"
		if entry.Receipt.Status == "dispatched" && entry.Receipt.Action != "create_agent" {
			when, ok := magnusIntentTime(entry.DispatchedAt)
			eligible = !ok || now.Sub(when) >= magnusIntentRetryAfter
		}
		if !eligible {
			continue
		}
		entry.Receipt.Status = "dispatched"
		entry.Receipt.UpdatedAt = stamp
		entry.DispatchLease = lease
		entry.DispatchedAt = stamp
		dispatches = append(dispatches, magnusIntentDispatch{
			IntentID: entry.Receipt.IntentID, Action: entry.Receipt.Action,
			Args: entry.Args, CreatedAt: entry.Receipt.CreatedAt,
		})
		dirty = true
		changed = append(changed, entry.Receipt)
	}
	if dirty {
		if err := magnusIntentPersistLocked(); err != nil {
			// No dispatch escaped this process; return newly selected entries to
			// pending so a later successful durable write can safely retry them.
			for _, dispatch := range dispatches {
				if entry := magnusIntents[dispatch.IntentID]; entry != nil {
					entry.Receipt.Status = "pending"
					entry.DispatchLease = ""
					entry.DispatchedAt = ""
				}
			}
			magnusIntentMu.Unlock()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "intent-persistence"})
			return
		}
	}
	magnusIntentMu.Unlock()
	magnusIntentBroadcastAll(changed)
	writeJSON(w, http.StatusOK, map[string]any{"intents": dispatches})
}

func handleMagnusIntentReceipt(w http.ResponseWriter, r *http.Request) {
	data, ok := readBody(w, r)
	if !ok {
		return
	}
	var req struct {
		Lease    string  `json:"lease"`
		IntentID string  `json:"intent_id"`
		Status   string  `json:"status"`
		AgentID  *string `json:"agent_id,omitempty"`
		Error    *string `json:"error,omitempty"`
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(&struct{}{}) != io.EOF ||
		!validMagnusID(req.IntentID) || (req.Status != "applied" && req.Status != "rejected") ||
		(req.AgentID != nil && !validMagnusID(*req.AgentID)) ||
		(req.Error != nil && (len(*req.Error) > magnusIntentMaxError || !utf8.ValidString(*req.Error) || strings.ContainsRune(*req.Error, 0))) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-request"})
		return
	}
	if !magnusIntentLease(req.Lease) {
		writeJSON(w, http.StatusGone, map[string]string{"error": "lease-expired"})
		return
	}
	_, stamp := magnusIntentNow()
	magnusIntentMu.Lock()
	entry := magnusIntents[req.IntentID]
	if entry == nil {
		magnusIntentMu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not-found"})
		return
	}
	if magnusIntentTerminal(entry.Receipt.Status) {
		receipt := entry.Receipt
		magnusIntentMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"receipt": receipt})
		return
	}
	if entry.Receipt.Status != "dispatched" || entry.DispatchLease != req.Lease ||
		(entry.Receipt.Action == "create_agent" && req.Status == "applied" && req.AgentID == nil) {
		magnusIntentMu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]string{"error": "receipt-conflict"})
		return
	}
	previousReceipt := entry.Receipt
	previousLease := entry.DispatchLease
	previousDispatchedAt := entry.DispatchedAt
	entry.Receipt.Status = req.Status
	entry.Receipt.UpdatedAt = stamp
	entry.Receipt.Error = req.Error
	if req.AgentID != nil {
		entry.Receipt.AgentID = req.AgentID
	}
	entry.DispatchLease = ""
	entry.DispatchedAt = ""
	receipt := entry.Receipt
	err := magnusIntentPersistLocked()
	if err != nil {
		entry.Receipt = previousReceipt
		entry.DispatchLease = previousLease
		entry.DispatchedAt = previousDispatchedAt
	}
	magnusIntentMu.Unlock()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "intent-persistence"})
		return
	}
	magnusIntentBroadcast(receipt)
	writeJSON(w, http.StatusOK, map[string]any{"receipt": receipt})
}

// magnusIntentDropLeaseLocked is called with remoteMu held. It never acquires
// remoteMu, preserving the remoteMu -> magnusIntentMu lock order.
func magnusIntentDropLeaseLocked(lease string) {
	_, stamp := magnusIntentNow()
	magnusIntentMu.Lock()
	changed := []magnusIntentReceipt{}
	for _, entry := range magnusIntents {
		if entry.Receipt.Status != "dispatched" || entry.DispatchLease != lease {
			continue
		}
		if entry.Receipt.Action == "create_agent" {
			entry.Receipt.Status = "indeterminate"
			entry.Receipt.Error = magnusIntentString("create-outcome-unknown")
		} else {
			entry.Receipt.Status = "pending"
			entry.Receipt.Error = nil
		}
		entry.Receipt.UpdatedAt = stamp
		entry.DispatchLease = ""
		entry.DispatchedAt = ""
		changed = append(changed, entry.Receipt)
	}
	if len(changed) > 0 {
		_ = magnusIntentPersistLocked()
	}
	magnusIntentMu.Unlock()
	// remoteMu is still held; broadcast takes only hubMu and never re-enters the
	// remote registry.
	magnusIntentBroadcastAll(changed)
}
