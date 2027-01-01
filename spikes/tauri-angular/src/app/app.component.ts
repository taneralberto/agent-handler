import {
  afterRenderEffect,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  signal,
  viewChild,
} from "@angular/core";
import { invoke, isWebInstanceChangedError, listen } from "./transport";
import type { UnlistenFn } from "./transport";
import { AgentEditContext, AgentEditDto, deepCopyDto, sameDto } from "./editor-dto";
import { HlmBadgeImports } from "@spartan-ng/helm/badge";
import { HlmButtonImports } from "@spartan-ng/helm/button";
import { HlmCardImports } from "@spartan-ng/helm/card";
import { HlmInputImports } from "@spartan-ng/helm/input";
import { DragDropModule, type CdkDragDrop } from "@angular/cdk/drag-drop";

/** Sentinel option keys for the model searchable select.
 *  Real wire model IDs are never `__inherit__` or
 *  `__custom__`; the lib rejects empty / non-`provider/model`
 *  strings only at save time, so these two-letter prefix
 *  sentinels are guaranteed to never collide with a wire
 *  model id. The two sentinels are intentionally exposed as
 *  constants so the template and the helper that derives
 *  the option list both refer to the same strings. */
const MODEL_KEY_INHERIT = "__inherit__";
const MODEL_KEY_CUSTOM = "__custom__";

/** Result of picking an option from the model select. */
type ModelPick =
  | { kind: "inherit" }
  | { kind: "custom" }
  | { kind: "known"; value: string };

/** One catalog row. The base selector (`provider/model`) is the default
 *  choice; named variants (`provider/model#variant`) stay nested so the
 *  visible list has exactly one row per base. */
interface ModelGroup {
  base: string;
  variants: string[];
}

/**
 * Wire shapes returned by the Rust commands in
 * spikes/tauri-angular/src-tauri/src/lib.rs. Mirrors the
 * `#[serde(tag = "kind", rename_all = "snake_case")]`
 * discriminator on `SettingsStatus`.
 */
type SettingsStatus =
  | { kind: "empty" }
  | { kind: "ready"; checkout_path: string }
  | { kind: "stale"; banner: string; raw_path: string }
  | { kind: "error"; message: string };

type DirectoryState =
  | { kind: "available" }
  | { kind: "missing" }
  | { kind: "inaccessible"; reason: string };

interface DestinationDto {
  name: string;
  path: string;
  directory_state?: DirectoryState;
  validation_error?: string | null;
}

interface DestinationSuggestionDto {
  tool: string;
  label: string;
  path: string;
  directory_state?: DirectoryState;
}

interface SettingsResponse {
  settings_file: string;
  status: SettingsStatus;
  destinations?: DestinationDto[];
  skill_destinations?: DestinationDto[];
  checkout_directory?: DirectoryState | null;
  suggestions?: DestinationSuggestionDto[];
}

interface AgentSummary {
  name: string;
  mode: string;
  model: string | null;
  fallback_models: string[];
  description: string;
}

interface AgentsList {
  agents: AgentSummary[];
  error: string | null;
}

type SyncItemTone = "synced" | "pending" | "conflict" | "unplanned";

interface SyncDestinationState {
  destination: DestinationDto;
  status: string;
  label: string;
  pending: boolean;
  conflict: boolean;
  checkoutMismatch: boolean;
}

interface SyncItemState {
  tone: SyncItemTone;
  label: string;
  destinations: SyncDestinationState[];
  conflictCount: number;
  pendingCount: number;
}

interface PostSaveSyncNotice {
  agent: string;
  checkoutPath: string;
  destinations: SyncDestinationState[];
}

/** Editable view of an agent. Re-exported from `./editor-dto` so
 *  the wire shape lives in one place and `node --test` can
 *  exercise it without booting Angular. Permissions are a
 *  `string → string` map so the wire shape can carry unknown
 *  keys through to the backend (the lib rejects them at save
 *  time with the standard "unknown permission key" error). */
interface AgentEditLoadResponse {
  agent: AgentEditDto;
  context: AgentEditContext;
}

// ===========================================================================
// D3 long-job wire shapes (mirror `jobs.rs`).
// ===========================================================================

/** Outcome of `op_start`. The backend returns the
 *  job id AND the initial `CurrentView` the registry
 *  installed atomically with the reservation. The
 *  frontend feeds the `view` straight into the reducer
 *  (same envelope as `agenthd-operation` events) so the
 *  wire is consistent: every wire observation is a
 *  `CurrentView`, regardless of whether it arrived as an
 *  event or as a command reply. The job id is preserved
 *  as a wire-stable label for the cancel button. */
interface LongOutcome {
  job_id: string;
  view: CurrentView;
}

/** Exact conflict evidence echoed back to `ResolveSyncConflicts`.
 *  Mirrors `jobs::SyncConflictSelection`; the backend revalidates
 *  every hash against the live plan and target bytes. */
interface SyncConflictSelection {
  filename: string;
  source_hash: string;
  target_hash: string;
}

/** Conflict evidence attached to a `SyncAgents` report. Mirrors
 *  `jobs::ConflictEvidence`; `destination` and `destination_path`
 *  bind the confirmation to the exact registered checkout. */
interface ConflictEvidence extends SyncConflictSelection {
  destination: string;
  destination_path: string;
}

/** Exact removal evidence echoed back to `ConfirmSyncRemovals`.
 *  Mirrors `jobs::SyncRemovalSelection`; both hashes come from the
 *  `remove` plan row and are revalidated by the backend. */
interface SyncRemovalSelection {
  filename: string;
  target_hash: string;
  owned_hash: string;
}

/** Removal evidence attached to a `SyncAgents` report. Mirrors
 *  `jobs::RemovalEvidence`; one-click Sync never deletes `remove`
 *  rows, so this evidence is only actionable through an explicit
 *  list confirmation. */
interface RemovalEvidence extends SyncRemovalSelection {
  destination: string;
  destination_path: string;
}

/** Exact skill removal evidence echoed back to `ConfirmSkillRemovals`.
 *  Mirrors `jobs::SkillRemovalSelection`; both hashes come from the
 *  `remove` skill plan row and are revalidated by the backend. */
interface SkillRemovalSelection {
  name: string;
  target_hash: string;
  owned_hash: string;
}

/** Skill removal evidence attached to an `InstallSkills` report. Mirrors
 *  `jobs::SkillRemovalEvidence`; the checkout path and exact destination
 *  binding are revalidated before dispatch. */
interface SkillRemovalEvidence extends SkillRemovalSelection {
  checkout_path: string;
  destination: string;
  destination_path: string;
}

/** Wire shape of `jobs::OperationRequest`. `sync_agents`
 *  names one currently registered destination; there are no
 *  fixed harness choices. `resolve_sync_conflicts` and
 *  `confirm_sync_removals` act only on explicitly confirmed
 *  evidence from a retained Sync result. */
type OperationRequest =
  | { kind: "sync_agents"; destination: string; destination_path: string; agent?: string }
  | {
      kind: "resolve_sync_conflicts";
      destination: string;
      destination_path: string;
      conflicts: SyncConflictSelection[];
    }
  | {
      kind: "confirm_sync_removals";
      destination: string;
      destination_path: string;
      removals: SyncRemovalSelection[];
    }
  | {
      kind: "confirm_skill_removals";
      checkout_path: string;
      destination: string;
      destination_path: string;
      removals: SkillRemovalSelection[];
    }
  | {
      kind: "install_skills";
      destination?: string;
      destination_path?: string;
      skill?: string;
    }
  | { kind: "install_tool"; tool_id: string }
  | { kind: "discover_models" };

type SyncTab = "agents" | "skills";

type TerminalRefreshTarget =
  | { resource: "agents"; destination: string; destination_path: string }
  | { resource: "skills"; destination: string; destination_path: string }
  | { resource: "tools" };

interface SyncDestinationSelection {
  name: string;
  path: string;
}

interface OperationPlan {
  kind: string;
  destination?: string;
  destination_path?: string;
  checkout_path: string;
  rows: {
    destination?: string;
    destination_path?: string;
    name: string;
    status: string;
    source_path: string;
    target_path: string;
    source_hash: string | null;
    target_hash: string | null;
    owned_hash: string | null;
    reason: string | null;
  }[];
}

interface PlanView {
  plan: OperationPlan | null;
  error: string | null;
  loading: boolean;
  checkoutMismatch?: boolean;
}

/** Read-only on-demand comparison for one planned `.md` file. Mirrors
 *  `lib::SyncDiffResponse`; the frontend validates destination, path,
 *  filename and plan-version hashes before rendering. */
interface SyncDiffResponse {
  destination: string;
  destination_path: string;
  filename: string;
  status: string;
  source_hash: string | null;
  target_hash: string | null;
  source_text: string | null;
  target_text: string | null;
  diff: string;
}

interface SyncDiffState {
  destination: string;
  destination_path: string;
  filename: string;
  loading: boolean;
  error: string | null;
  data: SyncDiffResponse | null;
  open: boolean;
}

// ===========================================================================
// Sidebar navigation.
//
// One nav entry per logical view. Sync and Plans are grouped
// under a single entry per the directive ("Group Sync and
// plan views logically"). `setView` is the only mutator and
// does not touch the editor draft, the agent list or any IPC
// state — navigation is local UI state only.
// ===========================================================================

export type ViewId =
  | "agents"
  | "sync"
  | "skills"
  | "tools"
  | "models"
  | "settings";

interface ViewSpec {
  id: ViewId;
  label: string;
  description: string;
  /** Inline SVG path body — rendered with
   *  `<svg><path d="..."/></svg>`. */
  iconPath: string;
}

const VIEWS: readonly ViewSpec[] = [
  {
    id: "agents",
    label: "Agentes",
    description: "Agentes canónicos, editor y lista.",
    iconPath: "M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm0 2c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4Z",
  },
  {
    id: "sync",
    label: "Sincronización",
    description: "Sincronización segura de agentes y skills por destino.",
    iconPath: "M4 12a8 8 0 0 1 14-5.3L20 9M20 4v5h-5M20 12a8 8 0 0 1-14 5.3L4 15M4 20v-5h5",
  },
  {
    id: "skills",
    label: "Skills",
    description: "Catálogo unificado de skills y sincronización por destino.",
    iconPath: "M12 3 4 7.5v9L12 21l8-4.5v-9L12 3ZM12 12v9M4 7.5l8 4.5 8-4.5",
  },
  {
    id: "tools",
    label: "Herramientas",
    description: "Instalación e inventario de herramientas incluidas.",
    iconPath: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.7 6.7a2.1 2.1 0 0 1-2.9-2.9l6.7-6.7a6 6 0 0 1 7.9-7.9l-3.8 3.8Z",
  },
  {
    id: "models",
    label: "Modelos",
    description: "Descubrimiento de modelos para el editor.",
    iconPath: "M3 6h18M3 12h18M3 18h18",
  },
  {
    id: "settings",
    label: "Ajustes",
    description: "Ruta de agentes, destinos y estado.",
    iconPath: "M10.3 3.6 11 1.8l1 1.8 2.1.3-1.5 1.5.4 2.1-1.9-1-1.9 1 .4-2.1L8 3.9l2.1-.3ZM4 13l1 1.8-1.4 1.4 1.5.5.5 1.5 1.4-1.4L9 18l-1.8 1 1.5.5.5 1.5L11 19.6 13 21l-.3-2.1 1.5-1.5-2.1-.4 1-1.9-1.9 1-.5-1.5Z",
  },
] as const;

/** Disabled-action categories that the presentation layer can explain
 *  accessibly. The causes mirror the template gates; presentation only. */
type DisabledAction =
  | "refresh"
  | "refresh-plans"
  | "new-agent"
  | "agent-edit"
  | "agent-mutation"
  | "agent-sync"
  | "skill-sync"
  | "sync-all"
  | "sync-destination"
  | "sync-diff"
  | "overwrite-arm"
  | "overwrite-confirm"
  | "removal-arm"
  | "removal-confirm"
  | "save-checkout"
  | "checkout-browse"
  | "destination-row"
  | "destination-edit"
  | "destination-use"
  | "destination-browse"
  | "destination-save"
  | "destination-cancel"
  | "skill-destination-row"
  | "skill-destination-edit"
  | "skill-destination-browse"
  | "skill-destination-save"
  | "skill-destination-cancel"
  | "cancel-job"
  | "retry-connection"
  | "editor-action"
  | "editor-add-model"
  | "editor-permission-add";

/** One tick of progress. The `processed` / `total` are
 *  `u64` on the wire; the frontend compares them
 *  numerically (Number is safe below 2^53, and the
 *  lib's counters are bounded by the row count). */
interface JobProgress {
  stage: string;
  item: string | null;
  processed: number;
  total: number | null;
}

/** Wire projection of a `JobReport::SyncAgents` /
 *  `JobReport::InstallSkills` row. The lib's `ok` flag
 *  is preserved as-is so a `skipped` row stays
 *  `skipped` (no `ok = true` flattening). */
interface RowOutcome {
  destination?: string;
  destination_path?: string;
  name: string;
  action: string;
  detail: string;
  ok: boolean;
  /** Structured conflict discriminator emitted by the backend. Absent for
   *  legacy/non-conflict rows; never inferred from human-readable detail. */
  conflict?: boolean;
}

/** Wire projection of `JobReport::InstallTool`. The
 *  `residual` is the staging directory the cleaner
 *  could not remove; it is **not** a successful install
 *  path. */
interface ToolTerminal {
  status: string;
  detail: string;
  residual: string | null;
}

/** Wire projection of `JobReport::DiscoverModels`. The
 *  lib's `Discovery` enum is mapped to a tagged wire
 *  form so the GUI can render the Found / Empty / Failed
 *  arms without a parallel type ladder. */
type DiscoveryTerminal =
  | { kind: "found"; models: string[] }
  | { kind: "empty"; message: string }
  | { kind: "failed"; message: string };

/** Wire projection of the lib's `OperationReport`. The
 *  `serde(tag = "kind")` keeps the wire payload small
 *  and the variant arms distinct. The
 *  `observed_state` field is an opaque `unknown`
 *  JSON value the lib populated at terminal for
 *  `SyncAgents` / `InstallSkills`; the GUI renders
 *  only a brief partial-count label and never
 *  persists or destructures it. */
type JobReport =
  | {
      kind: "sync_agents";
      outcomes: RowOutcome[];
      conflicts?: ConflictEvidence[];
      removals?: RemovalEvidence[];
      observed_state?: unknown;
    }
  | {
      kind: "resolve_sync_conflicts";
      outcomes: RowOutcome[];
      observed_state?: unknown;
    }
  | {
      kind: "confirm_sync_removals";
      outcomes: RowOutcome[];
      observed_state?: unknown;
    }
  | {
      kind: "install_skills";
      destination?: string;
      destination_path?: string;
      outcomes: RowOutcome[];
      removals?: SkillRemovalEvidence[];
      observed_state?: unknown;
    }
  | {
      kind: "confirm_skill_removals";
      outcomes: RowOutcome[];
      observed_state?: unknown;
    }
  | { kind: "install_tool"; terminal: ToolTerminal }
  | { kind: "discover_models"; terminal: DiscoveryTerminal | null };

/** `jobs::JobPhase` — running / finished. */
type JobPhase = "running" | "finished";

/** `jobs::JobFinish` — completed / cancelled / failed. */
type JobFinish = "completed" | "cancelled" | "failed";

/** Counts derived from real `RowOutcome` actions. `conflicts` counts
 *  skipped conflict rows separately from other skips; `unchanged`
 *  maps the workflow's `kept` ("already in sync") action. */
interface SyncOutcomeSummary {
  installed: number;
  updated: number;
  skipped: number;
  conflicts: number;
  errors: number;
  unchanged: number;
  resolved: number;
  removed: number;
  released: number;
  other: number;
}

/** Retained Sync result for one exact destination binding. Conflict
 *  and removal evidence stay actionable after a partial resolution until
 *  a newer Sync replaces them or the destination is reassigned/removed. */
interface SyncFlowResult {
  destination: string;
  destination_path: string;
  syncOutcomes: RowOutcome[];
  resolveOutcomes: RowOutcome[] | null;
  removeOutcomes: RowOutcome[] | null;
  conflicts: ConflictEvidence[];
  removals: RemovalEvidence[];
  syncFinish: JobFinish | null;
  syncError: string | null;
  resolveFinish: JobFinish | null;
  resolveError: string | null;
  removeFinish: JobFinish | null;
  removeError: string | null;
  /** Local timestamp of the last accepted Sync terminal for this binding. */
  syncFinishedAt: number | null;
}

/** Retained Skills sync result for one exact destination and checkout
 *  binding. Removal evidence stays actionable only through explicit
 *  per-row/all confirmation until a newer sync replaces it. */
interface SkillFlowResult {
  destination: string;
  destination_path: string;
  checkout_path: string | null;
  outcomes: RowOutcome[];
  removals: SkillRemovalEvidence[];
  removeOutcomes: RowOutcome[] | null;
  finish: JobFinish | null;
  error: string | null;
  removeFinish: JobFinish | null;
  removeError: string | null;
  finishedAt: number | null;
}

/** Explicit overwrite confirmation captured from conflict evidence.
 *  The confirmation lists the exact destination and files/hashes and
 *  is revalidated against the retained Sync result before dispatch. */
interface OverwriteConfirmation {
  destination: string;
  destination_path: string;
  conflicts: ConflictEvidence[];
  scope: "one" | "all";
}

/** Explicit removal confirmation. Mirrors the conflict confirmation:
 *  exact destination binding plus the explicit list of removal evidence
 *  revalidated against the retained Sync result before dispatch. */
interface RemovalConfirmation {
  destination: string;
  destination_path: string;
  removals: RemovalEvidence[];
  scope: "one" | "all";
}

/** Explicit skill removal confirmation bound to exact evidence. */
interface SkillRemovalConfirmation {
  checkout_path: string;
  destination: string;
  destination_path: string;
  removals: SkillRemovalEvidence[];
  scope: "one" | "all";
}

/** Sequential "Sincronizar todo" queue state. Only one long job runs at
 *  a time; the next destination starts after the prior terminal snapshot.
 *  `resource` is the tab active when the run started. */
interface SyncQueueState {
  resource: SyncTab;
  total: number;
  completed: number;
  current: string | null;
  remaining: string[];
  finish: "running" | "completed" | "failed" | "cancelled" | null;
  error: string | null;
}

type QueuedSyncOutcome =
  | { kind: "terminal"; job: JobSnapshot }
  | { kind: "aborted"; finish: "failed" | "cancelled"; error: string | null };

type StartRequestResult =
  | { kind: "started"; jobId: string }
  | { kind: "rejected" }
  | { kind: "invalid" }
  | { kind: "suppressed" };

/** One queued destination waiting for its exact terminal snapshot. The
 *  terminal is correlated by the job_id returned from op_start, never by
 *  destination alone; a terminal event that lands before the start reply is
 *  captured and matched once the reply arrives. */
interface QueuedSyncAttempt {
  resource: SyncTab;
  destination: string;
  destination_path: string;
  jobId: string | null;
  earlyJobIds: string[];
  earlyTerminal: JobSnapshot | null;
  settled: boolean;
  resolve: (outcome: QueuedSyncOutcome) => void;
}

function syncFlowKey(name: string, path: string): string {
  return JSON.stringify([name, path]);
}

function syncDiffKey(name: string, path: string, filename: string): string {
  return JSON.stringify([name, path, filename]);
}

/** One `JobSnapshot` the registry exposes. The
 *  `cancel_requested` flag is sticky: once `true` it
 *  stays `true` through the terminal transition so the
 *  UI can render the "cancelling…" hint while the
 *  worker still has a row in flight. */
interface JobSnapshot {
  id: string;
  request: OperationRequest;
  phase: JobPhase;
  cancel_requested: boolean;
  progress: JobProgress | null;
  report: JobReport | null;
  error: string | null;
  finish: JobFinish | null;
}

/** `jobs::CurrentView` — the full view the frontend
 *  receives on every state change. `seq` is the global
 *  monotonic sequence the backend stamps on every
 *  push; the frontend compares with `BigInt` and
 *  discards stale snapshots. */
interface CurrentView {
  seq: string;
  job: JobSnapshot | null;
}

/** `jobs::OperationError` — refused request. The
 *  frontend dispatches on `kind` to render each arm
 *  with a different hint. */
type OperationError =
  | { kind: "busy"; active_job_id: string }
  | { kind: "unknown_job"; job_id: string }
  | { kind: "failed_preconditions"; message: string }
  | { kind: "spawn"; message: string };

/** Wire projection of one entry in the backend's
 *  `tool_catalog_status` reply. The backend computes
 *  these rows from `agenthd::tools::DEFAULT_CATALOG` +
 *  `agenthd::tools::tool_status(&paths, entry)`. The
 *  frontend does NOT maintain a parallel catalog — the
 *  catalog table renders whatever the backend sent at the last
 *  `tool_catalog_status` call. */
interface ToolStatusRow {
  tool_id: string;
  display: string;
  status: string;
  detail: string;
  destination: string;
}

interface ToolStatusList {
  rows: ToolStatusRow[];
}

/** Wire projection of the lib's `PERMISSION_KEYS`. The
 *  frontend renders the editor's known-key dropdown from
 *  this list so a future change to the lib's vocabulary
 *  does not require a parallel frontend update. The
 *  dropdown order follows the lib's own order. */
interface PermissionKeysWire {
  keys: string[];
}

/** Own-property read: valid agent ids include `constructor` and
 *  `toString`, which would otherwise resolve through Object.prototype. */
function ownValue<T>(
  record: Record<string, T> | null | undefined,
  key: string,
): T | undefined {
  if (!record) return undefined;
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

@Component({
  selector: "app-root",
  imports: [
    DragDropModule,
    HlmBadgeImports,
    HlmButtonImports,
    HlmCardImports,
    HlmInputImports,
  ],
  templateUrl: "./app.component.html",
  styleUrl: "./app.component.css",
})
export class AppComponent implements OnInit, OnDestroy {
  readonly views = VIEWS;
  /** Sidebar navigation. The default is `agents` per the
   *  directive. `setView` is the only mutator; navigation
   *  does NOT trigger IPC, does NOT prompt for a dirty draft,
   *  does NOT auto-discard an open editor — the editor draft
   *  is preserved across nav because the section is just
   *  `[hidden]`, not removed from the DOM. */
  readonly activeView = signal<ViewId>("agents");
  readonly selectedPlanTarget = signal<string>("");
  readonly plans = signal<Record<string, PlanView>>({});

  /** Destination list from Settings; drives sync buttons and plans. */
  readonly destinations = signal<DestinationDto[]>([]);
  readonly destinationSuggestions = signal<DestinationSuggestionDto[]>([]);
  readonly destinationNameInput = signal("");
  readonly destinationPathInput = signal("");
  readonly destinationError = signal<string | null>(null);
  readonly destinationMessage = signal<string | null>(null);
  readonly destinationSaving = signal(false);
  /** Original entry captured when editing an existing destination. `null`
   *  means the form is in add mode. */
  readonly destinationEditingOriginal = signal<DestinationDto | null>(null);
  readonly directoryPickerLoading = signal(false);
  readonly directoryPickerError = signal<string | null>(null);
  readonly checkoutDirectory = signal<DirectoryState | null>(null);
  readonly checkoutDirectoryPickerLoading = signal(false);
  readonly checkoutDirectoryPickerError = signal<string | null>(null);

  /** Skills destinations and their independent CRUD form. */
  readonly skillDestinations = signal<DestinationDto[]>([]);
  readonly skillDestinationNameInput = signal("");
  readonly skillDestinationPathInput = signal("");
  readonly skillDestinationError = signal<string | null>(null);
  readonly skillDestinationMessage = signal<string | null>(null);
  readonly skillDestinationSaving = signal(false);
  readonly skillDestinationEditingOriginal = signal<DestinationDto | null>(null);
  readonly skillDirectoryPickerLoading = signal(false);
  readonly skillDirectoryPickerError = signal<string | null>(null);

  /** Active Sync tab. "Sincronizar todo" is scoped to this tab only. */
  readonly syncTab = signal<SyncTab>("agents");

  private destinationGeneration = 0;
  /** Common generation between Settings reads and destination mutations
   *  (agents and skills). A read started before or during a mutation is
   *  discarded. */
  private settingsMutationGeneration = 0;
  /** Retained Skills terminal snapshots already applied or permanently
   *  discarded; prevents later recovery from reviving obsolete results. */
  private handledSkillTerminalSnapshots = new Set<string>();
  /** Destination keys removed or reassigned; their unregistered retained
   *  terminals are obsolete and must never be recovered. */
  private retiredSkillDestinationKeys = new Set<string>();
  /** Per-plan request tokens so a scoped refresh never cancels an unrelated
   *  resource's in-flight plan read or lets a late reply overwrite a newer one. */
  private planTokens = new Map<string, number>();
  private directoryPickerRequest = 0;
  private skillDirectoryPickerRequest = 0;
  private checkoutDirectoryPickerRequest = 0;

  private skillDestinationIsRegistered(name: string, path: string): boolean {
    return this.skillDestinations().some(
      (destination) => destination.name === name && destination.path === path,
    );
  }

  get planRequests(): ReadonlyArray<{
    id: string;
    label: string;
    request: OperationRequest;
  }> {
    return [
      ...this.destinations().map((destination) => ({
        id: `destination:${destination.name}`,
        label: `Agentes → ${destination.name}`,
        request: {
          kind: "sync_agents",
          destination: destination.name,
          destination_path: destination.path,
        } as OperationRequest,
      })),
      ...this.skillDestinations().map((destination) => ({
        id: `skill-destination:${destination.name}`,
        label: `Skills → ${destination.name}`,
        request: {
          kind: "install_skills",
          destination: destination.name,
          destination_path: destination.path,
        } as OperationRequest,
      })),
    ];
  }

  /** Destinations shown by the active Sync tab. */
  activeSyncDestinations(): DestinationDto[] {
    return this.syncTab() === "agents"
      ? this.destinations()
      : this.skillDestinations();
  }

  private planRequestsFor(scope: "all" | "agents" | "skills"): ReadonlyArray<{
    id: string;
    label: string;
    request: OperationRequest;
  }> {
    const all = this.planRequests;
    if (scope === "all") return all;
    const kind = scope === "agents" ? "sync_agents" : "install_skills";
    return all.filter((entry) => entry.request.kind === kind);
  }

  private preservePlanViews(
    views: Record<string, PlanView>,
    keep: (entry: { id: string; request: OperationRequest }) => boolean,
    reset: (entry: { id: string; request: OperationRequest }) => boolean,
  ): Record<string, PlanView> {
    const next: Record<string, PlanView> = {};
    for (const entry of this.planRequests) {
      if (keep(entry)) {
        next[entry.id] = reset(entry)
          ? { plan: null, error: null, loading: false }
          : views[entry.id] ?? { plan: null, error: null, loading: false };
      } else if (views[entry.id]) {
        next[entry.id] = views[entry.id];
      }
    }
    return next;
  }

  /** Plans loading state for one resource; used to keep auto-load and the
   *  manual refresh from duplicating an in-flight request. */
  plansLoadingFor(scope: "agents" | "skills"): boolean {
    const views = this.plans();
    return this.planRequestsFor(scope).some((entry) => views[entry.id]?.loading === true);
  }

  activePlansLoading(): boolean {
    const scope = this.activePlanScope();
    if (scope === "all") {
      return this.plansLoadingFor("agents") || this.plansLoadingFor("skills");
    }
    return this.plansLoadingFor(scope);
  }

  /** Validate list-shaped destination replies before any `.map` or state
   *  update. An old web backend or SPA fallback may answer HTML/an object. */
  private requireDestinationList(value: unknown, context: string): DestinationDto[] {
    if (
      Array.isArray(value) &&
      value.every(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          typeof (entry as { name?: unknown }).name === "string" &&
          typeof (entry as { path?: unknown }).path === "string",
      )
    ) {
      return value as DestinationDto[];
    }
    const looksHtml = typeof value === "string" && /^\s*</.test(value);
    throw new Error(
      looksHtml
        ? `El backend respondió con HTML en vez de JSON al ${context}. Es probable que sea una versión anterior: actualiza y reinicia el backend, y recarga la página. La lista en pantalla no se modificó.`
        : `Respuesta inesperada del backend al ${context}: se esperaba una lista de destinos. Comprueba que el backend esté actualizado y recarga la página. La lista en pantalla no se modificó.`,
    );
  }

  /** Apply agent destination changes: bump generation, invalidate/initialize
   *  only agent plans, prune removed destinations and disarm stale agent
   *  confirmations, including same-name path reassignment. Skills plans keep
   *  their own snapshot and tokens. */
  private applyDestinations(
    updated: DestinationDto[],
    invalidatePlans = false,
  ): void {
    updated = this.requireDestinationList(updated, "actualizar los destinos de agentes");
    const previous = this.destinations();
    const destinationsChanged =
      previous.length !== updated.length ||
      previous.some((d, i) => d.name !== updated[i].name || d.path !== updated[i].path);
    const changed = destinationsChanged || invalidatePlans;
    this.destinations.set(updated);
    if (changed) {
      this.destinationGeneration += 1;
      this.plans.update((views) =>
        this.preservePlanViews(
          views,
          (entry) => entry.request.kind === "sync_agents",
          () => true,
        ),
      );
      const armed = this.syncConfirmArmed();
      if (
        armed !== null &&
        !updated.some((d) => d.name === armed.name && d.path === armed.path)
      ) {
        this.syncConfirmArmed.set(null);
      }
      const validFlowKeys = new Set(
        updated.map((d) => syncFlowKey(d.name, d.path)),
      );
      this.syncResults.update((results) => {
        const next: Record<string, SyncFlowResult> = {};
        for (const [key, result] of Object.entries(results)) {
          if (validFlowKeys.has(key)) next[key] = result;
        }
        return next;
      });
      const overwrite = this.overwriteConfirm();
      if (
        overwrite !== null &&
        !updated.some(
          (d) =>
            d.name === overwrite.destination &&
            d.path === overwrite.destination_path,
        )
      ) {
        this.overwriteConfirm.set(null);
      }
      const removal = this.removalConfirm();
      if (
        removal !== null &&
        !updated.some(
          (d) =>
            d.name === removal.destination &&
            d.path === removal.destination_path,
        )
      ) {
        this.removalConfirm.set(null);
      }
      // Any reassignment invalidates on-demand diffs; a later plan refresh
      // or explicit click fetches a fresh comparison for the new version.
      this.syncDiffs.set({});
    } else {
      this.plans.update((views) => {
        const next: Record<string, PlanView> = {};
        for (const { id } of this.planRequests) {
          next[id] = views[id] ?? { plan: null, error: null, loading: false };
        }
        return next;
      });
    }
    const validIds = new Set(this.planRequests.map((entry) => entry.id));
    for (const key of Object.keys(this.plans())) {
      if (!validIds.has(key)) {
        const views = { ...this.plans() };
        delete views[key];
        this.plans.set(views);
      }
    }
    for (const id of [...this.planTokens.keys()]) {
      if (!validIds.has(id)) {
        this.planTokens.set(id, (this.planTokens.get(id) ?? 0) + 1);
      }
    }
    const agentPlanIds = new Set(
      this.planRequests
        .filter((entry) => entry.request.kind === "sync_agents")
        .map((entry) => entry.id),
    );
    if (!agentPlanIds.has(this.selectedPlanTarget())) {
      this.selectedPlanTarget.set(
        updated.length > 0 ? `destination:${updated[0].name}` : "skills",
      );
    }
  }

  /** Apply skills destination changes: bump the skills generation, prune
   *  removed/reassigned skill results and plans while preserving untouched
   *  destinations and the entire Agents resource, and disarm stale skill
   *  removal confirmations. */
  private applySkillDestinations(
    updated: DestinationDto[],
    invalidatePlans = false,
  ): void {
    updated = this.requireDestinationList(updated, "actualizar los destinos de skills");
    const previous = this.skillDestinations();
    const destinationsChanged =
      previous.length !== updated.length ||
      previous.some((d, i) => d.name !== updated[i].name || d.path !== updated[i].path);
    const changed = destinationsChanged || invalidatePlans;
    const previousKeys = new Set(previous.map((d) => syncFlowKey(d.name, d.path)));
    const validKeys = new Set(updated.map((d) => syncFlowKey(d.name, d.path)));
    const previousSkillPaths = new Map(
      previous.map((destination) => [
        `skill-destination:${destination.name}`,
        destination.path,
      ]),
    );
    const updatedSkillPaths = new Map(
      updated.map((destination) => [
        `skill-destination:${destination.name}`,
        destination.path,
      ]),
    );
    this.skillDestinations.set(updated);
    if (!changed) {
      this.plans.update((views) => {
        const next: Record<string, PlanView> = {};
        for (const { id } of this.planRequests) {
          next[id] = views[id] ?? { plan: null, error: null, loading: false };
        }
        return next;
      });
      this.recoverRetainedSkillTerminal();
      return;
    }
    for (const key of previousKeys) {
      if (!validKeys.has(key)) this.retiredSkillDestinationKeys.add(key);
    }
    // Any skills destination-list change invalidates in-flight skill plan
    // requests, but clears their loading marker so a fresh reload is
    // possible; late replies stay rejected by the bumped per-plan token.
    const skillPlanIds = new Set([
      ...previousSkillPaths.keys(),
      ...updatedSkillPaths.keys(),
    ]);
    for (const id of skillPlanIds) {
      this.invalidatePlanRequest(id);
    }
    const armed = this.skillRemovalConfirm();
    if (
      armed !== null &&
      !updated.some(
        (d) =>
          d.name === armed.destination &&
          d.path === armed.destination_path &&
          armed.checkout_path === this.currentReadyCheckoutPath(),
      )
    ) {
      this.skillRemovalConfirm.set(null);
    }
    if (invalidatePlans) {
      this.skillResults.set({});
      this.markCurrentSkillTerminalHandled();
    } else {
      this.skillResults.update((results) => {
        const next: Record<string, SkillFlowResult> = {};
        for (const [key, result] of Object.entries(results)) {
          if (validKeys.has(key)) next[key] = result;
        }
        return next;
      });
      this.recoverRetainedSkillTerminal();
    }
    // Preserve agent plans; reset only skill plans that are new or whose
    // exact destination identity changed, and keep unaffected skill plans
    // (without the cleared loading marker).
    this.plans.update((views) =>
      this.preservePlanViews(
        views,
        (entry) => entry.request.kind === "install_skills",
        (entry) => {
          if (invalidatePlans) return true;
          if (entry.request.kind !== "install_skills") return true;
          const previousPath = previousSkillPaths.get(entry.id);
          return previousPath === undefined || previousPath !== entry.request.destination_path;
        },
      ),
    );
  }

  /** Bump one per-plan token and clear its loading marker without touching
   *  the retained snapshot; lets a fresh reload supersede an obsolete
   *  in-flight request while the old reply is rejected by token mismatch. */
  private invalidatePlanRequest(id: string): void {
    this.planTokens.set(id, (this.planTokens.get(id) ?? 0) + 1);
    this.plans.update((views) => {
      const view = views[id];
      if (!view || !view.loading) return views;
      return { ...views, [id]: { ...view, loading: false } };
    });
  }

  /** Re-evaluate the retained current terminal after the exact registered
   *  skills destinations are loaded. Already-handled snapshots and removed
   *  destination identities are ignored so old results cannot be revived. */
  private recoverRetainedSkillTerminal(): void {
    const retained = this.currentView();
    if (retained) this.updateSkillResults(retained);
  }

  private currentSkillTerminalSnapshotKey(): string | null {
    const retained = this.currentView();
    const job = retained?.job;
    if (!retained || !job || job.phase !== "finished") return null;
    if (
      job.request.kind !== "install_skills" &&
      job.request.kind !== "confirm_skill_removals"
    ) {
      return null;
    }
    return `${job.id}|${retained.seq}`;
  }

  private markCurrentSkillTerminalHandled(): void {
    const key = this.currentSkillTerminalSnapshotKey();
    if (key !== null) this.handledSkillTerminalSnapshots.add(key);
  }

  isSyncConfirmArmed(destination: DestinationDto): boolean {
    const armed = this.syncConfirmArmed();
    return armed !== null && armed.name === destination.name && armed.path === destination.path;
  }

  /** Switch the active Sync tab. The active tab is idempotent: clicking it
   *  again issues no request. Entering the other tab auto-loads that tab's
   *  plans once (unless a read is already in flight). */
  setSyncTab(tab: SyncTab): void {
    if (this.syncTab() === tab) return;
    this.syncTab.set(tab);
    if (this.activeView() === "sync") this.autoLoadSyncPlans();
  }

  /** Switch the active view. Navigation preserves drafts and confirmations;
   *  entering Sync or Skills schedules one automatic read-only plan refresh
   *  for the corresponding resource when the view is healthy and that
   *  resource has configured destinations. Re-clicking the active view is a
   *  no-op. */
  setView(id: ViewId): void {
    if (this.activeView() === id) return;
    this.activeView.set(id);
    if (id === "sync") this.autoLoadSyncPlans();
    else if (id === "skills") this.autoLoadSkillPlans();
    else if (id === "agents") this.autoLoadAgentPlans();
  }

  /** Active view title for the workspace header. */
  activeViewTitle(): string {
    return VIEWS.find((v) => v.id === this.activeView())?.label ?? "";
  }

  /** Active view description (one-line subtitle). */
  activeViewDescription(): string {
    return VIEWS.find((v) => v.id === this.activeView())?.description ?? "";
  }

  /** Per-view count shown in the header + sidebar badge. */
  activeViewCount(): number | null {
    switch (this.activeView()) {
      case "agents":
        return this.agents().length > 0 ? this.agents().length : null;
      case "sync": {
        const n = this.activeSyncDestinations().length;
        return n > 0 ? n : null;
      }
      case "skills": {
        const n = this.skillCatalogNames().length;
        return n > 0 ? n : null;
      }
      case "tools":
        return this.toolCatalog().length > 0 ? this.toolCatalog().length : null;
      case "models":
        return this.discoveredModels().length > 0
          ? this.discoveredModels().length
          : null;
      case "settings":
        return this.settings() ? 1 : null;
    }
  }

  /** Per-view badge for the workspace header — short label
   *  with semantic colouring. */
  activeViewBadge(): { label: string; tone: "accent" | "warning" | "danger" } | null {
    if (this.activeView() === "settings") {
      const s = this.settings();
      if (!s) return null;
      switch (s.status.kind) {
        case "ready":
          return null;
        case "stale":
          return { label: "stale", tone: "warning" };
        case "error":
          return { label: "error", tone: "danger" };
        case "empty":
          return { label: "empty", tone: "warning" };
      }
    }
    if (this.activeView() === "agents") {
      if (this.agentsError()) return { label: "error", tone: "danger" };
      if (this.agentsLoading()) return { label: "loading", tone: "accent" };
    }
    return null;
  }

  /** Sidebar badge for a given nav entry — short count.
   *  Returns `null` if no count is meaningful. */
  viewBadgeCount(id: ViewId): number | null {
    switch (id) {
      case "agents":
        return this.agents().length > 0 ? this.agents().length : null;
      case "sync": {
        const n = this.activeSyncDestinations().length;
        return n > 0 ? n : null;
      }
      case "skills": {
        const n = this.skillCatalogNames().length;
        return n > 0 ? n : null;
      }
      case "tools":
        return this.toolCatalog().length > 0 ? this.toolCatalog().length : null;
      case "models":
        return this.discoveredModels().length > 0
          ? this.discoveredModels().length
          : null;
      case "settings":
        return this.settings() ? 1 : null;
    }
  }

  /** True when a stale / failed nav entry should be
   *  surfaced as a warning badge in the sidebar. Hidden
   *  settings / list errors show this global warning so
   *  failures are not lost across navigation. */
  viewBadgeWarning(id: ViewId): boolean {
    if (id === "settings") {
      const s = this.settings();
      return s?.status.kind === "stale" || s?.status.kind === "error";
    }
    if (id === "agents") {
      return Boolean(this.agentsError());
    }
    if (id === "tools") {
      return Boolean(this.toolCatalogError());
    }
    if (id === "models") {
      return Boolean(this.discoveryError());
    }
    return false;
  }

  /** Accessible Spanish explanation for a disabled action. Mirrors the
   *  same UI gates as the template; returns "" while the action is
   *  available. Presentation only — it never authorizes or blocks work. */
  disabledReason(
    action: DisabledAction,
    target?: DestinationDto | string,
    skillName?: string,
  ): string {
    const readOnly = "Modo solo lectura: sin conexión con el servicio.";
    const busy = "Hay una operación en curso.";
    const starting = "La operación está a punto de iniciar.";
    const editorOpen = "Cierra el editor para continuar.";
    const reload = "Recarga la página para continuar.";
    if (action === "cancel-job") {
      if (this.cancelInflight()) return "Cancelación en curso…";
      if (!this.isJobRunning()) return "No hay ninguna operación en curso.";
      if (!this.streamHealthy()) return "Sin conexión para cancelar; reintenta la conexión.";
      if (this.reloadRequired() !== null) return reload;
      return "";
    }
    if (action === "retry-connection") {
      if (this.busy()) return busy;
      if (this.reloadRequired() !== null) return reload;
      if (this.subscribed() && !this.connectionError()) return "La conexión ya está activa.";
      return "";
    }
    if (!this.mutationsEnabled()) return readOnly;
    switch (action) {
      case "refresh":
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        return this.busy() ? busy : "";
      case "refresh-plans":
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.syncAllActive()) return "Hay una sincronización en curso.";
        if (this.activePlansLoading()) return "Actualizando planes…";
        return "";
      case "new-agent":
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.editing() !== null) return "Ya hay un agente abierto en el editor.";
        return "";
      case "agent-edit": {
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.editing() !== null && this.editing() !== target) {
          return "Cierra el editor actual para editar otro agente.";
        }
        return "";
      }
      case "agent-mutation":
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.editing() !== null) return editorOpen;
        return "";
      case "agent-sync":
        if (this.reloadRequired() !== null) return reload;
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.syncAllActive()) return "Hay una sincronización en curso.";
        if (this.editing() !== null) return editorOpen;
        if (typeof target === "string") return "";
        if (target && this.destinationSyncBlocked(target)) {
          return "El plan de este destino no corresponde al repositorio actual; actualiza los planes.";
        }
        return "";
      case "skill-sync":
        if (this.reloadRequired() !== null) return reload;
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.syncAllActive()) return "Hay una sincronización en curso.";
        if (this.editing() !== null) return editorOpen;
        if (
          target &&
          typeof target !== "string" &&
          skillName !== undefined &&
          this.skillRowSyncBlocked(target, skillName)
        ) {
          return "El plan de skills de este destino no está actualizado o la skill no tiene origen.";
        }
        return "";
      case "sync-all":
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.editing() !== null) return editorOpen;
        if (this.syncAllActive()) return "La sincronización ya está en curso.";
        if (this.activeSyncDestinations().length === 0) {
          return this.syncTab() === "skills"
            ? "Agrega un destino de skills en Ajustes."
            : "Agrega un destino en Ajustes.";
        }
        return "";
      case "sync-destination":
        if (this.busy()) return busy;
        if (this.activeJob()) return busy;
        if (this.startPending()) return starting;
        if (this.editing() !== null) return editorOpen;
        if (this.syncAllActive()) return "Hay una sincronización en curso.";
        return "";
      case "sync-diff":
        if (this.busy()) return busy;
        if (this.syncAllActive()) return "Hay una sincronización en curso.";
        return "";
      case "overwrite-arm":
      case "overwrite-confirm":
        if (this.reloadRequired() !== null) return reload;
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.syncAllActive()) return "Hay una sincronización en curso.";
        if (this.editing() !== null) return editorOpen;
        if (action === "overwrite-arm" && this.overwriteConfirm() !== null) {
          return "Ya hay una confirmación de sobrescritura abierta.";
        }
        return "";
      case "removal-arm":
      case "removal-confirm":
        if (this.reloadRequired() !== null) return reload;
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.syncAllActive()) return "Hay una sincronización en curso.";
        if (this.editing() !== null) return editorOpen;
        if (
          action === "removal-arm" &&
          (this.removalConfirm() !== null || this.skillRemovalConfirm() !== null)
        ) {
          return "Ya hay una confirmación de eliminación abierta.";
        }
        return "";
      case "save-checkout":
        if (this.saving()) return "Guardando la configuración…";
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.checkoutDirectoryPickerLoading()) return "Esperando la selección de carpeta…";
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.editing() !== null) return "Cierra el editor para guardar la ruta.";
        return "";
      case "checkout-browse":
        if (this.checkoutDirectoryPickerLoading()) return "Esperando la selección de carpeta…";
        if (this.saving()) return "Guardando la configuración…";
        if (this.busy()) return busy;
        return "";
      case "destination-row":
        if (this.busy()) return busy;
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.isDestinationEditing()) return "Termina o cancela la edición actual.";
        return "";
      case "destination-edit":
        if (this.directoryPickerLoading()) return "Esperando la selección de carpeta…";
        if (this.busy()) return busy;
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.isDestinationEditing()) return "Termina o cancela la edición actual.";
        return "";
      case "destination-use":
        if (this.busy()) return busy;
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.directoryPickerLoading()) return "Esperando la selección de carpeta…";
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        return "";
      case "destination-browse":
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.directoryPickerLoading()) return "Esperando la selección de carpeta…";
        return "";
      case "destination-save":
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.directoryPickerLoading()) return "Esperando la selección de carpeta…";
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.destinationNameInput().trim().length === 0 && this.destinationPathInput().trim().length === 0) {
          return "Escribe un nombre y un directorio absoluto.";
        }
        if (this.destinationNameInput().trim().length === 0) return "Escribe un nombre para el destino.";
        if (this.destinationPathInput().trim().length === 0) return "Escribe un directorio absoluto.";
        return "";
      case "destination-cancel":
        return this.destinationSaving() ? "Guardando destinos de agentes…" : "";
      case "skill-destination-row":
        if (this.busy()) return busy;
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.isSkillDestinationEditing()) return "Termina o cancela la edición actual.";
        return "";
      case "skill-destination-edit":
        if (this.skillDirectoryPickerLoading()) return "Esperando la selección de carpeta…";
        if (this.busy()) return busy;
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.isSkillDestinationEditing()) return "Termina o cancela la edición actual.";
        return "";
      case "skill-destination-browse":
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.skillDirectoryPickerLoading()) return "Esperando la selección de carpeta…";
        return "";
      case "skill-destination-save":
        if (this.skillDestinationSaving()) return "Guardando destinos de skills…";
        if (this.destinationSaving()) return "Guardando destinos de agentes…";
        if (this.skillDirectoryPickerLoading()) return "Esperando la selección de carpeta…";
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.skillDestinationNameInput().trim().length === 0 && this.skillDestinationPathInput().trim().length === 0) {
          return "Escribe un nombre y un directorio absoluto.";
        }
        if (this.skillDestinationNameInput().trim().length === 0) return "Escribe un nombre para el destino.";
        if (this.skillDestinationPathInput().trim().length === 0) return "Escribe un directorio absoluto.";
        return "";
      case "skill-destination-cancel":
        return this.skillDestinationSaving() ? "Guardando destinos de skills…" : "";
      case "editor-action":
        if (this.editSaving()) return "Guardando el agente…";
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        return "";
      case "editor-add-model":
        if (this.editSaving()) return "Guardando el agente…";
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (!this.modelSelectionValid()) {
          return "Elige un modelo válido que no esté ya en la cadena.";
        }
        return "";
      case "editor-permission-add":
        if (this.editSaving()) return "Guardando el agente…";
        if (this.busy()) return busy;
        if (this.startPending()) return starting;
        if (this.activeJob()) return busy;
        if (this.availableKnownPermissionKeys().length === 0) {
          return "No hay más claves de permisos disponibles.";
        }
        return "";
    }
    return "";
  }

  /** Accessible cause for disabled model-chain reorder/remove buttons. */
  modelChainDisabledReason(
    direction: "up" | "down" | "remove",
    index: number,
    entry: string | null,
    lastIndex: number,
  ): string {
    if (direction === "up" && index === 0) return "Ya es el primer modelo.";
    if (direction === "down") {
      if (index === 0 && entry === null) return "El modelo heredado ya es el principal.";
      if (index === lastIndex) return "Ya es el último modelo.";
    }
    return this.disabledReason("editor-action");
  }

  /** Scope refreshed by the manual plans button / automatic view entry.
   *  Sync follows the active tab; Skills follows the Skills resource; other
   *  views keep the explicit all-scope compatibility used by RefreshAll. */
  private activePlanScope(): "all" | "agents" | "skills" {
    if (this.activeView() === "sync") return this.syncTab();
    if (this.activeView() === "skills") return "skills";
    return "all";
  }

  /** Manual plan refresh. Sync/Skills views refresh only their corresponding
   *  resource; direct callers may still request all scopes explicitly. Active
   *  per-plan reads are deduplicated (only idle plans issue a request); an
   *  invalidated plan has its loading marker cleared, so a later refresh
   *  starts a fresh request with a new token and rejects obsolete replies. */
  async refreshPlans(scope?: "all" | "agents" | "skills"): Promise<void> {
    if (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.startPending() ||
      this.activeJob() ||
      this.syncAllActive() ||
      this.reloadRequired() !== null
    ) {
      return;
    }
    const effective = scope ?? this.activePlanScope();
    this.busy.set(true);
    try {
      await this.loadPlans(effective, { onlyIdle: true });
    } finally {
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Automatic read-only plan on entering Sync: only the active tab's
   *  registered destinations are planned; an in-flight read is not
   *  duplicated and failures keep the previous snapshot. */
  private autoLoadSyncPlans(): void {
    if (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.startPending() ||
      this.activeJob() ||
      this.syncAllActive() ||
      this.reloadRequired() !== null
    ) {
      return;
    }
    const scope = this.syncTab();
    const destinations =
      scope === "agents" ? this.destinations() : this.skillDestinations();
    if (destinations.length === 0) return;
    void this.loadPlans(scope, { onlyIdle: true });
  }

  private autoLoadSkillPlans(): void {
    if (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.startPending() ||
      this.activeJob() ||
      this.syncAllActive() ||
      this.reloadRequired() !== null
    ) {
      return;
    }
    if (this.skillDestinations().length === 0) return;
    void this.loadPlans("skills", { onlyIdle: true });
  }

  private autoLoadAgentPlans(): void {
    if (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.startPending() ||
      this.activeJob() ||
      this.syncAllActive() ||
      this.reloadRequired() !== null
    ) {
      return;
    }
    if (this.destinations().length === 0) return;
    void this.loadPlans("agents", { onlyIdle: true });
  }

  private async loadPlans(
    scope: "all" | "agents" | "skills" | "destinations" = "all",
    options: {
      onlyIdle?: boolean;
      requests?: ReadonlyArray<{
        id: string;
        label: string;
        request: OperationRequest;
      }>;
    } = {},
  ): Promise<void> {
    const normalizedScope = scope === "destinations" ? "agents" : scope;
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    const myDest = this.destinationGeneration;
    const myCheckout = this.currentReadyCheckoutPath();
    const allRequests = options.requests ?? this.planRequestsFor(normalizedScope);
    const requests = options.onlyIdle
      ? allRequests.filter(({ id }) => this.plans()[id]?.loading !== true)
      : allRequests;
    if (requests.length === 0) return;
    const hasAgentRequest = requests.some((entry) => entry.request.kind === "sync_agents");
    // A refreshed agent plan is a new version: close previously loaded diffs
    // for the exact refreshed destinations so they reopen on demand.
    if (hasAgentRequest) {
      const refreshed = new Set(
        requests
          .filter((entry) => entry.request.kind === "sync_agents")
          .map((entry) => {
            const request = entry.request;
            return request.kind === "sync_agents"
              ? JSON.stringify([request.destination, request.destination_path])
              : "";
          }),
      );
      this.syncDiffs.update((diffs) => {
        const next: Record<string, SyncDiffState> = {};
        for (const [key, state] of Object.entries(diffs)) {
          const destinationKey = JSON.stringify([
            state.destination,
            state.destination_path,
          ]);
          if (!refreshed.has(destinationKey)) next[key] = state;
        }
        return next;
      });
    }
    await Promise.all(requests.map(async ({ id, request }) => {
      const token = (this.planTokens.get(id) ?? 0) + 1;
      this.planTokens.set(id, token);
      this.plans.update((views) => ({
        ...views,
        [id]: { ...(views[id] ?? { plan: null, error: null, loading: false }), loading: true },
      }));
      const isCurrent = () => {
        if (myGen !== this.generation || myConn !== this.connectionGeneration) return false;
        if (this.planTokens.get(id) !== token) return false;
        return request.kind === "sync_agents"
          ? myDest === this.destinationGeneration
          : true;
      };
      try {
        const plan = await invoke<OperationPlan>("operation_plan", { request });
        if (!isCurrent()) return;
        // Discard a plan produced for another checkout (including a late
        // response racing a settings/checkout change).
        const liveCheckout = this.currentReadyCheckoutPath();
        if (
          (myCheckout !== null && plan.checkout_path !== myCheckout) ||
          (liveCheckout !== null && plan.checkout_path !== liveCheckout)
        ) {
          this.plans.update((views) => ({
            ...views,
            [id]: {
              ...(views[id] ?? { plan: null, error: null, loading: false }),
              error: "El plan recibido no corresponde al repositorio vigente.",
              loading: false,
              checkoutMismatch: true,
            },
          }));
          return;
        }
        // Validate the response belongs to the exact requested destination
        // and is still registered with the same path.
        if (request.kind === "sync_agents") {
          const registered = this.destinationIsRegistered(
            request.destination,
            request.destination_path,
          );
          if (
            plan.kind !== "sync_agents" ||
            plan.destination !== request.destination ||
            !registered
          ) {
            this.plans.update((views) => ({
              ...views,
              [id]: {
                ...(views[id] ?? { plan: null, error: null, loading: false }),
                error: "El plan recibido no corresponde al destino solicitado.",
                loading: false,
                checkoutMismatch: views[id]?.checkoutMismatch === true,
              },
            }));
            return;
          }
        } else if (request.kind === "install_skills") {
          const registered =
            typeof request.destination === "string" &&
            typeof request.destination_path === "string" &&
            this.skillDestinationIsRegistered(
              request.destination,
              request.destination_path,
            );
          const identityMismatch =
            !registered ||
            plan.kind !== "install_skills" ||
            plan.destination !== request.destination ||
            plan.destination_path !== request.destination_path ||
            plan.rows.some(
              (row) =>
                row.destination !== request.destination ||
                row.destination_path !== request.destination_path,
            );
          if (identityMismatch) {
            this.plans.update((views) => ({
              ...views,
              [id]: {
                ...(views[id] ?? { plan: null, error: null, loading: false }),
                error: "El plan recibido no corresponde al destino de skills solicitado.",
                loading: false,
                checkoutMismatch: false,
              },
            }));
            return;
          }
        } else {
          return;
        }
        this.plans.update((views) => ({
          ...views,
          [id]: { plan, error: null, loading: false, checkoutMismatch: false },
        }));
      } catch (e) {
        if (!isCurrent()) return;
        this.plans.update((views) => ({
          ...views,
          [id]: {
            ...(views[id] ?? { plan: null, error: null, loading: false }),
            error: this.toMessage(e),
            loading: false,
            checkoutMismatch: views[id]?.checkoutMismatch === true,
          },
        }));
      }
    }));
    if (
      myGen !== this.generation ||
      myConn !== this.connectionGeneration ||
      (hasAgentRequest && myDest !== this.destinationGeneration)
    ) {
      return;
    }
    if (hasAgentRequest) this.recalculatePostSaveSyncNotice();
  }
  // Settings state.
  readonly settings = signal<SettingsResponse | null>(null);
  readonly settingsError = signal<string | null>(null);
  readonly settingsLoading = signal(false);

  // Agents state.
  readonly agents = signal<AgentSummary[]>([]);
  readonly agentsError = signal<string | null>(null);
  readonly agentsLoading = signal(false);

  // Agents list search and filters. Pure UI state: filters the rendered
  // list only, never mutates `agents()` or triggers IPC.
  readonly agentSearchTerm = signal("");
  readonly agentModelFilter = signal("");
  readonly agentModeFilter = signal("");
  readonly agentSyncFilter = signal("");
  readonly postSaveSyncNotice = signal<PostSaveSyncNotice | null>(null);

  /** True when the search term has non-whitespace content. */
  agentSearchActive(): boolean {
    return this.agentSearchTerm().trim().length > 0;
  }

  agentFiltersActive(): boolean {
    return (
      this.agentSearchActive() ||
      this.agentModelFilter() !== "" ||
      this.agentModeFilter() !== "" ||
      this.agentSyncFilter() !== ""
    );
  }

  agentFallbacks(agent: AgentSummary): string[] {
    return agent.fallback_models ?? [];
  }

  agentFallbacksLabel(agent: AgentSummary): string {
    return this.agentFallbacks(agent).join(" → ");
  }

  /** Spanish display label for the agent mode enum value. */
  agentModeLabel(mode: string): string {
    switch (mode) {
      case "subagent":
        return "subagente";
      case "primary":
        return "principal";
      case "all":
        return "todos";
      default:
        return mode;
    }
  }

  /** Distinct canonical models across the current roster for the model filter. */
  agentModelOptions(): string[] {
    const values = new Set<string>();
    for (const agent of this.agents()) {
      const model = agent.model;
      if (model) values.add(model);
    }
    return [...values].sort((a, b) => a.localeCompare(b));
  }

  /** Shared per-destination plan state builder for the Agents and Skills
   *  catalogs. `rowName` is the exact plan row name (agent filename or skill
   *  name); labels and tone are identical across both resources. */
  private syncItemStateFor(
    rowName: string,
    destinations: DestinationDto[],
    planFor: (destination: DestinationDto) => PlanView | null,
  ): SyncItemState {
    const states: SyncDestinationState[] = destinations.map((destination) => {
      const view = planFor(destination);
      if (view?.error || view?.checkoutMismatch === true) {
        return {
          destination,
          status: "error",
          label: "Error de plan",
          pending: false,
          conflict: false,
          checkoutMismatch: view?.checkoutMismatch === true,
        };
      }
      if (!view?.plan) {
        return {
          destination,
          status: view?.loading ? "loading" : "unplanned",
          label: view?.loading ? "Cargando plan" : "Sin plan",
          pending: false,
          conflict: false,
          checkoutMismatch: false,
        };
      }
      const row = view.plan.rows.find((candidate) => candidate.name === rowName);
      if (!row) {
        return {
          destination,
          status: "absent",
          label: "Sin fila",
          pending: false,
          conflict: false,
          checkoutMismatch: false,
        };
      }
      const { key, pending, conflict } = this.syncStatusFlags(row.status);
      return {
        destination,
        status: key,
        label: this.planStatusLabel(row.status),
        pending,
        conflict,
        checkoutMismatch: false,
      };
    });
    const conflicts = states.filter((state) => state.conflict);
    const errors = states.filter((state) => state.status === "error");
    const pendings = states.filter((state) => state.pending);
    let tone: SyncItemTone = "unplanned";
    let label = "Sin plan";
    if (destinations.length === 0) {
      tone = "unplanned";
      label = "Sin destinos";
    } else if (conflicts.length > 0) {
      tone = "conflict";
      label =
        destinations.length === 1
          ? `Conflicto · ${destinations[0].name}`
          : `Conflicto en ${conflicts.map((state) => state.destination.name).join(", ")}`;
    } else if (errors.length > 0) {
      tone = "unplanned";
      label =
        destinations.length === 1
          ? `${errors[0].label} · ${destinations[0].name}`
          : `Error de plan en ${errors.map((state) => state.destination.name).join(", ")}`;
    } else if (pendings.length > 0) {
      tone = "pending";
      label =
        destinations.length === 1
          ? `${pendings[0].label} · ${destinations[0].name}`
          : `Pendiente en ${pendings.map((state) => state.destination.name).join(", ")}`;
    } else if (states.every((state) => state.status === "up to date")) {
      tone = "synced";
      label =
        destinations.length === 1
          ? `Synced · ${destinations[0].name}`
          : "Synced";
    } else {
      tone = "unplanned";
      label =
        destinations.length === 1
          ? `${states[0].label} · ${destinations[0].name}`
          : "Sin plan";
    }
    return {
      tone,
      label,
      destinations: states,
      conflictCount: conflicts.length,
      pendingCount: pendings.length,
    };
  }

  /** Primary result view for the active Sync tab/destination. */
  activeResultOutcomes(destination: DestinationDto): RowOutcome[] | null {
    if (this.syncTab() === "agents") {
      const result = this.syncResultFor(destination);
      return result ? result.syncOutcomes : null;
    }
    const result = this.skillResultFor(destination);
    return result ? result.outcomes : null;
  }

  activeResultFinish(destination: DestinationDto): JobFinish | null {
    if (this.syncTab() === "agents") {
      return this.syncResultFor(destination)?.syncFinish ?? null;
    }
    return this.skillResultFor(destination)?.finish ?? null;
  }

  activeResultError(destination: DestinationDto): string | null {
    if (this.syncTab() === "agents") {
      return this.syncResultFor(destination)?.syncError ?? null;
    }
    return this.skillResultFor(destination)?.error ?? null;
  }

  activeResultPartial(destination: DestinationDto): boolean {
    const finish = this.activeResultFinish(destination);
    return finish === "cancelled" || finish === "failed";
  }

  /** First skill plan error for the unified Skills empty state. */
  skillPlanErrorMessage(): string | null {
    for (const destination of this.skillDestinations()) {
      const error = this.skillDestinationPlanView(destination)?.error;
      if (error) return error;
    }
    return null;
  }

  /** Normalized status flags shared by the Agents and Skills catalogs. */
  private syncStatusFlags(raw: string): {
    key: string;
    pending: boolean;
    conflict: boolean;
  } {
    const key = (raw ?? "").trim().toLowerCase();
    const conflict = key === "conflict";
    const pending = [
      "not installed",
      "install",
      "adopt",
      "update available",
      "update",
      "remove",
      "preserve modified",
      "ghost",
      "unowned",
    ].includes(key);
    return { key, pending, conflict };
  }

  agentSyncStateForName(name: string): SyncItemState {
    return this.syncItemStateFor(
      `${name}.md`,
      this.destinations(),
      (destination) => this.destinationPlanView(destination),
    );
  }

  agentSyncState(agent: AgentSummary): SyncItemState {
    return this.agentSyncStateForName(agent.name);
  }

  agentSyncLabel(agent: AgentSummary): string {
    return this.agentSyncState(agent).label;
  }

  agentSyncTitle(agent: AgentSummary): string {
    const state = this.agentSyncState(agent);
    if (state.destinations.length === 0) return "Sin destinos configurados";
    return state.destinations
      .map((entry) => `${entry.destination.name}: ${entry.label}`)
      .join(" · ");
  }

  /** Unified Skills catalog: names derived from the per-destination skill
   *  plans, sorted once and displayed with the same state vocabulary as
   *  Agents. */
  skillCatalogNames(): string[] {
    const names = new Set<string>();
    for (const destination of this.skillDestinations()) {
      const plan = this.skillDestinationPlanView(destination)?.plan;
      for (const row of plan?.rows ?? []) names.add(row.name);
    }
    return [...names].sort((left, right) => left.localeCompare(right));
  }

  skillSyncStateForName(name: string): SyncItemState {
    return this.syncItemStateFor(
      name,
      this.skillDestinations(),
      (destination) => this.skillDestinationPlanView(destination),
    );
  }

  skillSyncTitle(name: string): string {
    const state = this.skillSyncStateForName(name);
    if (state.destinations.length === 0) return "Sin destinos configurados";
    return state.destinations
      .map((entry) => `${entry.destination.name}: ${entry.label}`)
      .join(" · ");
  }

  private agentMatchesSyncFilter(agent: AgentSummary, filter: string): boolean {
    const state = this.agentSyncState(agent);
    switch (filter) {
      case "pending":
        return state.pendingCount > 0;
      case "conflict":
        return state.conflictCount > 0;
      case "synced":
        return state.tone === "synced";
      case "unplanned":
        return state.tone === "unplanned";
      default:
        return true;
    }
  }

  /** Agents visible under the current search and filters. Search matches
   *  case-insensitively against name, description, model, fallbacks and mode. */
  filteredAgents(): AgentSummary[] {
    const term = this.agentSearchTerm().trim().toLowerCase();
    const model = this.agentModelFilter();
    const mode = this.agentModeFilter();
    const syncFilter = this.agentSyncFilter();
    return this.agents().filter((agent) => {
      if (model) {
        const canonical = agent.model ?? null;
        if (model === "__none__") {
          if (canonical !== null) return false;
        } else if (canonical !== model) {
          return false;
        }
      }
      if (mode && agent.mode !== mode) return false;
      if (syncFilter && !this.agentMatchesSyncFilter(agent, syncFilter)) return false;
      if (term.length === 0) return true;
      const fields = [
        agent.name,
        agent.description,
        agent.model ?? "",
        agent.mode,
        ...this.agentFallbacks(agent),
      ];
      return fields.some((field) => field.toLowerCase().includes(term));
    });
  }

  /** Result count shown beside the search input. */
  agentSearchCountLabel(): string {
    const shown = this.filteredAgents().length;
    const total = this.agents().length;
    const noun = total === 1 ? "agente" : "agentes";
    if (!this.agentFiltersActive()) {
      return `${total} ${noun}`;
    }
    return `${shown} de ${total} ${noun}`;
  }

  // Settings mutation. `checkoutPath` seeds once from the first
  // Ready/Stale and refreshes never overwrite it while the user
  // has it open. `saving` is a UX signal; `saveError` carries
  // the backend's literal error text (same as the TUI).
  readonly checkoutPath = signal<string>("");
  readonly saving = signal(false);
  readonly saveError = signal<string | null>(null);

  // Editor state. The editor is **inline-per-agent** rather
  // than a single dedicated page: each `AgentSummary` row has
  // its own "Edit" button. While the editor is open it owns
  // the row; the rest of the list stays read-only. The
  // `editing` / `editDraft` / `editContext` / `editOriginal`
  // signals are **independent** of the agents list membership
  // so a refresh that removes the row from `agents()` does
  // not hide the editor — the P1 fix hoists the editor
  // rendering outside the agents/error/list membership gate.
  readonly editing = signal<string | null>(null);
  readonly editDraft = signal<AgentEditDto | null>(null);
  readonly editContext = signal<AgentEditContext | null>(null);
  readonly newAgentName = signal("new-agent");
  readonly editActionConfirm = signal<{ key: string; message: string; draft: AgentEditDto } | null>(null);
  readonly editLoading = signal(false);
  readonly editSaving = signal(false);
  readonly editError = signal<string | null>(null);
  /** Snapshot of the original draft (taken when the editor
   *  opens) so `isEditDirty` can compare field-by-field.
   *  Strings/nulls only — no closures, so it survives
   *  signal re-evaluation cleanly. */
  readonly editOriginal = signal<AgentEditDto | null>(null);

  /** Editor <dialog> reference. The template uses a single
   *  `<dialog #editorDialog>` that lives OUTSIDE the per-view
   *  blocks and OUTSIDE `.workspace-content` (see the static-
   *  template test in `app-component.test.mjs`). The component
   *  imperatively calls `showModal()` / `close()` via the
   *  ElementRef inside an `afterRenderEffect` that re-reads
   *  `editing()` / `editDraft()` and the dialog signal — so
   *  the dialog opens the moment a draft is loaded and closes
   *  the moment the editor is closed. The effect runs after
   *  Angular has flushed the rendered DOM, so the dialog
   *  element is guaranteed to exist when the callback fires.
   *  The body is idempotent and tracks the DOM's true
   *  `open` state (`editorDialogNativeOpen`) so `showModal()`
   *  is never called twice and `close()` is never called on
   *  an already-closed dialog — `showModal` throws when the
   *  dialog is already open in some browsers. */
  private editorDialog = viewChild<ElementRef<HTMLDialogElement>>("editorDialog");

  /** Browser focus on `close()` is not guaranteed to
   *  return to the opener (WebKit / Chromium behaviour
   *  varies when the opener element is hidden by a
   *  re-render). The component captures the trigger
   *  button synchronously on the click that opened the
   *  editor and re-focuses it on close so the keyboard
   *  flow stays inside the agents list. The field is
   *  cleared on close so a stale opener does not get
   *  re-focused after a navigation. No `document.activeElement`
   *  fallback: tests run without a DOM and the
   *  capture-currentTarget path is the deterministic
   *  contract. */
  private editorOpener: HTMLElement | null = null;

  /** Refreshed from native `open` on every sync; never use a stale cached
   *  value to decide whether showModal/close is needed. */
  private editorDialogNativeOpen = false;
  /** Blur only after showModal succeeds, never merely because a draft exists. */
  readonly editorModalOpen = signal(false);

  /** Reactive sync between the `editing()` /
   *  `editDraft()` signals and the editor <dialog>'s
   *  `showModal()` / `close()` state. The effect runs
   *  in Angular's `afterRenderEffect` (browser-only),
   *  re-runs whenever ANY of the three signals it
   *  reads (`editing()`, `editDraft()`, the dialog
   * viewChild) change, AND only after Angular has
   * flushed the rendered DOM — so the dialog element
   * is guaranteed to exist when the callback fires.
   * The previous design polled via
   * `ngAfterViewChecked`, which is a manual approach
   * that does NOT respond to Angular 22's signal-driven
   * render scheduling (a change to `editing()`/`editDraft()`
   * would only surface on the next tick of the
   * `Checked` hook, not on the signal-driven render
   * the template consumes). The signal query is the
   * strict Angular 22 pattern. The body is idempotent
   * and tracks the DOM's true open state — a stale
   * `editorDialogNativeOpen` cannot trigger duplicate
   * `showModal()` calls. Exceptions from `showModal`
   * / `close()` are logged via `editError` so the user
   * can see why the dialog did not open, and the
   * `editorDialogNativeOpen` flag is NOT flipped on
   * failure so the next sync re-tries. */
  private readonly _editorDialogSyncEffect = afterRenderEffect(() => {
    this.syncEditorDialog();
  });

  /** Editor model-search term. PURE UI state — typing
   *  here MUST NOT mutate the draft. The select's
   *  visible option list is filtered by this term; the
   *  draft `model` is only written when the user picks
   *  an option from the filtered list (or types into
   *  the Custom input). The contract is asserted by
   *  the `modelSearch-does-not-mutate-draft` test. */
  readonly modelSearchTerm = signal("");

  /** Local copy of the "Custom…" model input. Pure UI state until
   *  the user adds it to the ordered model chain. */
  readonly modelCustomInput = signal("");
  /** Selected base, variant, or sentinel in the single add-model
   *  picker. Adding never mutates the draft until the user clicks
   *  Add model. */
  readonly modelSelection = signal("");

  /** Search term for the Discover models view. Pure UI state. */
  readonly discoverySearchTerm = signal("");
  /** Per-base variant choice in the Discover models view. Keys are base
   *  selectors; absent means the base/default selector. */
  readonly discoveryVariantChoice = signal<Record<string, string>>({});

  // Serialization flag for every public action (refresh + save).
  // Public so the template can bind `[disabled]` directly. The
  // flag prevents overlap of public actions while one is in
  // flight; it is not a global consistency guarantee against
  // external writers. `loadSettings` / `loadAgents` are private
  // and bypass it.
  readonly busy = signal(false);

  /** True once the draft buffer has been seeded or the user typed. */
  private draftSeeded = false;

  // ===========================================================================
  // D3 long-job state
  //
  // The `currentView` signal is the single source of truth
  // for the right-hand progress / report panel. The reducer
  // (`applyCurrentView`) is the only writer; it ignores
  // snapshots whose `seq` is older than the last observed
  // `seq` so a stale event cannot overwrite a newer
  // terminal.
  //
  // The `job` signal is a typed view of `currentView().job`
  // so the template can read it without dereferencing
  // `currentView()?.job` on every render.
  // ===========================================================================

  /** Latest `CurrentView` the registry has pushed. The
   *  `BigInt` `lastSeq` is the wire-level uniqueness
   *  guarantee; the reducer compares incoming `seq` against
   *  this value and discards stale snapshots. */
  readonly currentView = signal<CurrentView | null>(null);

  /** True once the `agenthd-operation` listener has been
   *  registered. While `false` the `applyCurrentView`
   *  reducer treats any incoming event as a no-op (the
   *  listener is not the wire source of truth — `current`
   *  is). After a failed `subscribe`, mutations are
   *  disabled (the `gate` flag below) until the user
   *  hits Retry. */
  readonly subscribed = signal(false);

  /** True while the user can mutate state. The flag is
   *  `false` until BOTH the listener is registered AND
   *  the first `op_current` has seeded the reducer; it
   *  flips to `true` only when `subscribe` resolves
   *  successfully (the listener is the wire source of
   *  truth; without it the reducer cannot keep visible
   *  state in sync). It flips back to `false` when
   *  `subscribe` or the initial `current` call fails,
   *  and the only way to re-enable it is the
   *  `retryConnection` action. A window without a
   *  working listener would silently desync from the
   *  registry; the only safe posture is fail-closed
   *  until the wire is up. */
  readonly mutationsEnabled = signal(false);

  /** Connection error for the listener. Surfaced in the
   *  contextual alert; the user can hit Retry to re-register. */
  readonly connectionError = signal<string | null>(null);

  /** True only when the operation stream is open AND the
   *  reducer has resynced `op_current` on that stream. Browser
   *  SSE disconnects close this immediately; mutations reopen
   *  only after reconnection + resync. */
  readonly streamHealthy = signal(false);

  /** Non-null when the loopback web server restarted as a new
   *  instance. Remote actions stay blocked (drafts are kept)
   *  until the user explicitly reloads the page. */
  readonly reloadRequired = signal<string | null>(null);

  /** Invalidates in-flight reconnect resyncs on every stream
   *  transition. */
  private streamEpoch = 0;

  /** Last observed `seq` as a BigInt. The reducer compares
   *  incoming snapshots against this value and discards
   *  stale ones. `null` until the very first event lands
   *  (the very first `current` call also goes through the
   *  reducer, so the field is `null` only on a freshly-
   *  booted backend that has not yet pushed a snapshot). */
  private lastSeq: bigint | null = null;

  /** Generation counter used by `OnDestroy` to identify
   *  late listener resolutions. When the component
   *  destroys, the counter is bumped and any pending
   *  `listen()` promise that resolves after destruction
   *  sees a stale generation and unsubscribes immediately.
   *  Prevents the "listener stays alive after
   *  destruction" leak. */
  private generation = 0;

  /** Per-connection generation counter, incremented on
   *  every fresh `subscribe()` call (initial bootstrap
   *  AND each `retryConnection`). The listener's event
   *  handler captures this value at listen-time; a
   *  stale captured value means the listener was
   *  orphaned (e.g. the user hit Retry and the new
   *  listener replaced it) and the event should be
   *  dropped. Distinct from `generation` above, which
   *  only changes on destroy. */
  private connectionGeneration = 0;
  private recoveryPending = 0;
  private recoveryWasReady = false;

  /** The unlisten handle returned by `listen()`. The
   *  component calls it from `OnDestroy` (and from the
   *  late-cleanup path) so the listener never outlives
   *  the component. */
  private currentUnlisten: UnlistenFn | null = null;

  /** True while a long job is in flight, derived from
   *  the latest `currentView().job.phase`. The cancel
   *  button is only enabled while this is `true`. The
   *  value is recomputed by the reducer on every
   *  accepted snapshot — there is NO separate
   *  `jobPending` signal that lives between the
   *  `op_start` resolve and the first event landing;
   *  the reducer's view of `currentView` IS the
   *  authoritative state from the moment `op_start`
   *  resolves. */
  activeJob(): boolean {
    return this.currentView()?.job?.phase === "running";
  }

  /** Job id of the currently-running or just-finished
   *  job, derived from `currentView().job.id`. Used by
   *  the cancel button and the ambiguous-start /
   *  cancel reconcile path. */
  activeJobId(): string | null {
    return this.currentView()?.job?.id ?? null;
  }

  /** Inline two-step confirmation for the dirty-draft
   *  guard. When `native confirm()` is unavailable (e.g.
   *  in a `node --test` harness without a DOM), the
   *  fallback is a two-button "are you sure?" arm: the
   *  user must click the same Discard button twice. The
   *  flag clears after a 5-second window so a stray
   *  click does not get stuck. The Discard confirmation
   *  is INDEPENDENT from the Sync / Skills / Tool
   *  confirmations below — each action captures its
   *  own immutable request so a stale click on
   *  another button cannot accidentally confirm a
   *  different action. */
  readonly dirtyConfirmArmed = signal(false);
  private dirtyConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  /** Separate timer for the action-specific
   *  confirmations (Sync / Skills / Tool). The
   *  previous design shared the Discard timer with
   *  the action confirmations, which meant a
   *  straddle — a Discard click could disarm an
   *  action confirmation mid-arm, or vice-versa,
   *  and the tests could not assert independent
   *  lifetime. Each timer owns one flag group. */
  private actionConfirmTimer: ReturnType<typeof setTimeout> | null = null;

  /** Action-specific inline confirmations. The previous
   *  design re-used `dirtyConfirmArmed` for the Install
   *  Tool button; that was a cross-action bug — a
   *  single shared flag meant a stray click on Discard
   *  could accidentally confirm an install. Each action
   *  now owns its own flag AND its own captured
   *  request (kind + target / id). The arm only
   *  matches if the second click carries the SAME
   *  captured request: any other action in between
   *  disarms the prior arm. The 5-second timer is
   *  shared across all confirmations for consistency
   *  with the Discard flow. */
  readonly syncConfirmArmed = signal<SyncDestinationSelection | null>(null);
    readonly toolConfirmArmed = signal<string | null>(null);
  /** Explicit overwrite confirmation, separate from the normal Sync
   *  arm so Sync keeps its existing flow with no extra steps. */
  readonly overwriteConfirm = signal<OverwriteConfirmation | null>(null);
  /** Explicit removal list confirmation bound to exact evidence. */
  readonly removalConfirm = signal<RemovalConfirmation | null>(null);
  /** Queue state visible only on the tab/resource that owns the run. */
  activeSyncQueue(): SyncQueueState | null {
    const queue = this.syncQueue();
    return queue && queue.resource === this.syncTab() ? queue : null;
  }

  /** Retained Sync/resolve/removal results keyed by exact destination name+path. */
  readonly syncResults = signal<Record<string, SyncFlowResult>>({});
  /** Retained Skills install results keyed by exact destination name+path. */
  readonly skillResults = signal<Record<string, SkillFlowResult>>({});
  /** Explicit skill removal confirmation bound to exact evidence. */
  readonly skillRemovalConfirm = signal<SkillRemovalConfirmation | null>(null);
  /** On-demand read-only diffs keyed by destination + path + filename. */
  readonly syncDiffs = signal<Record<string, SyncDiffState>>({});
  /** Sequential "Sincronizar todo" state; one long job at a time. */
  readonly syncAllActive = signal(false);
  readonly syncQueue = signal<SyncQueueState | null>(null);
  private syncQueueAttempt: QueuedSyncAttempt | null = null;
  private syncQueueRun = 0;

  /** True while an `op_start` call is in flight. The
   *  flag flips to `true` BEFORE the `invoke()` so a
   *  second mutation (refresh / sync / etc.) cannot
   *  slip in between the resolve and the first event;
   *  it clears once `applyCurrentView` accepts the
   *  initial view OR the `invoke` itself rejects.
   *  Distinct from `busy`: the cancel / status panel
   *  needs to keep working while a start is in flight
   *  (a delayed `op_start` reply must NOT block the
   *  user from hitting Refresh status or Cancel after
   *  the running event has landed). One consistent
   *  representation: a public `signal` the template
   *  reads via `startPending()` and the in-method
   *  guards read via `startPending()` too. The
   *  previous design had BOTH a private field AND a
   *  method with the same name, which the harness's
   *  transpile step rejected as ambiguous. */
  readonly startPending = signal(false);

  /** Cancel / status inflight flags. Each guards ONE
   *  wire call so the two flows cannot overlap
   *  themselves, but neither blocks the other AND
   *  neither blocks short mutations / the start /
   *  the listener. The flags are intentionally NOT
   *  gated on `busy()` so a Refresh status issued
   *  between the `op_start` invoke and its reply
   *  reaches the registry; the user can recover
   *  from a delayed start by hitting Cancel /
   *  Refresh status as soon as the running event
   *  lands (or even before, if they want to see
   *  the registry's latest snapshot). */
  readonly cancelInflight = signal(false);
  readonly statusInflight = signal(false);

  /** Operation error stream. Cancel / Refresh status
   *  / start action failures route here so they surface
   *  in the contextual alert rather than on the editor's
   *  error (cancel / status are registry-global actions,
   *  not editor-scoped). */
  readonly jobError = signal<string | null>(null);

  /** Backend-driven tool catalog. The backend resolves the
   *  catalog from `agenthd::tools::DEFAULT_CATALOG` plus
   *  the per-entry `tool_status`; the frontend does not
   *  maintain a parallel list. Empty until the first
   * `tool_catalog_status` resolve lands; each row is
   *  disabled while the list is empty. On a
   * `tool_catalog_status` failure the previous rows
   *  are kept AND `toolCatalogError` surfaces the
   *  backend's literal text; the table keeps the
   *  stale list rather than rendering a fake "not
   *  installed" state. */
  readonly toolCatalog = signal<ToolStatusRow[]>([]);
  readonly toolCatalogError = signal<string | null>(null);

  /** Backend-driven known permission keys. Empty until
   *  the first `permission_keys` resolve lands; the
   *  editor's known-key dropdown is empty until this
   *  is populated. The frontend never maintains a
   *  parallel list. On a `permission_keys` failure
   *  the previous list is kept AND
   *  `knownPermissionKeysError` surfaces the
   *  backend's literal text so custom-permission
   *  editing remains safe against the existing
   *  vocabulary. */
  readonly knownPermissionKeys = signal<string[]>([]);
  readonly knownPermissionKeysError = signal<string | null>(null);

  /** Discovered models list (advisory only; never overwrites
   *  the editor's typed `model`). */
  readonly discoveredModels = signal<string[]>([]);
  readonly discoveryError = signal<string | null>(null);

  ngOnInit(): void {
    // The editor dialog is synced by an
    // `afterRenderEffect` registered at construction
    // time (see the field initialiser block below).
    // The effect re-reads `editing()` / `editDraft()`
    // AND the dialog `viewChild` signal so the dialog
    // opens the moment a draft is loaded AND closes
    // the moment the editor is closed — regardless of
    // which Angular render cycle owned the change.
    void this.bootstrap();
  }

  ngOnDestroy(): void {
    this.editorModalOpen.set(false);
    // Bump the generation so any pending `listen()`
    // resolution sees a stale generation and unsubscribes
    // immediately. The current `currentUnlisten` is
    // called too so the listener never outlives the
    // component. The terminal-drain timer is cancelled
    // so a scheduled drain cannot fire against a
    // destroyed component.
    this.generation += 1;
    if (this.currentUnlisten) {
      try {
        this.currentUnlisten();
      } catch {
        // The Tauri runtime might already have torn down
        // the listener; ignore.
      }
      this.currentUnlisten = null;
    }
    if (this.dirtyConfirmTimer !== null) {
      clearTimeout(this.dirtyConfirmTimer);
      this.dirtyConfirmTimer = null;
    }
    if (this.actionConfirmTimer !== null) {
      clearTimeout(this.actionConfirmTimer);
      this.actionConfirmTimer = null;
    }
    if (this.terminalRefreshTimer !== null) {
      clearTimeout(this.terminalRefreshTimer);
      this.terminalRefreshTimer = null;
    }
    this.pendingTerminalIds.clear();
    this.abortSyncQueue();
    this.disarmAllActionConfirms();
  }

  /** Stop the sequential runner after destroy / retry / disconnect or job
   *  substitution: settle the pending attempt, release the queue state and
   *  invalidate the old runner token so no next destination can start. */
  private abortSyncQueue(
    finish: "failed" | "cancelled" = "cancelled",
    error: string | null = null,
  ): void {
    this.syncQueueRun += 1;
    const attempt = this.syncQueueAttempt;
    this.syncQueueAttempt = null;
    if (attempt && !attempt.settled) {
      attempt.settled = true;
      attempt.resolve({ kind: "aborted", finish, error });
    }
    if (this.syncAllActive()) {
      this.syncAllActive.set(false);
    }
    this.syncQueue.update((queue) =>
      queue && queue.finish === "running"
        ? { ...queue, finish, current: null, error }
        : queue,
    );
  }

  // ===========================================================================
  // Bootstrap: subscribe BEFORE the first `current` call.
  //
  // The contract from the directive is "LISTENER-before-
  // current/bootstrap/start". The race we are closing: an
  // event that fires between `current` and `listen` would
  // be lost (the reducer cannot observe an event whose
  // listener is not yet registered). The new bootstrap
  // registers the listener FIRST so any event that fires
  // during the initial `current` call is captured; the
  // first `current` resolution then catches up via the
  // registry's retained latest snapshot. From then on
  // every incoming event has a strictly-greater `seq`
  // and the reducer applies it. Mutations are disabled
  // until BOTH the listener is registered AND the first
  // `current` has resolved — a window without a working
  // listener would silently desync from the registry, so
  // the only safe posture is fail-closed.
  // ===========================================================================

  private async bootstrap(): Promise<void> {
    // Capture the generation BEFORE any await so the
    // post-await guard compares a frozen snapshot
    // against the live counter (the previous code
    // compared `this.generation !== this.generation`
    // — a tautology that always evaluated to `false`
    // and short-circuited the bootstrap to the
    // `ReadyTrue` path even when `subscribe()` had
    // rejected). A destroy / Retry that bumps
    // `generation` invalidates this snapshot.
    const myGen = this.generation;

    // 1) Register the listener FIRST. The reducer's
    // first event (whatever `seq` it lands on) seeds
    // `lastSeq`. Mutations are NOT enabled yet — the
    // user must not fire-and-forget a `startOperation`
    // before the first `current` has had a chance to
    // seed the reducer. `subscribe()` is responsible
    // for failing closed (calls
    // `handleConnectionFailure`, never flips
    // `subscribed` / `mutationsEnabled` on its error
    // arm).
    await this.subscribe();
    if (myGen !== this.generation) return;
    if (!this.subscribed()) {
      // `subscribe()` rejected AND `handleConnectionFailure`
      // already disabled mutations. The bootstrap
      // stops here; the user must hit Retry to
      // recover. Returning without flipping
      // `mutationsEnabled` to `true` is the
      // fail-closed posture.
      return;
    }
    const myConn = this.connectionGeneration;
    const myStream = this.streamEpoch;

    // 2) Issue `op_current`. The reducer accepts the
    // returned view as the first wire observation; the
    // listener is the second wire observation. Either
    // path can win the race; both go through the same
    // monotonic `seq` comparison.
    let currentResult: "accepted" | "stale" | "invalid" | "suppressed";
    try {
      const view = await invoke<CurrentView>("op_current");
      if (myGen !== this.generation) return;
      if (myStream !== this.streamEpoch) return;
      currentResult = this.applyCurrentView(view, myGen, myConn);
    } catch (e) {
      if (myGen !== this.generation) return;
      if (isWebInstanceChangedError(e)) {
        this.markReloadRequired(this.toMessage(e));
        return;
      }
      this.handleConnectionFailure(this.toMessage(e));
      return;
    }

    // 3) Re-enable mutations only after BOTH
    // subscriptions are healthy AND the initial
    // `op_current` reply was at least a valid
    // wire observation. The `applyCurrentView`
    // outcome is the single source of truth:
    //
    // - `accepted`: a strictly-newer `seq` was
    //   applied; the visible state is in sync.
    // - `stale`: a non-strictly-greater `seq`
    //   (e.g. the listener already pushed the
    //   same snapshot the registry retains);
    //   the visible state is still in sync
    //   through the listener.
    // - `invalid`: the wire reply was malformed;
    //   `handleConnectionFailure` has already
    //   flipped mutations off. Do NOT
    //   unconditionally re-enable.
    // - `suppressed`: a Retry / destroy raced
    //   the call. Stop the bootstrap; the next
    //   call (Retry or fresh bootstrap) owns
    //   this connection.
    //
    // The previous design enabled mutations
    // UNCONDITIONALLY here — that was the bug:
    // a malformed `op_current` would still
    // flip `mutationsEnabled` to `true` and
    // let the user fire-and-forget against a
    // wire that had just failed.
    if (myGen !== this.generation) return;
    if (myStream !== this.streamEpoch) return;
    if (currentResult === "invalid" || currentResult === "suppressed") {
      return;
    }

    this.streamHealthy.set(true);
    this.mutationsEnabled.set(true);

    // 4) Refresh the read-only panels under a single
    // busy window. The refresh is the same as the
    // D1 slice's `refreshAll`; the new wiring just
    // runs it from the bootstrap path so a freshly-
    // booted window does not need a separate
    // "Refresh both" click. Metadata (tool catalog +
    // permission keys) is awaited in the SAME cycle
    // so the picker / dropdown never render with the
    // previous process's stale rows.
    await this.refreshAll();
    if (myGen !== this.generation) return;

    // 5) Drain any terminal-side refresh markers
    // that the bootstrap's own wire observations
    // might have parked (a starting job that already
    // finished between the `op_current` call and the
    // `refreshAll` resolution — rare but possible on
    // a long-lived registry that retained a snapshot
    // from an earlier session). Drain once now so
    // the post-bootstrap metadata is fresh.
    this.drainTerminalRefresh();
  }

  /** Register the `agenthd-operation` listener. The
   *  reducer (`applyCurrentView`) is the only writer of
   *  the right-hand panel. The listener is set up with
   *  a generation guard so a late resolution after
   *  destroy unsubscribes immediately, AND a per-
   *  connection generation guard so a stale event from
   *  an orphaned listener (replaced by Retry) is
   *  dropped without touching state. The connection
   *  generation is bumped on every fresh subscribe
   *  call. The promise rejects if `listen()` itself
   *  rejects — the caller (`bootstrap` /
   *  `retryConnection`) gates its success path on the
   *  `subscribed()` signal, never on this promise's
   *  resolution, so a failing `listen()` does not
   *  silently flip `mutationsEnabled` to `true`. */
  private async subscribe(): Promise<void> {
    const myGen = this.generation;
    // Bump the connection generation BEFORE the
    // `listen()` call so a previous listener's events
    // are dropped as soon as the new subscribe begins.
    // `subscribe()` is the SINGLE place that bumps
    // the value (the previous design also bumped it
    // in `retryConnection`, which double-counted).
    this.connectionGeneration += 1;
    this.recoveryPending = 0;
    this.recoveryWasReady = false;
    const myConn = this.connectionGeneration;
    try {
      const unlisten = await listen<CurrentView>(
        "agenthd-operation",
        (event) => {
          if (myGen !== this.generation) {
            // The component has been destroyed since
            // this event was queued; the unlisten handle
            // is the cleanup path. Drop the event
            // without touching state.
            return;
          }
          if (myConn !== this.connectionGeneration) {
            // The listener was orphaned (a newer
            // subscribe ran while this one was
            // registering). Drop the event without
            // touching state.
            return;
          }
          this.applyCurrentView(event.payload, myGen, myConn);
        },
        {
          onDisconnected: () => {
            this.handleStreamDisconnected(myGen, myConn);
          },
          onReconnected: () => {
            if (myGen !== this.generation) return;
            if (myConn !== this.connectionGeneration) return;
            void this.resyncStream(myGen, myConn);
          },
          onInstanceChanged: (message) => {
            if (myGen !== this.generation) return;
            if (myConn !== this.connectionGeneration) return;
            this.markReloadRequired(message);
          },
        },
      );
      if (myGen !== this.generation) {
        // The component was destroyed while the
        // listener was being registered; unsubscribe
        // immediately so the listener does not outlive
        // the component.
        try {
          unlisten();
        } catch {
          // The Tauri runtime might already have torn
          // down the listener; ignore.
        }
        return;
      }
      if (myConn !== this.connectionGeneration) {
        // A newer subscribe ran while this one was
        // registering; the older listener is orphaned.
        // Unsubscribe so it does not outlive the
        // current connection generation.
        try {
          unlisten();
        } catch {
          // ignore
        }
        return;
      }
      this.currentUnlisten = unlisten;
      this.streamEpoch += 1;
      this.streamHealthy.set(false);
      this.subscribed.set(true);
      this.connectionError.set(null);
    } catch (e) {
      if (myGen !== this.generation) return;
      if (isWebInstanceChangedError(e)) {
        this.markReloadRequired(this.toMessage(e));
        return;
      }
      // `listen()` itself rejected. Surface the error
      // and fail closed: do NOT flip `subscribed` or
      // `mutationsEnabled` to true. The caller sees
      // `subscribed() === false` and stops the
      // bootstrap / retry flow.
      this.handleConnectionFailure(this.toMessage(e));
    }
  }

  /** Browser SSE stream disconnected after being operational.
   *  Close the mutation gate immediately; resyncStream reopens it
   *  only after the stream reconnects and op_current reconciles. */
  private handleStreamDisconnected(myGen: number, myConn: number): void {
    if (myGen !== this.generation) return;
    if (myConn !== this.connectionGeneration) return;
    if (this.reloadRequired() !== null) return;
    this.streamEpoch += 1;
    this.streamHealthy.set(false);
    this.subscribed.set(false);
    this.mutationsEnabled.set(false);
    this.connectionError.set("event stream disconnected; reconnecting");
    this.abortSyncQueue(
      "cancelled",
      "Conexión interrumpida; la sincronización en cola se detuvo.",
    );
  }

  /** Reconcile a reopened SSE stream before reopening mutations. */
  private async resyncStream(myGen: number, myConn: number): Promise<void> {
    if (myGen !== this.generation) return;
    if (myConn !== this.connectionGeneration) return;
    if (this.reloadRequired() !== null) return;
    this.streamHealthy.set(false);
    this.subscribed.set(false);
    const myStream = ++this.streamEpoch;
    try {
      const view = await invoke<CurrentView>("op_current");
      if (myGen !== this.generation) return;
      if (myConn !== this.connectionGeneration) return;
      if (myStream !== this.streamEpoch) return;
      const result = this.applyCurrentView(view, myGen, myConn);
      if (myGen !== this.generation) return;
      if (myConn !== this.connectionGeneration) return;
      if (myStream !== this.streamEpoch) return;
      if (this.reloadRequired() !== null) return;
      if (result === "invalid" || result === "suppressed") return;
      this.streamHealthy.set(true);
      this.subscribed.set(true);
      this.connectionError.set(null);
      this.mutationsEnabled.set(true);
      // A terminal can land while the stream is disconnected;
      // updateDiscoveredModels parks its marker without
      // scheduling because mutations were closed. Consume it
      // once on reconnect, mirroring Retry's post-recovery drain.
      await this.drainTerminalRefresh();
    } catch (e) {
      if (myGen !== this.generation) return;
      if (myConn !== this.connectionGeneration) return;
      if (myStream !== this.streamEpoch) return;
      if (isWebInstanceChangedError(e)) {
        this.markReloadRequired(this.toMessage(e));
        return;
      }
      this.handleConnectionFailure(this.toMessage(e));
    }
  }

  /** Web server process changed (seq/job ids restarted). Keep the
   *  visible draft, but block every remote action until reload. */
  private markReloadRequired(message: string): void {
    if (this.reloadRequired() !== null) return;
    this.reloadRequired.set(message);
    this.streamEpoch += 1;
    this.streamHealthy.set(false);
    this.subscribed.set(false);
    this.mutationsEnabled.set(false);
    this.connectionError.set(message);
    this.startPending.set(false);
    this.cancelInflight.set(false);
    this.statusInflight.set(false);
    this.abortSyncQueue();
    if (this.currentUnlisten) {
      try {
        this.currentUnlisten();
      } catch {
        // The stream may already be closed.
      }
      this.currentUnlisten = null;
    }
  }

  /** User-initiated Retry hook. Re-issues both
   *  `subscribe` and `op_current`. While a Retry is
   *  in flight the existing busy window stays open so
   *  a second click cannot race it. The Retry
   *  captures the post-bump `connectionGeneration`
   *  and threads it through `subscribe()` +
   *  `op_current` + `applyCurrentView` so a stale
   *  reply from the previous connection can never
   *  overwrite the new connection's state. */
  async retryConnection(): Promise<void> {
    if (this.reloadRequired() !== null) return;
    if (this.busy()) return;
    this.busy.set(true);
    try {
      // Drop the current unlisten (if any) so the
      // retry can register a fresh one.
      if (this.currentUnlisten) {
        try {
          this.currentUnlisten();
        } catch {
          // ignore
        }
        this.currentUnlisten = null;
      }
      // New-connection boundary: reset old
      // in-flight flags ONCE. A previous
      // request's caller (startRequest /
      // cancelActiveJob / refreshJobStatus)
      // captured the old (gen, conn); when
      // its reply settles, the suppressed
      // path does nothing (including no
      // flag cleanup), so a stale request
      // cannot hold up the new flow. The
      // flag reset here is the only place
      // that touches the old request's
      // bookkeeping.
      this.startPending.set(false);
      this.cancelInflight.set(false);
      this.statusInflight.set(false);
      this.abortSyncQueue();
      this.subscribed.set(false);
      this.streamHealthy.set(false);
      this.mutationsEnabled.set(false);
      const myGen = this.generation;
      // Subscribe FIRST (it owns the
      // `connectionGeneration` bump — see the comment
      // in `subscribe`). The captured `myConn` is
      // read AFTER the subscribe succeeds so a
      // subscribe-time bump cannot be missed.
      await this.subscribe();
      if (myGen !== this.generation) return;
      if (!this.subscribed()) {
        // `subscribe()` rejected. Stop the retry
        // flow; mutations stay disabled until the
        // next Retry succeeds.
        return;
      }
      const myConn = this.connectionGeneration;
      const myStream = this.streamEpoch;
      let currentResult: "accepted" | "stale" | "invalid" | "suppressed";
      try {
        const view = await invoke<CurrentView>("op_current");
        if (myGen !== this.generation) return;
        if (myStream !== this.streamEpoch) return;
        currentResult = this.applyCurrentView(view, myGen, myConn);
      } catch (e) {
        if (myGen !== this.generation) return;
        if (isWebInstanceChangedError(e)) {
          this.markReloadRequired(this.toMessage(e));
          return;
        }
        this.handleConnectionFailure(this.toMessage(e));
        return;
      }
      if (myGen !== this.generation) return;
      if (myStream !== this.streamEpoch) return;
      if (currentResult === "invalid" || currentResult === "suppressed") {
        // Same posture as bootstrap: do NOT
        // unconditionally re-enable mutations. The
        // apply outcome is the source of truth.
        return;
      }
      this.streamHealthy.set(true);
      this.mutationsEnabled.set(true);
      // The freshly-reconnected registry
      // already retained the latest
      // snapshot. The Retry's `finally`
      // runs `drainTerminalRefresh` (under
      // the existing busy window) so the
      // parked terminal-side markers are
      // consumed in ONE cycle. The
      // metadata calls happen EXACTLY
      // ONCE per Retry.
    } finally {
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Common failure path for both `subscribe` and the
   *  initial `op_current` call. The flag flips
   *  `mutationsEnabled` to `false` so the user cannot
   *  fire-and-forget a `start_operation` while the wire
   *  is down. */
  private handleConnectionFailure(message: string): void {
    if (this.reloadRequired() !== null) return;
    this.connectionError.set(message);
    this.mutationsEnabled.set(false);
    this.abortSyncQueue();
  }

  /** Outcome of one `applyCurrentView` call. The
   *  reducer returns a small discriminated union
   *  so callers (bootstrap / retry / `startRequest`
   *  / `cancelActiveJob` / `refreshJobStatus`) can
   *  decide whether to enable mutations, drop a
   *  stale snapshot, or report a wire failure. The
   *  previous reducer returned `void`; the only
   *  signal was the boolean "is `mutationsEnabled`
   *  still on?" — which the bootstrap / retry then
   *  flipped on UNCONDITIONALLY after a malformed
   *  `op_current` reply. The new shape makes that
   *  decision explicit and authoritative:
   *
   *  - `accepted`: a strictly-newer `seq` was
   *    applied. The visible state is now in sync
   *    with the registry.
   *  - `stale`: the reducer saw a non-strictly-
   *    greater `seq` (equal or older). The
   *    snapshot was already known; the visible
   *    state is in sync; the call is a successful
   *    no-op.
   *  - `invalid`: the wire reply was malformed
   *    (null, bad envelope, malformed `seq`). The
   *    reducer has already flipped
   *    `mutationsEnabled` to `false` and surfaced
   *    `connectionError`. The visible state is NOT
   *    in sync and the caller must treat the
   *    connection as broken.
   *  - `suppressed`: the generation / connection-
   *    generation guard saw a stale call (Retry
   *    or destroy happened while the call was in
   *    flight). The reply is from a previous
   *    connection and is silently discarded. The
   *    visible state is unchanged. */
  private applyCurrentView(
    view: CurrentView | null,
    guardGen?: number,
    guardConn?: number,
  ): "accepted" | "stale" | "invalid" | "suppressed" {
    if (this.reloadRequired() !== null) {
      return "suppressed";
    }
    if (view === null || view === undefined) {
      // `op_current` / `op_status` always returns
      // a non-null `CurrentView` on the wire today
      // (`CurrentView::initial()` on a freshly-
      // constructed registry); a `null` here is a
      // strict wire-shape failure. Refuse rather
      // than risk desync.
      this.handleConnectionFailure(
        "wire returned a null CurrentView (desync)",
      );
      return "invalid";
    }
    if (guardGen !== undefined && guardGen !== this.generation) {
      // The component has been destroyed or
      // retried since this wire call was issued;
      // the reply belongs to an older connection.
      return "suppressed";
    }
    if (
      guardConn !== undefined &&
      guardConn !== this.connectionGeneration
    ) {
      // A newer subscribe bumped the connection
      // generation since this call was issued.
      return "suppressed";
    }
    if (!this.envelopeShapeValid(view)) {
      // `seq` not a string OR `job` not null + not
      // an object: the lib's contract is
      // `{seq: String, job: Option<JobSnapshot>}`.
      // Anything else is a strict wire-shape failure
      // and is refused the same way a malformed
      // `seq` is.
      this.handleConnectionFailure(
        "wire returned an invalid CurrentView (desync)",
      );
      return "invalid";
    }
    const incoming = this.parseSeq(view.seq);
    if (incoming === null) {
      // Malformed `seq` from the backend — refuse
      // rather than risk a non-monotonic comparison.
      // The fail-closed posture is the same as a
      // stale seq: the wire is suspect, the registry
      // stays authoritative.
      this.handleConnectionFailure(
        "wire returned a malformed seq (desync)",
      );
      return "invalid";
    }
    if (this.lastSeq !== null && incoming <= this.lastSeq) {
      // Stale snapshot. The wire is best-effort, the
      // registry is monotonic; trust the registry and
      // discard. The same seq re-emitted from `op_current`
      // / `op_cancel` (the registry did NOT publish a
      // new event) is the common case here — the
      // reducer drops it cleanly. This is VALID
      // recovery, not a failure: do NOT touch
      // `mutationsEnabled` / `connectionError` here.
      return "stale";
    }
    this.lastSeq = incoming;
    this.currentView.set(view);
    this.observeQueuedSyncJob(view.job);
    this.updateSyncResults(view);
    this.updateSkillResults(view);
    this.updateDiscoveredModels(view);
    return "accepted";
  }

  /** Strict envelope shape check. `seq` must be a
   *  string (the lib's `serde(u64)` is always a base-10
   *  string). `job` must be either `null` OR an object
   *  with the minimum structural shape the reducer
   *  relies on (`id` + `request.kind`). Anything else
   *  is a wire-shape failure and triggers
   *  fail-closed. The check is intentionally light:
   *  `seq` parsing catches the wire's numeric
   *  envelope later, and `JobSnapshot` field access
   *  will surface any structural mismatch in the
   *  template. The purpose here is to reject the
   *  obvious shape failures (primitive seq, scalar
   *  job, missing fields) BEFORE they corrupt
   *  `lastSeq` / `currentView`. */
  private envelopeShapeValid(view: unknown): view is CurrentView {
    if (!view || typeof view !== "object") return false;
    const v = view as { seq?: unknown; job?: unknown };
    if (typeof v.seq !== "string") return false;
    if (v.job === null || v.job === undefined) return true;
    if (typeof v.job !== "object") return false;
    const j = v.job as {
      id?: unknown;
      request?: { kind?: unknown };
      phase?: unknown;
      cancel_requested?: unknown;
      progress?: unknown;
      report?: unknown;
      error?: unknown;
      finish?: unknown;
    };
    if (typeof j.id !== "string") return false;
    if (!j.request || typeof j.request !== "object") return false;
    if (typeof j.request.kind !== "string") return false;
    // The lib's `JobPhase` is `running` or `finished`.
    // Anything else is a wire-shape failure: an
    // unrecognised phase would let `activeJob()`
    // (derived from `phase === "running"`) return
    // `false` even mid-job, silently disabling the
    // cancel button. The reducer rejects unknown
    // phases here rather than letting malformed
    // snapshots enable writes against a stale view.
    if (j.phase !== "running" && j.phase !== "finished") return false;
    if (typeof j.cancel_requested !== "boolean") return false;
    if (j.progress !== null && j.progress !== undefined) {
      if (typeof j.progress !== "object") return false;
      const p = j.progress as {
        stage?: unknown;
        item?: unknown;
        processed?: unknown;
        total?: unknown;
      };
      if (typeof p.stage !== "string") return false;
      if (p.item !== null && p.item !== undefined && typeof p.item !== "string") return false;
      if (typeof p.processed !== "number") return false;
      if (p.total !== null && p.total !== undefined && typeof p.total !== "number") return false;
    }
    if (j.report !== null && j.report !== undefined) {
      if (typeof j.report !== "object") return false;
      const r = j.report as { kind?: unknown };
      if (typeof r.kind !== "string") return false;
    }
    if (j.error !== null && j.error !== undefined && typeof j.error !== "string") return false;
    if (
      j.finish !== null &&
      j.finish !== undefined &&
      j.finish !== "completed" &&
      j.finish !== "cancelled" &&
      j.finish !== "failed"
    ) return false;
    return true;
  }

  /** Parse the wire's `seq: String` as `BigInt`. The
   *  cast is the lossless form on every host (the wire
   *  is always a base-10 string). The regex is a
   *  strict decimal — empty input, leading `+`,
   *  leading zeros, or any non-digit character
   *  produces `null`, which the reducer treats as a
   *  malformed snapshot and ignores. The lib emits
   *  `u64::to_string()`, which is always base-10 with
   *  no leading `+`. */
  private parseSeq(raw: string): bigint | null {
    if (typeof raw !== "string" || raw.length === 0) return null;
    if (!/^[0-9]+$/.test(raw)) return null;
    try {
      const value = BigInt(raw);
      if (value < 0n) return null;
      return value;
    } catch {
      return null;
    }
  }

  /** Refresh Settings via the read-only `settings_status` command. */
  async refreshSettings(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.destinationSaving()) return;
    if (this.skillDestinationSaving()) return;
    this.busy.set(true);
    try {
      await this.loadSettingsIntoState();
    } finally {
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Refresh Agents via the read-only `list_agents` command. */
  async refreshAgents(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await this.loadAgentsIntoState();
      if (this.destinations().length > 0) {
        await this.loadPlans("agents");
      }
    } finally {
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Refresh both panels under a single busy window.
   *  The directive is "no implicit discard": the refresh
   *  does NOT prompt the user to close a dirty editor
   *  draft, and the `did-discard` flag is set ONLY when
   *  the user explicitly invoked `discardEditor`. A
   *  refresh that lands external bytes into the live
   *  list state while the editor is open does not
   *  affect the draft — `editDraft` / `editContext` are
   *  independent signals so the user can finish editing
   *  against the open bytes even when the on-disk file
   *  has drifted. The list state behind the editor
   *  refreshes from `list_agents` on the next call.
   *
   *  Metadata (tool catalog + known permission keys)
   *  is refreshed in the SAME cycle via
   *  `refreshToolsMetadata` so a manual "Refresh both"
   *  click re-tries the metadata fetches the previous
   *  fire-and-forget path silently skipped. Each
   *  sub-loader surfaces its own error; `refreshAll`
   *  does not aggregate them. */
  async refreshAll(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    this.busy.set(true);
    try {
      // `refreshToolsMetadata` itself checks `busy()`
      // and early-returns; under `refreshAll` the
      // busy window is ALREADY held by the outer
      // try/finally, so the gated variant would
      // silently no-op. Use the unlocked loader
      // here so the metadata is part of the same
      // single cycle as Settings + Agents.
      await this.loadSettingsIntoState();
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      await this.loadAgentsIntoState();
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      await this.refreshToolsMetadataUnlocked();
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      await this.loadPlans("all");
    } finally {
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Refresh both panels without prompting; used after a
   *  successful save where the post-save refresh is
   *  intentional (the user explicitly saved). The draft is
   *  already closed by then. */
  private async refreshAllAfterSave(): Promise<void> {
    await this.loadSettingsIntoState();
    await this.loadAgentsIntoState();
    await this.loadPlans("agents");
  }

  /**
   * Save the typed checkout path. The raw buffer is forwarded
   * verbatim; trim / empty-rejection / absolute check / validator
   * messages all live in `workflows::apply_checkout` so TUI and
   * GUI surface identical text. Success updates the draft to the
   * persisted (trimmed) form; failure preserves the draft and
   * surfaces `ApplyError::message()` verbatim. The post-write
   * revalidate runs inside the same `busy` window so refresh
   * errors cannot mask the save result.
   *
   * If the user has an editor draft open OR a long job is
   * running OR a long-job start is in flight, saveCheckout
   * refuses to run — the template's `[disabled]` gate is
   * NOT sufficient (the template is best-effort, the in-method
   * gate is the source of truth):
   *
   * - editor open: a new checkout would orphan the draft.
   * - active long job: the save races the registry's worker.
   * - start pending: a delayed `op_start` reply could land
   *   while the save is in flight and the reducer would have
   *   to drop the reply or replay it post-save.
   *
   * The user must close the editor (save / discard) AND wait
   * for any in-flight job to settle before saving a new
   * checkout path.
   */
  async saveCheckout(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.destinationSaving()) return;
    if (this.skillDestinationSaving()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.checkoutDirectoryPickerLoading()) return;
    if (this.editing()) {
      this.saveError.set(
        "Cierra el editor (guarda o descarta) antes de cambiar la ruta del repositorio.",
      );
      return;
    }
    this.busy.set(true);
    this.saving.set(true);
    this.saveError.set(null);
    const draft = this.checkoutPath();
    try {
      const persisted = await invoke<string>("apply_checkout", {
        checkoutPath: draft,
      });
      this.draftSeeded = true;
      this.checkoutPath.set(persisted);
      this.invalidatePostSaveSyncNoticeForCheckout(persisted);
      this.invalidateAgentPlansForCheckoutChange();
    } catch (e) {
      this.saveError.set(this.toOperationMessage(e));
    } finally {
      // Always revalidate inside the same busy window before
      // clearing saving/busy so a second save cannot slip in
      // mid-refresh.
      try {
        await this.loadSettingsIntoState();
        await this.loadAgentsIntoState();
        await this.loadPlans();
      } finally {
        this.saving.set(false);
        this.busy.set(false);
        this.drainTerminalRefresh();
      }
    }
  }

  /** Native input binding (no FormsModule). */
  onCheckoutPathInput(value: string): void {
    if (this.checkoutDirectoryPickerLoading()) return;
    this.draftSeeded = true;
    this.checkoutPath.set(value);
    this.saveError.set(null);
  }

  /** Open the native folder picker for the checkout path. Selection
   *  only fills the manual input; it never saves the checkout and
   *  canceling preserves the typed value. */
  async openCheckoutDirectoryPicker(): Promise<void> {
    if (!this.mutationsEnabled() || this.saving() || this.busy() || this.startPending() || this.checkoutDirectoryPickerLoading()) return;
    const request = ++this.checkoutDirectoryPickerRequest;
    const myGen = this.generation;
    this.checkoutDirectoryPickerLoading.set(true);
    this.checkoutDirectoryPickerError.set(null);
    try {
      const startDir = this.checkoutPath().trim();
      const selected = await invoke<string | null>("pick_directory", { startDir });
      if (request !== this.checkoutDirectoryPickerRequest || myGen !== this.generation) return;
      if (typeof selected === "string" && selected.length > 0) {
        this.draftSeeded = true;
        this.checkoutPath.set(selected);
        this.saveError.set(null);
      }
    } catch (e) {
      if (request !== this.checkoutDirectoryPickerRequest || myGen !== this.generation) return;
      this.checkoutDirectoryPickerError.set(this.toMessage(e));
    } finally {
      if (request === this.checkoutDirectoryPickerRequest && myGen === this.generation) {
        this.checkoutDirectoryPickerLoading.set(false);
      }
    }
  }

  onDestinationNameInput(value: string): void {
    this.destinationNameInput.set(value);
    this.destinationError.set(null);
  }

  onDestinationPathInput(value: string): void {
    if (this.directoryPickerLoading()) return;
    this.destinationPathInput.set(value);
    this.destinationError.set(null);
  }

  /** True while editing an existing destination rather than adding one. */
  isDestinationEditing(): boolean {
    return this.destinationEditingOriginal() !== null;
  }

  /** Load an existing destination into the form. Nothing is written
   *  until the user explicitly saves the edit. */
  startEditDestination(destination: DestinationDto): void {
    if (!this.mutationsEnabled()) return;
    if (this.busy() || this.destinationSaving() || this.skillDestinationSaving() || this.directoryPickerLoading() || this.startPending() || this.activeJob() || this.isDestinationEditing()) return;
    this.destinationEditingOriginal.set({ name: destination.name, path: destination.path });
    this.destinationNameInput.set(destination.name);
    this.destinationPathInput.set(destination.path);
    this.destinationError.set(null);
    this.destinationMessage.set(null);
    this.directoryPickerError.set(null);
  }

  /** Cancel the destination edit without writing; invalidates any
   *  pending native picker so a late selection cannot mutate the form. */
  cancelEditDestination(): void {
    if (this.destinationSaving()) return;
    this.directoryPickerRequest += 1;
    this.directoryPickerLoading.set(false);
    this.destinationEditingOriginal.set(null);
    this.destinationNameInput.set("");
    this.destinationPathInput.set("");
    this.destinationError.set(null);
    this.directoryPickerError.set(null);
  }

  /** Optional detected suggestions that are not already registered. */
  visibleDestinationSuggestions(): DestinationSuggestionDto[] {
    const configured = new Set(this.destinations().map((destination) => destination.path));
    return this.destinationSuggestions().filter((suggestion) => !configured.has(suggestion.path));
  }

  /** Copy a suggestion into the form only. Never registers or saves. */
  useDestinationSuggestion(suggestion: DestinationSuggestionDto): void {
    if (!this.mutationsEnabled()) return;
    if (this.busy() || this.destinationSaving() || this.skillDestinationSaving() || this.directoryPickerLoading() || this.startPending() || this.activeJob()) return;
    if (this.destinationNameInput().trim().length === 0) {
      this.destinationNameInput.set(suggestion.label);
    }
    this.destinationPathInput.set(suggestion.path);
    this.destinationError.set(null);
    this.destinationMessage.set(null);
  }

  /** Open the native OS folder picker. Selection only fills the manual
   *  absolute-path input — it never saves the destination; canceling
   *  preserves the input. Picker failures stay visible next to the
   *  input so the user can still enter the path manually. */
  async openDestinationDirectoryPicker(): Promise<void> {
    if (!this.mutationsEnabled() || this.destinationSaving() || this.directoryPickerLoading()) return;
    const request = ++this.directoryPickerRequest;
    const myGen = this.generation;
    this.directoryPickerLoading.set(true);
    this.directoryPickerError.set(null);
    try {
      const selected = await invoke<string | null>("pick_directory");
      if (request !== this.directoryPickerRequest || myGen !== this.generation) return;
      if (typeof selected === "string" && selected.length > 0) {
        this.destinationPathInput.set(selected);
        this.destinationError.set(null);
      }
    } catch (e) {
      if (request !== this.directoryPickerRequest || myGen !== this.generation) return;
      this.directoryPickerError.set(this.toMessage(e));
    } finally {
      if (request === this.directoryPickerRequest && myGen === this.generation) {
        this.directoryPickerLoading.set(false);
      }
    }
  }

  /** Register a named destination (metadata only; no files deleted). */
  async addDestination(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.isDestinationEditing()) return;
    if (this.busy() || this.destinationSaving() || this.skillDestinationSaving() || this.directoryPickerLoading() || this.startPending() || this.activeJob()) return;
    const name = this.destinationNameInput();
    const path = this.destinationPathInput();
    const mySettingsMutation = ++this.settingsMutationGeneration;
    this.destinationSaving.set(true);
    this.destinationError.set(null);
    this.destinationMessage.set(null);
    try {
      const updated = this.requireDestinationList(
        await invoke<unknown>("add_destination", { name, path }),
        "registrar el destino de agentes",
      );
      this.applyDestinations(updated);
      this.settings.update((s) => (s ? { ...s, destinations: updated } : s));
      this.destinationNameInput.set("");
      this.destinationPathInput.set("");
      this.destinationMessage.set(`Destino de agentes «${name}» agregado.`);
    } catch (e) {
      this.destinationError.set(this.toOperationMessage(e));
    } finally {
      if (mySettingsMutation === this.settingsMutationGeneration) {
        this.settingsMutationGeneration += 1;
      }
      this.destinationSaving.set(false);
    }
  }

  /** Edit the captured destination in place. The backend validates the
   *  full list before a single settings write; target files and
   *  per-directory ownership history are never moved or transferred. */
  async updateDestination(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    const original = this.destinationEditingOriginal();
    if (!original) return;
    if (this.busy() || this.destinationSaving() || this.skillDestinationSaving() || this.directoryPickerLoading() || this.startPending() || this.activeJob()) return;
    const name = this.destinationNameInput();
    const path = this.destinationPathInput();
    const mySettingsMutation = ++this.settingsMutationGeneration;
    this.destinationSaving.set(true);
    this.destinationError.set(null);
    this.destinationMessage.set(null);
    try {
      const updated = this.requireDestinationList(
        await invoke<unknown>("update_destination", {
          originalName: original.name,
          originalPath: original.path,
          name,
          path,
        }),
        "actualizar el destino de agentes",
      );
      this.applyDestinations(updated);
      this.settings.update((s) => (s ? { ...s, destinations: updated } : s));
      this.destinationEditingOriginal.set(null);
      this.destinationNameInput.set("");
      this.destinationPathInput.set("");
      this.destinationMessage.set(
        `Destino de agentes «${name}» actualizado.`,
      );
    } catch (e) {
      this.destinationError.set(this.toOperationMessage(e));
    } finally {
      if (mySettingsMutation === this.settingsMutationGeneration) {
        this.settingsMutationGeneration += 1;
      }
      this.destinationSaving.set(false);
    }
  }

  /** Unregister a destination by exact original name and path;
   *  destination files/history remain. Passing the path prevents a
   *  same-name reassignment from being removed by mistake. */
  async removeDestination(name: string, path: string): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy() || this.destinationSaving() || this.skillDestinationSaving() || this.startPending() || this.activeJob()) return;
    const mySettingsMutation = ++this.settingsMutationGeneration;
    this.destinationSaving.set(true);
    this.destinationError.set(null);
    this.destinationMessage.set(null);
    try {
      const updated = this.requireDestinationList(
        await invoke<unknown>("remove_destination", { name, path }),
        "quitar el destino de agentes",
      );
      this.applyDestinations(updated);
      this.settings.update((s) => (s ? { ...s, destinations: updated } : s));
      this.destinationMessage.set(
        `Destino de agentes «${name}» quitado.`,
      );
    } catch (e) {
      this.destinationError.set(this.toOperationMessage(e));
    } finally {
      if (mySettingsMutation === this.settingsMutationGeneration) {
        this.settingsMutationGeneration += 1;
      }
      this.destinationSaving.set(false);
    }
  }

  onSkillDestinationNameInput(value: string): void {
    this.skillDestinationNameInput.set(value);
    this.skillDestinationError.set(null);
  }

  onSkillDestinationPathInput(value: string): void {
    if (this.skillDirectoryPickerLoading()) return;
    this.skillDestinationPathInput.set(value);
    this.skillDestinationError.set(null);
  }

  isSkillDestinationEditing(): boolean {
    return this.skillDestinationEditingOriginal() !== null;
  }

  startEditSkillDestination(destination: DestinationDto): void {
    if (!this.mutationsEnabled()) return;
    if (this.busy() || this.skillDestinationSaving() || this.destinationSaving() || this.skillDirectoryPickerLoading() || this.startPending() || this.activeJob() || this.isSkillDestinationEditing()) return;
    this.skillDestinationEditingOriginal.set({ name: destination.name, path: destination.path });
    this.skillDestinationNameInput.set(destination.name);
    this.skillDestinationPathInput.set(destination.path);
    this.skillDestinationError.set(null);
    this.skillDestinationMessage.set(null);
    this.skillDirectoryPickerError.set(null);
  }

  cancelEditSkillDestination(): void {
    if (this.skillDestinationSaving()) return;
    this.skillDirectoryPickerRequest += 1;
    this.skillDirectoryPickerLoading.set(false);
    this.skillDestinationEditingOriginal.set(null);
    this.skillDestinationNameInput.set("");
    this.skillDestinationPathInput.set("");
    this.skillDestinationError.set(null);
    this.skillDirectoryPickerError.set(null);
  }

  async openSkillDestinationDirectoryPicker(): Promise<void> {
    if (!this.mutationsEnabled() || this.skillDestinationSaving() || this.skillDirectoryPickerLoading()) return;
    const request = ++this.skillDirectoryPickerRequest;
    const myGen = this.generation;
    this.skillDirectoryPickerLoading.set(true);
    this.skillDirectoryPickerError.set(null);
    try {
      const selected = await invoke<string | null>("pick_directory");
      if (request !== this.skillDirectoryPickerRequest || myGen !== this.generation) return;
      if (typeof selected === "string" && selected.length > 0) {
        this.skillDestinationPathInput.set(selected);
        this.skillDestinationError.set(null);
      }
    } catch (e) {
      if (request !== this.skillDirectoryPickerRequest || myGen !== this.generation) return;
      this.skillDirectoryPickerError.set(this.toMessage(e));
    } finally {
      if (request === this.skillDirectoryPickerRequest && myGen === this.generation) {
        this.skillDirectoryPickerLoading.set(false);
      }
    }
  }

  async addSkillDestination(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.isSkillDestinationEditing()) return;
    if (this.busy() || this.skillDestinationSaving() || this.destinationSaving() || this.skillDirectoryPickerLoading() || this.startPending() || this.activeJob()) return;
    const name = this.skillDestinationNameInput();
    const path = this.skillDestinationPathInput();
    const mySettingsMutation = ++this.settingsMutationGeneration;
    this.skillDestinationSaving.set(true);
    this.skillDestinationError.set(null);
    this.skillDestinationMessage.set(null);
    try {
      const updated = this.requireDestinationList(
        await invoke<unknown>("add_skill_destination", { name, path }),
        "registrar el destino de skills",
      );
      this.applySkillDestinations(updated);
      this.settings.update((s) => (s ? { ...s, skill_destinations: updated } : s));
      this.skillDestinationNameInput.set("");
      this.skillDestinationPathInput.set("");
      this.skillDestinationMessage.set(`Destino de skills «${name}» agregado.`);
    } catch (e) {
      this.skillDestinationError.set(this.toOperationMessage(e));
    } finally {
      if (mySettingsMutation === this.settingsMutationGeneration) {
        this.settingsMutationGeneration += 1;
      }
      this.skillDestinationSaving.set(false);
    }
  }

  async updateSkillDestination(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    const original = this.skillDestinationEditingOriginal();
    if (!original) return;
    if (this.busy() || this.skillDestinationSaving() || this.destinationSaving() || this.skillDirectoryPickerLoading() || this.startPending() || this.activeJob()) return;
    const name = this.skillDestinationNameInput();
    const path = this.skillDestinationPathInput();
    const mySettingsMutation = ++this.settingsMutationGeneration;
    this.skillDestinationSaving.set(true);
    this.skillDestinationError.set(null);
    this.skillDestinationMessage.set(null);
    try {
      const updated = this.requireDestinationList(
        await invoke<unknown>("update_skill_destination", {
          originalName: original.name,
          originalPath: original.path,
          name,
          path,
        }),
        "actualizar el destino de skills",
      );
      this.applySkillDestinations(updated);
      this.settings.update((s) => (s ? { ...s, skill_destinations: updated } : s));
      this.skillDestinationEditingOriginal.set(null);
      this.skillDestinationNameInput.set("");
      this.skillDestinationPathInput.set("");
      this.skillDestinationMessage.set(`Destino de skills «${name}» actualizado.`);
    } catch (e) {
      this.skillDestinationError.set(this.toOperationMessage(e));
    } finally {
      if (mySettingsMutation === this.settingsMutationGeneration) {
        this.settingsMutationGeneration += 1;
      }
      this.skillDestinationSaving.set(false);
    }
  }

  async removeSkillDestination(name: string, path: string): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy() || this.skillDestinationSaving() || this.destinationSaving() || this.startPending() || this.activeJob()) return;
    const mySettingsMutation = ++this.settingsMutationGeneration;
    this.skillDestinationSaving.set(true);
    this.skillDestinationError.set(null);
    this.skillDestinationMessage.set(null);
    try {
      const updated = this.requireDestinationList(
        await invoke<unknown>("remove_skill_destination", { name, path }),
        "quitar el destino de skills",
      );
      this.applySkillDestinations(updated);
      this.settings.update((s) => (s ? { ...s, skill_destinations: updated } : s));
      this.skillDestinationMessage.set(`Destino de skills «${name}» quitado.`);
    } catch (e) {
      this.skillDestinationError.set(this.toOperationMessage(e));
    } finally {
      if (mySettingsMutation === this.settingsMutationGeneration) {
        this.settingsMutationGeneration += 1;
      }
      this.skillDestinationSaving.set(false);
    }
  }

  /** Agents search input handler. Pure UI state. */
  onAgentSearchInput(value: string): void {
    this.agentSearchTerm.set(value);
  }

  onAgentModelFilterChange(value: string): void {
    this.agentModelFilter.set(value);
  }

  onAgentModeFilterChange(value: string): void {
    this.agentModeFilter.set(value);
  }

  onAgentSyncFilterChange(value: string): void {
    this.agentSyncFilter.set(value);
  }

  /** Clear the Agents search filter only. */
  clearAgentSearch(): void {
    this.agentSearchTerm.set("");
  }

  clearAgentFilters(): void {
    this.agentSearchTerm.set("");
    this.agentModelFilter.set("");
    this.agentModeFilter.set("");
    this.agentSyncFilter.set("");
  }

  dismissPostSaveSyncNotice(): void {
    this.postSaveSyncNotice.set(null);
  }

  /** Row-level editor gate shared by Edit/Rename/Delete/Duplicate. */
  agentRowEditDisabled(name?: string): boolean {
    return (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.activeJob() ||
      this.startPending() ||
      (this.editing() !== null && this.editing() !== name)
    );
  }

  /** Row-level mutation gate for duplicate/rename/delete. */
  agentRowMutationDisabled(): boolean {
    return (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.activeJob() ||
      this.startPending() ||
      this.editing() !== null
    );
  }

  /** Individual-agent sync gate: reuses the existing Sync/editor locks. */
  agentSyncActionBlocked(): boolean {
    return (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.activeJob() ||
      this.startPending() ||
      this.syncAllActive() ||
      this.editing() !== null ||
      this.reloadRequired() !== null
    );
  }

  closeAgentMenu(event: Event): void {
    const target = event.currentTarget as HTMLElement | null;
    const details = target?.closest("details");
    if (details) details.removeAttribute("open");
  }

  /** Open an agent's inline editor.
   *  Calls the read-only `load_agent_for_edit` command;
   *  failure surfaces the backend's literal text and leaves
   *  the list read-only. While the editor is open the row
   *  it belongs to is treated as in-progress and the
   *  `busy` lock blocks overlapping public actions. The
   *  in-method gate ALSO checks `activeJob()` and
   *  `startPending()` (the template's `[disabled]` is
   *  best-effort only — a long-running registry could
   *  flip the visible state between the click and the
   *  invoke, so the source of truth is the in-method
   *  check). Discovery stays allowed (the editor save
   *  gate blocks until any in-flight discovery reaches
   *  a terminal). */
  async openEditor(name: string, isNew = false): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.editing()) {
      // Already editing another agent — refuse rather than
      // silently swap drafts. The TUI editor mirrors this:
      // it does not open two agents at once.
      return;
    }
    this.busy.set(true);
    this.editLoading.set(true);
    this.editError.set(null);
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const response = await invoke<AgentEditLoadResponse>(
        isNew ? "load_new_agent_for_edit" : "load_agent_for_edit",
        { name },
      );
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.editing.set(response.agent.name);
      this.editDraft.set(response.agent);
      this.editOriginal.set(deepCopyDto(response.agent));
      this.editContext.set(response.context);
    } catch (e) {
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.editError.set(this.toMessage(e));
    } finally {
      this.editLoading.set(false);
      this.busy.set(false);
      if (myGen === this.generation && myConn === this.connectionGeneration) {
        this.drainTerminalRefresh();
      }
    }
  }

  async newAgent(): Promise<void> {
    await this.openEditor(this.newAgentName(), true);
  }

  /** Deterministic free name for a duplicate, based on the loaded roster. */
  private nextDuplicateAgentName(sourceName: string): string {
    const taken = new Set(this.agents().map((agent) => agent.name));
    const base = `${sourceName}-copy`;
    if (!taken.has(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!taken.has(candidate)) return candidate;
    }
    return base;
  }

  /** Duplicate an existing agent as a NEW canonical file: copy the
   *  editable content but always take the fresh creation context from
   *  `load_new_agent_for_edit` (null original_name/prior_hash), never the
   *  source's write context. */
  async duplicateAgent(name: string): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.editing()) return;
    this.busy.set(true);
    this.editLoading.set(true);
    this.editError.set(null);
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const source = await invoke<AgentEditLoadResponse>("load_agent_for_edit", { name });
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      const duplicateName = this.nextDuplicateAgentName(name);
      const fresh = await invoke<AgentEditLoadResponse>("load_new_agent_for_edit", {
        name: duplicateName,
      });
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      const sourceCheckout = source.context?.checkout_path ?? "";
      const freshCheckout = fresh.context?.checkout_path ?? "";
      if (
        sourceCheckout.trim().length === 0 ||
        freshCheckout.trim().length === 0 ||
        sourceCheckout !== freshCheckout
      ) {
        this.editError.set(
          `refusing to duplicate: configured checkout changed from \`${sourceCheckout}\` to \`${freshCheckout}\`; retry`,
        );
        return;
      }
      const draft = deepCopyDto(source.agent);
      draft.name = duplicateName;
      this.editing.set(duplicateName);
      this.editDraft.set(draft);
      this.editOriginal.set(deepCopyDto(draft));
      this.editContext.set(fresh.context);
    } catch (e) {
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.editError.set(this.toMessage(e));
    } finally {
      this.editLoading.set(false);
      this.busy.set(false);
      if (myGen === this.generation && myConn === this.connectionGeneration) {
        this.drainTerminalRefresh();
      }
    }
  }

  /** Rename from the list reuses the editor's existing rename guard
   *  (dirty name change + two-step confirmation + stale hash check). */
  async renameAgent(name: string): Promise<void> {
    if (this.editing() !== null) return;
    await this.openEditor(name);
  }

  /** Delete from the list loads the exact edit context and reuses the
   *  editor's existing first-click/confirm deletion guard. Calling it
   *  again while that editor is open advances the same confirmation. */
  async deleteAgent(name: string): Promise<void> {
    if (this.editing() === name) {
      await this.deleteEditor();
      return;
    }
    if (this.editing() !== null) return;
    await this.openEditor(name);
    if (this.editing() === name) {
      await this.deleteEditor();
    }
  }

  /** Sync one canonical agent (`agent: filename.md`) to one registered
   *  destination. With several destinations the caller must pass the
   *  explicit destination; with exactly one it is implied. */
  async startSyncAgent(
    name: string,
    destination?: string | DestinationDto,
  ): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.syncAllActive()) return;
    if (this.reloadRequired() !== null) return;
    if (this.editing()) {
      this.editError.set("Cierra el editor (guarda o descarta) antes de sincronizar.");
      return;
    }
    if (!name || name.includes("/") || name.includes("\\") || name.includes("\0")) return;
    let selected: DestinationDto | undefined;
    if (destination === undefined) {
      if (this.destinations().length !== 1) return;
      selected = this.destinations()[0];
    } else if (typeof destination === "string") {
      selected = this.destinations().find((candidate) => candidate.name === destination);
    } else {
      selected = this.destinations().find(
        (candidate) =>
          candidate.name === destination.name && candidate.path === destination.path,
      );
    }
    if (!selected) return;
    if (this.destinationSyncBlocked(selected)) return;
    const filename = `${name}.md`;
    // Clear unrelated action arms, but keep overwrite/removal confirmations
    // for other agents: this scoped run must not invalidate their evidence.
    this.syncConfirmArmed.set(null);
    this.toolConfirmArmed.set(null);
    const overwrite = this.overwriteConfirm();
    if (overwrite && overwrite.conflicts.some((conflict) => conflict.filename === filename)) {
      this.overwriteConfirm.set(null);
    }
    const removal = this.removalConfirm();
    if (removal && removal.removals.some((entry) => entry.filename === filename)) {
      this.removalConfirm.set(null);
    }
    if (this.postSaveSyncNotice()?.agent === name) {
      this.postSaveSyncNotice.set(null);
    }
    await this.startRequest({
      kind: "sync_agents",
      destination: selected.name,
      destination_path: selected.path,
      agent: filename,
    } as OperationRequest);
  }

  openSyncForAgent(agentName?: string): void {
    const targetTab: SyncTab = "agents";
    if (this.syncTab() !== targetTab) this.setSyncTab(targetTab);
    if (agentName) {
      const state = this.agentSyncStateForName(agentName);
      const target =
        state.destinations.find((entry) => entry.conflict) ??
        state.destinations.find((entry) => entry.pending) ??
        state.destinations[0];
      if (target) {
        this.selectedPlanTarget.set(`destination:${target.destination.name}`);
      }
    }
    this.setView("sync");
  }

  private pendingNoticeDestinations(agentName: string): SyncDestinationState[] {
    return this.agentSyncStateForName(agentName).destinations.filter(
      (entry) =>
        entry.pending ||
        entry.conflict ||
        (entry.status === "error" && !entry.checkoutMismatch),
    );
  }

  destinationSyncBlocked(destination: DestinationDto | undefined): boolean {
    if (!destination) return false;
    return this.destinationPlanView(destination)?.checkoutMismatch === true;
  }

  private setPostSaveSyncNotice(agentName: string, checkoutPath: string): void {
    // Never pair a saved-checkout notice with plan destinations from another
    // checkout (a checkout change can land between saving and plan refresh).
    if (this.currentReadyCheckoutPath() !== checkoutPath) {
      this.postSaveSyncNotice.set(null);
      return;
    }
    const destinations = this.pendingNoticeDestinations(agentName);
    this.postSaveSyncNotice.set(
      destinations.length > 0
        ? { agent: agentName, checkoutPath, destinations }
        : null,
    );
  }

  private recalculatePostSaveSyncNotice(): void {
    const notice = this.postSaveSyncNotice();
    if (!notice) return;
    if (this.currentReadyCheckoutPath() !== notice.checkoutPath) {
      this.postSaveSyncNotice.set(null);
      return;
    }
    const destinations = this.pendingNoticeDestinations(notice.agent);
    if (destinations.length === 0) {
      this.postSaveSyncNotice.set(null);
      return;
    }
    this.postSaveSyncNotice.set({ ...notice, destinations });
  }

  /** UI entry point for the Agents-card "New agent"
   *  button. The Agents card no longer renders the
   *  inline name input that the previous design
   *  used as a fixture for `newAgentName` — the
   *  only path to create a new agent is this
   *  button. The handler resets `newAgentName` to
   *  the root default before delegating to the
   *  existing public `newAgent()`. Two reasons:
   *
   *  1. Avoid stale `newAgentName` from a previous
   *     create / cancel cycle leaking into the next
   *     create — the default is always `"new-agent"`.
   *  2. Do not change the public `newAgent()` /
   *     `newAgentName` contract that the test suite
   *     already pins. The fixture in
   *     `app-component.test.mjs` sets
   *     `component.newAgentName.set("fresh")` and
   *     calls `await component.newAgent()` directly;
   *     that path is preserved. */
  async beginNewAgent(): Promise<void> {
    this.newAgentName.set("new-agent");
    await this.newAgent();
  }

  onEditName(value: string): void {
    if (!this.editorMutationAllowed()) return;
    const draft = this.editDraft();
    if (!draft) return;
    this.editActionConfirm.set(null);
    this.editDraft.set({ ...draft, name: value });
  }

  private editorMutationAllowed(): boolean {
    return this.mutationsEnabled() && !this.busy() && !this.activeJob() && !this.startPending();
  }

  private confirmEditorAction(action: "rename" | "delete", context: AgentEditContext, draft: AgentEditDto): boolean {
    const name = draft.name;
    const key = JSON.stringify([action, context, name]);
    const confirmation = this.editActionConfirm();
    if (confirmation?.key === key && sameDto(confirmation.draft, draft)) {
      this.editActionConfirm.set(null);
      return true;
    }
    const message = action === "rename"
      ? `¿Renombrar ${context.original_name} a ${name}? Solo cambia el agente canónico; las copias instaladas no se modifican. El renombrado no es atómico: si falla el guardado, el archivo puede quedar renombrado. Pulsa Guardar de nuevo para confirmar.`
      : `¿Eliminar el agente canónico ${context.original_name}? Las copias instaladas y el estado no cambian. Los cambios sin guardar se descartan solo si la eliminación se completa. Pulsa Eliminar de nuevo para confirmar.`;
    this.editActionConfirm.set({ key, message, draft: deepCopyDto(draft) });
    return false;
  }

  cancelEditorAction(): void {
    if (!this.editorMutationAllowed()) return;
    this.editActionConfirm.set(null);
  }

  async deleteEditor(): Promise<void> {
    if (!this.editorMutationAllowed()) return;
    const context = this.editContext();
    const draft = this.editDraft();
    if (!context || !draft || context.original_name === null) return;
    if (!this.confirmEditorAction("delete", context, draft)) return;
    this.busy.set(true);
    this.editSaving.set(true);
    this.editError.set(null);
    try {
      await invoke<void>("delete_agent_edit", { context });
      this.closeEditor();
      if (this.postSaveSyncNotice()?.agent === context.original_name) {
        this.postSaveSyncNotice.set(null);
      }
      try {
        await this.refreshAllAfterSave();
      } catch (e) {
        this.agentsError.set(this.toMessage(e));
      }
    } catch (e) {
      this.editError.set(this.toOperationMessage(e));
    } finally {
      this.editSaving.set(false);
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Save the current editor draft through
   *  `save_agent_edit`. Failure preserves the draft +
   *  context (so the user can edit and retry); success
   *  closes the editor BEFORE the post-save refresh so
   *  the user never sees a "save succeeded" message that
   *  turns into a "refresh failed" banner for the same
   *  logical action. The in-method gate ALSO checks
   *  `activeJob()` and `startPending()` — the template
   *  binding alone is insufficient (a long-running
   *  registry could flip the visible state between the
   *  click and the invoke, so the source of truth is
   *  the in-method check). */
  async saveEditor(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    const draft = this.editDraft();
    const context = this.editContext();
    if (!draft || !context) return;
    if (context.original_name !== null && draft.name !== context.original_name
      && !this.confirmEditorAction("rename", context, draft)) return;
    this.busy.set(true);
    this.editSaving.set(true);
    this.editError.set(null);
    this.postSaveSyncNotice.set(null);
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const savedName = await invoke<string>("save_agent_edit", {
        context,
        agent: draft,
      });
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      const resolvedName =
        typeof savedName === "string" && savedName.trim().length > 0
          ? savedName
          : draft.name;
      // Close the draft BEFORE refreshing: the user committed
      // to the save, so a refresh failure cannot un-commit
      // them. The refresh below happens with no editor open,
      // so the list re-renders against the post-save bytes
      // without our draft re-entering the picture.
      this.closeEditor();
      try {
        await this.refreshAllAfterSave();
        if (myGen === this.generation && myConn === this.connectionGeneration) {
          this.setPostSaveSyncNotice(resolvedName, context.checkout_path);
        }
      } catch (e) {
        // Save succeeded; refresh failure is non-fatal — we
        // surface the refresh error so the user can manually
        // retry, but we do not pretend the save failed.
        if (myGen === this.generation && myConn === this.connectionGeneration) {
          this.agentsError.set(this.toMessage(e));
        }
      }
    } catch (e) {
      // Failure path: the draft + context are preserved. The
      // user can edit and retry.
      this.editError.set(this.toOperationMessage(e));
    } finally {
      this.editSaving.set(false);
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Discard the editor draft. If the draft is dirty, a
   *  two-step confirmation is required. The native
   *  `confirm()` is the first preference (matches the TUI
   *  editor's "are you sure" semantics); when the native
   *  dialog is unavailable (e.g. `node --test` without a
   *  DOM, or a future Tauri build that strips the WebView
   *  dialog), the fallback is an inline two-step "click
   *  Discard again" arm that auto-clears after 5 seconds.
   *  The guard mirrors the TUI editor's "are you sure"
   *  semantics so a silent data-loss path is not possible. */
  async discardEditor(): Promise<void> {
    if (!this.editorMutationAllowed()) return;
    if (!this.editing()) return;
    if (this.isEditDirty()) {
      const ok = await this.confirmDiscard(
        "¿Descartar los cambios sin guardar del editor?",
      );
      if (!ok) return;
    }
    this.closeEditor();
  }

  /** Returns true while the editor is open and at least one
   *  field diverges from the open-time copy. The comparison
   *  is a deep structural equality over DTO + permissions. */
  isEditDirty(): boolean {
    const draft = this.editDraft();
    const original = this.editOriginal();
    if (!draft || !original) return false;
    return !sameDto(draft, original);
  }

  /** True if the editor is currently editing `name`. The
   *  template uses this to render one row in editor mode
   *  and the rest read-only. */
  isEditing(name: string): boolean {
    return this.editing() === name;
  }

  /** Native input binding for the description field. The
   *  setter mutates the `editDraft` signal in place so
   *  consumers see the live value. */
  onEditDescription(value: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    this.editDraft.set({ ...d, description: value });
  }

  onEditModel(value: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    const trimmed = value.trim();
    this.editDraft.set({
      ...d,
      model: trimmed === "" ? null : trimmed,
    });
  }

  /** Search-input handler for the model field. PURE UI
   *  state: typing in the search input MUST NOT mutate
   *  the draft. The select's option list is filtered by
   *  this term; the draft `model` is only written when
   *  the user picks an option from the filtered list
   *  (via `onModelSelectChange`) or types into the
   *  Custom input (via `onEditModel`). The test
   *  `modelSearch-does-not-mutate-draft` pins this
   *  contract: typing arbitrary text into the search
   *  box leaves `editDraft().model` unchanged. */
  onModelSearchInput(value: string): void {
    this.modelSearchTerm.set(value);
  }

  /** Base selector of a model selector. Both `provider/model` and
   *  `provider/model#variant` share the base; the catalog folds variants
   *  under that base instead of rendering them as separate rows. */
  modelBaseOf(selector: string): string {
    const hash = selector.indexOf("#");
    return hash < 0 ? selector : selector.slice(0, hash);
  }

  /** Fold a flat selector catalog into one row per base, preserving
   *  first-seen order and deduplicating variants. A variant whose base is
   *  absent from the catalog still creates its base row, so an already
   *  saved variant is always shown under its base. */
  private foldModelGroups(models: readonly string[]): ModelGroup[] {
    const groups: ModelGroup[] = [];
    const index = new Map<string, ModelGroup>();
    for (const selector of models) {
      if (!selector) continue;
      const base = this.modelBaseOf(selector);
      if (!base) continue;
      let group = index.get(base);
      if (!group) {
        group = { base, variants: [] };
        index.set(base, group);
        groups.push(group);
      }
      if (selector !== base && !group.variants.includes(selector)) {
        group.variants.push(selector);
      }
    }
    return groups;
  }

  /** Filter groups by base selector only. Search splits on whitespace and
   *  requires every term to be a case-insensitive substring of the base,
   *  in any order; punctuation stays part of the terms. Search never
   *  matches a variant suffix, so typing `provider/model` keeps its
   *  variants reachable from the one base row. An empty result stays
   *  empty: the draft is not rewritten and no other row is auto-selected. */
  private filterModelGroups(groups: readonly ModelGroup[], term: string): ModelGroup[] {
    const terms = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [...groups];
    return groups.filter((group) => {
      const base = group.base.toLowerCase();
      return terms.every((needle) => base.includes(needle));
    });
  }

  /** The primary model picker's catalog rows, derived from the same
   *  `modelOptions()` union the editor has always used. */
  modelGroups(): ModelGroup[] {
    return this.foldModelGroups(this.modelOptions());
  }

  /** Base rows after applying the primary search term. */
  filteredModelGroups(): ModelGroup[] {
    return this.filterModelGroups(this.modelGroups(), this.modelSearchTerm());
  }

  /** Flat base view of the filtered rows. Kept as the narrow helper used
   *  by callers that only need the visible base ids. */
  filteredModelOptions(): string[] {
    return this.filteredModelGroups().map((group) => group.base);
  }

  /** Base of the add-picker selection. Empty for nothing selected,
   *  Inherit, Custom, or a stale variant that is no longer in the
   *  catalog. A stale variant is invalid rather than silently
   *  degrading to its base. */
  selectedModelBase(): string {
    const selection = this.modelSelection();
    if (!selection) return "";
    if (selection === MODEL_KEY_INHERIT || selection === MODEL_KEY_CUSTOM) return "";
    const base = this.modelBaseOf(selection);
    const group = this.modelGroups().find((candidate) => candidate.base === base);
    if (!group) return "";
    if (selection !== base && !group.variants.includes(selection)) return "";
    return base;
  }

  /** Variants available for the selected base in the add picker. */
  modelVariantOptions(): string[] {
    const base = this.selectedModelBase();
    if (!base) return [];
    const group = this.modelGroups().find((candidate) => candidate.base === base);
    return group ? [...group.variants] : [];
  }

  /** Value of the add picker's variant selector. A chosen variant keeps its
   *  exact selector even if a catalog refresh removed it; Add stays
   *  invalid until the user picks a current value. */
  modelVariantSelection(): string {
    const base = this.selectedModelBase();
    if (!base) return "";
    const selection = this.modelSelection();
    if (!selection) return base;
    if (selection === base || selection.startsWith(`${base}#`)) return selection;
    return base;
  }

  /** Select a base, variant, or sentinel for the single add picker. */
  onModelSelectChange(value: string): void {
    this.modelSelection.set(value);
  }

  /** Update the add picker's variant selection within the selected base. */
  onModelVariantChange(value: string): void {
    const base = this.selectedModelBase();
    if (!base) return;
    if (value === base || this.modelVariantOptions().includes(value)) {
      this.modelSelection.set(value);
    }
  }

  /** Custom input is pure UI state until the user adds it to the chain. */
  onModelCustomInput(value: string): void {
    this.modelCustomInput.set(value);
  }

  /** True when the add picker is showing the Custom input. */
  isModelCustomActive(): boolean {
    return this.modelSelection() === MODEL_KEY_CUSTOM;
  }

  /** Single shared validation for Add: resolves the picker selection into
   *  the exact resulting write, or null when Add would be a no-op. Catalog
   *  rows must be visible and current, Custom must be non-empty and not a
   *  sentinel, and duplicates are rejected unless an inherited primary can
   *  promote an existing fallback. */
  private validModelAdd(): string | null {
    const draft = this.editDraft();
    if (!draft) return null;
    const selection = this.modelSelection();
    if (!selection) return null;
    if (selection === MODEL_KEY_INHERIT) {
      return draft.model !== null && draft.model !== undefined && draft.model !== ""
        ? MODEL_KEY_INHERIT
        : null;
    }
    let value: string;
    if (selection === MODEL_KEY_CUSTOM) {
      value = this.modelCustomInput().trim();
      if (!value) return null;
    } else {
      const base = this.selectedModelBase();
      if (!base) return null;
      if (!this.filteredModelGroups().some((group) => group.base === base)) return null;
      if (selection !== base) {
        const group = this.modelGroups().find((candidate) => candidate.base === base);
        if (!group?.variants.includes(selection)) return null;
      }
      value = selection;
    }
    if (value === MODEL_KEY_INHERIT || value === MODEL_KEY_CUSTOM) return null;
    const inherited =
      draft.model === null || draft.model === undefined || draft.model === "";
    const fallbacks = draft.fallback_models ?? [];
    if (!inherited && (draft.model === value || fallbacks.includes(value))) {
      return null;
    }
    return value;
  }

  /** Common Add condition for the template and handler. */
  modelSelectionValid(): boolean {
    return this.validModelAdd() !== null;
  }

  /** Ordered model chain: primary first, then fallback selectors in their
   *  existing order. `null` is the inherit placeholder for the primary
   *  slot only and is never serialized into fallback_models. */
  modelChain(): (string | null)[] {
    const draft = this.editDraft();
    if (!draft) return [];
    const primary =
      draft.model === null || draft.model === undefined || draft.model === ""
        ? null
        : draft.model;
    return [primary, ...(draft.fallback_models ?? [])];
  }

  /** Add the current picker selection to the ordered chain. Inherit
   *  becomes the primary slot (preserving the previous primary as the
   *  first fallback) and never enters fallback_models as a sentinel. */
  addSelectedModel(): void {
    if (!this.editorMutationAllowed()) return;
    const target = this.validModelAdd();
    if (!target) return;
    if (target === MODEL_KEY_INHERIT) {
      this.addInheritPrimary();
      return;
    }
    if (this.addModelValue(target) && this.modelSelection() === MODEL_KEY_CUSTOM) {
      this.modelCustomInput.set("");
    }
  }

  private addInheritPrimary(): void {
    const draft = this.editDraft();
    if (!draft || !draft.model) return;
    const fallbacks = draft.fallback_models ?? [];
    this.editDraft.set({
      ...draft,
      model: null,
      fallback_models: [draft.model, ...fallbacks],
    });
  }

  private addModelValue(value: string): boolean {
    const draft = this.editDraft();
    if (!draft) return false;
    if (!value || value === MODEL_KEY_INHERIT || value === MODEL_KEY_CUSTOM) return false;
    const fallbacks = draft.fallback_models ?? [];
    if (draft.model === null || draft.model === undefined || draft.model === "") {
      const existing = fallbacks.indexOf(value);
      const nextFallbacks =
        existing >= 0 ? fallbacks.filter((_, i) => i !== existing) : [...fallbacks];
      this.editDraft.set({ ...draft, model: value, fallback_models: nextFallbacks });
      return true;
    }
    if (draft.model === value || fallbacks.includes(value)) return false;
    this.editDraft.set({ ...draft, fallback_models: [...fallbacks, value] });
    return true;
  }

  /** Move one chain row up (-1) or down (+1) with the keyboard/buttons. */
  moveModel(index: number, delta: number): void {
    if (!delta) return;
    this.reorderModelChain(index, index + delta);
  }

  /** CDK drag-drop handler for the same ordered chain. */
  dropModel(event: CdkDragDrop<unknown>): void {
    this.reorderModelChain(event.previousIndex, event.currentIndex);
  }

  private reorderModelChain(from: number, to: number): void {
    if (!this.editorMutationAllowed()) return;
    const draft = this.editDraft();
    if (!draft) return;
    const chain = this.modelChain();
    if (from < 0 || from >= chain.length || to < 0 || to >= chain.length) return;
    if (from === to) return;
    if (chain[from] === null) return;
    const next = chain.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    const primary = next.length > 0 ? next[0] : null;
    const fallbacks = next
      .slice(1)
      .filter((value): value is string => value !== null);
    this.editDraft.set({ ...draft, model: primary, fallback_models: fallbacks });
  }

  /** Remove a chain row. Removing the primary promotes the first fallback
   *  (or returns to Inherit when the chain becomes empty). The inherit
   *  placeholder itself is not removable. */
  removeModelAt(index: number): void {
    if (!this.editorMutationAllowed()) return;
    const draft = this.editDraft();
    if (!draft) return;
    const chain = this.modelChain();
    if (index < 0 || index >= chain.length) return;
    if (index === 0 && chain[0] === null) return;
    const next = chain.slice();
    next.splice(index, 1);
    const primary = next.length > 0 ? next[0] : null;
    const fallbacks = next
      .slice(1)
      .filter((value): value is string => value !== null);
    this.editDraft.set({ ...draft, model: primary, fallback_models: fallbacks });
  }

  /** Dedup-sorted union of every model id the UI
   *  can suggest. The list is derived from three
   *  sources, in priority order:
   *
   *  1. `discoveredModels()` — the registry's
   *     last-cached discovery result.
   *  2. `agents().map(a => a.model)` — every
   *     model id any loaded canonical agent uses.
   *     Catches the case where the user has not
   *     run discovery yet but already has agents
   *     with known model ids.
   *  3. The current draft's `model` — even if it
   *     is unknown to the discovery cache / the
   *     other agents, the user's draft is always
   *     selectable so they do not lose the value
   *     they typed.
   *
   *  The result is sorted case-sensitively (the
   *  wire model id is the canonical string; the
   *  search input is case-insensitive but the
   *  rendered list is sorted canonically). UNKNOWN
   *  model ids the user typed are preserved
   *  verbatim — the lib rejects invalid model
   *  strings only at save time. */
  modelOptions(): string[] {
    const draft = this.editDraft();
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (m: string | null | undefined) => {
      if (!m) return;
      if (seen.has(m)) return;
      seen.add(m);
      out.push(m);
    };
    for (const m of this.discoveredModels()) push(m);
    for (const a of this.agents()) push(a.model);
    if (draft) push(draft.model);
    out.sort();
    return out;
  }

  /** Display label for a model option in the editor's picker. */
  modelOptionLabel(m: string): string {
    const label = this.modelSelectorLabel(m);
    const current = this.editDraft()?.model;
    if (m === current) return `${label} (selected)`;
    return label;
  }

  /** Label for a model selector: the selector verbatim plus the
   *  `(default)` marker for a base selector whose model also
   *  offers named variants. */
  modelSelectorLabel(m: string): string {
    return this.modelHasVariants(m) ? `${m} (default)` : m;
  }

  private modelHasVariants(selector: string): boolean {
    if (selector.includes("#")) return false;
    const prefix = `${selector}#`;
    return this.modelOptions().some((m) => m.startsWith(prefix));
  }

  /** True when the filtered base list is empty. */
  modelOptionsEmpty(): boolean {
    return this.filteredModelGroups().length === 0;
  }

  /** Current fallback list. Missing/legacy `fallback_models` is treated
   *  as empty without rewriting the draft; the order and any existing
   *  duplicates are preserved verbatim. */
  fallbackModels(): string[] {
    return this.editDraft()?.fallback_models ?? [];
  }

  /** Editor title. The "New agent" arm fires when
   *  the editor was opened via `beginNewAgent` /
   *  `load_new_agent_for_edit` (the context's
   *  `original_name` is `null`). The "Edit agent"
   *  arm fires for any other open. The "Agent"
   *  label is intentional — the user is editing
   *  the metadata, the title is the lifecycle
   *  name, not the agent's name. */
  editorTitle(): string {
    const ctx = this.editContext();
    if (!ctx) return "Agente";
    return ctx.original_name === null ? "Nuevo agente" : "Editar agente";
  }

  /** Header sub-line. Carries the agent's name
   *  (editable) and the dirty marker. Pulled out
   *  of the template so the static-template test
   *  can pin the contract (title comes from
   *  `editorTitle`, name comes from the draft,
   *  dirty marker is a separate `<span>`). */
  editorDirtyLabel(): string {
    return this.isEditDirty() ? "● sin guardar" : "";
  }

  onEditPrompt(value: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    this.editDraft.set({ ...d, prompt: value });
  }

  onEditMode(value: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    this.editDraft.set({ ...d, mode: value });
  }

  permissionValue(d: AgentEditDto, key: string): string | undefined {
    return ownValue(d.permissions, key);
  }

  onEditPermissionChange(key: string, value: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    const next = emptyRecord<string>();
    for (const [existingKey, existingValue] of Object.entries(d.permissions)) {
      if (existingKey !== key) next[existingKey] = existingValue;
    }
    if (value !== "(unset)") {
      next[key] = value;
    }
    this.editDraft.set({ ...d, permissions: next });
  }

  /** Add a free-form permission row. The lib will reject
   *  unknown keys at save time with its standard
   *  "unknown permission key" error, which the backend
   *  surfaces verbatim into `editError`. The frontend
   *  preserves the draft so the user can fix the key. */
  addPermissionKey(key: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    const trimmed = key.trim();
    if (!trimmed) return;
    if (ownValue(d.permissions, trimmed) !== undefined) return;
    const next = emptyRecord<string>();
    for (const [existingKey, existingValue] of Object.entries(d.permissions)) {
      next[existingKey] = existingValue;
    }
    next[trimmed] = "ask";
    this.editDraft.set({ ...d, permissions: next });
  }

  removePermissionKey(key: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    const next = emptyRecord<string>();
    for (const [existingKey, existingValue] of Object.entries(d.permissions)) {
      if (existingKey !== key) next[existingKey] = existingValue;
    }
    this.editDraft.set({ ...d, permissions: next });
  }

  /** Returns the merged permission keys for the editor:
   *  known keys first (so the dropdown renders in a stable
   *  order), then any extra keys the loaded draft carries
   *  but are not in the known list. The known-key list
   *  itself is the lib's `PERMISSION_KEYS` projection the
   *  backend returns on every `permission_keys` call; the
   *  frontend does not maintain a parallel list. */
  editPermissionKeys(): string[] {
    const d = this.editDraft();
    if (!d) return [];
    const known = this.knownPermissionKeys();
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const k of known) {
      if (ownValue(d.permissions, k) !== undefined) {
        ordered.push(k);
        seen.add(k);
      }
    }
    for (const k of Object.keys(d.permissions)) {
      if (!seen.has(k)) ordered.push(k);
    }
    return ordered;
  }

  /** True if the known-key set already contains this key —
   *  used to hide the `+` button for keys that are
   *  already rendered. */
  isKnownPermission(key: string): boolean {
    return this.knownPermissionKeys().includes(key);
  }

  /** Values the lib accepts for a permission key.
   *  Closed set: `allow` / `ask` / `deny`. Mirrors
   *  `agenthd::agent::PermissionAction`. */
  permissionActions(): string[] {
    return ["allow", "ask", "deny"];
  }

  /** Known permission keys the editor can add via the
   *  dropdown (excludes the keys already present so the
   *  user never adds the same key twice). */
  availableKnownPermissionKeys(): string[] {
    const d = this.editDraft();
    if (!d) return this.knownPermissionKeys().slice();
    return this.knownPermissionKeys().filter(
      (k) => ownValue(d.permissions, k) === undefined,
    );
  }

  /** Two-step confirmation helper. First preference is
   *  the browser / WebView's native `confirm()` — it is
   *  available in the runtime Tauri uses today and matches
   *  the TUI editor's "are you sure" semantics. When the
   *  native dialog is unavailable (e.g. in a `node --test`
   *  harness without a DOM), the helper falls back to an
   *  inline two-step "click Discard again" arm. The
   *  fallback auto-clears after 5 seconds so a stray
   *  click does not get stuck. The directive specifically
   *  asked for an inline fallback rather than a dialog
   *  plugin so the GUI stays plug-in free. */
  private async confirmDiscard(message: string): Promise<boolean> {
    try {
      if (typeof globalThis.confirm === "function") {
        // `confirm()` is available in the WebView2 /
        // WebKitGTK runtime Tauri uses; keep it on a
        // single line so a test can monkey-patch it
        // cleanly if needed.
        return globalThis.confirm(message);
      }
    } catch {
      // `confirm()` may throw in a non-DOM context;
      // fall through to the inline two-step arm.
    }
    return this.armInlineConfirm();
  }

  /** Inline two-step Discard confirmation. The
   *  first click on Discard arms the confirm; the
   *  second click within 5 seconds confirms; the
   *  timer auto-disarms so a stray click cannot get
   *  stuck. Arming Discard does NOT disarm a
   *  pending action confirmation — the action
   *  confirmation has its own `actionConfirmTimer`. */
  private armInlineConfirm(): Promise<boolean> {
    if (this.dirtyConfirmArmed()) {
      // Second click within the arm window: confirm.
      this.disarmInlineConfirm();
      return Promise.resolve(true);
    }
    this.dirtyConfirmArmed.set(true);
    this.armDiscardTimer();
    return Promise.resolve(false);
  }

  /** Clear the Discard confirmation arm. */
  private disarmInlineConfirm(): void {
    this.dirtyConfirmArmed.set(false);
    if (this.dirtyConfirmTimer !== null) {
      clearTimeout(this.dirtyConfirmTimer);
      this.dirtyConfirmTimer = null;
    }
  }

  /** (Re-)arm the Discard auto-disarm timer.
   *  The timer is `unref()`-ed so a 5-second wait
   *  does NOT keep a `node --test` loop alive past
   *  the test's actual completion. In the WebView2
   *  runtime the timer fires normally; the
   *  `unref()` call is a no-op there. */
  private armDiscardTimer(): void {
    if (this.dirtyConfirmTimer !== null) {
      clearTimeout(this.dirtyConfirmTimer);
    }
    this.dirtyConfirmTimer = setTimeout(() => {
      this.dirtyConfirmArmed.set(false);
      this.dirtyConfirmTimer = null;
    }, 5000);
    // `unref()` is a Node.js extension that keeps
    // the timer from holding the loop open. The
    // browser's `setTimeout` returns a `number`,
    // not a `NodeJS.Timeout`, so the cast needs
    // to go through `unknown` to satisfy the
    // production build's strict type check.
    if (this.dirtyConfirmTimer !== null) {
      const t = this.dirtyConfirmTimer as unknown as { unref?: () => void };
      if (typeof t.unref === "function") t.unref();
    }
  }

  /** Drop the editor state without prompting. Used after a
   *  successful save and from `discardEditor` after the user
   *  has confirmed. */
  private closeEditor(): void {
    this.editActionConfirm.set(null);
    this.editing.set(null);
    this.editDraft.set(null);
    this.editContext.set(null);
    this.editOriginal.set(null);
    this.editError.set(null);
    this.modelSearchTerm.set("");
    this.modelCustomInput.set("");
    this.modelSelection.set("");
  }

  /** Sync the editor <dialog> open/close state with the
   *  `editing()` / `editDraft()` signals. Idempotent:
   *  the body reads the dialog's actual `open` state
   *  into `editorDialogNativeOpen` so `showModal()` is
   *  NEVER called twice in a row and `close()` is NEVER
   *  called on an already-closed dialog. The hook is
   *  driven by an `afterRenderEffect` that re-runs on
   *  any change to `editing()` / `editDraft()` /
   *  the dialog viewChild signal — Angular's signal-
   *  based reactivity guarantees the effect runs AFTER
   *  Angular has flushed the rendered DOM, so the
   *  dialog element is guaranteed to exist when the
   *  callback fires (an absent dialog short-circuits
   *  cleanly; the next effect run re-tries).
   *
   *  Exceptions from `showModal` are surfaced via the
   *  `editError` signal so the user can see why the
   *  dialog did not open; the `editorDialogNativeOpen`
   *  flag is NOT flipped on failure so the next sync
   *  re-tries. `close()` failures are non-fatal (a
   *  dialog that already closed itself through the
   *  native cancel path leaves the flag out of sync;
   *  the next sync corrects it).
   *
   *  On open, the first meaningful input is the name
   *  field — focus moves there after a microtask so the
   *  dialog is fully rendered before the focus call.
   *  On close, the captured opener is re-focused (if any)
   *  so the keyboard flow returns to the agents list.
   *  The opener capture is a synchronous handler on the
   *  trigger button; no `document.activeElement` fallback
   *  is used because the test harness runs without a DOM
   *  and the contract is purely the captured-currentTarget
   *  path. */
  private syncEditorDialog(): void {
    const ref = this.editorDialog();
    const dialog = ref?.nativeElement;
    if (!dialog) return;
    // Native Escape can close before the next Angular render. Consult the DOM,
    // not the cached flag, so an immediate reopen still calls showModal.
    this.editorDialogNativeOpen = dialog.open;
    const shouldBeOpen = this.editing() !== null && this.editDraft() !== null;
    if (shouldBeOpen && !this.editorDialogNativeOpen) {
      try {
        dialog.showModal();
      } catch (e) {
        this.editError.set(`No se pudo abrir el editor: ${this.toMessage(e)}`);
        return;
      }
      this.editorDialogNativeOpen = true;
      this.editorModalOpen.set(true);
      // Move focus to the name input. Microtask is
      // enough — the dialog is already in the top
      // layer by the time the promise resolves.
      queueMicrotask(() => {
        const nameInput = dialog.querySelector<HTMLInputElement>("#edit-agent-name");
        if (nameInput && document.activeElement !== nameInput) {
          try {
            nameInput.focus();
          } catch {
            // ignore
          }
        }
      });
    } else if (!shouldBeOpen && this.editorDialogNativeOpen) {
      try {
        dialog.close();
      } catch {
        // ignore
      }
      this.editorDialogNativeOpen = false;
      this.editorModalOpen.set(false);
      // Return focus to the opener so the user does
      // not lose context. The opener is the button
      // the user clicked to open the editor; if it
      // is no longer in the DOM (e.g. the agents
      // list refreshed) the focus call is skipped.
      const opener = this.editorOpener;
      this.editorOpener = null;
      if (opener && document.body.contains(opener)) {
        try {
          opener.focus();
        } catch {
          // ignore
        }
      }
    }
    this.editorModalOpen.set(dialog.open);
  }

  onDialogClose(): void {
    // A queued close event from the previous cycle must not clear a reopened modal.
    if (this.editorDialog()?.nativeElement.open) return;
    this.editorDialogNativeOpen = false;
    this.editorModalOpen.set(false);
  }

  /** Capture the opener button when the user clicks
   *  Edit or New. The handler is wired on the
   *  trigger button in the template as
   *  `(click)="captureOpener($event)"` so the
   *  handler runs BEFORE the `openEditor` /
   *  `beginNewAgent` call. The captured element is
   *  the only path that re-focuses on close; the
   *  test harness reads the handler name to verify
   *  the wiring. */
  captureOpener(event: Event): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    // The button itself is the most common case; if
    // the user clicked an SVG / text child, walk up
    // to the enclosing button. The template binds
    // the click on the `<button>` element, so this
    // guard is defensive — the click event's
    // currentTarget (if we used it) would be the
    // button too, but we use `target` to keep the
    // harness simple.
    const button = target.closest("button") ?? target;
    this.editorOpener = button instanceof HTMLElement ? button : null;
  }

  /** Native <dialog> `cancel` event — fired when the
   *  user presses Escape, which would otherwise
   *  close the dialog bypassing the dirty-draft
   *  guard. We ALWAYS intercept and route through
   *  `discardEditor` so the same dirty-confirm
   *  flow used for the explicit Discard button is
   *  applied. The `cancel` event is `cancelable`;
   *  `preventDefault()` keeps the dialog open while
   *  the confirmation is pending. After a successful
   *  `discardEditor`, the editor signals flip, the
   *  `afterRenderEffect` sync closes the dialog.
   *  The `cancel` event does NOT bubble as a `click`,
   *  so the backdrop click handler and the cancel
   *  handler never fire on the same gesture. */
  onDialogCancel(event: Event): void {
    event.preventDefault();
    void this.discardEditor();
  }

  /** Backdrop click handler. A native <dialog>'s `click`
   *  bubbles when the user clicks anywhere inside or on
   *  the dialog itself (padding, borders, empty
   *  regions). To distinguish "inside the dialog"
   *  from "outside the dialog (backdrop)", the handler
   *  requires BOTH:
   *
   *    1. `event.target === dialog` (a click on the
   *       dialog element itself, e.g. its padding or
   *       borders — clicks on children target the
   *       child, NOT the dialog, so child clicks NEVER
   *       close the dialog).
   *
   *    2. The pointer coordinates
   *       (`event.clientX` / `event.clientY`) are
   *       OUTSIDE the dialog's `getBoundingClientRect()`
   *       (a click on the dialog's padding sits INSIDE
   *       the rect — that is a padding click, not a
   *       backdrop click, and the dialog must NOT
   *       close).
   *
   *  When both conditions hold, the click is treated
   *  as a backdrop click. The click routes through
   *  `discardEditor()` so the same dirty-draft guard
   *  used by the explicit Discard button and the
   *  Escape key is enforced. A click while
   *  `busy`/`editSaving`/`startPending`/`activeJob`
   *  is in flight is ignored — those gates block the
   *  close buttons in the footer, so they must also
   *  block the backdrop close (a partial cancel /
   *  save in flight must NOT be undone by a stray
   *  click on the backdrop).
   *
   *  The native `<dialog>` `cancel` event (Escape key)
   *  is a SEPARATE handler that ALWAYS intercepts and
   *  routes through `discardEditor()`; the `cancel`
   *  event does not bubble as a `click`, so the two
   *  paths never fire on the same gesture. */
  onDialogBackdropClick(event: MouseEvent): void {
    const ref = this.editorDialog();
    const dialog = ref?.nativeElement;
    if (!dialog) return;
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const insideRect =
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom;
    if (insideRect) return;
    // Backdrop click: route through the dirty-draft
    // guard. `discardEditor` returns silently when
    // the editor is busy / saving / a job is running.
    if (this.busy() || this.editSaving() || this.startPending() || this.activeJob()) {
      return;
    }
    void this.discardEditor();
  }

  /**
   * Seed the draft once from the first Settings load.
   * Ready and Stale prefill; Empty and Error leave the buffer
   * alone. Never runs again — the user might be mid-edit.
   */
  private seedDraftFrom(response: SettingsResponse): void {
    if (this.draftSeeded) return;
    const s = response.status;
    if (s.kind === "ready") {
      this.checkoutPath.set(s.checkout_path);
      this.draftSeeded = true;
    } else if (s.kind === "stale") {
      this.checkoutPath.set(s.raw_path);
      this.draftSeeded = true;
    }
  }

  /** Private read-only command call. No lock here. */
  private loadSettings(): Promise<SettingsResponse> {
    return invoke<SettingsResponse>("settings_status");
  }

  /** Private read-only command call. No lock here. */
  private loadAgents(): Promise<AgentsList> {
    return invoke<AgentsList>("list_agents");
  }

  /** Fetch Settings, update signals, seed the draft if first time.
   *  Never runs while the editor is open (the editor owns its
   *  own context — a settings refresh here would not affect
   *  the editor's draft but could mask a `checkout_path`
   *  drift). */
  private settingsCheckoutPath(response: SettingsResponse | null): string | null {
    const status = response?.status;
    if (!status) return null;
    if (status.kind === "ready") return status.checkout_path;
    if (status.kind === "stale") return status.raw_path;
    return null;
  }

  private currentReadyCheckoutPath(): string | null {
    const status = this.settings()?.status;
    return status?.kind === "ready" ? status.checkout_path : null;
  }

  private invalidatePostSaveSyncNoticeForCheckout(checkoutPath: string | null): void {
    const notice = this.postSaveSyncNotice();
    if (notice && notice.checkoutPath !== checkoutPath) {
      this.postSaveSyncNotice.set(null);
    }
  }

  private async loadSettingsIntoState(): Promise<void> {
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    const mySettingsMutation = this.settingsMutationGeneration;
    this.settingsLoading.set(true);
    this.settingsError.set(null);
    try {
      const response = await this.loadSettings();
      if (
        myGen !== this.generation ||
        myConn !== this.connectionGeneration ||
        mySettingsMutation !== this.settingsMutationGeneration ||
        this.destinationSaving() ||
        this.skillDestinationSaving()
      ) {
        return;
      }
      const destinations = this.requireDestinationList(
        response.destinations ?? [],
        "cargar los destinos de agentes",
      );
      const skillDestinations = this.requireDestinationList(
        response.skill_destinations ?? [],
        "cargar los destinos de skills",
      );
      const previousSettings = this.settings();
      const checkoutChanged =
        previousSettings !== null &&
        this.settingsCheckoutPath(previousSettings) !==
          this.settingsCheckoutPath(response);
      this.invalidatePostSaveSyncNoticeForCheckout(this.settingsCheckoutPath(response));
      this.settings.set(response);
      this.seedDraftFrom(response);
      this.checkoutDirectory.set(response.checkout_directory ?? null);
      this.destinationSuggestions.set(response.suggestions ?? []);
      this.applyDestinations(destinations, checkoutChanged);
      this.applySkillDestinations(skillDestinations, checkoutChanged);
    } catch (e) {
      if (
        myGen !== this.generation ||
        myConn !== this.connectionGeneration ||
        mySettingsMutation !== this.settingsMutationGeneration ||
        this.destinationSaving() ||
        this.skillDestinationSaving()
      ) {
        return;
      }
      this.settingsError.set(this.toMessage(e));
      this.settings.set(null);
      this.checkoutDirectory.set(null);
      this.destinationSuggestions.set([]);
      this.applySkillDestinations([], false);
    } finally {
      if (myGen === this.generation && myConn === this.connectionGeneration) this.settingsLoading.set(false);
    }
  }

  /** Fetch Agents, update signals. The list lives in the
   *  background even while the editor is open: the user
   *  sees the row they are editing with the editor, and
   *  the rest of the list as read-only summaries. The
   *  editor's own draft is kept separate, so a refresh
   *  cannot overwrite it. */
  private async loadAgentsIntoState(): Promise<void> {
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    this.agentsLoading.set(true);
    this.agentsError.set(null);
    try {
      const list = await this.loadAgents();
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.agents.set(list.agents);
      this.agentsError.set(list.error);
    } catch (e) {
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.agentsError.set(this.toMessage(e));
      this.agents.set([]);
    } finally {
      if (myGen === this.generation && myConn === this.connectionGeneration) this.agentsLoading.set(false);
    }
  }

  /** Spanish label for a real directory state reported by the backend. */
  directoryStateLabel(state: DirectoryState | null | undefined): string {
    if (!state) return "Sin verificar";
    switch (state.kind) {
      case "available":
        return "Disponible";
      case "missing":
        return "Inexistente";
      case "inaccessible":
        return "Inaccesible";
    }
  }

  directoryStateKind(state: DirectoryState | null | undefined): string {
    return state?.kind ?? "unknown";
  }

  directoryStateReason(state: DirectoryState | null | undefined): string {
    return state?.kind === "inaccessible" ? state.reason : "";
  }

  checkoutDirectoryLabel(): string {
    return this.directoryStateLabel(this.checkoutDirectory());
  }

  checkoutDirectoryKind(): string {
    return this.directoryStateKind(this.checkoutDirectory());
  }

  checkoutDirectoryTitle(): string {
    return this.directoryStateReason(this.checkoutDirectory());
  }

  destinationDirectoryLabel(destination: DestinationDto): string {
    return this.directoryStateLabel(destination.directory_state);
  }

  destinationDirectoryKind(destination: DestinationDto): string {
    return this.directoryStateKind(destination.directory_state);
  }

  destinationDirectoryTitle(destination: DestinationDto): string {
    return this.directoryStateReason(destination.directory_state);
  }

  /** Drop stale agent plans and action confirmations after the configured
   *  checkout changes; skills state is untouched. */
  private invalidateAgentPlansForCheckoutChange(): void {
    this.destinationGeneration += 1;
    this.plans.update((views) =>
      this.preservePlanViews(
        views,
        (entry) => entry.request.kind === "sync_agents",
        () => true,
      ),
    );
    this.syncDiffs.set({});
    this.syncConfirmArmed.set(null);
    this.overwriteConfirm.set(null);
    this.removalConfirm.set(null);
    this.syncResults.set({});
    this.postSaveSyncNotice.set(null);
  }

  // ===========================================================================
  // D3 long-job commands.
  // ===========================================================================

  /** Start a safe `SyncAgents` job. One click for a registered
   *  destination: the backend never deletes `remove` rows and never
   *  overwrites conflicts, so the safe path needs no confirmation.
   *  Refuses while the editor is open, another job is active or the
   *  connection is read-only. Legacy string calls with no registered
   *  destinations keep the old two-step confirmation for harness
   *  callers; the UI always passes the exact destination object. */
  async startSyncAgents(destination: string | DestinationDto): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.syncAllActive()) return;
    if (this.reloadRequired() !== null) return;
    if (this.editing()) {
      this.editError.set(
        "Cierra el editor (guarda o descarta) antes de sincronizar.",
      );
      return;
    }
    const match =
      typeof destination === "string"
        ? this.destinations().find((d) => d.name === destination)
        : undefined;
    const selected: SyncDestinationSelection =
      typeof destination === "string"
        ? match
          ? { name: match.name, path: match.path }
          : { name: destination, path: "" }
        : { name: destination.name, path: destination.path };
    const listed = this.destinations().some(
      (d) => d.name === selected.name && d.path === selected.path,
    );
    // Legacy string callers with no path only exist for confirmation
    // contract tests; never dispatch an unbound destination.
    if (selected.path === "") {
      const armed = this.syncConfirmArmed();
      if (!armed || armed.name !== selected.name) {
        this.disarmAllActionConfirms();
        this.syncConfirmArmed.set(selected);
        this.armActionConfirmTimer();
        return;
      }
      this.disarmAllActionConfirms();
      await this.startRequest({
        kind: "sync_agents",
        destination: selected.name,
        destination_path: "",
      } as OperationRequest);
      return;
    }
    // A stale or unregistered destination must never be dispatched.
    if (!listed) {
      this.disarmAllActionConfirms();
      return;
    }
    this.disarmAllActionConfirms();
    await this.startRequest({
      kind: "sync_agents",
      destination: selected.name,
      destination_path: selected.path,
    } as OperationRequest);
  }

  /** True while a sequential "Sincronizar todo" run owns the job slot. */
  private canRunSyncAll(): boolean {
    return (
      this.mutationsEnabled() &&
      !this.busy() &&
      !this.startPending() &&
      !this.activeJob() &&
      !this.syncAllActive() &&
      this.editing() === null &&
      this.reloadRequired() === null
    );
  }

  /** Sequential "Sincronizar todo": snapshot the active tab's exact
   *  destinations and sync one at a time. Agents dispatch `sync_agents`;
   *  Skills dispatch `install_skills` with destination+path (no `skill`,
   *  i.e. the whole destination). The next op_start waits for the previous
   *  terminal snapshot; a blocked gate, start rejection, failed job, row
   *  error or cancellation stops the queue and leaves the rest unstarted. */
  async startSyncAll(): Promise<void> {
    if (!this.canRunSyncAll()) return;
    const resource: SyncTab = this.syncTab();
    const sourceDestinations = this.activeSyncDestinations();
    const snapshotDestinations = sourceDestinations.map((destination) => ({
      name: destination.name,
      path: destination.path,
    }));
    if (snapshotDestinations.length === 0) return;
    this.disarmAllActionConfirms();
    this.jobError.set(null);
    if (resource === "agents") this.syncDiffs.set({});
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    const myRun = ++this.syncQueueRun;
    this.syncAllActive.set(true);
    this.syncQueue.set({
      resource,
      total: snapshotDestinations.length,
      completed: 0,
      current: null,
      remaining: snapshotDestinations.map((d) => d.name),
      finish: "running",
      error: null,
    });
    try {
      for (let index = 0; index < snapshotDestinations.length; index += 1) {
        const destination = snapshotDestinations[index];
        if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
        if (myRun !== this.syncQueueRun) return;
        if (
          !this.mutationsEnabled() ||
          this.reloadRequired() !== null ||
          this.busy() ||
          this.startPending() ||
          this.activeJob() ||
          this.editing() !== null
        ) {
          this.finishSyncQueue(
            "failed",
            "La cola se detuvo porque la aplicación está en modo de solo lectura u ocupada.",
          );
          return;
        }
        const stillRegistered =
          resource === "agents"
            ? this.destinationIsRegistered(destination.name, destination.path)
            : this.skillDestinationIsRegistered(destination.name, destination.path);
        if (!stillRegistered) {
          this.finishSyncQueue(
            "failed",
            `El destino \`${destination.name}\` cambió; repite la sincronización.`,
          );
          return;
        }
        const remaining = snapshotDestinations
          .slice(index + 1)
          .map((d) => d.name);
        this.syncQueue.update((queue) =>
          queue
            ? { ...queue, current: destination.name, remaining }
            : queue,
        );
        const outcome = await this.runQueuedSync(
          destination,
          resource,
          myGen,
          myConn,
        );
        if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
        if (myRun !== this.syncQueueRun) return;
        if (outcome.kind === "aborted") {
          this.finishSyncQueue(outcome.finish, outcome.error);
          return;
        }
        const terminal = outcome.job;
        if (terminal.finish === "cancelled") {
          this.finishSyncQueue("cancelled", null);
          return;
        }
        const report =
          resource === "agents"
            ? terminal.report?.kind === "sync_agents"
              ? terminal.report
              : null
            : terminal.report?.kind === "install_skills"
              ? terminal.report
              : null;
        const rowError = (report?.outcomes ?? []).some((outcome) => !outcome.ok);
        const finishError = terminal.finish === "failed" ? terminal.error : null;
        if (terminal.finish === "failed" || rowError) {
          this.finishSyncQueue(
            "failed",
            finishError ?? `La sincronización de \`${destination.name}\` terminó con errores.`,
          );
          return;
        }
        this.syncQueue.update((queue) =>
          queue
            ? {
                ...queue,
                completed: queue.completed + 1,
                current: null,
              }
            : queue,
        );
      }
      this.finishSyncQueue("completed", null);
    } finally {
      if (
        myRun === this.syncQueueRun &&
        myGen === this.generation &&
        myConn === this.connectionGeneration
      ) {
        this.syncAllActive.set(false);
        this.drainTerminalRefresh();
      }
    }
  }

  private finishSyncQueue(
    finish: "completed" | "failed" | "cancelled",
    error: string | null,
  ): void {
    this.syncQueue.update((queue) =>
      queue ? { ...queue, finish, current: null, error } : queue,
    );
  }

  private settleQueuedSyncAttempt(
    attempt: QueuedSyncAttempt,
    outcome: QueuedSyncOutcome,
  ): void {
    if (attempt.settled) return;
    attempt.settled = true;
    if (this.syncQueueAttempt === attempt) this.syncQueueAttempt = null;
    attempt.resolve(outcome);
  }

  private async runQueuedSync(
    destination: { name: string; path: string },
    resource: SyncTab,
    myGen: number,
    myConn: number,
  ): Promise<QueuedSyncOutcome> {
    if (myGen !== this.generation || myConn !== this.connectionGeneration) {
      return { kind: "aborted", finish: "cancelled", error: null };
    }
    let resolver: ((outcome: QueuedSyncOutcome) => void) | null = null;
    const terminalPromise = new Promise<QueuedSyncOutcome>((resolve) => {
      resolver = resolve;
    });
    const attempt: QueuedSyncAttempt = {
      resource,
      destination: destination.name,
      destination_path: destination.path,
      jobId: null,
      earlyJobIds: [],
      earlyTerminal: null,
      settled: false,
      resolve: (outcome) => resolver?.(outcome),
    };
    this.syncQueueAttempt = attempt;
    try {
      const request: OperationRequest =
        resource === "agents"
          ? {
              kind: "sync_agents",
              destination: destination.name,
              destination_path: destination.path,
            }
          : {
              kind: "install_skills",
              destination: destination.name,
              destination_path: destination.path,
            };
      const started = await this.startRequest(request);
      // A disconnect, retry or job substitution may have aborted the attempt
      // while op_start was in flight. Return the already-settled outcome
      // instead of launching anything else or waiting forever.
      if (attempt.settled || this.syncQueueAttempt !== attempt) {
        return await terminalPromise;
      }
      if (started.kind !== "started") {
        return {
          kind: "aborted",
          finish: "failed",
          error: this.jobError() ?? `No se pudo iniciar la sincronización de ${destination.name}.`,
        };
      }
      attempt.jobId = started.jobId;
      // Any job observed before the official reply must be the same id;
      // otherwise a different job substituted ours (even with the same
      // destination) and the queue must abort.
      const sawOtherJob = attempt.earlyJobIds.some(
        (jobId) => jobId !== started.jobId,
      );
      if (sawOtherJob) {
        this.abortSyncQueue(
          "failed",
          "Otro trabajo reemplazó la sincronización en curso.",
        );
        return await terminalPromise;
      }
      if (attempt.earlyTerminal) {
        const early = attempt.earlyTerminal;
        attempt.earlyTerminal = null;
        if (early.id !== started.jobId) {
          this.abortSyncQueue(
            "failed",
            "El resultado recibido pertenece a otro trabajo; repite la sincronización.",
          );
          return await terminalPromise;
        }
        this.settleQueuedSyncAttempt(attempt, { kind: "terminal", job: early });
      }
      return await terminalPromise;
    } finally {
      if (this.syncQueueAttempt === attempt) this.syncQueueAttempt = null;
    }
  }

  /** Observe every accepted job snapshot to detect substitution before the
   *  start reply and to capture an early terminal event without guessing by
   *  destination. */
  private observeQueuedSyncJob(job: JobSnapshot | null): void {
    const attempt = this.syncQueueAttempt;
    if (!attempt) return;
    if (job === null) {
      if (attempt.jobId !== null) {
        this.abortSyncQueue(
          "failed",
          "El trabajo de sincronización se perdió; repite la sincronización.",
        );
      }
      return;
    }
    if (attempt.jobId !== null) {
      if (job.id !== attempt.jobId) {
        this.abortSyncQueue(
          "failed",
          "Otro trabajo reemplazó la sincronización en curso.",
        );
      }
      return;
    }
    if (!attempt.earlyJobIds.includes(job.id)) {
      attempt.earlyJobIds.push(job.id);
    }
  }

  /** Correlate a terminal snapshot with the queued attempt by the exact
   *  job_id returned from op_start. A terminal before the reply is captured
   *  only when its kind/destination/scope matches the queued request; a
   *  different id aborts the queue. */
  private resolveQueuedSync(job: JobSnapshot): void {
    if (job.phase !== "finished") return;
    const attempt = this.syncQueueAttempt;
    if (!attempt) return;
    if (attempt.jobId === null) {
      const request = job.request;
      if (attempt.resource === "agents") {
        if (request.kind !== "sync_agents") return;
        if (
          request.destination === attempt.destination &&
          request.destination_path === attempt.destination_path &&
          (request.agent === undefined || request.agent === null || request.agent === "")
        ) {
          attempt.earlyTerminal = job;
        }
        return;
      }
      if (request.kind !== "install_skills") return;
      if (
        request.destination === attempt.destination &&
        request.destination_path === attempt.destination_path &&
        (request.skill === undefined || request.skill === null || request.skill === "")
      ) {
        attempt.earlyTerminal = job;
      }
      return;
    }
    if (job.id !== attempt.jobId) {
      this.abortSyncQueue(
        "failed",
        "Otro trabajo reemplazó la sincronización en curso.",
      );
      return;
    }
    this.settleQueuedSyncAttempt(attempt, { kind: "terminal", job });
  }

  /** True when the conflict-overwrite controls must stay disabled.
   *  Mirrors the existing Sync/Skills/Tool mutation locks: no explicit
   *  conflict action may bypass editor ownership, an in-flight job, a
   *  pending start, a busy refresh or a read-only connection. */
  conflictActionsBlocked(): boolean {
    return (
      !this.mutationsEnabled() ||
      this.busy() ||
      this.startPending() ||
      this.activeJob() ||
      this.syncAllActive() ||
      this.editing() !== null ||
      this.reloadRequired() !== null
    );
  }

  removalActionsBlocked(): boolean {
    return this.conflictActionsBlocked();
  }

  /** Retained Sync results for currently registered exact destinations,
   *  ordered like the destination list so the Sync screen is stable. */
  syncResultEntries(): SyncFlowResult[] {
    const results = this.syncResults();
    const entries: SyncFlowResult[] = [];
    const seen = new Set<string>();
    for (const destination of this.destinations()) {
      const key = syncFlowKey(destination.name, destination.path);
      const result = results[key];
      if (result && !seen.has(key)) {
        entries.push(result);
        seen.add(key);
      }
    }
    return entries;
  }

  /** Exact conflict evidence that is still confirmable: it belongs to
   *  the result's bound destination, that name+path is still registered
   *  in Settings, and the evidence carries a complete plain file/hash
   *  triple. Any reassignment/removal invalidates it. */
  confirmableConflictsFor(result: SyncFlowResult): ConflictEvidence[] {
    if (!this.destinationIsRegistered(result.destination, result.destination_path)) {
      return [];
    }
    const live = this.syncResults()[syncFlowKey(result.destination, result.destination_path)];
    if (!live) return [];
    return live.conflicts.filter(
      (conflict) =>
        conflict.destination === live.destination &&
        conflict.destination_path === live.destination_path &&
        this.destinationIsRegistered(conflict.destination, conflict.destination_path) &&
        this.isConfirmableConflictEvidence(conflict),
    );
  }

  private isConfirmableConflictEvidence(conflict: ConflictEvidence): boolean {
    const filename = typeof conflict.filename === "string" ? conflict.filename : "";
    const sourceHash = typeof conflict.source_hash === "string" ? conflict.source_hash.trim() : "";
    const targetHash = typeof conflict.target_hash === "string" ? conflict.target_hash.trim() : "";
    if (sourceHash.length === 0 || targetHash.length === 0) return false;
    if (filename.length === 0 || filename === "." || filename === "..") return false;
    if (filename.includes("/") || filename.includes("\\") || filename.includes("\0")) return false;
    return filename.endsWith(".md");
  }

  /** The armed overwrite confirmation when it belongs to `result`. */
  overwriteConfirmationFor(result: SyncFlowResult): OverwriteConfirmation | null {
    const armed = this.overwriteConfirm();
    if (!armed) return null;
    return armed.destination === result.destination &&
      armed.destination_path === result.destination_path
      ? armed
      : null;
  }

  /** Count real outcome rows without inventing success: conflict
   *  skips are separate from other skips, and any `!ok` row is an
   *  error regardless of its action string. */
  outcomeSummary(outcomes: RowOutcome[]): SyncOutcomeSummary {
    const summary: SyncOutcomeSummary = {
      installed: 0,
      updated: 0,
      skipped: 0,
      conflicts: 0,
      errors: 0,
      unchanged: 0,
      resolved: 0,
      removed: 0,
      released: 0,
      other: 0,
    };
    for (const row of outcomes) {
      const action = (row.action ?? "").trim().toLowerCase();
      if (!row.ok || action === "error") {
        summary.errors += 1;
        continue;
      }
      switch (action) {
        case "installed":
        case "force installed":
          summary.installed += 1;
          break;
        case "updated":
          summary.updated += 1;
          break;
        case "skipped":
          if (row.conflict === true) {
            summary.conflicts += 1;
          } else {
            summary.skipped += 1;
          }
          break;
        case "conflict":
          summary.conflicts += 1;
          break;
        case "kept":
          summary.unchanged += 1;
          break;
        case "resolved":
          summary.resolved += 1;
          break;
        case "removed":
          summary.removed += 1;
          break;
        case "released":
          summary.released += 1;
          break;
        default:
          summary.other += 1;
          break;
      }
    }
    return summary;
  }

  /** First click: arm explicit confirmation for ONE conflict. No wire
   *  call is issued until `confirmOverwriteArmed` revalidates the exact
   *  destination/file/hashes against the retained result. */
  armOverwriteConflict(result: SyncFlowResult, conflict: ConflictEvidence): void {
    if (this.conflictActionsBlocked()) return;
    const current = this.syncResults()[syncFlowKey(result.destination, result.destination_path)];
    if (
      !current ||
      !this.destinationIsRegistered(result.destination, result.destination_path)
    ) {
      this.overwriteConfirm.set(null);
      return;
    }
    const still = current.conflicts.find(
      (candidate) =>
        candidate.filename === conflict.filename &&
        candidate.source_hash === conflict.source_hash &&
        candidate.target_hash === conflict.target_hash &&
        candidate.destination === result.destination &&
        candidate.destination_path === result.destination_path &&
        this.isConfirmableConflictEvidence(candidate),
    );
    if (!still) {
      this.overwriteConfirm.set(null);
      return;
    }
    this.disarmAllActionConfirms();
    this.overwriteConfirm.set({
      destination: result.destination,
      destination_path: result.destination_path,
      conflicts: [{ ...still }],
      scope: "one",
    });
    this.armActionConfirmTimer();
  }

  /** First click for "overwrite all": capture every currently
   *  confirmable conflict for this exact destination. */
  armOverwriteAll(result: SyncFlowResult): void {
    if (this.conflictActionsBlocked()) return;
    const conflicts = this.confirmableConflictsFor(result);
    if (conflicts.length === 0) {
      this.overwriteConfirm.set(null);
      return;
    }
    this.disarmAllActionConfirms();
    this.overwriteConfirm.set({
      destination: result.destination,
      destination_path: result.destination_path,
      conflicts: conflicts.map((conflict) => ({ ...conflict })),
      scope: "all",
    });
    this.armActionConfirmTimer();
  }

  cancelOverwriteConfirm(): void {
    this.overwriteConfirm.set(null);
  }

  private destinationIsRegistered(name: string, path: string): boolean {
    return this.destinations().some(
      (destination) => destination.name === name && destination.path === path,
    );
  }

  /** Revalidate an armed confirmation against the live retained result
   *  and registered destinations before any `op_start` is issued. Any
   *  changed file/hash/list returns null so stale evidence is refused
   *  without dispatching. */
  private validateOverwriteConfirmation(
    armed: OverwriteConfirmation,
  ): ConflictEvidence[] | null {
    if (!this.destinationIsRegistered(armed.destination, armed.destination_path)) {
      return null;
    }
    if (armed.conflicts.length === 0) return null;
    const result = this.syncResults()[syncFlowKey(armed.destination, armed.destination_path)];
    if (!result) return null;
    if (armed.scope === "all") {
      const current = this.confirmableConflictsFor(result);
      if (current.length !== armed.conflicts.length) return null;
    }
    const valid: ConflictEvidence[] = [];
    for (const armedConflict of armed.conflicts) {
      const live = result.conflicts.find(
        (candidate) =>
          candidate.filename === armedConflict.filename &&
          candidate.source_hash === armedConflict.source_hash &&
          candidate.target_hash === armedConflict.target_hash &&
          candidate.destination === armed.destination &&
          candidate.destination_path === armed.destination_path &&
          this.isConfirmableConflictEvidence(candidate),
      );
      if (!live) return null;
      valid.push({ ...live });
    }
    return valid;
  }

  /** Second click: explicit confirmation dispatches exactly the
   *  captured conflict evidence through `ResolveSyncConflicts`. A stale
   *  destination, result, file list or hash disarms without writing. */
  async confirmOverwriteArmed(): Promise<void> {
    if (this.conflictActionsBlocked()) return;
    const armed = this.overwriteConfirm();
    if (!armed) return;
    const valid = this.validateOverwriteConfirmation(armed);
    if (!valid) {
      this.overwriteConfirm.set(null);
      return;
    }
    this.overwriteConfirm.set(null);
    this.cancelActionConfirmTimer();
    await this.startRequest({
      kind: "resolve_sync_conflicts",
      destination: armed.destination,
      destination_path: armed.destination_path,
      conflicts: valid.map((conflict) => ({
        filename: conflict.filename,
        source_hash: conflict.source_hash,
        target_hash: conflict.target_hash,
      })),
    });
  }

  /** The armed removal confirmation when it belongs to `result`. */
  removalConfirmationFor(result: SyncFlowResult): RemovalConfirmation | null {
    const armed = this.removalConfirm();
    if (!armed) return null;
    return armed.destination === result.destination &&
      armed.destination_path === result.destination_path
      ? armed
      : null;
  }

  private isConfirmableRemovalEvidence(removal: RemovalEvidence): boolean {
    const filename = typeof removal.filename === "string" ? removal.filename : "";
    const targetHash = typeof removal.target_hash === "string" ? removal.target_hash.trim() : "";
    const ownedHash = typeof removal.owned_hash === "string" ? removal.owned_hash.trim() : "";
    if (targetHash.length === 0 || ownedHash.length === 0) return false;
    if (filename.length === 0 || filename === "." || filename === "..") return false;
    if (filename.includes("/") || filename.includes("\\") || filename.includes("\0")) return false;
    return filename.endsWith(".md");
  }

  /** Exact removal evidence still confirmable for this result. It must
   *  belong to the bound destination, stay registered with the same path
   *  and carry a complete plain file/hash pair. */
  confirmableRemovalsFor(result: SyncFlowResult): RemovalEvidence[] {
    if (!this.destinationIsRegistered(result.destination, result.destination_path)) {
      return [];
    }
    const live = this.syncResults()[syncFlowKey(result.destination, result.destination_path)];
    if (!live) return [];
    return live.removals.filter(
      (removal) =>
        removal.destination === live.destination &&
        removal.destination_path === live.destination_path &&
        this.destinationIsRegistered(removal.destination, removal.destination_path) &&
        this.isConfirmableRemovalEvidence(removal),
    );
  }

  /** First click: arm the explicit list confirmation for one removal. */
  armRemoval(result: SyncFlowResult, removal: RemovalEvidence): void {
    if (this.removalActionsBlocked()) return;
    const current = this.syncResults()[syncFlowKey(result.destination, result.destination_path)];
    if (
      !current ||
      !this.destinationIsRegistered(result.destination, result.destination_path)
    ) {
      this.removalConfirm.set(null);
      return;
    }
    const still = current.removals.find(
      (candidate) =>
        candidate.filename === removal.filename &&
        candidate.target_hash === removal.target_hash &&
        candidate.owned_hash === removal.owned_hash &&
        candidate.destination === result.destination &&
        candidate.destination_path === result.destination_path &&
        this.isConfirmableRemovalEvidence(candidate),
    );
    if (!still) {
      this.removalConfirm.set(null);
      return;
    }
    this.disarmAllActionConfirms();
    this.removalConfirm.set({
      destination: result.destination,
      destination_path: result.destination_path,
      removals: [{ ...still }],
      scope: "one",
    });
    this.armActionConfirmTimer();
  }

  /** First click for "delete all": capture every currently confirmable
   *  removal for this exact destination as an explicit list. */
  armAllRemovals(result: SyncFlowResult): void {
    if (this.removalActionsBlocked()) return;
    const removals = this.confirmableRemovalsFor(result);
    if (removals.length === 0) {
      this.removalConfirm.set(null);
      return;
    }
    this.disarmAllActionConfirms();
    this.removalConfirm.set({
      destination: result.destination,
      destination_path: result.destination_path,
      removals: removals.map((removal) => ({ ...removal })),
      scope: "all",
    });
    this.armActionConfirmTimer();
  }

  cancelRemovalConfirm(): void {
    this.removalConfirm.set(null);
  }

  /** Revalidate an armed removal list against the live retained result
   *  and exact destination registration before dispatch. */
  private validateRemovalConfirmation(
    armed: RemovalConfirmation,
  ): RemovalEvidence[] | null {
    if (!this.destinationIsRegistered(armed.destination, armed.destination_path)) {
      return null;
    }
    if (armed.removals.length === 0) return null;
    const result = this.syncResults()[syncFlowKey(armed.destination, armed.destination_path)];
    if (!result) return null;
    if (armed.scope === "all") {
      const current = this.confirmableRemovalsFor(result);
      if (current.length !== armed.removals.length) return null;
    }
    const valid: RemovalEvidence[] = [];
    for (const armedRemoval of armed.removals) {
      const live = result.removals.find(
        (candidate) =>
          candidate.filename === armedRemoval.filename &&
          candidate.target_hash === armedRemoval.target_hash &&
          candidate.owned_hash === armedRemoval.owned_hash &&
          candidate.destination === armed.destination &&
          candidate.destination_path === armed.destination_path &&
          this.isConfirmableRemovalEvidence(candidate),
      );
      if (!live) return null;
      valid.push({ ...live });
    }
    return valid;
  }

  /** Second click: dispatch exactly the explicitly listed removal evidence
   *  through `ConfirmSyncRemovals`. Stale evidence disarms without writing. */
  async confirmRemovalArmed(): Promise<void> {
    if (this.removalActionsBlocked()) return;
    const armed = this.removalConfirm();
    if (!armed) return;
    const valid = this.validateRemovalConfirmation(armed);
    if (!valid) {
      this.removalConfirm.set(null);
      return;
    }
    this.removalConfirm.set(null);
    this.cancelActionConfirmTimer();
    await this.startRequest({
      kind: "confirm_sync_removals",
      destination: armed.destination,
      destination_path: armed.destination_path,
      removals: valid.map((removal) => ({
        filename: removal.filename,
        target_hash: removal.target_hash,
        owned_hash: removal.owned_hash,
      })),
    });
  }

  // ---------------------------------------------------------------------------
  // Explicit skill removal confirmations. Mirrors Agents: one-click sync
  // never deletes; only exact evidence selected from a result can be
  // confirmed, after revalidating destination/checkout/name/hashes.
  // ---------------------------------------------------------------------------

  private isSafeSkillName(name: unknown): name is string {
    if (typeof name !== "string") return false;
    if (name.length === 0 || name === "." || name === "..") return false;
    return !name.includes("/") && !name.includes("\\") && !name.includes("\0");
  }

  private isConfirmableSkillRemovalEvidence(
    removal: SkillRemovalEvidence,
    live: SkillFlowResult,
  ): boolean {
    if (!removal || typeof removal !== "object") return false;
    if (!this.isSafeSkillName(removal.name)) return false;
    const targetHash =
      typeof removal.target_hash === "string" ? removal.target_hash.trim() : "";
    const ownedHash =
      typeof removal.owned_hash === "string" ? removal.owned_hash.trim() : "";
    const checkoutPath =
      typeof removal.checkout_path === "string" ? removal.checkout_path : "";
    if (targetHash.length === 0 || ownedHash.length === 0 || checkoutPath.length === 0) {
      return false;
    }
    if (
      removal.destination !== live.destination ||
      removal.destination_path !== live.destination_path
    ) {
      return false;
    }
    if (!this.skillDestinationIsRegistered(removal.destination, removal.destination_path)) {
      return false;
    }
    const currentCheckout = this.currentReadyCheckoutPath();
    if (currentCheckout === null || checkoutPath !== currentCheckout) return false;
    if (live.checkout_path !== null && live.checkout_path !== checkoutPath) return false;
    return true;
  }

  skillRemovalConfirmationFor(result: SkillFlowResult): SkillRemovalConfirmation | null {
    const armed = this.skillRemovalConfirm();
    if (!armed) return null;
    return armed.destination === result.destination &&
      armed.destination_path === result.destination_path
      ? armed
      : null;
  }

  confirmableSkillRemovalsFor(result: SkillFlowResult): SkillRemovalEvidence[] {
    if (!this.skillDestinationIsRegistered(result.destination, result.destination_path)) {
      return [];
    }
    const live = this.skillResults()[syncFlowKey(result.destination, result.destination_path)];
    if (!live) return [];
    return live.removals.filter(
      (removal) =>
        removal.destination === live.destination &&
        removal.destination_path === live.destination_path &&
        this.isConfirmableSkillRemovalEvidence(removal, live),
    );
  }

  armSkillRemoval(result: SkillFlowResult, removal: SkillRemovalEvidence): void {
    if (this.removalActionsBlocked()) return;
    const live = this.skillResults()[syncFlowKey(result.destination, result.destination_path)];
    if (
      !live ||
      !this.skillDestinationIsRegistered(result.destination, result.destination_path) ||
      !this.isConfirmableSkillRemovalEvidence(removal, live)
    ) {
      this.skillRemovalConfirm.set(null);
      return;
    }
    const still = live.removals.find(
      (candidate) =>
        candidate.name === removal.name &&
        candidate.target_hash === removal.target_hash &&
        candidate.owned_hash === removal.owned_hash &&
        candidate.checkout_path === removal.checkout_path &&
        candidate.destination === result.destination &&
        candidate.destination_path === result.destination_path &&
        this.isConfirmableSkillRemovalEvidence(candidate, live),
    );
    if (!still) {
      this.skillRemovalConfirm.set(null);
      return;
    }
    this.disarmAllActionConfirms();
    this.skillRemovalConfirm.set({
      checkout_path: still.checkout_path,
      destination: still.destination,
      destination_path: still.destination_path,
      removals: [{ ...still }],
      scope: "one",
    });
    this.armActionConfirmTimer();
  }

  armAllSkillRemovals(result: SkillFlowResult): void {
    if (this.removalActionsBlocked()) return;
    const removals = this.confirmableSkillRemovalsFor(result);
    if (removals.length === 0) {
      this.skillRemovalConfirm.set(null);
      return;
    }
    const first = removals[0];
    this.disarmAllActionConfirms();
    this.skillRemovalConfirm.set({
      checkout_path: first.checkout_path,
      destination: result.destination,
      destination_path: result.destination_path,
      removals: removals.map((removal) => ({ ...removal })),
      scope: "all",
    });
    this.armActionConfirmTimer();
  }

  cancelSkillRemovalConfirm(): void {
    this.skillRemovalConfirm.set(null);
  }

  private validateSkillRemovalConfirmation(
    armed: SkillRemovalConfirmation,
  ): SkillRemovalEvidence[] | null {
    if (!this.skillDestinationIsRegistered(armed.destination, armed.destination_path)) {
      return null;
    }
    if (armed.removals.length === 0) return null;
    const currentCheckout = this.currentReadyCheckoutPath();
    if (currentCheckout === null || armed.checkout_path !== currentCheckout) return null;
    const result = this.skillResults()[syncFlowKey(armed.destination, armed.destination_path)];
    if (!result) return null;
    if (result.checkout_path !== null && result.checkout_path !== armed.checkout_path) {
      return null;
    }
    if (armed.scope === "all") {
      const current = this.confirmableSkillRemovalsFor(result);
      if (current.length !== armed.removals.length) return null;
    }
    const valid: SkillRemovalEvidence[] = [];
    for (const armedRemoval of armed.removals) {
      const live = result.removals.find(
        (candidate) =>
          candidate.name === armedRemoval.name &&
          candidate.target_hash === armedRemoval.target_hash &&
          candidate.owned_hash === armedRemoval.owned_hash &&
          candidate.checkout_path === armed.checkout_path &&
          candidate.destination === armed.destination &&
          candidate.destination_path === armed.destination_path &&
          this.isConfirmableSkillRemovalEvidence(candidate, result),
      );
      if (!live) return null;
      valid.push({ ...live });
    }
    return valid;
  }

  async confirmSkillRemovalArmed(): Promise<void> {
    if (this.removalActionsBlocked()) return;
    const armed = this.skillRemovalConfirm();
    if (!armed) return;
    const valid = this.validateSkillRemovalConfirmation(armed);
    if (!valid) {
      this.skillRemovalConfirm.set(null);
      return;
    }
    this.skillRemovalConfirm.set(null);
    this.cancelActionConfirmTimer();
    await this.startRequest({
      kind: "confirm_skill_removals",
      checkout_path: armed.checkout_path,
      destination: armed.destination,
      destination_path: armed.destination_path,
      removals: valid.map((removal) => ({
        name: removal.name,
        target_hash: removal.target_hash,
        owned_hash: removal.owned_hash,
      })),
    });
  }

  // ---------------------------------------------------------------------------
  // Read-only on-demand diffs and per-destination Sync view helpers.
  // ---------------------------------------------------------------------------

  planViewFor(resource: SyncTab, destination: DestinationDto): PlanView | null {
    const prefix = resource === "agents" ? "destination:" : "skill-destination:";
    return this.plans()[`${prefix}${destination.name}`] ?? null;
  }

  destinationPlanView(destination: DestinationDto): PlanView | null {
    return this.planViewFor("agents", destination);
  }

  skillDestinationPlanView(destination: DestinationDto): PlanView | null {
    return this.planViewFor("skills", destination);
  }

  activePlanView(destination: DestinationDto): PlanView | null {
    return this.planViewFor(this.syncTab(), destination);
  }

  syncResultFor(destination: DestinationDto): SyncFlowResult | null {
    return (
      this.syncResults()[syncFlowKey(destination.name, destination.path)] ?? null
    );
  }

  skillResultFor(destination: DestinationDto | null | undefined): SkillFlowResult | null {
    if (!destination) return null;
    return (
      this.skillResults()[syncFlowKey(destination.name, destination.path)] ?? null
    );
  }

  lastSyncLabelFor(resource: SyncTab, destination: DestinationDto): string {
    const finishedAt =
      resource === "agents"
        ? this.syncResultFor(destination)?.syncFinishedAt ?? null
        : this.skillResultFor(destination)?.finishedAt ?? null;
    if (finishedAt === null) return "Sin sincronizaciones todavía";
    return `Última sincronización: ${new Date(finishedAt).toLocaleString("es")}`;
  }

  lastSyncLabel(destination: DestinationDto): string {
    return this.lastSyncLabelFor("agents", destination);
  }

  /** Unified plan status vocabulary for Agents and Skills. */
  planStatusLabel(status: string): string {
    switch ((status ?? "").trim().toLowerCase()) {
      case "not installed":
      case "install":
        return "Nuevo";
      case "up to date":
        return "Synced";
      case "update available":
      case "update":
        return "Actualizable";
      case "adopt":
        return "Adoptable";
      case "conflict":
        return "Conflicto";
      case "remove":
        return "Para eliminar";
      case "preserve modified":
        return "Modificado (se conserva)";
      case "ghost":
        return "Registro sin archivos";
      case "unowned":
        return "Sin gestionar";
      default:
        return status;
    }
  }

  planSummary(destination: DestinationDto, resource: SyncTab = this.syncTab()): {
    total: number;
    notInstalled: number;
    upToDate: number;
    updateAvailable: number;
    conflicts: number;
    removals: number;
    preserved: number;
    unowned: number;
    other: number;
  } {
    const summary = {
      total: 0,
      notInstalled: 0,
      upToDate: 0,
      updateAvailable: 0,
      conflicts: 0,
      removals: 0,
      preserved: 0,
      unowned: 0,
      other: 0,
    };
    const view = this.planViewFor(resource, destination);
    const rows = view?.plan?.rows ?? [];
    summary.total = rows.length;
    for (const row of rows) {
      switch ((row.status ?? "").trim().toLowerCase()) {
        case "not installed":
        case "install":
          summary.notInstalled += 1;
          break;
        case "up to date":
          summary.upToDate += 1;
          break;
        case "update available":
        case "update":
        case "adopt":
          summary.updateAvailable += 1;
          break;
        case "conflict":
          summary.conflicts += 1;
          break;
        case "remove":
          summary.removals += 1;
          break;
        case "preserve modified":
          summary.preserved += 1;
          break;
        case "unowned":
        case "ghost":
          summary.unowned += 1;
          break;
        default:
          summary.other += 1;
          break;
      }
    }
    return summary;
  }

  outcomeActionLabel(action: string): string {
    switch ((action ?? "").trim().toLowerCase()) {
      case "installed":
      case "force installed":
        return "Instalado";
      case "adopted":
        return "Adoptado";
      case "updated":
        return "Actualizado";
      case "skipped":
        return "Omitido";
      case "kept":
        return "Sin cambios";
      case "conflict":
        return "Conflicto";
      case "error":
        return "Error";
      case "resolved":
        return "Resuelto";
      case "removed":
        return "Eliminado";
      case "released":
        return "Liberado";
      case "cleaned":
        return "Limpiado";
      default:
        return action;
    }
  }

  diffStateFor(destination: DestinationDto, filename: string): SyncDiffState | null {
    return (
      this.syncDiffs()[syncDiffKey(destination.name, destination.path, filename)] ??
      null
    );
  }

  private syncPlanRowFor(
    destination: DestinationDto,
    filename: string,
  ): OperationPlan["rows"][number] | null {
    const view = this.destinationPlanView(destination);
    if (!view?.plan) return null;
    return view.plan.rows.find((row) => row.name === filename) ?? null;
  }

  private samePlanRowVersion(
    left: OperationPlan["rows"][number],
    right: OperationPlan["rows"][number],
  ): boolean {
    return (
      left.name === right.name &&
      left.status === right.status &&
      (left.source_hash ?? null) === (right.source_hash ?? null) &&
      (left.target_hash ?? null) === (right.target_hash ?? null)
    );
  }

  /** Validate a diff response against the exact requested binding and plan
   *  row version. Returns an error message or null when it matches. */
  private validateSyncDiffResponse(
    destination: DestinationDto,
    expectedRow: OperationPlan["rows"][number],
    response: SyncDiffResponse | null,
  ): string | null {
    if (!response || typeof response !== "object") {
      return "La respuesta de diferencias no es válida.";
    }
    if (
      response.destination !== destination.name ||
      response.destination_path !== destination.path ||
      response.filename !== expectedRow.name
    ) {
      return "La diferencia no corresponde al archivo o destino solicitado.";
    }
    if (
      typeof response.diff !== "string" ||
      response.status !== expectedRow.status ||
      (response.source_hash ?? null) !== (expectedRow.source_hash ?? null) ||
      (response.target_hash ?? null) !== (expectedRow.target_hash ?? null)
    ) {
      return "La diferencia no corresponde a la versión actual del plan; actualiza antes de verla.";
    }
    return null;
  }

  /** On-demand read-only diff. First click loads; clicking the open row
   *  closes it. Never fetches automatically. */
  async toggleSyncDiff(
    destination: DestinationDto,
    filename: string,
  ): Promise<void> {
    if (!this.mutationsEnabled() || this.busy() || this.syncAllActive()) return;
    if (!filename.endsWith(".md")) return;
    const key = syncDiffKey(destination.name, destination.path, filename);
    const existing = this.syncDiffs()[key];
    if (existing?.loading) return;
    if (existing?.open && existing.data && !existing.error) {
      this.syncDiffs.update((diffs) => ({
        ...diffs,
        [key]: { ...existing, open: false },
      }));
      return;
    }
    if (
      !this.destinationIsRegistered(destination.name, destination.path) ||
      !this.syncPlanRowFor(destination, filename)
    ) {
      return;
    }
    const expectedRow = this.syncPlanRowFor(destination, filename)!;
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    const myDest = this.destinationGeneration;
    this.syncDiffs.update((diffs) => ({
      ...diffs,
      [key]: {
        destination: destination.name,
        destination_path: destination.path,
        filename,
        loading: true,
        error: null,
        data: null,
        open: true,
      },
    }));
    try {
      const response = await invoke<SyncDiffResponse>("sync_diff", {
        destination: destination.name,
        destinationPath: destination.path,
        filename,
      });
      if (
        myGen !== this.generation ||
        myConn !== this.connectionGeneration ||
        myDest !== this.destinationGeneration
      ) {
        return;
      }
      const validation = this.validateSyncDiffResponse(
        destination,
        expectedRow,
        response,
      );
      const liveRow = this.syncPlanRowFor(destination, filename);
      const stale =
        validation !== null ||
        !this.destinationIsRegistered(destination.name, destination.path) ||
        liveRow === null ||
        !this.samePlanRowVersion(liveRow, expectedRow);
      this.syncDiffs.update((diffs) => ({
        ...diffs,
        [key]: {
          destination: destination.name,
          destination_path: destination.path,
          filename,
          loading: false,
          error: stale
            ? validation ??
              "La diferencia quedó obsoleta porque el plan o el destino cambió; actualiza."
            : null,
          data: stale ? null : response,
          open: true,
        },
      }));
    } catch (e) {
      if (
        myGen !== this.generation ||
        myConn !== this.connectionGeneration ||
        myDest !== this.destinationGeneration
      ) {
        return;
      }
      this.syncDiffs.update((diffs) => ({
        ...diffs,
        [key]: {
          destination: destination.name,
          destination_path: destination.path,
          filename,
          loading: false,
          error: this.toMessage(e),
          data: null,
          open: true,
        },
      }));
    }
  }

  /** Shared mutation gate for Skills shortcuts, destination sync and
   *  removal confirmation actions. */
  skillsSyncBlocked(): boolean {
    return (
      !this.mutationsEnabled() ||
      this.skillDestinations().length === 0 ||
      this.busy() ||
      this.startPending() ||
      this.activeJob() ||
      this.syncAllActive() ||
      this.editing() !== null ||
      this.reloadRequired() !== null
    );
  }

  /** True only for a fresh skills plan bound to the exact destination and
   *  configured checkout, with every row carrying the same identity. */
  private skillDestinationPlanCurrent(destination: DestinationDto): boolean {
    if (!this.skillDestinationIsRegistered(destination.name, destination.path)) {
      return false;
    }
    const view = this.skillDestinationPlanView(destination);
    if (!view || view.loading || view.error || view.checkoutMismatch === true) {
      return false;
    }
    const plan = view.plan;
    if (!plan || plan.kind !== "install_skills") return false;
    if (
      plan.destination !== destination.name ||
      plan.destination_path !== destination.path
    ) {
      return false;
    }
    if (
      plan.rows.some(
        (row) =>
          row.destination !== destination.name ||
          row.destination_path !== destination.path,
      )
    ) {
      return false;
    }
    const liveCheckout = this.currentReadyCheckoutPath();
    if (liveCheckout !== null && plan.checkout_path !== liveCheckout) return false;
    return true;
  }

  /** A skill shortcut can sync only a source-present row from the fresh
   *  plan; source-absent Remove/Ghost/Preserve rows stay disabled. */
  skillRowSyncBlocked(destination: DestinationDto, name: string): boolean {
    if (this.skillsSyncBlocked() || !this.isSafeSkillName(name)) return true;
    if (!this.skillDestinationPlanCurrent(destination)) return true;
    const live = this.skillDestinationPlanView(destination)?.plan?.rows.find(
      (candidate) =>
        candidate.name === name &&
        candidate.destination === destination.name &&
        candidate.destination_path === destination.path,
    );
    if (!live) return true;
    const sourceHash = typeof live.source_hash === "string" ? live.source_hash.trim() : "";
    const sourcePath = typeof live.source_path === "string" ? live.source_path.trim() : "";
    return sourceHash.length === 0 || sourcePath.length === 0;
  }

  private resolveSkillDestination(
    destination: string | DestinationDto | undefined,
  ): DestinationDto | undefined {
    if (destination === undefined) {
      return this.skillDestinations().length === 1
        ? this.skillDestinations()[0]
        : undefined;
    }
    if (typeof destination === "string") {
      return this.skillDestinations().find(
        (candidate) => candidate.name === destination,
      );
    }
    return this.skillDestinations().find(
      (candidate) =>
        candidate.name === destination.name && candidate.path === destination.path,
    );
  }

  private clearSkillRemovalConfirmationFor(
    destination: DestinationDto,
    skillName?: string,
  ): void {
    const armed = this.skillRemovalConfirm();
    if (
      armed !== null &&
      armed.destination === destination.name &&
      armed.destination_path === destination.path &&
      (skillName === undefined ||
        armed.removals.some((removal) => removal.name === skillName))
    ) {
      this.skillRemovalConfirm.set(null);
    }
  }

  /** Start an `InstallSkills` job for one exact source-present skill row
   *  bound to a registered destination. One click: the backend never
   *  deletes remove rows and never overwrites conflicts. With several
   *  destinations the caller must pass the explicit destination. */
  async startSyncSkill(
    name: string,
    destination?: string | DestinationDto,
  ): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.syncAllActive()) return;
    if (this.reloadRequired() !== null) return;
    if (this.editing()) {
      this.editError.set(
        "Cierra el editor (guarda o descarta) antes de sincronizar.",
      );
      return;
    }
    if (!this.isSafeSkillName(name)) return;
    const selected = this.resolveSkillDestination(destination);
    if (!selected) return;
    if (!this.skillDestinationIsRegistered(selected.name, selected.path)) return;
    if (this.skillRowSyncBlocked(selected, name)) return;
    this.syncConfirmArmed.set(null);
    this.toolConfirmArmed.set(null);
    this.clearSkillRemovalConfirmationFor(selected, name);
    await this.startRequest({
      kind: "install_skills",
      destination: selected.name,
      destination_path: selected.path,
      skill: name,
    } as OperationRequest);
  }

  /** Start a whole-destination `InstallSkills` job (no `skill` field)
   *  bound to the exact registered skills destination. One click; removals
   *  are only reported as evidence, never deleted automatically. */
  async startSyncSkillsDestination(
    destination: string | DestinationDto,
  ): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.syncAllActive()) return;
    if (this.reloadRequired() !== null) return;
    if (this.editing()) {
      this.editError.set(
        "Cierra el editor (guarda o descarta) antes de sincronizar.",
      );
      return;
    }
    const selected = this.resolveSkillDestination(destination);
    if (!selected) return;
    if (!this.skillDestinationIsRegistered(selected.name, selected.path)) return;
    this.disarmAllActionConfirms();
    await this.startRequest({
      kind: "install_skills",
      destination: selected.name,
      destination_path: selected.path,
    } as OperationRequest);
  }

  /** Sync tab card action: route to the active tab's one-click destination
   *  sync. */
  async startSyncDestination(destination: DestinationDto): Promise<void> {
    if (this.syncTab() === "agents") {
      await this.startSyncAgents(destination);
    } else {
      await this.startSyncSkillsDestination(destination);
    }
  }

  /** Start an `InstallTool` job for the catalog row's
   *  tool id. The action refuses when the editor is
   *  open. The confirmation captures the row's
   *  `tool_id`: clicking another row mid-arm disarms
   *  the prior arm so only the second click on the
   *  SAME tool_id confirms. */
  async startInstallTool(toolId: string): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.syncAllActive()) return;
    if (this.editing()) {
      this.editError.set(
        "close the editor (save or discard) before installing a tool",
      );
      return;
    }
    if (!toolId) return;
    if (this.toolConfirmArmed() !== toolId) {
      this.disarmAllActionConfirms();
      this.toolConfirmArmed.set(toolId);
      this.armActionConfirmTimer();
      return;
    }
    this.disarmAllActionConfirms();
    await this.startRequest({
      kind: "install_tool",
      tool_id: toolId,
    } as OperationRequest);
  }

  /** Start a `DiscoverModels` job. Discovery is allowed
   *  while the editor is open (the result is advisory);
   *  the editor's save gate blocks until any in-flight
   *  discovery reaches a terminal snapshot. Discovery
   *  has NO destructive confirmation — it does not
   *  write to the checkout, it only reads. */
  async startDiscoverModels(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    if (this.startPending()) return;
    if (this.activeJob()) return;
    if (this.syncAllActive()) return;
    this.discoveryError.set(null);
    await this.startRequest(
      { kind: "discover_models" } as OperationRequest,
    );
  }

  /** Cancel the active long job. The action is a
   *  no-op when no job is in flight OR when a start
   *  is still pending (no `jobId` is known yet — the
   *  start's running event will land through the same
   *  listener path). The cancel button is gated by
   *  `activeJob()` / `activeJobId()` (the job id the
   *  reducer installed, not a separately-tracked
   *  pending id). Public: usable while `busy()` is
   *  `true` IF `startPending` is `false` (a Refresh /
   *  Cancel issued between `op_start` and its reply
   *  must reach the registry so the panel can recover
   *  the latest snapshot). Cancel is also reachable
   *  while `mutationsEnabled` is `false` if a job is
   *  currently known to be running — the user must
   *  be able to stop a job even when the connection
   *  is otherwise unhealthy.
   *
   *  `activeJobId()` returns the latest view's job
   *  id, which can be a retained finished-job id
   *  if the user clicked cancel after the
   *  terminal landed. The in-method check uses
   *  `isJobRunning()` (derived from the latest
   *  view's `phase === "running"`) to refuse the
   *  call when the job is not actually running —
   *  the registry would reject the cancel as
   *  `unknown_job` and surface a redundant
   *  job-error. The directive: the cancel
   *  button is disabled when the job is not
   *  running, so the in-method check is a
   *  belt-and-braces guard for the disabled
   *  binding (a stale snapshot between a
   *  click and the in-method check would
   *  otherwise slip through). */
  async cancelActiveJob(): Promise<void> {
    if (this.cancelInflight()) return;
    if (this.reloadRequired() !== null) return;
    if (!this.streamHealthy()) return;
    if (!this.isJobRunning()) return;
    const jobId = this.activeJobId();
    if (!jobId) return;
    this.cancelInflight.set(true);
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const view = await invoke<CurrentView>("op_cancel", { jobId });
      if (myGen !== this.generation) return;
      const result = this.applyCurrentView(view, myGen, myConn);
      if (result === "invalid") {
        // The wire reply was malformed; the reducer
        // already flipped `mutationsEnabled` to
        // `false` and surfaced `connectionError`.
        // The current job's state is on the listener
        // path (or on the pre-invoke snapshot) —
        // either way, the user must hit Retry to
        // recover. The cancel `invoke` itself
        // succeeded; only the response was bad, so
        // the cancel is treated as "best-effort
        // accepted" — we do NOT surface a redundant
        // job error.
      }
    } catch (e) {
      if (myGen !== this.generation) return;
      if (myConn !== this.connectionGeneration) return;
      if (isWebInstanceChangedError(e)) {
        this.markReloadRequired(this.toMessage(e));
        return;
      }
      // Surface the cancel rejection on the Job
      // panel's error stream (not `editError` —
      // cancel is a registry-global action that
      // happens regardless of editor state). The
      // helper below normalises the wire-shape to a
      // stable string.
      this.jobError.set(this.toOperationMessage(e));
      await this.recoverFromOperationReject(myGen, myConn);
    } finally {
      if (myGen === this.generation && myConn === this.connectionGeneration) {
        this.cancelInflight.set(false);
        this.drainTerminalRefresh();
      }
    }
  }

  /** Refresh the operation state by re-issuing
   *  `op_current`. The registry's latest snapshot is the
   *  recovery fallback for any missed event; the user
   *  can hit this button explicitly when a panel looks
   *  stale. Public: usable while a job is running
   *  (status is always available) AND during a
   *  pending start (the latest snapshot can settle
   *  an uncertain `op_start` reply). Reachable while
   *  `mutationsEnabled` is `false` (status is a
   *  read-only operation that the user can fire any
   *  time the listener is healthy); but the user
   *  MUST NOT have mutations enabled by a status
   *  reply alone — the listener is the wire source
   *  of truth and the only place that re-enables
   *  mutations is a successful `subscribe()` +
   *  valid `op_current` (Retry path). */
  async refreshJobStatus(): Promise<void> {
    if (this.statusInflight()) return;
    if (this.reloadRequired() !== null) return;
    if (!this.streamHealthy()) return;
    this.statusInflight.set(true);
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const view = await invoke<CurrentView>("op_current");
      if (myGen !== this.generation) return;
      this.applyCurrentView(view, myGen, myConn);
    } catch (e) {
      if (myGen !== this.generation) return;
      if (myConn !== this.connectionGeneration) return;
      if (isWebInstanceChangedError(e)) {
        this.markReloadRequired(this.toMessage(e));
        return;
      }
      this.jobError.set(this.toOperationMessage(e));
    } finally {
      if (myGen === this.generation && myConn === this.connectionGeneration) {
        this.statusInflight.set(false);
        this.drainTerminalRefresh();
      }
    }
  }

  /** Shared `op_start` flow used by every Start
   *  action above. The method:
   *
   *  1. Sets `startPending = true` BEFORE the
   *     `invoke` so a second mutation cannot slip in
   *     between the reply and the first event landing.
   *     The flag stays `true` until the reply settles
   *     (accepted, stale, OR rejected) — the
   *     previous design cleared it in `finally`
   *     regardless of which path won, which let a
   *     user click a Start button again while the
   *     registry was still resolving the previous
   *     invoke; a fast double-click could issue two
   *     `op_start` calls and confuse the registry.
   *  2. Issues `invoke("op_start", request)` with the
   *     captured generation + connection-generation
   *     so a late reply (after Retry / destroy) cannot
   *     overwrite the new connection's state.
   *  3. Threads the reply through `applyCurrentView`,
   *     which has its own generation + connection-
   *     generation guards. The `applyCurrentView`
   *     outcome is the source of truth for whether
   *     the registry returned a known state: an
   *     `accepted` or `stale` result means the
   *     reply is a real wire observation; an
   *     `invalid` result means the wire failed
   *     closed.
   *  4. On reject: surfaces the error AND
   *     optionally issues a recovery `op_current`
   *     so the visible state is reconciled before
   *     the user can fire a new start. The
   *     recovery uses the same generation +
   *     connection-generation guards so a Retry
   *     that races the recovery suppresses the
   *     stale reply.
   *  5. Recovery temporarily disables mutations and restores only previously
   *     healthy readiness after a valid reply on the same connection. The
   *     caller releases its flag only while it still owns that connection.
   *
   *  The method does NOT flip the global `busy`: the
   *  cancel / status panel needs to stay reachable
   *  while a start is in flight, and the registry is
   *  single-threaded so two starts cannot overlap. */
  private async startRequest(
    request: OperationRequest,
  ): Promise<StartRequestResult> {
    if (this.startPending()) return { kind: "suppressed" };
    this.startPending.set(true);
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const outcome = await invoke<LongOutcome>("op_start", { request });
      if (myGen !== this.generation) return { kind: "suppressed" };
      if (
        !outcome ||
        typeof outcome.job_id !== "string" ||
        outcome.job_id.length === 0
      ) {
        this.handleConnectionFailure(
          "wire returned a LongOutcome without job_id (desync)",
        );
        return { kind: "invalid" };
      }
      const result = this.applyCurrentView(outcome.view, myGen, myConn);
      if (result === "invalid") {
        // The start reply itself was malformed.
        // The reducer already flipped
        // `mutationsEnabled` to `false` and
        // surfaced `connectionError`. The user
        // must hit Retry to recover. We do NOT
        // also surface a redundant job error —
        // the wire-shape error is more useful.
        return { kind: "invalid" };
      }
      if (result === "suppressed") return { kind: "suppressed" };
      return { kind: "started", jobId: outcome.job_id };
    } catch (e) {
      if (myGen !== this.generation) return { kind: "suppressed" };
      if (myConn !== this.connectionGeneration) return { kind: "suppressed" };
      if (isWebInstanceChangedError(e)) {
        this.markReloadRequired(this.toMessage(e));
        return { kind: "suppressed" };
      }
      // Surface the start rejection on the Job
      // panel. The editor's `editError` is reserved
      // for editor-scoped failures; the registry
      // refuses starts with `OperationError::Busy`
      // / `FailedPreconditions` / `Spawn` that are
      // not editor concerns.
      this.jobError.set(this.toOperationMessage(e));
      // A failed `op_start` may have left the
      // registry in an unknown state. The
      // previous design cleared `startPending`
      // in `finally` and let the user fire a new
      // start against a possibly-stale visible
      // state — a fast double-click could issue
      // two `op_start` calls in parallel. The
      // new design keeps `startPending` true
      // until the recovery `op_current` settles
      // (or the recovery itself fails), so a
      // second click during recovery refuses
      // to re-issue `op_start`. The recovery
      // is best-effort: a Retry that races it
      // (bumps `connectionGeneration`) will
      // suppress the recovery reply, and the
      // Retry's own `subscribe()` + `op_current`
      // path will re-enable mutations only if
      // its own reply is valid. A failed
      // recovery is itself a connection
      // failure — `handleConnectionFailure` is
      // the only place that flips the flag.
      await this.recoverFromOperationReject(myGen, myConn);
      return { kind: "rejected" };
    } finally {
      if (myGen === this.generation && myConn === this.connectionGeneration) {
        this.startPending.set(false);
        this.drainTerminalRefresh();
      }
    }
  }

  /** Reconcile an uncertain Start / Cancel before releasing its caller's flag.
   *  A valid reply can restore readiness, but cannot heal a failed connection. */
  private async recoverFromOperationReject(
    myGen: number,
    myConn: number,
  ): Promise<void> {
    if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
    if (this.reloadRequired() !== null) return;
    if (this.recoveryPending === 0) this.recoveryWasReady = this.mutationsEnabled();
    this.recoveryPending += 1;
    this.mutationsEnabled.set(false);
    try {
      if (!this.subscribed()) {
        this.handleConnectionFailure(
          this.connectionError() ?? "operation rejected; retry to recover",
        );
        return;
      }
      const view = await invoke<CurrentView>("op_current");
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.applyCurrentView(view, myGen, myConn);
    } catch (e) {
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      if (isWebInstanceChangedError(e)) {
        this.markReloadRequired(this.toMessage(e));
        return;
      }
      this.handleConnectionFailure(this.toMessage(e));
    } finally {
      if (myGen === this.generation && myConn === this.connectionGeneration) {
        this.recoveryPending -= 1;
        if (this.recoveryPending === 0 && this.recoveryWasReady &&
            this.subscribed() && this.connectionError() === null) {
          this.mutationsEnabled.set(true);
        }
      }
    }
  }

  /** Disarm every action-specific confirmation. Used
   *  before arming a new one and from the timer. The
   *  Discard confirmation has its own flag and is
   *  independent. */
  private disarmAllActionConfirms(): void {
    this.syncConfirmArmed.set(null);
    this.skillRemovalConfirm.set(null);
    this.toolConfirmArmed.set(null);
    this.overwriteConfirm.set(null);
    this.removalConfirm.set(null);
  }

  /** Cancel the action-confirm auto-disarm timer.
   *  The action confirmations have their own timer
   *  slot so the Discard confirmation's lifetime is
   *  independent — arming one does not disarm the
   *  other. */
  private cancelActionConfirmTimer(): void {
    if (this.actionConfirmTimer !== null) {
      clearTimeout(this.actionConfirmTimer);
      this.actionConfirmTimer = null;
    }
  }

  /** (Re-)arm the action-confirm auto-disarm timer.
   *  Mirrors the Discard confirmation's 5-second
   *  lifetime. The timer is `unref()`-ed so the
   *  `node --test` harness does not stay alive past
   *  a test that armed a confirmation but did not
   *  disarm it explicitly. */
  private armActionConfirmTimer(): void {
    this.cancelActionConfirmTimer();
    this.actionConfirmTimer = setTimeout(() => {
      this.disarmAllActionConfirms();
      this.actionConfirmTimer = null;
    }, 5000);
    // `unref()` is a Node.js extension. See the
    // note in `armDiscardTimer` for the cast.
    if (this.actionConfirmTimer !== null) {
      const t = this.actionConfirmTimer as unknown as { unref?: () => void };
      if (typeof t.unref === "function") t.unref();
    }
  }

  /** Refresh the backend-driven metadata: tool catalog
   *  (`tool_catalog_status`) and known permission keys
   *  (`permission_keys`). The frontend never maintains a
   *  parallel list — the catalog + dropdown render
   *  whatever the backend sent on the last call.
   *
   *  Both calls are awaited via `Promise.allSettled`
   *  so a failing one does not skip the other; the
   *  helper runs under a busy window and clears it in
   *  its own `finally` so the caller never sees a
   *  half-cleared busy. The two failure paths:
   *
   *  - `tool_catalog_status` rejection: keep the
   *    existing `toolCatalog` rows verbatim, surface
   *    the backend's literal text in
   *    `toolCatalogError`. The table keeps the
   *    previous inventory rather than rendering a
   *    fake "not installed" state.
   *  - `permission_keys` rejection: keep the
   *    existing `knownPermissionKeys` list verbatim so
   *    the editor's custom-permission editing keeps
   *    its existing vocabulary intact; surface the
   *    error in `knownPermissionKeysError`.
   *
   *  Public: the caller (`refreshAll` /
   *  `drainTerminalRefresh` / bootstrap) awaits this
   *  so the catalog table / dropdown render the same rows
   *  that the post-installations `CurrentView` would
   *  have described. */
  private async refreshToolsMetadata(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await this.refreshToolsMetadataUnlocked();
    } finally {
      this.busy.set(false);
      this.drainTerminalRefresh();
    }
  }

  /** Apply a discovered model to the editor. The action
   *  only fires when the editor is open AND a discovery
   *  job is **terminal** AND the user picked an item
   *  from the discovered list. The wire `RowOutcome` /
   *  `ToolTerminal` / `DiscoveryTerminal` projection is
   *  hand-off to the `model` field of the draft; the
   *  editor's `onEditModel` normalises the input the
   *  same way a typed entry would. */
  applyDiscoveredModel(model: string): void {
    if (!this.editorMutationAllowed()) return;
    const d = this.editDraft();
    if (!d) return;
    this.editDraft.set({ ...d, model });
  }

  onDiscoverySearchInput(value: string): void {
    this.discoverySearchTerm.set(value);
  }

  /** Grouping/filter cache keyed by the discovered array identity and the
   *  search term. The template reads the same derived list several times
   *  per render; folding a 1k catalog on every read was the measured hot
   *  spot. A reducer update installs a fresh array, which invalidates the
   *  cache without any extra bookkeeping. */
  private discoveryGroupsCache: { source: readonly string[]; groups: ModelGroup[] } | null = null;
  private discoveryFilteredCache:
    | { source: readonly string[]; term: string; groups: ModelGroup[] }
    | null = null;

  /** The Discover models view groups the same way as the editor: one row
   *  per base selector, variants nested under it. */
  discoveryGroups(): ModelGroup[] {
    const source = this.discoveredModelList();
    const cached = this.discoveryGroupsCache;
    if (cached && cached.source === source) return cached.groups;
    const groups = this.foldModelGroups(source);
    this.discoveryGroupsCache = { source, groups };
    return groups;
  }

  filteredDiscoveryGroups(): ModelGroup[] {
    const source = this.discoveredModelList();
    const term = this.discoverySearchTerm();
    const cached = this.discoveryFilteredCache;
    if (cached && cached.source === source && cached.term === term) {
      return cached.groups;
    }
    const groups = this.filterModelGroups(this.discoveryGroups(), term);
    this.discoveryFilteredCache = { source, term, groups };
    return groups;
  }

  discoveryOptionsEmpty(): boolean {
    return this.filteredDiscoveryGroups().length === 0;
  }

  /** Exact value an Apply button would write for `base`: the chosen
   *  variant, or the base/default selector. */
  discoveryVariantSelection(base: string): string {
    const group = this.discoveryGroups().find((candidate) => candidate.base === base);
    const choice = this.discoveryVariantChoice()[base];
    return group && choice && group.variants.includes(choice) ? choice : base;
  }

  /** Per-row variant display for Discover. Uses the already folded group
   *  instead of searching the whole catalog for every option. */
  discoveryVariantSelectionForGroup(group: ModelGroup): string {
    const choice = this.discoveryVariantChoice()[group.base];
    return choice && group.variants.includes(choice) ? choice : group.base;
  }

  onDiscoveryVariantChange(base: string, value: string): void {
    const group = this.discoveryGroups().find((candidate) => candidate.base === base);
    if (!group) return;
    if (value !== base && !group.variants.includes(value)) return;
    const next = { ...this.discoveryVariantChoice() };
    if (value === base) {
      delete next[base];
    } else {
      next[base] = value;
    }
    this.discoveryVariantChoice.set(next);
  }

  /** Explicit Apply for one grouped row. The guard is the same
   *  `applyDiscoveredModel` gate the flat buttons used. */
  applyDiscoveryGroup(base: string): void {
    this.applyDiscoveredModel(this.discoveryVariantSelection(base));
  }

  /** Discovered models list. Empty when no discovery job
   *  has run yet. The reducer does not overwrite the
   *  editor's typed `model`; the user must explicitly
   *  click an item to apply it. */
  discoveredModelList(): string[] {
    return this.discoveredModels();
  }

  /** Discovery summary for the MODELS view. The list mixes
   *  base models and their named variants
   *  (`provider/model#variant`), so the label counts both —
   *  the same wording the lib's `Discovery::status_text`
   *  uses. */
  discoveredModelSummary(): string {
    const total = this.discoveredModelList().length;
    const variants = this.discoveredModelList().filter((m) =>
      m.includes("#"),
    ).length;
    const base = total - variants;
    return variants === 0
      ? `${base} model(s) discovered.`
      : `${base} model(s), ${variants} variant(s) discovered.`;
  }

  /** View helpers for the template. */

  currentJob(): JobSnapshot | null {
    return this.currentView()?.job ?? null;
  }

  /** Terminal job failure detail, shown only when the
   *  latest operation actually failed with an error. */
  jobFailureError(): string | null {
    const job = this.currentJob();
    return job?.finish === "failed" ? job.error : null;
  }

  /** Retry is offered only while the connection is in an
   *  error state that the user can actually recover from;
   *  a reload-required instance cannot be retried. */
  connectionRetryAvailable(): boolean {
    return this.reloadRequired() === null && this.connectionError() !== null;
  }

  /** Returns true while a job is in flight (the registry
   *  has a `running` snapshot). The Cancel button is
   *  enabled when this is true; the Refresh-status
   *  button is always enabled (status is always
   *  available during a job). */
  isJobRunning(): boolean {
    const job = this.currentJob();
    return job?.phase === "running";
  }

  /** Render the active job's progress / terminal into a
   *  single string the template can show. The label is
   *  intentionally compact; the report list is the
   *  authoritative per-row view below it. The leading
   *  segment is the human-readable operation name
   *  (presentation only — the wire `request.kind`
   *  stays the lowercase identifier). */
  jobLabel(): string {
    const job = this.currentJob();
    if (!job) return "sin operación";
    const op = this.activityOperationLabel(job.request.kind);
    const stage = job.progress?.stage;
    const item = job.progress?.item ? ` · ${job.progress.item}` : "";
    if (stage) return `${op} · ${stage}${item}`;
    return `${op}${item}`;
  }

  /** Human-readable Spanish label for a wire
   *  `JobRequest::kind` value. The mapping is purely
   *  presentation: the wire stays lowercase so the
   *  reducer / DTO / backend contract are unchanged.
   *  Unknown kinds round-trip as their identifier
   *  (no lossy translation). */
  activityOperationLabel(kind: string): string {
    switch (kind) {
      case "sync_agents":
        return "Sincronizar agentes";
      case "resolve_sync_conflicts":
        return "Resolver conflictos";
      case "confirm_sync_removals":
        return "Eliminar archivos confirmados";
      case "confirm_skill_removals":
        return "Eliminar skills confirmadas";
      case "install_skills":
        return "Sincronizar skills";
      case "install_tool":
        return "Instalar herramienta";
      case "discover_models":
        return "Descubrir modelos";
      default:
        return kind;
    }
  }

  /** Human-readable Spanish label for a wire
   *  `JobSnapshot::finish` value (or a phase string
   *  when no finish is present yet). Presentation
   *  only. Unknown values round-trip verbatim. */
  activityFinishLabel(value: string): string {
    switch (value) {
      case "completed":
        return "completada";
      case "failed":
        return "falló";
      case "cancelled":
        return "cancelada";
      case "running":
        return "en curso";
      case "starting":
        return "iniciando";
      case "pending":
        return "pendiente";
      default:
        return value;
    }
  }

  /** Per-row outcome list for the active job. Returns an
   *  empty array for job kinds that do not have rows
   *  (InstallTool / DiscoverModels) so the template
   *  renders an empty table without a type guard. */
  jobOutcomeRows(): RowOutcome[] {
    const job = this.currentJob();
    const report = job?.report;
    if (!report) return [];
    if (report.kind === "sync_agents") return report.outcomes;
    if (report.kind === "resolve_sync_conflicts") return report.outcomes;
    if (report.kind === "confirm_sync_removals") return report.outcomes;
    if (report.kind === "install_skills") return report.outcomes;
    if (report.kind === "confirm_skill_removals") return report.outcomes;
    return [];
  }

  /** Job-specific terminal detail for the panel. */
  jobToolTerminal(): ToolTerminal | null {
    const job = this.currentJob();
    if (job?.report?.kind === "install_tool") return job.report.terminal;
    return null;
  }

  jobDiscoveryTerminal(): DiscoveryTerminal | null {
    const job = this.currentJob();
    if (job?.report?.kind === "discover_models") return job.report.terminal;
    return null;
  }

  /** Render a brief label of the workflow's
   *  `observed_state` for `sync_agents` /
   *  `install_skills` jobs. The wire field is an
   *  opaque JSON value the lib populated at
   *  terminal; the GUI never depends on its shape
   *  AND never persists it. The label is concise
   *  (just the count of top-level keys for
   *  non-empty objects) so the user can see that
   *  the workflow reported observed state without
   *  a full dump (which could leak unrelated
   *  checkout contents). Returns `null` when the
   *  terminal report does not carry an
   *  `observed_state`. */
  jobObservedStatePartial(): string | null {
    const job = this.currentJob();
    const report = job?.report;
    if (!report) return null;
    if (
      report.kind === "sync_agents" ||
      report.kind === "resolve_sync_conflicts" ||
      report.kind === "confirm_sync_removals" ||
      report.kind === "install_skills" ||
      report.kind === "confirm_skill_removals"
    ) {
      const observed = report.observed_state;
      if (!observed) return null;
      if (typeof observed !== "object") return "scalar";
      const keys = Object.keys(observed);
      if (keys.length === 0) return "empty object";
      return `${keys.length} field(s)`;
    }
    return null;
  }

  /** Reconcile the discovered-models cache from the
   *  registry's latest snapshot. Called by the reducer
   *  on every accepted `CurrentView`. The cache is
   *  advisory only; the editor's typed `model` is never
   *  overwritten by a discovery result. There is no
   *  separate `jobPending` signal to clear — the
   *  `activeJob()` derived from `currentView().job.
   *  phase` is the source of truth, and it flips to
   *  `false` the moment a terminal snapshot is
   *  accepted by the reducer.
   *
   *  Side effects on terminal (once per job): a
   *  Settings + Agents + Tools catalog + permission
   *  keys refresh is queued ONCE per terminal job id
   *  (fail / cancel / complete all qualify) via
   *  `pendingTerminalIds`. The actual refresh runs
   *  out of `drainTerminalRefresh()` — invoked from the
   *  end of every inflight action's `finally` AND on
   *  every connection retry AND from the bootstrap
   *  after the post-`op_current` refresh. The marker
   *  is NOT consumed unless the drain actually runs
   *  to completion: a `busy()` / `startPending()` /
   *  `!mutationsEnabled()` gate keeps the marker so a
   *  later drain (after the gate flips) picks it up.
   *  There is NO periodic poll — the marker is a
   *  one-shot scheduled event, not a recurring timer.
   *  No implicit discard of the editor draft; the
   *  user's open `editDraft` / `editContext` are
   *  preserved verbatim until an explicit save /
   *  discard. */
  /** Reconcile retained Sync/conflict-resolution results from each
   *  accepted terminal snapshot. Only the bound destination's entry is
   *  replaced by a fresh `sync_agents` terminal. A resolve terminal
   *  removes only successful `resolved` rows from that result's conflict
   *  list; untouched and failed rows stay visible, and partial outcomes
   *  from cancel/fail are preserved verbatim. */
  private updateSyncResults(view: CurrentView): void {
    const job = view.job;
    if (!job || job.phase !== "finished") return;
    if (
      job.request.kind !== "sync_agents" &&
      job.request.kind !== "resolve_sync_conflicts" &&
      job.request.kind !== "confirm_sync_removals"
    ) {
      return;
    }
    const destination = job.request.destination;
    const destinationPath = job.request.destination_path;
    if (typeof destination !== "string" || typeof destinationPath !== "string") return;
    const key = syncFlowKey(destination, destinationPath);
    if (job.request.kind === "sync_agents") {
      const report = job.report?.kind === "sync_agents" ? job.report : null;
      const scopedAgent =
        typeof job.request.agent === "string" && job.request.agent.trim().length > 0
          ? job.request.agent
          : null;
      const conflicts = (report?.conflicts ?? []).filter(
        (conflict) =>
          conflict.destination === destination &&
          conflict.destination_path === destinationPath &&
          (scopedAgent === null || conflict.filename === scopedAgent),
      );
      const removals = (report?.removals ?? []).filter(
        (removal) =>
          removal.destination === destination &&
          removal.destination_path === destinationPath &&
          (scopedAgent === null || removal.filename === scopedAgent),
      );
      if (scopedAgent !== null) {
        const incomingOutcomes = (report?.outcomes ?? [])
          .filter((outcome) => outcome.name === scopedAgent)
          .map((outcome) => ({ ...outcome }));
        this.syncResults.update((results) => {
          const existing: SyncFlowResult = results[key] ?? {
            destination,
            destination_path: destinationPath,
            syncOutcomes: [],
            resolveOutcomes: null,
            removeOutcomes: null,
            conflicts: [],
            removals: [],
            syncFinish: null,
            syncError: null,
            resolveFinish: null,
            resolveError: null,
            removeFinish: null,
            removeError: null,
            syncFinishedAt: null,
          };
          const oldIndex = existing.syncOutcomes.findIndex(
            (outcome) => outcome.name === scopedAgent,
          );
          let nextOutcomes: RowOutcome[];
          if (incomingOutcomes.length === 0) {
            nextOutcomes = existing.syncOutcomes.filter(
              (outcome) => outcome.name !== scopedAgent,
            );
          } else if (oldIndex >= 0) {
            const before = existing.syncOutcomes
              .slice(0, oldIndex)
              .filter((outcome) => outcome.name !== scopedAgent);
            const after = existing.syncOutcomes
              .slice(oldIndex + 1)
              .filter((outcome) => outcome.name !== scopedAgent);
            nextOutcomes = [...before, ...incomingOutcomes, ...after];
          } else {
            nextOutcomes = [
              ...existing.syncOutcomes.filter((outcome) => outcome.name !== scopedAgent),
              ...incomingOutcomes,
            ];
          }
          const nextConflicts = [
            ...existing.conflicts.filter((conflict) => conflict.filename !== scopedAgent),
            ...conflicts.map((conflict) => ({ ...conflict })),
          ];
          const nextRemovals = [
            ...existing.removals.filter((removal) => removal.filename !== scopedAgent),
            ...removals.map((removal) => ({ ...removal })),
          ];
          return {
            ...results,
            [key]: {
              ...existing,
              syncOutcomes: nextOutcomes,
              conflicts: nextConflicts,
              removals: nextRemovals,
              syncFinish: job.finish,
              syncError: job.error,
              syncFinishedAt: Date.now(),
            },
          };
        });
        this.clearConfirmationsFor(destination, destinationPath, scopedAgent);
        this.resolveQueuedSync(job);
        return;
      }
      const result: SyncFlowResult = {
        destination,
        destination_path: destinationPath,
        syncOutcomes: (report?.outcomes ?? []).slice(),
        resolveOutcomes: null,
        removeOutcomes: null,
        conflicts: conflicts.map((conflict) => ({ ...conflict })),
        removals: removals.map((removal) => ({ ...removal })),
        syncFinish: job.finish,
        syncError: job.error,
        resolveFinish: null,
        resolveError: null,
        removeFinish: null,
        removeError: null,
        syncFinishedAt: Date.now(),
      };
      this.syncResults.update((results) => ({ ...results, [key]: result }));
      this.clearConfirmationsFor(destination, destinationPath);
      this.resolveQueuedSync(job);
      return;
    }
    const isResolve = job.request.kind === "resolve_sync_conflicts";
    const report = isResolve
      ? job.report?.kind === "resolve_sync_conflicts"
        ? job.report
        : null
      : job.report?.kind === "confirm_sync_removals"
        ? job.report
        : null;
    const outcomes = (report?.outcomes ?? []).slice();
    this.syncResults.update((results) => {
      const existing: SyncFlowResult = results[key] ?? {
        destination,
        destination_path: destinationPath,
        syncOutcomes: [],
        resolveOutcomes: null,
        removeOutcomes: null,
        conflicts: [],
        removals: [],
        syncFinish: null,
        syncError: null,
        resolveFinish: null,
        resolveError: null,
        removeFinish: null,
        removeError: null,
        syncFinishedAt: null,
      };
      const succeeded = new Set(
        outcomes
          .filter((outcome) =>
            outcome.ok && outcome.action === (isResolve ? "resolved" : "removed"),
          )
          .map((outcome) => outcome.name),
      );
      // An error outcome means the exact evidence no longer matched the
      // live plan/target. Exclude that row from every confirmation action
      // until a fresh Sync supplies new evidence; outcomes not listed in
      // this report were never attempted and remain actionable.
      const invalidEvidence = new Set(
        outcomes
          .filter((outcome) => !outcome.ok || outcome.action === "error")
          .map((outcome) => outcome.name),
      );
      if (isResolve) {
        return {
          ...results,
          [key]: {
            ...existing,
            resolveOutcomes: outcomes,
            conflicts: existing.conflicts.filter(
              (conflict) =>
                !succeeded.has(conflict.filename) &&
                !invalidEvidence.has(conflict.filename),
            ),
            resolveFinish: job.finish,
            resolveError: job.error,
          },
        };
      }
      return {
        ...results,
        [key]: {
          ...existing,
          removeOutcomes: outcomes,
          removals: existing.removals.filter(
            (removal) =>
              !succeeded.has(removal.filename) &&
              !invalidEvidence.has(removal.filename),
          ),
          removeFinish: job.finish,
          removeError: job.error,
        },
      };
    });
    this.clearConfirmationsFor(destination, destinationPath);
  }

  /** Retain terminal Skills results bound by exact destination, path and
   *  checkout context. Install reports merge scoped runs per skill; explicit
   *  removal confirmations keep partial outcomes and drop resolved/invalid
   *  evidence until a fresh sync supplies new evidence. */
  private updateSkillResults(view: CurrentView): void {
    const job = view.job;
    if (!job || job.phase !== "finished") return;
    const kind = job.request.kind;
    if (kind !== "install_skills" && kind !== "confirm_skill_removals") return;
    const snapshotKey = `${job.id}|${view.seq}`;
    if (this.handledSkillTerminalSnapshots.has(snapshotKey)) return;
    if (kind === "install_skills") {
      this.applySkillInstallTerminal(job, snapshotKey);
      return;
    }
    this.applySkillRemovalTerminal(job, snapshotKey);
  }

  private applySkillInstallTerminal(job: JobSnapshot, snapshotKey: string): void {
    if (job.request.kind !== "install_skills") return;
    const destination = job.request.destination;
    const destinationPath = job.request.destination_path;
    const scopedSkill =
      typeof job.request.skill === "string" && job.request.skill.trim().length > 0
        ? job.request.skill
        : null;
    if (typeof destination !== "string" || typeof destinationPath !== "string") return;
    const key = syncFlowKey(destination, destinationPath);
    if (!this.skillDestinationIsRegistered(destination, destinationPath)) {
      const reassigned = this.skillDestinations().some(
        (entry) => entry.name === destination,
      );
      if (this.retiredSkillDestinationKeys.has(key) || reassigned) {
        this.handledSkillTerminalSnapshots.add(snapshotKey);
      }
      return;
    }
    const report = job.report?.kind === "install_skills" ? job.report : null;
    if (
      report &&
      (report.destination !== destination ||
        report.destination_path !== destinationPath)
    ) {
      this.handledSkillTerminalSnapshots.add(snapshotKey);
      return;
    }
    const outcomes = (report?.outcomes ?? [])
      .filter(
        (outcome) =>
          outcome.destination === destination &&
          outcome.destination_path === destinationPath &&
          (scopedSkill === null || outcome.name === scopedSkill),
      )
      .map((outcome) => ({ ...outcome }));
    const currentCheckout = this.currentReadyCheckoutPath();
    const removals: SkillRemovalEvidence[] = [];
    for (const removal of report?.removals ?? []) {
      if (!removal || typeof removal !== "object") continue;
      if (
        removal.destination !== destination ||
        removal.destination_path !== destinationPath ||
        (scopedSkill !== null && removal.name !== scopedSkill)
      ) {
        continue;
      }
      if (!this.isSafeSkillName(removal.name)) continue;
      if (
        typeof removal.checkout_path !== "string" ||
        removal.checkout_path.length === 0 ||
        currentCheckout === null ||
        removal.checkout_path !== currentCheckout
      ) {
        continue;
      }
      const targetHash =
        typeof removal.target_hash === "string" ? removal.target_hash.trim() : "";
      const ownedHash =
        typeof removal.owned_hash === "string" ? removal.owned_hash.trim() : "";
      if (targetHash.length === 0 || ownedHash.length === 0) continue;
      removals.push({ ...removal });
    }
    this.skillResults.update((results) => {
      const existing = results[key];
      const checkoutPath = currentCheckout ?? existing?.checkout_path ?? null;
      if (scopedSkill !== null && existing) {
        const oldIndex = existing.outcomes.findIndex(
          (outcome) => outcome.name === scopedSkill,
        );
        let nextOutcomes: RowOutcome[];
        if (outcomes.length === 0) {
          nextOutcomes = existing.outcomes.filter(
            (outcome) => outcome.name !== scopedSkill,
          );
        } else if (oldIndex >= 0) {
          const before = existing.outcomes
            .slice(0, oldIndex)
            .filter((outcome) => outcome.name !== scopedSkill);
          const after = existing.outcomes
            .slice(oldIndex + 1)
            .filter((outcome) => outcome.name !== scopedSkill);
          nextOutcomes = [...before, ...outcomes, ...after];
        } else {
          nextOutcomes = [
            ...existing.outcomes.filter((outcome) => outcome.name !== scopedSkill),
            ...outcomes,
          ];
        }
        const nextRemovals = [
          ...existing.removals.filter((removal) => removal.name !== scopedSkill),
          ...removals,
        ];
        let nextRemoveOutcomes = existing.removeOutcomes;
        if (nextRemoveOutcomes !== null) {
          const filtered = nextRemoveOutcomes.filter(
            (outcome) => outcome.name !== scopedSkill,
          );
          nextRemoveOutcomes = filtered.length > 0 ? filtered : null;
        }
        return {
          ...results,
          [key]: {
            ...existing,
            checkout_path: checkoutPath,
            outcomes: nextOutcomes,
            removals: nextRemovals,
            removeOutcomes: nextRemoveOutcomes,
            finish: job.finish,
            error: job.error,
            finishedAt: Date.now(),
          },
        };
      }
      const result: SkillFlowResult = {
        destination,
        destination_path: destinationPath,
        checkout_path: checkoutPath,
        outcomes,
        removals,
        removeOutcomes: null,
        finish: job.finish,
        error: job.error,
        removeFinish: null,
        removeError: null,
        finishedAt: Date.now(),
      };
      return { ...results, [key]: result };
    });
    this.handledSkillTerminalSnapshots.add(snapshotKey);
    this.clearSkillRemovalConfirmationFor(
      { name: destination, path: destinationPath },
      scopedSkill ?? undefined,
    );
    this.resolveQueuedSync(job);
  }

  private applySkillRemovalTerminal(job: JobSnapshot, snapshotKey: string): void {
    if (job.request.kind !== "confirm_skill_removals") return;
    const { destination, destination_path: destinationPath, checkout_path: checkoutPath } = job.request;
    if (
      typeof destination !== "string" ||
      typeof destinationPath !== "string" ||
      typeof checkoutPath !== "string" ||
      checkoutPath.length === 0
    ) {
      return;
    }
    const key = syncFlowKey(destination, destinationPath);
    if (!this.skillDestinationIsRegistered(destination, destinationPath)) {
      const reassigned = this.skillDestinations().some(
        (entry) => entry.name === destination,
      );
      if (this.retiredSkillDestinationKeys.has(key) || reassigned) {
        this.handledSkillTerminalSnapshots.add(snapshotKey);
      }
      return;
    }
    const currentCheckout = this.currentReadyCheckoutPath();
    if (currentCheckout !== null && checkoutPath !== currentCheckout) {
      this.handledSkillTerminalSnapshots.add(snapshotKey);
      return;
    }
    const existing = this.skillResults()[key];
    if (existing && existing.checkout_path !== null && existing.checkout_path !== checkoutPath) {
      this.handledSkillTerminalSnapshots.add(snapshotKey);
      return;
    }
    if (
      currentCheckout === null &&
      (!existing || existing.checkout_path !== checkoutPath)
    ) {
      return;
    }
    const report = job.report?.kind === "confirm_skill_removals" ? job.report : null;
    const outcomes = (report?.outcomes ?? [])
      .filter(
        (outcome) =>
          (outcome.destination === undefined ||
            outcome.destination === destination) &&
          (outcome.destination_path === undefined ||
            outcome.destination_path === destinationPath),
      )
      .map((outcome) => ({ ...outcome }));
    this.skillResults.update((results) => {
      const live = results[key];
      const base: SkillFlowResult = live ?? {
        destination,
        destination_path: destinationPath,
        checkout_path: checkoutPath,
        outcomes: [],
        removals: [],
        removeOutcomes: null,
        finish: null,
        error: null,
        removeFinish: null,
        removeError: null,
        finishedAt: null,
      };
      const succeeded = new Set(
        outcomes
          .filter((outcome) => outcome.ok && outcome.action === "removed")
          .map((outcome) => outcome.name),
      );
      const invalidEvidence = new Set(
        outcomes
          .filter((outcome) => !outcome.ok || outcome.action === "error")
          .map((outcome) => outcome.name),
      );
      return {
        ...results,
        [key]: {
          ...base,
          checkout_path: base.checkout_path ?? checkoutPath,
          removeOutcomes: outcomes,
          removals: base.removals.filter(
            (removal) =>
              !succeeded.has(removal.name) && !invalidEvidence.has(removal.name),
          ),
          removeFinish: job.finish,
          removeError: job.error,
        },
      };
    });
    this.handledSkillTerminalSnapshots.add(snapshotKey);
    this.skillRemovalConfirm.update((armed) =>
      armed !== null &&
      armed.destination === destination &&
      armed.destination_path === destinationPath
        ? null
        : armed,
    );
  }

  private clearConfirmationsFor(
    destination: string,
    destinationPath: string,
    filename?: string,
  ): void {
    const overwrite = this.overwriteConfirm();
    if (
      overwrite !== null &&
      overwrite.destination === destination &&
      overwrite.destination_path === destinationPath &&
      (filename === undefined ||
        overwrite.conflicts.some((conflict) => conflict.filename === filename))
    ) {
      this.overwriteConfirm.set(null);
    }
    const removal = this.removalConfirm();
    if (
      removal !== null &&
      removal.destination === destination &&
      removal.destination_path === destinationPath &&
      (filename === undefined ||
        removal.removals.some((entry) => entry.filename === filename))
    ) {
      this.removalConfirm.set(null);
    }
  }

  /** Parked terminal refresh targets keyed by job id. The Map still
   *  supports `.has/.size/.clear` for the existing harness contract. */
  private pendingTerminalIds = new Map<string, TerminalRefreshTarget[]>();
  private terminalRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private terminalRefreshTargetsFor(job: JobSnapshot): TerminalRefreshTarget[] {
    const request = job.request;
    switch (request.kind) {
      case "sync_agents":
      case "resolve_sync_conflicts":
      case "confirm_sync_removals":
        return typeof request.destination === "string" &&
          typeof request.destination_path === "string"
          ? [{
              resource: "agents",
              destination: request.destination,
              destination_path: request.destination_path,
            }]
          : [];
      case "install_skills":
      case "confirm_skill_removals":
        return typeof request.destination === "string" &&
          typeof request.destination_path === "string"
          ? [{
              resource: "skills",
              destination: request.destination,
              destination_path: request.destination_path,
            }]
          : [];
      case "install_tool":
        return [{ resource: "tools" }];
      default:
        return [];
    }
  }
  private updateDiscoveredModels(view: CurrentView): void {
    const job = view.job;
    if (job?.phase !== "finished") return;
    if (job.report?.kind === "discover_models") {
      const terminal = job.report.terminal;
      if (terminal?.kind === "found") {
        this.discoveredModels.set(terminal.models.slice());
        this.discoveryError.set(null);
      } else if (terminal?.kind === "empty") {
        this.discoveredModels.set([]);
        this.discoveryError.set(terminal.message);
      } else if (terminal?.kind === "failed") {
        this.discoveredModels.set([]);
        this.discoveryError.set(terminal.message);
      }
    }
    if (!this.pendingTerminalIds.has(job.id)) {
      this.pendingTerminalIds.set(job.id, this.terminalRefreshTargetsFor(job));
      // Only schedule the one-shot drain when
      // mutations are enabled. When the
      // connection is unhealthy, the drain
      // would reschedule itself in a loop (the
      // previous design) — keep the marker
      // silent and let the next Retry-driven
      // `drainTerminalRefresh` consume it.
      if (this.mutationsEnabled()) {
        this.scheduleTerminalDrain();
      }
    }
  }

  /** One-shot `setTimeout(0)` scheduler. The drain
   *  itself runs synchronously off the timer; if the
   *  drain defers (busy / startPending / disabled),
   *  the marker stays so a later drain picks it up.
   *  The timer is cancelled on destroy and re-armed
   *  on the next terminal so the post-destroyed
   *  listener cannot fire a stale drain. */
  private scheduleTerminalDrain(): void {
    if (this.terminalRefreshTimer !== null) return;
    this.terminalRefreshTimer = setTimeout(() => {
      this.terminalRefreshTimer = null;
      this.drainTerminalRefresh();
    }, 0);
  }

  /** Drain parked terminal markers into ONLY the corresponding resource:
   *  a sync/install/removal terminal refreshes just its bound destination's
   *  plan, and a tool install refreshes just the tool catalog. No polling,
   *  no recurring timer — the drain is purely event-driven. */
  private async drainTerminalRefresh(): Promise<void> {
    if (!this.mutationsEnabled()) return;
    if (this.busy() || this.startPending() || this.syncAllActive()) return;
    if (this.pendingTerminalIds.size === 0) return;
    const targets = [...this.pendingTerminalIds.values()].flat();
    this.pendingTerminalIds.clear();
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    this.busy.set(true);
    try {
      const planEntries = new Map<string, {
        id: string;
        label: string;
        request: OperationRequest;
      }>();
      let refreshTools = false;
      for (const target of targets) {
        if (target.resource === "tools") {
          refreshTools = true;
          continue;
        }
        if (target.resource === "agents") {
          if (!this.destinationIsRegistered(target.destination, target.destination_path)) {
            continue;
          }
          const id = `destination:${target.destination}`;
          if (!planEntries.has(id)) {
            planEntries.set(id, {
              id,
              label: `Agentes → ${target.destination}`,
              request: {
                kind: "sync_agents",
                destination: target.destination,
                destination_path: target.destination_path,
              },
            });
          }
        } else {
          if (!this.skillDestinationIsRegistered(target.destination, target.destination_path)) {
            continue;
          }
          const id = `skill-destination:${target.destination}`;
          if (!planEntries.has(id)) {
            planEntries.set(id, {
              id,
              label: `Skills → ${target.destination}`,
              request: {
                kind: "install_skills",
                destination: target.destination,
                destination_path: target.destination_path,
              },
            });
          }
        }
      }
      if (planEntries.size > 0) {
        await this.loadPlans("all", { requests: [...planEntries.values()] });
      }
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      if (refreshTools) {
        await this.loadToolCatalogUnlocked();
      }
    } finally {
      this.busy.set(false);
      if (myGen !== this.generation) {
        this.pendingTerminalIds.clear();
        return;
      }
      if (this.pendingTerminalIds.size > 0) {
        this.scheduleTerminalDrain();
      }
    }
  }

  /** Metadata loader used by bootstrap/RefreshAll; each resource keeps its
   *  own failure state and retains the previous rows on failure. */
  private async refreshToolsMetadataUnlocked(): Promise<void> {
    await Promise.all([
      this.loadToolCatalogUnlocked(),
      this.loadPermissionKeysUnlocked(),
    ]);
  }

  private async loadToolCatalogUnlocked(): Promise<void> {
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const list = await invoke<ToolStatusList>("tool_catalog_status");
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.toolCatalog.set(list.rows);
      this.toolCatalogError.set(null);
    } catch (e) {
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.toolCatalogError.set(this.toMessage(e));
    }
  }

  private async loadPermissionKeysUnlocked(): Promise<void> {
    const myGen = this.generation;
    const myConn = this.connectionGeneration;
    try {
      const keys = await invoke<PermissionKeysWire>("permission_keys");
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.knownPermissionKeys.set(keys.keys);
      this.knownPermissionKeysError.set(null);
    } catch (e) {
      if (myGen !== this.generation || myConn !== this.connectionGeneration) return;
      this.knownPermissionKeysError.set(this.toMessage(e));
    }
  }

  /** Normalise a Tauri rejection into a stable
   *  string. The component runs in a `vm` context
   *  under `node --test`; the harness's deferred
   *  invoke handler is defined in the OUTER realm
   *  and rejects with an `Error` whose prototype
   *  chain does NOT include the vm's `Error`
   *  class — `e instanceof Error` is `false`. The
   *  duck-typed guard below catches both the
   *  production case (Tauri runs in the same realm
   *  as the GUI) and the test case (cross-realm
   *  `Error`). */
  private toMessage(e: unknown): string {
    if (typeof e === "string") return e;
    if (
      e &&
      typeof e === "object" &&
      typeof (e as { message?: unknown }).message === "string"
    ) {
      return (e as { message: string }).message;
    }
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  }

  /** Normalise an `OperationError` rejection. The lib
   *  serialises the error as JSON; the JS side parses it
   *  to a tagged enum and renders each arm differently.
   *  A rejection that does not match the wire shape
   *  falls back to the literal text. The `cancelled`
   *  arm is no longer in `OperationError` — cancel is
   *  idempotent and never an error in this slice. */
  private toOperationMessage(e: unknown): string {
    if (e && typeof e === "object" && "kind" in e) {
      const op = e as OperationError;
      switch (op.kind) {
        case "busy":
          return `another job is active (${op.active_job_id}); wait for it to settle`;
        case "unknown_job":
          return `unknown or expired job ${op.job_id}`;
        case "failed_preconditions":
          return op.message;
        case "spawn":
          return op.message;
      }
    }
    return this.toMessage(e);
  }
}

// `activeJob()` is the user-facing "we are waiting on
// a job" signal. It is derived from
// `currentView().job.phase === "running"`, so the
// moment the registry's running snapshot lands in the
// reducer (either via the `op_start` reply envelope
// or via an `agenthd-operation` event), the cancel
// button is enabled; the moment a terminal snapshot
// lands, the cancel button is disabled. There is NO
// separate "pending id" signal that could desync from
// the reducer.
