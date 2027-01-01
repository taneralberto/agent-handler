//! Front-end-agnostic workflows for the agenthd runtime.
//!
//! Each entry point here orchestrates the data-store primitives in
//! `crate::store` and `crate::agent` and returns typed outcomes
//! (`CheckoutStatus`, `ApplyError`, `Vec<Agent>`, the Skills
//! orchestration's `Option<(State, Vec<SkillOutcome>)>`). Callers
//! decide how to render or transition around them.
//!
//! Flows:
//!
//! 1. [`read_checkout`] classifies the persisted `settings.json`:
//!    a missing file is `Empty`, a valid path is `Ready`, a moved
//!    or otherwise invalid path is `Stale` with the raw invalid
//!    text so the editor can prefill it. I/O / parse failures
//!    propagate as `Err` so callers can decide whether to surface
//!    them or fall back to first-run.
//!
//! 2. [`apply_checkout`] validates a user-typed path, persists it
//!    through the store, re-validates the post-write state, and
//!    only then mutates `Paths::canonical_dir`. The ordering is
//!    pinned (trim → empty → absolute → validate → save →
//!    revalidate → mutate) so the visible failure modes stay
//!    identical to the prior TUI it replaces. `ensure_dirs` is
//!    deliberately NOT called: the runtime already created the
//!    agenthd root and target trees at startup, and a configured
//!    checkout's `agents/` directory must already exist (the
//!    validator requires it). Calling `ensure_dirs` here would
//!    also risk silently masking a real I/O error.
//!
//! 3. [`list_canonical_agents`] loads the configured checkout's
//!    `agents/` directory and returns the agents sorted by name.
//!    The configured source is validated by `load_canonical` up
//!    front, so a missing or moved checkout is an explicit error
//!    rather than an empty list. A valid empty directory returns
//!    an empty vec; the caller decides what to render around it.
//!
//! 4. [`plan_then_apply_skills`] is the Skills-install
//!    orchestration the TUI's `apply_skills_install` handler used
//!    to inline: take a freshly-loaded `State`, replan from disk,
//!    and only call `apply_skills` if the plan is non-empty. Empty
//!    plan is `Ok(None)` and writes nothing; non-empty plan returns
//!    the post-apply `(State, Vec<SkillOutcome>)`. No force-
//!    overwrite is performed on conflicts — the store layer's
//!    `Conflict` row surfaces a `skipped` outcome with `ok = true`.
//!
//! 5. [`plan_then_apply_agents_safe`] is the per-destination agent
//!    safe-install orchestration the TUI's `apply_safe_install`
//!    handler used to inline: take a freshly-loaded `State` and
//!    the bound named destination, fail-closed via `load_canonical`
//!    before any target-side read, replan via `plan_for` from
//!    disk, and only call `apply_safe` if the plan is non-empty.
//!    Empty plan is `Ok(None)` and writes nothing; non-empty plan
//!    returns the post-apply `(State, Vec<ApplyOutcome>)`. The
//!    `force_install` path stays on the TUI side — this workflow
//!    is the safe-install mirror of [`plan_then_apply_skills`]
//!    and never force-overwrites. Signature mirrors
//!    [`plan_then_apply_skills`]: a concrete `Destination`, no UI
//!    preconditions in the contract.
//!
//! 6. [`save_agent`] is the validate-then-commit editor save the
//!    TUI and GUI share. In-place updates delegate to
//!    `save_canonical`. Renames validate the material, source
//!    hash, and destination collision before writing a no-clobber
//!    new canonical file; when only the name changed the original
//!    canonical bytes are preserved verbatim, and any later failure
//!    rolls back the new file so the original file is never lost.
//!    Rename precondition errors are prefixed `"rename: "`; save
//!    validation errors keep the `"save: "` prefix.

use crate::agent::{canonical_path, Agent};
use crate::operation::{CancelToken, Finish, OperationReport, Progress};
use crate::store::{
    apply_safe, apply_safe_controlled, apply_safe_controlled_scoped, apply_skills,
    apply_skills_configured, apply_skills_configured_controlled, apply_skills_controlled,
    canonical_dir_from, ensure_destination_registered, ensure_skill_destination_registered,
    hash_file, load_agent_for_edit, load_canonical, load_settings, load_skill_destinations,
    plan_all_destinations, plan_for, plan_for_agent,
    plan_for_destination, plan_for_destination_skill, plan_for_skill, plan_skills,
    save_canonical, save_settings, sha256_hex, validate_checkout_path, write_new_canonical,
    ApplyOutcome, Destination, Paths, Settings, SkillAction, SkillDestination,
    SkillDestinationOutcome, SkillOutcome, SkillPlanItem, State, SyncItem, SyncStatus,
};
use anyhow::{anyhow, bail, Result};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// What the persisted `settings.json` contains, classified for
/// the Settings screen. A missing settings file is `Empty`; a
/// valid persisted path is `Ready`; a path that fails
/// `validate_checkout_path` is `Stale` and carries the raw
/// invalid text so the editor can prefill it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckoutStatus {
    /// The persisted path is valid. The wrapped `PathBuf` is the
    /// absolute checkout path; callers append `agents/` to reach
    /// the canonical directory when they need it.
    Ready(PathBuf),
    /// The persisted path exists on disk but fails validation
    /// (the checkout has moved, is now a symlink, etc.). The raw
    /// text is preserved so the editor can prefill it; the banner
    /// is the validation error formatted for display.
    Stale { raw: PathBuf, banner: String },
    /// No settings file exists yet.
    Empty,
}

/// Read and classify the persisted checkout. I/O and parse
/// failures propagate as `Err` so the caller can decide whether
/// to surface them or fall back to first-run.
pub fn read_checkout(settings_file: &Path) -> Result<CheckoutStatus> {
    let settings = match load_settings(settings_file)? {
        Some(s) => s,
        None => return Ok(CheckoutStatus::Empty),
    };
    let raw = PathBuf::from(&settings.checkout_path);
    match validate_checkout_path(&raw) {
        Ok(()) => Ok(CheckoutStatus::Ready(raw)),
        Err(err) => {
            // Validation-error banner; the CLI boot path appends
            // its own `--repo` hint on top of this string.
            let banner = format!("configured checkout `{}` is unusable: {err}", raw.display());
            Ok(CheckoutStatus::Stale { raw, banner })
        }
    }
}

/// Apply-time failure modes. Each variant carries the exact
/// text the TUI currently surfaces so the visible UI is
/// preserved bit-for-bit. The `.message()` accessor returns the
/// display string the screen renders into its error field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyError {
    /// The buffer was empty after trimming. Distinct from
    /// `NotAbsolute` so the screen can render the empty-specific
    /// hint instead of the "not absolute" prefix.
    Empty,
    /// The trimmed path was non-empty but not absolute.
    NotAbsolute(PathBuf),
    /// `validate_checkout_path` refused the path (missing,
    /// symlink, missing `agents/`, etc.). The string is the
    /// store error verbatim — the TUI renders it as-is.
    Invalid(String),
    /// Reading the existing settings file failed. Propagated so an
    /// apply cannot silently overwrite a malformed settings file and
    /// lose its contents. Already prefixed with `"read settings: "`.
    Read(String),
    /// `save_settings` failed (I/O error, malformed JSON before
    /// write, etc.). The string is already prefixed with
    /// `"write settings: "` for parity with the TUI's existing
    /// screen-local message.
    Save(String),
    /// The post-write revalidation failed. The settings file is
    /// on disk but the configured checkout no longer passes
    /// validation. The string is already prefixed with
    /// `"re-validate: "` for parity with the TUI's existing
    /// screen-local message.
    Revalidate(String),
}

impl ApplyError {
    /// Visible error message. Matches the exact text the TUI
    /// surfaces in its `path_input.error` field today.
    pub fn message(&self) -> String {
        match self {
            ApplyError::Empty => "checkout path is empty; type the absolute path".to_string(),
            ApplyError::NotAbsolute(path) => {
                format!("`{}` is not an absolute path", path.display())
            }
            // `Invalid` carries the store error verbatim; `Read`,
            // `Save`, and `Revalidate` already carry their
            // `read settings: ` / `write settings: ` / `re-validate: `
            // prefixes.
            ApplyError::Invalid(s)
            | ApplyError::Read(s)
            | ApplyError::Save(s)
            | ApplyError::Revalidate(s) => s.clone(),
        }
    }
}

/// Validate, persist, re-validate, and (only on full success)
/// mutate `paths.canonical_dir`. The trimmed path is returned
/// alongside the mutated paths so the caller can use it for
/// success-status messages without re-parsing the input.
///
/// On any failure `paths` is left untouched — the caller can
/// keep using its existing canonical directory even when the
/// user submits a bogus path.
///
/// `ensure_dirs` is intentionally NOT called: that helper
/// creates the output target trees and the agenthd root, but it
/// must not be conflated with the apply path. The runtime
/// already created those at startup; the configured checkout's
/// `agents/` directory is what the apply validates, not what it
/// makes.
pub fn apply_checkout(paths: &mut Paths, input: &str) -> Result<PathBuf, ApplyError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(ApplyError::Empty);
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(ApplyError::NotAbsolute(path));
    }
    if let Err(err) = validate_checkout_path(&path) {
        return Err(ApplyError::Invalid(err.to_string()));
    }
    let existing = match load_settings(&paths.settings_file) {
        Ok(existing) => existing,
        Err(err) if paths.settings_file.exists() => {
            return Err(ApplyError::Read(format!("read settings: {err}")))
        }
        // The settings path itself is unreadable/blocked (for
        // example its parent is a file): do not mask the
        // subsequent `write settings:` failure.
        Err(_) => None,
    };
    let settings = Settings::for_checkout(path.to_string_lossy().into_owned(), existing.as_ref());
    let validation_paths = Paths {
        canonical_dir: path.join("agents"),
        ..paths.clone()
    };
    if let Err(err) = crate::store::validate_destinations(&validation_paths, &settings.destinations)
    {
        return Err(ApplyError::Invalid(err.to_string()));
    }
    if let Err(err) = crate::store::validate_skill_destinations_with_agents(
        &validation_paths,
        &settings.skill_destinations,
        &settings.destinations,
    ) {
        return Err(ApplyError::Invalid(err.to_string()));
    }
    if let Err(err) = save_settings(&paths.settings_file, &settings) {
        return Err(ApplyError::Save(format!("write settings: {err}")));
    }
    let new_canonical = match canonical_dir_from(&paths.agenthd_root, &settings) {
        Ok(p) => p,
        Err(err) => {
            return Err(ApplyError::Revalidate(format!("re-validate: {err}")));
        }
    };
    paths.canonical_dir = new_canonical;
    Ok(path)
}

/// Sorted canonical agents. The configured-checkout `agents/`
/// directory is validated by `load_canonical` up front, so a
/// missing or moved checkout is an explicit error rather than
/// an empty vec. A valid empty directory (a freshly-cloned
/// checkout with no `.md` files) returns an empty vec; the
/// caller decides what UI to render around it.
pub fn list_canonical_agents(paths: &Paths) -> Result<Vec<Agent>> {
    let map = load_canonical(paths)?;
    let mut agents: Vec<Agent> = map.into_values().map(|(agent, _)| agent).collect();
    agents.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(agents)
}

/// Skills-install orchestration, UI-agnostic.
///
/// The caller has already reloaded `State` from disk (matching the
/// reload the Skills screen performs at the top of its install
/// handler); the workflow takes that fresh `State`, replans from
/// disk, and only invokes `apply_skills` when the plan is
/// non-empty. An empty plan is a no-op: `apply_skills` is not
/// called, no skill files are written, and `state.json` is not
/// rewritten.
///
/// Returns:
///
/// - `Ok(None)` — the replan produced no actionable rows. The
///   caller's `State` is the freshly-loaded value and is
///   authoritative; no disk write happens on this path.
/// - `Ok(Some((state, outcomes)))` — `apply_skills` ran; outcomes
///   describe what happened per skill, and the returned `state`
///   is the post-apply manifest (which `apply_skills` persists
///   only if it actually changed). Conflict rows in `outcomes`
///   carry `ok = true` because the refusal to overwrite is the
///   contract — the installer never force-overwrites a target
///   with different bytes.
/// - `Err(_)` — the replan or the apply failed. The caller's
///   in-memory `State` (the freshly-loaded value) remains valid;
///   this function does not return partial state on error.
///
/// The function does not render, mutate UI status, or call into
/// the TUI. The Skills screen keeps its state/status/key handling
/// and only delegates the orchestration here.
pub fn plan_then_apply_skills(
    paths: &Paths,
    state: State,
) -> Result<Option<(State, Vec<SkillOutcome>)>> {
    // Replan from disk before deciding whether to apply. The
    // store's `plan` walks the source tree fresh, so the caller's
    // `state` only seeds the manifest lookups; the per-row
    // decisions come from what is actually on disk now. This is
    // the "no invocar apply si plan vacío" guard: an empty plan
    // short-circuits before any filesystem write.
    let plan = plan_skills(paths, &state)?;
    if plan.is_empty() {
        return Ok(None);
    }
    let (new_state, outcomes) = apply_skills(paths, state, plan)?;
    Ok(Some((new_state, outcomes)))
}

/// Per-destination safe-install orchestration, UI-agnostic.
///
/// The caller has already reloaded `State` from disk (matching the
/// reload the Install/Update screen performs at the top of its
/// safe-install handler) and resolved the bound named `Destination`
/// from its UI state. The workflow fail-closed-loads the
/// canonical source, replans from disk via `plan_for`, and only
/// invokes `apply_safe` when the plan is non-empty. An empty
/// plan is a no-op: `apply_safe` is not called, no agent files
/// are written, and `state.json` is not rewritten. The
/// `force_install` path stays on the TUI side — this workflow
/// is the safe-install mirror of [`plan_then_apply_skills`] and
/// never force-overwrites a conflict target.
///
/// Signature mirrors [`plan_then_apply_skills`]: a concrete
/// `Destination` (not `Option<Destination>`) so the workflow
/// stays free of UI preconditions like "no harness is bound".
/// The TUI owns that guard; on the no-target path the TUI
/// runs `load_canonical` once on its own to preserve the
/// original inline ordering (`load_canonical` runs before the
/// target guard surfaces `pick a harness first`), then maps
/// the success into `"pick a harness first"`. On the normal
/// path (target bound) the workflow is the single owner of
/// `load_canonical` — no duplication.
///
/// Returns:
///
/// - `Ok(None)` — the replan produced no actionable rows. The
///   caller's `State` is the freshly-loaded value and is
///   authoritative; no disk write happens on this path.
/// - `Ok(Some((state, outcomes)))` — `apply_safe` ran; outcomes
///   describe what happened per agent file, and the returned
///   `state` is the post-apply manifest (which `apply_safe`
///   persists only if it actually changed). Conflict rows in
///   `outcomes` carry `ok = true` because the refusal to
///   overwrite is the contract — the installer never force-
///   overwrites a target with different bytes.
/// - `Err(_)` — the source load, the replan, or the apply
///   failed. The caller's in-memory `State` (the freshly-loaded
///   value) remains valid; this function does not return partial
///   state on error.
///
/// The function does not render, mutate UI status, or call into
/// the TUI. The Install/Update screen keeps its state/status/
/// key handling and only delegates the orchestration here. The
/// caller is responsible for the post-apply refresh that
/// rebuilds the visible item list.
pub fn plan_then_apply_agents_safe(
    paths: &Paths,
    state: State,
    destination: &Destination,
) -> Result<Option<(State, Vec<ApplyOutcome>)>> {
    // Fail closed on the canonical source BEFORE any target-side
    // read. The configured checkout has to be a real directory
    // with parseable agent files; without that guard the
    // planner could otherwise produce a `Remove` row that
    // `apply_safe` would later honor (silently deleting an
    // installed target) even though the source has vanished.
    load_canonical(paths)?;
    // Replan from disk before deciding whether to apply. The
    // store's `plan_for` walks both the source and target fresh,
    // so the caller's `state` only seeds the manifest lookups;
    // the per-row decisions come from what is actually on disk
    // now. This is the "no invocar apply si plan vacío" guard:
    // an empty plan short-circuits before any filesystem write.
    let plan = plan_for(paths, &state, destination)?;
    if plan.is_empty() {
        return Ok(None);
    }
    ensure_destination_registered(paths, destination)?;
    let (new_state, outcomes) = apply_safe(paths, state, plan)?;
    Ok(Some((new_state, outcomes)))
}

/// Per-target safe-install orchestration with cooperative
/// cancellation and progress reporting.
///
/// Three checkpoints, in order:
///
/// 1. **Initial checkpoint** — fires before any source/target
///    read. A cancel here is honored before any disk IO and
///    returns `Finish::Cancelled` with the unchanged freshly-loaded
///    `State`. This is the GUI's chance to abort a queued run
///    without ever touching the source tree.
/// 2. **Existing canonical validation + replan** — the same
///    `load_canonical` + `plan_for` chain
///    [`plan_then_apply_agents_safe`] uses; this is a
///    **non-cancellable** unit by contract (planning/reading the
///    tree is cheap and atomic enough that introducing a cancel
///    seam here would just race with the tree walk itself). A
///    failure here returns `Finish::Failed` with the partial
///    state.
/// 3. **Apply controlled** — [`apply_safe_controlled`] handles
///    the per-row cancel checks. An empty plan short-circuits
///    between checkpoints 2 and 3 with `Finish::Completed` and no
///    disk write.
///
/// Returns an [`OperationReport`] whose `partial` is the fresh
/// `(State, Vec<ApplyOutcome>)` pair. On `Finish::Failed` or
/// `Finish::Cancelled` the caller is expected to keep the partial
/// state and refresh its UI; the workflow does not roll back or
/// surface legacy-style `Result::Err` for cooperative cancellation.
pub fn plan_then_apply_agents_safe_controlled(
    paths: &Paths,
    state: State,
    destination: &Destination,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<ApplyOutcome>)> {
    // Initial checkpoint.
    if token.is_requested() {
        return OperationReport {
            finish: Finish::Cancelled,
            partial: (state, Vec::new()),
            error: Some("cancelled before plan".to_string()),
        };
    }
    sink(Progress {
        stage: "agents: plan",
        item: None,
        processed: 0,
        total: None,
    });
    // Fail closed on the canonical source BEFORE any target-side
    // read. The configured checkout has to be a real directory
    // with parseable agent files; without that guard the planner
    // could otherwise produce a `Remove` row that `apply_safe`
    // would later honor (silently deleting an installed target)
    // even though the source has vanished.
    if let Err(e) = load_canonical(paths) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(e.to_string()),
        };
    }
    // Replan from disk before deciding whether to apply.
    let plan = match plan_for(paths, &state, destination) {
        Ok(p) => p,
        Err(e) => {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(e.to_string()),
            };
        }
    };
    if plan.is_empty() {
        sink(Progress {
            stage: "agents: plan",
            item: None,
            processed: 0,
            total: Some(0),
        });
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, Vec::new()),
            error: None,
        };
    }
    if let Err(e) = ensure_destination_registered(paths, destination) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(e.to_string()),
        };
    }
    apply_safe_controlled(paths, state, plan, token, sink)
}

/// GUI-safe sync workflow for one destination, optionally limited to one
/// agent filename. Unlike the legacy TUI/CLI safe apply, `Remove` rows are
/// never deleted here: they are reported as skipped outcomes and must be
/// explicitly confirmed through `ConfirmSyncRemovals`. When `agent` is
/// present, only that plain `.md` row is planned/applied and the ownership
/// cleanup is restricted to that filename so other agents and foreign
/// ownership entries remain untouched.
pub fn plan_then_apply_agents_safe_controlled_scoped(
    paths: &Paths,
    state: State,
    destination: &Destination,
    agent: Option<&str>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<ApplyOutcome>)> {
    if token.is_requested() {
        return OperationReport {
            finish: Finish::Cancelled,
            partial: (state, Vec::new()),
            error: Some("cancelled before plan".to_string()),
        };
    }
    sink(Progress {
        stage: "agents: plan",
        item: None,
        processed: 0,
        total: None,
    });
    if let Err(e) = load_canonical(paths) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(e.to_string()),
        };
    }
    let plan = match agent {
        Some(filename) => match plan_for_agent(paths, &state, destination, filename) {
            Ok(Some(item)) => vec![item],
            Ok(None) => Vec::new(),
            Err(e) => {
                return OperationReport {
                    finish: Finish::Failed,
                    partial: (state, Vec::new()),
                    error: Some(e.to_string()),
                }
            }
        },
        None => match plan_for(paths, &state, destination) {
            Ok(plan) => plan,
            Err(e) => {
                return OperationReport {
                    finish: Finish::Failed,
                    partial: (state, Vec::new()),
                    error: Some(e.to_string()),
                }
            }
        },
    };
    if plan.is_empty() {
        sink(Progress {
            stage: "agents: plan",
            item: None,
            processed: 0,
            total: Some(0),
        });
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, Vec::new()),
            error: None,
        };
    }
    if let Err(e) = ensure_destination_registered(paths, destination) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(e.to_string()),
        };
    }
    let (removals, safe): (Vec<SyncItem>, Vec<SyncItem>) = plan
        .into_iter()
        .partition(|item| item.status == SyncStatus::Remove);
    let skipped_removal_outcomes = |items: &[SyncItem]| -> Vec<ApplyOutcome> {
        items
            .iter()
            .map(|item| ApplyOutcome {
                destination: item.destination.clone(),
                filename: item.filename.clone(),
                action: "skipped".to_string(),
                detail: "removal requires explicit confirmation".to_string(),
                ok: true,
            })
            .collect()
    };
    if safe.is_empty() {
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, skipped_removal_outcomes(&removals)),
            error: None,
        };
    }
    let mut report = match agent {
        Some(filename) => {
            let mut scope = HashSet::new();
            scope.insert(filename.to_string());
            apply_safe_controlled_scoped(paths, state, safe, token, sink, &scope)
        }
        None => apply_safe_controlled(paths, state, safe, token, sink),
    };
    if report.finish == Finish::Completed {
        report.partial.1.extend(skipped_removal_outcomes(&removals));
    }
    report
}

/// Skills-install orchestration with cooperative cancellation and
/// progress reporting. Mirrors [`plan_then_apply_agents_safe_controlled`]:
/// initial checkpoint → canonical validation + replan →
/// apply_controlled. Planning/reading the skills tree is a
/// non-cancellable unit by contract; the row cancel seam lives in
/// [`apply_skills_controlled`]. This entry point keeps the install-all
/// behavior (`skill = None`).
pub fn plan_then_apply_skills_controlled(
    paths: &Paths,
    state: State,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<SkillOutcome>)> {
    plan_then_apply_skills_controlled_scoped(paths, state, None, token, sink)
}

/// Skills-install orchestration optionally limited to one canonical skill.
/// `None` preserves the install-all behavior. `Some(name)` resolves exactly
/// one source-present canonical skill from a fresh plan and applies only
/// that row: other skills, their targets, and foreign ownership entries are
/// never touched. Invalid, traversal, missing, or manifest-only selectors
/// fail closed before any write; conflicts remain skipped outcomes.
pub fn plan_then_apply_skills_controlled_scoped(
    paths: &Paths,
    state: State,
    skill: Option<&str>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<SkillOutcome>)> {
    if token.is_requested() {
        return OperationReport {
            finish: Finish::Cancelled,
            partial: (state, Vec::new()),
            error: Some("cancelled before plan".to_string()),
        };
    }
    sink(Progress {
        stage: "skills: plan",
        item: None,
        processed: 0,
        total: None,
    });
    let plan = match skill {
        Some(name) => match plan_for_skill(paths, &state, name) {
            Ok(item) => vec![item],
            Err(e) => {
                return OperationReport {
                    finish: Finish::Failed,
                    partial: (state, Vec::new()),
                    error: Some(e.to_string()),
                };
            }
        },
        None => match plan_skills(paths, &state) {
            Ok(p) => p,
            Err(e) => {
                return OperationReport {
                    finish: Finish::Failed,
                    partial: (state, Vec::new()),
                    error: Some(e.to_string()),
                };
            }
        },
    };
    if plan.is_empty() {
        sink(Progress {
            stage: "skills: plan",
            item: None,
            processed: 0,
            total: Some(0),
        });
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, Vec::new()),
            error: None,
        };
    }
    apply_skills_controlled(paths, state, plan, token, sink)
}

/// Plain single-destination Skills install orchestration. Mirrors
/// [`plan_then_apply_skills`] for one currently registered skills
/// destination: plan from disk, return `Ok(None)` on an empty plan
/// (no writes), otherwise apply and return destination-paired
/// outcomes. Conflicts remain skipped, never forced.
pub fn plan_then_apply_skill_destination(
    paths: &Paths,
    state: State,
    destination: &SkillDestination,
) -> Result<Option<(State, Vec<SkillDestinationOutcome>)>> {
    let plan = plan_for_destination(paths, &state, destination)?;
    if plan.is_empty() {
        return Ok(None);
    }
    let (new_state, outcomes) = apply_skills_configured(paths, state, plan)?;
    Ok(Some((new_state, outcomes)))
}

fn plan_skills_for_destination_scoped(
    paths: &Paths,
    state: &State,
    destination: &SkillDestination,
    skill: Option<&str>,
) -> Result<Vec<SkillPlanItem>> {
    match skill {
        Some(name) => Ok(vec![plan_for_destination_skill(
            paths,
            state,
            destination,
            name,
        )?]),
        None => plan_for_destination(paths, state, destination),
    }
}

/// Controlled Skills install for one currently registered destination,
/// optionally limited to one source-present canonical skill. Other
/// destinations and other skills are never touched.
pub fn plan_then_apply_skills_for_destination_controlled_scoped(
    paths: &Paths,
    state: State,
    destination: &SkillDestination,
    skill: Option<&str>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<SkillDestinationOutcome>)> {
    if token.is_requested() {
        return OperationReport {
            finish: Finish::Cancelled,
            partial: (state, Vec::new()),
            error: Some("cancelled before plan".to_string()),
        };
    }
    sink(Progress {
        stage: "skills: plan",
        item: None,
        processed: 0,
        total: None,
    });
    let plan = match plan_skills_for_destination_scoped(paths, &state, destination, skill) {
        Ok(plan) => plan,
        Err(e) => {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(e.to_string()),
            };
        }
    };
    if plan.is_empty() {
        sink(Progress {
            stage: "skills: plan",
            item: None,
            processed: 0,
            total: Some(0),
        });
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, Vec::new()),
            error: None,
        };
    }
    apply_skills_configured_controlled(paths, state, plan, token, sink)
}

/// GUI-safe Skills sync for one currently registered destination,
/// optionally limited to one source-present canonical skill. Mirrors
/// [`plan_then_apply_skills_for_destination_controlled_scoped`] except
/// `Remove` rows are never applied: they are reported as skipped
/// ("removal requires explicit confirmation") and must be confirmed
/// separately. Conflicts keep their refusal outcome; other destinations
/// and other skills stay untouched.
pub fn plan_then_apply_skills_safe_for_destination_controlled_scoped(
    paths: &Paths,
    state: State,
    destination: &SkillDestination,
    skill: Option<&str>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<SkillDestinationOutcome>)> {
    if token.is_requested() {
        return OperationReport {
            finish: Finish::Cancelled,
            partial: (state, Vec::new()),
            error: Some("cancelled before plan".to_string()),
        };
    }
    sink(Progress {
        stage: "skills: plan",
        item: None,
        processed: 0,
        total: None,
    });
    let plan = match plan_skills_for_destination_scoped(paths, &state, destination, skill) {
        Ok(plan) => plan,
        Err(e) => {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(e.to_string()),
            };
        }
    };
    if plan.is_empty() {
        sink(Progress {
            stage: "skills: plan",
            item: None,
            processed: 0,
            total: Some(0),
        });
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, Vec::new()),
            error: None,
        };
    }
    if let Err(e) = ensure_skill_destination_registered(paths, destination) {
        return OperationReport {
            finish: Finish::Failed,
            partial: (state, Vec::new()),
            error: Some(e.to_string()),
        };
    }
    let (removals, safe): (Vec<SkillPlanItem>, Vec<SkillPlanItem>) = plan
        .into_iter()
        .partition(|item| item.action == SkillAction::Remove);
    let skipped_removal_outcomes = |items: &[SkillPlanItem]| -> Vec<SkillDestinationOutcome> {
        items
            .iter()
            .map(|item| SkillDestinationOutcome {
                destination: item.destination.clone(),
                outcome: SkillOutcome {
                    name: item.name.clone(),
                    action: "skipped".to_string(),
                    detail: "removal requires explicit confirmation".to_string(),
                    conflict: false,
                    ok: true,
                },
            })
            .collect()
    };
    if safe.is_empty() {
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, skipped_removal_outcomes(&removals)),
            error: None,
        };
    }
    let mut report = apply_skills_configured_controlled(paths, state, safe, token, sink);
    if report.finish == Finish::Completed {
        report.partial.1.extend(skipped_removal_outcomes(&removals));
    }
    report
}

/// Controlled Skills install across all currently registered skills
/// destinations, optionally limited to one source-present canonical
/// skill name. Rows for each destination stay ownership-isolated. An
/// explicit empty destination list plans no rows and writes nothing.
pub fn plan_then_apply_skill_destinations_controlled_scoped(
    paths: &Paths,
    state: State,
    skill: Option<&str>,
    token: &CancelToken,
    sink: &mut dyn FnMut(Progress),
) -> OperationReport<(State, Vec<SkillDestinationOutcome>)> {
    if token.is_requested() {
        return OperationReport {
            finish: Finish::Cancelled,
            partial: (state, Vec::new()),
            error: Some("cancelled before plan".to_string()),
        };
    }
    sink(Progress {
        stage: "skills: plan",
        item: None,
        processed: 0,
        total: None,
    });
    let plan = match skill {
        Some(name) => {
            let destinations = match load_skill_destinations(paths) {
                Ok(destinations) => destinations,
                Err(e) => {
                    return OperationReport {
                        finish: Finish::Failed,
                        partial: (state, Vec::new()),
                        error: Some(e.to_string()),
                    };
                }
            };
            let mut items = Vec::new();
            for destination in &destinations {
                match plan_for_destination_skill(paths, &state, destination, name) {
                    Ok(item) => items.push(item),
                    Err(e) => {
                        return OperationReport {
                            finish: Finish::Failed,
                            partial: (state, Vec::new()),
                            error: Some(e.to_string()),
                        };
                    }
                }
            }
            Ok(items)
        }
        None => plan_all_destinations(paths, &state),
    };
    let plan = match plan {
        Ok(plan) => plan,
        Err(e) => {
            return OperationReport {
                finish: Finish::Failed,
                partial: (state, Vec::new()),
                error: Some(e.to_string()),
            };
        }
    };
    if plan.is_empty() {
        sink(Progress {
            stage: "skills: plan",
            item: None,
            processed: 0,
            total: Some(0),
        });
        return OperationReport {
            finish: Finish::Completed,
            partial: (state, Vec::new()),
            error: None,
        };
    }
    apply_skills_configured_controlled(paths, state, plan, token, sink)
}

/// Revalidate that a source file still holds the exact bytes observed
/// before this save started. Used immediately before removing the old
/// canonical filename during rename.
fn verify_source_bytes_unchanged(path: &Path, expected: &[u8]) -> std::result::Result<(), String> {
    let meta =
        std::fs::symlink_metadata(path).map_err(|e| format!("stat {}: {}", path.display(), e))?;
    if meta.file_type().is_symlink() {
        return Err(format!("agent file {} is now a symlink", path.display()));
    }
    if !meta.is_file() {
        return Err(format!(
            "agent file {} is not a regular file",
            path.display()
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("read {}: {}", path.display(), e))?;
    if bytes != expected {
        return Err(
            "changed on disk since this edit started; reload to pick up the latest version"
                .to_string(),
        );
    }
    Ok(())
}

/// Remove the newly written destination only while it still holds the exact
/// bytes this rename wrote. An externally changed/symlinked destination is
/// left untouched and reported as a cleanup error.
fn remove_own_destination(path: &Path, expected: &[u8]) -> std::result::Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "`{}` is now a symlink; refusing to delete",
                    path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "`{}` is not a regular file; refusing to delete",
                    path.display()
                ));
            }
            let current =
                std::fs::read(path).map_err(|e| format!("read {}: {}", path.display(), e))?;
            if current != expected {
                return Err(format!(
                    "`{}` changed after rename; refusing to delete",
                    path.display()
                ));
            }
            std::fs::remove_file(path).map_err(|e| format!("remove {}: {}", path.display(), e))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("stat {}: {}", path.display(), e)),
    }
}

fn verify_destination_bytes_unchanged(
    path: &Path,
    expected: &[u8],
) -> std::result::Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("is now a symlink; refusing to remove source".to_string());
            }
            if !meta.is_file() {
                return Err("is not a regular file; refusing to remove source".to_string());
            }
            let current =
                std::fs::read(path).map_err(|e| format!("read {}: {}", path.display(), e))?;
            if current != expected {
                return Err(
                    "changed after migration; no longer matches the written bytes".to_string(),
                );
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err("disappeared before source removal".to_string())
        }
        Err(e) => Err(format!("stat {}: {}", path.display(), e)),
    }
}

fn rollback_suffix(errors: &[String]) -> String {
    if errors.is_empty() {
        String::new()
    } else {
        format!("; rollback failed: {}", errors.join("; "))
    }
}

/// Roll back the destination written by this rename while it still holds
/// the exact bytes this rename wrote. Foreign/changed destinations are
/// left untouched and reported.
fn rollback_rename_artifacts(target_path: &Path, new_bytes: &[u8]) -> Vec<String> {
    match remove_own_destination(target_path, new_bytes) {
        Ok(()) => Vec::new(),
        Err(cleanup) => vec![format!("destination cleanup failed: {}", cleanup)],
    }
}

/// Final rename commit step: revalidate source and destination bytes, then
/// remove the old source only while both still match this rename's own
/// versions. On any failure roll back only our destination, preserving the
/// source and any foreign destination content.
fn remove_source_after_rename_validation(
    source_path: &Path,
    source_bytes: &[u8],
    target_path: &Path,
    new_bytes: &[u8],
) -> Result<()> {
    if let Err(change) = verify_source_bytes_unchanged(source_path, source_bytes) {
        let rollback_errors = rollback_rename_artifacts(target_path, new_bytes);
        return Err(anyhow!(
            "`{}` {}{}",
            source_path.display(),
            change,
            rollback_suffix(&rollback_errors)
        ));
    }
    if let Err(change) = verify_destination_bytes_unchanged(target_path, new_bytes) {
        let rollback_errors = rollback_rename_artifacts(target_path, new_bytes);
        return Err(anyhow!(
            "destination `{}` {}{}",
            target_path.display(),
            change,
            rollback_suffix(&rollback_errors)
        ));
    }
    if let Err(e) = std::fs::remove_file(source_path) {
        let rollback_errors = rollback_rename_artifacts(target_path, new_bytes);
        return Err(anyhow!(
            "wrote `{}` but could not remove `{}`: {}{}",
            target_path.display(),
            source_path.display(),
            e,
            rollback_suffix(&rollback_errors)
        ));
    }
    Ok(())
}

/// Save an agent, performing a rename when the name changed.
///
/// `prior_hash` is the SHA-256 captured when the editor opened
/// the canonical file (or `None` for a new agent).
///
/// Rename is validate-then-commit and lossless:
///
/// 1. Validate the complete `material` BEFORE touching disk, so an
///    invalid edit can never leave the file renamed with old bytes.
/// 2. Re-hash the source and reject a drifted `prior_hash`; reject a
///    destination collision (including symlinks) without overwriting.
/// 3. Write the new canonical file atomically without clobbering. When
///    only the name changed, the original bytes are preserved verbatim;
///    otherwise the edited material is rendered.
/// 4. Revalidate the source bytes immediately before removal, then remove
///    the old canonical file. Any failure rolls back only files still
///    holding this rename's own bytes and reports accumulated cleanup
///    errors.
///
/// Errors from rename preconditions are prefixed with `"rename: "`;
/// in-place save errors keep the `"save: "` prefix.
pub fn save_agent(
    paths: &Paths,
    original_name: Option<String>,
    prior_hash: Option<String>,
    material: Agent,
) -> Result<String> {
    let target_name = material.name.clone();
    let needs_rename = original_name
        .as_ref()
        .map(|o| o != &target_name)
        .unwrap_or(false);
    if needs_rename {
        let old = original_name.clone().unwrap();
        material.validate().map_err(|e| anyhow!("save: {}", e))?;
        let source_path =
            canonical_path(&paths.canonical_dir, &old).map_err(|e| anyhow!("rename: {}", e))?;
        let current_hash = hash_file(&source_path)?;
        if current_hash.as_deref() != prior_hash.as_deref() {
            bail!(
                "`{}` changed on disk since this edit started; reload to pick up the latest version",
                source_path.display()
            );
        }
        let (old_agent, loaded_hash) =
            load_agent_for_edit(paths, &old).map_err(|e| anyhow!("rename: {}", e))?;
        if Some(loaded_hash.as_str()) != current_hash.as_deref() {
            bail!(
                "`{}` changed on disk since this edit started; reload to pick up the latest version",
                source_path.display()
            );
        }
        let source_bytes = std::fs::read(&source_path)
            .map_err(|e| anyhow!("read {}: {}", source_path.display(), e))?;
        if sha256_hex(&source_bytes) != loaded_hash {
            bail!(
                "`{}` changed on disk since this edit started; reload to pick up the latest version",
                source_path.display()
            );
        }
        let target_path = canonical_path(&paths.canonical_dir, &target_name)
            .map_err(|e| anyhow!("rename: {}", e))?;
        match std::fs::symlink_metadata(&target_path) {
            Ok(_) => bail!(
                "rename: cannot rename to `{}`: file already exists",
                target_name
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => bail!("rename: stat {}: {}", target_path.display(), e),
        }
        let mut renamed_old = old_agent;
        renamed_old.name = target_name.clone();
        let new_bytes = if renamed_old == material {
            source_bytes.clone()
        } else {
            material.render().into_bytes()
        };
        write_new_canonical(paths, &target_name, &new_bytes)
            .map_err(|e| anyhow!("rename: {}", e))?;
        remove_source_after_rename_validation(
            &source_path,
            &source_bytes,
            &target_path,
            &new_bytes,
        )
        .map_err(|e| anyhow!("rename: {}", e))?;
        return Ok(target_name);
    }
    material.validate().map_err(|e| anyhow!("save: {}", e))?;
    save_canonical(paths, &material, prior_hash.as_deref()).map_err(|e| anyhow!("save: {}", e))?;
    Ok(target_name)
}

#[cfg(test)]
mod tests {
    //! Direct workflow tests. These pin the workflow contract
    //! independently of the TUI surface.

    use super::*;
    use crate::agent::{starter_agent, STARTERS};
    use tempfile::TempDir;

    /// Build a `Paths` whose agenthd root lives inside the tempdir
    /// and whose settings file lives at the conventional
    /// `<root>/settings.json`. `canonical_dir` defaults to
    /// `<root>/agents`; tests that exercise a configured
    /// checkout re-point it via `apply_checkout` /
    /// `Paths::with_settings`.
    fn setup_paths(dir: &TempDir) -> Paths {
        Paths {
            agenthd_root: dir.path().join(".agenthd"),
            canonical_dir: dir.path().join(".agenthd").join("agents"),
            state_file: dir.path().join(".agenthd").join("state.json"),
            target_dir: dir.path().join(".config").join("opencode").join("agents"),
            pi_target_dir: dir.path().join(".pi").join("agent").join("agents"),
            skills_dir: dir.path().join(".config").join("opencode").join("skills"),
            settings_file: dir.path().join(".agenthd").join("settings.json"),
        }
    }

    fn opencode_destination(paths: &Paths) -> Destination {
        Destination::new("OpenCode", paths.target_dir.to_string_lossy().into_owned())
    }

    fn pi_destination(paths: &Paths) -> Destination {
        Destination::new("Pi", paths.pi_target_dir.to_string_lossy().into_owned())
    }

    /// Write `settings.json` for `paths` with `checkout_path`
    /// pointing at `checkout`. The parent directory is created
    /// on demand so tests don't have to call `Paths::ensure_dirs`
    /// just to land a settings file.
    fn write_settings(paths: &Paths, checkout: &Path) {
        if let Some(parent) = paths.settings_file.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings).unwrap();
    }

    fn register_test_destinations(paths: &Paths, destinations: &[Destination]) {
        if let Some(parent) = paths.settings_file.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let checkout = paths.canonical_dir.parent().unwrap();
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.destinations = destinations.to_vec();
        save_settings(&paths.settings_file, &settings).unwrap();
    }

    // ---------- read_checkout ----------

    #[test]
    fn read_checkout_valid_persisted_path_returns_ready() {
        let dir = TempDir::new().unwrap();
        let paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        std::fs::create_dir_all(checkout.join("agents")).unwrap();
        write_settings(&paths, &checkout);

        match read_checkout(&paths.settings_file).unwrap() {
            CheckoutStatus::Ready(p) => assert_eq!(p, checkout),
            other => panic!("expected Ready, got: {other:?}"),
        }
    }

    #[test]
    fn read_checkout_missing_file_returns_empty() {
        let dir = TempDir::new().unwrap();
        let paths = setup_paths(&dir);
        assert!(matches!(
            read_checkout(&paths.settings_file).unwrap(),
            CheckoutStatus::Empty
        ));
    }

    #[test]
    fn read_checkout_invalid_persisted_path_returns_stale_with_raw_text() {
        let dir = TempDir::new().unwrap();
        let paths = setup_paths(&dir);
        let bogus = dir.path().join("does-not-exist");
        write_settings(&paths, &bogus);

        match read_checkout(&paths.settings_file).unwrap() {
            CheckoutStatus::Stale { raw, banner } => {
                assert_eq!(raw, bogus, "raw preserved for the editor buffer");
                assert!(
                    banner.contains("does not exist"),
                    "banner carries the validation error, got: {banner}"
                );
            }
            other => panic!("expected Stale, got: {other:?}"),
        }
    }

    #[test]
    fn read_checkout_malformed_settings_is_an_error() {
        let dir = TempDir::new().unwrap();
        let paths = setup_paths(&dir);
        if let Some(parent) = paths.settings_file.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&paths.settings_file, b"{not-json").unwrap();

        let err = read_checkout(&paths.settings_file).unwrap_err().to_string();
        assert!(
            err.contains("malformed"),
            "expected malformed-settings error, got: {err}"
        );
    }

    // ---------- apply_checkout ----------

    #[test]
    fn apply_checkout_empty_input_is_rejected() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let before = paths.clone();
        let err = apply_checkout(&mut paths, "   ").unwrap_err();
        assert_eq!(err, ApplyError::Empty);
        assert_eq!(
            err.message(),
            "checkout path is empty; type the absolute path"
        );
        assert_eq!(paths, before, "empty input must not mutate paths");
    }

    #[test]
    fn apply_checkout_relative_input_is_rejected_with_exact_prefix() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let before = paths.clone();
        let input = "relative/path";
        let err = apply_checkout(&mut paths, input).unwrap_err();
        match &err {
            ApplyError::NotAbsolute(p) => {
                assert_eq!(p, &PathBuf::from(input));
            }
            other => panic!("expected NotAbsolute, got: {other:?}"),
        }
        assert_eq!(
            err.message(),
            "`relative/path` is not an absolute path",
            "exact TUI error prefix must be preserved"
        );
        assert_eq!(paths, before, "relative input must not mutate paths");
    }

    #[test]
    fn apply_checkout_missing_path_is_rejected_without_persisting_or_mutating() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let before = paths.clone();
        let missing = dir.path().join("does-not-exist");
        let err = apply_checkout(&mut paths, &missing.to_string_lossy()).unwrap_err();
        match &err {
            ApplyError::Invalid(msg) => {
                assert!(
                    msg.contains("does not exist"),
                    "validation error must surface, got: {msg}"
                );
            }
            other => panic!("expected Invalid, got: {other:?}"),
        }
        assert_eq!(paths, before, "invalid input must not mutate paths");
        assert!(
            !paths.settings_file.exists(),
            "invalid input must not write settings.json"
        );
    }

    #[test]
    fn apply_checkout_valid_path_persists_repoints_canonical_dir_and_does_not_create_dirs() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        // No `ensure_dirs` call: the test pins that the apply
        // path does not create agenthd-root directories beyond
        // what `save_settings` (via `write_target`) needs to
        // land the settings file.
        let checkout = dir.path().join("checkout");
        std::fs::create_dir_all(checkout.join("agents")).unwrap();

        let resolved = apply_checkout(&mut paths, &checkout.to_string_lossy()).unwrap();
        assert_eq!(resolved, checkout);

        // settings.json was written and contains the path.
        let on_disk = load_settings(&paths.settings_file).unwrap().unwrap();
        assert_eq!(
            on_disk,
            Settings::new(checkout.to_string_lossy().into_owned())
        );

        // canonical_dir was re-pointed at <checkout>/agents.
        assert_eq!(paths.canonical_dir, checkout.join("agents"));

        // The historical <agenthd_root>/agents default must NOT
        // exist: that directory was the old local-mode source
        // and `apply_checkout` must never create it. The
        // agenthd root itself may exist (save_settings' parent
        // mkdir lands it), but the runtime does not populate
        // it as a canonical source.
        assert!(
            !dir.path().join(".agenthd").join("agents").exists(),
            "apply must not create <agenthd_root>/agents"
        );
        // The target trees (OpenCode agents, Pi agents, skills)
        // were not created either; `ensure_dirs` is the only
        // thing that creates them and the apply does not call
        // it.
        assert!(
            !paths.target_dir.exists(),
            "apply must not create the OpenCode target dir"
        );
        assert!(
            !paths.pi_target_dir.exists(),
            "apply must not create the Pi target dir"
        );
        assert!(
            !paths.skills_dir.exists(),
            "apply must not create the skills dir"
        );
    }

    #[test]
    fn apply_checkout_preserves_paths_on_failure() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        // Seed a valid prior settings file so the failing apply
        // can be checked against it.
        let prior = dir.path().join("prior-checkout");
        std::fs::create_dir_all(prior.join("agents")).unwrap();
        write_settings(&paths, &prior);
        // Repoint canonical_dir at the prior checkout (as if the
        // runtime had boot-strapped successfully).
        paths.canonical_dir = prior.join("agents");
        let before = paths.clone();

        // Submit a bogus input: the apply must fail without
        // mutating paths and without overwriting the prior
        // settings.json.
        let bogus = dir.path().join("bogus");
        let err = apply_checkout(&mut paths, &bogus.to_string_lossy()).unwrap_err();
        assert!(matches!(err, ApplyError::Invalid(_)));
        assert_eq!(paths, before, "failed apply must not mutate paths");
        let on_disk = load_settings(&paths.settings_file).unwrap().unwrap();
        assert_eq!(on_disk, Settings::new(prior.to_string_lossy().into_owned()));
    }

    #[test]
    fn apply_checkout_preserves_legacy_active_profile_without_effect() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let first = dir.path().join("first-checkout");
        std::fs::create_dir_all(first.join("agents")).unwrap();
        let second = dir.path().join("second-checkout");
        std::fs::create_dir_all(second.join("agents")).unwrap();
        std::fs::create_dir_all(paths.settings_file.parent().unwrap()).unwrap();
        std::fs::write(
            &paths.settings_file,
            format!(
                r#"{{"checkout_path":{},"activeProfile":"fast"}}"#,
                serde_json::to_string(&first.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();

        apply_checkout(&mut paths, &first.to_string_lossy()).unwrap();
        let on_disk = load_settings(&paths.settings_file).unwrap().unwrap();
        assert_eq!(
            on_disk.legacy_active_profile.as_ref(),
            Some(&serde_json::json!("fast"))
        );
        assert!(!first.join("profiles").exists());

        apply_checkout(&mut paths, &second.to_string_lossy()).unwrap();
        let on_disk = load_settings(&paths.settings_file).unwrap().unwrap();
        assert_eq!(on_disk.checkout_path, second.to_string_lossy());
        assert_eq!(
            on_disk.legacy_active_profile.as_ref(),
            Some(&serde_json::json!("fast")),
            "legacy activeProfile must be preserved without destructive migration"
        );
    }

    #[test]
    fn apply_checkout_propagates_settings_read_error_without_overwriting() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        std::fs::create_dir_all(checkout.join("agents")).unwrap();
        std::fs::create_dir_all(paths.settings_file.parent().unwrap()).unwrap();
        let malformed = b"{not-json";
        std::fs::write(&paths.settings_file, malformed).unwrap();
        let before = paths.clone();

        let err = apply_checkout(&mut paths, &checkout.to_string_lossy()).unwrap_err();
        match &err {
            ApplyError::Read(msg) => {
                assert!(msg.contains("read settings"), "got: {msg}");
                assert!(msg.contains("malformed"), "got: {msg}");
            }
            other => panic!("expected Read error, got: {other:?}"),
        }
        assert_eq!(paths, before, "failed settings read must not mutate paths");
        assert_eq!(
            std::fs::read(&paths.settings_file).unwrap(),
            malformed,
            "malformed settings must not be overwritten"
        );
    }

    // ---------- list_canonical_agents ----------

    #[test]
    fn list_canonical_agents_sorts_by_name_regardless_of_on_disk_order() {
        let dir = TempDir::new().unwrap();
        let paths = setup_paths(&dir);
        let agents_dir = dir.path().join("checkout").join("agents");
        std::fs::create_dir_all(&agents_dir).unwrap();
        // Write three starter files in reverse-alphabetical order.
        // `Agent::read` does not require frontmatter validity
        // for the list operation to succeed: every starter is a
        // valid canonical document.
        for starter in STARTERS.iter().rev() {
            std::fs::write(
                agents_dir.join(format!("{}.md", starter.name)),
                starter_agent(starter).render(),
            )
            .unwrap();
        }
        let paths = paths
            .with_settings(&Settings::new(
                dir.path().join("checkout").to_string_lossy().into_owned(),
            ))
            .unwrap();

        let agents = list_canonical_agents(&paths).unwrap();
        let names: Vec<&str> = agents.iter().map(|a| a.name.as_str()).collect();
        let mut expected: Vec<&str> = STARTERS.iter().map(|s| s.name).collect();
        expected.sort();
        assert_eq!(names, expected, "agents must be sorted by name");
    }

    #[test]
    fn list_canonical_agents_empty_checkout_returns_empty_vec() {
        let dir = TempDir::new().unwrap();
        let paths = setup_paths(&dir);
        let checkout = dir.path().join("empty-checkout");
        std::fs::create_dir_all(checkout.join("agents")).unwrap();
        let paths = paths
            .with_settings(&Settings::new(checkout.to_string_lossy().into_owned()))
            .unwrap();
        assert!(list_canonical_agents(&paths).unwrap().is_empty());
    }

    #[test]
    fn list_canonical_agents_fails_closed_when_checkout_missing() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        // A `Paths` whose canonical_dir parent is missing must
        // surface an error from the listing: `load_canonical`
        // validates the source up front so the listing cannot
        // silently return an empty vec when the configured
        // checkout has been removed out-of-band.
        paths.canonical_dir = dir.path().join("nope").join("agents");
        let err = list_canonical_agents(&paths).unwrap_err().to_string();
        assert!(
            err.contains("does not exist"),
            "expected missing-source error from listing, got: {err}"
        );
    }

    // ---------- plan_then_apply_skills ----------

    /// The empty-plan branch is a no-op: `apply_skills` is not
    /// invoked, no skill files appear under `paths.skills_dir`,
    /// and `state.json` is not rewritten. The workflow returns
    /// `Ok(None)` and the caller's `State` is unchanged.
    #[test]
    fn plan_then_apply_skills_empty_plan_is_no_op_and_does_not_write() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        paths.canonical_dir = dir.path().join("checkout").join("agents");
        // Configured checkout with `skills/` but no actual skill
        // subdirectories — every plan row is UpToDate/Absent.
        let checkout = paths.canonical_dir.parent().unwrap();
        fs::create_dir_all(checkout.join("agents")).unwrap();
        fs::create_dir_all(checkout.join("skills")).unwrap();
        // Seed a non-empty state.json so a rewrite would land
        // something on disk; we then assert it stays byte-stable.
        let state = State::default();
        let before_bytes = {
            if let Some(parent) = paths.state_file.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            // Seed directly via `serde_json` so the test does not
            // need to call `store::write_state` (which is
            // `pub(in crate::store)`).
            let bytes = serde_json::to_vec_pretty(&state).unwrap();
            fs::write(&paths.state_file, &bytes).unwrap();
            fs::read(&paths.state_file).unwrap()
        };
        assert!(
            !paths.skills_dir.join("anything").exists(),
            "skills_dir must be empty before the no-op call"
        );

        let result = plan_then_apply_skills(&paths, state).unwrap();
        assert!(result.is_none(), "empty plan must return Ok(None)");

        // No skill file landed under the configured skills dir. The
        // skills dir may not exist at all in this test (we never
        // called `Paths::ensure_dirs`); that is also a valid
        // "no writes" outcome. If it does exist, it must be empty.
        match fs::read_dir(&paths.skills_dir) {
            Ok(rd) => assert_eq!(
                rd.count(),
                0,
                "skills_dir must remain empty after the no-op call"
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => panic!("unexpected skills_dir error: {e}"),
        }

        // state.json was NOT rewritten — bytes identical to seed.
        let after_bytes = fs::read(&paths.state_file).unwrap();
        assert_eq!(
            before_bytes, after_bytes,
            "state.json must not be rewritten on the no-op path"
        );
    }

    /// `plan_then_apply_skills` must replan from disk, not trust
    /// the caller's `State` alone. Seed an old `State` whose
    /// manifest records a no-op outcome, then mutate the source
    /// tree on disk after the seed; the workflow replans and
    /// installs because disk says so, even though the old
    /// `State` did not. This pins the "no invocar apply si plan
    /// vacío" + "no confiar en plan stale" contract.
    #[test]
    fn plan_then_apply_skills_replans_from_disk_even_when_caller_state_is_stale() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        fs::create_dir_all(checkout.join("skills")).unwrap();
        paths.canonical_dir = checkout.join("agents");

        // Seed: caller hands us a `State` with no `installed_skills`
        // entries — the old `State` says "nothing owned", so a naive
        // caller could conclude there's no work. But the disk tells
        // a different story after we add a skill directory below.
        let stale_state = State::default();
        assert!(
            stale_state.installed_skills.is_empty(),
            "stale seed: empty manifest"
        );

        // Land a brand-new skill on disk AFTER the seed. The
        // workflow must replan from disk and install it.
        let skill = checkout.join("skills").join("foo");
        fs::create_dir_all(&skill).unwrap();
        fs::write(
            skill.join("SKILL.md"),
            "---\nname: foo\ndescription: test\n---\nbody\n",
        )
        .unwrap();

        let result =
            plan_then_apply_skills(&paths, stale_state).expect("replan + apply must succeed");
        let (new_state, outcomes) =
            result.expect("non-empty plan must produce Some((state, outcomes))");

        // At least one outcome for `foo`, marked installed / adopted.
        assert_eq!(outcomes.len(), 1, "expected one outcome");
        assert_eq!(outcomes[0].name, "foo");
        assert!(
            outcomes[0].ok,
            "install outcome must be ok: {}",
            outcomes[0].detail
        );

        // The manifest now records ownership of `foo` even though
        // the caller's stale State did not. This is the
        // "replan from disk" half of the contract.
        assert!(
            new_state.installed_skills.contains_key("foo"),
            "post-apply state must record `foo`"
        );

        // The skill landed on the destination side.
        assert!(
            paths.skills_dir.join("foo").join("SKILL.md").is_file(),
            "skill must have been published under skills_dir"
        );
    }

    /// Conflict rows: a target that already exists with different
    /// bytes produces a `Conflict` plan item and the apply pass
    /// leaves the target untouched (`apply_skills` only ever
    /// writes through `rename_no_replace` for owned targets, and
    /// unowned-with-different-bytes targets are refused). The
    /// outcome carries `ok = true` because the refusal is the
    /// contract — `plan_then_apply_skills` must NOT force-overwrite.
    #[test]
    fn plan_then_apply_skills_conflict_does_not_overwrite_target() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        fs::create_dir_all(checkout.join("skills")).unwrap();
        paths.canonical_dir = checkout.join("agents");

        // Source: a clean `foo` skill directory.
        let skill = checkout.join("skills").join("foo");
        fs::create_dir_all(&skill).unwrap();
        fs::write(
            skill.join("SKILL.md"),
            "---\nname: foo\ndescription: test\n---\nsource body\n",
        )
        .unwrap();

        // Destination: an UNOWNED `foo` directory with different
        // bytes — the planner must classify this as `Conflict`,
        // and the apply must refuse to touch it.
        let target = paths.skills_dir.join("foo");
        fs::create_dir_all(&target).unwrap();
        fs::write(
            target.join("SKILL.md"),
            "---\nname: foo\ndescription: test\n---\nforeign body\n",
        )
        .unwrap();
        let foreign_bytes_before = fs::read(target.join("SKILL.md")).unwrap();

        let result =
            plan_then_apply_skills(&paths, State::default()).expect("replan + apply must succeed");
        let (new_state, outcomes) =
            result.expect("non-empty plan must produce Some((state, outcomes))");
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].name, "foo");
        assert!(
            outcomes[0].ok,
            "conflict outcome must be ok=true (refusal is the contract): {}",
            outcomes[0].detail
        );
        assert!(
            outcomes[0].detail.contains("refusing")
                || outcomes[0].detail.contains("different bytes"),
            "conflict detail must mention refusal / different bytes, got: {}",
            outcomes[0].detail
        );

        // Target bytes unchanged on disk.
        let foreign_bytes_after = fs::read(target.join("SKILL.md")).unwrap();
        assert_eq!(
            foreign_bytes_before, foreign_bytes_after,
            "conflict target must NOT be force-overwritten"
        );

        // Manifest does NOT gain ownership of the conflicting
        // target — it remains an unowned foreign install.
        assert!(
            !new_state.installed_skills.contains_key("foo"),
            "manifest must not record ownership of a conflicting target"
        );
    }

    // ---------- plan_then_apply_agents_safe ----------

    /// Helper that writes an agent file into the canonical agents
    /// directory so the per-target safe-install planner has a real
    /// `NotInstalled` row to act on. Mirrors how the Skills test
    /// helpers seed a fresh source tree. The agent's `name` is
    /// derived from the filename (the canonical schema's contract,
    /// not from the frontmatter), so we keep the frontmatter
    /// minimal and parseable.
    fn write_canonical_agent(canonical_dir: &Path, name: &str, body: &str) {
        std::fs::create_dir_all(canonical_dir).unwrap();
        std::fs::write(
            canonical_dir.join(format!("{name}.md")),
            format!("---\ndescription: test\nmode: subagent\n---\n{body}\n"),
        )
        .unwrap();
    }

    /// Empty-plan branch is a no-op: `apply_safe` is not invoked,
    /// no agent files appear under `paths.target_dir`, and
    /// `state.json` is not rewritten. The workflow returns
    /// `Ok(None)` and the caller's `State` is unchanged.
    #[test]
    fn plan_then_apply_agents_safe_empty_plan_is_no_op_and_does_not_write() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        // Configured checkout with `agents/` but no actual agent
        // files — every plan row is `Unowned`/`Absent` and there
        // is nothing the safe path would act on.
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        paths.canonical_dir = checkout.join("agents");

        // Seed a non-empty `state.json` so a rewrite would land
        // something on disk; we then assert it stays byte-stable.
        let state = State::default();
        let before_bytes = {
            if let Some(parent) = paths.state_file.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            let bytes = serde_json::to_vec_pretty(&state).unwrap();
            fs::write(&paths.state_file, &bytes).unwrap();
            fs::read(&paths.state_file).unwrap()
        };

        let destination = opencode_destination(&paths);
        register_test_destinations(&paths, std::slice::from_ref(&destination));
        let result = plan_then_apply_agents_safe(&paths, state, &destination).unwrap();
        assert!(result.is_none(), "empty plan must return Ok(None)");

        // No agent file landed under the OpenCode target dir. The
        // target dir may not exist at all in this test (we never
        // called `Paths::ensure_dirs`); that is also a valid
        // "no writes" outcome. If it does exist, it must be empty.
        match fs::read_dir(&paths.target_dir) {
            Ok(rd) => assert_eq!(
                rd.count(),
                0,
                "target_dir must remain empty after the no-op call"
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => panic!("unexpected target_dir error: {e}"),
        }

        // state.json was NOT rewritten — bytes identical to seed.
        let after_bytes = fs::read(&paths.state_file).unwrap();
        assert_eq!(
            before_bytes, after_bytes,
            "state.json must not be rewritten on the no-op path"
        );
    }

    /// `plan_then_apply_agents_safe` must replan from disk, not
    /// trust the caller's `State` alone. Seed an empty `State`,
    /// then mutate the source tree on disk after the seed; the
    /// workflow replans and installs because disk says so, even
    /// though the old `State` did not. This pins the
    /// "no confiar en plan stale" half of the contract.
    #[test]
    fn plan_then_apply_agents_safe_replans_from_disk_even_when_caller_state_is_stale() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        paths.canonical_dir = checkout.join("agents");

        // Seed: caller hands us a `State` with no ownership
        // entries — the old `State` says "nothing owned", so a
        // naive caller could conclude there's no work. But the
        // disk tells a different story after we add an agent
        // file below.
        let stale_state = State::default();
        assert!(
            stale_state.installed.is_empty(),
            "stale seed: empty opencode manifest"
        );

        // Land a brand-new agent on disk AFTER the seed. The
        // workflow must replan from disk and install it.
        write_canonical_agent(&paths.canonical_dir, "foo", "source body");

        let destination = opencode_destination(&paths);
        register_test_destinations(&paths, std::slice::from_ref(&destination));
        let result = plan_then_apply_agents_safe(&paths, stale_state, &destination)
            .expect("replan + apply must succeed");
        let (new_state, outcomes) =
            result.expect("non-empty plan must produce Some((state, outcomes))");

        assert_eq!(outcomes.len(), 1, "expected one outcome");
        assert_eq!(outcomes[0].filename, "foo.md");
        assert!(
            outcomes[0].ok,
            "install outcome must be ok: {}",
            outcomes[0].detail
        );

        // The manifest now records ownership of `foo.md` even though
        // the caller's stale State did not. This is the
        // "replan from disk" half of the contract. The store
        // keys the ownership map by the full filename (with
        // `.md` extension), not the bare agent name.
        assert!(
            new_state
                .installed_for_destination(&paths, &paths.target_dir)
                .contains_key("foo.md"),
            "post-apply state must record `foo.md` for OpenCode"
        );

        // The agent landed on the destination side.
        assert!(
            paths.target_dir.join("foo.md").is_file(),
            "agent must have been published under target_dir"
        );
    }

    /// Per-target scope: a plan computed for `&opencode_destination(&paths)`
    /// must NOT touch the Pi target directory or the Pi
    /// ownership map, even when the Pi target is empty. The
    /// mirror property holds in reverse. This pins the
    /// per-harness isolation the Install/Update session relies
    /// on.
    #[test]
    fn plan_then_apply_agents_safe_plan_is_scoped_to_the_bound_target_only() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        paths.canonical_dir = checkout.join("agents");

        // Source: one agent under canonical.
        write_canonical_agent(&paths.canonical_dir, "foo", "source body");

        // Both target dirs are missing — the planner must still
        // produce a `NotInstalled` row for the bound target only.
        let destination = opencode_destination(&paths);
        register_test_destinations(&paths, &[destination.clone(), pi_destination(&paths)]);
        let result = plan_then_apply_agents_safe(&paths, State::default(), &destination)
            .expect("replan + apply must succeed");
        let (new_state, outcomes) =
            result.expect("non-empty plan must produce Some((state, outcomes))");
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].filename, "foo.md");

        // OpenCode target received the agent.
        assert!(
            paths.target_dir.join("foo.md").is_file(),
            "bound (OpenCode) target must receive the agent"
        );
        // Pi target directory must NOT have been touched.
        assert!(
            !paths.pi_target_dir.exists() || !paths.pi_target_dir.join("foo.md").exists(),
            "other (Pi) target dir must not be touched"
        );
        // OpenCode manifest gains ownership, Pi manifest stays empty.
        assert!(
            new_state
                .installed_for_destination(&paths, &paths.target_dir)
                .contains_key("foo.md"),
            "bound target manifest must record ownership"
        );
        assert!(
            !new_state
                .installed_for_destination(&paths, &paths.pi_target_dir)
                .contains_key("foo.md"),
            "other destination manifest must not be touched"
        );
    }

    /// Missing source fail-closed: when the configured canonical
    /// source has been removed out-of-band, the workflow must
    /// surface an explicit error from `load_canonical` BEFORE
    /// reaching `plan_for` — a missing checkout must never
    /// produce a phantom plan that `apply_safe` could otherwise
    /// honor (e.g., a precomputed `Remove` row).
    #[test]
    fn plan_then_apply_agents_safe_fails_closed_when_canonical_source_missing() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        // A `Paths` whose canonical_dir parent is missing must
        // surface an error before the planner runs.
        paths.canonical_dir = dir.path().join("nope").join("agents");
        let err =
            plan_then_apply_agents_safe(&paths, State::default(), &opencode_destination(&paths))
                .unwrap_err()
                .to_string();
        assert!(
            err.contains("does not exist"),
            "expected missing-source error from safe-install workflow, got: {err}"
        );
    }

    // ---------- save_agent ----------

    /// Build a fresh agent with valid body content for the
    /// save-agent tests. Centralizes the description + prompt
    /// seeding so each test only has to vary the rename /
    /// prior-hash inputs.
    fn material(name: &str) -> Agent {
        let mut agent = Agent::new_default(name.to_string()).unwrap();
        agent.description = "test description".to_string();
        agent.prompt = "test prompt body".to_string();
        agent
    }

    /// New agent (no `original_name`, no `prior_hash`): the
    /// workflow must land the rendered material at
    /// `<canonical_dir>/<name>.md` and return `target_name`.
    /// No rename, no hash check; this is the "alta" path.
    #[test]
    fn save_agent_creates_new_canonical_when_no_original_name() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let target = material("helper");
        let returned = save_agent(&paths, None, None, target).expect("new save must succeed");
        assert_eq!(returned, "helper");
        let path = paths.canonical_dir.join("helper.md");
        assert!(path.is_file(), "new agent file must be created");
        let bytes = std::fs::read_to_string(&path).unwrap();
        assert!(
            bytes.contains("test prompt body"),
            "rendered body must be on disk"
        );
    }

    /// Same name as the original (no rename), with a
    /// `prior_hash` matching disk: the workflow must overwrite
    /// the existing file with the new rendered material and
    /// not touch any other file. This pins the "update"
    /// branch of the workflow.
    #[test]
    fn save_agent_updates_existing_canonical_when_name_unchanged() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        // Seed an existing agent on disk so the "update" path
        // is meaningful (overwriting an existing file rather
        // than creating a fresh one).
        let existing = material("helper");
        let path = paths.canonical_dir.join("helper.md");
        std::fs::write(&path, existing.render()).unwrap();
        let prior_hash = crate::store::hash_file(&path).unwrap();

        // Update the prompt and save with the matching prior
        // hash.
        let mut updated = material("helper");
        updated.prompt = "updated prompt body".to_string();
        let returned = save_agent(
            &paths,
            Some("helper".to_string()),
            prior_hash,
            updated.clone(),
        )
        .expect("update must succeed");
        assert_eq!(returned, "helper");
        let bytes = std::fs::read_to_string(&path).unwrap();
        assert!(
            bytes.contains("updated prompt body"),
            "updated body must land on disk"
        );
        // No rename: source path == destination path; no
        // sibling file.
        assert!(
            !paths.canonical_dir.join("helper.md").exists()
                || paths.canonical_dir.join("helper.md") == path,
            "no rename means no extra files"
        );
    }

    /// Rename path: `original_name != target_name` with a
    /// `prior_hash` matching disk. The workflow must rename
    /// the source to the new name, write the rendered
    /// material at the new path, and remove the old file.
    /// The return value is the new name.
    #[test]
    fn save_agent_renames_when_name_changes_and_prior_hash_matches() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let existing = material("helper");
        let old_path = paths.canonical_dir.join("helper.md");
        std::fs::write(&old_path, existing.render()).unwrap();
        let prior_hash = crate::store::hash_file(&old_path).unwrap();

        // Save as `assistant` (different name).
        let mut renamed = material("assistant");
        renamed.prompt = "renamed body".to_string();
        let returned = save_agent(
            &paths,
            Some("helper".to_string()),
            prior_hash,
            renamed.clone(),
        )
        .expect("rename + save must succeed");
        assert_eq!(returned, "assistant");

        // Old path gone, new path present with the new body.
        assert!(
            !old_path.exists(),
            "old canonical file must be removed after rename"
        );
        let new_path = paths.canonical_dir.join("assistant.md");
        assert!(new_path.is_file(), "new canonical file must exist");
        let bytes = std::fs::read_to_string(&new_path).unwrap();
        assert!(
            bytes.contains("renamed body"),
            "renamed body must land on disk"
        );
    }

    /// Stale source without moving: the source file was
    /// edited externally between open and save. The workflow
    /// must surface the inline-style error
    /// "`X` changed on disk since this edit started..." from
    /// the rename branch. Crucially, the file must NOT be
    /// renamed (the hash check happens before `rename_canonical`
    /// is called). For a non-rename save, `save_canonical`
    /// performs its own hash check and surfaces the same
    /// error shape; this test exercises the rename branch.
    #[test]
    fn save_agent_rename_branch_rejects_when_source_hash_drifts() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        // Seed the source.
        let existing = material("helper");
        let old_path = paths.canonical_dir.join("helper.md");
        std::fs::write(&old_path, existing.render()).unwrap();
        // Capture the hash as it stood when the editor opened
        // the file.
        let prior_hash = crate::store::hash_file(&old_path).unwrap();

        // External edit between open and save: rewrite the
        // source with different bytes.
        let mut external = material("helper");
        external.prompt = "external body slipped in".to_string();
        std::fs::write(&old_path, external.render()).unwrap();

        // Attempt a rename — the workflow must bail before
        // moving the file.
        let renamed = material("assistant");
        let err = save_agent(&paths, Some("helper".to_string()), prior_hash, renamed)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("changed on disk"),
            "expected stale-source error, got: {err}"
        );
        // Source file must NOT have been moved.
        assert!(
            old_path.exists(),
            "stale-source bail must not rename the file"
        );
        assert!(
            !paths.canonical_dir.join("assistant.md").exists(),
            "destination must not be created when source drifts"
        );
    }

    /// Destination occupied: renaming into a name whose
    /// canonical file already exists must surface the
    /// `"rename: "` prefixed error from `rename_canonical`
    /// (verbatim: "cannot rename to `X`: file already exists").
    /// The source file must remain in place.
    #[test]
    fn save_agent_rename_branch_rejects_when_destination_occupied() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        // Seed source: `helper.md`.
        let source = material("helper");
        let source_path = paths.canonical_dir.join("helper.md");
        std::fs::write(&source_path, source.render()).unwrap();
        let prior_hash = crate::store::hash_file(&source_path).unwrap();
        // Seed destination: `assistant.md` already on disk.
        let occupant = material("assistant");
        let dest_path = paths.canonical_dir.join("assistant.md");
        std::fs::write(&dest_path, occupant.render()).unwrap();
        let dest_bytes_before = std::fs::read(&dest_path).unwrap();

        // Attempt a rename into the occupied destination.
        let renamed = material("assistant");
        let err = save_agent(&paths, Some("helper".to_string()), prior_hash, renamed)
            .unwrap_err()
            .to_string();
        assert!(
            err.starts_with("rename: "),
            "expected `rename: ` prefix, got: {err}"
        );
        assert!(
            err.contains("file already exists"),
            "expected destination-occupied error from rename_canonical, got: {err}"
        );
        // Source must still be in place (the rename never
        // landed). Destination bytes unchanged (rename did
        // not touch it).
        assert!(
            source_path.exists(),
            "source must not be moved on a failed rename"
        );
        let dest_bytes_after = std::fs::read(&dest_path).unwrap();
        assert_eq!(
            dest_bytes_before, dest_bytes_after,
            "destination bytes must not be touched on a failed rename"
        );
    }

    #[test]
    fn save_agent_rename_only_preserves_exact_bytes_and_does_not_clobber() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let mut existing = material("helper");
        existing
            .permissions
            .insert("bash".to_string(), crate::agent::PermissionAction::Deny);
        let old_path = paths.canonical_dir.join("helper.md");
        let original_bytes = existing.render().into_bytes();
        std::fs::write(&old_path, &original_bytes).unwrap();
        let prior_hash = crate::store::hash_file(&old_path).unwrap();

        let mut renamed = existing.clone();
        renamed.name = "assistant".to_string();
        assert_eq!(
            save_agent(&paths, Some("helper".to_string()), prior_hash, renamed).unwrap(),
            "assistant"
        );
        assert!(!old_path.exists());
        assert_eq!(
            std::fs::read(paths.canonical_dir.join("assistant.md")).unwrap(),
            original_bytes,
            "name-only rename must preserve canonical bytes verbatim"
        );
    }

    #[test]
    fn save_agent_rename_rejects_invalid_material_without_moving_source() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let existing = material("helper");
        let old_path = paths.canonical_dir.join("helper.md");
        let bytes = existing.render().into_bytes();
        std::fs::write(&old_path, &bytes).unwrap();
        let prior_hash = crate::store::hash_file(&old_path).unwrap();

        let mut invalid = material("assistant");
        invalid.description.clear();
        let err = save_agent(&paths, Some("helper".to_string()), prior_hash, invalid)
            .unwrap_err()
            .to_string();
        assert!(err.contains("description must not be empty"), "got: {err}");
        assert_eq!(std::fs::read(&old_path).unwrap(), bytes);
        assert!(!paths.canonical_dir.join("assistant.md").exists());
    }

    #[test]
    fn save_agent_cleanup_helpers_refuse_foreign_bytes_and_source_drift() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let source = paths.canonical_dir.join("helper.md");
        let own = b"own bytes";
        std::fs::write(&source, b"changed bytes").unwrap();
        let err = verify_source_bytes_unchanged(&source, own).unwrap_err();
        assert!(err.contains("changed on disk"), "got: {err}");

        let destination = paths.canonical_dir.join("assistant.md");
        std::fs::write(&destination, b"external bytes").unwrap();
        let err = remove_own_destination(&destination, own).unwrap_err();
        assert!(err.contains("refusing to delete"), "got: {err}");
        assert_eq!(std::fs::read(&destination).unwrap(), b"external bytes");

        std::fs::write(&destination, own).unwrap();
        remove_own_destination(&destination, own).unwrap();
        assert!(!destination.exists());
    }

    fn setup_applied_rename(
        dir: &TempDir,
    ) -> (
        std::path::PathBuf,
        Vec<u8>,
        Vec<u8>,
        std::path::PathBuf,
    ) {
        let (paths, _checkout) = setup_paths_with_checkout(dir);
        let original = material("helper");
        let source = paths.canonical_dir.join("helper.md");
        let source_bytes = original.render().into_bytes();
        std::fs::write(&source, &source_bytes).unwrap();
        let new_bytes = source_bytes.clone();
        let destination = paths.canonical_dir.join("assistant.md");
        std::fs::write(&destination, &new_bytes).unwrap();
        (source, source_bytes, new_bytes, destination)
    }

    #[test]
    fn rename_preserves_source_and_rolls_back_when_destination_disappears() {
        let dir = TempDir::new().unwrap();
        let (source, source_bytes, new_bytes, destination) = setup_applied_rename(&dir);
        std::fs::remove_file(&destination).unwrap();

        let err = remove_source_after_rename_validation(
            &source,
            &source_bytes,
            &destination,
            &new_bytes,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("disappeared"), "got: {err}");
        assert_eq!(
            std::fs::read(&source).unwrap(),
            source_bytes,
            "source must be preserved when destination disappeared"
        );
        assert!(!destination.exists());
    }

    #[test]
    fn rename_preserves_source_and_foreign_destination_when_destination_changes() {
        let dir = TempDir::new().unwrap();
        let (source, source_bytes, new_bytes, destination) = setup_applied_rename(&dir);
        let foreign = b"foreign destination bytes".to_vec();
        std::fs::write(&destination, &foreign).unwrap();

        let err = remove_source_after_rename_validation(
            &source,
            &source_bytes,
            &destination,
            &new_bytes,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("changed after migration"), "got: {err}");
        assert_eq!(
            std::fs::read(&source).unwrap(),
            source_bytes,
            "source must be preserved when destination changed"
        );
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            foreign,
            "foreign destination must not be touched"
        );
    }

    // ---------- save_agent helpers ----------

    /// `setup_paths_with_checkout` lives in the app-level test
    /// module; we replicate a minimal version here so the
    /// `save_agent` tests can land canonical files against a
    /// real `<checkout>/agents/` directory (the same shape the
    /// inline editor used). The two test modules are
    /// independent — `workflows` does not pull from `app`'s
    /// private tests.
    fn setup_paths_with_checkout(dir: &TempDir) -> (Paths, std::path::PathBuf) {
        let paths = Paths {
            agenthd_root: dir.path().join(".agenthd"),
            canonical_dir: dir.path().join(".agenthd").join("agents"),
            state_file: dir.path().join(".agenthd").join("state.json"),
            target_dir: dir.path().join(".config").join("opencode").join("agents"),
            pi_target_dir: dir.path().join(".pi").join("agent").join("agents"),
            skills_dir: dir.path().join(".config").join("opencode").join("skills"),
            settings_file: dir.path().join(".agenthd").join("settings.json"),
        };
        let checkout = dir.path().join("checkout");
        let agents = checkout.join("agents");
        std::fs::create_dir_all(&agents).unwrap();
        let paths = Paths {
            canonical_dir: agents.clone(),
            ..paths
        };
        (paths, checkout)
    }

    // ---------- D3 cooperative-cancellation tests (workflows) ----------
    //
    // Each test exercises one slice of the contract:
    // - initial checkpoint cancels BEFORE any IO,
    // - canonical validation/planning is non-cancellable
    //   (the contract says "Planning/read-tree unit
    //   NON-interruptible explicitly allowed"),
    // - empty plan returns Completed with no disk writes,
    // - controlled apply delegates cancel handling to the
    //   store layer.

    use crate::operation::{CancelToken, Finish, Progress};

    fn capture_progress() -> (
        std::rc::Rc<std::cell::RefCell<Vec<Progress>>>,
        impl FnMut(Progress),
    ) {
        let captured: std::rc::Rc<std::cell::RefCell<Vec<Progress>>> =
            std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink_captured = captured.clone();
        let sink = move |p: Progress| sink_captured.borrow_mut().push(p);
        (captured, sink)
    }

    /// Initial checkpoint: a cancel requested before the
    /// workflow reads the source tree is honored as
    /// `Finish::Cancelled` with the unchanged freshly-loaded
    /// state and an empty outcome list.
    #[test]
    fn plan_then_apply_agents_safe_controlled_pre_cancel_is_pure() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let state = State::default();
        // Plant a sentinel in the opencode target dir; the
        // cancel-before-plan must not touch it.
        fs::create_dir_all(&paths.target_dir).unwrap();
        let sentinel = paths.target_dir.join("sentinel.md");
        fs::write(&sentinel, b"sentinel").unwrap();
        let token = CancelToken::default();
        token.request();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_agents_safe_controlled(
            &paths,
            state,
            &opencode_destination(&paths),
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Cancelled);
        let (state_after, outcomes) = report.partial;
        assert!(outcomes.is_empty());
        assert!(state_after.installed.is_empty());
        assert_eq!(
            fs::read(&sentinel).unwrap(),
            b"sentinel",
            "sentinel target file must be untouched after pre-cancel"
        );
    }

    /// Empty plan returns `Finish::Completed` with no disk
    /// writes and no state mutation.
    #[test]
    fn plan_then_apply_agents_safe_controlled_empty_plan_completes() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        // Build a checkout with an `agents/` directory but no
        // starter agents — plan is empty.
        let mut paths = setup_paths(&dir);
        paths.canonical_dir = dir.path().join("checkout").join("agents");
        let checkout = paths.canonical_dir.parent().unwrap();
        fs::create_dir_all(checkout.join("agents")).unwrap();
        let state = State::default();
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let destination = opencode_destination(&paths);
        register_test_destinations(&paths, std::slice::from_ref(&destination));
        let report =
            plan_then_apply_agents_safe_controlled(&paths, state, &destination, &token, &mut sink);
        assert_eq!(report.finish, Finish::Completed);
        let (state_after, outcomes) = report.partial;
        assert!(outcomes.is_empty());
        assert!(state_after.installed.is_empty());
    }

    /// Full run delegates to `apply_safe_controlled`. With no
    /// cancel, the workflow reports Completed and the
    /// canonical bytes are now published to the opencode
    /// target dir.
    #[test]
    fn plan_then_apply_agents_safe_controlled_full_run_publishes() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        std::fs::create_dir_all(checkout.join("agents")).unwrap();
        paths.canonical_dir = checkout.join("agents");
        write_canonical_agent(&paths.canonical_dir, "foo", "source body");
        let state = State::default();
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let destination = opencode_destination(&paths);
        register_test_destinations(&paths, std::slice::from_ref(&destination));
        let report =
            plan_then_apply_agents_safe_controlled(&paths, state, &destination, &token, &mut sink);
        assert_eq!(report.finish, Finish::Completed);
        let (_state_after, outcomes) = report.partial;
        assert!(!outcomes.is_empty());
        // At least one outcome must have landed its target.
        let any_written = outcomes
            .iter()
            .any(|o| !o.action.is_empty() && paths.target_dir.join(&o.filename).is_file());
        assert!(
            any_written,
            "at least one outcome must correspond to a written target file"
        );
    }

    /// Same trio for the skills workflow: pre-cancel, empty
    /// plan, full run.
    #[test]
    fn plan_then_apply_skills_controlled_pre_cancel_is_pure() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        // Plant a sentinel skill under skills_dir; cancel-
        // before-plan must not touch it.
        fs::create_dir_all(&paths.skills_dir).unwrap();
        let sentinel = paths.skills_dir.join("sentinel");
        fs::create_dir_all(&sentinel).unwrap();
        fs::write(sentinel.join("SKILL.md"), b"sentinel").unwrap();
        let state = State::default();
        let token = CancelToken::default();
        token.request();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_controlled(&paths, state, &token, &mut sink);
        assert_eq!(report.finish, Finish::Cancelled);
        let (state_after, outcomes) = report.partial;
        assert!(outcomes.is_empty());
        assert!(state_after.installed_skills.is_empty());
        assert!(sentinel.join("SKILL.md").is_file());
    }

    #[test]
    fn plan_then_apply_skills_controlled_empty_plan_completes() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        paths.canonical_dir = dir.path().join("checkout").join("agents");
        let checkout = paths.canonical_dir.parent().unwrap();
        fs::create_dir_all(checkout.join("agents")).unwrap();
        fs::create_dir_all(checkout.join("skills")).unwrap();
        let state = State::default();
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_controlled(&paths, state, &token, &mut sink);
        assert_eq!(report.finish, Finish::Completed);
        let (state_after, outcomes) = report.partial;
        assert!(outcomes.is_empty());
        assert!(state_after.installed_skills.is_empty());
    }

    #[test]
    fn plan_then_apply_skills_controlled_full_run_publishes() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        paths.canonical_dir = dir.path().join("checkout").join("agents");
        let checkout = paths.canonical_dir.parent().unwrap();
        fs::create_dir_all(checkout.join("agents")).unwrap();
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        // Drop a single skill into the source tree.
        let skill = skills_src.join("alpha");
        fs::create_dir_all(&skill).unwrap();
        fs::write(
            skill.join("SKILL.md"),
            b"---\nname: alpha\ndescription: x\n---\nbody\n",
        )
        .unwrap();
        let state = State::default();
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_controlled(&paths, state, &token, &mut sink);
        assert_eq!(report.finish, Finish::Completed);
        let (_state_after, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 1);
        assert!(
            outcomes[0].ok,
            "skill install must succeed: {:?}",
            outcomes[0].detail
        );
        assert!(paths.skills_dir.join("alpha").join("SKILL.md").is_file());
    }

    fn write_workflow_skill(root: &Path, name: &str, body: &str) {
        use std::fs;
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: test\n---\n{body}\n"),
        )
        .unwrap();
    }

    #[test]
    fn plan_then_apply_skills_controlled_scoped_installs_selected_tree_and_preserves_others() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        let alpha = skills_src.join("alpha");
        fs::create_dir_all(alpha.join("references")).unwrap();
        fs::write(
            alpha.join("SKILL.md"),
            b"---\nname: alpha\ndescription: test\n---\nalpha v1\n",
        )
        .unwrap();
        fs::write(alpha.join("references/guide.md"), b"guide v1\n").unwrap();
        fs::write(alpha.join("scripts.sh"), b"#!/bin/sh\necho alpha\n").unwrap();
        write_workflow_skill(&skills_src, "beta", "beta v1");
        write_workflow_skill(&skills_src, "orphan", "orphan v1");
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_controlled_scoped(
            &paths,
            State::default(),
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state_after_all, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 3);
        assert!(outcomes.iter().all(|outcome| outcome.ok));
        let beta_before = fs::read(paths.skills_dir.join("beta/SKILL.md")).unwrap();
        let orphan_before = fs::read(paths.skills_dir.join("orphan/SKILL.md")).unwrap();
        let owned_beta_before = state_after_all.installed_skills.get("beta").cloned();
        let owned_orphan_before = state_after_all.installed_skills.get("orphan").cloned();

        fs::write(
            alpha.join("SKILL.md"),
            b"---\nname: alpha\ndescription: test\n---\nalpha v2\n",
        )
        .unwrap();
        fs::write(alpha.join("references/guide.md"), b"guide v2\n").unwrap();
        fs::create_dir_all(alpha.join("references/deep")).unwrap();
        fs::write(alpha.join("references/deep/new.md"), b"new v2\n").unwrap();
        write_workflow_skill(&skills_src, "beta", "beta v2");
        fs::remove_dir_all(skills_src.join("orphan")).unwrap();
        fs::create_dir_all(paths.skills_dir.join("pi-psql")).unwrap();
        fs::write(paths.skills_dir.join("pi-psql/SKILL.md"), b"foreign").unwrap();

        let report = plan_then_apply_skills_controlled_scoped(
            &paths,
            state_after_all.clone(),
            Some("alpha"),
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state_after, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].name, "alpha");
        assert_eq!(outcomes[0].action, "updated");
        assert!(outcomes[0].ok);
        assert!(fs::read_to_string(paths.skills_dir.join("alpha/SKILL.md"))
            .unwrap()
            .contains("alpha v2"));
        assert_eq!(
            fs::read(paths.skills_dir.join("alpha/references/guide.md")).unwrap(),
            b"guide v2\n"
        );
        assert_eq!(
            fs::read(paths.skills_dir.join("alpha/references/deep/new.md")).unwrap(),
            b"new v2\n"
        );
        assert_eq!(
            fs::read(paths.skills_dir.join("alpha/scripts.sh")).unwrap(),
            b"#!/bin/sh\necho alpha\n"
        );
        assert_eq!(
            fs::read(paths.skills_dir.join("beta/SKILL.md")).unwrap(),
            beta_before,
            "scoped skill install must not update another skill"
        );
        assert_eq!(
            fs::read(paths.skills_dir.join("orphan/SKILL.md")).unwrap(),
            orphan_before,
            "scoped skill install must not remove a source-absent owned skill"
        );
        assert_eq!(
            fs::read(paths.skills_dir.join("pi-psql/SKILL.md")).unwrap(),
            b"foreign"
        );
        assert_eq!(
            state_after.installed_skills.get("beta"),
            owned_beta_before.as_ref()
        );
        assert_eq!(
            state_after.installed_skills.get("orphan"),
            owned_orphan_before.as_ref()
        );
        assert!(!state_after.installed_skills.contains_key("pi-psql"));
        assert!(state_after.installed_skills.contains_key("alpha"));
        let persisted = State::load(&paths.state_file).unwrap();
        assert_eq!(
            persisted.installed_skills.get("orphan"),
            owned_orphan_before.as_ref()
        );
    }

    #[test]
    fn plan_then_apply_skills_controlled_scoped_rejects_invalid_and_non_source_names() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        write_workflow_skill(&skills_src, "alpha", "alpha v1");
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_controlled_scoped(
            &paths,
            State::default(),
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let state = report.partial.0;
        let target = paths.skills_dir.join("alpha/SKILL.md");
        let target_before = fs::read(&target).unwrap();
        fs::remove_dir_all(skills_src.join("alpha")).unwrap();

        for (bad, expected) in [
            ("../alpha", "exactly one directory component"),
            ("sub/alpha", "exactly one directory component"),
            ("", "empty skill name"),
            ("missing", "not in the canonical skills plan"),
            (
                "alpha",
                "not present in the configured checkout's skills source",
            ),
        ] {
            let report = plan_then_apply_skills_controlled_scoped(
                &paths,
                state.clone(),
                Some(bad),
                &token,
                &mut sink,
            );
            assert_eq!(report.finish, Finish::Failed, "{bad:?}");
            assert!(report.partial.1.is_empty(), "{bad:?}");
            assert_eq!(report.partial.0, state, "{bad:?}");
            assert!(
                report
                    .error
                    .as_deref()
                    .is_some_and(|error| error.contains(expected)),
                "{bad:?}: {:?}",
                report.error
            );
        }
        assert_eq!(fs::read(&target).unwrap(), target_before);
    }

    #[test]
    fn plan_then_apply_skills_controlled_scoped_preserves_conflict_refusal() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        write_workflow_skill(&skills_src, "alpha", "source body");
        let target = paths.skills_dir.join("alpha");
        fs::create_dir_all(&target).unwrap();
        fs::write(
            target.join("SKILL.md"),
            b"---\nname: alpha\ndescription: test\n---\nforeign body\n",
        )
        .unwrap();
        let foreign_before = fs::read(target.join("SKILL.md")).unwrap();
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_controlled_scoped(
            &paths,
            State::default(),
            Some("alpha"),
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state_after, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].name, "alpha");
        assert_eq!(outcomes[0].action, "skipped");
        assert!(outcomes[0].ok);
        assert!(outcomes[0].detail.contains("refusing to overwrite"));
        assert_eq!(fs::read(target.join("SKILL.md")).unwrap(), foreign_before);
        assert!(!state_after.installed_skills.contains_key("alpha"));
    }

    #[test]
    fn plan_then_apply_skills_controlled_scoped_none_installs_all_skills() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        write_workflow_skill(&skills_src, "alpha", "alpha body");
        write_workflow_skill(&skills_src, "beta", "beta body");
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_controlled_scoped(
            &paths,
            State::default(),
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state_after, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 2);
        assert!(outcomes.iter().all(|outcome| outcome.ok));
        assert!(paths.skills_dir.join("alpha/SKILL.md").is_file());
        assert!(paths.skills_dir.join("beta/SKILL.md").is_file());
        assert_eq!(state_after.installed_skills.len(), 2);
    }

    #[test]
    fn plan_then_apply_rejects_unregistered_destination_without_writes() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let checkout = dir.path().join("checkout");
        std::fs::create_dir_all(checkout.join("agents")).unwrap();
        paths.canonical_dir = checkout.join("agents");
        write_canonical_agent(&paths.canonical_dir, "foo", "source body");
        let destination = opencode_destination(&paths);

        let err = plan_then_apply_agents_safe(&paths, State::default(), &destination)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert!(!paths.target_dir.exists());
        assert!(!paths.state_file.exists());

        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_agents_safe_controlled(
            &paths,
            State::default(),
            &destination,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Failed);
        let (state_after, outcomes) = report.partial;
        assert!(outcomes.is_empty());
        assert_eq!(state_after, State::default());
        assert!(!paths.target_dir.exists());
        assert!(!paths.state_file.exists());
    }

    /// GUI-safe sync never deletes `Remove` rows: it reports them as
    /// skipped for explicit confirmation and leaves the target and
    /// ownership entry intact.
    #[test]
    fn plan_then_apply_agents_safe_controlled_scoped_skips_removals_for_confirmation() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        write_canonical_agent(&paths.canonical_dir, "scout", "scout body");
        let destination = opencode_destination(&paths);
        register_test_destinations(&paths, std::slice::from_ref(&destination));
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_agents_safe_controlled_scoped(
            &paths,
            State::default(),
            &destination,
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let state = report.partial.0;
        assert!(paths.target_dir.join("scout.md").is_file());

        fs::remove_file(paths.canonical_dir.join("scout.md")).unwrap();
        for scope in [None, Some("scout.md")] {
            let report = plan_then_apply_agents_safe_controlled_scoped(
                &paths,
                state.clone(),
                &destination,
                scope,
                &token,
                &mut sink,
            );
            assert_eq!(report.finish, Finish::Completed);
            let (_state_after, outcomes) = report.partial;
            assert!(
                paths.target_dir.join("scout.md").is_file(),
                "safe sync must not delete a Remove target ({scope:?})"
            );
            assert!(outcomes.iter().any(|outcome| outcome.filename == "scout.md"
                && outcome.action == "skipped"
                && outcome
                    .detail
                    .contains("removal requires explicit confirmation")));
        }
        let owned = state.installed_for_destination(&paths, &paths.target_dir);
        assert!(owned.contains_key("scout.md"));
    }

    /// A scoped Sync applies only the named `.md` row and preserves other
    /// targets and their ownership; manipulated names fail closed.
    #[test]
    fn plan_then_apply_agents_safe_controlled_scoped_leaves_other_agents_untouched() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        write_canonical_agent(&paths.canonical_dir, "scout", "scout v1");
        write_canonical_agent(&paths.canonical_dir, "worker", "worker v1");
        let destination = opencode_destination(&paths);
        register_test_destinations(&paths, std::slice::from_ref(&destination));
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_agents_safe_controlled_scoped(
            &paths,
            State::default(),
            &destination,
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let state = report.partial.0;
        let worker_before = fs::read(paths.target_dir.join("worker.md")).unwrap();
        write_canonical_agent(&paths.canonical_dir, "scout", "scout v2");

        let report = plan_then_apply_agents_safe_controlled_scoped(
            &paths,
            state.clone(),
            &destination,
            Some("scout.md"),
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state_after, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].filename, "scout.md");
        assert_eq!(outcomes[0].action, "updated");
        assert!(fs::read_to_string(paths.target_dir.join("scout.md"))
            .unwrap()
            .contains("scout v2"));
        assert_eq!(
            fs::read(paths.target_dir.join("worker.md")).unwrap(),
            worker_before,
            "scoped sync must not rewrite another agent"
        );
        let owned_before = state.installed_for_destination(&paths, &paths.target_dir);
        let owned_after = state_after.installed_for_destination(&paths, &paths.target_dir);
        assert_eq!(owned_after.get("worker.md"), owned_before.get("worker.md"));

        for bad in ["../scout.md", "sub/scout.md", "scout", "scout.txt"] {
            let report = plan_then_apply_agents_safe_controlled_scoped(
                &paths,
                state_after.clone(),
                &destination,
                Some(bad),
                &token,
                &mut sink,
            );
            assert_eq!(report.finish, Finish::Failed, "{bad}");
            assert_eq!(report.partial.1.len(), 0, "{bad}");
        }
    }

    #[test]
    fn plan_then_apply_skills_for_destination_isolates_same_name_and_preserves_other_destinations() {
        use crate::store::register_skill_destination;
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        write_settings(&paths, &checkout);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        write_workflow_skill(&skills_src, "alpha", "alpha v1");
        write_workflow_skill(&skills_src, "beta", "beta v1");

        let dest_a_dir = dir.path().join("dest-a/skills");
        let dest_b_dir = dir.path().join("dest-b/skills");
        let dest_a = SkillDestination::new(
            "A",
            dest_a_dir.to_string_lossy().into_owned(),
        );
        let dest_b = SkillDestination::new(
            "B",
            dest_b_dir.to_string_lossy().into_owned(),
        );
        register_skill_destination(&paths, dest_a.clone()).unwrap();
        register_skill_destination(&paths, dest_b.clone()).unwrap();

        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_for_destination_controlled_scoped(
            &paths,
            State::default(),
            &dest_a,
            Some("alpha"),
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].destination, dest_a);
        assert_eq!(outcomes[0].outcome.name, "alpha");
        assert!(outcomes[0].outcome.ok);
        assert!(dest_a_dir.join("alpha/SKILL.md").is_file());
        assert!(!dest_a_dir.join("beta").exists());
        assert!(!dest_b_dir.join("alpha").exists());
        assert!(state.installed_skills.is_empty());

        let report = plan_then_apply_skills_for_destination_controlled_scoped(
            &paths,
            state,
            &dest_b,
            Some("alpha"),
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].destination, dest_b);
        assert!(outcomes[0].outcome.ok);
        assert!(dest_b_dir.join("alpha/SKILL.md").is_file());
        assert!(dest_a_dir.join("alpha/SKILL.md").is_file());
        assert!(fs::read_to_string(dest_a_dir.join("alpha/SKILL.md"))
            .unwrap()
            .contains("alpha v1"));

        // Plain orchestration for one destination installs only that
        // destination and returns destination-paired outcomes.
        let outcome = plan_then_apply_skill_destination(&paths, state, &dest_a)
            .unwrap()
            .expect("beta is still pending for destination A");
        assert!(outcome.1.iter().all(|entry| entry.outcome.ok));
        assert!(dest_a_dir.join("beta/SKILL.md").is_file());
        assert!(!dest_b_dir.join("beta").exists());

        // Unregistered or stale destination identity fails closed
        // before any write.
        let missing = SkillDestination::new(
            "Missing",
            dir.path().join("missing/skills").to_string_lossy().into_owned(),
        );
        let report = plan_then_apply_skills_for_destination_controlled_scoped(
            &paths,
            outcome.0,
            &missing,
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Failed);
        assert!(report.partial.1.is_empty());
        assert!(!dir.path().join("missing/skills").exists());
    }

    #[test]
    fn plan_then_apply_all_skill_destinations_scopes_same_name_per_destination() {
        use crate::store::{register_skill_destination, unregister_skill_destination};
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        write_settings(&paths, &checkout);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        write_workflow_skill(&skills_src, "alpha", "alpha v1");
        let dest_a_dir = dir.path().join("dest-a/skills");
        let dest_b_dir = dir.path().join("dest-b/skills");
        let dest_a = SkillDestination::new(
            "A",
            dest_a_dir.to_string_lossy().into_owned(),
        );
        let dest_b = SkillDestination::new(
            "B",
            dest_b_dir.to_string_lossy().into_owned(),
        );
        let opencode = crate::store::default_skill_destination(&paths);
        register_skill_destination(&paths, opencode.clone()).unwrap();
        register_skill_destination(&paths, dest_a.clone()).unwrap();
        register_skill_destination(&paths, dest_b.clone()).unwrap();

        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skill_destinations_controlled_scoped(
            &paths,
            State::default(),
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 3, "OpenCode default plus A and B");
        assert!(outcomes.iter().all(|entry| entry.outcome.ok));
        assert!(paths.skills_dir.join("alpha/SKILL.md").is_file());
        assert!(dest_a_dir.join("alpha/SKILL.md").is_file());
        assert!(dest_b_dir.join("alpha/SKILL.md").is_file());
        assert!(state.installed_skills.contains_key("alpha"));
        assert!(state
            .installed_skills_for_destination(&paths, &dest_a_dir)
            .contains_key("alpha"));
        assert!(state
            .installed_skills_for_destination(&paths, &dest_b_dir)
            .contains_key("alpha"));

        // Remove one destination; subsequent global runs must not
        // touch or revive it.
        assert!(unregister_skill_destination(&paths, "B").unwrap());
        write_workflow_skill(&skills_src, "alpha", "alpha v2");
        let report = plan_then_apply_skill_destinations_controlled_scoped(
            &paths,
            state,
            Some("alpha"),
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (_state, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 2, "removed destination B must not be revived");
        assert!(outcomes.iter().all(|entry| entry.destination != dest_b));
        assert!(fs::read_to_string(dest_a_dir.join("alpha/SKILL.md"))
            .unwrap()
            .contains("alpha v2"));
        assert!(
            fs::read_to_string(dest_b_dir.join("alpha/SKILL.md"))
                .unwrap()
                .contains("alpha v1"),
            "removed destination B must remain untouched"
        );
        assert_eq!(
            fs::read_to_string(paths.skills_dir.join("alpha/SKILL.md"))
                .unwrap()
                .contains("alpha v2"),
            true
        );
    }

    #[test]
    fn empty_skill_destinations_with_selected_skill_never_touch_invalid_legacy_opencode() {
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        write_workflow_skill(&skills_src, "alpha", "alpha body");
        write_settings(&paths, &checkout);
        let settings = load_settings(&paths.settings_file).unwrap().unwrap();
        assert!(
            settings.skill_destinations.is_empty(),
            "fixture must start with an explicit empty skills destination list"
        );
        fs::create_dir_all(paths.skills_dir.parent().unwrap()).unwrap();
        fs::write(&paths.skills_dir, b"not a directory").unwrap();
        let settings_before = fs::read(&paths.settings_file).unwrap();
        let opencode_before = fs::read(&paths.skills_dir).unwrap();

        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skill_destinations_controlled_scoped(
            &paths,
            State::default(),
            Some("alpha"),
            &token,
            &mut sink,
        );
        assert_eq!(
            report.finish,
            Finish::Completed,
            "empty destination list must produce an empty plan, not inspect legacy OpenCode: {:?}",
            report.error
        );
        let (_state, outcomes) = report.partial;
        assert!(outcomes.is_empty());
        assert_eq!(fs::read(&paths.settings_file).unwrap(), settings_before);
        assert_eq!(fs::read(&paths.skills_dir).unwrap(), opencode_before);
        assert!(!paths.state_file.exists());
    }

    #[test]
    fn apply_checkout_rejects_skill_destination_overlap_before_overwriting_settings() {
        let dir = TempDir::new().unwrap();
        let mut paths = setup_paths(&dir);
        let prior = dir.path().join("prior-checkout");
        std::fs::create_dir_all(prior.join("agents")).unwrap();
        let next = dir.path().join("next-checkout");
        std::fs::create_dir_all(next.join("agents")).unwrap();
        write_settings(&paths, &prior);
        paths.canonical_dir = prior.join("agents");
        let mut settings = Settings::new(prior.to_string_lossy().into_owned());
        settings.skill_destinations = vec![SkillDestination::new(
            "Overlap",
            next.to_string_lossy().into_owned(),
        )];
        save_settings(&paths.settings_file, &settings).unwrap();
        let before_settings = std::fs::read(&paths.settings_file).unwrap();
        let before_paths = paths.clone();

        let err = apply_checkout(&mut paths, &next.to_string_lossy()).unwrap_err();
        match err {
            ApplyError::Invalid(msg) => {
                assert!(
                    msg.contains("overlap"),
                    "expected skill destination overlap error, got: {msg}"
                );
            }
            other => panic!("expected Invalid overlap error, got: {other:?}"),
        }
        assert_eq!(paths, before_paths);
        assert_eq!(
            std::fs::read(&paths.settings_file).unwrap(),
            before_settings,
            "failed checkout change must not overwrite settings"
        );
    }

    #[test]
    fn safe_skill_destination_sync_skips_removals_and_keeps_targets() {
        use crate::store::register_skill_destination;
        use std::fs;
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        write_settings(&paths, &checkout);
        let skills_src = checkout.join("skills");
        fs::create_dir_all(&skills_src).unwrap();
        write_workflow_skill(&skills_src, "alpha", "alpha v1");
        write_workflow_skill(&skills_src, "beta", "beta v1");
        let dest_dir = dir.path().join("dest-a/skills");
        let dest = SkillDestination::new("A", dest_dir.to_string_lossy().into_owned());
        register_skill_destination(&paths, dest.clone()).unwrap();
        let token = CancelToken::default();
        let (_captured, mut sink) = capture_progress();
        let report = plan_then_apply_skills_safe_for_destination_controlled_scoped(
            &paths,
            State::default(),
            &dest,
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state, outcomes) = report.partial;
        assert_eq!(outcomes.len(), 2);
        assert!(outcomes.iter().all(|entry| entry.outcome.ok));
        assert!(dest_dir.join("alpha/SKILL.md").is_file());
        assert!(dest_dir.join("beta/SKILL.md").is_file());

        fs::remove_dir_all(skills_src.join("alpha")).unwrap();
        write_workflow_skill(&skills_src, "gamma", "gamma v1");
        let report = plan_then_apply_skills_safe_for_destination_controlled_scoped(
            &paths,
            state,
            &dest,
            None,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Completed);
        let (state_after, outcomes) = report.partial;
        assert!(outcomes.iter().all(|entry| entry.outcome.ok));
        let alpha = outcomes
            .iter()
            .find(|entry| entry.outcome.name == "alpha")
            .expect("alpha removal row outcome");
        assert_eq!(alpha.outcome.action, "skipped");
        assert!(alpha
            .outcome
            .detail
            .contains("removal requires explicit confirmation"));
        assert!(outcomes
            .iter()
            .any(|entry| entry.outcome.name == "gamma" && entry.outcome.action == "installed"));
        assert!(dest_dir.join("alpha/SKILL.md").is_file());
        assert!(dest_dir.join("beta/SKILL.md").is_file());
        assert!(dest_dir.join("gamma/SKILL.md").is_file());
        let owned = state_after.installed_skills_for_destination(&paths, &dest_dir);
        assert!(owned.contains_key("alpha"));
        assert!(owned.contains_key("beta"));
        assert!(owned.contains_key("gamma"));
        let persisted = State::load(&paths.state_file).unwrap();
        assert!(persisted
            .installed_skills_for_destination(&paths, &dest_dir)
            .contains_key("alpha"));
    }

    #[test]
    fn save_agent_updates_base_with_invalid_legacy_active_profile_and_keeps_profile_backup() {
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = setup_paths_with_checkout(&dir);
        let profiles_dir = checkout.join("profiles");
        std::fs::create_dir_all(&profiles_dir).unwrap();
        let profile_path = profiles_dir.join("broken.json");
        std::fs::write(&profile_path, b"{not-json").unwrap();
        let profile_before = std::fs::read(&profile_path).unwrap();
        std::fs::create_dir_all(paths.settings_file.parent().unwrap()).unwrap();
        std::fs::write(
            &paths.settings_file,
            format!(
                r#"{{"checkout_path":{},"activeProfile":"broken"}}"#,
                serde_json::to_string(&checkout.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();

        let existing = material("helper");
        let path = paths.canonical_dir.join("helper.md");
        std::fs::write(&path, existing.render()).unwrap();
        let prior_hash = crate::store::hash_file(&path).unwrap();
        let mut updated = material("helper");
        updated.prompt = "base prompt updated".to_string();
        updated.model = Some("openai/base-updated".to_string());
        assert_eq!(
            save_agent(&paths, Some("helper".to_string()), prior_hash, updated).unwrap(),
            "helper"
        );
        let saved = std::fs::read_to_string(&path).unwrap();
        assert!(saved.contains("base prompt updated"));
        assert!(saved.contains("openai/base-updated"));
        assert_eq!(std::fs::read(&profile_path).unwrap(), profile_before);
        assert_eq!(
            load_settings(&paths.settings_file)
                .unwrap()
                .unwrap()
                .legacy_active_profile
                .as_ref(),
            Some(&serde_json::json!("broken"))
        );
    }
}
