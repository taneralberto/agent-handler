//! D1 spike: Tauri v2 + Angular prototype backend.
//!
//! Commands for the Settings + Agents surfaces,
//! composed over the lib `agenthd`:
//!
//! - `settings_status` → `compose_settings_status(&Paths)`
//!   (read-only; classify the configured checkout).
//! - `list_agents`     → `compose_agents_list(&Paths)`
//!   (read-only; enumerate `agents/` and project to
//!   `AgentSummary`).
//! - `apply_checkout`  → `compose_apply_checkout(&Paths, &str)`
//!   (mutating small-synchronous slice; validate + persist +
//!   revalidate the configured checkout path).
//! - `load_agent_for_edit` →
//!   `compose_load_agent_for_edit(&Paths, &str)` (read-only;
//!   open an existing canonical agent for the GUI editor).
//! - `save_agent_edit` →
//!   `compose_save_agent_edit(&Paths, AgentEditContext,
//!   AgentEditDto)` (mutating small-synchronous slice; rewrite
//!   new or existing agent bytes through the same workflow the
//!   TUI's editor uses).
//! - `load_new_agent_for_edit` → root default material + new context (read-only).
//! - `delete_agent_edit` → guarded canonical-only deletion with captured hash.
//!
//! The editor supports canonical-only create, edit, rename and delete
//! over the canonical `agents/` base. Agent profiles are retired; legacy
//! `activeProfile` settings and `profiles/` files are left untouched and
//! ignored, and obsolete clients that send a custom profile context are
//! rejected before writing so profile-selected values cannot contaminate
//! the canonical base. Rename is validate-then-commit: material, source
//! hash, and destination collision are validated before any write.
//! Name-only renames preserve canonical bytes verbatim, and any failure
//! rolls back the new file without losing the original.
//! `load_agent_for_edit` captures the on-disk SHA-256 of the bytes the
//! parser consumed and hands it back to the frontend as `prior_hash`;
//! `save_agent_edit` re-validates the persisted checkout, the file's
//! existence, and the captured context before delegating to
//! `workflows::save_agent` so an external writer that slipped in between
//! open and save still surfaces the standard "changed on disk" error.
//!
//! The helpers take `&Paths` so tests can build them from a
//! `tempfile::TempDir` without mutating `HOME` /
//! `XDG_CONFIG_HOME`. The commands are thin: they resolve
//! `Paths::from_env()` and call the helper. Every test of the
//! helper is a test of the command's data path; runtime
//! command dispatch itself is exercised by `tauri::Builder`
//! at integration time, not by these unit tests.
//!
//! Design rules (the spike does NOT relax any of these):
//!
//! - **Single source of truth.** The lib's
//!   `workflows::read_checkout`,
//!   `workflows::list_canonical_agents`,
//!   `workflows::apply_checkout`, and
//!   `workflows::save_agent` are reused verbatim. The
//!   `ApplyError::message()` and `save_agent` errors are
//!   forwarded to the frontend unchanged so the TUI's error
//!   strings stay canonical.
//! - **Read-only list projection stays narrow.** `AgentSummary`
//!   carries only canonical base list metadata (`model` and
//!   `fallback_models`, preserving `#variant` selectors and the
//!   ordered fallback list); the tests pin the JSON payload. The
//!   editor DTO `AgentEditDto` is a separate type that carries
//!   every editable field (description, mode, model, fallbacks,
//!   prompt, permissions); the list summary never exposes prompt
//!   or permissions.
//! - **No `ensure_dirs`, no canonical/target/skills writes
//!   beyond what the workflow owns.** `apply_checkout` writes
//!   `settings.json` only (via `save_settings` →
//!   `write_target`); `save_agent_edit` writes the
//!   `<name>.md` it edited (via `save_agent` → `save_canonical`
//!   → `write_target`); no target-tree writes, no `state.json`
//!   mutation, no `skills_dir` write. The agenthd root and
//!   target trees are the boot path's responsibility.
//! - **No CLI coupling.** `agenthd gui` locates the companion
//!   binary (see root `src/main.rs`); the spike itself never
//!   reaches into CLI args.

use agenthd::agent::Mode as AgentMode;
use agenthd::store::{
    default_skill_destination, detect_destination_suggestions, directory_state,
    load_destination_records, load_destinations, load_settings, load_skill_destination_records,
    load_skill_destinations, plan_for_destination as plan_skill_for_destination,
    plan_for_destination_skill as plan_skill_for_destination_skill,
    register_destination as register_destination_in_store,
    register_skill_destination as register_skill_destination_in_store,
    unregister_destination_if_matches as unregister_destination_if_matches_in_store,
    unregister_skill_destination_if_matches as unregister_skill_destination_if_matches_in_store,
    update_destination as update_destination_in_store,
    update_skill_destination as update_skill_destination_in_store, validate_destination,
    validate_skill_destination_with_agents, Destination, DestinationSuggestion, DirectoryState,
    Paths, Settings, SkillDestination,
};
use agenthd::workflows::{
    apply_checkout as apply_checkout_workflow, list_canonical_agents, read_checkout, save_agent,
    CheckoutStatus,
};
use serde::{Deserialize, Serialize};
#[cfg(feature = "desktop")]
use std::sync::Arc;

/// D3 GUI job registry. See `jobs.rs` for the
/// reservation model, the `CurrentView` snapshot, and the
/// `OperationRequest` wire shape. The command layer in
/// this file is a thin wrapper over the registry's
/// helpers; the registry owns all of the bookkeeping.
pub mod jobs;

#[cfg(not(feature = "desktop"))]
use jobs::OperationRequest;
#[cfg(feature = "desktop")]
use jobs::{
    cancel_operation as registry_cancel, current_operation as registry_current,
    guarded_short as registry_guarded_short, guarded_short_result as registry_guarded_short_result,
    operation_status as registry_status, permission_keys as registry_permission_keys,
    production_emit_fn as registry_emit_fn, start_operation as registry_start,
    tool_catalog_status as registry_tool_status, CurrentView, LongOutcome, OperationError,
    OperationRegistry, OperationRequest,
};

/// Web (Axum + SSE) server for the same command surface. Only
/// compiled with `--features web`; the desktop build is
/// unchanged. See `web.rs` for the security contract.
#[cfg(feature = "web")]
pub mod web;

/// Advisory read-only snapshot. `op_start` always replans; these rows are
/// never accepted as an executable plan or an overwrite authorization.
#[derive(Debug, Clone, Serialize)]
pub struct OperationPlan {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_path: Option<String>,
    pub checkout_path: String,
    pub rows: Vec<PlanRow>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PlanRow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_path: Option<String>,
    pub name: String,
    pub status: String,
    pub source_path: String,
    pub target_path: String,
    pub source_hash: Option<String>,
    pub target_hash: Option<String>,
    pub owned_hash: Option<String>,
    pub reason: Option<String>,
}

/// On-demand readable comparison of the rendered source for one agent
/// against its destination file. Only files that already belong to the
/// registered destination's sync plan can be compared.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncDiffResponse {
    pub destination: String,
    pub destination_path: String,
    pub filename: String,
    pub status: String,
    pub source_hash: Option<String>,
    pub target_hash: Option<String>,
    pub source_text: Option<String>,
    pub target_text: Option<String>,
    pub diff: String,
}

pub fn require_plan_request(request: &OperationRequest) -> Result<(), String> {
    match request {
        OperationRequest::SyncAgents { .. } | OperationRequest::InstallSkills { .. } => Ok(()),
        _ => Err("read-only plans support only sync_agents and install_skills".into()),
    }
}

/// Resolve the exact skills destination a GUI skills request is bound to.
/// New requests carry both `destination` and `destination_path` and must
/// match a currently registered skills destination by name and exact
/// persisted path. Legacy requests omit both fields and are accepted only
/// when the OpenCode destination is explicitly registered with its exact
/// default name and path; a missing, removed, or reassigned default is
/// refused rather than inferred or redirected.
pub(crate) fn resolve_skill_install_destination(
    paths: &Paths,
    destination: Option<&str>,
    destination_path: Option<&str>,
) -> Result<SkillDestination, String> {
    match (destination, destination_path) {
        (Some(name), Some(expected_path)) => {
            let destinations = load_skill_destinations(paths)
                .map_err(|e| format!("read skill destinations: {e}"))?;
            let bound = destinations
                .into_iter()
                .find(|entry| entry.name == name)
                .ok_or_else(|| {
                    format!(
                        "skill destination `{name}` is not registered; configure it in Settings before installing"
                    )
                })?;
            if expected_path.trim().is_empty() || bound.path.as_str() != expected_path {
                return Err(format!(
                    "skill destination `{name}` path changed from `{expected_path}` to `{}`; refresh skill destinations before installing",
                    bound.path
                ));
            }
            Ok(bound)
        }
        (None, None) => {
            let destinations = load_skill_destinations(paths)
                .map_err(|e| format!("read skill destinations: {e}"))?;
            let default = default_skill_destination(paths);
            destinations
                .into_iter()
                .find(|entry| entry.name == default.name && entry.path == default.path)
                .ok_or_else(|| {
                    format!(
                        "skill destination `{}` at `{}` is not currently registered; refresh skill destinations or select a registered destination",
                        default.name, default.path
                    )
                })
        }
        _ => Err(
            "install_skills requires both destination and destination_path, or neither".to_string(),
        ),
    }
}

pub fn compose_operation_plan(
    paths: &Paths,
    request: OperationRequest,
) -> Result<OperationPlan, String> {
    require_plan_request(&request)?;
    let ready =
        match read_checkout(&paths.settings_file).map_err(|e| format!("read settings: {e}"))? {
            CheckoutStatus::Ready(path) => path,
            other => {
                return Err(format!(
                    "cannot plan: configured checkout is {} (configure a checkout first)",
                    checkout_status_label(&other)
                ))
            }
        };
    let checkout_path = ready.to_string_lossy().into_owned();
    let scoped = paths
        .clone()
        .with_settings(&agenthd::store::Settings::new(checkout_path.clone()))
        .map_err(|e| format!("resolve configured checkout: {e}"))?;
    let state = agenthd::store::State::load(&scoped.state_file).map_err(|e| e.to_string())?;
    let (kind, destination, destination_path, rows) = match request {
        OperationRequest::SyncAgents {
            destination,
            destination_path,
            agent,
        } => {
            let destinations = load_destinations(&scoped).map_err(|e| e.to_string())?;
            let bound = destinations
                .into_iter()
                .find(|entry| entry.name == destination)
                .ok_or_else(|| {
                    format!(
                        "destination `{destination}` is not registered; configure it in Settings before planning"
                    )
                })?;
            if destination_path.trim().is_empty()
                || bound.path.as_str() != destination_path.as_str()
            {
                return Err(format!(
                    "destination `{destination}` path changed from `{destination_path}` to `{}`; refresh destinations before planning",
                    bound.path
                ));
            }
            let bound_name = bound.name.clone();
            let bound_path = bound.path.clone();
            let items = match agent {
                Some(filename) => {
                    agenthd::store::plan_for_agent(&scoped, &state, &bound, &filename)
                        .map_err(|e| e.to_string())?
                        .into_iter()
                        .collect::<Vec<_>>()
                }
                None => {
                    agenthd::store::plan_for(&scoped, &state, &bound).map_err(|e| e.to_string())?
                }
            };
            let rows = items
                .into_iter()
                .map(|item| PlanRow {
                    destination: None,
                    destination_path: None,
                    reason: Some(item.reason()),
                    name: item.filename,
                    status: item.status.label().into(),
                    source_path: item.canonical_path.to_string_lossy().into_owned(),
                    target_path: item.target_path.to_string_lossy().into_owned(),
                    source_hash: item.canonical_hash,
                    target_hash: item.target_hash,
                    owned_hash: item.last_installed_hash,
                })
                .collect();
            ("sync_agents", Some(bound_name), None, rows)
        }
        OperationRequest::InstallSkills {
            destination,
            destination_path,
            skill,
        } => {
            let bound = resolve_skill_install_destination(
                &scoped,
                destination.as_deref(),
                destination_path.as_deref(),
            )?;
            let bound_name = bound.name.clone();
            let bound_path = bound.path.clone();
            let items = match skill {
                Some(name) => {
                    vec![
                        plan_skill_for_destination_skill(&scoped, &state, &bound, &name)
                            .map_err(|e| e.to_string())?,
                    ]
                }
                None => plan_skill_for_destination(&scoped, &state, &bound)
                    .map_err(|e| e.to_string())?,
            };
            let rows = items
                .into_iter()
                .map(|item| PlanRow {
                    destination: Some(bound_name.clone()),
                    destination_path: Some(bound_path.clone()),
                    name: item.name,
                    status: item.action.label().into(),
                    source_path: item.source_path.to_string_lossy().into_owned(),
                    target_path: item.target_path.to_string_lossy().into_owned(),
                    source_hash: item.source_tree_hash,
                    target_hash: item.target_tree_hash,
                    owned_hash: item.owned_tree_hash,
                    reason: None,
                })
                .collect();
            ("install_skills", Some(bound_name), Some(bound_path), rows)
        }
        _ => unreachable!("request validated before reading paths"),
    };
    Ok(OperationPlan {
        kind: kind.into(),
        destination,
        destination_path,
        checkout_path,
        rows,
    })
}

/// Compare one plain `.md` file that belongs to the current sync plan
/// of an exact registered destination. Read-only; only that agent's
/// rendered canonical source and destination target are read.
pub fn compose_sync_diff(
    paths: &Paths,
    destination: &str,
    destination_path: &str,
    filename: &str,
) -> Result<SyncDiffResponse, String> {
    let ready =
        match read_checkout(&paths.settings_file).map_err(|e| format!("read settings: {e}"))? {
            CheckoutStatus::Ready(path) => path,
            other => {
                return Err(format!(
                    "cannot compare: configured checkout is {} (configure a checkout first)",
                    checkout_status_label(&other)
                ))
            }
        };
    let checkout_path = ready.to_string_lossy().into_owned();
    let scoped = paths
        .clone()
        .with_settings(&Settings::new(checkout_path))
        .map_err(|e| format!("resolve configured checkout: {e}"))?;
    let state = agenthd::store::State::load(&scoped.state_file).map_err(|e| e.to_string())?;
    let destinations = load_destinations(&scoped).map_err(|e| e.to_string())?;
    let bound = destinations
        .into_iter()
        .find(|entry| entry.name == destination)
        .ok_or_else(|| {
            format!(
                "destination `{destination}` is not registered; configure it in Settings before comparing"
            )
        })?;
    if destination_path.trim().is_empty() || bound.path.as_str() != destination_path {
        return Err(format!(
            "destination `{destination}` path changed from `{destination_path}` to `{}`; refresh destinations before comparing",
            bound.path
        ));
    }
    let comparison = agenthd::store::compare_for_destination(&scoped, &state, &bound, filename)
        .map_err(|e| e.to_string())?;
    Ok(SyncDiffResponse {
        destination: bound.name,
        destination_path: bound.path,
        filename: comparison.filename,
        status: comparison.status.label().into(),
        source_hash: comparison.source_hash,
        target_hash: comparison.target_hash,
        source_text: comparison.source_text,
        target_text: comparison.target_text,
        diff: comparison.diff,
    })
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn operation_plan(request: OperationRequest) -> Result<OperationPlan, String> {
    // Unsupported requests must not resolve the host environment at all.
    require_plan_request(&request)?;
    let paths = Paths::from_env().map_err(|e| e.to_string())?;
    compose_operation_plan(&paths, request)
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn sync_diff(
    destination: String,
    destination_path: String,
    filename: String,
) -> Result<SyncDiffResponse, String> {
    let paths = Paths::from_env().map_err(|e| e.to_string())?;
    compose_sync_diff(&paths, &destination, &destination_path, &filename)
}

/// Wire-friendly status returned to the frontend for the
/// configured checkout. Mirrors the `CheckoutStatus` cases the
/// TUI's `read_checkout` produces, plus an explicit `Error`
/// arm so the frontend never sees a thrown exception.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SettingsStatus {
    Empty,
    Ready { checkout_path: String },
    Stale { banner: String, raw_path: String },
    Error { message: String },
}

/// Wire-friendly projection of one agent. Intentionally
/// narrower than `agenthd::agent::Agent`: we do NOT expose
/// `prompt` or `permissions`, only metadata the frontend
/// needs for a read-only list view.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct AgentSummary {
    pub name: String,
    pub mode: String,
    /// Canonical model selector, including any `#variant` suffix.
    pub model: Option<String>,
    /// Canonical ordered fallback selectors (variants preserved).
    pub fallback_models: Vec<String>,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct AgentsList {
    pub agents: Vec<AgentSummary>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DestinationView {
    pub name: String,
    pub path: String,
    pub directory_state: DirectoryState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validation_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SkillDestinationView {
    pub name: String,
    pub path: String,
    pub directory_state: DirectoryState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validation_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SettingsResponse {
    pub settings_file: String,
    pub status: SettingsStatus,
    #[serde(default)]
    pub destinations: Vec<DestinationView>,
    #[serde(default)]
    pub skill_destinations: Vec<SkillDestinationView>,
    #[serde(default)]
    pub checkout_directory: Option<DirectoryState>,
    #[serde(default)]
    pub suggestions: Vec<DestinationSuggestion>,
}

fn destination_views(paths: &Paths, destinations: &[Destination]) -> Vec<DestinationView> {
    destinations
        .iter()
        .map(|destination| DestinationView {
            name: destination.name.clone(),
            path: destination.path.clone(),
            directory_state: directory_state(&destination.path_buf()),
            validation_error: validate_destination(paths, destination)
                .err()
                .map(|error| error.to_string()),
        })
        .collect()
}

fn skill_destination_views(
    paths: &Paths,
    destinations: &[SkillDestination],
) -> Vec<SkillDestinationView> {
    let individual_errors: Vec<Option<String>> = destinations
        .iter()
        .map(|destination| {
            validate_skill_destination_with_agents(paths, destination)
                .err()
                .map(|error| error.to_string())
        })
        .collect();
    let list_error = if individual_errors.iter().all(Option::is_none) {
        load_skill_destinations(paths)
            .err()
            .map(|error| error.to_string())
    } else {
        None
    };
    destinations
        .iter()
        .zip(individual_errors)
        .map(|(destination, individual_error)| SkillDestinationView {
            name: destination.name.clone(),
            path: destination.path.clone(),
            directory_state: directory_state(&destination.path_buf()),
            validation_error: individual_error.or_else(|| list_error.clone()),
        })
        .collect()
}

fn suggestion_already_registered(
    destination: &DestinationSuggestion,
    registered: &[Destination],
) -> bool {
    let suggestion_key = Destination::new("", &destination.path).normalized_path();
    registered
        .iter()
        .any(|current| current.normalized_path() == suggestion_key)
}

/// Composition helper: classify the configured checkout
/// using the lib's `read_checkout`. No I/O outside the
/// `paths.settings_file` the caller already holds. Returns a
/// wire-friendly `SettingsResponse` directly — the command
/// just forwards it.
pub fn compose_settings_status(paths: &Paths) -> SettingsResponse {
    compose_settings_status_with_codex_home(paths, None)
}

/// Same read-only Settings projection with an explicit optional
/// `CODEX_HOME` override so commands can honor the environment without
/// making the isolated composition helper depend on process env.
pub fn compose_settings_status_with_codex_home(
    paths: &Paths,
    codex_home: Option<&std::path::Path>,
) -> SettingsResponse {
    compose_settings_status_with_environment(paths, codex_home, None)
}

/// Same projection with explicit optional `CODEX_HOME` and `PATH`
/// inputs used only for read-only local installation suggestions.
pub fn compose_settings_status_with_environment(
    paths: &Paths,
    codex_home: Option<&std::path::Path>,
    path_env: Option<&str>,
) -> SettingsResponse {
    let settings_file = paths.settings_file.to_string_lossy().into_owned();
    let status = match read_checkout(&paths.settings_file) {
        Ok(CheckoutStatus::Empty) => SettingsStatus::Empty,
        Ok(CheckoutStatus::Ready(path)) => SettingsStatus::Ready {
            checkout_path: path.to_string_lossy().into_owned(),
        },
        Ok(CheckoutStatus::Stale { raw, banner }) => SettingsStatus::Stale {
            banner,
            raw_path: raw.to_string_lossy().into_owned(),
        },
        Err(e) => SettingsStatus::Error {
            message: format!("read settings: {e}"),
        },
    };
    let checkout_directory = match &status {
        SettingsStatus::Ready { checkout_path } => {
            Some(directory_state(std::path::Path::new(checkout_path)))
        }
        SettingsStatus::Stale { raw_path, .. } => {
            Some(directory_state(std::path::Path::new(raw_path)))
        }
        SettingsStatus::Empty | SettingsStatus::Error { .. } => None,
    };
    let mut validation_paths = paths.clone();
    let mut raw_skill_destinations = Vec::new();
    let raw_destinations = match &status {
        SettingsStatus::Ready { checkout_path } => {
            let scoped_settings = Settings::new(checkout_path.clone());
            match paths.clone().with_settings(&scoped_settings) {
                Ok(scoped) => {
                    // Raw settings records: invalid entries stay visible
                    // in Settings so the user can repair or remove them
                    // without relaxing operational validation.
                    let records = load_destination_records(&scoped).unwrap_or_default();
                    raw_skill_destinations =
                        load_skill_destination_records(&scoped).unwrap_or_default();
                    validation_paths = scoped;
                    records
                }
                Err(_) => Vec::new(),
            }
        }
        _ => Vec::new(),
    };
    let suggestions = detect_destination_suggestions(paths, codex_home, path_env)
        .into_iter()
        .filter(|suggestion| !suggestion_already_registered(suggestion, &raw_destinations))
        .collect();
    SettingsResponse {
        settings_file,
        status,
        destinations: destination_views(&validation_paths, &raw_destinations),
        skill_destinations: skill_destination_views(&validation_paths, &raw_skill_destinations),
        checkout_directory,
        suggestions,
    }
}

/// Composition helper: classify the configured checkout
/// and, if `Ready`, enumerate the agents directory and project
/// each `Agent` to `AgentSummary`. No I/O outside `paths`. The
/// caller passes a `Paths` whose `canonical_dir` may be either
/// the agenthd default (pre-`with_settings`) or already
/// re-pointed at the configured checkout.
pub fn compose_agents_list(paths: &Paths) -> AgentsList {
    match read_checkout(&paths.settings_file) {
        Ok(CheckoutStatus::Ready(_)) => {}
        Ok(CheckoutStatus::Empty) => {
            return AgentsList {
                agents: vec![],
                error: Some(
                    "no checkout configured yet (settings.json is empty); \
                     configure one in the agenthd TUI to see agents here"
                        .to_string(),
                ),
            };
        }
        Ok(CheckoutStatus::Stale { banner, .. }) => {
            return AgentsList {
                agents: vec![],
                error: Some(format!(
                    "configured checkout is unusable: {banner}; \
                     repair it in the agenthd TUI"
                )),
            };
        }
        Err(e) => {
            return AgentsList {
                agents: vec![],
                error: Some(format!("read settings: {e}")),
            };
        }
    }

    let loaded_settings = match load_settings(&paths.settings_file) {
        Ok(Some(settings)) => settings,
        Ok(None) => {
            return AgentsList {
                agents: vec![],
                error: Some(
                    "no checkout configured yet (settings.json is empty); \
                     configure one in the agenthd TUI to see agents here"
                        .to_string(),
                ),
            };
        }
        Err(e) => {
            return AgentsList {
                agents: vec![],
                error: Some(format!("read settings: {e}")),
            };
        }
    };
    let paths = match paths.clone().with_settings(&loaded_settings) {
        Ok(p) => p,
        Err(e) => {
            return AgentsList {
                agents: vec![],
                error: Some(format!("apply settings: {e}")),
            };
        }
    };

    let canonical = match list_canonical_agents(&paths) {
        Ok(agents) => agents,
        Err(e) => {
            return AgentsList {
                agents: vec![],
                error: Some(e.to_string()),
            };
        }
    };
    AgentsList {
        agents: canonical.into_iter().map(|agent| project_agent(&agent)).collect(),
        error: None,
    }
}

/// Composition helper for the mutating path: delegates to the
/// lib's `workflows::apply_checkout` (which writes
/// `settings.json` and re-points `paths.canonical_dir` on full
/// success). Clones `paths` so a failure leaves the caller's
/// `Paths` untouched — the lib's `apply_checkout` already
/// preserves the original `paths` on failure, but cloning here
/// matches the read-only helpers' signature and lets the
/// command stay a one-liner. On success returns the trimmed
/// absolute path the workflow just persisted; on failure
/// returns the exact `ApplyError::message()` text the TUI
/// already renders (no prefix munging, no copy of the
/// validation cases — the lib is the single source of truth).
pub fn compose_apply_checkout(paths: &Paths, input: &str) -> Result<String, String> {
    let mut scratch = paths.clone();
    match apply_checkout_workflow(&mut scratch, input) {
        Ok(path) => Ok(path.to_string_lossy().into_owned()),
        Err(err) => Err(err.message()),
    }
}

/// List configured named destinations for the ready checkout,
/// including invalid persisted records so Settings can show and
/// repair them. Operational readers keep using validated loading.
pub fn compose_list_destinations(paths: &Paths) -> Result<Vec<DestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    let destinations = load_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(destination_views(&scoped, &destinations))
}

/// Register a destination by arbitrary name + absolute directory. This
/// writes settings metadata only; it never creates/deletes destination
/// files or ownership history.
pub fn compose_add_destination(
    paths: &Paths,
    name: &str,
    destination_path: &str,
) -> Result<Vec<DestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    register_destination_in_store(
        &scoped,
        Destination::new(name.to_string(), destination_path.to_string()),
    )
    .map_err(|e| e.to_string())?;
    let destinations = load_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(destination_views(&scoped, &destinations))
}

/// Edit an existing destination in place. Files and per-directory
/// ownership history are never moved, deleted, or transferred.
pub fn compose_update_destination(
    paths: &Paths,
    original_name: &str,
    original_path: &str,
    name: &str,
    destination_path: &str,
) -> Result<Vec<DestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    update_destination_in_store(
        &scoped,
        &Destination::new(original_name.to_string(), original_path.to_string()),
        Destination::new(name.to_string(), destination_path.to_string()),
    )
    .map_err(|e| e.to_string())?;
    let destinations = load_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(destination_views(&scoped, &destinations))
}

/// Unregister the destination matching both original name and path.
/// Files and ownership history are intentionally preserved; only
/// settings metadata changes, and the resulting list is validated.
pub fn compose_remove_destination(
    paths: &Paths,
    name: &str,
    original_path: &str,
) -> Result<Vec<DestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    unregister_destination_if_matches_in_store(
        &scoped,
        &Destination::new(name.to_string(), original_path.to_string()),
    )
    .map_err(|e| e.to_string())?;
    let destinations = load_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(destination_views(&scoped, &destinations))
}

/// List configured skills destinations for the ready checkout, including
/// invalid persisted records so Settings can show and repair them. A
/// missing field or settings file is reported as an empty list; there is
/// no implicit default.
pub fn compose_list_skill_destinations(paths: &Paths) -> Result<Vec<SkillDestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    let destinations = load_skill_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(skill_destination_views(&scoped, &destinations))
}

/// Register a skills destination by arbitrary name + absolute directory.
/// This writes settings metadata only; it never creates/deletes target
/// directories, files, or ownership history.
pub fn compose_add_skill_destination(
    paths: &Paths,
    name: &str,
    destination_path: &str,
) -> Result<Vec<SkillDestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    register_skill_destination_in_store(
        &scoped,
        SkillDestination::new(name.to_string(), destination_path.to_string()),
    )
    .map_err(|e| e.to_string())?;
    let destinations = load_skill_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(skill_destination_views(&scoped, &destinations))
}

/// Edit an existing skills destination in place. Files and per-directory
/// ownership history are never moved, deleted, or transferred.
pub fn compose_update_skill_destination(
    paths: &Paths,
    original_name: &str,
    original_path: &str,
    name: &str,
    destination_path: &str,
) -> Result<Vec<SkillDestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    update_skill_destination_in_store(
        &scoped,
        &SkillDestination::new(original_name.to_string(), original_path.to_string()),
        SkillDestination::new(name.to_string(), destination_path.to_string()),
    )
    .map_err(|e| e.to_string())?;
    let destinations = load_skill_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(skill_destination_views(&scoped, &destinations))
}

/// Unregister the skills destination matching both original name and
/// exact persisted path. Files and ownership history are preserved; only
/// settings metadata changes, and removing the last destination persists
/// an explicit empty list so no implicit destination is revived.
pub fn compose_remove_skill_destination(
    paths: &Paths,
    name: &str,
    original_path: &str,
) -> Result<Vec<SkillDestinationView>, String> {
    let scoped = ready_scoped_paths(paths)?;
    unregister_skill_destination_if_matches_in_store(
        &scoped,
        &SkillDestination::new(name.to_string(), original_path.to_string()),
    )
    .map_err(|e| e.to_string())?;
    let destinations = load_skill_destination_records(&scoped).map_err(|e| e.to_string())?;
    Ok(skill_destination_views(&scoped, &destinations))
}

/// Native folder dialog implementation used by the shared
/// `pick_directory` contract below. Linux desktop only for now; the
/// project ships on Linux, and the frontend keeps manual path entry
/// as the fallback whenever no native dialog is available.
const PICK_DIRECTORY_TITLE: &str = "Select destination folder";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NativeDirectoryDialog {
    KDialog,
    Zenity,
}

impl NativeDirectoryDialog {
    fn executable(self) -> &'static str {
        match self {
            Self::KDialog => "kdialog",
            Self::Zenity => "zenity",
        }
    }

    fn args(self, start_dir: Option<&str>) -> Vec<String> {
        match self {
            Self::KDialog => {
                let mut args = vec![
                    "--title".to_string(),
                    PICK_DIRECTORY_TITLE.to_string(),
                    "--getexistingdirectory".to_string(),
                ];
                if let Some(start_dir) = start_dir {
                    args.push(start_dir.to_string());
                }
                args
            }
            Self::Zenity => {
                let mut args = vec![
                    "--file-selection".to_string(),
                    "--directory".to_string(),
                    "--title".to_string(),
                    PICK_DIRECTORY_TITLE.to_string(),
                ];
                if let Some(start_dir) = start_dir {
                    let prefix = if start_dir.ends_with('/') {
                        start_dir.to_string()
                    } else {
                        format!("{start_dir}/")
                    };
                    args.push(format!("--filename={prefix}"));
                }
                args
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DialogOutput {
    code: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum DialogLaunchError {
    NotFound,
    Failed(String),
}

fn dialog_candidates(desktop: Option<&str>) -> [NativeDirectoryDialog; 2] {
    let kde = desktop
        .map(|value| value.to_ascii_lowercase().contains("kde"))
        .unwrap_or(false);
    if kde {
        [
            NativeDirectoryDialog::KDialog,
            NativeDirectoryDialog::Zenity,
        ]
    } else {
        [
            NativeDirectoryDialog::Zenity,
            NativeDirectoryDialog::KDialog,
        ]
    }
}

fn picker_start_dir(start_dir: Option<&str>, home: Option<&str>) -> Option<String> {
    let usable = |value: &str| {
        let path = std::path::Path::new(value);
        path.is_absolute() && path.is_dir()
    };
    start_dir
        .map(str::trim)
        .filter(|value| !value.is_empty() && usable(value))
        .or_else(|| {
            home.map(str::trim)
                .filter(|value| !value.is_empty() && usable(value))
        })
        .map(ToOwned::to_owned)
}

/// Strip only the single line delimiter the native dialog appends to its
/// stdout. Any newline that is part of the selected directory name stays
/// intact.
fn strip_dialog_delimiter(output: &str) -> &str {
    if let Some(stripped) = output.strip_suffix("\r\n") {
        stripped
    } else if let Some(stripped) = output.strip_suffix('\n') {
        stripped
    } else {
        output
    }
}

fn normalize_picked_directory(output: &str) -> Result<String, String> {
    let selected = strip_dialog_delimiter(output);
    if selected.is_empty() {
        return Err("native directory picker returned an empty path".to_string());
    }
    let path = std::path::Path::new(selected);
    if !path.is_absolute() {
        return Err(format!(
            "native directory picker returned a non-absolute path: `{selected}`"
        ));
    }
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|e| format!("cannot use selected directory `{selected}`: {e}"))?;
    if metadata.file_type().is_symlink() {
        return Err(format!(
            "selected directory `{selected}` is a symlink; choose the real directory"
        ));
    }
    if !metadata.is_dir() {
        return Err(format!("selected path `{selected}` is not a directory"));
    }
    Ok(selected.to_string())
}

fn interpret_dialog_output(
    dialog: NativeDirectoryDialog,
    output: DialogOutput,
) -> Result<Option<String>, String> {
    let stdout = String::from_utf8(output.stdout)
        .map_err(|e| format!("{} produced invalid UTF-8 output: {e}", dialog.executable()))?;
    let stderr = String::from_utf8(output.stderr).map_err(|e| {
        format!(
            "{} produced invalid UTF-8 error output: {e}",
            dialog.executable()
        )
    })?;
    if output.code == Some(0) {
        return normalize_picked_directory(&stdout).map(Some);
    }
    let stderr = stderr.trim();
    if !stderr.is_empty() {
        return Err(format!("{} failed: {stderr}", dialog.executable()));
    }
    if output.code == Some(1) {
        return Ok(None);
    }
    match output.code {
        Some(code) => Err(format!("{} exited with status {code}", dialog.executable())),
        None => Err(format!(
            "{} was terminated before returning a folder",
            dialog.executable()
        )),
    }
}

fn run_native_dialog(
    dialog: NativeDirectoryDialog,
    start_dir: Option<&str>,
) -> Result<DialogOutput, DialogLaunchError> {
    let output = std::process::Command::new(dialog.executable())
        .args(dialog.args(start_dir))
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                DialogLaunchError::NotFound
            } else {
                DialogLaunchError::Failed(e.to_string())
            }
        })?;
    Ok(DialogOutput {
        code: output.status.code(),
        stdout: output.stdout,
        stderr: output.stderr,
    })
}

fn pick_directory_with(
    start_dir: Option<&str>,
    display: Option<&str>,
    wayland_display: Option<&str>,
    desktop: Option<&str>,
    home: Option<&str>,
    run: &mut dyn FnMut(
        NativeDirectoryDialog,
        Option<&str>,
    ) -> Result<DialogOutput, DialogLaunchError>,
) -> Result<Option<String>, String> {
    let has_display = !display.map(str::trim).unwrap_or("").is_empty()
        || !wayland_display.map(str::trim).unwrap_or("").is_empty();
    if !has_display {
        return Err("native directory picker unavailable: no graphical display \
             (DISPLAY or WAYLAND_DISPLAY is not set); enter the path manually"
            .to_string());
    }
    let start = picker_start_dir(start_dir, home);
    for dialog in dialog_candidates(desktop) {
        match run(dialog, start.as_deref()) {
            Ok(output) => return interpret_dialog_output(dialog, output),
            Err(DialogLaunchError::NotFound) => continue,
            Err(DialogLaunchError::Failed(message)) => {
                return Err(format!(
                    "could not launch {}: {message}",
                    dialog.executable()
                ))
            }
        }
    }
    Err(
        "native directory picker unavailable: install zenity or kdialog, \
         or enter the path manually"
            .to_string(),
    )
}

/// Shared native single-folder picker used by both the Tauri command
/// and the protected local web transport. Returns `Ok(Some(path))`
/// with an absolute existing (non-symlink) directory, `Ok(None)` when
/// the user cancels, and an explicit error when no native dialog can
/// run (headless server or missing zenity/kdialog). The caller sees
/// the same result; nothing is saved. This function blocks while the
/// dialog is open, so async callers MUST run it on a blocking worker.
pub fn pick_directory(start_dir: Option<&str>) -> Result<Option<String>, String> {
    if !cfg!(target_os = "linux") {
        return Err(
            "native directory picker is only supported on Linux; enter the path manually"
                .to_string(),
        );
    }
    let display = std::env::var("DISPLAY").ok();
    let wayland_display = std::env::var("WAYLAND_DISPLAY").ok();
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").ok();
    let home = std::env::var("HOME").ok();
    pick_directory_with(
        start_dir,
        display.as_deref(),
        wayland_display.as_deref(),
        desktop.as_deref(),
        home.as_deref(),
        &mut |dialog, start| run_native_dialog(dialog, start),
    )
}

/// Resolve the persisted Ready checkout into a scoped `Paths` whose
/// `canonical_dir` points at that checkout's `agents/`. Destination
/// commands never trust the raw `Paths::from_env()` canonical default.
fn ready_scoped_paths(paths: &Paths) -> Result<Paths, String> {
    let ready_path =
        match read_checkout(&paths.settings_file).map_err(|e| format!("read settings: {e}"))? {
            CheckoutStatus::Ready(path) => path,
            other => {
                return Err(format!(
                    "configured checkout is {} (configure a checkout first)",
                    checkout_status_label(&other)
                ));
            }
        };
    let settings = agenthd::store::Settings::new(ready_path.to_string_lossy().into_owned());
    paths
        .clone()
        .with_settings(&settings)
        .map_err(|e| format!("resolve configured checkout: {e}"))
}

/// Editor envelope: the data the GUI editor must round-trip on
/// every save. Bundling the open-time context with the edited
/// material keeps the frontend stateless — the GUI never has
/// to remember `prior_hash` across pages, only include it in
/// the next save. Every field on this struct has a meaning:
///
/// - `checkout_path` is the absolute configured checkout that
///   was `Ready` when the editor opened. `compose_save_agent_edit`
///   re-reads `settings.json` and refuses any save that targets
///   a different checkout (or a checkout that no longer
///   validates); without that check, a draft the user started
///   against checkout A could be saved into checkout B if the
///   user swapped configurations in another tab.
/// - `original_name` is the agent's name when the editor opened,
///   even when the draft is renamed. New agents have both
///   `original_name` and `prior_hash` set to None (JSON null).
/// - `prior_hash` is the lowercase hex SHA-256 of the canonical
///   bytes the parser consumed when the editor opened. The
///   lib's `save_canonical` re-hashes the file on save and
///   refuses to write if the live hash differs — the editor
///   just hands that captured hash through, so the same
///   "changed on disk" error the TUI surfaces reaches the
///   GUI verbatim.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentEditContext {
    pub checkout_path: String,
    pub original_name: Option<String>,
    pub prior_hash: Option<String>,
    /// Retired profile selection accepted on input only so obsolete clients
    /// that still carry a custom profile context can be rejected before any
    /// write. New responses omit both retired fields; neither affects
    /// behavior.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    /// Retired profile revision for the same obsolete-client rejection guard.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_revision: String,
}

/// Editor DTO: every editable field of an `agenthd::agent::Agent`.
/// Carries `prompt` and `permissions` (unlike the read-only
/// `AgentSummary`), since the editor needs both to render and
/// to write back. Mirrors the `Agent` shape one-for-one so the
/// frontend never has to translate between wire types and
/// canonical types.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentEditDto {
    pub name: String,
    pub description: String,
    pub mode: String,
    pub model: Option<String>,
    /// Ordered fallback selectors for the same model selector grammar as
    /// `model` (including the optional `#variant` suffix). Empty means the
    /// canonical field is omitted. Duplicates and a fallback equal to
    /// `model` are preserved.
    ///
    /// On deserialization `None` means the payload omitted the field
    /// (legacy client) and must inherit the on-disk list; `Some([])` is an
    /// explicit clear. Responses always project `Some(...)`, so the wire
    /// value is always a JSON array.
    #[serde(default)]
    pub fallback_models: Option<Vec<String>>,
    pub prompt: String,
    /// String-keyed permissions map. Unknown keys are preserved
    /// verbatim on round-trip; the lib rejects unknown keys at
    /// `save_canonical` time, so the editor stays defensible
    /// without a parallel vocabulary list.
    pub permissions: std::collections::BTreeMap<String, String>,
}

/// Open an existing canonical agent for the GUI editor. Reuses
/// `agenthd::store::load_agent_for_edit` so the parser, the
/// fail-closed canonical-source gate, the symlink rejection,
/// and the single-read / single-hash contract are identical
/// to what the lib tests already pin. Wraps the lib result in
/// the editor DTO + context pair the GUI round-trips.
///
/// **P1 runtime guard:** the `paths` argument arrives from
/// the command's `Paths::from_env()` (or a test's
/// `Paths::resolve(...)`) with `canonical_dir` pointing at
/// the historical default `<agenthd_root>/agents`. The
/// helper MUST NOT use that default to look up the agent —
/// if it did, an editor open against a configured checkout
/// would silently read from the agenthd-root agents (or
/// fail with the wrong error) and could later write back
/// there. The same fix the `compose_agents_list` helper
/// already uses is applied here: resolve `Ready` once,
/// derive a scoped `Paths::clone().with_settings(...)`, and
/// use that scoped value for the canonical read. The
/// context's `checkout_path` is the wire guard the save
/// side re-checks; it never drives a directory.
///
/// On success: returns the editable fields the editor renders
/// AND the `AgentEditContext` (open-time `checkout_path`,
/// `original_name`, `prior_hash`) the GUI must include on the
/// subsequent save. The error arm surfaces the lib's `anyhow`
/// text verbatim — the same string the TUI's editor produces
/// in the same conditions.
pub fn compose_load_agent_for_edit(
    paths: &Paths,
    name: &str,
) -> Result<(AgentEditDto, AgentEditContext), String> {
    // Resolve `Ready` from the persisted settings file. We
    // resolve from `paths.settings_file` directly (the same
    // call `compose_apply_checkout` ultimately persists
    // through) rather than going through
    // `workflows::list_canonical_agents`, because that
    // workflow would silently fall back to a never-
    // reconfigured `paths.canonical_dir` when `settings.json`
    // is empty. The editor MUST have a checkout the user
    // picked; opening an empty settings is an error here,
    // not a phantom read into the local default.
    let ready_path = match read_checkout(&paths.settings_file) {
        Ok(CheckoutStatus::Ready(path)) => path,
        Ok(other) => {
            return Err(format!(
                "cannot open editor: configured checkout is {} (configure a checkout first)",
                checkout_status_label(&other)
            ));
        }
        Err(err) => return Err(format!("read settings: {err}")),
    };

    // Derive a scoped `Paths` whose `canonical_dir` points at
    // the configured checkout's `agents/`. Every canonical
    // operation in this helper (and its save counterpart) is
    // run against this scoped value; the input `paths`
    // `canonical_dir` is intentionally left untouched so a
    // caller holding the original `Paths` still observes its
    // original canonical-dir value.
    let settings = agenthd::store::Settings::new(ready_path.to_string_lossy().into_owned());
    let scoped = paths
        .clone()
        .with_settings(&settings)
        .map_err(|e| format!("resolve configured checkout: {e}"))?;

    let (canonical_agent, prior_hash) =
        agenthd::store::load_agent_for_edit(&scoped, name).map_err(|e| e.to_string())?;

    let context = AgentEditContext {
        checkout_path: ready_path.to_string_lossy().into_owned(),
        original_name: Some(canonical_agent.name.clone()),
        prior_hash: Some(prior_hash),
        profile_id: String::new(),
        profile_revision: String::new(),
    };
    let dto = project_agent_to_dto(canonical_agent);
    Ok((dto, context))
}

/// Short, single-word labels for `CheckoutStatus` non-Ready arms.
/// Kept local to this helper so the wire message does not embed
/// the full `SettingsStatus` discriminator shape the
/// `settings_status` command returns.
fn checkout_status_label(status: &CheckoutStatus) -> &'static str {
    match status {
        CheckoutStatus::Empty => "empty",
        CheckoutStatus::Stale { .. } => "stale",
        CheckoutStatus::Ready(_) => "ready",
    }
}

/// Save a new or edited canonical agent. The frontend sends the
/// `AgentEditContext` it received on `load_agent_for_edit`
/// (verbatim) plus the edited `AgentEditDto`. The helper
/// re-reads `settings.json`, refuses any drift, refuses a
/// missing canonical file (this slice does NOT allow edit
/// to silently become a create), and delegates to
/// `workflows::save_agent` so the TUI's stale-write error
/// reaches the GUI verbatim.
///
/// **P1 runtime guard:** mirrors the fix in
/// `compose_load_agent_for_edit`. The `paths` argument's
/// `canonical_dir` is the historical default
/// `<agenthd_root>/agents`; the helper resolves `Ready`
/// itself, derives a scoped `Paths::clone().with_settings(...)`,
/// and uses that scoped value for the canonical-exists
/// check AND for `workflows::save_agent`. The input
/// `paths` is never used to compute a write target. The
/// context `checkout_path` is a wire guard only (refused
/// if it does not match the persisted Ready path), never
/// a directory driver — the scoped `Paths` owns that.
///
/// Rename validates material, source hash, and destination collision
/// before writing; later failures roll back without losing the original
/// file. On success: returns the saved `name`. On failure: returns the
/// lib's error text verbatim. The GUI preserves its draft + context on
/// failure (the frontend owns that policy); this helper does not retry,
/// refresh, or mutate state on either branch.
pub fn compose_save_agent_edit(
    paths: &Paths,
    context: AgentEditContext,
    mut agent_edit: AgentEditDto,
) -> Result<String, String> {
    let scoped = scoped_edit_paths(paths, &context)?;
    if let Some(name) = &context.original_name {
        let canonical_path = agenthd::agent::canonical_path(&scoped.canonical_dir, name)
            .map_err(|e| e.to_string())?;
        if !canonical_path.exists() {
            return Err(format!(
                "refusing to save: `{}` no longer exists on disk; re-open the editor after confirming the canonical source",
                canonical_path.display()
            ));
        }
    }
    let fallback_models =
        resolve_fallback_models(&scoped, &context, agent_edit.fallback_models.take())?;
    validate_fallback_models(&fallback_models)?;
    let material = dto_into_agent(agent_edit, fallback_models)?;
    save_agent(&scoped, context.original_name, context.prior_hash, material)
        .map_err(|e| e.to_string())
}

/// Validate the resolved fallback list before `save_agent` validates and
/// renames the source file. The workflow's remaining validation still runs
/// afterwards; this rejects an invalid fallback before any write.
fn validate_fallback_models(fallback_models: &[String]) -> Result<(), String> {
    for selector in fallback_models {
        agenthd::agent::Agent::validate_fallback_model(selector).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Resolve the fallback list for a save. An omitted field (`None`) from a
/// legacy payload inherits the current on-disk list for an existing agent
/// (a new agent has nothing to inherit). The read is bound to the editor's
/// `prior_hash`: a file that changed before this read must not contribute
/// its fallback list. The later `save_agent` call re-enforces the same
/// stale-write guard for the write itself.
fn resolve_fallback_models(
    scoped: &Paths,
    context: &AgentEditContext,
    fallback_models: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    match fallback_models {
        Some(models) => Ok(models),
        None => match &context.original_name {
            Some(name) => {
                let (existing, current_hash) =
                    agenthd::store::load_agent_for_edit(scoped, name).map_err(|e| e.to_string())?;
                if Some(current_hash.as_str()) != context.prior_hash.as_deref() {
                    let source_path = agenthd::agent::canonical_path(&scoped.canonical_dir, name)
                        .map_err(|e| e.to_string())?;
                    return Err(format!(
                        "`{}` changed on disk since this edit started; reload to pick up the latest version",
                        source_path.display()
                    ));
                }
                Ok(existing.fallback_models)
            }
            None => Ok(Vec::new()),
        },
    }
}

/// Reject obsolete profile-scoped edit contexts before any write. Agent
/// profiles are retired, so the only accepted legacy context is the old
/// Default profile (id and revision `default`); a custom profile id or
/// foreign revision would risk copying profile-resolved values into the
/// canonical base and is refused. Omitted fields remain accepted for
/// clients that predate profiles entirely.
fn validate_retired_profile_context(context: &AgentEditContext) -> Result<(), String> {
    let profile_id = context.profile_id.trim();
    let profile_revision = context.profile_revision.trim();
    if profile_id.is_empty() && profile_revision.is_empty() {
        return Ok(());
    }
    if profile_id.is_empty() || profile_revision.is_empty() {
        return Err(
            "edit context is incomplete (checkout_path is required; original_name and prior_hash must both be null or nonempty; profile_id and profile_revision must both be present or omitted by a legacy client)"
                .to_string(),
        );
    }
    if profile_id != "default" {
        return Err(format!(
            "refusing to save: agent profiles are retired; custom profile context `{profile_id}` cannot write into the canonical base; reload the editor"
        ));
    }
    if profile_revision != "default" {
        return Err(format!(
            "refusing to save: stale profile revision for `{profile_id}`; agent profiles are retired; reload the editor"
        ));
    }
    Ok(())
}

/// Resolve the persisted checkout, never a directory supplied by the editor.
fn scoped_edit_paths(paths: &Paths, context: &AgentEditContext) -> Result<Paths, String> {
    // Empty-context check: the frontend should never call save
    // without a context, but a defensive check here keeps a
    // buggy frontend from sneaking past the ready-checkout
    // gate below. The literal text matches the canonical
    // "must not be empty" messages the lib already produces
    // for the editor's other fields.
    if context.checkout_path.trim().is_empty()
        || !matches!(
            (&context.original_name, &context.prior_hash),
            (None, None) | (Some(_), Some(_))
        )
        || context
            .original_name
            .as_ref()
            .is_some_and(|s| s.trim().is_empty())
        || context
            .prior_hash
            .as_ref()
            .is_some_and(|s| s.trim().is_empty())
        || (context.profile_id.trim().is_empty() != context.profile_revision.trim().is_empty())
    {
        return Err(
            "edit context is incomplete (checkout_path is required; original_name and prior_hash must both be null or nonempty; profile_id and profile_revision must both be present or omitted by a legacy client)"
                .to_string(),
        );
    }
    validate_retired_profile_context(context)?;

    // Re-read the persisted checkout. The save MUST target the
    // same checkout the editor opened against — otherwise a
    // concurrent `apply_checkout` in another tab could land a
    // draft into a checkout the user no longer means to edit,
    // producing an agent with a name that already exists in
    // the other repo (the homonymous-agent-in-another-repo
    // scenario the spike is closing off in this block). The
    // `Ready` path we resolve here is what we then scope our
    // own canonical operations against; it is the directory
    // authority, not the input `paths` `canonical_dir` and
    // not the `context.checkout_path`.
    let ready_path = match read_checkout(&paths.settings_file)
        .map_err(|e| format!("read settings: {e}"))?
    {
        CheckoutStatus::Ready(path) => path,
        other => {
            return Err(format!(
                "refusing to save: configured checkout is {}; open the editor again after fixing settings",
                checkout_status_label(&other)
            ));
        }
    };
    let current_checkout = ready_path.to_string_lossy().into_owned();
    // Compare lexically so a trailing separator is equivalent without
    // canonicalizing symlinks or accepting another checkout.
    if std::path::Path::new(&current_checkout)
        != std::path::Path::new(&context.checkout_path)
    {
        return Err(format!(
            "refusing to save: configured checkout changed from `{}` to `{}`; reload the editor",
            context.checkout_path, current_checkout
        ));
    }

    // Derive the scoped `Paths` whose `canonical_dir` points
    // at the configured checkout's `agents/`. Every canonical
    // operation below uses this value.
    let settings = agenthd::store::Settings::new(current_checkout.clone());
    paths
        .clone()
        .with_settings(&settings)
        .map_err(|e| format!("resolve configured checkout: {e}"))
}

/// New material comes from the root defaults; opening it writes nothing.
pub fn compose_load_new_agent_for_edit(
    paths: &Paths,
    name: &str,
) -> Result<(AgentEditDto, AgentEditContext), String> {
    let ready_path =
        match read_checkout(&paths.settings_file).map_err(|e| format!("read settings: {e}"))? {
            CheckoutStatus::Ready(path) => path,
            other => {
                return Err(format!(
                    "cannot open editor: configured checkout is {}",
                    checkout_status_label(&other)
                ))
            }
        };
    let context = AgentEditContext {
        checkout_path: ready_path.to_string_lossy().into_owned(),
        original_name: None,
        prior_hash: None,
        profile_id: String::new(),
        profile_revision: String::new(),
    };
    scoped_edit_paths(paths, &context)?;
    let agent = agenthd::agent::Agent::new_default(name.to_string()).map_err(|e| e.to_string())?;
    Ok((project_agent_to_dto(agent), context))
}

/// Delete only canonical material, after verifying the captured single-read hash.
pub fn compose_delete_agent_edit(paths: &Paths, context: AgentEditContext) -> Result<(), String> {
    let scoped = scoped_edit_paths(paths, &context)?;
    let name = context
        .original_name
        .as_deref()
        .ok_or("cannot delete an unsaved new agent")?;
    agenthd::agent::Agent::validate_name(name).map_err(|e| e.to_string())?;
    let canonical_path =
        agenthd::agent::canonical_path(&scoped.canonical_dir, name).map_err(|e| e.to_string())?;
    // symlink_metadata distinguishes a dangling symlink from an absent file.
    match std::fs::symlink_metadata(&canonical_path) {
        Ok(_) => {
            let (_, hash) =
                agenthd::store::load_agent_for_edit(&scoped, name).map_err(|e| e.to_string())?;
            if Some(hash.as_str()) != context.prior_hash.as_deref() {
                return Err(format!("`{}` changed on disk since this edit started; reload to pick up the latest version", canonical_path.display()));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    agenthd::store::delete_canonical(&scoped, name).map_err(|e| e.to_string())
}

/// `AgentEditDto` → `agenthd::agent::Agent`. Centralised so the
/// wire-shape → canonical-shape mapping is testable in
/// isolation (see `dto_round_trip_preserves_every_field`) and
/// so the helper stays readable. Returns `Result<_, String>`
/// directly so the helper does not need an extra
/// `anyhow`-style dependency in the spike's `Cargo.toml`.
fn dto_into_agent(
    dto: AgentEditDto,
    fallback_models: Vec<String>,
) -> Result<agenthd::agent::Agent, String> {
    use agenthd::agent::{Agent, Mode, PermissionAction};
    let mode = match dto.mode.as_str() {
        "subagent" => Mode::subagent,
        "primary" => Mode::primary,
        "all" => Mode::all,
        other => {
            return Err(format!(
                "invalid mode `{other}` (expected subagent, primary, or all)"
            ));
        }
    };
    let mut permissions = std::collections::BTreeMap::new();
    for (key, value) in dto.permissions {
        let action = match value.as_str() {
            "allow" => PermissionAction::Allow,
            "ask" => PermissionAction::Ask,
            "deny" => PermissionAction::Deny,
            other => {
                return Err(format!(
                    "invalid permission action `{other}` for `{key}` (expected allow, ask, or deny)"
                ));
            }
        };
        permissions.insert(key, action);
    }
    Ok(Agent {
        name: dto.name,
        description: dto.description,
        mode,
        model: dto.model,
        fallback_models,
        prompt: dto.prompt,
        permissions,
    })
}

/// `agenthd::agent::Agent` → `AgentEditDto`. Mirrors
/// `dto_into_agent`; round-trip is asserted by
/// `dto_round_trip_preserves_every_field`.
fn project_agent_to_dto(a: agenthd::agent::Agent) -> AgentEditDto {
    AgentEditDto {
        name: a.name,
        description: a.description,
        mode: a.mode.as_str().to_string(),
        model: a.model,
        fallback_models: Some(a.fallback_models),
        prompt: a.prompt,
        permissions: a
            .permissions
            .into_iter()
            .map(|(k, v)| (k, v.as_str().to_string()))
            .collect(),
    }
}

/// `Agent` → `AgentSummary`. Pulled out so the projection is
/// testable in isolation (see `projection_drops_prompt_and_
/// permissions`) and so the helper stays readable.
fn project_agent(a: &agenthd::agent::Agent) -> AgentSummary {
    AgentSummary {
        name: a.name.clone(),
        mode: match a.mode {
            AgentMode::subagent => "subagent",
            AgentMode::primary => "primary",
            AgentMode::all => "all",
        }
        .to_string(),
        model: a.model.clone(),
        fallback_models: a.fallback_models.clone(),
        description: a.description.clone(),
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn settings_status() -> SettingsResponse {
    let paths = match Paths::from_env() {
        Ok(p) => p,
        Err(e) => {
            return SettingsResponse {
                settings_file: String::new(),
                status: SettingsStatus::Error {
                    message: format!("resolve config paths: {e}"),
                },
                destinations: Vec::new(),
                skill_destinations: Vec::new(),
                checkout_directory: None,
                suggestions: Vec::new(),
            };
        }
    };
    let codex_home = std::env::var_os("CODEX_HOME").map(std::path::PathBuf::from);
    let path_env = std::env::var("PATH").ok();
    compose_settings_status_with_environment(&paths, codex_home.as_deref(), path_env.as_deref())
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn list_agents() -> AgentsList {
    match Paths::from_env() {
        Ok(paths) => compose_agents_list(&paths),
        Err(e) => AgentsList {
            agents: vec![],
            error: Some(format!("resolve config paths: {e}")),
        },
    }
}

/// Validate, persist, and re-point the configured checkout at
/// the path the frontend typed. The frontend passes the raw
/// buffer verbatim — trim, empty-rejection, absolute check,
/// `agents/` presence, symlink rejection, and the post-write
/// revalidation all live in `workflows::apply_checkout` so the
/// TUI and the GUI share the same visible contract. Returns
/// `Result<String, String>`: on `Ok` the `String` is the trimmed
/// absolute path the helper just persisted; on `Err` the
/// `String` is `ApplyError::message()` verbatim. Tauri serializes
/// the `Err` arm straight into the JS rejection payload, so the
/// frontend `catch` receives the literal text.
///
/// **D3 short-sync guard:** the command acquires the registry's
/// short reservation before calling `compose_apply_checkout`; a
/// long job in flight (or another short sync running) causes
/// `OperationError::Busy`. The reservation is held only for
/// the synchronous call. `Result<String, String>` is preserved
/// (Busy surfaces as `String` here so the frontend's `catch`
/// can render it without a schema break) — the
/// `OperationError::Busy` text is the lib-style message the
/// rest of the slice already renders.
#[cfg(feature = "desktop")]
#[tauri::command]
fn apply_checkout(
    checkout_path: String,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<String, String> {
    // **Env-read inside the guarded closure.** Pre-fix,
    // `Paths::from_env()` ran before the reservation was
    // acquired, so a slow / failing env read could block
    // the window's close decision and never released a
    // reservation (the busy guard ran but the env read
    // was outside it). Reading env INSIDE the closure
    // keeps the busy guard covering the full path, so a
    // `apply_checkout` that races with a long job is
    // surfaced as `OperationError::Busy` cleanly and the
    // close handler never sees a stale busy state.
    registry_guarded_short(state.inner(), checkout_path, |input| {
        let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
        compose_apply_checkout(&paths, &input)
    })
    .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn list_destinations() -> Result<Vec<DestinationView>, String> {
    let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
    compose_list_destinations(&paths)
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn add_destination(
    name: String,
    path: String,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<Vec<DestinationView>, String> {
    registry_guarded_short_result(state.inner(), (name, path), |(name, path)| {
        let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
        compose_add_destination(&paths, &name, &path)
    })
    .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn update_destination(
    original_name: String,
    original_path: String,
    name: String,
    path: String,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<Vec<DestinationView>, String> {
    registry_guarded_short_result(
        state.inner(),
        (original_name, original_path, name, path),
        |(original_name, original_path, name, path)| {
            let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
            compose_update_destination(&paths, &original_name, &original_path, &name, &path)
        },
    )
    .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn remove_destination(
    name: String,
    path: String,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<Vec<DestinationView>, String> {
    registry_guarded_short_result(state.inner(), (name, path), |(name, path)| {
        let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
        compose_remove_destination(&paths, &name, &path)
    })
    .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn list_skill_destinations() -> Result<Vec<SkillDestinationView>, String> {
    let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
    compose_list_skill_destinations(&paths)
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn add_skill_destination(
    name: String,
    path: String,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<Vec<SkillDestinationView>, String> {
    registry_guarded_short_result(state.inner(), (name, path), |(name, path)| {
        let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
        compose_add_skill_destination(&paths, &name, &path)
    })
    .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn update_skill_destination(
    original_name: String,
    original_path: String,
    name: String,
    path: String,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<Vec<SkillDestinationView>, String> {
    registry_guarded_short_result(
        state.inner(),
        (original_name, original_path, name, path),
        |(original_name, original_path, name, path)| {
            let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
            compose_update_skill_destination(&paths, &original_name, &original_path, &name, &path)
        },
    )
    .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn remove_skill_destination(
    name: String,
    path: String,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<Vec<SkillDestinationView>, String> {
    registry_guarded_short_result(state.inner(), (name, path), |(name, path)| {
        let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
        compose_remove_skill_destination(&paths, &name, &path)
    })
    .map_err(|e| format!("{e}"))
}

#[cfg(feature = "desktop")]
#[tauri::command(rename = "pick_directory")]
async fn pick_directory_command(start_dir: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || pick_directory(start_dir.as_deref()))
        .await
        .map_err(|e| format!("directory picker task failed: {e}"))?
}

/// Open an existing canonical agent for the GUI editor. See
/// `compose_load_agent_for_edit` for the contract. Returns the
/// editable fields + the `AgentEditContext` (open-time
/// `checkout_path`, `original_name`, `prior_hash`) the GUI
/// must round-trip into `save_agent_edit`. Errors land in the
/// JS rejection verbatim.
#[cfg(feature = "desktop")]
#[tauri::command]
fn load_agent_for_edit(name: String) -> Result<AgentEditLoadResponse, String> {
    let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
    let (agent, context) = compose_load_agent_for_edit(&paths, &name)?;
    Ok(AgentEditLoadResponse { agent, context })
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn load_new_agent_for_edit(name: String) -> Result<AgentEditLoadResponse, String> {
    let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
    let (agent, context) = compose_load_new_agent_for_edit(&paths, &name)?;
    Ok(AgentEditLoadResponse { agent, context })
}

#[cfg(feature = "desktop")]
#[tauri::command]
fn delete_agent_edit(
    context: AgentEditContext,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<(), String> {
    registry_guarded_short(state.inner(), context, |context| {
        let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
        compose_delete_agent_edit(&paths, context).map(|()| String::new())
    })
    .map(|_| ())
    .map_err(|e| format!("{e}"))
}

/// Wrapper struct so the frontend receives the editor DTO and
/// its context under a single top-level key. Keeps the wire
/// shape flat: `{ "agent": {...}, "context": {...} }`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentEditLoadResponse {
    pub agent: AgentEditDto,
    pub context: AgentEditContext,
}

/// Save canonical material. See `compose_save_agent_edit`
/// for context re-validation and file-still-exists checks.
/// Returns `Ok(name)` on success and forwards the
/// lib's error text on failure.
///
/// **D3 short-sync guard:** the command acquires the registry's
/// short reservation before calling `compose_save_agent_edit`;
/// a long job in flight (or another short sync running) causes
/// `OperationError::Busy`. The reservation is held only for
/// the synchronous call. `Result<String, String>` is preserved
/// for the frontend's `catch`.
#[cfg(feature = "desktop")]
#[tauri::command]
fn save_agent_edit(
    context: AgentEditContext,
    agent: AgentEditDto,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<String, String> {
    // **Env-read inside the guarded closure.** Mirrors
    // `apply_checkout`: the `Paths::from_env()` call lives
    // inside the `guarded_short` closure so the busy
    // guard covers the env read, not just the helper.
    // A `save_agent_edit` that races with a long job
    // surfaces `OperationError::Busy` and the close
    // handler never sees a stale busy state.
    registry_guarded_short(state.inner(), (context, agent), |(context, agent)| {
        let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
        compose_save_agent_edit(&paths, context, agent)
    })
    .map_err(|e| format!("{e}"))
}

// ===========================================================================
// D3 long-job command surface
//
// The `start_operation` / `current_operation` /
// `operation_status` / `cancel_operation` commands are the
// D3 GUI's view of the long-running workflows the lib
// already exposes. The registry in `jobs.rs` is the
// single source of truth; the commands here are thin
// wrappers that resolve `Paths` + `State` from the env,
// hand them to the registry, and forward the result to
// the frontend. The worker thread the registry spawns
// emits the `agenthd-operation` event (see
// `jobs::OPERATION_EVENT`) outside the registry lock; the
// frontend listens for that name and reconciles the
// visible state.
//
// The registry is shared via `tauri::Builder::manage` so
// the Tauri command layer can hand `app.state()` to each
// command and the worker threads can take an `Arc` clone
// from the same `Manage` cell. Tests do not exercise this
// path (they call the registry helpers directly with a
// `None` `AppHandle`); the production wiring is the only
// place the `AppHandle` ever reaches the registry.
// ===========================================================================

/// `op_start(request)` — D3 long-running job entry
/// point. The frontend calls this for the
/// `SyncAgents` / `InstallSkills` / `InstallTool` /
/// `DiscoverModels` buttons; the registry either accepts
/// the request and returns the new job id + the initial
/// `CurrentView`, or refuses with `OperationError::Busy`
/// (a long job is already in flight or a short sync is
/// running). The frontend reconciles the running state
/// through the `agenthd-operation` event stream;
/// `op_current` is the recovery entry point for any
/// missed event.
///
/// **Runtime-path contract:** paths / state resolution
/// runs INSIDE the accepted worker (after the
/// reservation), not here. Reading env / settings /
/// state BEFORE the reservation would let a slow /
/// failing env read hold a reservation; reading it
/// AFTER keeps the registry responsive to close /
/// status calls during the resolve. The resolver is the
/// factory in `jobs::production_request_resolve_paths_state`.
#[cfg(feature = "desktop")]
#[tauri::command]
fn op_start(
    request: OperationRequest,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<LongOutcome, OperationError> {
    let emit = registry_emit_fn(app);
    registry_start(Arc::clone(state.inner()), emit, request)
}

/// `op_current()` — read the latest `CurrentView` the
/// registry knows about. Always returns a `CurrentView`
/// (never `null`); the freshly-built registry returns
/// `{seq:"0",job:null}`. The frontend uses this call to
/// seed its reducer on the first `listen` registration,
/// and as the recovery fallback when an event is
/// missed.
#[cfg(feature = "desktop")]
#[tauri::command]
fn op_current(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> CurrentView {
    let emit = registry_emit_fn(app);
    registry_current(state.inner(), &emit)
}

/// `op_status(job_id)` — read the latest `CurrentView`
/// for a specific job id. The recovery entry point for
/// missed terminals: the frontend can re-fetch a
/// terminal at any time during / after the job,
/// regardless of whether the corresponding
/// `agenthd-operation` event was received. Unknown ids
/// surface as `OperationError::UnknownJob`.
#[cfg(feature = "desktop")]
#[tauri::command]
fn op_status(
    job_id: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<CurrentView, OperationError> {
    let emit = registry_emit_fn(app);
    registry_status(state.inner(), &emit, &job_id)
}

/// `op_cancel(job_id)` — request cancellation of an
/// active long job. Returns `Ok(CurrentView)` when the
/// cancel is in flight (the worker reports the cancel
/// at the next safe checkpoint); the same idempotent
/// `Ok(CurrentView)` when the id matches a terminal
/// snapshot the registry is retaining; and
/// `Err(OperationError::UnknownJob)` when the id is
/// unknown or expired. Cancellation is NEVER an error
/// in this slice — the frontend does not need to
/// distinguish "active cancel" from "already settled".
#[cfg(feature = "desktop")]
#[tauri::command]
fn op_cancel(
    job_id: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<OperationRegistry>>,
) -> Result<CurrentView, OperationError> {
    let emit = registry_emit_fn(app);
    registry_cancel(state.inner(), &emit, &job_id)
}

/// `tool_catalog_status()` — backend-authoritative
/// catalog of installable entries from
/// `agenthd::tools::DEFAULT_CATALOG`, each row
/// (`tool_id` / `display` / `status` / `detail` /
/// `destination`) computed by
/// `agenthd::tools::tool_status(&paths, entry)`. The
/// frontend does NOT maintain a parallel catalog list;
/// a future change to the lib's `DEFAULT_CATALOG` is
/// picked up automatically.
///
/// **Result, not `Vec<ToolItem>`.** Pre-fix, a `None`
/// env fell through to `Paths::resolve(None, None).unwrap()`
/// — a panic surface for any caller whose env was
/// invalid (CI, tests). Pre-fix, a single bad catalog
/// entry returned a synthetic `Conflict` row that
/// silently invented a non-`Ok` status. The fixed
/// helper returns `Result<ToolStatusList, String>` so
/// the frontend receives an explicit `{ rows, error }`
/// payload — no panic, no fabricated status.
#[cfg(feature = "desktop")]
#[tauri::command]
fn tool_catalog_status() -> Result<jobs::ToolStatusList, String> {
    let paths = Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))?;
    let rows = registry_tool_status(&paths).map_err(|e| e.to_string())?;
    Ok(jobs::ToolStatusList {
        rows: rows.into_iter().map(jobs::ToolStatusRow::from).collect(),
    })
}

/// `permission_keys()` — backend-authoritative list of
/// supported permission keys (mirrors
/// `agenthd::agent::PERMISSION_KEYS`). The frontend
/// renders the editor's known-key dropdown from this
/// list so a future change to the lib's vocabulary
/// does not require a parallel frontend update.
#[cfg(feature = "desktop")]
#[tauri::command]
fn permission_keys() -> jobs::PermissionKeys {
    registry_permission_keys()
}

#[cfg(feature = "desktop")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The D3 registry is process-global. The Tauri
    // command layer hands `app.state()` to each
    // command; the worker threads inside `start_operation`
    // take an `Arc` clone from the same `Manage` cell so
    // the registry stays a single source of truth across
    // the Tauri runtime.
    let registry = Arc::new(OperationRegistry::new());
    let registry_for_event = Arc::clone(&registry);
    tauri::Builder::default()
        .manage(registry)
        .on_window_event(move |window, event| {
            use tauri::Manager as _;
            // `CloseRequested` is gated by the
            // registry's reservation: a long job in
            // flight or a short sync running blocks the
            // window's close so the user cannot yank the
            // runtime while state is in flight.
            //
            // Pre-fix, the handler only called
            // `should_block_close` + `api.prevent_close`.
            // That prevented the yank but never asked the
            // registry to cancel the in-flight job, so the
            // worker kept producing progress events the
            // user never saw because the window was
            // already detached. The fixed handler routes
            // through `handle_close_requested`, which under
            // ONE lock: reads the reservation, requests
            // cancellation of the active long job (when
            // one is in flight), bumps the seq ONCE,
            // installs a sticky `cancel_requested` flag
            // on the latest snapshot, and returns the
            // (should_block, view) pair the wiring uses.
            // The view is emitted outside the lock so the
            // frontend sees the cancel-requested state
            // before the worker settles.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let (should_block, view) = registry_for_event.handle_close_requested();
                if should_block {
                    api.prevent_close();
                    eprintln!(
                        "agenthd-gui: close requested while a job is active; \
                         blocked until the registry settles"
                    );
                }
                // The emit closure requires a real
                // `AppHandle<R>` (the previous
                // `Option`-shaped factory was a silent
                // no-op that never reached the
                // frontend). The window's
                // `Manager::app_handle()` is the typed
                // accessor that produces one; we clone it
                // because `app_handle` returns a borrow.
                if let Some(view) = view {
                    let emit = registry_emit_fn(window.app_handle().clone());
                    emit(&view);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings_status,
            list_agents,
            apply_checkout,
            list_destinations,
            add_destination,
            update_destination,
            remove_destination,
            list_skill_destinations,
            add_skill_destination,
            update_skill_destination,
            remove_skill_destination,
            pick_directory_command,
            load_agent_for_edit,
            load_new_agent_for_edit,
            delete_agent_edit,
            save_agent_edit,
            op_start,
            operation_plan,
            sync_diff,
            op_current,
            op_status,
            op_cancel,
            tool_catalog_status,
            permission_keys
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    //! Tests call the composition helpers directly with a
    //! `Paths` built from a `TempDir` — the same pattern the
    //! lib `agenthd` tests use. No `HOME` / `XDG_CONFIG_HOME`
    //! mutation, no env-side effects, no writes outside the
    //! tempdir. The fixtures written under the tempdir are
    //! test data, not code.
    //!
    //! Assertions cover both the typed DTOs (Rust shape) and
    //! the serialized JSON (wire shape) so the
    //! `no prompt / no permissions` contract is pinned on both
    //! sides.

    use super::*;
    use agenthd::agent::Agent;
    use agenthd::store::{save_settings, Settings};
    use std::collections::BTreeMap;
    use std::fs;
    use tempfile::TempDir;

    fn paths_in(dir: &TempDir) -> Paths {
        let home = dir.path().to_str().unwrap();
        let xdg = dir.path().join("xdg").to_str().unwrap().to_string();
        Paths::resolve(Some(&xdg), Some(home)).unwrap()
    }

    fn write_md(agents_dir: &std::path::Path, name: &str, body: &str) {
        fs::write(agents_dir.join(format!("{name}.md")), body).unwrap();
    }

    fn make_agent(name: &str, mode: AgentMode) -> Agent {
        Agent {
            name: name.to_string(),
            description: format!("{name} description"),
            mode,
            model: Some(format!("prov/{name}")),
            fallback_models: Vec::new(),
            prompt: format!("SECRET PROMPT FOR {name} — must never leak"),
            permissions: {
                let mut m = BTreeMap::new();
                m.insert("bash".to_string(), agenthd::agent::PermissionAction::Allow);
                m.insert("read".to_string(), agenthd::agent::PermissionAction::Deny);
                m
            },
        }
    }

    fn plan_fixture(dir: &TempDir) -> (Paths, std::path::PathBuf) {
        let paths = paths_in(dir);
        let checkout = dir.path().join("persisted-checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        fs::write(
            checkout.join("agents/scout.md"),
            make_agent("scout", AgentMode::subagent).render(),
        )
        .unwrap();
        fs::create_dir_all(checkout.join("skills/example")).unwrap();
        fs::write(
            checkout.join("skills/example/SKILL.md"),
            "---\nname: example\ndescription: Example skill\n---\nbody\n",
        )
        .unwrap();
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.destinations = vec![
            Destination::new("OpenCode", paths.target_dir.to_string_lossy().into_owned()),
            Destination::new("Pi", paths.pi_target_dir.to_string_lossy().into_owned()),
        ];
        settings.skill_destinations = vec![SkillDestination::new(
            "OpenCode",
            paths.skills_dir.to_string_lossy().into_owned(),
        )];
        save_settings(&paths.settings_file, &settings).unwrap();
        fs::create_dir_all(&paths.canonical_dir).unwrap();
        write_md(
            &paths.canonical_dir,
            "decoy",
            "invalid decoy must not be read",
        );
        (paths, checkout)
    }

    fn plan_tree(path: &std::path::Path) -> BTreeMap<std::path::PathBuf, Option<Vec<u8>>> {
        let mut entries = BTreeMap::new();
        for entry in fs::read_dir(path).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                entries.insert(path.clone(), None);
                entries.extend(plan_tree(&path));
            } else {
                entries.insert(path.clone(), Some(fs::read(path).unwrap()));
            }
        }
        entries
    }

    #[test]
    fn operation_plan_raw_paths_scope_persisted_checkout_and_never_write() {
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = plan_fixture(&dir);
        let before = plan_tree(dir.path());
        for target in ["OpenCode", "Pi"] {
            let plan = compose_operation_plan(
                &paths,
                OperationRequest::SyncAgents {
                    destination: target.to_string(),
                    destination_path: match target {
                        "OpenCode" => paths.target_dir.to_string_lossy().into_owned(),
                        "Pi" => paths.pi_target_dir.to_string_lossy().into_owned(),
                        _ => unreachable!(),
                    },
                    agent: None,
                },
            )
            .unwrap();
            assert_eq!(plan.checkout_path, checkout.to_string_lossy());
            assert_eq!(plan.rows.len(), 1);
            let row = &plan.rows[0];
            assert_eq!(row.name, "scout.md");
            assert_eq!(row.status, "not installed");
            assert_eq!(
                row.source_path,
                checkout.join("agents/scout.md").to_string_lossy()
            );
            let dest = match target {
                "OpenCode" => &paths.target_dir,
                "Pi" => &paths.pi_target_dir,
                _ => unreachable!(),
            };
            assert_eq!(row.target_path, dest.join("scout.md").to_string_lossy());
            assert!(row.source_hash.is_some());
            assert!(row.reason.is_some());
        }
        let skills = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap();
        assert_eq!(skills.rows.len(), 1);
        assert_eq!(skills.rows[0].name, "example");
        assert_eq!(skills.rows[0].status, "install");
        assert_eq!(
            skills.rows[0].source_path,
            checkout.join("skills/example").to_string_lossy()
        );
        assert_eq!(
            skills.rows[0].target_path,
            paths.skills_dir.join("example").to_string_lossy()
        );
        assert!(skills.rows[0].source_hash.is_some());
        assert_eq!(plan_tree(dir.path()), before);
        assert_ne!(paths.canonical_dir, checkout.join("agents"));
    }

    #[test]
    fn operation_plan_per_target_inventory_uses_root_status_and_reason() {
        let dir = TempDir::new().unwrap();
        let (paths, _) = plan_fixture(&dir);
        fs::create_dir_all(&paths.target_dir).unwrap();
        fs::create_dir_all(&paths.pi_target_dir).unwrap();
        write_md(&paths.target_dir, "scout", "external modification");
        write_md(&paths.target_dir, "opencode-only", "unowned");
        write_md(&paths.pi_target_dir, "pi-only", "unowned");
        write_md(&paths.pi_target_dir, "removed", "owned removed");
        let mut state = agenthd::store::State::default();
        let pi_destination =
            Destination::new("Pi", paths.pi_target_dir.to_string_lossy().into_owned());
        state.installed_by_destination.insert(
            pi_destination.key(),
            BTreeMap::from([(
                "removed.md".to_string(),
                agenthd::store::hash_file(&paths.pi_target_dir.join("removed.md"))
                    .unwrap()
                    .unwrap(),
            )]),
        );
        fs::write(&paths.state_file, serde_json::to_vec(&state).unwrap()).unwrap();
        let before = plan_tree(dir.path());
        for target in ["OpenCode", "Pi"] {
            let plan = compose_operation_plan(
                &paths,
                OperationRequest::SyncAgents {
                    destination: target.to_string(),
                    destination_path: match target {
                        "OpenCode" => paths.target_dir.to_string_lossy().into_owned(),
                        "Pi" => paths.pi_target_dir.to_string_lossy().into_owned(),
                        _ => unreachable!(),
                    },
                    agent: None,
                },
            )
            .unwrap();
            let scoped = paths
                .clone()
                .with_settings(
                    &agenthd::store::load_settings(&paths.settings_file)
                        .unwrap()
                        .unwrap(),
                )
                .unwrap();
            let bound = agenthd::store::load_destinations(&scoped)
                .unwrap()
                .into_iter()
                .find(|destination| destination.name == target)
                .unwrap();
            let expected = agenthd::store::plan_for(&scoped, &state, &bound).unwrap();
            assert_eq!(plan.rows.len(), expected.len());
            for (row, item) in plan.rows.iter().zip(expected) {
                assert_eq!(row.name, item.filename);
                assert_eq!(row.status, item.status.label());
                assert_eq!(row.reason, Some(item.reason()));
            }
            let own = if target == "Pi" {
                "pi-only.md"
            } else {
                "opencode-only.md"
            };
            let other = if target == "Pi" {
                "opencode-only.md"
            } else {
                "pi-only.md"
            };
            assert!(plan
                .rows
                .iter()
                .any(|r| r.name == own && r.status == "unowned"));
            assert!(!plan.rows.iter().any(|r| r.name == other));
            if target == "Pi" {
                assert!(plan
                    .rows
                    .iter()
                    .any(|r| r.name == "removed.md" && r.status == "remove"));
            } else {
                assert!(plan
                    .rows
                    .iter()
                    .any(|r| r.name == "scout.md" && r.status == "conflict"));
            }
        }
        assert_eq!(plan_tree(dir.path()), before);
    }

    #[test]
    fn operation_plan_rejects_same_name_destination_path_reassignment() {
        let dir = TempDir::new().unwrap();
        let (paths, _) = plan_fixture(&dir);
        let reassigned = dir.path().join("reassigned-destination");
        fs::create_dir_all(&reassigned).unwrap();
        let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
        settings.destinations = settings
            .destinations
            .into_iter()
            .map(|destination| {
                if destination.name == "OpenCode" {
                    Destination::new(destination.name, reassigned.to_string_lossy().into_owned())
                } else {
                    destination
                }
            })
            .collect();
        save_settings(&paths.settings_file, &settings).unwrap();
        let before = plan_tree(dir.path());
        let err = compose_operation_plan(
            &paths,
            OperationRequest::SyncAgents {
                destination: "OpenCode".to_string(),
                destination_path: paths.target_dir.to_string_lossy().into_owned(),
                agent: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("path changed"), "got: {err}");
        assert_eq!(plan_tree(dir.path()), before);
        assert!(!reassigned.join("scout.md").exists());
    }

    #[test]
    fn operation_plan_missing_ready_and_malformed_state_fail_closed() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        assert!(compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap_err()
        .contains("configure a checkout first"));
        assert!(!paths.agenthd_root.exists());
        let (paths, checkout) = plan_fixture(&dir);
        fs::write(&paths.state_file, "malformed state").unwrap();
        let before = plan_tree(dir.path());
        for request in [
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
            OperationRequest::SyncAgents {
                destination: "Pi".to_string(),
                destination_path: paths.pi_target_dir.to_string_lossy().into_owned(),
                agent: None,
            },
        ] {
            assert!(compose_operation_plan(&paths, request)
                .unwrap_err()
                .contains("malformed"));
        }
        assert_eq!(plan_tree(dir.path()), before);
        fs::remove_dir_all(checkout.join("agents")).unwrap();
        assert!(compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap_err()
        .contains("configure a checkout first"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn operation_plan_unsupported_requests_reject_before_paths_or_env() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        for request in [
            OperationRequest::DiscoverModels,
            OperationRequest::InstallTool {
                tool_id: "anything".into(),
            },
        ] {
            assert_eq!(
                compose_operation_plan(&paths, request.clone()).unwrap_err(),
                require_plan_request(&request).unwrap_err()
            );
            assert_eq!(
                operation_plan(request.clone()).unwrap_err(),
                require_plan_request(&request).unwrap_err()
            );
        }
        assert!(plan_tree(dir.path()).is_empty());
    }

    #[test]
    fn operation_plan_skills_inventory_retains_root_owned_removal_statuses() {
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = plan_fixture(&dir);
        let scoped = paths
            .clone()
            .with_settings(&Settings::new(checkout.to_string_lossy().into_owned()))
            .unwrap();
        let plan = agenthd::store::plan_skills(&scoped, &agenthd::store::State::default()).unwrap();
        let hash = plan[0].source_tree_hash.clone().unwrap();
        let mut state = agenthd::store::State::default();
        for name in ["removed", "modified", "ghost"] {
            state.installed_skills.insert(
                name.into(),
                agenthd::store::OwnedSkill {
                    tree_hash: hash.clone(),
                    skill_name: "example".into(),
                },
            );
        }
        fs::create_dir_all(paths.skills_dir.join("removed")).unwrap();
        fs::copy(
            checkout.join("skills/example/SKILL.md"),
            paths.skills_dir.join("removed/SKILL.md"),
        )
        .unwrap();
        fs::create_dir_all(paths.skills_dir.join("modified")).unwrap();
        fs::write(
            paths.skills_dir.join("modified/SKILL.md"),
            "external modification",
        )
        .unwrap();
        fs::write(&paths.state_file, serde_json::to_vec(&state).unwrap()).unwrap();
        let before = plan_tree(dir.path());
        let inventory = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap();
        for (name, label) in [
            ("example", "install"),
            ("removed", "remove"),
            ("modified", "preserve modified"),
            ("ghost", "ghost"),
        ] {
            assert!(
                inventory
                    .rows
                    .iter()
                    .any(|row| row.name == name && row.status == label),
                "{name}: {label}"
            );
        }
        assert_eq!(plan_tree(dir.path()), before);
    }

    #[test]
    fn operation_plan_ready_empty_inventory_is_valid_not_an_error() {
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = plan_fixture(&dir);
        fs::remove_file(checkout.join("agents/scout.md")).unwrap();
        fs::remove_dir_all(checkout.join("skills/example")).unwrap();
        for request in [
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
            OperationRequest::SyncAgents {
                destination: "OpenCode".to_string(),
                destination_path: paths.target_dir.to_string_lossy().into_owned(),
                agent: None,
            },
        ] {
            assert!(compose_operation_plan(&paths, request)
                .unwrap()
                .rows
                .is_empty());
        }
        fs::remove_dir(checkout.join("skills")).unwrap();
        assert!(compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap_err()
        .contains("does not exist"));
    }

    #[test]
    fn destination_helpers_list_add_remove_without_deleting_files() {
        let dir = TempDir::new().unwrap();
        let (paths, _) = plan_fixture(&dir);
        assert_eq!(compose_list_destinations(&paths).unwrap().len(), 2);
        let custom_dir = dir.path().join("custom-dest");
        fs::create_dir_all(&custom_dir).unwrap();
        let kept = custom_dir.join("keep.md");
        fs::write(&kept, b"keep me").unwrap();

        let updated =
            compose_add_destination(&paths, "Team", custom_dir.to_string_lossy().as_ref()).unwrap();
        assert_eq!(updated.len(), 3);
        assert!(updated.iter().any(|d| d.name == "Team"));
        assert_eq!(
            updated
                .iter()
                .find(|d| d.name == "Team")
                .unwrap()
                .directory_state,
            DirectoryState::Available
        );
        assert_eq!(fs::read(&kept).unwrap(), b"keep me");

        let removed =
            compose_remove_destination(&paths, "Team", custom_dir.to_string_lossy().as_ref())
                .unwrap();
        assert_eq!(removed.len(), 2);
        assert!(!removed.iter().any(|d| d.name == "Team"));
        assert_eq!(
            fs::read(&kept).unwrap(),
            b"keep me",
            "removing a destination must never delete its files"
        );
    }

    #[test]
    fn destination_update_edits_in_place_without_moving_files_or_ownership() {
        let dir = TempDir::new().unwrap();
        let (paths, _) = plan_fixture(&dir);
        let old_dir = dir.path().join("old-dest");
        let new_dir = dir.path().join("new-dest");
        fs::create_dir_all(&old_dir).unwrap();
        fs::write(old_dir.join("scout.md"), b"old bytes").unwrap();
        let state_bytes = format!(
            r#"{{"installed_by_destination":{{"{}":{{"scout.md":"hash"}}}}}}"#,
            old_dir.display()
        );
        fs::write(&paths.state_file, &state_bytes).unwrap();
        compose_add_destination(&paths, "Team", old_dir.to_string_lossy().as_ref()).unwrap();
        let before = compose_list_destinations(&paths).unwrap();

        let updated = compose_update_destination(
            &paths,
            "Team",
            old_dir.to_string_lossy().as_ref(),
            "Team Renamed",
            new_dir.to_string_lossy().as_ref(),
        )
        .unwrap();
        assert_eq!(updated.len(), before.len());
        assert_eq!(updated[2].name, "Team Renamed");
        assert_eq!(updated[2].path, new_dir.to_string_lossy());
        assert_eq!(updated[2].directory_state, DirectoryState::Missing);
        assert_eq!(
            fs::read(old_dir.join("scout.md")).unwrap(),
            b"old bytes",
            "editing must never move or delete files"
        );
        assert!(!new_dir.exists());
        assert_eq!(
            fs::read(&paths.state_file).unwrap(),
            state_bytes.as_bytes(),
            "editing must never transfer ownership to the new path"
        );

        let err = compose_update_destination(
            &paths,
            "Team Renamed",
            new_dir.to_string_lossy().as_ref(),
            "OpenCode",
            new_dir.to_string_lossy().as_ref(),
        )
        .unwrap_err();
        assert!(err.contains("duplicate destination name"), "got: {err}");
        assert_eq!(
            compose_list_destinations(&paths).unwrap()[2].name,
            "Team Renamed",
            "collision must not partially write"
        );
    }

    #[test]
    fn skill_destination_helpers_start_empty_and_explicit_crud_preserves_files_and_history() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(checkout.to_string_lossy().into_owned()),
        )
        .unwrap();
        let state_bytes = br#"{"installed_skills":{"alpha":{"tree_hash":"h","skill_name":"alpha"}},"installed_skills_by_destination":{"/old":{"alpha":{"tree_hash":"h","skill_name":"alpha"}}}}"#;
        fs::write(&paths.state_file, state_bytes).unwrap();

        let default = default_skill_destination(&paths);
        assert!(
            compose_list_skill_destinations(&paths).unwrap().is_empty(),
            "fresh settings must not expose an implicit OpenCode destination"
        );
        assert!(compose_settings_status(&paths)
            .skill_destinations
            .is_empty());

        let registered_default =
            compose_add_skill_destination(&paths, &default.name, &default.path).unwrap();
        assert_eq!(registered_default.len(), 1);
        assert_eq!(registered_default[0].name, default.name);
        assert_eq!(registered_default[0].path, default.path);
        assert!(registered_default[0].validation_error.is_none());
        assert_eq!(
            compose_settings_status(&paths).skill_destinations,
            registered_default,
            "settings_status exposes only the explicitly registered OpenCode destination"
        );
        let duplicate_default =
            compose_add_skill_destination(&paths, &default.name, &default.path).unwrap_err();
        assert!(
            duplicate_default.contains("duplicate skill destination name"),
            "duplicate explicit OpenCode registration must be rejected, got: {duplicate_default}"
        );
        assert_eq!(
            compose_list_skill_destinations(&paths).unwrap(),
            registered_default,
            "rejected duplicate must not change persisted settings"
        );

        let custom_dir = dir.path().join("custom-skills");
        fs::create_dir_all(&custom_dir).unwrap();
        let kept = custom_dir.join("keep.txt");
        fs::write(&kept, b"keep me").unwrap();
        let added =
            compose_add_skill_destination(&paths, "Team", custom_dir.to_string_lossy().as_ref())
                .unwrap();
        assert_eq!(added.len(), 2);
        let team = added.iter().find(|entry| entry.name == "Team").unwrap();
        assert_eq!(team.path, custom_dir.to_string_lossy());
        assert_eq!(team.directory_state, DirectoryState::Available);
        assert!(team.validation_error.is_none());
        assert_eq!(fs::read(&kept).unwrap(), b"keep me");
        assert_eq!(fs::read(&paths.state_file).unwrap(), state_bytes);
        let duplicate_team =
            compose_add_skill_destination(&paths, "Team", custom_dir.to_string_lossy().as_ref())
                .unwrap_err();
        assert!(
            duplicate_team.contains("duplicate skill destination"),
            "duplicate registration must be rejected, got: {duplicate_team}"
        );
        assert_eq!(
            compose_list_skill_destinations(&paths).unwrap().len(),
            2
        );

        let relative =
            compose_add_skill_destination(&paths, "Relative", "relative/skills").unwrap_err();
        assert!(relative.contains("absolute"), "got: {relative}");

        let new_dir = dir.path().join("new-skills");
        let settings_before = fs::read(&paths.settings_file).unwrap();
        let stale = compose_update_skill_destination(
            &paths,
            "Team",
            new_dir.to_string_lossy().as_ref(),
            "Team",
            new_dir.to_string_lossy().as_ref(),
        )
        .unwrap_err();
        assert!(stale.contains("not currently registered"), "got: {stale}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), settings_before);

        let updated = compose_update_skill_destination(
            &paths,
            "Team",
            custom_dir.to_string_lossy().as_ref(),
            "Team Renamed",
            new_dir.to_string_lossy().as_ref(),
        )
        .unwrap();
        assert_eq!(updated.len(), 2);
        assert_eq!(updated[1].name, "Team Renamed");
        assert_eq!(updated[1].path, new_dir.to_string_lossy());
        assert_eq!(updated[1].directory_state, DirectoryState::Missing);
        assert_eq!(fs::read(&kept).unwrap(), b"keep me");
        assert!(!new_dir.exists());
        assert_eq!(fs::read(&paths.state_file).unwrap(), state_bytes);

        let before_remove = fs::read(&paths.settings_file).unwrap();
        let wrong_identity = compose_remove_skill_destination(
            &paths,
            "Team Renamed",
            custom_dir.to_string_lossy().as_ref(),
        )
        .unwrap_err();
        assert!(
            wrong_identity.contains("not currently registered"),
            "got: {wrong_identity}"
        );
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before_remove);

        let removed_team = compose_remove_skill_destination(
            &paths,
            "Team Renamed",
            new_dir.to_string_lossy().as_ref(),
        )
        .unwrap();
        assert_eq!(removed_team.len(), 1);
        assert_eq!(removed_team[0].name, "OpenCode");
        assert_eq!(fs::read(&paths.state_file).unwrap(), state_bytes);

        let removed_default =
            compose_remove_skill_destination(&paths, &default.name, &default.path).unwrap();
        assert!(
            removed_default.is_empty(),
            "explicit removal must persist []"
        );
        assert!(compose_list_skill_destinations(&paths).unwrap().is_empty());
        assert!(fs::read_to_string(&paths.settings_file)
            .unwrap()
            .contains("\"skill_destinations\": []"));
        let again =
            compose_remove_skill_destination(&paths, &default.name, &default.path).unwrap_err();
        assert!(again.contains("not currently registered"), "got: {again}");
        assert!(compose_list_skill_destinations(&paths).unwrap().is_empty());
        assert_eq!(fs::read(&kept).unwrap(), b"keep me");
        assert_eq!(fs::read(&paths.state_file).unwrap(), state_bytes);
    }

    #[test]
    fn settings_status_lists_repairable_skill_destination_errors_and_empty_list() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        let good_dir = dir.path().join("good-skills");
        fs::create_dir_all(&good_dir).unwrap();
        let bad_path = dir.path().join("bad-skills-file");
        fs::write(&bad_path, b"not a directory").unwrap();
        let agents_dir = dir.path().join("agent-dest");
        fs::create_dir_all(&agents_dir).unwrap();
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.destinations = vec![Destination::new(
            "Agents",
            agents_dir.to_string_lossy().into_owned(),
        )];
        settings.skill_destinations = vec![
            SkillDestination::new("Good", good_dir.to_string_lossy().into_owned()),
            SkillDestination::new("Bad", bad_path.to_string_lossy().into_owned()),
        ];
        save_settings(&paths.settings_file, &settings).unwrap();

        let resp = compose_settings_status(&paths);
        assert_eq!(
            resp.destinations.len(),
            1,
            "agent destinations stay separate"
        );
        assert_eq!(resp.destinations[0].name, "Agents");
        assert_eq!(resp.skill_destinations.len(), 2);
        assert_eq!(resp.skill_destinations[0].name, "Good");
        assert!(resp.skill_destinations[0].validation_error.is_none());
        assert_eq!(resp.skill_destinations[1].name, "Bad");
        assert!(resp.skill_destinations[1]
            .validation_error
            .as_deref()
            .unwrap()
            .contains("not a directory"));
        assert!(matches!(
            resp.skill_destinations[1].directory_state,
            DirectoryState::Inaccessible { .. }
        ));
        let scoped = paths
            .clone()
            .with_settings(&Settings::new(checkout.to_string_lossy().into_owned()))
            .unwrap();
        assert!(
            load_skill_destinations(&scoped).is_err(),
            "operational reader must reject invalid skill destinations"
        );

        let repaired_path = dir.path().join("repaired-skills");
        let repaired = compose_update_skill_destination(
            &paths,
            "Bad",
            bad_path.to_string_lossy().as_ref(),
            "Bad",
            repaired_path.to_string_lossy().as_ref(),
        )
        .unwrap();
        assert_eq!(repaired.len(), 2);
        assert!(repaired
            .iter()
            .all(|entry| entry.validation_error.is_none()));
        assert_eq!(repaired[1].path, repaired_path.to_string_lossy());

        let before = fs::read(&paths.settings_file).unwrap();
        let err = compose_remove_skill_destination(
            &paths,
            "Good",
            repaired_path.to_string_lossy().as_ref(),
        )
        .unwrap_err();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let removed =
            compose_remove_skill_destination(&paths, "Good", good_dir.to_string_lossy().as_ref())
                .unwrap();
        assert_eq!(removed.len(), 1);
        let removed = compose_remove_skill_destination(
            &paths,
            "Bad",
            repaired_path.to_string_lossy().as_ref(),
        )
        .unwrap();
        assert!(removed.is_empty());
        assert!(compose_settings_status(&paths)
            .skill_destinations
            .is_empty());
    }

    #[test]
    fn operation_plan_install_skills_binds_exact_destination_and_rejects_partial_stale_removed() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        fs::create_dir_all(checkout.join("skills/alpha")).unwrap();
        fs::write(
            checkout.join("skills/alpha/SKILL.md"),
            "---\nname: alpha\ndescription: Alpha\n---\nbody\n",
        )
        .unwrap();
        fs::create_dir_all(checkout.join("skills/example")).unwrap();
        fs::write(
            checkout.join("skills/example/SKILL.md"),
            "---\nname: example\ndescription: Example\n---\nbody\n",
        )
        .unwrap();
        let dest_a = dir.path().join("dest-a/skills");
        let dest_b = dir.path().join("dest-b/skills");
        let raw_a = dest_a.to_string_lossy().into_owned();
        let raw_b = dest_b.to_string_lossy().into_owned();
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.skill_destinations = vec![
            SkillDestination::new("A", raw_a.clone()),
            SkillDestination::new("B", raw_b.clone()),
        ];
        save_settings(&paths.settings_file, &settings).unwrap();
        let before = plan_tree(dir.path());

        let plan_a = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: Some("A".to_string()),
                destination_path: Some(raw_a.clone()),
                skill: None,
            },
        )
        .unwrap();
        assert_eq!(plan_a.kind, "install_skills");
        assert_eq!(plan_a.destination.as_deref(), Some("A"));
        assert_eq!(plan_a.destination_path.as_deref(), Some(raw_a.as_str()));
        assert_eq!(plan_a.rows.len(), 2);
        for row in &plan_a.rows {
            assert_eq!(row.destination.as_deref(), Some("A"));
            assert_eq!(row.destination_path.as_deref(), Some(raw_a.as_str()));
            assert!(row.target_path.starts_with(&raw_a));
        }

        let scoped_a = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: Some("A".to_string()),
                destination_path: Some(raw_a.clone()),
                skill: Some("alpha".to_string()),
            },
        )
        .unwrap();
        assert_eq!(scoped_a.rows.len(), 1);
        assert_eq!(scoped_a.rows[0].name, "alpha");
        assert_eq!(
            scoped_a.rows[0].target_path,
            dest_a.join("alpha").to_string_lossy()
        );

        let plan_b = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: Some("B".to_string()),
                destination_path: Some(raw_b.clone()),
                skill: Some("alpha".to_string()),
            },
        )
        .unwrap();
        assert_eq!(plan_b.rows.len(), 1);
        assert_eq!(plan_b.rows[0].destination.as_deref(), Some("B"));
        assert_eq!(
            plan_b.rows[0].target_path,
            dest_b.join("alpha").to_string_lossy()
        );
        assert_eq!(plan_tree(dir.path()), before, "plans must never write");

        let stale = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: Some("A".to_string()),
                destination_path: Some(raw_b.clone()),
                skill: None,
            },
        )
        .unwrap_err();
        assert!(stale.contains("path changed"), "got: {stale}");

        for (destination, destination_path) in
            [(Some("A".to_string()), None), (None, Some(raw_a.clone()))]
        {
            let partial = compose_operation_plan(
                &paths,
                OperationRequest::InstallSkills {
                    destination,
                    destination_path,
                    skill: None,
                },
            )
            .unwrap_err();
            assert!(
                partial.contains("both destination and destination_path"),
                "got: {partial}"
            );
        }

        for field in ["destination", "destination_path", "skill"] {
            let wire = serde_json::json!({
                "kind": "install_skills",
                field: null,
            });
            assert!(
                serde_json::from_value::<OperationRequest>(wire).is_err(),
                "explicit null `{field}` must be rejected"
            );
        }

        let missing = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: Some("Missing".to_string()),
                destination_path: Some(raw_a.clone()),
                skill: None,
            },
        )
        .unwrap_err();
        assert!(missing.contains("not registered"), "got: {missing}");

        settings.skill_destinations = vec![SkillDestination::new("B", raw_b.clone())];
        save_settings(&paths.settings_file, &settings).unwrap();
        let removed = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: Some("A".to_string()),
                destination_path: Some(raw_a.clone()),
                skill: None,
            },
        )
        .unwrap_err();
        assert!(removed.contains("not registered"), "got: {removed}");
        assert!(!dest_a.exists());
        assert!(!dest_b.exists());
    }

    #[test]
    fn operation_plan_legacy_install_skills_only_binds_registered_exact_default() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        fs::create_dir_all(checkout.join("skills/alpha")).unwrap();
        fs::write(
            checkout.join("skills/alpha/SKILL.md"),
            "---\nname: alpha\ndescription: Alpha\n---\nbody\n",
        )
        .unwrap();
        let default = default_skill_destination(&paths);
        let custom_dir = dir.path().join("custom-skills");
        let custom_raw = custom_dir.to_string_lossy().into_owned();

        // Missing skill_destinations must not bind a GUI skills plan.
        save_settings(
            &paths.settings_file,
            &Settings::new(checkout.to_string_lossy().into_owned()),
        )
        .unwrap();
        let err = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("not currently registered"), "got: {err}");

        // Registered exact default: legacy request binds OpenCode and does
        // not redirect to the configured custom destination.
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.skill_destinations = vec![
            default.clone(),
            SkillDestination::new("Custom", custom_raw.clone()),
        ];
        save_settings(&paths.settings_file, &settings).unwrap();
        let legacy = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap();
        assert_eq!(legacy.destination.as_deref(), Some(default.name.as_str()));
        assert_eq!(
            legacy.destination_path.as_deref(),
            Some(default.path.as_str())
        );
        assert_eq!(legacy.rows.len(), 1);
        assert_eq!(
            legacy.rows[0].destination.as_deref(),
            Some(default.name.as_str())
        );
        assert_eq!(
            legacy.rows[0].target_path,
            paths.skills_dir.join("alpha").to_string_lossy()
        );
        assert!(!custom_dir.exists());

        // Explicit removal persists [] and the legacy request is refused
        // instead of reviving OpenCode or redirecting to Custom.
        let mut empty_settings = load_settings(&paths.settings_file).unwrap().unwrap();
        empty_settings.skill_destinations = Vec::new();
        save_settings(&paths.settings_file, &empty_settings).unwrap();
        let err = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: Some("alpha".to_string()),
            },
        )
        .unwrap_err();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert!(!custom_dir.exists());

        // Same-name reassignment to a different path is not exact default
        // registration and must not silently follow the reassignment.
        let reassigned_dir = dir.path().join("reassigned-skills");
        let mut reassigned = load_settings(&paths.settings_file).unwrap().unwrap();
        reassigned.skill_destinations = vec![SkillDestination::new(
            default.name.clone(),
            reassigned_dir.to_string_lossy().into_owned(),
        )];
        save_settings(&paths.settings_file, &reassigned).unwrap();
        let err = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert!(!reassigned_dir.exists());
        assert!(!paths.skills_dir.join("alpha").exists());
    }

    #[test]
    fn settings_status_shows_invalid_destinations_and_commands_repair_and_remove_by_identity() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        let good_dir = dir.path().join("good-dest");
        let bad_dir = dir.path().join("bad-dest");
        let real_target = dir.path().join("real-target");
        fs::create_dir_all(&good_dir).unwrap();
        fs::create_dir_all(&real_target).unwrap();
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.destinations = vec![
            Destination::new("Good", good_dir.to_string_lossy().as_ref()),
            Destination::new("Bad", bad_dir.to_string_lossy().as_ref()),
        ];
        save_settings(&paths.settings_file, &settings).unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_target, &bad_dir).unwrap();
        #[cfg(not(unix))]
        fs::write(&bad_dir, b"not a directory").unwrap();

        let resp = compose_settings_status(&paths);
        assert_eq!(
            resp.destinations.len(),
            2,
            "invalid persisted destinations must remain visible in Settings"
        );
        assert_eq!(resp.destinations[0].name, "Good");
        assert!(resp.destinations[0].validation_error.is_none());
        assert_eq!(resp.destinations[1].name, "Bad");
        assert!(resp.destinations[1]
            .validation_error
            .as_deref()
            .unwrap()
            .contains("symlink"));
        let scoped = paths
            .clone()
            .with_settings(&Settings::new(checkout.to_string_lossy().into_owned()))
            .unwrap();
        assert!(
            load_destinations(&scoped).is_err(),
            "operational reader must still reject the invalid list"
        );

        let repaired_path = dir.path().join("repaired-dest");
        let repaired = compose_update_destination(
            &paths,
            "Bad",
            bad_dir.to_string_lossy().as_ref(),
            "Bad",
            repaired_path.to_string_lossy().as_ref(),
        )
        .unwrap();
        assert_eq!(repaired.len(), 2);
        assert!(repaired.iter().all(|d| d.validation_error.is_none()));
        assert_eq!(repaired[1].path, repaired_path.to_string_lossy());

        let before = fs::read(&paths.settings_file).unwrap();
        let err = compose_remove_destination(
            &paths,
            "Good",
            dir.path().join("different-path").to_string_lossy().as_ref(),
        )
        .unwrap_err();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(
            fs::read(&paths.settings_file).unwrap(),
            before,
            "wrong original path must not remove a same-name destination"
        );

        let removed =
            compose_remove_destination(&paths, "Good", good_dir.to_string_lossy().as_ref())
                .unwrap();
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].name, "Bad");
    }

    #[cfg(unix)]
    #[test]
    fn settings_status_dto_keeps_persisted_original_path_for_identity_checks() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        let real_parent = dir.path().join("real-parent");
        fs::create_dir_all(real_parent.join("agents")).unwrap();
        let link_parent = dir.path().join("link-parent");
        std::os::unix::fs::symlink(&real_parent, &link_parent).unwrap();
        let raw_path = link_parent.join("agents");
        let canonical_path = real_parent.join("agents");
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.destinations = vec![Destination::new(
            "Alias",
            raw_path.to_string_lossy().into_owned(),
        )];
        save_settings(&paths.settings_file, &settings).unwrap();

        let resp = compose_settings_status(&paths);
        assert_eq!(
            resp.destinations[0].path,
            raw_path.to_string_lossy(),
            "DTO must expose the persisted path, not its canonicalized ancestor target"
        );
        let before = fs::read(&paths.settings_file).unwrap();
        let err = compose_update_destination(
            &paths,
            "Alias",
            canonical_path.to_string_lossy().as_ref(),
            "Alias",
            dir.path().join("new/agents").to_string_lossy().as_ref(),
        )
        .unwrap_err();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let updated = compose_update_destination(
            &paths,
            "Alias",
            resp.destinations[0].path.as_str(),
            "Alias",
            dir.path().join("new/agents").to_string_lossy().as_ref(),
        )
        .unwrap();
        assert_eq!(
            updated[0].path,
            dir.path().join("new/agents").to_string_lossy()
        );
    }

    #[test]
    fn settings_status_reports_real_directory_states_and_suggestions_without_writing() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        let available_dest = dir.path().join("available-dest");
        fs::create_dir_all(&available_dest).unwrap();
        let opencode_root = paths.target_dir.parent().unwrap().to_path_buf();
        let codex_root = dir.path().join(".codex");
        fs::create_dir_all(&opencode_root).unwrap();
        fs::create_dir_all(&codex_root).unwrap();
        let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
        settings.destinations = vec![
            Destination::new("Available", available_dest.to_string_lossy().as_ref()),
            Destination::new(
                "Missing",
                dir.path().join("missing-dest").to_string_lossy().as_ref(),
            ),
        ];
        save_settings(&paths.settings_file, &settings).unwrap();
        let before = fs::read(&paths.settings_file).unwrap();

        let resp = compose_settings_status(&paths);
        assert_eq!(resp.checkout_directory, Some(DirectoryState::Available));
        assert_eq!(resp.destinations.len(), 2);
        assert_eq!(
            resp.destinations[0].directory_state,
            DirectoryState::Available
        );
        assert_eq!(
            resp.destinations[1].directory_state,
            DirectoryState::Missing
        );
        assert_eq!(resp.suggestions.len(), 2);
        assert_eq!(resp.suggestions[0].tool, "opencode");
        assert_eq!(
            resp.suggestions[0].path,
            opencode_root.join("agents").to_string_lossy()
        );
        assert_eq!(resp.suggestions[1].tool, "codex");
        assert_eq!(
            resp.suggestions[1].path,
            codex_root.join("agents").to_string_lossy()
        );
        assert_eq!(resp.suggestions[0].directory_state, DirectoryState::Missing);
        assert_eq!(
            fs::read(&paths.settings_file).unwrap(),
            before,
            "detection must never auto-register destinations or rewrite settings"
        );

        let custom_codex = dir.path().join("custom-codex");
        fs::create_dir_all(&custom_codex).unwrap();
        let resp = crate::compose_settings_status_with_codex_home(&paths, Some(&custom_codex));
        assert_eq!(resp.suggestions.len(), 2);
        assert_eq!(
            resp.suggestions[1].path,
            custom_codex.join("agents").to_string_lossy()
        );

        // A suggestion already registered under the same normalized path
        // is not offered again.
        compose_add_destination(
            &paths,
            "OC",
            opencode_root.join("agents").to_string_lossy().as_ref(),
        )
        .unwrap();
        let resp = compose_settings_status(&paths);
        assert_eq!(resp.suggestions.len(), 1);
        assert_eq!(resp.suggestions[0].tool, "codex");
    }

    #[test]
    fn settings_status_checkout_directory_state_reports_missing_and_inaccessible() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let missing = dir.path().join("does-not-exist");
        save_settings(
            &paths.settings_file,
            &Settings::new(missing.to_string_lossy().into_owned()),
        )
        .unwrap();
        let resp = compose_settings_status(&paths);
        assert_eq!(resp.checkout_directory, Some(DirectoryState::Missing));

        let not_a_dir = dir.path().join("file-not-dir");
        fs::write(&not_a_dir, b"x").unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(not_a_dir.to_string_lossy().into_owned()),
        )
        .unwrap();
        let resp = compose_settings_status(&paths);
        assert!(matches!(
            resp.checkout_directory,
            Some(DirectoryState::Inaccessible { ref reason }) if reason.contains("not a directory")
        ));
    }

    #[test]
    fn pick_directory_returns_selected_absolute_directory_from_native_dialog() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("home");
        let target = dir.path().join("agents");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&target).unwrap();
        let mut calls = Vec::new();
        let result = pick_directory_with(
            None,
            Some(":0"),
            None,
            Some("KDE"),
            Some(home.to_str().unwrap()),
            &mut |dialog, start| {
                calls.push((dialog, start.map(str::to_string)));
                Ok(DialogOutput {
                    code: Some(0),
                    stdout: format!("{}\n", target.display()).into_bytes(),
                    stderr: Vec::new(),
                })
            },
        )
        .unwrap();
        assert_eq!(result, Some(target.to_string_lossy().into_owned()));
        assert_eq!(
            calls,
            vec![(
                NativeDirectoryDialog::KDialog,
                Some(home.to_string_lossy().into_owned())
            )],
            "KDE uses kdialog and starts at the supplied home directory"
        );
    }

    #[test]
    fn pick_directory_cancel_returns_none_and_zenity_errors_are_explicit() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().to_str().unwrap();
        let cancelled = pick_directory_with(
            None,
            Some(":0"),
            None,
            Some("GNOME"),
            Some(home),
            &mut |_, _| {
                Ok(DialogOutput {
                    code: Some(1),
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                })
            },
        )
        .unwrap();
        assert_eq!(cancelled, None);

        let error = pick_directory_with(
            None,
            Some(":0"),
            None,
            Some("GNOME"),
            Some(home),
            &mut |_, _| {
                Ok(DialogOutput {
                    code: Some(1),
                    stdout: Vec::new(),
                    stderr: b"cannot open display".to_vec(),
                })
            },
        )
        .unwrap_err();
        assert!(
            error.contains("zenity failed: cannot open display"),
            "got: {error}"
        );
    }

    #[test]
    fn pick_directory_rejects_headless_missing_tools_and_bad_selections() {
        let dir = TempDir::new().unwrap();
        let file = dir.path().join("not-a-dir.txt");
        fs::write(&file, b"x").unwrap();
        let home = dir.path().to_str().unwrap();

        let mut called = false;
        let headless =
            pick_directory_with(None, None, None, Some("KDE"), Some(home), &mut |_, _| {
                called = true;
                Err(DialogLaunchError::NotFound)
            })
            .unwrap_err();
        assert!(headless.contains("no graphical display"), "got: {headless}");
        assert!(!called, "headless check must not spawn a dialog");

        let mut tried = Vec::new();
        let missing = pick_directory_with(
            None,
            None,
            Some("wayland-0"),
            Some("KDE"),
            Some(home),
            &mut |dialog, _| {
                tried.push(dialog);
                Err::<DialogOutput, _>(DialogLaunchError::NotFound)
            },
        )
        .unwrap_err();
        assert!(
            missing.contains("install zenity or kdialog"),
            "got: {missing}"
        );
        assert_eq!(
            tried,
            vec![
                NativeDirectoryDialog::KDialog,
                NativeDirectoryDialog::Zenity
            ]
        );

        assert!(normalize_picked_directory("relative/folder")
            .unwrap_err()
            .contains("non-absolute"));
        assert!(normalize_picked_directory(file.to_str().unwrap())
            .unwrap_err()
            .contains("not a directory"));
        assert!(normalize_picked_directory("")
            .unwrap_err()
            .contains("empty"));
    }

    #[test]
    fn pick_directory_rejects_invalid_utf8_and_strips_only_dialog_delimiter() {
        let dir = TempDir::new().unwrap();
        let newline_target = dir.path().join("folder\n");
        fs::create_dir_all(&newline_target).unwrap();
        let newline_path = newline_target.to_string_lossy().into_owned();
        assert_eq!(
            normalize_picked_directory(&format!("{newline_path}\n")).unwrap(),
            newline_path,
            "only the dialog delimiter is removed; the trailing newline in the path stays"
        );
        assert_eq!(
            normalize_picked_directory(&format!("{newline_path}\r\n")).unwrap(),
            newline_path,
            "CRLF delimiter is removed without touching the path newline"
        );

        let plain_path = dir.path().to_string_lossy().into_owned();
        assert_eq!(normalize_picked_directory(&plain_path).unwrap(), plain_path);

        let invalid_stdout =
            pick_directory_with(None, Some(":0"), None, Some("KDE"), None, &mut |_, _| {
                Ok(DialogOutput {
                    code: Some(0),
                    stdout: vec![b'/', 0xff],
                    stderr: Vec::new(),
                })
            })
            .unwrap_err();
        assert!(
            invalid_stdout.contains("invalid UTF-8"),
            "got: {invalid_stdout}"
        );

        let invalid_stderr =
            pick_directory_with(None, Some(":0"), None, Some("KDE"), None, &mut |_, _| {
                Ok(DialogOutput {
                    code: Some(1),
                    stdout: Vec::new(),
                    stderr: vec![0xff],
                })
            })
            .unwrap_err();
        assert!(
            invalid_stderr.contains("invalid UTF-8"),
            "got: {invalid_stderr}"
        );
    }

    #[test]
    fn pick_directory_falls_back_to_zenity_when_kdialog_is_missing() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("agents");
        fs::create_dir_all(&target).unwrap();
        let mut tried = Vec::new();
        let result = pick_directory_with(
            Some(target.to_str().unwrap()),
            Some(":0"),
            None,
            Some("KDE"),
            None,
            &mut |dialog, start| {
                tried.push((dialog, start.map(str::to_string)));
                match dialog {
                    NativeDirectoryDialog::KDialog => Err(DialogLaunchError::NotFound),
                    NativeDirectoryDialog::Zenity => Ok(DialogOutput {
                        code: Some(0),
                        stdout: format!("{}\n", target.display()).into_bytes(),
                        stderr: Vec::new(),
                    }),
                }
            },
        )
        .unwrap();
        assert_eq!(result, Some(target.to_string_lossy().into_owned()));
        assert_eq!(
            tried,
            vec![
                (
                    NativeDirectoryDialog::KDialog,
                    Some(target.to_string_lossy().into_owned())
                ),
                (
                    NativeDirectoryDialog::Zenity,
                    Some(target.to_string_lossy().into_owned())
                ),
            ]
        );
        assert_eq!(
            dialog_candidates(Some("GNOME")),
            [
                NativeDirectoryDialog::Zenity,
                NativeDirectoryDialog::KDialog
            ]
        );
    }

    #[test]
    fn operation_plan_wire_and_command_registration() {
        let dir = TempDir::new().unwrap();
        let (paths, _) = plan_fixture(&dir);
        for wire in [
            serde_json::json!({
                "kind": "sync_agents",
                "destination": "OpenCode",
                "destination_path": paths.target_dir.to_string_lossy(),
            }),
            serde_json::json!({
                "kind": "sync_agents",
                "destination": "Pi",
                "destination_path": paths.pi_target_dir.to_string_lossy(),
            }),
            serde_json::json!({"kind": "install_skills"}),
        ] {
            let request: OperationRequest = serde_json::from_value(wire.clone()).unwrap();
            let plan = compose_operation_plan(&paths, request).unwrap();
            let json = serde_json::to_value(plan).unwrap();
            assert_eq!(json["kind"], wire["kind"]);
            assert!(json.get("destination").and_then(|v| v.as_str()).is_some());
            if wire["kind"] == "install_skills" {
                assert!(json
                    .get("destination_path")
                    .and_then(|v| v.as_str())
                    .is_some());
            }
            assert!(json["rows"].is_array());
            assert!(json["rows"][0]["status"].is_string());
            if wire["kind"] == "install_skills" {
                assert!(json["rows"][0]["destination"].is_string());
                assert!(json["rows"][0]["destination_path"].is_string());
            } else {
                assert!(json["rows"][0].get("destination").is_none());
            }
        }
        assert!(include_str!("lib.rs").contains("            operation_plan,"));
        assert!(include_str!("lib.rs").contains("            list_skill_destinations,"));
        assert!(include_str!("lib.rs").contains("            add_skill_destination,"));
        assert!(include_str!("lib.rs").contains("            update_skill_destination,"));
        assert!(include_str!("lib.rs").contains("            remove_skill_destination,"));
        let source = include_str!("lib.rs");
        let start = source
            .find(".invoke_handler(tauri::generate_handler![")
            .expect("invoke handler present");
        let end = source[start..].find("])").unwrap() + start;
        let handler = &source[start..end];
        for retired in [
            "list_profiles",
            "current_profile",
            "read_profile",
            "create_profile",
            "update_profile",
            "delete_profile",
            "profile_effective",
            "profile_preview",
            "profile_apply",
            "activate_profile",
        ] {
            assert!(
                !handler.contains(retired),
                "retired Tauri profile command must not be registered: {retired}"
            );
        }
    }

    /// `Empty`: no `settings.json` → the helper surfaces
    /// `Empty` and list returns the friendly first-run
    /// message.
    #[test]
    fn compose_settings_status_empty() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);

        let resp = compose_settings_status(&paths);
        assert_eq!(
            resp,
            SettingsResponse {
                settings_file: paths.settings_file.to_string_lossy().into_owned(),
                status: SettingsStatus::Empty,
                destinations: Vec::new(),
                skill_destinations: Vec::new(),
                checkout_directory: None,
                suggestions: Vec::new(),
            }
        );
    }

    /// `Ready`: a valid checkout → the helper reports the
    /// configured path verbatim.
    #[test]
    fn compose_settings_status_ready() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(checkout.to_string_lossy().into_owned()),
        )
        .unwrap();

        let resp = compose_settings_status(&paths);
        match resp.status {
            SettingsStatus::Ready { checkout_path } => {
                assert_eq!(checkout_path, checkout.to_string_lossy());
            }
            other => panic!("expected Ready, got {other:?}"),
        }
        assert!(resp.settings_file.ends_with("settings.json"));
    }

    /// `Stale`: settings point at a missing path → helper
    /// surfaces `Stale` with banner + raw path.
    #[test]
    fn compose_settings_status_stale() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let bogus = dir.path().join("does-not-exist");
        save_settings(
            &paths.settings_file,
            &Settings::new(bogus.to_string_lossy().into_owned()),
        )
        .unwrap();

        let resp = compose_settings_status(&paths);
        match resp.status {
            SettingsStatus::Stale { banner, raw_path } => {
                assert_eq!(raw_path, bogus.to_string_lossy());
                assert!(banner.contains("does not exist"));
            }
            other => panic!("expected Stale, got {other:?}"),
        }
    }

    /// `list_agents` on a `Ready` checkout with one agent:
    /// the helper returns exactly one `AgentSummary` whose
    /// fields match the projection. No writes happen — the
    /// only file written is the markdown fixture.
    #[test]
    fn compose_agents_list_ready_projects_one_summary() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_md(
            &agents_dir,
            "helper",
            "---\ndescription: Test helper agent\nmode: subagent\nmodel: test/test-model\n---\nYou are a test helper.\n",
        );
        save_settings(
            &paths.settings_file,
            &Settings::new(checkout.to_string_lossy().into_owned()),
        )
        .unwrap();

        let resp = compose_agents_list(&paths);
        assert_eq!(resp.error, None);
        assert_eq!(resp.agents.len(), 1);
        let s = &resp.agents[0];
        assert_eq!(s.name, "helper");
        assert_eq!(s.mode, "subagent");
        assert_eq!(s.model.as_deref(), Some("test/test-model"));
        assert_eq!(s.description, "Test helper agent");
    }

    /// `list_agents` on `Empty` returns no agents and the
    /// friendly "configure one in the agenthd TUI" message.
    #[test]
    fn compose_agents_list_empty_surfaces_friendly_error() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);

        let resp = compose_agents_list(&paths);
        assert!(resp.agents.is_empty());
        let err = resp.error.expect("error must be set on Empty");
        assert!(
            err.contains("no checkout configured yet"),
            "expected first-run hint, got: {err}"
        );
    }

    /// `list_agents` on `Stale` returns no agents and the
    /// "configured checkout is unusable" message.
    #[test]
    fn compose_agents_list_stale_blocks_listing() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let bogus = dir.path().join("does-not-exist");
        save_settings(
            &paths.settings_file,
            &Settings::new(bogus.to_string_lossy().into_owned()),
        )
        .unwrap();

        let resp = compose_agents_list(&paths);
        assert!(resp.agents.is_empty());
        let err = resp.error.expect("error must be set on Stale");
        assert!(
            err.contains("configured checkout is unusable"),
            "expected Stale hint, got: {err}"
        );
    }

    /// Contract pin: the `Agent → AgentSummary` projection
    /// drops `prompt` and `permissions`. The agent built here
    /// has both populated with values that would be impossible
    /// to confuse with metadata; if the projection ever leaks
    /// them, the JSON assertion below fails first.
    #[test]
    fn projection_drops_prompt_and_permissions() {
        let agent = make_agent("helper", AgentMode::subagent);

        let summary = project_agent(&agent);
        assert_eq!(summary.name, "helper");
        assert_eq!(summary.mode, "subagent");
        assert_eq!(summary.model.as_deref(), Some("prov/helper"));
        assert_eq!(summary.description, "helper description");

        // Wire shape: JSON must not contain the prompt text or
        // any permission key. This is the strongest assertion
        // we can make without a TS schema check.
        let json = serde_json::to_value(&summary).unwrap();
        let obj = json.as_object().expect("summary must serialize to object");
        let keys: std::collections::BTreeSet<&str> = obj.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            [
                "description",
                "fallback_models",
                "mode",
                "model",
                "name"
            ]
            .into_iter()
            .collect()
        );
        let serialized = serde_json::to_string(&summary).unwrap();
        assert!(
            !serialized.contains("SECRET PROMPT"),
            "prompt must not leak into the wire payload, got: {serialized}"
        );
        assert!(
            !serialized.contains("bash") && !serialized.contains("read"),
            "permission keys must not leak into the wire payload, got: {serialized}"
        );
    }

    /// End-to-end JSON pin: a `Ready` checkout with one agent
    /// produces a `SettingsResponse` and `AgentsList` whose
    /// serialized JSON carries no leak surface — no prompt,
    /// no permission keys, no extra fields.
    #[test]
    fn ready_checkout_json_has_no_prompt_or_permission_leak() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        let md = "---\ndescription: holds secrets\nmode: subagent\nmodel: test/test-model\npermission:\n  bash: allow\n  edit: deny\n---\nTOP SECRET PROMPT body\n";
        write_md(&agents_dir, "secret-keeper", md);
        save_settings(
            &paths.settings_file,
            &Settings::new(checkout.to_string_lossy().into_owned()),
        )
        .unwrap();

        let settings = compose_settings_status(&paths);
        // Schema pin on settings payload: top-level keys are
        // exactly the Settings projection fields (settings_file,
        // status, destinations, checkout_directory, suggestions);
        // the Ready arm carries only `checkout_path`; nothing else
        // can leak prompt or permission data.
        let value = serde_json::to_value(&settings).unwrap();
        let obj = value.as_object().unwrap();
        assert_eq!(
            obj.keys()
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>(),
            [
                "checkout_directory",
                "destinations",
                "settings_file",
                "skill_destinations",
                "status",
                "suggestions",
            ]
            .into_iter()
            .collect()
        );
        assert!(!value.to_string().contains("TOP SECRET PROMPT"));
        assert!(!value.to_string().contains("permission"));

        let list = compose_agents_list(&paths);
        // Sanity: the fixture must parse; otherwise this
        // test is checking the schema of an error envelope
        // and not the Ready path. Fail loudly with the
        // exact error message if the fixture is malformed.
        assert!(
            list.error.is_none(),
            "fixture must parse cleanly, got error: {:?}",
            list.error
        );
        let value = serde_json::to_value(&list).unwrap();
        let obj = value.as_object().unwrap();
        assert_eq!(
            obj.keys()
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>(),
            ["agents", "error"].into_iter().collect()
        );
        let arr = obj["agents"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        let summary_keys: std::collections::BTreeSet<&str> = arr[0]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            summary_keys,
            [
                "description",
                "fallback_models",
                "mode",
                "model",
                "name"
            ]
            .into_iter()
            .collect()
        );

        // Negative pin: `prompt` and `permissions` must not
        // appear as keys anywhere in the agents payload, even
        // nested (they should not be present at all in
        // `AgentSummary`, but pinning the keys is the
        // strongest static guarantee we can make from Rust).
        let payload = serde_json::to_string(&list).unwrap();
        assert!(
            !payload.contains("\"prompt\"") && !payload.contains("\"permissions\""),
            "wire payload must not reference `prompt` or `permissions` keys, got: {payload}"
        );
    }

    // ---------- apply_checkout (GUI Settings mutation) ----------

    /// Write a tiny starter `.md` so `list_canonical_agents`
    /// produces a non-empty `AgentSummary` after the apply.
    fn write_minimal_agent(agents_dir: &std::path::Path, name: &str) {
        let body = format!(
            "---\ndescription: {name} helper\nmode: subagent\nmodel: test/{name}\n---\nYou are a test {name}.\n"
        );
        fs::write(agents_dir.join(format!("{name}.md")), body).unwrap();
    }

    /// End-to-end happy path: a valid checkout path is
    /// persisted, the Settings helper now reports `Ready` for
    /// that path, and the Agents helper enumerates the
    /// `.md` files inside it. Mirrors what the GUI does on a
    /// successful Save → refresh both: same composition
    /// helpers, same data path.
    #[test]
    fn compose_apply_checkout_valid_persists_and_recomposes_settings_and_agents() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout-a");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_minimal_agent(&agents_dir, "helper");

        let resolved = compose_apply_checkout(&paths, &checkout.to_string_lossy()).unwrap();
        assert_eq!(resolved, checkout.to_string_lossy());

        // Settings must report Ready with the new checkout.
        let settings = compose_settings_status(&paths);
        match settings.status {
            SettingsStatus::Ready { checkout_path } => {
                assert_eq!(checkout_path, checkout.to_string_lossy());
            }
            other => panic!("expected Ready after apply, got {other:?}"),
        }

        // Agents must list the single fixture we wrote.
        let list = compose_agents_list(&paths);
        assert_eq!(list.error, None);
        assert_eq!(list.agents.len(), 1);
        assert_eq!(list.agents[0].name, "helper");
    }

    /// Switching between two checkouts (different agents in
    /// each) recomposes the Agents list to match the new
    /// checkout, not the old one. This is the precise behavior
    /// the GUI depends on after Save.
    #[test]
    fn compose_apply_checkout_switching_checkouts_recomposes_agents() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);

        let checkout_a = dir.path().join("checkout-a");
        let agents_a = checkout_a.join("agents");
        fs::create_dir_all(&agents_a).unwrap();
        write_minimal_agent(&agents_a, "alpha");

        compose_apply_checkout(&paths, &checkout_a.to_string_lossy()).unwrap();
        let list_a = compose_agents_list(&paths);
        assert_eq!(list_a.agents.len(), 1);
        assert_eq!(list_a.agents[0].name, "alpha");

        let checkout_b = dir.path().join("checkout-b");
        let agents_b = checkout_b.join("agents");
        fs::create_dir_all(&agents_b).unwrap();
        write_minimal_agent(&agents_b, "beta");
        write_minimal_agent(&agents_b, "gamma");

        compose_apply_checkout(&paths, &checkout_b.to_string_lossy()).unwrap();
        let list_b = compose_agents_list(&paths);
        assert_eq!(list_b.error, None);
        assert_eq!(list_b.agents.len(), 2);
        let names: Vec<&str> = list_b.agents.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["beta", "gamma"]);
    }

    /// Empty input → exact TUI error text, no settings.json
    /// written, original canonical_dir preserved. The GUI must
    /// show the same message the TUI shows so the user gets
    /// identical feedback in both modes.
    #[test]
    fn compose_apply_checkout_empty_input_is_rejected_byte_exact() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        // Seed a valid prior settings file so the failing
        // apply can be checked against a known good baseline.
        let prior = dir.path().join("prior-checkout");
        fs::create_dir_all(prior.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(prior.to_string_lossy().into_owned()),
        )
        .unwrap();
        let prior_settings_bytes = fs::read(&paths.settings_file).unwrap();
        let before_paths = paths.clone();

        let err = compose_apply_checkout(&paths, "   ").unwrap_err();
        assert_eq!(err, "checkout path is empty; type the absolute path");

        // settings.json on disk is byte-for-byte the prior file.
        let after_bytes = fs::read(&paths.settings_file).unwrap();
        assert_eq!(
            after_bytes, prior_settings_bytes,
            "empty input must not rewrite settings.json"
        );
        assert_eq!(
            paths, before_paths,
            "empty input must not mutate the caller's Paths"
        );
    }

    /// Relative path → exact TUI error text, no settings.json
    /// written, original canonical_dir preserved.
    #[test]
    fn compose_apply_checkout_relative_input_is_rejected_byte_exact() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let prior = dir.path().join("prior-checkout");
        fs::create_dir_all(prior.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(prior.to_string_lossy().into_owned()),
        )
        .unwrap();
        let prior_bytes = fs::read(&paths.settings_file).unwrap();
        let before = paths.clone();

        let input = "relative/path";
        let err = compose_apply_checkout(&paths, input).unwrap_err();
        assert_eq!(err, "`relative/path` is not an absolute path");

        let after_bytes = fs::read(&paths.settings_file).unwrap();
        assert_eq!(after_bytes, prior_bytes);
        assert_eq!(paths, before);
    }

    /// Non-existent absolute path → validator's "does not
    /// exist" message, settings.json untouched, original
    /// canonical_dir preserved.
    #[test]
    fn compose_apply_checkout_nonexistent_path_is_rejected_byte_exact() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let prior = dir.path().join("prior-checkout");
        fs::create_dir_all(prior.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(prior.to_string_lossy().into_owned()),
        )
        .unwrap();
        let prior_bytes = fs::read(&paths.settings_file).unwrap();
        let before = paths.clone();

        let missing = dir.path().join("does-not-exist");
        let err = compose_apply_checkout(&paths, &missing.to_string_lossy()).unwrap_err();
        assert!(
            err.contains("does not exist"),
            "validator message must surface verbatim, got: {err}"
        );

        let after_bytes = fs::read(&paths.settings_file).unwrap();
        assert_eq!(after_bytes, prior_bytes);
        assert_eq!(paths, before);
    }

    /// Path exists but lacks an `agents/` subdir → validator's
    /// "does not exist" / "`agents/` does not exist" message,
    /// settings.json untouched, original canonical_dir
    /// preserved.
    #[test]
    fn compose_apply_checkout_missing_agents_subdir_is_rejected_byte_exact() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let prior = dir.path().join("prior-checkout");
        fs::create_dir_all(prior.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(prior.to_string_lossy().into_owned()),
        )
        .unwrap();
        let prior_bytes = fs::read(&paths.settings_file).unwrap();
        let before = paths.clone();

        // Directory exists, but has no `agents/` child.
        let bogus = dir.path().join("no-agents-child");
        fs::create_dir_all(&bogus).unwrap();
        let err = compose_apply_checkout(&paths, &bogus.to_string_lossy()).unwrap_err();
        assert!(
            err.contains("agents"),
            "validator must surface the missing agents/ message, got: {err}"
        );

        let after_bytes = fs::read(&paths.settings_file).unwrap();
        assert_eq!(after_bytes, prior_bytes);
        assert_eq!(paths, before);
    }

    /// Write failure → `write settings: …` prefix surfaces
    /// verbatim, settings.json is byte-for-byte the prior file,
    /// and the caller's `Paths` is unchanged. We force the
    /// failure by making `paths.settings_file`'s parent a
    /// regular file: `save_settings` → `write_target` tries to
    /// `mkdir -p` that parent and fails on the non-directory.
    #[test]
    fn compose_apply_checkout_write_failure_is_rejected_byte_exact() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let prior = dir.path().join("prior-checkout");
        fs::create_dir_all(prior.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(prior.to_string_lossy().into_owned()),
        )
        .unwrap();
        let prior_bytes = fs::read(&paths.settings_file).unwrap();
        let before = paths.clone();

        // Replace `paths.settings_file` with a path whose
        // parent is a regular file, so `write_target`'s
        // `create_dir_all(parent)` cannot land the temp file.
        let blocker = dir.path().join("blocker");
        fs::write(&blocker, b"not a directory").unwrap();
        let blocked_paths = Paths {
            settings_file: blocker.join("settings.json"),
            ..paths.clone()
        };

        let valid = dir.path().join("valid-checkout");
        fs::create_dir_all(valid.join("agents")).unwrap();
        let err = compose_apply_checkout(&blocked_paths, &valid.to_string_lossy()).unwrap_err();
        assert!(
            err.starts_with("write settings: "),
            "save error must carry the write settings: prefix, got: {err}"
        );

        // The original `paths.settings_file` on disk is still
        // the seeded prior file; the blocked file does not
        // exist either (mkdir failed before any byte hit disk).
        let after_bytes = fs::read(&paths.settings_file).unwrap();
        assert_eq!(after_bytes, prior_bytes);
        assert!(!blocker.join("settings.json").exists());
        assert_eq!(paths, before);
    }

    /// Symlink at the root → validator refuses with a
    /// symlink-aware message, settings.json untouched, original
    /// canonical_dir preserved. Gated to Unix because the
    /// symlink primitives differ by platform.
    #[cfg(unix)]
    #[test]
    fn compose_apply_checkout_symlinked_root_is_rejected_byte_exact() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let prior = dir.path().join("prior-checkout");
        fs::create_dir_all(prior.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(prior.to_string_lossy().into_owned()),
        )
        .unwrap();
        let prior_bytes = fs::read(&paths.settings_file).unwrap();
        let before = paths.clone();

        let target = dir.path().join("target");
        fs::create_dir_all(target.join("agents")).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let err = compose_apply_checkout(&paths, &link.to_string_lossy()).unwrap_err();
        assert!(
            err.contains("symlink"),
            "validator must surface the symlink refusal, got: {err}"
        );

        let after_bytes = fs::read(&paths.settings_file).unwrap();
        assert_eq!(after_bytes, prior_bytes);
        assert_eq!(paths, before);
    }

    // ---------- editor: load_agent_for_edit / save_agent_edit ----------
    //
    // The GUI editor is a thin pair over `agenthd::store::load_agent_for_edit`
    // + `workflows::save_agent`. The helpers here add the GUI-only
    // preconditions (resolved `checkout_path` matches the open-time
    // one, existing edit file still exists) on top of the lib's
    // fail-closed seam. The tests below pin each precondition and the
    // round-trip through the wire DTOs.

    /// Build a ready `Paths` + seeded checkout + applied
    /// `settings.json` so the editor helpers see a `Ready`
    /// checkout. The returned `Paths` is **raw** — it comes
    /// straight out of `Paths::resolve(...)` so its
    /// `canonical_dir` still points at the historical default
    /// `<agenthd_root>/agents`. The configured checkout lives
    /// at `<tmpdir>/checkout`, distinct from the default,
    /// and `settings.json` points at it. The helper also
    /// optionally seeds a same-named `<name>.md` at the
    /// DEFAULT canonical dir so the editor tests can assert
    /// the helper never reads or writes through the
    /// default — only the configured checkout.
    ///
    /// This mirrors the runtime shape: `#[tauri::command]`
    /// helpers call `Paths::from_env()` which yields the
    /// same raw `Paths` (canonical_dir = default), and the
    /// composition helpers MUST resolve `Ready` and derive a
    /// scoped `Paths` themselves. Pre-applying
    /// `paths.with_settings(...)` here would mask the P1
    /// runtime bug this regression test pins.
    fn ready_paths_with_seed_agent(
        dir: &TempDir,
        configured_name: &str,
        configured_body: &str,
    ) -> Paths {
        let paths = paths_in(dir);
        // Configured checkout, distinct from
        // `<agenthd_root>/agents`.
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_md(&agents_dir, configured_name, configured_body);

        // Optional decoy at the default canonical dir: a
        // same-named `<name>.md` the editor MUST NOT read or
        // write through. If the helper used the input
        // `paths.canonical_dir` directly, this decoy would
        // be the file it operates on, which is the P1 bug.
        let decoy_agents = paths.canonical_dir.clone();
        fs::create_dir_all(&decoy_agents).unwrap();
        write_md(
            &decoy_agents,
            configured_name,
            "---\ndescription: decoy at default\nmode: subagent\n---\nDECOY body — must not be loaded or saved\n",
        );

        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings).unwrap();
        // Return raw `Paths` (canonical_dir = default). Do
        // NOT call `with_settings` here.
        paths
    }

    #[test]
    fn editor_crud_scopes_raw_paths_and_preserves_targets_and_manifests() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let source = dir.path().join("checkout/agents");
        fs::create_dir_all(&paths.target_dir).unwrap();
        fs::create_dir_all(&paths.pi_target_dir).unwrap();
        fs::write(paths.target_dir.join("scout.md"), "installed opencode").unwrap();
        fs::write(paths.pi_target_dir.join("scout.md"), "installed pi").unwrap();
        fs::write(&paths.state_file, "state sentinel").unwrap();
        let settings_before = fs::read(&paths.settings_file).unwrap();
        let decoy_before = fs::read(paths.canonical_dir.join("scout.md")).unwrap();
        let (mut dto, context) = compose_load_new_agent_for_edit(&paths, "fresh").unwrap();
        assert_eq!(
            dto,
            project_agent_to_dto(agenthd::agent::Agent::new_default("fresh".into()).unwrap())
        );
        assert_eq!(context.original_name, None);
        assert_eq!(context.prior_hash, None);
        let wire = serde_json::to_value(&context).unwrap();
        assert!(wire["original_name"].is_null());
        assert!(wire["prior_hash"].is_null());
        assert!(!source.join("fresh.md").exists());
        dto.description = "created".into();
        dto.prompt = "body".into();
        compose_save_agent_edit(&paths, context.clone(), dto.clone()).unwrap();
        assert!(compose_save_agent_edit(&paths, context, dto)
            .unwrap_err()
            .contains("overwrite existing"));
        let (mut dto, context) = compose_load_agent_for_edit(&paths, "fresh").unwrap();
        dto.description = "edited".into();
        compose_save_agent_edit(&paths, context, dto).unwrap();
        let (mut dto, context) = compose_load_agent_for_edit(&paths, "fresh").unwrap();
        dto.name = "renamed".into();
        compose_save_agent_edit(&paths, context, dto).unwrap();
        assert!(!source.join("fresh.md").exists());
        let (_, context) = compose_load_agent_for_edit(&paths, "renamed").unwrap();
        compose_delete_agent_edit(&paths, context.clone()).unwrap();
        compose_delete_agent_edit(&paths, context).unwrap(); // Root NotFound is success.
        assert!(!source.join("renamed.md").exists());
        let (_, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
        compose_delete_agent_edit(&paths, context).unwrap();
        assert_eq!(
            fs::read(paths.canonical_dir.join("scout.md")).unwrap(),
            decoy_before
        );
        assert!(!paths.canonical_dir.join("fresh.md").exists());
        assert!(!paths.canonical_dir.join("renamed.md").exists());
        assert_eq!(fs::read(&paths.settings_file).unwrap(), settings_before);
        assert_eq!(
            fs::read_to_string(&paths.state_file).unwrap(),
            "state sentinel"
        );
        assert_eq!(
            fs::read_to_string(paths.target_dir.join("scout.md")).unwrap(),
            "installed opencode"
        );
        assert_eq!(
            fs::read_to_string(paths.pi_target_dir.join("scout.md")).unwrap(),
            "installed pi"
        );
    }

    #[test]
    fn editor_new_rejects_mixed_context_and_invalid_name() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        assert!(compose_load_new_agent_for_edit(&paths, "../escape").is_err());
        let (mut dto, context) = compose_load_new_agent_for_edit(&paths, "fresh").unwrap();
        dto.description = "x".into();
        dto.prompt = "body".into();
        for (original_name, prior_hash) in
            [(Some("scout".into()), None), (None, Some("a".repeat(64)))]
        {
            let mixed = AgentEditContext {
                original_name,
                prior_hash,
                ..context.clone()
            };
            assert!(compose_save_agent_edit(&paths, mixed.clone(), dto.clone())
                .unwrap_err()
                .contains("incomplete"));
            assert!(compose_delete_agent_edit(&paths, mixed)
                .unwrap_err()
                .contains("incomplete"));
        }
        assert!(compose_delete_agent_edit(&paths, context)
            .unwrap_err()
            .contains("unsaved new"));
        assert!(!dir.path().join("checkout/agents/fresh.md").exists());
    }

    #[test]
    fn editor_rename_and_delete_reject_stale_hash_and_collisions() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let source = dir.path().join("checkout/agents/scout.md");
        let (mut dto, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
        dto.name = "renamed".into();
        let drift = "---\ndescription: external\nmode: subagent\n---\nexternal body\n";
        fs::write(&source, drift).unwrap();
        assert!(
            compose_save_agent_edit(&paths, context.clone(), dto.clone())
                .unwrap_err()
                .contains("changed on disk")
        );
        assert!(compose_delete_agent_edit(&paths, context)
            .unwrap_err()
            .contains("changed on disk"));
        assert_eq!(fs::read_to_string(&source).unwrap(), drift);
        assert!(!dir.path().join("checkout/agents/renamed.md").exists());
        let (_, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
        let destination = dir.path().join("checkout/agents/renamed.md");
        fs::write(&destination, "occupied").unwrap();
        let err = compose_save_agent_edit(&paths, context, dto).unwrap_err();
        assert!(err.starts_with("rename:"), "root workflow error: {err}");
        assert_eq!(fs::read_to_string(&source).unwrap(), drift);
        assert_eq!(fs::read_to_string(destination).unwrap(), "occupied");
    }

    #[test]
    fn editor_rename_invalid_material_keeps_original_without_destination() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let source = dir.path().join("checkout/agents/scout.md");
        let before = fs::read(&source).unwrap();
        let (mut dto, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
        dto.name = "renamed".into();
        dto.description.clear();
        assert_eq!(
            compose_save_agent_edit(&paths, context, dto).unwrap_err(),
            "save: description must not be empty"
        );
        assert!(
            source.is_file(),
            "invalid rename must keep the original file"
        );
        assert_eq!(fs::read(&source).unwrap(), before);
        assert!(
            !dir.path().join("checkout/agents/renamed.md").exists(),
            "invalid rename must not create the destination"
        );
    }

    #[test]
    fn editor_all_mutations_reject_checkout_drift_or_missing_source() {
        for failure in ["changed", "empty", "stale"] {
            let dir = TempDir::new().unwrap();
            let paths = ready_paths_with_seed_agent(
                &dir,
                "scout",
                "---\ndescription: x\nmode: subagent\n---\nbody\n",
            );
            let (dto, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
            let (mut new_dto, new_context) =
                compose_load_new_agent_for_edit(&paths, "fresh").unwrap();
            new_dto.description = "x".into();
            new_dto.prompt = "body".into();
            let source = dir.path().join("checkout/agents/scout.md");
            let before = fs::read(&source).unwrap();
            let other = dir.path().join("other");
            fs::create_dir_all(other.join("agents")).unwrap();
            fs::write(other.join("agents/scout.md"), "homonym").unwrap();
            match failure {
                "changed" => save_settings(
                    &paths.settings_file,
                    &Settings::new(other.to_string_lossy().into_owned()),
                )
                .unwrap(),
                "empty" => fs::remove_file(&paths.settings_file).unwrap(),
                _ => fs::remove_dir_all(dir.path().join("checkout/agents")).unwrap(),
            }
            let mut rename = dto.clone();
            rename.name = "renamed".into();
            assert!(compose_save_agent_edit(&paths, context.clone(), dto).is_err());
            assert!(compose_save_agent_edit(&paths, context.clone(), rename).is_err());
            assert!(compose_delete_agent_edit(&paths, context).is_err());
            assert!(compose_save_agent_edit(&paths, new_context, new_dto).is_err());
            assert!(
                compose_load_new_agent_for_edit(&paths, "fresh").is_err() || failure == "changed"
            );
            if failure != "stale" {
                assert_eq!(fs::read(source).unwrap(), before);
            }
            assert_eq!(
                fs::read_to_string(other.join("agents/scout.md")).unwrap(),
                "homonym"
            );
            assert!(!other.join("agents/fresh.md").exists());
            assert!(!dir.path().join("checkout/agents/fresh.md").exists());
            assert!(!dir.path().join("checkout/agents/renamed.md").exists());
        }
    }

    /// Happy path round-trip: load a starter, then save an
    /// edited version. The wire DTO must carry every field
    /// (`name`, `description`, `mode`, `model`, `prompt`, full
    /// permissions map) and the lib must render the edited
    /// material to disk.
    #[test]
    fn editor_round_trip_load_then_save_persists_edited_bytes() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: original description\nmode: subagent\nmodel: prov/orig#high\nfallbackModels: [\"minimax/MiniMax-M4\", \"prov/orig#high\"]\npermission:\n  bash: ask\n  edit: deny\n---\noriginal prompt body\n",
        );
        let checkout = dir.path().join("checkout");

        let (dto, context) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        assert_eq!(dto.name, "scout");
        assert_eq!(dto.description, "original description");
        assert_eq!(dto.mode, "subagent");
        assert_eq!(dto.model.as_deref(), Some("prov/orig#high"));
        assert_eq!(
            dto.fallback_models,
            Some(vec![
                "minimax/MiniMax-M4".to_string(),
                "prov/orig#high".to_string(),
            ])
        );
        assert_eq!(dto.prompt, "original prompt body");
        assert_eq!(dto.permissions.get("bash").map(String::as_str), Some("ask"));
        assert_eq!(
            dto.permissions.get("edit").map(String::as_str),
            Some("deny")
        );
        // Context carries the open-time checkout + name + hash.
        assert!(context.checkout_path.ends_with("checkout"));
        assert_eq!(context.original_name.as_deref(), Some("scout"));
        assert_eq!(context.prior_hash.as_ref().unwrap().len(), 64);

        // Now edit every field the editor exposes and save.
        let mut edited = dto.clone();
        edited.description = "edited description".to_string();
        edited.mode = "primary".to_string();
        edited.model = Some("prov/new".to_string());
        edited.prompt = "edited prompt body".to_string();
        edited
            .permissions
            .insert("bash".to_string(), "allow".to_string());
        edited
            .permissions
            .insert("edit".to_string(), "allow".to_string());

        let saved = compose_save_agent_edit(&paths, context, edited).expect("save must succeed");
        assert_eq!(saved, "scout");

        // Reload via the lib directly so we see what landed
        // on disk, independent of any helper-specific
        // projection. Build a scoped `Paths` whose
        // `canonical_dir` points at the configured checkout
        // — using the raw input `paths` would read from the
        // default `<agenthd_root>/agents` (the decoy dir),
        // which is exactly what the P1 bug would do.
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        let scoped = paths.clone().with_settings(&settings).unwrap();
        let (reloaded, prior_hash) = agenthd::store::load_agent_for_edit(&scoped, "scout").unwrap();
        assert_eq!(reloaded.description, "edited description");
        assert_eq!(reloaded.mode, agenthd::agent::Mode::primary);
        assert_eq!(reloaded.model.as_deref(), Some("prov/new"));
        assert_eq!(
            reloaded.fallback_models,
            vec!["minimax/MiniMax-M4", "prov/orig#high"]
        );
        assert_eq!(reloaded.prompt, "edited prompt body");
        assert_eq!(
            reloaded.permissions.get("bash"),
            Some(&agenthd::agent::PermissionAction::Allow)
        );
        assert_eq!(
            reloaded.permissions.get("edit"),
            Some(&agenthd::agent::PermissionAction::Allow)
        );
        assert_eq!(prior_hash.len(), 64);

        // P1 regression: the configured checkout now carries
        // the edited bytes; the default canonical_dir (where
        // the decoy lives) is byte-identical to the decoy
        // that was seeded — i.e., the helper never read or
        // wrote through it.
        let decoy_path = paths.canonical_dir.join("scout.md");
        let decoy_bytes = fs::read_to_string(&decoy_path).unwrap();
        assert!(
            decoy_bytes.contains("DECOY body"),
            "default canonical_dir must not have been overwritten by save, got: {decoy_bytes}"
        );
    }

    /// `load_agent_for_edit` on an `Empty` settings file must
    /// refuse — opening the editor when there is no
    /// configured checkout is a user-error, not a phantom
    /// fallback to the local default.
    #[test]
    fn editor_load_refuses_empty_settings() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        // Seed the canonical file so the load would otherwise
        // succeed at the parser level; the empty-settings
        // gate must fire first.
        write_md(
            &checkout.join("agents"),
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );

        let err = compose_load_agent_for_edit(&paths, "scout").unwrap_err();
        assert!(
            err.contains("configure a checkout first"),
            "expected empty-settings guidance, got: {err}"
        );
    }

    /// `load_agent_for_edit` on a missing agent file must
    /// surface a real `load_agent_for_edit` error (NOT an
    /// empty-settings or stale-checkout message). The error
    /// text must mention the requested file so the user can
    /// figure out why the open failed.
    #[test]
    fn editor_load_refuses_missing_agent_file() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        fs::create_dir_all(checkout.join("agents")).unwrap();
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings).unwrap();
        let paths = paths.with_settings(&settings).unwrap();

        let err = compose_load_agent_for_edit(&paths, "ghost").unwrap_err();
        assert!(
            err.contains("ghost.md"),
            "expected missing-file error to name the file, got: {err}"
        );
    }

    /// Rename delegates to the root workflow using the captured context.
    #[test]
    fn editor_save_delegates_name_change_to_workflow() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let (mut dto, context) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        dto.name = "renamed".to_string();

        let captured_hash = context.prior_hash.clone();
        assert_eq!(
            compose_save_agent_edit(&paths, context, dto).unwrap(),
            "renamed"
        );
        assert!(!dir.path().join("checkout/agents/scout.md").exists());
        let (_, renamed_context) = compose_load_agent_for_edit(&paths, "renamed").unwrap();
        assert!(captured_hash.is_some());
        assert!(renamed_context.prior_hash.is_some());
    }

    /// `save_agent_edit` must refuse when the canonical file
    /// has been removed between open and save. The
    /// "no-silent-create" guarantee: the editor must not
    /// convert a removed-target edit into a fresh
    /// `<name>.md`.
    #[test]
    fn editor_save_rejects_when_canonical_disappeared() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let checkout = dir.path().join("checkout");
        let (dto, context) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        fs::remove_file(checkout.join("agents").join("scout.md")).unwrap();

        let mut rename = dto.clone();
        rename.name = "renamed".into();
        assert!(compose_save_agent_edit(&paths, context.clone(), rename)
            .unwrap_err()
            .contains("no longer exists on disk"));
        assert!(!checkout.join("agents/renamed.md").exists());
        let err = compose_save_agent_edit(&paths, context, dto).unwrap_err();
        assert!(
            err.contains("no longer exists on disk"),
            "expected missing-canonical refusal, got: {err}"
        );
        // No new file was created. Both the configured
        // checkout and the default canonical_dir stay
        // empty (the configured one was the one we
        // deleted, and we never wrote to the default).
        assert!(
            !checkout.join("agents").join("scout.md").exists(),
            "save must not create a fresh file when canonical disappeared"
        );
        // The default canonical_dir must also stay
        // untouched: only the decoy the helper seeded
        // is there, untouched.
        let decoy = paths.canonical_dir.join("scout.md");
        if decoy.exists() {
            let bytes = fs::read_to_string(&decoy).unwrap();
            assert!(
                bytes.contains("DECOY body"),
                "default canonical_dir must not be written, got: {bytes}"
            );
        }
    }

    /// `save_agent_edit` with a `prior_hash` that no longer
    /// matches the live file (someone edited it under the
    /// editor) must surface the standard
    /// "`...` changed on disk" error from
    /// `workflows::save_agent` / `save_canonical`. The lib is
    /// the single source of truth for this check; the helper
    /// just hands the context through.
    #[test]
    fn editor_save_propagates_stale_write_error() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let checkout = dir.path().join("checkout");
        let (dto, context) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        // External writer mutates the configured canonical
        // file (the helper's actual write target). Mutating
        // `paths.canonical_dir` (the default) would silently
        // leave the helper's stale-check valid against the
        // decoy and miss the real bug surface.
        let canonical = checkout.join("agents").join("scout.md");
        let original = fs::read_to_string(&canonical).unwrap();
        fs::write(&canonical, original.replace("body\n", "tampered\n")).unwrap();

        let err = compose_save_agent_edit(&paths, context, dto).unwrap_err();
        assert!(
            err.contains("changed on disk"),
            "expected stale-write error from the lib, got: {err}"
        );
    }

    /// A legacy GUI payload predates `fallback_models`. Deserializing it
    /// must not be confused with an explicit `[]`: an edit (here a
    /// rename) must inherit the existing fallback list from the file.
    #[test]
    fn editor_save_legacy_payload_without_fallback_models_preserves_existing_list() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\nmodel: prov/orig#high\nfallbackModels: [\"minimax/MiniMax-M4\", \"prov/orig#high\"]\n---\nbody\n",
        );
        let checkout = dir.path().join("checkout");
        let (_, context) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        let legacy: AgentEditDto = serde_json::from_value(serde_json::json!({
            "name": "renamed",
            "description": "x",
            "mode": "subagent",
            "model": "prov/orig#high",
            "prompt": "body",
            "permissions": {}
        }))
        .expect("legacy payload without fallback_models must deserialize");

        compose_save_agent_edit(&paths, context, legacy).expect("rename must succeed");

        let text = fs::read_to_string(checkout.join("agents/renamed.md")).unwrap();
        let saved = Agent::parse("renamed", &text).unwrap();
        assert_eq!(
            saved.fallback_models,
            vec!["minimax/MiniMax-M4", "prov/orig#high"]
        );
    }

    /// The legacy omission path must inherit only from the snapshot named
    /// by `prior_hash`. If the file changed before the resolver read it,
    /// the snapshot is not the editor's snapshot and the read must fail
    /// with the workflow's stale wording instead of returning B's list.
    #[test]
    fn resolve_fallback_models_rejects_snapshot_hash_mismatch() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: A\nmode: subagent\nmodel: prov/a#high\nfallbackModels: [\"a/model\"]\n---\nbody a\n",
        );
        let checkout = dir.path().join("checkout");
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        let scoped = paths.clone().with_settings(&settings).unwrap();
        let (_, context) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        fs::write(
            checkout.join("agents/scout.md"),
            "---\ndescription: B\nmode: subagent\nmodel: prov/b#high\nfallbackModels: [\"b/model\"]\n---\nbody b\n",
        )
        .unwrap();

        let err = resolve_fallback_models(&scoped, &context, None).unwrap_err();

        assert_eq!(
            err,
            format!(
                "`{}` changed on disk since this edit started; reload to pick up the latest version",
                checkout.join("agents/scout.md").display()
            )
        );
    }

    /// Renaming with an invalid new fallback must fail before `save_agent`
    /// renames: the original file stays put and no destination is created.
    #[test]
    fn editor_save_invalid_fallback_rename_keeps_original_without_destination() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\nmodel: prov/orig#high\nfallbackModels: [\"minimax/MiniMax-M4\"]\n---\nbody\n",
        );
        let checkout = dir.path().join("checkout");
        let (_, context) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        let invalid: AgentEditDto = serde_json::from_value(serde_json::json!({
            "name": "renamed",
            "description": "x",
            "mode": "subagent",
            "model": "prov/orig#high",
            "fallback_models": ["p/m#"],
            "prompt": "body",
            "permissions": {}
        }))
        .expect("payload must deserialize");

        let err = compose_save_agent_edit(&paths, context, invalid).unwrap_err();

        assert!(
            err.contains("fallback model") && err.contains("#variant"),
            "expected a fallback-grammar error, got: {err}"
        );
        assert!(
            checkout.join("agents/scout.md").is_file(),
            "original file must remain after the rejected rename"
        );
        assert!(
            !checkout.join("agents/renamed.md").exists(),
            "rejected rename must not create the destination"
        );
    }

    /// An explicit `[]` is a real edit: it clears the fallback list.
    #[test]
    fn editor_save_explicit_empty_fallback_models_clears_existing_list() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\nmodel: prov/orig#high\nfallbackModels: [\"minimax/MiniMax-M4\", \"prov/orig#high\"]\n---\nbody\n",
        );
        let checkout = dir.path().join("checkout");
        let (_, context) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        let cleared: AgentEditDto = serde_json::from_value(serde_json::json!({
            "name": "scout",
            "description": "x",
            "mode": "subagent",
            "model": "prov/orig#high",
            "fallback_models": [],
            "prompt": "body",
            "permissions": {}
        }))
        .expect("explicit empty list must deserialize");

        compose_save_agent_edit(&paths, context, cleared).expect("save must succeed");

        let text = fs::read_to_string(checkout.join("agents/scout.md")).unwrap();
        let saved = Agent::parse("scout", &text).unwrap();
        assert!(saved.fallback_models.is_empty());
        assert!(!text.contains("fallbackModels"));
    }

    /// A legacy payload for a new agent has no existing list to inherit,
    /// so the new file starts with no fallbacks.
    #[test]
    fn editor_save_legacy_payload_for_new_agent_starts_without_fallbacks() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let checkout = dir.path().join("checkout");
        let (_, context) =
            compose_load_new_agent_for_edit(&paths, "fresh").expect("new load must succeed");

        let legacy: AgentEditDto = serde_json::from_value(serde_json::json!({
            "name": "fresh",
            "description": "fresh",
            "mode": "subagent",
            "model": null,
            "prompt": "body",
            "permissions": {}
        }))
        .expect("legacy payload without fallback_models must deserialize");

        compose_save_agent_edit(&paths, context, legacy).expect("create must succeed");

        let text = fs::read_to_string(checkout.join("agents/fresh.md")).unwrap();
        let saved = Agent::parse("fresh", &text).unwrap();
        assert!(saved.fallback_models.is_empty());
    }

    /// The omission path reads the existing file to inherit fallbacks.
    /// That read must not weaken the stale-write guard: the save still
    /// fails when the file changed after the editor opened.
    #[test]
    fn editor_save_legacy_payload_still_rejects_stale_file() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\nmodel: prov/orig#high\nfallbackModels: [\"minimax/MiniMax-M4\"]\n---\nbody\n",
        );
        let checkout = dir.path().join("checkout");
        let (_, context) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        let canonical = checkout.join("agents/scout.md");
        let original = fs::read_to_string(&canonical).unwrap();
        fs::write(&canonical, original.replace("body\n", "tampered\n")).unwrap();

        let legacy: AgentEditDto = serde_json::from_value(serde_json::json!({
            "name": "scout",
            "description": "x",
            "mode": "subagent",
            "model": "prov/orig#high",
            "prompt": "body",
            "permissions": {}
        }))
        .expect("legacy payload without fallback_models must deserialize");

        let err = compose_save_agent_edit(&paths, context, legacy).unwrap_err();
        assert!(
            err.contains("changed on disk"),
            "expected stale-write error, got: {err}"
        );
    }

    /// `save_agent_edit` must refuse when the configured
    /// checkout changed between open and save. This is the
    /// "homonymous agent in another repo" guard: a draft the
    /// user opened against checkout A must not land in
    /// checkout B when checkout B already has a different
    /// agent with the same name (or even the same name but
    /// different content — same outcome, surface an error).
    #[test]
    fn editor_save_rejects_when_checkout_switched() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let (dto, context) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        // Switch the configured checkout to a different
        // directory. The save must refuse because the
        // open-time `checkout_path` no longer matches.
        let other = dir.path().join("other-checkout");
        fs::create_dir_all(other.join("agents")).unwrap();
        save_settings(
            &paths.settings_file,
            &Settings::new(other.to_string_lossy().into_owned()),
        )
        .unwrap();

        let err = compose_save_agent_edit(&paths, context, dto).unwrap_err();
        assert!(
            err.contains("configured checkout changed"),
            "expected checkout-switch refusal, got: {err}"
        );
    }

    /// `save_agent_edit` with an empty context must be
    /// refused up front so a buggy frontend cannot sneak
    /// past the ready-checkout gate. The error message
    /// mentions every required context field.
    #[test]
    fn editor_save_rejects_empty_context() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        let (dto, _ctx) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");

        let empty_ctx = AgentEditContext {
            checkout_path: String::new(),
            original_name: Some(dto.name.clone()),
            prior_hash: Some("a".repeat(64)),
            profile_id: String::new(),
            profile_revision: String::new(),
        };
        let err = compose_save_agent_edit(&paths, empty_ctx, dto).unwrap_err();
        assert!(
            err.contains("edit context is incomplete"),
            "expected empty-context refusal, got: {err}"
        );
    }

    /// `save_agent_edit` must NOT mutate settings.json,
    /// state.json, or any target-tree file. The save only
    /// touches `<canonical_dir>/<name>.md`. After a
    /// successful save, all four filesystems below are
    /// byte-for-byte the same as before the call.
    #[test]
    fn editor_save_does_not_touch_settings_state_or_targets() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        // Seed a state.json so the helper would have
        // something to (not) touch.
        fs::write(&paths.state_file, b"{\"installed\":{}}").unwrap();

        let before_settings = fs::read(&paths.settings_file).unwrap();
        let before_state = fs::read(&paths.state_file).unwrap();

        let (dto, context) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        let mut edited = dto.clone();
        edited.prompt = "edited body".to_string();
        compose_save_agent_edit(&paths, context, edited).expect("save must succeed");

        assert_eq!(
            fs::read(&paths.settings_file).unwrap(),
            before_settings,
            "save_agent_edit must not rewrite settings.json"
        );
        assert_eq!(
            fs::read(&paths.state_file).unwrap(),
            before_state,
            "save_agent_edit must not rewrite state.json"
        );
        assert!(
            !paths.target_dir.join("scout.md").exists(),
            "save_agent_edit must not write to target_dir"
        );
        assert!(
            !paths.pi_target_dir.join("scout.md").exists(),
            "save_agent_edit must not write to pi_target_dir"
        );

        // P1 regression: the decoy at the default
        // canonical_dir is byte-identical to what was seeded.
        let decoy_path = paths.canonical_dir.join("scout.md");
        let decoy_bytes = fs::read_to_string(&decoy_path).unwrap();
        assert!(
            decoy_bytes.contains("DECOY body"),
            "default canonical_dir must not be written by save, got: {decoy_bytes}"
        );
    }

    /// `load_agent_for_edit` must NOT touch settings.json or
    /// state.json (read-only). The check pins the read-only
    /// contract at the byte level.
    #[test]
    fn editor_load_does_not_touch_settings_or_state() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody\n",
        );
        fs::write(&paths.state_file, b"{\"installed\":{}}").unwrap();
        let before_settings = fs::read(&paths.settings_file).unwrap();
        let before_state = fs::read(&paths.state_file).unwrap();

        let _ = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before_settings);
        assert_eq!(fs::read(&paths.state_file).unwrap(), before_state);
    }

    /// `AgentSummary` JSON pin: the read-only list payload
    /// stays at exactly four fields. The editor helpers
    /// never widen that payload — they surface their data
    /// through `AgentEditDto` (separate wire type) instead.
    #[test]
    fn editor_dto_does_not_leak_into_agent_summary() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\npermission:\n  bash: deny\n---\nSECRET body\n",
        );
        let list = compose_agents_list(&paths);
        let json = serde_json::to_string(&list).unwrap();
        // The summary must not contain prompt / permission
        // keys or the secret body.
        assert!(
            !json.contains("SECRET body"),
            "summary payload must not include prompt body, got: {json}"
        );
        assert!(
            !json.contains("\"prompt\"") && !json.contains("\"permissions\""),
            "summary payload must not reference editor-only keys, got: {json}"
        );
    }

    /// `AgentEditDto` round-trip pin: the wire shape carries
    /// every editable field. The lib must accept what the
    /// helper produces from the wire shape and the helper
    /// must accept what the lib produces. Without this
    /// round-trip the GUI editor and the lib could silently
    /// disagree about which fields are editable.
    #[test]
    fn dto_round_trip_preserves_every_field() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\nmodel: prov/x\nfallbackModels: [\"minimax/MiniMax-M4\", \"prov/x#high\"]\npermission:\n  bash: ask\n  edit: deny\n---\nbody\n",
        );
        let (dto, _ctx) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        // The DTO must carry the ordered fallback list verbatim so a
        // frontend save cannot silently drop it.
        assert_eq!(
            dto.fallback_models,
            Some(vec![
                "minimax/MiniMax-M4".to_string(),
                "prov/x#high".to_string(),
            ])
        );
        // JSON shape: top-level keys are exactly the
        // editor-DTO fields + context fields, nothing else.
        let value = serde_json::to_value(&dto).unwrap();
        let keys: std::collections::BTreeSet<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            [
                "description",
                "fallback_models",
                "mode",
                "model",
                "name",
                "permissions",
                "prompt"
            ]
            .into_iter()
            .collect()
        );
        assert!(
            value["fallback_models"].is_array(),
            "responses must serialize fallback_models as an array, got: {value}"
        );
        // JSON shape: context top-level keys are exactly the
        // three open-time fields.
        let ctx_value =
            serde_json::to_value(compose_load_agent_for_edit(&paths, "scout").unwrap().1).unwrap();
        let ctx_keys: std::collections::BTreeSet<&str> = ctx_value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            ctx_keys,
            ["checkout_path", "original_name", "prior_hash"]
                .into_iter()
                .collect()
        );
    }

    // ---------- P1 regression tests ----------
    //
    // These tests pin the P1 fix in
    // `compose_load_agent_for_edit` /
    // `compose_save_agent_edit`: the helpers MUST resolve
    // `Ready` themselves, derive a scoped `Paths`, and use
    // that scoped value for every canonical operation.
    // They MUST NOT use the input `paths.canonical_dir`
    // (the historical default `<agenthd_root>/agents`),
    // and they MUST NOT use `context.checkout_path` as a
    // directory driver — the context is a wire guard only.
    //
    // The fixtures use `Paths::resolve(...)` RAW (no
    // `with_settings` re-pointing). They also seed a
    // homonymous decoy at the default canonical_dir and
    // assert it stays untouched: a save that goes through
    // the default would either overwrite the decoy or be
    // flagged as the P1 bug.

    /// `compose_load_agent_for_edit` against a raw
    /// `Paths::resolve(...)` (i.e. the runtime shape)
    /// reads from the configured checkout, never from the
    /// default canonical_dir where a homonymous decoy
    /// lives. Pre-P1 the helper would load the decoy.
    #[test]
    fn p1_load_uses_configured_checkout_not_default() {
        let dir = TempDir::new().unwrap();
        // Raw Paths — canonical_dir is the default.
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_md(
            &agents_dir,
            "scout",
            "---\ndescription: configured source\nmode: subagent\n---\nCONFIGURED body\n",
        );
        // Homonymous decoy at the default canonical_dir.
        fs::create_dir_all(&paths.canonical_dir).unwrap();
        write_md(
            &paths.canonical_dir,
            "scout",
            "---\ndescription: default decoy\nmode: subagent\n---\nDECOY body — must not be loaded\n",
        );
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings).unwrap();

        let (dto, _ctx) = compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        assert_eq!(
            dto.description, "configured source",
            "load must pull from configured checkout, not the default"
        );
        assert_eq!(dto.prompt, "CONFIGURED body");
        // Decoy is intact.
        let decoy_bytes = fs::read_to_string(paths.canonical_dir.join("scout.md")).unwrap();
        assert!(
            decoy_bytes.contains("DECOY body"),
            "default decoy must not have been read or replaced"
        );
    }

    /// `compose_save_agent_edit` against a raw
    /// `Paths::resolve(...)` writes to the configured
    /// checkout, never to the default canonical_dir where
    /// a homonymous decoy lives. Pre-P1 the helper would
    /// write into the default and either overwrite the
    /// decoy or, when the canonical-dir safety gates
    /// tripped, surface the wrong error.
    #[test]
    fn p1_save_uses_configured_checkout_not_default() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_md(
            &agents_dir,
            "scout",
            "---\ndescription: configured source\nmode: subagent\n---\nCONFIGURED body\n",
        );
        // Homonymous decoy at the default canonical_dir.
        fs::create_dir_all(&paths.canonical_dir).unwrap();
        write_md(
            &paths.canonical_dir,
            "scout",
            "---\ndescription: default decoy\nmode: subagent\n---\nDECOY body\n",
        );
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings).unwrap();

        let (mut dto, ctx) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        dto.prompt = "EDITED body".to_string();
        compose_save_agent_edit(&paths, ctx, dto).expect("save must succeed");

        // Configured checkout has the edit.
        let configured_bytes = fs::read_to_string(agents_dir.join("scout.md")).unwrap();
        assert!(
            configured_bytes.contains("EDITED body"),
            "configured checkout must hold the edited bytes"
        );
        // Default canonical_dir decoy is intact — the
        // helper never wrote through it.
        let decoy_bytes = fs::read_to_string(paths.canonical_dir.join("scout.md")).unwrap();
        assert!(
            decoy_bytes.contains("DECOY body"),
            "default canonical_dir must not have been written, got: {decoy_bytes}"
        );
        // Sanity: the default canonical_dir also still
        // holds its `<name>.md` (the decoy), proving the
        // historical `<agenthd_root>/agents` default was
        // never repurposed by the helper.
        assert!(
            paths.canonical_dir.join("scout.md").is_file(),
            "default canonical_dir's decoy file must still exist"
        );
    }

    /// After a load-then-save roundtrip with raw Paths,
    /// the helper MUST NOT have recreated the historical
    /// default `<agenthd_root>/agents` directory when the
    /// configured checkout is the only valid source.
    /// This is the no-default-recreated contract the
    /// single-source design retired; the editor MUST NOT
    /// reintroduce it.
    #[test]
    fn p1_editor_does_not_recreate_default_canonical_dir() {
        let dir = TempDir::new().unwrap();
        // Raw Paths — agenthd_root/agents does not yet
        // exist. The configured checkout lives elsewhere
        // and `settings.json` points at it. The editor
        // must NEVER create `<agenthd_root>/agents/` as a
        // side-effect.
        let paths = paths_in(&dir);
        assert!(
            !paths.canonical_dir.exists(),
            "preflight: default canonical_dir must not exist yet"
        );
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_md(
            &agents_dir,
            "scout",
            "---\ndescription: configured\nmode: subagent\n---\nconfigured body\n",
        );
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings).unwrap();

        let (mut dto, ctx) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        dto.prompt = "EDITED body".to_string();
        compose_save_agent_edit(&paths, ctx, dto).expect("save must succeed");

        assert!(
            !paths.canonical_dir.exists(),
            "editor must not recreate <agenthd_root>/agents/ — got: {:?}",
            paths.canonical_dir
        );
        // And the configured checkout has the edit.
        let configured_bytes = fs::read_to_string(agents_dir.join("scout.md")).unwrap();
        assert!(
            configured_bytes.contains("EDITED body"),
            "configured checkout must hold the edited bytes"
        );
    }

    /// Runtime-style helper against `Paths::from_env()` is
    /// not directly callable from tests (no env mutation),
    /// so this test simulates the same shape by passing a
    /// raw `Paths::resolve(...)` to `compose_agents_list`
    /// and asserting the helper resolves Ready itself —
    /// mirroring how the editor helpers MUST do the same.
    /// The summary list at the configured checkout shows
    /// the configured agent, NOT the decoy at the default.
    #[test]
    fn p1_list_helper_uses_configured_checkout_pattern() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_md(
            &agents_dir,
            "configured-agent",
            "---\ndescription: at the configured checkout\nmode: subagent\n---\nbody\n",
        );
        // Decoy at default.
        fs::create_dir_all(&paths.canonical_dir).unwrap();
        write_md(
            &paths.canonical_dir,
            "default-agent",
            "---\ndescription: at the default dir\nmode: subagent\n---\nbody\n",
        );
        let settings = Settings::new(checkout.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings).unwrap();

        let list = compose_agents_list(&paths);
        let names: Vec<&str> = list.agents.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["configured-agent"],
            "list helper must surface configured checkout only, not the default"
        );
    }

    /// Settings switch despite `Paths` having a raw
    /// `canonical_dir`: changing the configured checkout
    /// in `settings.json` between load and save MUST
    /// surface the explicit `configured checkout changed`
    /// error — not silently save into the previously-
    /// configured checkout, and not write into the
    /// default canonical_dir.
    #[test]
    fn p1_save_rejects_settings_switch_with_raw_paths() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout_a = dir.path().join("checkout-a");
        let agents_a = checkout_a.join("agents");
        fs::create_dir_all(&agents_a).unwrap();
        write_md(
            &agents_a,
            "scout",
            "---\ndescription: at A\nmode: subagent\n---\nbody A\n",
        );
        fs::create_dir_all(&paths.canonical_dir).unwrap();
        write_md(
            &paths.canonical_dir,
            "scout",
            "---\ndescription: default decoy\nmode: subagent\n---\nDECOY\n",
        );
        let settings_a = Settings::new(checkout_a.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings_a).unwrap();

        let (mut dto, ctx) =
            compose_load_agent_for_edit(&paths, "scout").expect("load must succeed");
        dto.prompt = "EDITED".to_string();

        // Switch the configured checkout before save.
        let checkout_b = dir.path().join("checkout-b");
        fs::create_dir_all(checkout_b.join("agents")).unwrap();
        write_md(
            &checkout_b.join("agents"),
            "scout",
            "---\ndescription: at B\nmode: subagent\n---\nbody B\n",
        );
        let settings_b = Settings::new(checkout_b.to_string_lossy().into_owned());
        save_settings(&paths.settings_file, &settings_b).unwrap();

        let err = compose_save_agent_edit(&paths, ctx, dto).unwrap_err();
        assert!(
            err.contains("configured checkout changed"),
            "raw-Paths runtime save must reject a settings switch, got: {err}"
        );
        // Neither checkout should have been touched: no
        // save landed in either A or B, and the default
        // decoy is intact.
        let a_bytes = fs::read_to_string(agents_a.join("scout.md")).unwrap();
        assert!(
            a_bytes.contains("body A"),
            "checkout A must be untouched, got: {a_bytes}"
        );
        let b_bytes = fs::read_to_string(checkout_b.join("agents").join("scout.md")).unwrap();
        assert!(
            b_bytes.contains("body B"),
            "checkout B must be untouched, got: {b_bytes}"
        );
        let decoy_bytes = fs::read_to_string(paths.canonical_dir.join("scout.md")).unwrap();
        assert!(
            decoy_bytes.contains("DECOY"),
            "default canonical_dir must not have been written, got: {decoy_bytes}"
        );
    }

    #[test]
    fn p1_editor_guard_accepts_checkout_trailing_separator_switch_for_shared_paths() {
        for load_with_separator in [false, true] {
            let dir = TempDir::new().unwrap();
            let paths = ready_paths_with_seed_agent(
                &dir,
                "scout",
                "---\ndescription: x\nmode: subagent\n---\nbody\n",
            );
            let checkout = dir.path().join("checkout");
            let agents = checkout.join("agents");
            let plain = checkout.to_string_lossy().into_owned();
            let with_separator = format!("{plain}/");
            let loaded = if load_with_separator {
                with_separator.clone()
            } else {
                plain.clone()
            };
            let saved = if load_with_separator {
                plain.clone()
            } else {
                with_separator.clone()
            };
            let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
            settings.checkout_path = loaded.clone();
            save_settings(&paths.settings_file, &settings).unwrap();

            let (mut dto, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
            dto.prompt = format!("EDITED trailing={load_with_separator}");
            // Only the trailing separator changes before saving.
            let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
            settings.checkout_path = saved.clone();
            save_settings(&paths.settings_file, &settings).unwrap();
            compose_save_agent_edit(&paths, context, dto).unwrap();
            let bytes = fs::read_to_string(agents.join("scout.md")).unwrap();
            assert!(bytes.contains(&format!("EDITED trailing={load_with_separator}")));

            // Deleting through the same shared guard also accepts the
            // equivalent spelling switch.
            let (_, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
            let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
            settings.checkout_path = loaded;
            save_settings(&paths.settings_file, &settings).unwrap();
            compose_delete_agent_edit(&paths, context).unwrap();
            assert!(!agents.join("scout.md").exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn p1_editor_guard_rejects_other_checkout_and_symlink_checkout_alias() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: x\nmode: subagent\n---\nbody A\n",
        );
        let checkout = dir.path().join("checkout");
        let agent_file = checkout.join("agents/scout.md");
        let original = fs::read_to_string(&agent_file).unwrap();
        let (mut dto, context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
        dto.prompt = "MUST NOT SAVE".to_string();

        // Switching the configured checkout to a different real checkout
        // must still reject the save.
        let other = dir.path().join("other-checkout");
        fs::create_dir_all(other.join("agents")).unwrap();
        write_md(
            &other.join("agents"),
            "scout",
            "---\ndescription: other\nmode: subagent\n---\nbody B\n",
        );
        let other_file = other.join("agents/scout.md");
        let other_before = fs::read_to_string(&other_file).unwrap();
        let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
        settings.checkout_path = other.to_string_lossy().into_owned();
        save_settings(&paths.settings_file, &settings).unwrap();
        let err = compose_save_agent_edit(&paths, context.clone(), dto.clone()).unwrap_err();
        assert!(err.contains("configured checkout changed"), "got: {err}");
        assert_eq!(fs::read_to_string(&agent_file).unwrap(), original);
        assert_eq!(fs::read_to_string(&other_file).unwrap(), other_before);

        // Restore the real checkout, then present a symlink alias as the
        // editor context checkout. Lexical comparison must reject it, not
        // canonicalize it into equality.
        settings.checkout_path = checkout.to_string_lossy().into_owned();
        save_settings(&paths.settings_file, &settings).unwrap();
        let alias = dir.path().join("checkout-alias");
        std::os::unix::fs::symlink(&checkout, &alias).unwrap();
        let mut alias_context = context.clone();
        alias_context.checkout_path = alias.to_string_lossy().into_owned();
        let err = compose_save_agent_edit(&paths, alias_context, dto.clone()).unwrap_err();
        assert!(err.contains("configured checkout changed"), "got: {err}");
        assert_eq!(fs::read_to_string(&agent_file).unwrap(), original);

        // A configured symlink checkout is refused by the ready-checkout
        // validation before any write.
        settings.checkout_path = alias.to_string_lossy().into_owned();
        save_settings(&paths.settings_file, &settings).unwrap();
        let err = compose_save_agent_edit(&paths, context, dto).unwrap_err();
        assert!(err.contains("configured checkout is stale"), "got: {err}");
        assert_eq!(fs::read_to_string(&agent_file).unwrap(), original);
    }

    #[test]
    fn operation_plan_sync_agent_scope_limits_rows_and_rejects_traversal() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = plan_fixture(&dir);
        let before = plan_tree(dir.path());
        let request = OperationRequest::SyncAgents {
            destination: "OpenCode".to_string(),
            destination_path: paths.target_dir.to_string_lossy().into_owned(),
            agent: Some("scout.md".to_string()),
        };
        let plan = compose_operation_plan(&paths, request).unwrap();
        assert_eq!(plan.rows.len(), 1);
        assert_eq!(plan.rows[0].name, "scout.md");

        let missing = compose_operation_plan(
            &paths,
            OperationRequest::SyncAgents {
                destination: "OpenCode".to_string(),
                destination_path: paths.target_dir.to_string_lossy().into_owned(),
                agent: Some("missing.md".to_string()),
            },
        )
        .unwrap();
        assert!(missing.rows.is_empty());

        for bad in ["../scout.md", "sub/scout.md", "scout", "scout.txt"] {
            let err = compose_operation_plan(
                &paths,
                OperationRequest::SyncAgents {
                    destination: "OpenCode".to_string(),
                    destination_path: paths.target_dir.to_string_lossy().into_owned(),
                    agent: Some(bad.to_string()),
                },
            )
            .unwrap_err();
            assert!(err.contains("plain .md file name"), "{bad}: {err}");
        }
        assert_eq!(plan_tree(dir.path()), before);
    }

    #[test]
    fn operation_plan_skills_scope_limits_rows_and_rejects_invalid_names() {
        let dir = TempDir::new().unwrap();
        let (paths, checkout) = plan_fixture(&dir);
        let other = checkout.join("skills").join("other");
        fs::create_dir_all(&other).unwrap();
        fs::write(
            other.join("SKILL.md"),
            "---\nname: other\ndescription: Other skill\n---\nbody\n",
        )
        .unwrap();
        let before = plan_tree(dir.path());
        let all = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: None,
            },
        )
        .unwrap();
        assert_eq!(all.rows.len(), 2);

        let scoped = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: Some("example".to_string()),
            },
        )
        .unwrap();
        assert_eq!(scoped.rows.len(), 1);
        assert_eq!(scoped.rows[0].name, "example");
        assert_eq!(scoped.rows[0].status, "install");

        for (bad, expected) in [
            ("../example", "exactly one directory component"),
            ("sub/example", "exactly one directory component"),
            ("", "empty skill name"),
            (".", "exactly one directory component"),
            ("..", "exactly one directory component"),
        ] {
            let err = compose_operation_plan(
                &paths,
                OperationRequest::InstallSkills {
                    destination: None,
                    destination_path: None,
                    skill: Some(bad.to_string()),
                },
            )
            .unwrap_err();
            assert!(err.contains(expected), "{bad:?}: {err}");
        }
        let err = compose_operation_plan(
            &paths,
            OperationRequest::InstallSkills {
                destination: None,
                destination_path: None,
                skill: Some("missing".to_string()),
            },
        )
        .unwrap_err();
        assert!(err.contains("not in the canonical skills plan"), "{err}");
        assert_eq!(plan_tree(dir.path()), before);
    }

    #[test]
    fn compose_sync_diff_reads_only_requested_registered_plan_file() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = plan_fixture(&dir);
        fs::create_dir_all(&paths.target_dir).unwrap();
        fs::write(paths.target_dir.join("scout.md"), "external scout bytes\n").unwrap();
        fs::write(
            paths.target_dir.join("secret.md"),
            "TOP SECRET OTHER FILE\n",
        )
        .unwrap();
        let before = plan_tree(dir.path());

        let response = compose_sync_diff(
            &paths,
            "OpenCode",
            paths.target_dir.to_string_lossy().as_ref(),
            "scout.md",
        )
        .unwrap();
        assert_eq!(response.destination, "OpenCode");
        assert_eq!(
            response.destination_path,
            paths.target_dir.to_string_lossy()
        );
        assert_eq!(response.filename, "scout.md");
        assert_eq!(response.status, "conflict");
        assert!(response
            .source_text
            .as_deref()
            .unwrap()
            .contains("scout description"));
        assert_eq!(
            response.target_text.as_deref(),
            Some("external scout bytes\n")
        );
        assert!(response.source_hash.is_some());
        assert!(response.target_hash.is_some());
        assert!(response.diff.contains("--- source (rendered)"));
        assert!(response.diff.contains("+ external scout bytes"));
        let serialized = serde_json::to_string(&response).unwrap();
        assert!(!serialized.contains("TOP SECRET OTHER FILE"));

        for (destination, destination_path, filename, expected) in [
            (
                "OpenCode",
                paths.target_dir.to_string_lossy().into_owned(),
                "../scout.md".to_string(),
                "plain .md file name",
            ),
            (
                "OpenCode",
                paths.target_dir.to_string_lossy().into_owned(),
                "secret.txt".to_string(),
                "plain .md file name",
            ),
            (
                "OpenCode",
                paths.target_dir.to_string_lossy().into_owned(),
                "missing.md".to_string(),
                "not in the current sync plan",
            ),
            (
                "Unregistered",
                paths.target_dir.to_string_lossy().into_owned(),
                "scout.md".to_string(),
                "not registered",
            ),
            (
                "OpenCode",
                paths.pi_target_dir.to_string_lossy().into_owned(),
                "scout.md".to_string(),
                "path changed",
            ),
        ] {
            let err =
                compose_sync_diff(&paths, destination, &destination_path, &filename).unwrap_err();
            assert!(err.contains(expected), "{filename}: {err}");
        }
        assert_eq!(plan_tree(dir.path()), before);
    }

    #[cfg(unix)]
    #[test]
    fn plan_and_diff_reject_symlink_alias_after_reassignment() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = plan_fixture(&dir);
        fs::create_dir_all(&paths.target_dir).unwrap();
        let alias = dir.path().join("alias-to-opencode");
        std::os::unix::fs::symlink(&paths.target_dir, &alias).unwrap();
        let original = paths.target_dir.to_string_lossy().into_owned();
        let stale_alias = alias.to_string_lossy().into_owned();

        let err = compose_operation_plan(
            &paths,
            OperationRequest::SyncAgents {
                destination: "OpenCode".to_string(),
                destination_path: stale_alias.clone(),
                agent: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("path changed"), "got: {err}");
        let plan = compose_operation_plan(
            &paths,
            OperationRequest::SyncAgents {
                destination: "OpenCode".to_string(),
                destination_path: original.clone(),
                agent: None,
            },
        )
        .unwrap();
        assert_eq!(plan.rows.len(), 1);

        let err = compose_sync_diff(&paths, "OpenCode", &stale_alias, "scout.md").unwrap_err();
        assert!(err.contains("path changed"), "got: {err}");
        let diff = compose_sync_diff(&paths, "OpenCode", &original, "scout.md").unwrap();
        assert_eq!(diff.filename, "scout.md");
        assert_eq!(diff.status, "not installed");
    }

    #[cfg(unix)]
    #[test]
    fn destination_emission_preserves_trailing_slash_and_plan_diff_accept_it() {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = plan_fixture(&dir);
        let target = dir.path().join("slash-team");
        fs::create_dir_all(&target).unwrap();
        let raw_with_slash = format!("{}/", target.to_string_lossy());
        let listed = compose_add_destination(&paths, "Slash", &raw_with_slash).unwrap();
        let slash_view = listed
            .iter()
            .find(|view| view.name == "Slash")
            .expect("new destination");
        assert_eq!(slash_view.path, raw_with_slash);
        let listed = compose_list_destinations(&paths).unwrap();
        assert_eq!(
            listed
                .iter()
                .find(|view| view.name == "Slash")
                .unwrap()
                .path,
            raw_with_slash
        );
        let status = compose_settings_status(&paths);
        assert_eq!(
            status
                .destinations
                .iter()
                .find(|view| view.name == "Slash")
                .unwrap()
                .path,
            raw_with_slash
        );

        let plan = compose_operation_plan(
            &paths,
            OperationRequest::SyncAgents {
                destination: "Slash".to_string(),
                destination_path: raw_with_slash.clone(),
                agent: None,
            },
        )
        .unwrap();
        assert_eq!(plan.rows.len(), 1);
        let diff = compose_sync_diff(&paths, "Slash", &raw_with_slash, "scout.md").unwrap();
        assert_eq!(diff.destination_path, raw_with_slash);
        assert_eq!(diff.filename, "scout.md");

        let err = compose_operation_plan(
            &paths,
            OperationRequest::SyncAgents {
                destination: "Slash".to_string(),
                destination_path: target.to_string_lossy().into_owned(),
                agent: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("path changed"), "got: {err}");
    }

    #[test]
    fn legacy_active_profile_and_profile_files_are_ignored_across_list_edit_save_and_base_plan() {
        let dir = TempDir::new().unwrap();
        let paths = paths_in(&dir);
        let checkout = dir.path().join("checkout");
        let agents_dir = checkout.join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        write_md(
            &agents_dir,
            "worker",
            "---\ndescription: Base worker\nmode: subagent\nmodel: prov/base#high\nfallbackModels: [\"prov/fallback#low\", \"prov/base#high\"]\n---\nBase body\n",
        );
        let dest = dir.path().join("team");
        fs::create_dir_all(&dest).unwrap();
        let profiles_dir = checkout.join("profiles");
        fs::create_dir_all(&profiles_dir).unwrap();
        let fast = profiles_dir.join("fast.json");
        fs::write(
            &fast,
            br#"{"name":"Fast","description":"backup","agents":{"worker":{"model":"prov/override","fallback_models":["prov/fast#low"],"variant":"fast"}}}"#,
        )
        .unwrap();
        let broken = profiles_dir.join("broken.json");
        fs::write(&broken, b"{not-json").unwrap();
        let fast_before = fs::read(&fast).unwrap();
        let broken_before = fs::read(&broken).unwrap();

        let settings_path = paths.settings_file.clone();
        fs::create_dir_all(settings_path.parent().unwrap()).unwrap();
        let write_legacy_settings = |active: &str| {
            fs::write(
                &settings_path,
                serde_json::to_vec_pretty(&serde_json::json!({
                    "checkout_path": checkout.to_string_lossy(),
                    "activeProfile": active,
                    "destinations": [{ "name": "Team", "path": dest.to_string_lossy() }],
                }))
                .unwrap(),
            )
            .unwrap();
        };
        write_legacy_settings("fast");
        let settings_before = fs::read(&settings_path).unwrap();

        let status = compose_settings_status(&paths);
        assert!(matches!(status.status, SettingsStatus::Ready { .. }));

        let list = compose_agents_list(&paths);
        assert_eq!(list.error, None);
        let worker = list.agents.iter().find(|a| a.name == "worker").unwrap();
        assert_eq!(worker.model.as_deref(), Some("prov/base#high"));
        assert_eq!(
            worker.fallback_models,
            vec!["prov/fallback#low".to_string(), "prov/base#high".to_string()]
        );
        let list_json = serde_json::to_value(&list).unwrap();
        assert!(list_json["agents"][0].get("effective_model").is_none());
        assert!(list_json["agents"][0]
            .get("effective_fallback_models")
            .is_none());

        let (mut dto, context) = compose_load_agent_for_edit(&paths, "worker").unwrap();
        assert_eq!(dto.model.as_deref(), Some("prov/base#high"));
        assert_eq!(
            dto.fallback_models,
            Some(vec![
                "prov/fallback#low".to_string(),
                "prov/base#high".to_string(),
            ])
        );
        let ctx_json = serde_json::to_value(&context).unwrap();
        assert!(ctx_json.get("profile_id").is_none());
        assert!(ctx_json.get("profile_revision").is_none());
        assert_eq!(fs::read(&fast).unwrap(), fast_before);
        assert_eq!(fs::read(&broken).unwrap(), broken_before);

        dto.prompt = "Base body updated".into();
        assert_eq!(
            compose_save_agent_edit(&paths, context, dto).unwrap(),
            "worker"
        );
        let saved_text = fs::read_to_string(agents_dir.join("worker.md")).unwrap();
        assert!(saved_text.contains("Base body updated"));
        assert!(saved_text.contains("prov/base#high"));
        assert!(saved_text.contains("prov/fallback#low"));
        assert!(!saved_text.contains("prov/override"));
        assert_eq!(fs::read(&fast).unwrap(), fast_before);
        assert_eq!(fs::read(&broken).unwrap(), broken_before);
        assert_eq!(fs::read(&settings_path).unwrap(), settings_before);

        // Loading a new-agent draft also ignores an invalid legacy profile.
        write_legacy_settings("broken");
        let (new_dto, new_context) = compose_load_new_agent_for_edit(&paths, "fresh").unwrap();
        assert_eq!(new_dto.name, "fresh");
        assert_eq!(new_dto.fallback_models, Some(Vec::new()));
        assert!(serde_json::to_value(&new_context)
            .unwrap()
            .get("profile_id")
            .is_none());
        assert_eq!(fs::read(&broken).unwrap(), broken_before);

        // Sync plan and diff read the canonical base, not profile overrides.
        fs::write(dest.join("worker.md"), "external conflict\n").unwrap();
        let plan = compose_operation_plan(
            &paths,
            OperationRequest::SyncAgents {
                destination: "Team".to_string(),
                destination_path: dest.to_string_lossy().into_owned(),
                agent: None,
            },
        )
        .unwrap();
        let row = plan
            .rows
            .iter()
            .find(|row| row.name == "worker.md")
            .expect("worker plan row");
        assert_eq!(row.status, "conflict");
        assert_eq!(
            row.source_hash,
            agenthd::store::hash_file(&agents_dir.join("worker.md")).unwrap()
        );
        let diff =
            compose_sync_diff(&paths, "Team", dest.to_string_lossy().as_ref(), "worker.md").unwrap();
        let source_text = diff.source_text.unwrap();
        assert!(source_text.contains("prov/base#high"));
        assert!(source_text.contains("prov/fallback#low"));
        assert!(!source_text.contains("prov/override"));
        assert_eq!(fs::read(&fast).unwrap(), fast_before);
        assert_eq!(fs::read(&broken).unwrap(), broken_before);
    }

    #[test]
    fn obsolete_custom_profile_context_is_rejected_without_writing_base() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: scout\nmode: subagent\nmodel: prov/base#high\nfallbackModels: [\"prov/fb#low\"]\n---\nbase body\n",
        );
        let checkout = dir.path().join("checkout");
        let source = checkout.join("agents/scout.md");
        let source_before = fs::read(&source).unwrap();

        let (mut dto, mut context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
        context.profile_id = "fast".into();
        context.profile_revision = "rev-1".into();
        dto.prompt = "contaminated".into();
        let err = compose_save_agent_edit(&paths, context.clone(), dto.clone()).unwrap_err();
        assert!(
            err.contains("profiles are retired") && err.contains("fast"),
            "got: {err}"
        );
        assert_eq!(fs::read(&source).unwrap(), source_before);
        let delete_err = compose_delete_agent_edit(&paths, context).unwrap_err();
        assert!(delete_err.contains("profiles are retired"), "got: {delete_err}");
        assert_eq!(fs::read(&source).unwrap(), source_before);

        let wire_context = serde_json::json!({
            "checkout_path": checkout.to_string_lossy(),
            "original_name": "scout",
            "prior_hash": agenthd::store::hash_file(&source).unwrap().unwrap(),
            "profile_id": "fast",
            "profile_revision": "rev-1"
        });
        let wire_context: AgentEditContext = serde_json::from_value(wire_context).unwrap();
        let err = compose_save_agent_edit(&paths, wire_context, dto).unwrap_err();
        assert!(err.contains("profiles are retired"), "got: {err}");
        assert_eq!(fs::read(&source).unwrap(), source_before);

        let (mut dto2, mut stale_revision) =
            compose_load_agent_for_edit(&paths, "scout").unwrap();
        stale_revision.profile_id = "default".into();
        stale_revision.profile_revision = "not-default".into();
        dto2.prompt = "stale revision".into();
        let err = compose_save_agent_edit(&paths, stale_revision, dto2).unwrap_err();
        assert!(err.contains("stale profile revision"), "got: {err}");
        assert_eq!(fs::read(&source).unwrap(), source_before);
    }

    #[test]
    fn legacy_default_profile_context_still_writes_canonical_base() {
        let dir = TempDir::new().unwrap();
        let paths = ready_paths_with_seed_agent(
            &dir,
            "scout",
            "---\ndescription: scout\nmode: subagent\nmodel: prov/base#high\nfallbackModels: [\"prov/fb#low\"]\n---\nbase body\n",
        );
        let checkout = dir.path().join("checkout");
        let (mut dto, mut context) = compose_load_agent_for_edit(&paths, "scout").unwrap();
        context.profile_id = "default".into();
        context.profile_revision = "default".into();
        dto.prompt = "legacy default update".into();
        assert_eq!(
            compose_save_agent_edit(&paths, context, dto).unwrap(),
            "scout"
        );
        let saved = fs::read_to_string(checkout.join("agents/scout.md")).unwrap();
        assert!(saved.contains("legacy default update"));
        assert!(saved.contains("prov/base#high"));
        assert!(saved.contains("prov/fb#low"));
    }
}
