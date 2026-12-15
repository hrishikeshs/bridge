// Ambient types for the bridge PWA — a hand-written mirror of the daemon's
// /api/status JSON (httpapi.go handleStatus) and the SSE event shapes, plus the
// client-only shapes (the live `state` object and the outbox message).
//
// NO BUILD STEP: these power `// @ts-check` + editor/CI `tsc --noEmit` only.
// Nothing here is imported at runtime and nothing ships — the .js files are
// served verbatim from //go:embed. This file has no import/export on purpose, so
// the interfaces are GLOBAL and usable in JSDoc as `@param {Contact}` etc.
//
// When the daemon's JSON changes, update this file; `tsc` then flags every PWA
// read that drifted (the "hold_reason wired in Go, never read on the phone" class).

interface Contact {
  id: string;
  name: string;
  directory?: string;
  /** Always sent by the daemon for a real contact; absent on the client-built
      synthetic #crew row (renderList pushes {id,name,room:true} into the list). */
  status?: 'live' | 'offline';
  /** Client-only marker: renderList tags the synthetic room row so it renders via
      makeRoomRow. Never sent by the daemon. */
  room?: boolean;
  /** 'offline' rides along on both disconnect paths; status is the canonical
      presence signal, health mirrors it there (registry.go:23). */
  health?: 'ok' | 'working' | 'prompt' | 'offline';
  away?: string;
  /** The daemon's PromptOpen — a permission dialog is open on the agent's
      screen — packed by handleStatus into json:"attention" (httpapi.go). ONE
      field, one truth: there is no separate prompt_open key on this wire (that
      json tag exists only on /local/contacts, which the PWA never calls). This
      is the live authority pruneAttentions trusts over event history. */
  attention?: boolean;
  fields?: { status?: string; [k: string]: string | undefined };
  transport?: string;
  transport_flavor?: string;
  provider?: string;
  /** input+cache tokens ÷ model window, 0/omitted when unknown (context gauge). */
  context_pct?: number;
  /** Route-health L1: present ONLY when a route is genuinely stuck ('offline'
      = mail queued for a contact that is gone — the July-7 soft-wedge row). */
  hold_reason?: 'stale' | 'unconfirmed' | 'at-prompt' | 'busy' | 'stalled' | 'offline';
  /** Seconds since the route was last seen (route-health). Live remote rows:
      the lease's attest age. OFFLINE rows, best evidence first: the lingering
      stale lease's attest age (while it survives the lazy 10×TTL reap), else
      the Contact.LastSeen strike/connect stamp — so tmux offline rows carry an
      honest age too. Absent/0 = no evidence; the UI stays silent. */
  last_seen_s?: number;
}

interface Room {
  id: string;
  name: string;
  kind?: 'crew' | 'project' | string;
  directory?: string;
  folders?: string[];
  members?: string[];
}

interface ProjectChannel {
  id: string;
  name: string;
  slug: string;
  folders: string[];
  created_at?: string;
  updated_at?: string;
}

interface ProjectFolderCandidate {
  directory: string;
  name: string;
  display: string;
  is_git_repo: boolean;
  is_container: boolean;
  magnus_project_id: string | null;
  active_agents: number;
  assigned_channel_id: string | null;
  assigned_channel_name: string | null;
}

/** A stored/streamed event (SSE /api/events + /api/history). Mirrors the Go
    Event struct (events.go) — it carries NO image/mstate fields (a phone photo
    is a 'sent' event whose text ends in "📷 photo"; those two live on the
    client-only PendingMsg/MessageLike shapes). */
interface BridgeEvent {
  /** Every STORED event carries id+ts; only the transient 'typing' frame
      (EmitTyping marshals {type,agent,name,active}) arrives without them. */
  id?: number;
  type:
    | 'reply' | 'mention' | 'sent' | 'peer' | 'connected'
    | 'attention' | 'attention-clear' | 'approved' | 'auto-approved' | 'compacted'
    | 'mystatus' | 'reaction' | 'status' | 'typing' | 'paper'
    | 'interrupted' | 'agent-status' | 'plugin';
  agent: string;
  name?: string;
  text?: string;
  ts?: string;
  /** reaction events: the target event id the emoji decorates. */
  target?: number;
  /** 'sent' events: the client-supplied id used to reconcile the outbox echo. */
  client_id?: string;
  /** 'sent' events: the quoted bubble this reply was composed against. */
  quote_name?: string;
  quote_excerpt?: string;
  /** Root Event.ID when this event belongs to a reply thread. */
  thread_id?: number;
  /** Whether a threaded reply should also echo in the main channel stream. */
  also_channel?: boolean;
  /** Resolved @-mentioned agent names (or "all") on room messages. */
  mentions?: string[];
  /** Learned auto-approve rule id & label on 'auto-approved' events. */
  rule_id?: string;
  rule_pattern?: string;
  /** Transient typing lifecycle. Absent means a legacy six-second pulse. */
  active?: boolean;
}

/** An outbox / local-echo message (client-only; persisted to localStorage). */
interface PendingMsg {
  clientId: string;
  agent: string;
  name: string;
  text: string;
  image?: string | null;
  quote?: Quote | null;
  threadId?: number;
  alsoChannel?: boolean;
  ts: string;
  mstate: 'sending' | 'sent' | 'failed' | 'queued';
  inflight?: boolean;
}

/** {name, excerpt} — the bubble the composer is replying to. */
interface Quote {
  name?: string;
  excerpt?: string;
}

/** A message-like item for a row/preview: a stored event OR an outbox echo
    (newestMessage returns whichever is newer, so callers duck-type both). */
interface MessageLike {
  type?: BridgeEvent['type'];
  name?: string;
  text?: string;
  ts?: string;
  image?: string | null;
  mstate?: string;
}

/** The live client state object (app.js `export const state`). Every field the
    literal declares is mirrored here; if a module reads state.X, X lives here. */
interface State {
  contacts: Contact[];
  rooms: Room[];
  events: BridgeEvent[];
  attentions: Map<string, BridgeEvent>;
  reactions: Map<number, string[]>;
  myReactions: Map<number, Set<string>>;
  quote: Quote | null;
  /** #34 export: selection mode — taps toggle bubbles, gestures sleep. */
  selecting: boolean;
  /** #34 export: event ids checked for the PNG. */
  selectedIds: Set<number>;
  view: 'list' | 'thread' | 'magnus';
  selected: string | null;
  focus: boolean;
  feedWindow: number;
  myStatus: string;
  lastEventId: number;
  lastSeen: { [contactId: string]: number };
  source: EventSource | null;
  typing: Map<string, number>;
  activeTurns: Set<string>;
  connected: boolean;
  pending: PendingMsg[];
  guidance: { agent: string; name?: string; until: number } | null;
  lastContact: number | null;
  serverStarted: number | null;
  seenWake: number;
  wakeNote: { from?: number; to?: number; until: number } | null;
  wired: boolean;
  hydrated: boolean;
  routeReady: boolean;
  /** Root Event.ID of the currently open Slack-style reply thread drawer, or null. */
  openThreadRootId?: number | null;
  /** Rule IDs revoked inline from feed chips during this session. */
  revokedRuleIds?: Set<string>;
  /** Set true after the first /api/status; gates the "Mac was asleep" banner. */
  wakeSeenOnce?: boolean;
}

interface AutoApproveRule {
  id: string;
  project_dir: string;
  project_name: string;
  kind: 'cmd' | 'tool' | string;
  pattern: string;
  label: string;
  approvals: number;
  threshold: number;
  auto_count: number;
  enabled: boolean;
  graduated: boolean;
  created_at: string;
  last_used_at?: string;
}

/* ---------- Mobile Magnus Phase 1 read-model contract ---------- */

interface MagnusAgent {
  id: string;
  bridge_contact_id: string | null;
  name: string;
  directory: string;
  project_id: string;
  provider: 'claude' | 'codex' | 'agy' | string;
  model: string | null;
  kind: 'interactive' | 'headless' | string;
  status: 'running' | 'stopped' | 'suspended' | 'finished' | 'errored' | 'purged';
  health: string | null;
  expertise: string[];
  attention_count: number;
  busy: boolean;
  created_at: string | null;
  purged_at: string | null;
}

interface MagnusReviewSummary {
  id: string;
  project_id: string;
  author_agent_id: string | null;
  reviewer_agent_id: string | null;
  author_name?: string | null;
  reviewer_name?: string | null;
  reviewer_provider?: string | null;
  finding_count?: number | null;
  title: string;
  state: string;
  unread: boolean;
  round_count: number;
  latest_round: number;
  updated_at: string | null;
}

interface MagnusProjectCoord {
  available: boolean;
  updated_at: string | null;
  active_work_count: number;
  decision_count: number;
  discovery_count: number;
}

interface MagnusProject {
  id: string;
  name: string;
  directory: string;
  agent_count: number;
  active_count: number;
  attention_count: number;
  coord: MagnusProjectCoord;
}

type MagnusUnavailableReason =
  | 'no-magnus-lease'
  | 'no-snapshot'
  | 'stale'
  | 'schema-mismatch';

interface MagnusSnapshot {
  schema_version: number;
  available: boolean;
  reason: MagnusUnavailableReason | null;
  source_epoch: string | null;
  seq: number;
  generated_at: string | null;
  lease_age_s: number | null;
  dnd: boolean;
  attention_count: number;
  agents: MagnusAgent[];
  reviews: MagnusReviewSummary[];
  projects: MagnusProject[];
}

interface MagnusSSEFrame {
  schema_version: number;
  source_epoch: string | null;
  seq: number;
  op: 'replace' | 'unavailable';
  snapshot?: MagnusSnapshot;
  reason?: MagnusUnavailableReason | string | null;
}

interface MagnusReviewFinding {
  id: string;
  severity?: string | null;
  title: string;
  body?: string | null;
  status?: string | null;
}

interface MagnusReviewRound {
  number: number;
  state?: string | null;
  created_at?: string | null;
  markdown?: string | null;
  findings?: MagnusReviewFinding[];
}

interface MagnusReviewDetail {
  schema_version?: number;
  available?: boolean;
  reason?: MagnusUnavailableReason | string | null;
  id: string;
  rounds?: MagnusReviewRound[];
  round?: MagnusReviewRound | null;
}

/* ---------- Mobile Magnus Phase 2 intent/receipt contract ---------- */

type MagnusIntentAction =
  | 'create_agent'
  | 'archive_agent'
  | 'resurrect_agent'
  | 'suspend_agent'
  | 'resume_agent'
  | 'toggle_dnd';

type MagnusIntentStatus =
  | 'pending'
  | 'dispatched'
  | 'applied'
  | 'rejected'
  | 'indeterminate'
  | 'expired';

interface MagnusIntentReceipt {
  intent_id: string;
  client_id: string;
  action: MagnusIntentAction | string;
  status: MagnusIntentStatus;
  created_at?: string | null;
  updated_at?: string | null;
  agent_id?: string | null;
  error?: string | null;
}
