//! Plan and apply the per-destination sync of canonical bytes into
//! user-registered destination directories. Holds `SyncStatus`,
//! `SyncItem`, `ApplyOutcome`, the read-only `compute_plan`, the safe
//! `apply_safe`, and the UI-confirmed `force_install`. Every destination
//! receives direct canonical Markdown from `agents/`; there are no fixed
//! harness targets and no Pi renderer.
//!
//! All on-disk mutation goes through `super::write_target` and the
//! `State` ownership manifest written via `super::write_state`. The
//! classifier and target-byte computation live here because they are
//! pure sync helpers with no use outside this module.
//!
//! Per-destination isolation contract:
//! - `plan_for(paths, state, destination)` plans one destination
//!   directory. The `compute_plan` wrapper composes every configured
//!   destination for callers that want the combined view; scoped
//!   callers use `plan_for` directly so one destination session can
//!   never read or write another directory.
//! - `apply_safe` only cleans up ownership entries for destinations
//!   that appear in the `items` slice it received. An empty plan is a
//!   safe no-op: nothing is written and the manifest is left as-is.

use super::{
    ensure_destination_registered, hash_file, load_destinations, require_canonical_source,
    sha256_hex, validate_destination, write_state, write_target, Destination, Paths, State,
};
use crate::operation::{run_cancel_checked, CancelToken, Finish, OperationReport, Progress};
use anyhow::{anyhow, bail, Context, Result};
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::Path;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncStatus {
    NotInstalled,
    UpToDate,
    UpdateAvailable,
    Conflict,
    Remove,
    PreserveModified,
    Unowned,
}

impl SyncStatus {
    pub fn label(&self) -> &'static str {
        match self {
            SyncStatus::NotInstalled => "not installed",
            SyncStatus::UpToDate => "up to date",
            SyncStatus::UpdateAvailable => "update available",
            SyncStatus::Conflict => "conflict",
            SyncStatus::Remove => "remove",
            SyncStatus::PreserveModified => "preserve modified",
            SyncStatus::Unowned => "unowned",
        }
    }

    pub fn is_safe_action(&self) -> bool {
        matches!(
            self,
            SyncStatus::NotInstalled
                | SyncStatus::UpToDate
                | SyncStatus::UpdateAvailable
                | SyncStatus::Remove
        )
    }

    #[allow(dead_code)]
    pub fn requires_confirm(&self) -> bool {
        matches!(self, SyncStatus::Conflict)
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct SyncItem {
    pub destination: Destination,
    pub filename: String,
    pub status: SyncStatus,
    pub canonical_hash: Option<String>,
    pub target_hash: Option<String>,
    pub last_installed_hash: Option<String>,
    pub canonical_path: PathBuf,
    pub target_path: PathBuf,
}

impl SyncItem {
    pub fn reason(&self) -> String {
        match self.status {
            SyncStatus::NotInstalled => "agenthd does not yet manage this file".to_string(),
            SyncStatus::UpToDate => "already in sync".to_string(),
            SyncStatus::UpdateAvailable => {
                "source changed since last install; safe to overwrite".to_string()
            }
            SyncStatus::Conflict => {
                "target was modified externally or is unowned; review before overwriting"
                    .to_string()
            }
            SyncStatus::Remove => {
                "canonical removed but owned target remains; safe to delete".to_string()
            }
            SyncStatus::PreserveModified => {
                "canonical removed and target was modified externally; preserved".to_string()
            }
            SyncStatus::Unowned => {
                if self.canonical_hash.is_none() && self.target_hash.is_none() {
                    "stale manifest entry with no source or target; cleaned up".to_string()
                } else {
                    "target exists without agenthd ownership; preserved".to_string()
                }
            }
        }
    }
}

fn read_canonical_bytes(canonical_path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(canonical_path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(anyhow!("read {}: {}", canonical_path.display(), e)),
    }
}

/// Read the canonical source returning the direct Markdown bytes the
/// install/update path will write. The hash covers exactly those bytes.
/// Returns `None` only when the source is genuinely absent (`NotFound`);
/// any other error (symlink, non-regular, parse failure) bubbles up so
/// the caller can surface a per-item outcome rather than dropping out
/// of the loop.
fn verified_canonical_bytes(
    canonical_path: &Path,
) -> std::result::Result<Option<(Vec<u8>, String)>, String> {
    match fs::symlink_metadata(canonical_path) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                return Err(format!(
                    "{} is not a regular file; refusing to use it",
                    canonical_path.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("stat {}: {}", canonical_path.display(), e)),
    }
    match read_canonical_bytes(canonical_path) {
        Ok(Some(bytes)) => {
            let hash = sha256_hex(&bytes);
            Ok(Some((bytes, hash)))
        }
        Ok(None) => Ok(None),
        Err(e) => Err(format!("read {}: {}", canonical_path.display(), e)),
    }
}

/// Live observation of a target path. `present` is true when the
/// target is a regular file; `absent` covers `NotFound`; a symlink
/// or any other non-regular type is reported as `not_regular` so
/// the caller can refuse to overwrite or delete.
#[derive(Debug)]
enum TargetState {
    Absent,
    NotRegular,
    Regular { hash: String },
}

fn verified_target_state(target_path: &Path) -> std::result::Result<TargetState, String> {
    match fs::symlink_metadata(target_path) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                Ok(TargetState::NotRegular)
            } else {
                Ok(TargetState::Regular {
                    hash: hash_file(target_path)
                        .map_err(|e| format!("hash {}: {}", target_path.display(), e))?
                        .ok_or_else(|| {
                            format!(
                                "{} vanished after stat; refresh to re-plan",
                                target_path.display()
                            )
                        })?,
                })
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(TargetState::Absent),
        Err(e) => Err(format!("stat {}: {}", target_path.display(), e)),
    }
}

/// Plan the sync for a single destination directory. The canonical set
/// is read unconditionally; the target directory, target-side file
/// existence check, and per-directory ownership map are scoped to the
/// requested destination. Planning one destination never reads another.
pub fn plan_for(paths: &Paths, state: &State, destination: &Destination) -> Result<Vec<SyncItem>> {
    plan_for_filter(paths, state, destination, None)
}

/// Plan the sync for exactly one agent filename in one destination.
/// The filename must be a plain single-component `.md` name (the same
/// name the plan rows expose) so a scoped sync cannot read or write
/// outside the bound destination or canonical directory. Returns `None`
/// when that filename is absent from the canonical, target, and
/// ownership sets.
pub fn plan_for_agent(
    paths: &Paths,
    state: &State,
    destination: &Destination,
    filename: &str,
) -> Result<Option<SyncItem>> {
    let mut items = plan_for_filter(paths, state, destination, Some(filename))?;
    Ok(items.pop())
}

fn plan_for_filter(
    paths: &Paths,
    state: &State,
    destination: &Destination,
    filter: Option<&str>,
) -> Result<Vec<SyncItem>> {
    if let Some(filename) = filter {
        if !is_plain_md_filename(filename) {
            bail!("sync scope `{filename}` must be a plain .md file name");
        }
    }
    validate_destination(paths, destination)?;
    // Validate the configured canonical source BEFORE iteration. The
    // missing-source fail-closed contract applies to planning too:
    // if the checkout has been removed, the planner must surface an
    // explicit error rather than producing an empty plan that
    // `apply_safe` would later honor (e.g., a precomputed `Remove`
    // entry that would silently delete an installed target even
    // though canonical never had it).
    require_canonical_source(paths)?;
    ensure_destination_registered(paths, destination)?;
    // Planning is read-only: refreshing the Install/Update screen must not
    // create directories. Mutations create their own parent directories.
    let canonical_names = read_md_filenames(&paths.canonical_dir)?;
    let target_dir = destination.path_buf();
    let target_names = read_md_filenames(&target_dir)?;
    let owned = state.installed_for_destination(paths, &target_dir);
    let mut all_names: BTreeSet<String> = BTreeSet::new();
    all_names.extend(canonical_names.iter().cloned());
    all_names.extend(target_names.iter().cloned());
    // Validate manifest keys before joining them with the source/target
    // directories. A tampered or hand-edited key such as `../outside.md`
    // or an absolute path must never become a planned `Remove` row that
    // could delete or overwrite outside the bound destination. Plain
    // single-component `.md` names (including dots, hyphens, and spaces)
    // remain eligible as before.
    all_names.extend(
        owned
            .keys()
            .filter(|filename| is_plain_md_filename(filename))
            .cloned(),
    );
    if let Some(filter) = filter {
        all_names.retain(|name| name == filter);
    }

    let mut items = Vec::new();
    for filename in all_names {
        let canonical_path = paths.canonical_dir.join(&filename);
        let target_path = target_dir.join(&filename);
        let canonical_hash = read_canonical_bytes(&canonical_path)?
            .as_deref()
            .map(sha256_hex);
        let target_hash = match fs::symlink_metadata(&target_path) {
            Ok(meta) => {
                if !meta.file_type().is_file() {
                    bail!(
                        "target {} is not a regular file; refusing to plan around it",
                        target_path.display()
                    );
                }
                hash_file(&target_path)?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(anyhow!("stat {}: {}", target_path.display(), e)),
        };
        let last_installed_hash = owned.get(&filename).cloned();
        let status = classify(
            canonical_hash.as_ref(),
            target_hash.as_ref(),
            last_installed_hash.as_ref(),
        );
        items.push(SyncItem {
            destination: destination.clone(),
            filename,
            status,
            canonical_hash,
            target_hash,
            last_installed_hash,
            canonical_path,
            target_path,
        });
    }
    Ok(items)
}

/// Compute the sync plan for every destination registered in settings.
/// A fresh settings file has an empty destination list, so this yields
/// an empty plan. Callers that need per-destination isolation should
/// call [`plan_for`] directly.
pub fn compute_plan(paths: &Paths, state: &State) -> Result<Vec<SyncItem>> {
    let destinations = load_destinations(paths)?;
    let mut items = Vec::new();
    for destination in &destinations {
        items.extend(plan_for(paths, state, destination)?);
    }
    Ok(items)
}

fn read_md_filenames(dir: &Path) -> Result<BTreeSet<String>> {
    let mut names = BTreeSet::new();
    if !dir.exists() {
        return Ok(names);
    }
    for entry in fs::read_dir(dir).with_context(|| format!("read_dir {}", dir.display()))? {
        let entry = entry?;
        let meta = entry.file_type()?;
        if meta.is_dir() {
            continue;
        }
        if !meta.is_file() {
            bail!("{} is not a regular file", entry.path().display());
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.ends_with(".md") {
            names.insert(name);
        }
    }
    Ok(names)
}

fn classify(
    canonical_hash: Option<&String>,
    target_hash: Option<&String>,
    last_installed_hash: Option<&String>,
) -> SyncStatus {
    match (canonical_hash, target_hash, last_installed_hash) {
        (Some(_), None, _) => SyncStatus::NotInstalled,
        (Some(c), Some(t), _) if c == t => SyncStatus::UpToDate,
        (Some(c), Some(t), Some(l)) if c != t && t == l => SyncStatus::UpdateAvailable,
        (Some(_), Some(_), _) => SyncStatus::Conflict,
        (None, None, _) => SyncStatus::Unowned,
        (None, Some(t), Some(l)) if t == l => SyncStatus::Remove,
        (None, Some(_), Some(_)) => SyncStatus::PreserveModified,
        (None, Some(_), None) => SyncStatus::Unowned,
    }
}

/// Apply all safe actions from the plan. Returns the updated state
/// and a per-file summary.
///
/// Per-destination isolation: the manifest-cleanup pass only prunes
/// ownership for destination directories that appear in `items`, so a
/// session bound to one destination can never prune another
/// destination's ownership map. An empty `items` slice is a safe no-op.
///
/// Per-item revalidation: the `SyncItem` snapshot was taken at
/// plan time. Every item is routed through a single
/// `revalidate_item` helper that re-reads the canonical source
/// and the live target hash. Each action branch then checks the snapshot against
/// the live observation before any mutation. A stale snapshot
/// produces an `error` outcome, retains ownership, and the loop
/// continues — successes are not blocked by sibling failures,
/// and the runtime never overwrites, deletes, or adopts a
/// target on the strength of a stale plan.
///
/// Residual TOCTOU race: the revalidation reads the source hash
/// then `write_target` atomically renames a temp file into
/// place. Between those two calls the canonical bytes could in
/// principle change (a concurrent editor save, an out-of-band
/// git pull). We do not claim an atomic compare-and-swap; the
/// worst case is a brief window where the target is replaced by
/// bytes that were current at revalidation time but stale by
/// the time the rename completed. The `compute_plan` ->
/// `apply_safe` round trip is the caller's natural retry
/// boundary.
pub fn apply_safe(
    paths: &Paths,
    state: State,
    items: Vec<SyncItem>,
) -> Result<(State, Vec<ApplyOutcome>)> {
    let report = apply_safe_report_observed(paths, state, items, &mut |_| {})?;
    if let Some(error) = report.manifest_error {
        return Err(error);
    }
    Ok((report.state, report.outcomes))
}

/// Result of applying a row set, including a manifest-write failure that
/// happened after target files were already written.
#[derive(Debug)]
pub(in crate::store) struct ApplySafeReport {
    pub(in crate::store) state: State,
    pub(in crate::store) outcomes: Vec<ApplyOutcome>,
    pub(in crate::store) manifest_error: Option<anyhow::Error>,
}

/// Test seam for deterministic mid-run destination changes. The observer
/// runs after the whole-batch preflight and immediately before each
/// row's registration recheck.
pub(in crate::store) fn apply_safe_report_observed(
    paths: &Paths,
    mut state: State,
    items: Vec<SyncItem>,
    before_row: &mut dyn FnMut(&SyncItem),
) -> Result<ApplySafeReport> {
    // The configured canonical source must still be a real
    // directory the planner actually inspected. A precomputed
    // `Remove` row from a vanished checkout would otherwise
    // delete an installed target.
    require_canonical_source(paths)?;
    for item in &items {
        ensure_destination_registered(paths, &item.destination)?;
    }
    let original_state = state.clone();
    let mut outcomes = Vec::new();
    let mut destinations_touched: HashSet<PathBuf> = HashSet::new();
    let mut completed = true;
    for item in items {
        before_row(&item);
        if let Err(e) = ensure_destination_registered(paths, &item.destination) {
            outcomes.push(ApplyOutcome {
                destination: item.destination.clone(),
                filename: item.filename.clone(),
                action: "error".to_string(),
                detail: e.to_string(),
                ok: false,
            });
            completed = false;
            break;
        }
        destinations_touched.insert(item.destination.normalized_path());
        apply_one_row(paths, &item, &mut state, &mut outcomes);
    }
    // Manifest cleanup is scoped to the targets the caller
    // actually planned (per-target isolation) and to rows
    // whose canonical AND target are both genuinely absent.
    // A mid-run registration refusal skips cleanup so stale
    // ownership cannot be pruned after the apply was aborted;
    // partial outcomes and the partial manifest are preserved.
    if completed {
        for target_dir in &destinations_touched {
            let canonical_dir = &paths.canonical_dir;
            state.retain_owned(paths, target_dir, |name, _| {
                is_plain_md_filename(name)
                    && (target_dir.join(name).exists() || canonical_dir.join(name).exists())
            });
        }
    }
    let manifest_error = if state != original_state {
        write_state(&paths.state_file, &state).err()
    } else {
        None
    };
    Ok(ApplySafeReport {
        state,
        outcomes,
        manifest_error,
    })
}

/// Apply all safe actions from the plan with cooperative
/// cancellation and progress reporting.
///
/// Cancel checkpoints are at the row boundary only: before each
/// row's `revalidate_item` (so a pre-cancel pass writes nothing
/// for the row), and after each row's `apply_one_row` (so a
/// successful row is persisted before reporting the safe
/// checkpoint). Cancellation is **not** observed inside an in-flight
/// row — `apply_one_row` mutates `state` and writes files, and
/// tearing it down mid-row would violate the row's atomic
/// guarantees. A late cancel that arrives after the last row
/// already committed is honored as `Completed` (the work is
/// already done; we never report a no-op run as cancelled).
///
/// On cancellation the global target-cleanup pass (the `retain`
/// over destination ownership in [`apply_safe`]) is
/// **omitted** — a concurrent cancel between rows must not sweep
/// pending rows whose canonical/target might still resolve on a
/// re-plan. Only the per-row state mutations done so far are
/// persisted, and the report returns `Finish::Cancelled` with the
/// full partial state and outcomes so the caller can present
/// them. On a full run the cleanup + single-write state pass
/// matches [`apply_safe`] exactly so the observable behavior is
/// preserved.
///
/// Persistence: the row path persists exactly once per row (when
/// a row actually changed `state`). The final legacy-style
/// `write_state` is replaced by a per-row write that fires when
/// `state != original_state` immediately after the row commits,
/// so a cancelled run still has every completed row on disk.
/// Manifest persistence failure is surfaced as `Finish::Failed`
/// with the partial state and the explicit "manifest may have
/// changed" message; no rollback and no further rows are run.
pub fn apply_safe_controlled(
    paths: &Paths,
    state: State,
    items: Vec<SyncItem>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<ApplyOutcome>)> {
    apply_safe_controlled_with_cleanup_scope(paths, state, items, token, sink, None)
}

/// Controlled safe apply restricted to one agent scope. The cleanup
/// pass only prunes ownership entries whose filename is in
/// `cleanup_scope`; ownership recorded for other agents in the same
/// destination is never swept by a scoped sync.
pub fn apply_safe_controlled_scoped(
    paths: &Paths,
    state: State,
    items: Vec<SyncItem>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
    cleanup_scope: &HashSet<String>,
) -> OperationReport<(State, Vec<ApplyOutcome>)> {
    apply_safe_controlled_with_cleanup_scope(
        paths,
        state,
        items,
        token,
        sink,
        Some(cleanup_scope),
    )
}

fn apply_safe_controlled_with_cleanup_scope(
    paths: &Paths,
    mut state: State,
    items: Vec<SyncItem>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
    cleanup_scope: Option<&HashSet<String>>,
) -> OperationReport<(State, Vec<ApplyOutcome>)> {
    let total = items.len();
    if let Err(detail) = require_canonical_source(paths) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(detail.to_string()),
        };
    }
    for item in &items {
        if let Err(e) = ensure_destination_registered(paths, &item.destination) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(e.to_string()),
            };
        }
    }
    let mut outcomes = Vec::new();
    let mut last_persisted = state.clone();
    // Track the targets the caller planned so the
    // Completed path can run the per-target `retain`
    // cleanup pass the legacy `apply_safe` performs.
    // Cancellation skips this cleanup — a stale snapshot
    // row that errored keeps its entry, and the next plan
    // will reclassify it on its own.
    let mut destinations_touched: HashSet<PathBuf> = HashSet::new();
    for (idx, item) in items.into_iter().enumerate() {
        destinations_touched.insert(item.destination.normalized_path());
        // Pre-row checkpoint: honor cancel, emit progress,
        // only then enter `apply_one_row`. A pre-cancel
        // pass writes nothing for the row.
        if run_cancel_checked(
            token,
            sink,
            Progress {
                stage: "agents: row",
                item: Some(item.filename.clone()),
                processed: idx,
                total: Some(total),
            },
        ) {
            return OperationReport {
                finish: Finish::Cancelled,
                partial: (state, outcomes),
                error: Some("cancelled before row".to_string()),
            };
        }
        if let Err(e) = ensure_destination_registered(paths, &item.destination) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, outcomes),
                error: Some(e.to_string()),
            };
        }
        apply_one_row(paths, &item, &mut state, &mut outcomes);
        // Post-row checkpoint: persist if state actually
        // changed. The Completed cleanup below adds the
        // legacy per-target retain pass.
        if state != last_persisted {
            if let Err(e) = write_state(&paths.state_file, &state) {
                return OperationReport {
                    finish: Finish::Failed,
                    partial: (state, outcomes),
                    error: Some(format!(
                        "{} manifest write failed after row {}; manifest may have changed and was not saved: {}",
                        item.target_path.display(),
                        item.filename,
                        e
                    )),
                };
            }
            last_persisted = state.clone();
        }
    }
    // Final progress tick so UIs that key off
    // `processed == total` can settle before the Completed
    // report.
    sink(Progress {
        stage: "agents: row",
        item: None,
        processed: total,
        total: Some(total),
    });
    // Completed-only cleanup pass: drop owned manifest
    // entries whose canonical AND target files are both
    // absent on disk — matches the legacy `apply_safe`
    // exactly for the rows the caller actually processed.
    // Skipped on cancellation.
    for target_dir in &destinations_touched {
        let canonical_dir = &paths.canonical_dir;
        state.retain_owned(paths, target_dir, |name, _| {
            if cleanup_scope.is_some_and(|scope| !scope.contains(name)) {
                return true;
            }
            is_plain_md_filename(name)
                && (target_dir.join(name).exists() || canonical_dir.join(name).exists())
        });
    }
    if state != last_persisted {
        if let Err(e) = write_state(&paths.state_file, &state) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, outcomes),
                error: Some(format!(
                    "{} final manifest write failed; manifest may have changed and was not saved: {}",
                    paths.state_file.display(),
                    e
                )),
            };
        }
    }
    OperationReport {
        finish: Finish::Completed,
        partial: (state, outcomes),
        error: None,
    }
}

/// Apply one `SyncItem` to `state`, appending the resulting
/// `ApplyOutcome` to `outcomes`. Shared by [`apply_safe`] (legacy)
/// and [`apply_safe_controlled`] (cooperative cancel) so the row
/// logic lives in one place; the wrappers only differ in how
/// they wrap the loop and persist the result.
fn apply_one_row(
    paths: &Paths,
    item: &SyncItem,
    state: &mut State,
    outcomes: &mut Vec<ApplyOutcome>,
) {
    // The State's owned hash for this filename is the
    // ground truth for who (if anyone) currently owns the
    // target. The plan's `last_installed_hash` is a snapshot
    // and may have drifted; every safe action compares them.
    let target_dir = item.destination.path_buf();
    let manifest_hash = state.owned_hash(paths, &target_dir, &item.filename);
    let snapshot = match revalidate_item(item) {
        Ok(s) => s,
        Err(detail) => {
            outcomes.push(ApplyOutcome {
                destination: item.destination.clone(),
                filename: item.filename.clone(),
                action: "error".to_string(),
                detail,
                ok: false,
            });
            return;
        }
    };
    // Conflict / Unowned rows never mutate state — they
    // either need user review (Conflict / Unowned-with-file)
    // or are stash markers the next plan will resolve
    // (Unowned). PreserveModified is handled below because
    // its only safe action is releasing ownership when the
    // canonical is genuinely absent.
    if !item.status.is_safe_action() {
        if matches!(item.status, SyncStatus::PreserveModified) {
            // `PreserveModified` releases ownership of a
            // target the user has modified externally while
            // canonical was absent. The only preconditions
            // are that the canonical is still absent on
            // disk (so the plan's `last_installed_hash`
            // refers to genuine ownership the user
            // invalidated by editing) AND the manifest has
            // not drifted (so we are not silently dropping
            // ownership the user just re-acquired through a
            // concurrent adopt). The target file is never
            // touched; the existing modification is
            // preserved regardless of its current hash.
            if matches!(snapshot.canonical_state, CanonicalState::Absent)
                && item.last_installed_hash.as_ref() == manifest_hash.as_ref()
            {
                state.remove_owned(paths, &target_dir, &item.filename);
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "released".to_string(),
                    detail: "removed stale ownership entry".to_string(),
                    ok: true,
                });
            } else {
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "skipped".to_string(),
                    detail: format!(
                        "{} changed since plan; refresh to re-plan",
                        item.canonical_path.display()
                    ),
                    ok: true,
                });
            }
        } else {
            outcomes.push(ApplyOutcome {
                destination: item.destination.clone(),
                filename: item.filename.clone(),
                action: "skipped".to_string(),
                detail: format!("status: {}", item.status.label()),
                ok: true,
            });
        }
        return;
    }
    // Manifest drift: the State's owned hash for this row
    // and the plan's `last_installed_hash` must agree. If
    // they disagree, the action's ownership precondition no
    // longer holds and we refuse to proceed. This is the
    // per-item snapshot-vs-State check the spec calls out:
    // mismatch → retain ownership and surface a
    // refresh/retry error.
    if item.last_installed_hash.as_ref() != manifest_hash.as_ref() {
        outcomes.push(ApplyOutcome {
            destination: item.destination.clone(),
            filename: item.filename.clone(),
            action: "error".to_string(),
            detail: format!(
                "{} manifest drifted between plan and apply; refresh to re-plan",
                item.target_path.display()
            ),
            ok: false,
        });
        return;
    }
    match item.status {
        SyncStatus::NotInstalled => {
            // `NotInstalled` requires (a) verified canonical
            // bytes whose hash matches the snapshot and
            // (b) the target absent on disk. If anything
            // changed since plan we never overwrite.
            let Some((bytes, hash)) = snapshot.canonical_bytes else {
                let detail = match snapshot.canonical_state {
                    CanonicalState::PresentNotRegular => format!(
                        "{} is not a regular file; refresh and retry",
                        item.canonical_path.display()
                    ),
                    CanonicalState::Absent | CanonicalState::PresentRegular => format!(
                        "{} disappeared after plan; refresh and retry",
                        item.canonical_path.display()
                    ),
                };
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "error".to_string(),
                    detail,
                    ok: false,
                });
                return;
            };
            if Some(&hash) != item.canonical_hash.as_ref() {
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} changed since plan; refresh and retry",
                        item.canonical_path.display()
                    ),
                    ok: false,
                });
                return;
            }
            match &snapshot.target_state {
                TargetState::Absent => {}
                TargetState::NotRegular => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} is not a regular file; refusing to overwrite",
                            item.target_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
                TargetState::Regular { .. } => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} appeared after plan; refresh to re-plan",
                            item.target_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
            }
            write_or_record(paths, state, item, &bytes, &hash, "installed", outcomes);
        }
        SyncStatus::UpdateAvailable => {
            // `UpdateAvailable` requires verified source
            // bytes whose hash matches the snapshot, AND
            // the live target must equal the snapshot's
            // `target_hash` (== `last_installed_hash`) so
            // we know we are not overwriting an externally
            // edited file.
            let Some((bytes, hash)) = snapshot.canonical_bytes else {
                let detail = match snapshot.canonical_state {
                    CanonicalState::PresentNotRegular => format!(
                        "{} is not a regular file; refresh and retry",
                        item.canonical_path.display()
                    ),
                    CanonicalState::Absent | CanonicalState::PresentRegular => format!(
                        "{} disappeared after plan; refresh and retry",
                        item.canonical_path.display()
                    ),
                };
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "error".to_string(),
                    detail,
                    ok: false,
                });
                return;
            };
            if Some(&hash) != item.canonical_hash.as_ref() {
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} changed since plan; refresh and retry",
                        item.canonical_path.display()
                    ),
                    ok: false,
                });
                return;
            }
            match &snapshot.target_state {
                TargetState::Regular { hash: current } => {
                    if Some(current) != item.target_hash.as_ref() {
                        outcomes.push(ApplyOutcome {
                            destination: item.destination.clone(),
                            filename: item.filename.clone(),
                            action: "error".to_string(),
                            detail: format!(
                                "{} changed since plan; refresh to re-plan",
                                item.target_path.display()
                            ),
                            ok: false,
                        });
                        return;
                    }
                    if Some(current) != item.last_installed_hash.as_ref() {
                        outcomes.push(ApplyOutcome {
                            destination: item.destination.clone(),
                            filename: item.filename.clone(),
                            action: "error".to_string(),
                            detail: format!(
                                "{} was modified externally; refusing to overwrite",
                                item.target_path.display()
                            ),
                            ok: false,
                        });
                        return;
                    }
                }
                TargetState::NotRegular => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} is not a regular file; refusing to overwrite",
                            item.target_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
                TargetState::Absent => {
                    // Target vanished between plan and apply;
                    // the snapshot said `UpdateAvailable`
                    // but the live filesystem is
                    // `NotInstalled`. Refuse: a stale
                    // `UpdateAvailable` row must never
                    // silently become an install, because
                    // the user's last-installed hash is
                    // gone with the target and any owner
                    // check now overwrites something the
                    // user did not consent to install.
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} vanished after plan; refresh to re-plan",
                            item.target_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
            }
            write_or_record(paths, state, item, &bytes, &hash, "updated", outcomes);
        }
        SyncStatus::UpToDate => {
            // `UpToDate` adopts ownership on disk evidence:
            // the source still matches the snapshot and the
            // target is still the regular file whose hash
            // matches the plan's `target_hash`.
            let Some((_bytes, hash)) = snapshot.canonical_bytes else {
                let detail = match snapshot.canonical_state {
                    CanonicalState::PresentNotRegular => format!(
                        "{} is not a regular file; refresh and retry",
                        item.canonical_path.display()
                    ),
                    CanonicalState::Absent | CanonicalState::PresentRegular => format!(
                        "{} disappeared after plan; refresh and retry",
                        item.canonical_path.display()
                    ),
                };
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "error".to_string(),
                    detail,
                    ok: false,
                });
                return;
            };
            if Some(&hash) != item.canonical_hash.as_ref() {
                outcomes.push(ApplyOutcome {
                    destination: item.destination.clone(),
                    filename: item.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} changed since plan; refresh and retry",
                        item.canonical_path.display()
                    ),
                    ok: false,
                });
                return;
            }
            match &snapshot.target_state {
                TargetState::Regular { hash: current } => {
                    if Some(current) != item.target_hash.as_ref() {
                        outcomes.push(ApplyOutcome {
                            destination: item.destination.clone(),
                            filename: item.filename.clone(),
                            action: "error".to_string(),
                            detail: format!(
                                "{} changed since plan; refresh to re-plan",
                                item.target_path.display()
                            ),
                            ok: false,
                        });
                        return;
                    }
                }
                TargetState::NotRegular => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} is not a regular file; refresh to re-plan",
                            item.target_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
                TargetState::Absent => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} vanished after plan; refresh to re-plan",
                            item.target_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
            }
            // Manifest already agrees with the snapshot
            // (drift check above). Re-insert the verified
            // source hash so a tampered manifest snapshot
            // gets corrected to the live canonical.
            state.record_owned(paths, &target_dir, &item.filename, &hash);
            outcomes.push(ApplyOutcome {
                destination: item.destination.clone(),
                filename: item.filename.clone(),
                action: "kept".to_string(),
                detail: "already in sync".to_string(),
                ok: true,
            });
        }
        SyncStatus::Remove => {
            // `Remove` requires (a) verified canonical
            // absence (or non-regular source we refuse to
            // trust), AND (b) a live target whose hash
            // matches the snapshot's `target_hash` AND the
            // manifest's owned hash. A stale Remove must
            // never overwrite or delete a target that has
            // since been externally modified or vanished.
            match snapshot.canonical_state {
                CanonicalState::Absent => {}
                CanonicalState::PresentNotRegular => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} is not a regular file; refresh to re-plan",
                            item.canonical_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
                CanonicalState::PresentRegular => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} reappeared after plan; refresh to re-plan",
                            item.canonical_path.display()
                        ),
                        ok: false,
                    });
                    return;
                }
            }
            match &snapshot.target_state {
                TargetState::Absent => {
                    state.remove_owned(paths, &target_dir, &item.filename);
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "removed".to_string(),
                        detail: format!("already absent: {}", item.target_path.display()),
                        ok: true,
                    });
                }
                TargetState::NotRegular => {
                    outcomes.push(ApplyOutcome {
                        destination: item.destination.clone(),
                        filename: item.filename.clone(),
                        action: "error".to_string(),
                        detail: format!(
                            "{} is not a regular file; refresh to re-plan",
                            item.target_path.display()
                        ),
                        ok: false,
                    });
                }
                TargetState::Regular { hash: current } => {
                    if Some(current) != item.target_hash.as_ref() {
                        outcomes.push(ApplyOutcome {
                            destination: item.destination.clone(),
                            filename: item.filename.clone(),
                            action: "error".to_string(),
                            detail: format!(
                                "{} changed since plan; refresh to re-plan",
                                item.target_path.display()
                            ),
                            ok: false,
                        });
                        return;
                    }
                    if Some(current) != item.last_installed_hash.as_ref() {
                        outcomes.push(ApplyOutcome {
                            destination: item.destination.clone(),
                            filename: item.filename.clone(),
                            action: "error".to_string(),
                            detail: format!(
                                "{} was modified externally; refusing to remove",
                                item.target_path.display()
                            ),
                            ok: false,
                        });
                        return;
                    }
                    match fs::remove_file(&item.target_path) {
                        Ok(()) => {
                            state.remove_owned(paths, &target_dir, &item.filename);
                            outcomes.push(ApplyOutcome {
                                destination: item.destination.clone(),
                                filename: item.filename.clone(),
                                action: "removed".to_string(),
                                detail: format!("removed {}", item.target_path.display()),
                                ok: true,
                            });
                        }
                        Err(e) => outcomes.push(ApplyOutcome {
                            destination: item.destination.clone(),
                            filename: item.filename.clone(),
                            action: "error".to_string(),
                            detail: format!("remove {}: {}", item.target_path.display(), e),
                            ok: false,
                        }),
                    }
                }
            }
        }
        _ => unreachable!(),
    }
}

/// Per-item live snapshot. Holds exactly the verified observations
/// `apply_safe` needs for every action branch, so each branch can
/// check its preconditions against one source of truth instead of
/// re-reading the filesystem through duplicated `match` chains.
///
/// `canonical_state` covers the source side for `Remove` (which
/// requires genuine absence) and for `PreserveModified`. The
/// install/update branches use `canonical_bytes`, which is `None`
/// iff the source is absent.
struct ItemSnapshot {
    canonical_state: CanonicalState,
    canonical_bytes: Option<(Vec<u8>, String)>,
    target_state: TargetState,
}

enum CanonicalState {
    Absent,
    PresentRegular,
    PresentNotRegular,
}

fn revalidate_item(item: &SyncItem) -> std::result::Result<ItemSnapshot, String> {
    let canonical_state = match fs::symlink_metadata(&item.canonical_path) {
        Ok(meta) => {
            if meta.file_type().is_file() {
                CanonicalState::PresentRegular
            } else {
                CanonicalState::PresentNotRegular
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => CanonicalState::Absent,
        Err(e) => return Err(format!("stat {}: {}", item.canonical_path.display(), e)),
    };
    let canonical_bytes = match canonical_state {
        CanonicalState::PresentRegular => verified_canonical_bytes(&item.canonical_path)?,
        _ => None,
    };
    let target_state = verified_target_state(&item.target_path)?;
    Ok(ItemSnapshot {
        canonical_state,
        canonical_bytes,
        target_state,
    })
}

/// Shared writer for `NotInstalled` and `UpdateAvailable`. Both
/// branches need identical failure handling around `write_target`,
/// so the write itself lives in one place.
fn write_or_record(
    paths: &Paths,
    state: &mut State,
    item: &SyncItem,
    bytes: &[u8],
    hash: &str,
    action: &str,
    outcomes: &mut Vec<ApplyOutcome>,
) {
    match write_target(&item.target_path, bytes) {
        Ok(()) => {
            state.record_owned(paths, &item.destination.path_buf(), &item.filename, hash);
            outcomes.push(ApplyOutcome {
                destination: item.destination.clone(),
                filename: item.filename.clone(),
                action: action.to_string(),
                detail: format!("wrote {}", item.target_path.display()),
                ok: true,
            });
        }
        Err(e) => outcomes.push(ApplyOutcome {
            destination: item.destination.clone(),
            filename: item.filename.clone(),
            action: "error".to_string(),
            detail: format!("write {}: {}", item.target_path.display(), e),
            ok: false,
        }),
    }
}

/// Force-overwrite a single conflict after UI confirmation.
///
/// Re-hashes the target immediately before writing. If the target now equals
/// the canonical bytes (someone else already synced it) the call is a no-op
/// that records the new ownership. If the target file vanished or is no
/// longer a regular file, the call is refused.
pub fn force_install(
    paths: &Paths,
    mut state: State,
    destination: &Destination,
    filename: &str,
) -> Result<(State, ApplyOutcome)> {
    // Validate the configured canonical source BEFORE any file IO.
    // force_install reads from canonical and writes into the target,
    // and the call site is user-confirmed — so a missing source must
    // surface as an error rather than letting the read on
    // canonical_path return NotFound and the call claim a phantom
    // success.
    require_canonical_source(paths)?;
    ensure_destination_registered(paths, destination)?;
    let canonical_path = paths.canonical_dir.join(filename);
    let target_dir = destination.path_buf();
    let target_path = target_dir.join(filename);
    let meta = fs::symlink_metadata(&canonical_path)
        .with_context(|| format!("stat {}", canonical_path.display()))?;
    if !meta.file_type().is_file() {
        bail!(
            "refusing to install {}: not a regular file",
            canonical_path.display()
        );
    }
    let canonical_bytes =
        read_canonical_bytes(&canonical_path)?.ok_or_else(|| {
            anyhow!(
                "canonical source {} disappeared after stat",
                canonical_path.display()
            )
        })?;
    let canonical_hash = sha256_hex(&canonical_bytes);
    match fs::symlink_metadata(&target_path) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                bail!(
                    "refusing to overwrite {}: not a regular file",
                    target_path.display()
                );
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(anyhow!("stat {}: {}", target_path.display(), e)),
    }
    let target_hash = hash_file(&target_path)?;
    if target_hash.as_deref() == Some(canonical_hash.as_str()) {
        // Already in sync; just adopt ownership.
        state.record_owned(paths, &target_dir, filename, &canonical_hash);
        write_state(&paths.state_file, &state)?;
        return Ok((
            state,
            ApplyOutcome {
                destination: destination.clone(),
                filename: filename.to_string(),
                action: "kept".to_string(),
                detail: "already in sync".to_string(),
                ok: true,
            },
        ));
    }
    write_target(&target_path, &canonical_bytes)?;
    state.record_owned(paths, &target_dir, filename, &canonical_hash);
    write_state(&paths.state_file, &state)?;
    Ok((
        state,
        ApplyOutcome {
            destination: destination.clone(),
            filename: filename.to_string(),
            action: "force installed".to_string(),
            detail: format!("wrote {}", target_path.display()),
            ok: true,
        },
    ))
}

/// One conflict explicitly selected from a Sync result and confirmed by
/// the user. The two hashes are the confirmation evidence the Sync result
/// exposed (rendered canonical source bytes vs. current target bytes);
/// the resolver refuses the row if either no longer matches the live plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictSelection {
    pub filename: String,
    pub source_hash: String,
    pub target_hash: String,
}

fn is_plain_md_filename(filename: &str) -> bool {
    if filename.is_empty()
        || filename == "."
        || filename == ".."
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains('\0')
        || !filename.ends_with(".md")
    {
        return false;
    }
    let mut components = Path::new(filename).components();
    matches!(components.next(), Some(std::path::Component::Normal(_)))
        && components.next().is_none()
}

/// Resolve explicitly selected conflicts with cooperative cancellation.
///
/// This is the only path that overwrites a `Conflict` target from the GUI
/// Sync flow. It revalidates, per row, that the bound destination is still
/// registered, that a fresh plan still classifies the file as `Conflict`,
/// and that the live rendered source bytes and target bytes match the
/// confirmation evidence exactly. Any mismatch, manipulated filename,
/// symlink/non-regular entry, or non-conflict status is refused with an
/// `error` outcome and leaves the target, state, and every unselected file
/// untouched. Successful rows write via `write_target`, record ownership
/// in the manifest, and persist immediately (partial without rollback).
pub fn apply_conflict_resolutions_controlled(
    paths: &Paths,
    mut state: State,
    destination: &Destination,
    selections: Vec<ConflictSelection>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<ApplyOutcome>)> {
    if selections.is_empty() {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(
                "no conflicts selected; select at least one conflict from the Sync result"
                    .to_string(),
            ),
        };
    }
    let mut seen = HashSet::new();
    for selection in &selections {
        if !is_plain_md_filename(&selection.filename) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(format!(
                    "refusing to resolve `{}`: conflict filename must be a plain .md file name",
                    selection.filename
                )),
            };
        }
        if !seen.insert(selection.filename.clone()) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(format!(
                    "duplicate conflict selection for `{}`",
                    selection.filename
                )),
            };
        }
        if selection.source_hash.trim().is_empty() || selection.target_hash.trim().is_empty() {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(format!(
                    "conflict evidence for `{}` is incomplete; refresh Sync before resolving",
                    selection.filename
                )),
            };
        }
    }
    if let Err(detail) = require_canonical_source(paths) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(detail.to_string()),
        };
    }
    if let Err(e) = ensure_destination_registered(paths, destination) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(e.to_string()),
        };
    }
    let total = selections.len();
    let mut outcomes = Vec::new();
    let mut last_persisted = state.clone();
    for (idx, selection) in selections.into_iter().enumerate() {
        if run_cancel_checked(
            token,
            sink,
            Progress {
                stage: "agents: conflict",
                item: Some(selection.filename.clone()),
                processed: idx,
                total: Some(total),
            },
        ) {
            return OperationReport {
                finish: Finish::Cancelled,
                partial: (state, outcomes),
                error: Some("cancelled before conflict row".to_string()),
            };
        }
        if let Err(e) = ensure_destination_registered(paths, destination) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, outcomes),
                error: Some(e.to_string()),
            };
        }
        let plan = match plan_for(paths, &state, destination) {
            Ok(plan) => plan,
            Err(e) => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail: format!("cannot revalidate conflict plan: {e}"),
                    ok: false,
                });
                continue;
            }
        };
        let Some(item) = plan
            .into_iter()
            .find(|item| item.filename == selection.filename)
        else {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "`{}` is not in the current sync plan; refresh before resolving conflicts",
                    selection.filename
                ),
                ok: false,
            });
            continue;
        };
        if item.status != SyncStatus::Conflict {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "{} is no longer a conflict ({}); refresh before resolving conflicts",
                    item.target_path.display(),
                    item.status.label()
                ),
                ok: false,
            });
            continue;
        }
        if item.canonical_hash.as_deref() != Some(selection.source_hash.as_str())
            || item.target_hash.as_deref() != Some(selection.target_hash.as_str())
        {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "{} changed since confirmation; refresh Sync before resolving conflicts",
                    item.target_path.display()
                ),
                ok: false,
            });
            continue;
        }
        if item.target_path != destination.path_buf().join(&selection.filename)
            || item.canonical_path != paths.canonical_dir.join(&selection.filename)
        {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "refusing to resolve `{}`: planned path escaped the bound destination or source",
                    selection.filename
                ),
                ok: false,
            });
            continue;
        }
        let snapshot = match revalidate_item(&item) {
            Ok(snapshot) => snapshot,
            Err(detail) => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail,
                    ok: false,
                });
                continue;
            }
        };
        let (bytes, hash) = match (&snapshot.canonical_state, snapshot.canonical_bytes) {
            (CanonicalState::PresentRegular, Some((bytes, hash)))
                if hash == selection.source_hash =>
            {
                (bytes, hash)
            }
            (CanonicalState::PresentNotRegular, _) => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} is not a regular file; refusing to resolve conflict",
                        item.canonical_path.display()
                    ),
                    ok: false,
                });
                continue;
            }
            _ => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} changed since confirmation; refresh Sync before resolving conflicts",
                        item.target_path.display()
                    ),
                    ok: false,
                });
                continue;
            }
        };
        match &snapshot.target_state {
            TargetState::Regular { hash: target_hash } if *target_hash == selection.target_hash => {
            }
            TargetState::NotRegular => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} is not a regular file; refusing to overwrite",
                        item.target_path.display()
                    ),
                    ok: false,
                });
                continue;
            }
            TargetState::Absent => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} vanished since confirmation; refresh Sync before resolving conflicts",
                        item.target_path.display()
                    ),
                    ok: false,
                });
                continue;
            }
            TargetState::Regular { .. } => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail: format!(
                        "{} changed since confirmation; refresh Sync before resolving conflicts",
                        item.target_path.display()
                    ),
                    ok: false,
                });
                continue;
            }
        }
        match write_target(&item.target_path, &bytes) {
            Ok(()) => {
                state.record_owned(paths, &destination.path_buf(), &selection.filename, &hash);
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "resolved".to_string(),
                    detail: format!(
                        "resolved confirmed conflict: wrote {}",
                        item.target_path.display()
                    ),
                    ok: true,
                });
                if state != last_persisted {
                    if let Err(e) = write_state(&paths.state_file, &state) {
                        return OperationReport {
                            finish: Finish::Failed,
                            partial: (state, outcomes),
                            error: Some(format!(
                                "{} manifest write failed after resolving {}; manifest may have changed and was not saved: {}",
                                item.target_path.display(),
                                selection.filename,
                                e
                            )),
                        };
                    }
                    last_persisted = state.clone();
                }
            }
            Err(e) => outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!("write {}: {}", item.target_path.display(), e),
                ok: false,
            }),
        }
    }
    sink(Progress {
        stage: "agents: conflict",
        item: None,
        processed: total,
        total: Some(total),
    });
    OperationReport {
        finish: Finish::Completed,
        partial: (state, outcomes),
        error: None,
    }
}

/// One removal explicitly selected from a Sync result and confirmed by
/// the user. `target_hash` and `owned_hash` are the hashes the Sync
/// result exposed for the owned target; the resolver re-plans and
/// refuses the row if the file is no longer a `Remove` candidate or
/// either hash changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemovalSelection {
    pub filename: String,
    pub target_hash: String,
    pub owned_hash: String,
}

/// Resolve explicitly selected removals with cooperative cancellation.
///
/// This is the only path that deletes a `Remove` target from the GUI
/// Sync flow. Every selected row is revalidated against a fresh plan
/// for the bound destination, the selected hashes, the manifest
/// ownership entry, and the exact canonical/target paths before
/// `apply_one_row` removes it. Any mismatch, manipulated filename,
/// duplicate selection, symlink/non-regular entry, or non-`Remove`
/// status is refused with an `error` outcome and leaves the target,
/// state, and every unselected file untouched. Successful rows persist
/// immediately (partial without rollback) and no ownership cleanup
/// pass runs for the destination.
pub fn apply_removals_controlled(
    paths: &Paths,
    mut state: State,
    destination: &Destination,
    selections: Vec<RemovalSelection>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<ApplyOutcome>)> {
    if selections.is_empty() {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(
                "no removals selected; select at least one removal from the Sync result"
                    .to_string(),
            ),
        };
    }
    let mut seen = HashSet::new();
    for selection in &selections {
        if !is_plain_md_filename(&selection.filename) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(format!(
                    "refusing to remove `{}`: filename must be a plain .md file name",
                    selection.filename
                )),
            };
        }
        if !seen.insert(selection.filename.clone()) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(format!(
                    "duplicate removal selection for `{}`",
                    selection.filename
                )),
            };
        }
        if selection.target_hash.trim().is_empty() || selection.owned_hash.trim().is_empty() {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(format!(
                    "removal evidence for `{}` is incomplete; refresh Sync before confirming",
                    selection.filename
                )),
            };
        }
    }
    if let Err(detail) = require_canonical_source(paths) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(detail.to_string()),
        };
    }
    if let Err(e) = ensure_destination_registered(paths, destination) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(e.to_string()),
        };
    }
    let total = selections.len();
    let mut outcomes = Vec::new();
    let mut last_persisted = state.clone();
    for (idx, selection) in selections.into_iter().enumerate() {
        if run_cancel_checked(
            token,
            sink,
            Progress {
                stage: "agents: removal",
                item: Some(selection.filename.clone()),
                processed: idx,
                total: Some(total),
            },
        ) {
            return OperationReport {
                finish: Finish::Cancelled,
                partial: (state, outcomes),
                error: Some("cancelled before removal row".to_string()),
            };
        }
        if let Err(e) = ensure_destination_registered(paths, destination) {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, outcomes),
                error: Some(e.to_string()),
            };
        }
        let plan = match plan_for(paths, &state, destination) {
            Ok(plan) => plan,
            Err(e) => {
                outcomes.push(ApplyOutcome {
                    destination: destination.clone(),
                    filename: selection.filename.clone(),
                    action: "error".to_string(),
                    detail: format!("cannot revalidate removal plan: {e}"),
                    ok: false,
                });
                continue;
            }
        };
        let Some(item) = plan
            .into_iter()
            .find(|item| item.filename == selection.filename)
        else {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "`{}` is not in the current sync plan; refresh before confirming removals",
                    selection.filename
                ),
                ok: false,
            });
            continue;
        };
        if item.status != SyncStatus::Remove {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "{} is no longer a removal candidate ({}); refresh before confirming removals",
                    item.target_path.display(),
                    item.status.label()
                ),
                ok: false,
            });
            continue;
        }
        if item.target_hash.as_deref() != Some(selection.target_hash.as_str())
            || item.last_installed_hash.as_deref() != Some(selection.owned_hash.as_str())
        {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "{} changed since confirmation; refresh Sync before confirming removals",
                    item.target_path.display()
                ),
                ok: false,
            });
            continue;
        }
        if item.target_path != destination.path_buf().join(&selection.filename)
            || item.canonical_path != paths.canonical_dir.join(&selection.filename)
        {
            outcomes.push(ApplyOutcome {
                destination: destination.clone(),
                filename: selection.filename.clone(),
                action: "error".to_string(),
                detail: format!(
                    "refusing to remove `{}`: planned path escaped the bound destination or source",
                    selection.filename
                ),
                ok: false,
            });
            continue;
        }
        apply_one_row(paths, &item, &mut state, &mut outcomes);
        if state != last_persisted {
            if let Err(e) = write_state(&paths.state_file, &state) {
                return OperationReport {
                    finish: Finish::Failed,
                    partial: (state, outcomes),
                    error: Some(format!(
                        "{} manifest write failed after removing {}; manifest may have changed and was not saved: {}",
                        item.target_path.display(),
                        selection.filename,
                        e
                    )),
                };
            }
            last_persisted = state.clone();
        }
    }
    sink(Progress {
        stage: "agents: removal",
        item: None,
        processed: total,
        total: Some(total),
    });
    OperationReport {
        finish: Finish::Completed,
        partial: (state, outcomes),
        error: None,
    }
}

/// Readable on-demand comparison of the rendered canonical bytes for
/// one agent against its target in one registered destination.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncComparison {
    pub filename: String,
    pub status: SyncStatus,
    pub source_hash: Option<String>,
    pub target_hash: Option<String>,
    pub source_text: Option<String>,
    pub target_text: Option<String>,
    pub diff: String,
}

/// Compare one plain `.md` file that belongs to the current sync plan
/// for a registered destination. Only the exact rendered canonical
/// source path and the exact destination target path are read; both
/// must pass regular-file checks. Unregistered destinations, stale
/// destination paths, manipulated filenames, non-`.md` names, and
/// files outside the plan are rejected before any target/source read.
pub fn compare_for_destination(
    paths: &Paths,
    state: &State,
    destination: &Destination,
    filename: &str,
) -> Result<SyncComparison> {
    if !is_plain_md_filename(filename) {
        bail!("compare filename `{filename}` must be a plain .md file name");
    }
    validate_destination(paths, destination)?;
    require_canonical_source(paths)?;
    ensure_destination_registered(paths, destination)?;
    let item = plan_for_filter(paths, state, destination, Some(filename))?
        .pop()
        .ok_or_else(|| {
            anyhow!(
                "`{filename}` is not in the current sync plan for destination `{}`",
                destination.name
            )
        })?;
    if item.target_path != destination.path_buf().join(filename)
        || item.canonical_path != paths.canonical_dir.join(filename)
    {
        bail!(
            "refusing to compare `{filename}`: planned path escaped the bound destination or source"
        );
    }
    let source =
        verified_canonical_bytes(&item.canonical_path).map_err(|detail| anyhow!(detail))?;
    let source_text = match source {
        Some((bytes, hash)) => Some((
            String::from_utf8(bytes).map_err(|e| {
                anyhow!(
                    "canonical source {} is not valid UTF-8: {e}",
                    item.canonical_path.display()
                )
            })?,
            hash,
        )),
        None => None,
    };
    let target_text =
        match verified_target_state(&item.target_path).map_err(|detail| anyhow!(detail))? {
            TargetState::Absent => None,
            TargetState::NotRegular => bail!(
                "target {} is not a regular file; refusing to compare",
                item.target_path.display()
            ),
            TargetState::Regular { hash } => {
                let bytes = fs::read(&item.target_path)
                    .with_context(|| format!("read {}", item.target_path.display()))?;
                let actual = sha256_hex(&bytes);
                if actual != hash {
                    bail!(
                        "{} changed while comparing; retry",
                        item.target_path.display()
                    );
                }
                Some((
                    String::from_utf8(bytes).map_err(|e| {
                        anyhow!(
                            "target {} is not valid UTF-8: {e}",
                            item.target_path.display()
                        )
                    })?,
                    hash,
                ))
            }
        };
    let source_hash = source_text.as_ref().map(|(_, hash)| hash.clone());
    let target_hash = target_text.as_ref().map(|(_, hash)| hash.clone());
    let status = classify(
        source_hash.as_ref(),
        target_hash.as_ref(),
        item.last_installed_hash.as_ref(),
    );
    let diff = render_line_diff(
        source_text.as_ref().map(|(text, _)| text.as_str()),
        target_text.as_ref().map(|(text, _)| text.as_str()),
    );
    Ok(SyncComparison {
        filename: filename.to_string(),
        status,
        source_hash,
        target_hash,
        source_text: source_text.map(|(text, _)| text),
        target_text: target_text.map(|(text, _)| text),
        diff,
    })
}

fn render_line_diff(source: Option<&str>, target: Option<&str>) -> String {
    let old: Vec<&str> = source.unwrap_or("").lines().collect();
    let new: Vec<&str> = target.unwrap_or("").lines().collect();
    let mut out = String::from("--- source (rendered)\n+++ destination\n");
    if source == target {
        out.push_str("(no changes)\n");
        return out;
    }
    if source.is_some() && target.is_some() && old == new {
        out.push_str("(line endings or final newline differ)\n");
        return out;
    }
    if old.len().saturating_mul(new.len()) > 4_000_000 {
        for line in &old {
            out.push_str("- ");
            out.push_str(line);
            out.push('\n');
        }
        for line in &new {
            out.push_str("+ ");
            out.push_str(line);
            out.push('\n');
        }
        return out;
    }
    let n = old.len();
    let m = new.len();
    let mut dp = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i][j] = if old[i] == new[j] {
                dp[i + 1][j + 1] + 1
            } else {
                dp[i + 1][j].max(dp[i][j + 1])
            };
        }
    }
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if old[i] == new[j] {
            out.push_str("  ");
            out.push_str(old[i]);
            out.push('\n');
            i += 1;
            j += 1;
        } else if dp[i + 1][j] >= dp[i][j + 1] {
            out.push_str("- ");
            out.push_str(old[i]);
            out.push('\n');
            i += 1;
        } else {
            out.push_str("+ ");
            out.push_str(new[j]);
            out.push('\n');
            j += 1;
        }
    }
    while i < n {
        out.push_str("- ");
        out.push_str(old[i]);
        out.push('\n');
        i += 1;
    }
    while j < m {
        out.push_str("+ ");
        out.push_str(new[j]);
        out.push('\n');
        j += 1;
    }
    out
}

#[derive(Debug, Clone)]
pub struct ApplyOutcome {
    pub destination: Destination,
    pub filename: String,
    pub action: String,
    pub detail: String,
    pub ok: bool,
}
