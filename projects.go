package main

// projects.go — Explicit Project Channels (#<slug>) and Server-Discovered
// Folder Allowlist.
//
// Design invariants:
//  1. Pure explicit project channels: Bridge never auto-guesses #<cwd> rooms;
//     only #crew plus user-created channels in ~/.bridge/projects.json (0600)
//     appear in /api/status rooms[], including 0-member channels.
//  2. Server-discovered folder allowlist only: phone clients select folders
//     from discovered workspace repositories, exported Magnus projects, or
//     active Bridge contact directories — arbitrary client-supplied paths and
//     symlinks are rejected.
//  3. Strict 1:1 folder-to-channel mapping: each canonical directory belongs
//     to at most one project channel (409 folder-already-assigned on conflict).
//  4. Parent/container isolation: container directories (e.g. ~/workspace)
//     match only contacts directly in that exact directory, and never leak
//     into child repo channels (nor pull child-repo contacts into #workspace).

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

const (
	projectsSchemaVersion       = 1
	maxProjectChannels          = 100
	maxFoldersPerProjectChannel = 32
	maxProjectCandidates        = 250
	maxWorkspaceScanEntries     = 512
)

var validChannelSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)

// ProjectChannel is a durable user-created Slack-style channel persisted in
// ~/.bridge/projects.json and projected into /api/status rooms[].
type ProjectChannel struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Slug      string   `json:"slug"`
	Folders   []string `json:"folders"`
	CreatedAt string   `json:"created_at"`
	UpdatedAt string   `json:"updated_at"`
}

// ProjectCandidate is one server-discovered folder eligible to be bound to an
// explicit project channel.
type ProjectCandidate struct {
	Directory           string  `json:"directory"`
	Name                string  `json:"name"`
	Display             string  `json:"display"`
	IsGitRepo           bool    `json:"is_git_repo"`
	IsContainer         bool    `json:"is_container"`
	MagnusProjectID     *string `json:"magnus_project_id"`
	ActiveAgents        int     `json:"active_agents"`
	AssignedChannelID   *string `json:"assigned_channel_id"`
	AssignedChannelName *string `json:"assigned_channel_name"`
}

type projectsDiskState struct {
	SchemaVersion int               `json:"schema_version"`
	Channels      []*ProjectChannel `json:"channels"`
}

var (
	// projectsMu is a leaf lock protecting projectChannels and projects.json writes.
	// Never acquire registry, remoteMu, magnusMu, or eventsMu while holding projectsMu.
	projectsMu                    sync.RWMutex
	projectChannels               = map[string]*ProjectChannel{} // channel.ID -> channel
	projectWorkspaceRootsOverride []string                       // non-nil in tests
)

func projectsPath() string { return bridgePath("projects.json") }

func cloneProjectChannel(ch *ProjectChannel) ProjectChannel {
	folders := make([]string, len(ch.Folders))
	copy(folders, ch.Folders)
	return ProjectChannel{
		ID:        ch.ID,
		Name:      ch.Name,
		Slug:      ch.Slug,
		Folders:   folders,
		CreatedAt: ch.CreatedAt,
		UpdatedAt: ch.UpdatedAt,
	}
}

func normalizeChannelSlug(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "#")
	if !validChannelSlugRe.MatchString(s) || s == "crew" {
		return "", false
	}
	return s, true
}

// canonicalPhysicalDir expands ~/, cleans the path, and resolves any existing
// symlinks along the path (so macOS /var -> /private/var and /tmp -> /private/tmp
// match physical Magnus paths). Falls back to canonicalProjectDir for synthetic
// in-memory paths used in unit tests.
func canonicalPhysicalDir(raw string) string {
	cleaned := canonicalProjectDir(raw)
	if cleaned == "" || !filepath.IsAbs(cleaned) {
		return ""
	}
	resolved := resolvePathWithExistingSymlinks(cleaned)
	if resolved == "" || resolved == "." || resolved == "/" {
		return ""
	}
	return resolved
}

func resolvePathWithExistingSymlinks(absPath string) string {
	clean := filepath.Clean(absPath)
	if target, err := filepath.EvalSymlinks(clean); err == nil {
		return filepath.Clean(target)
	}
	// Walk up until an existing ancestor is found, resolve symlinks there, and
	// re-attach the non-existent suffix.
	var tail []string
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolvedParent, err := filepath.EvalSymlinks(cur); err == nil {
			out := filepath.Clean(resolvedParent)
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return filepath.Clean(out)
		}
	}
}

func canonicalHomeDir() string {
	h, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(h) == "" {
		return ""
	}
	return canonicalPhysicalDir(h)
}

func displayProjectDir(canonicalDir, homeDir string) string {
	if homeDir != "" {
		if canonicalDir == homeDir {
			return "~"
		}
		prefix := homeDir + string(filepath.Separator)
		if strings.HasPrefix(canonicalDir, prefix) {
			return "~/" + filepath.ToSlash(strings.TrimPrefix(canonicalDir, prefix))
		}
	}
	return canonicalDir
}

func isRealNonSymlinkDir(path string) bool {
	if path == "" {
		return false
	}
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	return info.IsDir()
}

func isGitRepoDir(dir string) bool {
	if dir == "" {
		return false
	}
	gitPath := filepath.Join(dir, ".git")
	info, err := os.Lstat(gitPath)
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	return info.IsDir() || info.Mode().IsRegular()
}

func isStrictSubdir(child, parent string) bool {
	if child == "" || parent == "" || child == parent {
		return false
	}
	prefix := parent + string(filepath.Separator)
	return strings.HasPrefix(child, prefix)
}

func configuredWorkspaceRoots(homeDir string) []string {
	projectsMu.RLock()
	override := projectWorkspaceRootsOverride
	projectsMu.RUnlock()
	if override != nil {
		var out []string
		seen := map[string]bool{}
		for _, r := range override {
			raw := canonicalProjectDir(r)
			if raw == "" || !isRealNonSymlinkDir(raw) {
				continue
			}
			c := canonicalPhysicalDir(raw)
			if c != "" && !seen[c] {
				seen[c] = true
				out = append(out, c)
			}
		}
		return out
	}
	if homeDir == "" {
		return nil
	}
	ws := filepath.Join(homeDir, "workspace")
	if !isRealNonSymlinkDir(ws) {
		return nil
	}
	c := canonicalPhysicalDir(ws)
	if c == "" || c == homeDir {
		return nil
	}
	return []string{c}
}

func loadProjects() {
	projectsMu.Lock()
	defer projectsMu.Unlock()
	projectChannels = map[string]*ProjectChannel{}

	data, err := os.ReadFile(projectsPath())
	if err != nil {
		return
	}
	var disk projectsDiskState
	if err := json.Unmarshal(data, &disk); err != nil {
		return
	}
	usedSlugs := map[string]bool{}
	usedFolders := map[string]bool{}
	for _, raw := range disk.Channels {
		if raw == nil || !strings.HasPrefix(raw.ID, roomProjectPrefix) || len(raw.ID) <= len(roomProjectPrefix) {
			continue
		}
		if len(projectChannels) >= maxProjectChannels {
			break
		}
		slugInput := raw.Slug
		if slugInput == "" {
			slugInput = raw.Name
		}
		slug, ok := normalizeChannelSlug(slugInput)
		if !ok || usedSlugs[slug] {
			continue
		}
		var folders []string
		seenFolder := map[string]bool{}
		conflict := false
		for _, f := range raw.Folders {
			cf := canonicalPhysicalDir(f)
			if cf == "" || seenFolder[cf] {
				continue
			}
			if usedFolders[cf] {
				conflict = true
				break
			}
			seenFolder[cf] = true
			folders = append(folders, cf)
		}
		if conflict || len(folders) == 0 || len(folders) > maxFoldersPerProjectChannel {
			continue
		}
		usedSlugs[slug] = true
		for _, cf := range folders {
			usedFolders[cf] = true
		}
		createdAt := raw.CreatedAt
		if createdAt == "" {
			createdAt = nowUTC()
		}
		updatedAt := raw.UpdatedAt
		if updatedAt == "" {
			updatedAt = createdAt
		}
		projectChannels[raw.ID] = &ProjectChannel{
			ID:        raw.ID,
			Name:      "#" + slug,
			Slug:      slug,
			Folders:   folders,
			CreatedAt: createdAt,
			UpdatedAt: updatedAt,
		}
	}
}

func saveProjectsLocked() {
	list := sortedChannelsLocked()
	ptrs := make([]*ProjectChannel, 0, len(list))
	for i := range list {
		ch := list[i]
		ptrs = append(ptrs, &ch)
	}
	data, err := json.MarshalIndent(projectsDiskState{
		SchemaVersion: projectsSchemaVersion,
		Channels:      ptrs,
	}, "", "  ")
	if err != nil {
		return
	}
	_ = writeFilePrivate(projectsPath(), data)
}

func sortedChannelsLocked() []ProjectChannel {
	out := make([]ProjectChannel, 0, len(projectChannels))
	for _, ch := range projectChannels {
		out = append(out, cloneProjectChannel(ch))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Slug != out[j].Slug {
			return out[i].Slug < out[j].Slug
		}
		return out[i].ID < out[j].ID
	})
	return out
}

func snapshotProjectChannels() []ProjectChannel {
	projectsMu.RLock()
	defer projectsMu.RUnlock()
	return sortedChannelsLocked()
}

func resetProjectsForTest(workspaceRoots []string) {
	projectsMu.Lock()
	projectChannels = map[string]*ProjectChannel{}
	projectWorkspaceRootsOverride = workspaceRoots
	projectsMu.Unlock()
}

type rawCandidateSource struct {
	homeDir        string
	workspaceRoots map[string]bool
	dirs           map[string]bool
	gitDirs        map[string]bool
	magnusIDByDir  map[string]string
	magnusActive   map[string]int
	roster         []*Contact
}

func gatherCandidateSource() rawCandidateSource {
	homeDir := canonicalHomeDir()
	roots := configuredWorkspaceRoots(homeDir)
	rootSet := make(map[string]bool, len(roots))
	dirs := map[string]bool{}
	gitDirs := map[string]bool{}

	addDir := func(d string, checkGit bool) {
		if d == "" || d == "/" || (homeDir != "" && d == homeDir) {
			return
		}
		dirs[d] = true
		if checkGit && isGitRepoDir(d) {
			gitDirs[d] = true
		}
	}

	// 1. One-level non-hidden, non-symlink child directories under workspace roots.
	for _, root := range roots {
		rootSet[root] = true
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		if len(entries) > maxWorkspaceScanEntries {
			entries = entries[:maxWorkspaceScanEntries]
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
				continue
			}
			childRaw := filepath.Join(root, name)
			if !isRealNonSymlinkDir(childRaw) {
				continue
			}
			addDir(canonicalPhysicalDir(childRaw), true)
		}
	}

	// 2. Live Magnus exported projects (carries magnus_project_id for + spawn).
	magIDByDir := map[string]string{}
	magActive := map[string]int{}
	magSnap := magnusPublicView()
	if magSnap.Available {
		for _, p := range magSnap.Projects {
			d := canonicalPhysicalDir(p.Directory)
			if d == "" || d == "/" || (homeDir != "" && d == homeDir) {
				continue
			}
			addDir(d, true)
			if p.ID != "" {
				magIDByDir[d] = p.ID
			}
			if p.ActiveCount > magActive[d] {
				magActive[d] = p.ActiveCount
			}
		}
	}

	// 3. Registered Bridge contact working directories (supports standalone tmux
	// sessions outside ~/workspace without requiring arbitrary typed paths).
	roster := registry.Roster()
	// First record contacts whose directory is not already inside a known git repo
	// candidate, so subpackage working dirs inside an existing git repo roll up
	// cleanly to that repo unless they are their own git repo.
	var contactDirs []string
	for _, c := range roster {
		d := canonicalPhysicalDir(c.Directory)
		if d == "" || d == "/" || (homeDir != "" && d == homeDir) {
			continue
		}
		contactDirs = append(contactDirs, d)
	}
	for _, d := range contactDirs {
		if dirs[d] || isGitRepoDir(d) {
			addDir(d, true)
			continue
		}
		insideGitRepo := false
		for gd := range gitDirs {
			if isStrictSubdir(d, gd) {
				insideGitRepo = true
				break
			}
		}
		if !insideGitRepo {
			addDir(d, true)
		}
	}

	return rawCandidateSource{
		homeDir:        homeDir,
		workspaceRoots: rootSet,
		dirs:           dirs,
		gitDirs:        gitDirs,
		magnusIDByDir:  magIDByDir,
		magnusActive:   magActive,
		roster:         roster,
	}
}

// buildProjectsView computes the sorted explicit channels, allowlisted folder
// candidates (with 1:1 assignment and container flags), and container set.
func buildProjectsView() ([]ProjectChannel, []ProjectCandidate, map[string]bool) {
	src := gatherCandidateSource()
	channels := snapshotProjectChannels()

	assignedID := map[string]string{}
	assignedName := map[string]string{}
	for _, ch := range channels {
		for _, f := range ch.Folders {
			src.dirs[f] = true
			if isGitRepoDir(f) {
				src.gitDirs[f] = true
			}
			assignedID[f] = ch.ID
			assignedName[f] = ch.Name
		}
	}

	allDirs := make([]string, 0, len(src.dirs))
	for d := range src.dirs {
		allDirs = append(allDirs, d)
	}

	// A directory is a container (e.g. ~/workspace) when it is a configured
	// workspace root, or when it is NOT itself a git repository and strictly
	// contains at least one other candidate directory.
	containers := map[string]bool{}
	for _, d := range allDirs {
		if src.workspaceRoots[d] {
			containers[d] = true
			continue
		}
		if src.gitDirs[d] {
			continue
		}
		for _, other := range allDirs {
			if other != d && isStrictSubdir(other, d) {
				containers[d] = true
				break
			}
		}
	}

	// Count live Bridge contacts per candidate directory using the exact same
	// non-container / most-specific-repo rule as channel membership.
	liveByDir := map[string]int{}
	for _, c := range src.roster {
		if c.Status != "live" {
			continue
		}
		cd := canonicalPhysicalDir(c.Directory)
		if cd == "" {
			continue
		}
		if src.dirs[cd] {
			liveByDir[cd]++
			continue
		}
		best := ""
		for _, d := range allDirs {
			if containers[d] {
				continue
			}
			if isStrictSubdir(cd, d) && len(d) > len(best) {
				best = d
			}
		}
		if best != "" {
			liveByDir[best]++
		}
	}

	candidates := make([]ProjectCandidate, 0, len(allDirs))
	for _, d := range allDirs {
		active := liveByDir[d]
		if ma := src.magnusActive[d]; ma > active {
			active = ma
		}
		var magID *string
		if id := src.magnusIDByDir[d]; id != "" {
			v := id
			magID = &v
		}
		var chID, chName *string
		if id := assignedID[d]; id != "" {
			vID := id
			vName := assignedName[d]
			chID = &vID
			chName = &vName
		}
		candidates = append(candidates, ProjectCandidate{
			Directory:           d,
			Name:                filepath.Base(d),
			Display:             displayProjectDir(d, src.homeDir),
			IsGitRepo:           src.gitDirs[d],
			IsContainer:         containers[d],
			MagnusProjectID:     magID,
			ActiveAgents:        active,
			AssignedChannelID:   chID,
			AssignedChannelName: chName,
		})
	}

	// Prioritize assigned/active/git non-container repos ahead of containers,
	// then sort alphabetically by name and directory, and bound to <= 250.
	sort.Slice(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		aAssigned := a.AssignedChannelID != nil
		bAssigned := b.AssignedChannelID != nil
		if aAssigned != bAssigned {
			return aAssigned
		}
		if a.IsContainer != b.IsContainer {
			return !a.IsContainer
		}
		aActive := a.ActiveAgents > 0
		bActive := b.ActiveAgents > 0
		if aActive != bActive {
			return aActive
		}
		if a.IsGitRepo != b.IsGitRepo {
			return a.IsGitRepo
		}
		an, bn := strings.ToLower(a.Name), strings.ToLower(b.Name)
		if an != bn {
			return an < bn
		}
		return a.Directory < b.Directory
	})
	if len(candidates) > maxProjectCandidates {
		candidates = candidates[:maxProjectCandidates]
	}

	return channels, candidates, containers
}

// contactChannelOwner resolves which explicit channel (if any) owns contactDir.
// Exact folder matches always win; otherwise the longest non-container folder
// containing contactDir wins. Container folders (like ~/workspace) NEVER claim
// child repositories, and parent folders NEVER leak into child repo channels.
func contactChannelOwner(contactDir string, channels []ProjectChannel, containers map[string]bool) string {
	cd := canonicalPhysicalDir(contactDir)
	if cd == "" {
		return ""
	}
	for _, ch := range channels {
		for _, f := range ch.Folders {
			if cd == f {
				return ch.ID
			}
		}
	}
	bestLen := 0
	bestChannelID := ""
	for _, ch := range channels {
		for _, f := range ch.Folders {
			if containers[f] {
				continue
			}
			if isStrictSubdir(cd, f) && len(f) > bestLen {
				bestLen = len(f)
				bestChannelID = ch.ID
			}
		}
	}
	return bestChannelID
}

func broadcastProjectsRefresh() {
	broadcast("event: projects\ndata: {\"op\":\"refresh\"}\n\n")
}

// handleProjectsGet serves GET /api/projects (paired-device + tailnet auth).
func handleProjectsGet(w http.ResponseWriter, _ *http.Request) {
	channels, candidates, _ := buildProjectsView()
	writeJSON(w, http.StatusOK, map[string]any{
		"channels":   channels,
		"candidates": candidates,
	})
}

// handleProjectsPost serves POST /api/projects (create | update | delete).
func handleProjectsPost(w http.ResponseWriter, r *http.Request, actor string) {
	data, ok := readBody(w, r)
	if !ok {
		return
	}
	var req struct {
		Action  string   `json:"action"`
		ID      string   `json:"id"`
		Name    string   `json:"name"`
		Folders []string `json:"folders"`
	}
	if err := json.Unmarshal(data, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-json"})
		return
	}

	action := strings.TrimSpace(req.Action)
	switch action {
	case "create", "update":
		_, candidates, _ := buildProjectsView()
		allowed := make(map[string]bool, len(candidates))
		for _, cand := range candidates {
			allowed[cand.Directory] = true
		}

		// Canonicalize, deduplicate, and verify every folder against the server
		// candidate allowlist (never accepting arbitrary client paths or symlinks).
		var folders []string
		seenFolder := map[string]bool{}
		for _, rawFolder := range req.Folders {
			trimmed := strings.TrimSpace(rawFolder)
			if trimmed == "" {
				writeJSON(w, http.StatusBadRequest, map[string]string{
					"error":   "invalid-folder",
					"folder":  rawFolder,
					"message": "Selected folder is not in Bridge’s allowlisted workspace folders.",
				})
				return
			}
			// Reject raw symlink paths explicitly even if their target happens to be
			// an allowlisted directory.
			expanded := canonicalProjectDir(trimmed)
			if expanded != "" {
				if info, err := os.Lstat(expanded); err == nil && info.Mode()&os.ModeSymlink != 0 {
					writeJSON(w, http.StatusBadRequest, map[string]string{
						"error":   "invalid-folder",
						"folder":  rawFolder,
						"message": "Selected folder is not in Bridge’s allowlisted workspace folders.",
					})
					return
				}
			}
			cf := canonicalPhysicalDir(trimmed)
			if cf == "" || !allowed[cf] {
				writeJSON(w, http.StatusBadRequest, map[string]string{
					"error":   "invalid-folder",
					"folder":  rawFolder,
					"message": "Selected folder is not in Bridge’s allowlisted workspace folders.",
				})
				return
			}
			if !seenFolder[cf] {
				seenFolder[cf] = true
				folders = append(folders, cf)
			}
		}
		if len(folders) == 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "empty-folders"})
			return
		}
		if len(folders) > maxFoldersPerProjectChannel {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "too-many-folders"})
			return
		}

		var saved ProjectChannel
		var errStatus int
		var errBody map[string]any

		projectsMu.Lock()
		if action == "create" {
			slug, okSlug := normalizeChannelSlug(req.Name)
			if !okSlug {
				errStatus = http.StatusBadRequest
				errBody = map[string]any{"error": "invalid-name"}
			} else if len(projectChannels) >= maxProjectChannels {
				errStatus = http.StatusBadRequest
				errBody = map[string]any{"error": "too-many-channels"}
			} else {
				errStatus, errBody = checkChannelConflictsLocked("", slug, folders)
				if errStatus == 0 {
					id := mintProjectChannelIDLocked()
					now := nowUTC()
					ch := &ProjectChannel{
						ID:        id,
						Name:      "#" + slug,
						Slug:      slug,
						Folders:   folders,
						CreatedAt: now,
						UpdatedAt: now,
					}
					projectChannels[id] = ch
					saveProjectsLocked()
					saved = cloneProjectChannel(ch)
				}
			}
		} else {
			targetID := strings.TrimSpace(req.ID)
			existing := projectChannels[targetID]
			if existing == nil {
				errStatus = http.StatusNotFound
				errBody = map[string]any{"error": "unknown-channel"}
			} else {
				slug := existing.Slug
				okSlug := true
				if strings.TrimSpace(req.Name) != "" {
					slug, okSlug = normalizeChannelSlug(req.Name)
				}
				if !okSlug {
					errStatus = http.StatusBadRequest
					errBody = map[string]any{"error": "invalid-name"}
				} else {
					errStatus, errBody = checkChannelConflictsLocked(existing.ID, slug, folders)
					if errStatus == 0 {
						existing.Slug = slug
						existing.Name = "#" + slug
						existing.Folders = folders
						existing.UpdatedAt = nowUTC()
						saveProjectsLocked()
						saved = cloneProjectChannel(existing)
					}
				}
			}
		}
		projectsMu.Unlock()

		if errStatus != 0 {
			writeJSON(w, errStatus, errBody)
			return
		}

		audit("project-channel-"+action, saved.Name, actor)
		broadcastProjectsRefresh()
		channels, updatedCandidates, _ := buildProjectsView()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"channel":    saved,
			"channels":   channels,
			"candidates": updatedCandidates,
			"rooms":      roomList(),
		})

	case "delete":
		targetID := strings.TrimSpace(req.ID)
		var deletedName string
		found := false

		projectsMu.Lock()
		if existing := projectChannels[targetID]; existing != nil {
			deletedName = existing.Name
			delete(projectChannels, targetID)
			saveProjectsLocked()
			found = true
		}
		projectsMu.Unlock()

		if !found {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "unknown-channel"})
			return
		}

		audit("project-channel-delete", deletedName, actor)
		broadcastProjectsRefresh()
		channels, updatedCandidates, _ := buildProjectsView()
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"channels":   channels,
			"candidates": updatedCandidates,
			"rooms":      roomList(),
		})

	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad-action"})
	}
}

func checkChannelConflictsLocked(selfID, slug string, folders []string) (int, map[string]any) {
	for _, other := range projectChannels {
		if other.ID == selfID {
			continue
		}
		if other.Slug == slug {
			return http.StatusConflict, map[string]any{
				"error":               "name-conflict",
				"conflict_channel":    other.Name,
				"conflict_channel_id": other.ID,
				"message":             "Channel " + other.Name + " already exists.",
			}
		}
	}
	folderOwner := map[string]*ProjectChannel{}
	for _, other := range projectChannels {
		if other.ID == selfID {
			continue
		}
		for _, f := range other.Folders {
			folderOwner[f] = other
		}
	}
	for _, f := range folders {
		if owner := folderOwner[f]; owner != nil {
			return http.StatusConflict, map[string]any{
				"error":               "folder-already-assigned",
				"folder":              f,
				"conflict_channel":    owner.Name,
				"conflict_channel_id": owner.ID,
				"message":             "Folder already belongs to " + owner.Name + ".",
			}
		}
	}
	return 0, nil
}

func mintProjectChannelIDLocked() string {
	for {
		id := roomProjectPrefix + randomHex(6)
		if projectChannels[id] == nil {
			return id
		}
	}
}
