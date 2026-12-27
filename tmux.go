package main

// tmux.go — every touch of a real tmux server: exec plumbing, liveness,
// window lookup, and the three delivery primitives (type a line, capture the
// pane, press a key). Nothing above this layer runs tmux directly.

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// agySubmitSettle matches magnus-bridge's submit settle for Antigravity's TUI
// paste detector: keeping literal text and Enter separated prevents Enter from
// being folded into the composer as a newline.
var agySubmitSettle = 100 * time.Millisecond

// scrubbedTmuxEnvVars are per-session agent variables that must not leak into
// a freshly bootstrapped tmux server or into a newly launched agy process.
// Home/data-root vars (ANTIGRAVITY_HOME, ANTIGRAVITY_APP_DATA_DIR) are kept.
var scrubbedTmuxEnvVars = []string{
	"ANTIGRAVITY_AGENT",
	"ANTIGRAVITY_CONVERSATION_ID",
	"ANTIGRAVITY_ROOT_CONVERSATION_ID",
	"ANTIGRAVITY_TRAJECTORY_ID",
	"ANTIGRAVITY_CSRF_TOKEN",
	"ANTIGRAVITY_LS_ADDRESS",
	"ANTIGRAVITY_LS_VERSION",
	"ANTIGRAVITY_AGENTAPI_EXE",
	"ANTIGRAVITY_PROJECT_ID",
	"ANTIGRAVITY_SOURCE_METADATA",
	"CLAUDE_CODE_SESSION_ID",
	"BRIDGE_CONTACT",
}

func scrubbedEnv(environ []string) []string {
	drop := make(map[string]bool, len(scrubbedTmuxEnvVars))
	for _, k := range scrubbedTmuxEnvVars {
		drop[k] = true
	}
	out := make([]string, 0, len(environ))
	for _, kv := range environ {
		k, _, ok := strings.Cut(kv, "=")
		if ok && drop[k] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// tmuxTransport is the original mechanism: agents living in daemon-managed
// tmux windows. It satisfies Transport (transport.go) by wrapping the free
// functions below — registered at init, harmless in CLI processes where the
// daemon (the only caller) never runs.
type tmuxTransport struct{}

func init() { registerTransport("tmux", tmuxTransport{}) }

func (tmuxTransport) Alive(c *Contact) bool                 { return c.TmuxTarget != "" && tmuxAlive(c.TmuxTarget) }
func (tmuxTransport) Ready(c *Contact) bool                 { return paneReadyForDelivery(c) }
func (tmuxTransport) Deliver(c *Contact, text string) error { return tmuxDeliver(c, text) }
func (tmuxTransport) Capture(c *Contact) string             { return tmuxCapturePane(c) }
func (tmuxTransport) SendKey(c *Contact, key string) error  { return tmuxSendKey(c, key) }

func tmux(args ...string) (string, error) {
	var out bytes.Buffer
	cmd := exec.Command("tmux", args...)
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	return out.String(), err
}

func tmuxCleanEnv(args ...string) (string, error) {
	var out bytes.Buffer
	cmd := exec.Command("tmux", args...)
	cmd.Env = scrubbedEnv(os.Environ())
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	return out.String(), err
}

// tmuxAlive reports whether TARGET names a live window. TARGET is normally a
// window id ("@N"), which is immune to tmux's target grammar — a numeric or
// relative window *name* can never misroute to it (C2). A legacy "bridge:<name>"
// target, written by daemons before the window-id migration, is resolved by
// window name so on-disk contacts keep working until they next reconnect.
func tmuxAlive(target string) bool {
	if target == "" {
		return false
	}
	if strings.HasPrefix(target, "@") {
		// Window ids are unique server-wide; check membership directly.
		out, err := tmux("list-windows", "-a", "-F", "#{window_id}")
		if err != nil {
			return false
		}
		for _, line := range strings.Split(out, "\n") {
			if strings.TrimSpace(line) == target {
				return true
			}
		}
		return false
	}
	sess, win, found := strings.Cut(target, ":")
	if !found {
		_, err := tmux("has-session", "-t", target)
		return err == nil
	}
	out, err := tmux("list-windows", "-t", sess, "-F", "#{window_name}")
	if err != nil {
		return false
	}
	for _, line := range strings.Split(out, "\n") {
		if line == win {
			return true
		}
	}
	return false
}

// tmuxWindowID returns the window id ("@N") of the window named NAME in the
// shared "bridge" session, or "" if there is none. Used to capture the routing
// target at creation and to migrate a legacy name-based target on revive.
func tmuxWindowID(name string) string {
	out, err := tmux("list-windows", "-t", "bridge", "-F", "#{window_id} #{window_name}")
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(out, "\n") {
		id, wname, ok := strings.Cut(strings.TrimSpace(line), " ")
		if ok && wname == name {
			return id
		}
	}
	return ""
}

// tmuxDeliver types TEXT into the agent's terminal as one literal line and
// presses Enter. TEXT arrives already prefixed and newline-flattened.
func tmuxDeliver(c *Contact, text string) error {
	if !tmuxAlive(c.TmuxTarget) {
		// Don't mark offline here: one failed tmux exec reads exactly like a
		// dead window, and a single-strike flap used to reset the reply tail
		// to EOF (H6). The reconcile loop owns liveness — it retires a contact
		// only after consecutive dead ticks; this delivery just fails safely
		// and the mail stays queued.
		return fmt.Errorf("session %s is not running", c.Name)
	}
	if _, err := tmux("send-keys", "-t", c.TmuxTarget, "-l", "--", text); err != nil {
		return err
	}
	if c.Provider == "agy" && agySubmitSettle > 0 {
		time.Sleep(agySubmitSettle)
	}
	_, err := tmux("send-keys", "-t", c.TmuxTarget, "Enter")
	return err
}

// tmuxCapturePane returns one snapshot of the agent's visible terminal for the
// attention card body. Empty string on failure — the daemon falls back to the
// hook message text.
func tmuxCapturePane(c *Contact) string {
	out, err := tmux("capture-pane", "-p", "-t", c.TmuxTarget)
	if err != nil {
		return ""
	}
	return out
}

// tmuxSendKey delivers a whitelisted approval key. esc sends Escape and takes
// no Enter; every other key is typed and confirmed.
func tmuxSendKey(c *Contact, key string) error {
	if !tmuxAlive(c.TmuxTarget) {
		return fmt.Errorf("session %s is not running", c.Name)
	}
	if key == "esc" {
		_, err := tmux("send-keys", "-t", c.TmuxTarget, "Escape")
		return err
	}
	if _, err := tmux("send-keys", "-t", c.TmuxTarget, "-l", "--", key); err != nil {
		return err
	}
	if c.Provider == "agy" && agySubmitSettle > 0 {
		time.Sleep(agySubmitSettle)
	}
	_, err := tmux("send-keys", "-t", c.TmuxTarget, "Enter")
	return err
}
