//! Per-machine checkout-path configuration.
//!
//! `agenthd` has exactly one source of truth for canonical agent
//! definitions: the `agents/` directory inside a single user-configured
//! checkout. The path to that checkout is the only piece of
//! machine-local configuration the runtime persists.
//!
//! The selection lives at `$HOME/.agenthd/settings.json` and is plain
//! JSON, written atomically (sibling temp file + rename) via
//! `super::write_target` so a crash mid-write cannot leave a
//! half-formed manifest.
//!
//! Validation:
//! - The configured path must be absolute, must exist, must be a
//!   directory, and must contain an `agents/` directory. An empty
//!   `agents/` directory is allowed — the user may have cleared it
//!   intentionally and the runtime surfaces that as "no agents"
//!   rather than refusing to start.
//! - Any failure surfaces an explicit error rather than silently
//!   falling back. Losing a configured checkout silently is much
//!   worse than refusing to start.

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Deserializer, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// Filename of the per-machine settings inside the agenthd root.
/// Picked once and never renamed without a migration: this is the
/// single source of truth for "which directory is canonical today?".
pub(super) const SETTINGS_FILENAME: &str = "settings.json";

/// One user-registered destination directory. `name` is an arbitrary
/// display/lookup label; `path` is the absolute directory that receives
/// canonical agent Markdown files. Destinations are intentionally not
/// tied to fixed harness names: any number of directories can be
/// registered, and ownership is tracked per directory path.
#[derive(Debug, Clone, Hash, PartialEq, Eq, Serialize, Deserialize)]
pub struct Destination {
    pub name: String,
    pub path: String,
}

impl Destination {
    pub fn new(name: impl Into<String>, path: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            path: path.into(),
        }
    }

    pub fn path_buf(&self) -> PathBuf {
        PathBuf::from(&self.path)
    }

    pub fn label(&self) -> &str {
        &self.name
    }

    pub fn normalized_path(&self) -> PathBuf {
        normalize_absolute_path(&self.path_buf())
    }

    pub fn key(&self) -> String {
        self.normalized_path().to_string_lossy().into_owned()
    }
}

/// One user-registered skills destination directory. `name` is an
/// arbitrary display/lookup label; `path` is the absolute skills root
/// that receives `<skill-name>/` directories. Skill destinations are
/// stored separately from agent destinations and are never inferred
/// from a checkout or a harness installation.
#[derive(Debug, Clone, Hash, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillDestination {
    pub name: String,
    pub path: String,
}

impl SkillDestination {
    pub fn new(name: impl Into<String>, path: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            path: path.into(),
        }
    }

    pub fn path_buf(&self) -> PathBuf {
        PathBuf::from(&self.path)
    }

    pub fn label(&self) -> &str {
        &self.name
    }

    pub fn normalized_path(&self) -> PathBuf {
        normalize_absolute_path(&self.path_buf())
    }

    pub fn key(&self) -> String {
        self.normalized_path().to_string_lossy().into_owned()
    }
}

/// Label used for the built-in OpenCode global skills destination.
pub const DEFAULT_SKILL_DESTINATION_NAME: &str = "OpenCode";

/// The legacy OpenCode skills destination used by the independent
/// CLI/TUI skills flow. It is never an implicit GUI/settings fallback:
/// users may explicitly register it by name and path like any other
/// skills destination.
pub fn default_skill_destination(paths: &crate::store::Paths) -> SkillDestination {
    SkillDestination::new(
        DEFAULT_SKILL_DESTINATION_NAME,
        paths.skills_dir.to_string_lossy().into_owned(),
    )
}

/// Real filesystem state of a directory path, reported to Settings so
/// the UI can distinguish a usable directory from one that does not
/// exist yet or cannot be inspected. This is observational only: it
/// never creates, follows, or repairs anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DirectoryState {
    Available,
    Missing,
    Inaccessible { reason: String },
}

/// Build a path for `symlink_metadata` checks with trailing separators
/// and `.` components removed. A trailing `/` makes Unix resolve a
/// symlink before statting, which would let `link/` masquerade as a
/// real directory; the original path is kept for display/validation
/// diagnostics.
fn path_for_fs_check(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            _ => normalized.push(component.as_os_str()),
        }
    }
    if normalized.as_os_str().is_empty() {
        path.to_path_buf()
    } else {
        normalized
    }
}

/// Inspect the real state of a directory path without creating it.
/// Symlinks and non-directories are reported as inaccessible (both
/// destination and checkout validation refuse them). `Missing` is
/// only returned when the path itself is absent; a permission error
/// while reading the directory is `Inaccessible`, not missing.
pub fn directory_state(path: &Path) -> DirectoryState {
    if path.as_os_str().is_empty() || !path.is_absolute() {
        return DirectoryState::Inaccessible {
            reason: "path is not absolute".to_string(),
        };
    }
    let check_path = path_for_fs_check(path);
    match fs::symlink_metadata(&check_path) {
        Ok(meta) if meta.file_type().is_symlink() => DirectoryState::Inaccessible {
            reason: "is a symlink".to_string(),
        },
        Ok(meta) if !meta.is_dir() => DirectoryState::Inaccessible {
            reason: "not a directory".to_string(),
        },
        Ok(_) => match fs::read_dir(&check_path) {
            Ok(_) => DirectoryState::Available,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => DirectoryState::Missing,
            Err(e) => DirectoryState::Inaccessible {
                reason: e.to_string(),
            },
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => DirectoryState::Missing,
        Err(e) => DirectoryState::Inaccessible {
            reason: e.to_string(),
        },
    }
}

/// Optional, read-only suggestion for a locally detected agent tool's
/// agents directory. Suggestions are never persisted automatically;
/// the caller must copy one into the form and explicitly save it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DestinationSuggestion {
    pub tool: String,
    pub label: String,
    pub path: String,
    pub directory_state: DirectoryState,
}

fn root_is_directory(root: &Path) -> bool {
    fs::metadata(root)
        .map(|meta| meta.is_dir())
        .unwrap_or(false)
}

fn executable_in_path(name: &str, path_env: Option<&str>) -> bool {
    let Some(path_env) = path_env else {
        return false;
    };
    std::env::split_paths(path_env).any(|dir| {
        let candidate = dir.join(name);
        let Ok(meta) = fs::metadata(&candidate) else {
            return false;
        };
        if !meta.is_file() {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            meta.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        {
            true
        }
    })
}

/// Detect optional OpenCode/Codex agents directories from a resolved
/// `Paths` plus optional environment inputs. Detection is read-only:
/// it never creates directories, writes settings, or registers
/// destinations. An installation counts as detected when its config
/// root is a directory or its executable is present in `path_env`.
/// The suggested path always appends `agents` to the tool's config
/// root (OpenCode honors the XDG OpenCode root, Codex honors
/// `CODEX_HOME` or `$HOME/.codex`).
pub fn detect_destination_suggestions(
    paths: &crate::store::Paths,
    codex_home: Option<&Path>,
    path_env: Option<&str>,
) -> Vec<DestinationSuggestion> {
    let mut suggestions = Vec::new();
    let opencode_root = paths
        .target_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| paths.target_dir.clone());
    if root_is_directory(&opencode_root) || executable_in_path("opencode", path_env) {
        let agents = opencode_root.join("agents");
        suggestions.push(DestinationSuggestion {
            tool: "opencode".to_string(),
            label: "OpenCode".to_string(),
            directory_state: directory_state(&agents),
            path: agents.to_string_lossy().into_owned(),
        });
    }
    let codex_root = codex_home
        .filter(|path| !path.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .or_else(|| paths.agenthd_root.parent().map(|home| home.join(".codex")));
    if let Some(codex_root) = codex_root {
        if root_is_directory(&codex_root) || executable_in_path("codex", path_env) {
            let agents = codex_root.join("agents");
            suggestions.push(DestinationSuggestion {
                tool: "codex".to_string(),
                label: "Codex".to_string(),
                directory_state: directory_state(&agents),
                path: agents.to_string_lossy().into_owned(),
            });
        }
    }
    suggestions
}

fn deserialize_legacy_active_profile<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<serde_json::Value>, D::Error>
where
    D: Deserializer<'de>,
{
    serde_json::Value::deserialize(deserializer).map(Some)
}

/// On-disk shape: the absolute path to the configured checkout, the
/// machine-local agent destination list, and the separate skills
/// destination list. Both `destinations` and `skill_destinations`
/// default to an empty list for fresh and legacy settings files; there
/// is no implicit skills destination. The OpenCode skills path can be
/// registered explicitly like any other destination.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    pub checkout_path: String,
    /// Legacy `activeProfile` JSON value preserved verbatim for
    /// non-destructive compatibility with older settings files. Agent
    /// profiles are retired: this value is never read, validated, or
    /// interpreted for behavior, and a newly created settings object
    /// leaves the key absent.
    #[serde(
        default,
        rename = "activeProfile",
        alias = "active_profile",
        deserialize_with = "deserialize_legacy_active_profile",
        skip_serializing_if = "Option::is_none"
    )]
    pub(crate) legacy_active_profile: Option<serde_json::Value>,
    #[serde(default)]
    pub destinations: Vec<Destination>,
    /// Explicit skills destination list. Missing values in fresh or
    /// legacy settings load as an empty list (`[]`); the OpenCode path
    /// is never inferred and must be registered explicitly.
    #[serde(default, alias = "skillDestinations")]
    pub skill_destinations: Vec<SkillDestination>,
}

impl Settings {
    pub fn new(checkout_path: impl Into<String>) -> Self {
        Self {
            checkout_path: checkout_path.into(),
            legacy_active_profile: None,
            destinations: Vec::new(),
            skill_destinations: Vec::new(),
        }
    }

    /// Build settings for a checkout update. The retired legacy
    /// `activeProfile` key is preserved verbatim so an update never
    /// destructively migrates an older settings file; it has no effect
    /// on runtime behavior. Registered destinations are machine-local
    /// and preserved across checkout changes; callers validate them
    /// against the new source.
    pub fn for_checkout(checkout_path: impl Into<String>, previous: Option<&Settings>) -> Self {
        let checkout_path = checkout_path.into();
        let legacy_active_profile = previous
            .and_then(|prev| prev.legacy_active_profile.clone());
        let destinations = previous
            .map(|prev| prev.destinations.clone())
            .unwrap_or_default();
        let skill_destinations = previous
            .map(|prev| prev.skill_destinations.clone())
            .unwrap_or_default();
        Self {
            checkout_path,
            legacy_active_profile,
            destinations,
            skill_destinations,
        }
    }
}

/// Read the persisted settings, returning `Ok(None)` when no
/// settings file exists yet. A malformed file is an explicit error so
/// the user can recover by fixing the JSON or removing the file —
/// the implementation never silently falls back on parse failure.
pub fn load_settings(path: &Path) -> Result<Option<Settings>> {
    match fs::read(path) {
        Ok(bytes) => {
            let settings: Settings = serde_json::from_slice(&bytes).map_err(|e| {
                anyhow!(
                    "{} is malformed; remove it to recover: {}",
                    path.display(),
                    e
                )
            })?;
            Ok(Some(settings))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(anyhow!("read {}: {}", path.display(), e)),
    }
}

/// Atomically write the settings so a concurrent reader is
/// guaranteed to see the previous file or the new file, never a
/// torn JSON. The parent directory is created on demand so a fresh
/// `$HOME/.agenthd` can be set up without a separate `mkdir`.
pub fn save_settings(path: &Path, settings: &Settings) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(settings)?;
    super::write_target(path, &bytes)
}

/// Compute the absolute path of the per-machine settings file
/// inside the agenthd root. Centralized so tests and the binary
/// agree on the filename.
pub fn settings_file_path(agenthd_root: &Path) -> PathBuf {
    agenthd_root.join(SETTINGS_FILENAME)
}

/// Resolve lexical `.` components and canonicalize the deepest existing
/// ancestor so two spellings (or symlinked ancestors) of the same
/// destination compare equal even before the directory exists. Parent
/// components are deliberately NOT collapsed lexically: with symlinked
/// ancestors `link/../x` is not `x`, and destination validation rejects
/// any path containing `..` before normalization is used for a decision.
pub(in crate::store) fn normalize_absolute_path(path: &Path) -> PathBuf {
    use std::path::Component;

    let mut lexical = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                // Keep `..` literal if an unvalidated path reaches here;
                // filesystem canonicalization below (when it exists) uses
                // real symlink semantics instead of lexical guessing.
                lexical.push(component.as_os_str());
            }
            Component::RootDir | Component::Prefix(_) | Component::Normal(_) => {
                lexical.push(component.as_os_str())
            }
        }
    }
    if let Ok(canonical) = fs::canonicalize(&lexical) {
        return canonical;
    }
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = lexical.as_path();
    loop {
        if let Ok(canonical) = fs::canonicalize(cursor) {
            let mut out = canonical;
            for part in tail.iter().rev() {
                out.push(part);
            }
            return out;
        }
        let Some(name) = cursor.file_name() else {
            return lexical;
        };
        tail.push(name.to_os_string());
        let Some(parent) = cursor.parent() else {
            return lexical;
        };
        cursor = parent;
    }
}

/// Validate a single named destination: non-empty name, absolute path,
/// existing targets must be directories (never symlinks), and the
/// directory must not overlap the canonical source tree.
pub fn validate_destination(paths: &crate::store::Paths, destination: &Destination) -> Result<()> {
    validate_destination_against_source(&paths.canonical_dir, destination)
}

fn validate_destination_against_source(
    canonical_dir: &Path,
    destination: &Destination,
) -> Result<()> {
    let name = destination.name.trim();
    if name.is_empty() {
        bail!("destination name must not be empty");
    }
    if name != destination.name {
        bail!(
            "destination name `{}` must not have leading or trailing whitespace",
            destination.name
        );
    }
    let raw_path = destination.path.trim();
    if raw_path.is_empty() {
        bail!("destination `{}` path must not be empty", destination.name);
    }
    let path = PathBuf::from(&destination.path);
    if !path.is_absolute() {
        bail!(
            "destination `{}` path `{}` must be an absolute path",
            destination.name,
            destination.path
        );
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        bail!(
            "destination `{}` path `{}` must not contain `..` parent components",
            destination.name,
            path.display()
        );
    }
    let check_path = path_for_fs_check(&path);
    match fs::symlink_metadata(&check_path) {
        Ok(meta) if meta.file_type().is_symlink() => bail!(
            "destination `{}` path `{}` is a symlink; refusing to follow links",
            destination.name,
            path.display()
        ),
        Ok(meta) if !meta.is_dir() => bail!(
            "destination `{}` path `{}` is not a directory",
            destination.name,
            path.display()
        ),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(anyhow!("stat {}: {}", path.display(), e)),
    }
    let dest_norm = normalize_absolute_path(&path);
    let source_norm = normalize_absolute_path(canonical_dir);
    if dest_norm == source_norm
        || dest_norm.starts_with(&source_norm)
        || source_norm.starts_with(&dest_norm)
    {
        bail!(
            "destination `{}` path `{}` overlaps the canonical source `{}`; refusing to sync onto the source tree",
            destination.name,
            path.display(),
            canonical_dir.display()
        );
    }
    Ok(())
}

/// Validate a full destination list: every entry valid, names unique,
/// and normalized paths distinct from each other and from the source.
pub fn validate_destinations(
    paths: &crate::store::Paths,
    destinations: &[Destination],
) -> Result<()> {
    validate_destinations_against_source(&paths.canonical_dir, destinations)
}

pub(in crate::store) fn validate_destinations_against_source(
    canonical_dir: &Path,
    destinations: &[Destination],
) -> Result<()> {
    let mut names = std::collections::BTreeMap::new();
    let mut path_keys = std::collections::BTreeMap::new();
    for destination in destinations {
        validate_destination_against_source(canonical_dir, destination)?;
        if let Some(previous) = names.insert(destination.name.clone(), destination.path.clone()) {
            bail!(
                "duplicate destination name `{}` (paths `{}` and `{}`)",
                destination.name,
                previous,
                destination.path
            );
        }
        let key = normalize_absolute_path(&destination.path_buf())
            .to_string_lossy()
            .into_owned();
        if let Some(previous) = path_keys.insert(key, destination.name.clone()) {
            bail!(
                "duplicate destination path `{}` for `{}` and `{}`",
                destination.path,
                previous,
                destination.name
            );
        }
    }
    Ok(())
}

/// Read persisted destination records without validating them against
/// the canonical source. Settings uses this to surface invalid entries
/// so the user can repair or remove them; operational callers must
/// keep using [`load_destinations`] / [`validate_destinations`] so the
/// ownership and sync safety contract stays strict.
pub fn load_destination_records(paths: &crate::store::Paths) -> Result<Vec<Destination>> {
    match load_settings(&paths.settings_file)? {
        Some(settings) => Ok(settings.destinations),
        None => Ok(Vec::new()),
    }
}

/// Read the persisted destination list, validating it against the
/// scoped canonical source. A missing settings file yields an empty
/// list (the fresh settings shape).
pub fn load_destinations(paths: &crate::store::Paths) -> Result<Vec<Destination>> {
    let destinations = load_destination_records(paths)?;
    validate_destinations(paths, &destinations)?;
    Ok(destinations)
}

/// Require that `destination` is currently registered in settings
/// with the same name and exact persisted directory path text. Sync/
/// apply/force callers use this as a prewrite guard so a cached
/// destination that was removed or redirected cannot write to a
/// directory the current settings no longer authorize. Matching
/// deliberately avoids filesystem canonicalization: an old path that
/// is now a symlink alias to the reassigned directory must not resolve
/// onto the new entry.
pub fn ensure_destination_registered(
    paths: &crate::store::Paths,
    destination: &Destination,
) -> Result<()> {
    validate_destination(paths, destination)?;
    let destinations = load_destinations(paths)?;
    if !destinations
        .iter()
        .any(|current| current.name == destination.name && current.path == destination.path)
    {
        bail!(
            "destination `{}` at `{}` is not currently registered; refresh destinations before applying",
            destination.name,
            destination.path
        );
    }
    Ok(())
}

/// Replace the persisted destination list, preserving checkout path
/// and the inert legacy `activeProfile` key. Validation runs before any write. Removing an
/// entry from the list is an unregister only: it never touches target
/// files or the ownership manifest.
pub fn save_destinations(paths: &crate::store::Paths, destinations: &[Destination]) -> Result<()> {
    validate_destinations(paths, destinations)?;
    let mut settings = load_settings(&paths.settings_file)?.ok_or_else(|| {
        anyhow!("settings.json has no checkout_path configured; configure a checkout first")
    })?;
    validate_agent_skill_overlap(
        destinations,
        &skill_destinations_for_agent_overlap(paths, &settings),
    )?;
    if settings.destinations != destinations {
        settings.destinations = destinations.to_vec();
        save_settings(&paths.settings_file, &settings)?;
    }
    Ok(())
}

/// Skill destinations that must stay separate from agent destinations
/// include the configured/effective list plus the legacy OpenCode path:
/// legacy CLI/TUI skills flows still target OpenCode even after it was
/// explicitly removed from the configurable list, so an agent
/// destination must never overlap that path.
fn skill_destinations_for_agent_overlap(
    paths: &crate::store::Paths,
    settings: &Settings,
) -> Vec<SkillDestination> {
    let mut destinations = stored_skill_destinations(Some(settings));
    let legacy = default_skill_destination(paths);
    if !destinations
        .iter()
        .any(|current| current.name == legacy.name && current.path == legacy.path)
    {
        destinations.push(legacy);
    }
    destinations
}

fn validate_agent_skill_overlap(
    agent_destinations: &[Destination],
    skill_destinations: &[SkillDestination],
) -> Result<()> {
    for agent in agent_destinations {
        let agent_path = normalize_absolute_path(&agent.path_buf());
        for skill in skill_destinations {
            let skill_path = skill.normalized_path();
            if paths_overlap(&agent_path, &skill_path) {
                bail!(
                    "agent destination `{}` path `{}` overlaps skill destination `{}` path `{}`; refusing to mix skills and agents",
                    agent.name,
                    agent.path,
                    skill.name,
                    skill.path
                );
            }
        }
    }
    Ok(())
}

/// Edit one existing destination in place. `original` identifies the
/// currently persisted entry by name and normalized path; `updated`
/// replaces it in the same list position. The full resulting list is
/// validated (names, normalized paths, source overlap, symlinks)
/// before the single atomic settings write, so a failed edit leaves
/// both settings and the caller's inputs untouched.
///
/// This is deliberately NOT an unregister + register: target files
/// are never moved or deleted, and `state.json` (per-directory
/// ownership history) is never touched. Changing the path keeps any
/// ownership bound to the old directory and does not transfer it to
/// the new path.
pub fn update_destination(
    paths: &crate::store::Paths,
    original: &Destination,
    updated: Destination,
) -> Result<()> {
    // Read raw records so an invalid entry (for example a directory
    // that became a symlink) can be repaired; `save_destinations`
    // validates the complete resulting list before writing.
    let mut destinations = load_destination_records(paths)?;
    // Match the persisted original path text WITHOUT filesystem
    // canonicalization: if A was replaced by a symlink to B and the
    // destination was reassigned to B, a stale request carrying A
    // must not resolve to B and mutate the reassigned entry. Collision
    // checks keep canonicalization separately in validation.
    let matches: Vec<usize> = destinations
        .iter()
        .enumerate()
        .filter(|(_, current)| current.name == original.name && current.path == original.path)
        .map(|(index, _)| index)
        .collect();
    let index = match matches.as_slice() {
        [index] => *index,
        [] => bail!(
            "destination `{}` at `{}` is not currently registered; refresh destinations before editing",
            original.name,
            original.path
        ),
        _ => bail!(
            "destination `{}` at `{}` is ambiguous in settings; refresh destinations before editing",
            original.name,
            original.path
        ),
    };
    destinations[index] = updated;
    save_destinations(paths, &destinations)
}

/// Register one destination, rejecting duplicate names/paths and any
/// source overlap through [`save_destinations`].
pub fn register_destination(paths: &crate::store::Paths, destination: Destination) -> Result<()> {
    let mut destinations = load_destination_records(paths)?;
    destinations.push(destination);
    save_destinations(paths, &destinations)
}

/// Unregister a destination by name. This only updates settings: target
/// files and per-directory ownership history are intentionally left
/// untouched so re-registering the directory remains safe. The TUI
/// keeps this name-only compatibility entry point; GUI/Web callers use
/// [`unregister_destination_if_matches`] so a reassigned name cannot
/// remove a different destination.
pub fn unregister_destination(paths: &crate::store::Paths, name: &str) -> Result<bool> {
    // Raw records let the user remove an invalid entry; the resulting
    // list is still validated by `save_destinations`.
    let mut destinations = load_destination_records(paths)?;
    let before = destinations.len();
    destinations.retain(|destination| destination.name != name);
    if destinations.len() == before {
        return Ok(false);
    }
    save_destinations(paths, &destinations)?;
    Ok(true)
}

/// Unregister only the destination matching both the original name and
/// persisted path text captured by the caller. A same-name destination
/// reassigned to another path is refused instead of removed; path
/// matching deliberately avoids filesystem canonicalization so a stale
/// symlink alias cannot resolve onto the reassigned entry. The resulting
/// list is validated before any settings write.
pub fn unregister_destination_if_matches(
    paths: &crate::store::Paths,
    original: &Destination,
) -> Result<bool> {
    let mut destinations = load_destination_records(paths)?;
    let matches: Vec<usize> = destinations
        .iter()
        .enumerate()
        .filter(|(_, current)| current.name == original.name && current.path == original.path)
        .map(|(index, _)| index)
        .collect();
    let index = match matches.as_slice() {
        [index] => *index,
        [] => bail!(
            "destination `{}` at `{}` is not currently registered; refresh destinations before removing",
            original.name,
            original.path
        ),
        _ => bail!(
            "destination `{}` at `{}` is ambiguous in settings; refresh destinations before removing",
            original.name,
            original.path
        ),
    };
    destinations.remove(index);
    save_destinations(paths, &destinations)?;
    Ok(true)
}

// ---- Skills destinations ---------------------------------------------------
//
// Skills destinations are their own list and their own CRUD surface.
// They are never merged with agent destinations or inferred from a
// checkout/harness installation. The only built-in default is the
// historical OpenCode global skills root (`Paths.skills_dir`), used
// when the settings file has never written an explicit skill list.

fn skill_source_root(paths: &crate::store::Paths) -> Result<&Path> {
    paths.canonical_dir.parent().ok_or_else(|| {
        anyhow!(
            "canonical source `{}` has no parent directory",
            paths.canonical_dir.display()
        )
    })
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    a == b || a.starts_with(b) || b.starts_with(a)
}

/// Reject any existing symlink among the ancestor components of
/// `path` (from the filesystem root down to, but excluding, the final
/// destination component, which is validated by the caller). Missing
/// trailing components are allowed so a destination directory may be
/// registered before it exists; once a component is NotFound, deeper
/// components cannot exist either.
fn reject_symlink_ancestors(kind: &str, name: &str, path: &Path) -> Result<()> {
    use std::path::Component;
    let mut components = path.components().peekable();
    let mut cursor = PathBuf::new();
    while let Some(component) = components.next() {
        cursor.push(component.as_os_str());
        if components.peek().is_none() {
            break;
        }
        if matches!(component, Component::Prefix(_) | Component::RootDir) {
            continue;
        }
        match fs::symlink_metadata(&cursor) {
            Ok(meta) if meta.file_type().is_symlink() => bail!(
                "{} `{}` path `{}` has a symlink ancestor `{}`; refusing to follow links",
                kind,
                name,
                path.display(),
                cursor.display()
            ),
            Ok(meta) if !meta.is_dir() => bail!(
                "{} `{}` path `{}` has a non-directory ancestor `{}`",
                kind,
                name,
                path.display(),
                cursor.display()
            ),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(anyhow!("stat {}: {}", cursor.display(), e)),
        }
    }
    Ok(())
}

fn validate_skill_destination_for_source(
    destination: &SkillDestination,
    source_root: &Path,
) -> Result<()> {
    let name = destination.name.trim();
    if name.is_empty() {
        bail!("skill destination name must not be empty");
    }
    if name != destination.name {
        bail!(
            "skill destination name `{}` must not have leading or trailing whitespace",
            destination.name
        );
    }
    let raw_path = destination.path.trim();
    if raw_path.is_empty() {
        bail!(
            "skill destination `{}` path must not be empty",
            destination.name
        );
    }
    let path = PathBuf::from(&destination.path);
    if !path.is_absolute() {
        bail!(
            "skill destination `{}` path `{}` must be an absolute path",
            destination.name,
            destination.path
        );
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        bail!(
            "skill destination `{}` path `{}` must not contain `..` parent components",
            destination.name,
            path.display()
        );
    }
    let check_path = path_for_fs_check(&path);
    reject_symlink_ancestors("skill destination", &destination.name, &check_path)?;
    match fs::symlink_metadata(&check_path) {
        Ok(meta) if meta.file_type().is_symlink() => bail!(
            "skill destination `{}` path `{}` is a symlink; refusing to follow links",
            destination.name,
            path.display()
        ),
        Ok(meta) if !meta.is_dir() => bail!(
            "skill destination `{}` path `{}` is not a directory",
            destination.name,
            path.display()
        ),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(anyhow!("stat {}: {}", path.display(), e)),
    }
    let dest_norm = normalize_absolute_path(&path);
    let source_norm = normalize_absolute_path(source_root);
    if paths_overlap(&dest_norm, &source_norm) {
        bail!(
            "skill destination `{}` path `{}` overlaps the canonical source `{}`; refusing to sync onto the source tree",
            destination.name,
            path.display(),
            source_root.display()
        );
    }
    Ok(())
}

fn validate_skill_destinations_for_source(
    source_root: &Path,
    destinations: &[SkillDestination],
    agent_destinations: &[Destination],
) -> Result<()> {
    let mut names = std::collections::BTreeMap::new();
    let mut seen_paths: Vec<(String, String, PathBuf)> = Vec::new();
    for destination in destinations {
        validate_skill_destination_for_source(destination, source_root)?;
        if let Some(previous) = names.insert(destination.name.clone(), destination.path.clone()) {
            bail!(
                "duplicate skill destination name `{}` (paths `{}` and `{}`)",
                destination.name,
                previous,
                destination.path
            );
        }
        let key_path = destination.normalized_path();
        for (previous_name, previous_display, previous_path) in &seen_paths {
            if *previous_path == key_path {
                bail!(
                    "duplicate skill destination path `{}` for `{}` and `{}`",
                    destination.path,
                    previous_name,
                    destination.name
                );
            }
            if paths_overlap(&key_path, previous_path) {
                bail!(
                    "skill destination `{}` path `{}` overlaps skill destination `{}` path `{}`; refusing overlapping destinations",
                    destination.name,
                    destination.path,
                    previous_name,
                    previous_display
                );
            }
        }
        for agent in agent_destinations {
            let agent_path = normalize_absolute_path(&agent.path_buf());
            if paths_overlap(&key_path, &agent_path) {
                bail!(
                    "skill destination `{}` path `{}` overlaps agent destination `{}` path `{}`; refusing to mix skills and agents",
                    destination.name,
                    destination.path,
                    agent.name,
                    agent.path
                );
            }
        }
        seen_paths.push((
            destination.name.clone(),
            destination.path.clone(),
            key_path,
        ));
    }
    Ok(())
}

fn stored_skill_destinations(settings: Option<&Settings>) -> Vec<SkillDestination> {
    settings
        .map(|settings| settings.skill_destinations.clone())
        .unwrap_or_default()
}

/// Validate one skills destination: non-empty trimmed name, absolute
/// path, existing targets must be directories (never symlinks), and
/// the directory must not overlap the configured source tree.
pub fn validate_skill_destination(
    paths: &crate::store::Paths,
    destination: &SkillDestination,
) -> Result<()> {
    validate_skill_destination_for_source(destination, skill_source_root(paths)?)
}

/// Validate one skills destination and also reject overlap with any
/// currently persisted agent destination. Used by the legacy OpenCode
/// skills flow, which must stay protected even after OpenCode was
/// explicitly removed from `skill_destinations`.
pub fn validate_skill_destination_with_agents(
    paths: &crate::store::Paths,
    destination: &SkillDestination,
) -> Result<()> {
    validate_skill_destination(paths, destination)?;
    if let Some(settings) = load_settings(&paths.settings_file)? {
        validate_agent_skill_overlap(&settings.destinations, std::slice::from_ref(destination))?;
    }
    Ok(())
}

/// Validate a full skills destination list: every entry valid, names
/// and normalized paths distinct, no nested/overlapping destinations,
/// and no overlap with the configured source tree.
pub fn validate_skill_destinations(
    paths: &crate::store::Paths,
    destinations: &[SkillDestination],
) -> Result<()> {
    validate_skill_destinations_for_source(skill_source_root(paths)?, destinations, &[])
}

pub fn validate_skill_destinations_with_agents(
    paths: &crate::store::Paths,
    destinations: &[SkillDestination],
    agent_destinations: &[Destination],
) -> Result<()> {
    validate_skill_destinations_for_source(skill_source_root(paths)?, destinations, agent_destinations)
}

/// Read the persisted skills destination records without validating
/// them (settings repair path). A missing settings file or missing
/// field yields an empty list; there is no implicit destination.
pub fn load_skill_destination_records(
    paths: &crate::store::Paths,
) -> Result<Vec<SkillDestination>> {
    let settings = load_settings(&paths.settings_file)?;
    Ok(stored_skill_destinations(settings.as_ref()))
}

/// Read and validate the persisted skills destination list. A missing
/// settings file or a legacy settings file without the field yields an
/// empty list. The OpenCode path is only included when explicitly
/// registered.
pub fn load_skill_destinations(paths: &crate::store::Paths) -> Result<Vec<SkillDestination>> {
    let settings = load_settings(&paths.settings_file)?;
    let destinations = stored_skill_destinations(settings.as_ref());
    let agent_destinations = settings
        .as_ref()
        .map(|settings| settings.destinations.as_slice())
        .unwrap_or(&[]);
    validate_skill_destinations_with_agents(paths, &destinations, agent_destinations)?;
    Ok(destinations)
}

/// Require that `destination` is currently registered in settings
/// with the same name and exact persisted directory path text. Matching
/// deliberately avoids filesystem canonicalization so a stale symlink
/// alias cannot resolve onto a reassigned entry.
pub fn ensure_skill_destination_registered(
    paths: &crate::store::Paths,
    destination: &SkillDestination,
) -> Result<()> {
    validate_skill_destination(paths, destination)?;
    let destinations = load_skill_destinations(paths)?;
    if !destinations
        .iter()
        .any(|current| current.name == destination.name && current.path == destination.path)
    {
        bail!(
            "skill destination `{}` at `{}` is not currently registered; refresh skill destinations before applying",
            destination.name,
            destination.path
        );
    }
    Ok(())
}

/// Replace the persisted skills destination list, preserving checkout
/// path, the inert legacy `activeProfile` key, and agent destinations.
/// Validation runs before any write. Removing an entry from the list is an
/// unregister only: it never touches target files or the ownership
/// manifest.
pub fn save_skill_destinations(
    paths: &crate::store::Paths,
    destinations: &[SkillDestination],
) -> Result<()> {
    let mut settings = load_settings(&paths.settings_file)?.ok_or_else(|| {
        anyhow!("settings.json has no checkout_path configured; configure a checkout first")
    })?;
    validate_skill_destinations_with_agents(paths, destinations, &settings.destinations)?;
    if settings.skill_destinations != destinations {
        settings.skill_destinations = destinations.to_vec();
        save_settings(&paths.settings_file, &settings)?;
    }
    Ok(())
}

/// Edit one existing skills destination in place. `original`
/// identifies the currently effective entry by name and persisted path
/// text; `updated` replaces it in the same list position. Target files
/// and ownership history are never moved or deleted, and path changes
/// do not transfer ownership to the new directory.
pub fn update_skill_destination(
    paths: &crate::store::Paths,
    original: &SkillDestination,
    updated: SkillDestination,
) -> Result<()> {
    let mut destinations = load_skill_destination_records(paths)?;
    let matches: Vec<usize> = destinations
        .iter()
        .enumerate()
        .filter(|(_, current)| current.name == original.name && current.path == original.path)
        .map(|(index, _)| index)
        .collect();
    let index = match matches.as_slice() {
        [index] => *index,
        [] => bail!(
            "skill destination `{}` at `{}` is not currently registered; refresh skill destinations before editing",
            original.name,
            original.path
        ),
        _ => bail!(
            "skill destination `{}` at `{}` is ambiguous in settings; refresh skill destinations before editing",
            original.name,
            original.path
        ),
    };
    destinations[index] = updated;
    save_skill_destinations(paths, &destinations)
}

/// Register one skills destination, rejecting duplicate names/paths,
/// overlaps, and source overlap through [`save_skill_destinations`].
pub fn register_skill_destination(
    paths: &crate::store::Paths,
    destination: SkillDestination,
) -> Result<()> {
    let mut destinations = load_skill_destination_records(paths)?;
    destinations.push(destination);
    save_skill_destinations(paths, &destinations)
}

/// Unregister a skills destination by name. Only settings change;
/// target files and per-path ownership history are untouched.
pub fn unregister_skill_destination(
    paths: &crate::store::Paths,
    name: &str,
) -> Result<bool> {
    let mut destinations = load_skill_destination_records(paths)?;
    let before = destinations.len();
    destinations.retain(|destination| destination.name != name);
    if destinations.len() == before {
        return Ok(false);
    }
    save_skill_destinations(paths, &destinations)?;
    Ok(true)
}

/// Unregister only the skills destination matching both original name
/// and exact persisted path text. A same-name reassignment is refused
/// instead of removed, and the resulting explicit list (including
/// `[]`) is persisted without reviving any implicit destination.
pub fn unregister_skill_destination_if_matches(
    paths: &crate::store::Paths,
    original: &SkillDestination,
) -> Result<bool> {
    let mut destinations = load_skill_destination_records(paths)?;
    let matches: Vec<usize> = destinations
        .iter()
        .enumerate()
        .filter(|(_, current)| current.name == original.name && current.path == original.path)
        .map(|(index, _)| index)
        .collect();
    let index = match matches.as_slice() {
        [index] => *index,
        [] => bail!(
            "skill destination `{}` at `{}` is not currently registered; refresh skill destinations before removing",
            original.name,
            original.path
        ),
        _ => bail!(
            "skill destination `{}` at `{}` is ambiguous in settings; refresh skill destinations before removing",
            original.name,
            original.path
        ),
    };
    destinations.remove(index);
    save_skill_destinations(paths, &destinations)?;
    Ok(true)
}

/// Confirm a configured checkout is real, is a directory, and
/// carries an `agents/` directory. The path must be absolute so the
/// config stays portable across `cwd` changes, and the directory must
/// not be a symlink so the canonical source is never reachable
/// through an indirection the user did not explicitly author. An
/// empty `agents/` directory is allowed — the user may have cleared
/// it intentionally, and the runtime will surface that as "no
/// agents" rather than refusing to start. The check is intentionally
/// strict on the bits it can verify: a missing or relocated checkout
/// fails closed so the user is told *now* rather than letting the
/// runtime silently fall back.
pub fn validate_checkout_path(checkout_path: &Path) -> Result<()> {
    if !checkout_path.is_absolute() {
        bail!(
            "configured checkout path `{}` must be an absolute path",
            checkout_path.display()
        );
    }
    let check_path = path_for_fs_check(checkout_path);
    if !check_path.exists() {
        bail!(
            "configured checkout path `{}` does not exist; point settings.json at a checked-out repo or use the Settings menu to set a new path",
            checkout_path.display()
        );
    }
    let meta = fs::symlink_metadata(&check_path)
        .with_context(|| format!("stat {}", checkout_path.display()))?;
    if meta.file_type().is_symlink() {
        bail!(
            "configured checkout path `{}` is a symlink; refusing to follow links for the canonical source root",
            checkout_path.display()
        );
    }
    if !meta.is_dir() {
        bail!(
            "configured checkout path `{}` is not a directory",
            checkout_path.display()
        );
    }
    let agents = check_path.join("agents");
    match fs::symlink_metadata(&agents) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => bail!("`{}/agents` is not a directory", checkout_path.display()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => bail!(
            "`{}/agents` does not exist; the checkout must contain an `agents/` directory",
            checkout_path.display()
        ),
        Err(e) => return Err(anyhow!("stat {}: {}", agents.display(), e)),
    }
    Ok(())
}

/// Resolve the canonical `agents/` directory the rest of the app
/// should use, given a `Settings`. The path is validated here (rather
/// than at write time) so a corrupt or stale settings file is caught
/// at startup. A failing validation here is the runtime's "missing
/// checkout fail closed" boundary: callers must surface the error
/// rather than papering over it with an empty canonical set.
pub fn canonical_dir_from(_agenthd_root: &Path, settings: &Settings) -> Result<PathBuf> {
    let raw = &settings.checkout_path;
    if raw.trim().is_empty() {
        bail!("settings.json has no checkout_path configured");
    }
    let path = PathBuf::from(raw);
    validate_checkout_path(&path)?;
    let canonical = path.join("agents");
    validate_destinations_against_source(&canonical, &settings.destinations)?;
    validate_skill_destinations_for_source(
        &path,
        &settings.skill_destinations,
        &settings.destinations,
    )?;
    Ok(canonical)
}

/// Walk upward from `start` looking for a directory whose immediate
/// `agents/` child is a real directory. Returns the absolute path of
/// the first match, or `None`. The walk stops at the filesystem root
/// so a long chain of unrelated ancestors cannot loop forever.
///
/// This is intentionally cheap and side-effect free: it does not
/// call `validate_checkout_path`, which is stricter (refuses
/// symlinks, insists the path is absolute, etc.). Callers that
/// intend to consume the returned path as a configured checkout
/// must still run it through `validate_checkout_path` before
/// persisting.
///
/// The runtime does NOT use this helper to silently infer a
/// configured checkout. The single-source design treats any path it
/// would return as a hint at most; production code surfaces the
/// Settings screen gated with the on-disk truth instead. The helper
/// is kept here (and reachable from the `store` parent) so tests
/// and diagnostic tooling can inspect what the walk would have found
/// without baking the inference into the boot path.
#[cfg_attr(not(test), allow(dead_code))]
pub fn find_checkout_root_from(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start.to_path_buf());
    while let Some(dir) = current {
        let agents = dir.join("agents");
        if agents.is_dir() {
            return Some(dir);
        }
        current = dir.parent().map(Path::to_path_buf);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn load_returns_none_when_missing() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        assert!(load_settings(&settings_file_path(root)).unwrap().is_none());
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let settings = Settings::new("/some/abs/path");
        save_settings(&settings_file_path(root), &settings).unwrap();
        let loaded = load_settings(&settings_file_path(root))
            .unwrap()
            .expect("settings file should exist");
        assert_eq!(loaded, settings);
    }

    #[test]
    fn malformed_settings_is_an_error() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let path = settings_file_path(root);
        fs::create_dir_all(root).unwrap();
        fs::write(&path, b"{not-json").unwrap();
        let err = load_settings(&path).unwrap_err().to_string();
        assert!(err.contains("malformed"), "got: {}", err);
    }

    #[test]
    fn canonical_dir_uses_checkout_agents_subdir() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let agents = root.join("agents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("scout.md"), b"---\n").unwrap();
        let settings = Settings::new(root.to_str().unwrap());
        let canonical = canonical_dir_from(&PathBuf::from("/tmp/agenthd-test"), &settings).unwrap();
        assert_eq!(canonical, root.join("agents"));
    }

    #[test]
    fn canonical_dir_rejects_missing_path() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("agents")).unwrap();
        // Non-existent subpath of an existing tempdir so the path
        // is absolute on the host platform (the Unix-style
        // literal `/this/path/...` is NOT absolute on Windows and
        // would trip the absolute-path gate instead of the
        // missing-checkout gate this test is asserting).
        let missing = dir.path().join("does-not-exist");
        let settings = Settings::new(missing.to_string_lossy());
        let err = canonical_dir_from(root, &settings).unwrap_err().to_string();
        assert!(err.contains("does not exist"), "got: {}", err);
    }

    #[test]
    fn canonical_dir_rejects_empty_checkout_path() {
        let settings = Settings::new("");
        let err = canonical_dir_from(&PathBuf::from("/tmp/agenthd-test"), &settings)
            .unwrap_err()
            .to_string();
        assert!(err.contains("no checkout_path"), "got: {}", err);
    }

    #[test]
    fn validate_rejects_missing_path() {
        // Non-existent subpath of an existing tempdir so the path
        // is absolute on the host platform (the Unix-style
        // literal `/this/path/...` is NOT absolute on Windows and
        // would trip the absolute-path gate instead of the
        // missing-checkout gate this test is asserting).
        let dir = TempDir::new().unwrap();
        let missing = dir.path().join("does-not-exist");
        let err = validate_checkout_path(&missing).unwrap_err().to_string();
        assert!(err.contains("does not exist"), "got: {}", err);
    }

    #[test]
    fn validate_rejects_non_directory() {
        let dir = TempDir::new().unwrap();
        let file = dir.path().join("not-a-dir");
        fs::write(&file, b"x").unwrap();
        let err = validate_checkout_path(&file).unwrap_err().to_string();
        assert!(err.contains("not a directory"), "got: {}", err);
    }

    #[test]
    fn validate_rejects_missing_agents_subdir() {
        let dir = TempDir::new().unwrap();
        // Empty tempdir, no `agents/` child.
        let err = validate_checkout_path(dir.path()).unwrap_err().to_string();
        assert!(err.contains("does not exist"), "got: {}", err);
    }

    #[test]
    fn validate_accepts_empty_agents_dir() {
        // An empty `agents/` directory is intentional: the user may
        // have cleared it. The runtime surfaces "no agents" through
        // the normal empty-canonical-list path instead of refusing to
        // start.
        let dir = TempDir::new().unwrap();
        let agents = dir.path().join("agents");
        fs::create_dir_all(&agents).unwrap();
        validate_checkout_path(dir.path()).unwrap();
    }

    #[test]
    fn validate_accepts_agents_dir_with_non_md_files() {
        // Non-`.md` files in `agents/` are ignored by the loader; the
        // validator only insists on the directory existing.
        let dir = TempDir::new().unwrap();
        let agents = dir.path().join("agents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("readme.txt"), b"hello").unwrap();
        validate_checkout_path(dir.path()).unwrap();
    }

    #[test]
    fn validate_rejects_relative_path() {
        // `validate_checkout_path` is also the entry point for
        // `--repo <path>` on the CLI; relative paths must be refused
        // up front so the user gets a clear error instead of a
        // config that breaks on the next `cd`.
        let dir = TempDir::new().unwrap();
        let agents = dir.path().join("agents");
        fs::create_dir_all(&agents).unwrap();
        let cwd = std::env::current_dir().unwrap();
        let rel = match cwd.join(dir.path()).strip_prefix(&cwd) {
            Ok(p) => p.to_path_buf(),
            Err(_) => return,
        };
        let err = validate_checkout_path(&rel).unwrap_err().to_string();
        assert!(
            err.contains("absolute"),
            "expected absolute-path rejection, got: {}",
            err
        );
    }

    #[test]
    fn validate_accepts_a_real_checkout() {
        let dir = TempDir::new().unwrap();
        let agents = dir.path().join("agents");
        fs::create_dir_all(&agents).unwrap();
        fs::write(agents.join("scout.md"), b"---\n").unwrap();
        validate_checkout_path(dir.path()).unwrap();
    }

    #[test]
    fn validate_rejects_symlinked_root() {
        let dir = TempDir::new().unwrap();
        let target = dir.path().join("target");
        fs::create_dir_all(&target).unwrap();
        let link = dir.path().join("link");
        // On Windows symlink_dir can fail without
        // SeCreateSymbolicLinkPrivilege; skip in that case so the
        // rest of the suite still runs.
        #[cfg(unix)]
        let made_link = std::os::unix::fs::symlink(&target, &link).is_ok();
        #[cfg(windows)]
        let made_link = std::os::windows::fs::symlink_dir(&target, &link).is_ok();
        if !made_link {
            // Skip the test in environments that can't create symlinks.
            return;
        }
        let err = validate_checkout_path(&link).unwrap_err().to_string();
        assert!(
            err.contains("symlink") || err.contains("not a directory"),
            "got: {}",
            err
        );
    }

    #[test]
    fn settings_file_path_lives_under_root() {
        let root = PathBuf::from("/tmp/agenthd-settings-test");
        assert_eq!(
            settings_file_path(&root),
            PathBuf::from("/tmp/agenthd-settings-test/settings.json")
        );
    }

    #[test]
    fn find_checkout_root_finds_ancestor_with_agents() {
        // The walk stops at the FIRST directory whose immediate
        // `agents/` child is a directory. With `agents/` inside the
        // deep directory itself, the function returns that deep
        // directory; with `agents/` only inside an ancestor, the
        // walk reaches that ancestor.
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("checkout");
        let deep = root.join("a").join("b").join("c");
        fs::create_dir_all(deep.join("agents")).unwrap();
        assert_eq!(find_checkout_root_from(&deep).unwrap(), deep);

        // Now move the `agents/` directory up so the walk has to
        // traverse ancestors before finding one.
        fs::remove_dir_all(deep.join("agents")).unwrap();
        fs::create_dir_all(root.join("agents")).unwrap();
        assert_eq!(find_checkout_root_from(&deep).unwrap(), root);
    }

    #[test]
    fn find_checkout_root_returns_none_when_no_ancestor_matches() {
        let dir = TempDir::new().unwrap();
        let deep = dir.path().join("a").join("b").join("c");
        fs::create_dir_all(&deep).unwrap();
        assert!(find_checkout_root_from(&deep).is_none());
    }

    // ---------- D5 settings.json compatibility pins ----------
    //
    // These tests pin the schema / route / migration-free
    // compatibility contract:
    // - unknown fields are accepted on load and dropped on
    //   save (no migration; future fields are invisible to
    //   older binaries);
    // - whitespace-only `checkout_path` is rejected as
    //   empty (the runtime never silently falls back);
    // - JSON type-invalid files (e.g. an array at the root,
    //   a number instead of an object) fail with an
    //   explicit parse error;
    // - a stale `save_settings` over an unmodified bytes
    //   payload round-trips byte-for-byte.

    /// Unknown fields on load are accepted (forward compat)
    /// and dropped on save. The round-tripped file must not
    /// carry the unknown key.
    #[test]
    fn unknown_fields_accepted_on_load_and_dropped_on_save() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let path = settings_file_path(root);
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(
            &path,
            br#"{
                "checkout_path": "/some/abs/path",
                "future_field": {"nested": true},
                "another_unknown": 42
            }"#,
        )
        .unwrap();
        let loaded = load_settings(&path).unwrap().expect("file exists");
        assert_eq!(loaded.checkout_path, "/some/abs/path");
        // Resave — the unknown fields must not appear in the
        // serialized output.
        save_settings(&path, &loaded).unwrap();
        let written = std::fs::read_to_string(&path).unwrap();
        assert!(
            !written.contains("future_field") && !written.contains("another_unknown"),
            "unknown fields must not appear in the reserialized settings, got: {written}"
        );
        // Round-trip is stable.
        let reloaded = load_settings(&path).unwrap().unwrap();
        assert_eq!(reloaded, loaded);
    }

    /// Whitespace-only `checkout_path` is rejected by
    /// `canonical_dir_from` (it already rejects the empty
    /// string); this test pins the same behavior for any
    /// other all-whitespace payload so a future schema
    /// relaxation cannot quietly accept it.
    #[test]
    fn whitespace_only_checkout_path_is_rejected() {
        let settings = Settings::new("   \t  \n  ");
        let err = canonical_dir_from(&PathBuf::from("/tmp/agenthd-test"), &settings)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("no checkout_path") || err.contains("empty"),
            "expected empty-checkout rejection, got: {err}"
        );
    }

    /// Type-invalid JSON (root is an array, not an object)
    /// fails with an explicit parse error.
    #[test]
    fn type_invalid_json_fails_with_explicit_error() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let path = settings_file_path(root);
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(&path, b"[1, 2, 3]").unwrap();
        let err = load_settings(&path).unwrap_err().to_string();
        assert!(
            err.contains("malformed"),
            "expected malformed-JSON error, got: {err}"
        );
    }

    /// Settings without an `activeProfile` key must load and resave
    /// without inventing the key.
    #[test]
    fn settings_without_active_profile_resave_without_inventing_key() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let path = settings_file_path(root);
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(&path, br#"{"checkout_path":"/some/abs/path"}"#).unwrap();

        let loaded = load_settings(&path).unwrap().expect("file exists");
        assert_eq!(loaded.checkout_path, "/some/abs/path");
        assert_eq!(loaded.legacy_active_profile, None);

        save_settings(&path, &loaded).unwrap();
        let written = std::fs::read_to_string(&path).unwrap();
        assert!(
            !written.contains("activeProfile") && !written.contains("active_profile"),
            "new settings must not invent a legacy profile key: {written}"
        );
    }

    #[test]
    fn legacy_active_profile_loads_without_effect_and_preserves_key_on_save() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let path = settings_file_path(root);
        std::fs::create_dir_all(root).unwrap();
        std::fs::write(
            &path,
            br#"{"checkout_path":"/some/abs/path","activeProfile":"fast"}"#,
        )
        .unwrap();
        let loaded = load_settings(&path).unwrap().unwrap();
        assert_eq!(loaded.checkout_path, "/some/abs/path");
        assert!(loaded.destinations.is_empty());
        assert!(loaded.skill_destinations.is_empty());
        assert_eq!(
            loaded.legacy_active_profile.as_ref(),
            Some(&serde_json::json!("fast"))
        );

        save_settings(&path, &loaded).unwrap();
        let written = std::fs::read_to_string(&path).unwrap();
        assert!(
            written.contains("\"activeProfile\": \"fast\""),
            "legacy profile key must be preserved without destructive migration: {written}"
        );

        std::fs::write(
            &path,
            br#"{"checkout_path":"/some/abs/path","active_profile":"legacy-snake"}"#,
        )
        .unwrap();
        let loaded = load_settings(&path).unwrap().unwrap();
        assert_eq!(
            loaded.legacy_active_profile.as_ref(),
            Some(&serde_json::json!("legacy-snake"))
        );
    }

    #[test]
    fn for_checkout_preserves_legacy_active_profile_without_effect() {
        let previous = Settings {
            checkout_path: "/checkout/one".to_string(),
            legacy_active_profile: Some(serde_json::json!("fast")),
            destinations: Vec::new(),
            skill_destinations: Vec::new(),
        };
        assert_eq!(
            Settings::for_checkout("/checkout/one", Some(&previous)).legacy_active_profile,
            Some(serde_json::json!("fast"))
        );
        assert_eq!(
            Settings::for_checkout("/checkout/two", Some(&previous)).legacy_active_profile,
            Some(serde_json::json!("fast"))
        );
        assert_eq!(
            Settings::for_checkout("/checkout/one", None).legacy_active_profile,
            None
        );
    }

    /// `save_settings` over an unchanged `Settings` value
    /// round-trips byte-stable: the on-disk bytes are not
    /// rewritten in a way that diffs against the seed.
    #[test]
    fn save_round_trip_byte_stable_on_unchanged_settings() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let settings = Settings::new("/some/abs/path");
        save_settings(&settings_file_path(root), &settings).unwrap();
        let before = std::fs::read(&settings_file_path(root)).unwrap();
        save_settings(&settings_file_path(root), &settings).unwrap();
        let after = std::fs::read(&settings_file_path(root)).unwrap();
        assert_eq!(
            before, after,
            "save_settings over unchanged payload must not rewrite bytes"
        );
    }

    fn setup_destination_paths(dir: &TempDir) -> crate::store::Paths {
        let root = dir.path();
        let checkout = root.join("checkout");
        let agents = checkout.join("agents");
        fs::create_dir_all(&agents).unwrap();
        let paths = crate::store::Paths {
            agenthd_root: root.join(".agenthd"),
            canonical_dir: agents,
            state_file: root.join(".agenthd").join("state.json"),
            target_dir: root.join(".config").join("opencode").join("agents"),
            pi_target_dir: root.join(".pi").join("agent").join("agents"),
            skills_dir: root.join(".config").join("opencode").join("skills"),
            settings_file: root.join(".agenthd").join("settings.json"),
        };
        save_settings(
            &paths.settings_file,
            &Settings::new(checkout.to_string_lossy().into_owned()),
        )
        .unwrap();
        paths
    }

    #[test]
    fn fresh_settings_have_empty_destinations_and_legacy_settings_load_empty() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let settings = Settings::new("/some/abs/path");
        assert!(settings.destinations.is_empty());
        save_settings(&settings_file_path(root), &settings).unwrap();

        let legacy_path = root.join("legacy-settings.json");
        fs::write(&legacy_path, br#"{"checkout_path":"/some/abs/path"}"#).unwrap();
        let loaded = load_settings(&legacy_path).unwrap().unwrap();
        assert!(loaded.destinations.is_empty());

        let paths = setup_destination_paths(&dir);
        let custom = vec![
            Destination::new(
                "Team Claude",
                dir.path().join("claude/agents").to_string_lossy(),
            ),
            Destination::new(
                "Scratch",
                dir.path().join("scratch/agents").to_string_lossy(),
            ),
        ];
        save_destinations(&paths, &custom).unwrap();
        assert_eq!(load_destinations(&paths).unwrap(), custom);
    }

    #[test]
    fn destinations_validate_names_distinct_paths_and_source_overlap() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let good = Destination::new("Custom", dir.path().join("custom/agents").to_string_lossy());
        assert!(validate_destination(&paths, &good).is_ok());
        assert!(validate_destinations(&paths, std::slice::from_ref(&good)).is_ok());

        let mut empty_name = good.clone();
        empty_name.name = " ".to_string();
        assert!(validate_destination(&paths, &empty_name).is_err());

        let relative = Destination::new("Relative", "relative/agents");
        assert!(validate_destination(&paths, &relative).is_err());

        let duplicate_name = Destination::new("Custom", dir.path().join("other").to_string_lossy());
        assert!(validate_destinations(&paths, &[good.clone(), duplicate_name]).is_err());

        let duplicate_path = Destination::new(
            "Same path different spelling",
            format!("{}/./agents", dir.path().join("custom").display()),
        );
        assert!(validate_destinations(&paths, &[good.clone(), duplicate_path]).is_err());

        let same_as_source =
            Destination::new("Source", paths.canonical_dir.to_string_lossy().into_owned());
        assert!(validate_destination(&paths, &same_as_source).is_err());

        let ancestor_of_source =
            Destination::new("Ancestor", dir.path().join("checkout").to_string_lossy());
        assert!(validate_destination(&paths, &ancestor_of_source).is_err());

        let inside_source = Destination::new(
            "Inside",
            paths
                .canonical_dir
                .join("nested")
                .to_string_lossy()
                .into_owned(),
        );
        assert!(validate_destination(&paths, &inside_source).is_err());

        let symlink = dir.path().join("linked/agents");
        fs::create_dir_all(dir.path().join("real/agents")).unwrap();
        fs::create_dir_all(dir.path().join("linked")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("real/agents"), &symlink).unwrap();
        let linked = Destination::new("Linked", symlink.to_string_lossy());
        assert!(validate_destination(&paths, &linked).is_err());
    }

    #[test]
    fn for_checkout_preserves_registered_destinations_across_checkout_changes() {
        let previous = Settings {
            checkout_path: "/checkout/one".to_string(),
            legacy_active_profile: Some(serde_json::json!("fast")),
            destinations: vec![Destination::new("Custom", "/tmp/custom-dest")],
            skill_destinations: vec![SkillDestination::new("Skills", "/tmp/custom-skills")],
        };
        let changed = Settings::for_checkout("/checkout/two", Some(&previous));
        assert_eq!(changed.legacy_active_profile, Some(serde_json::json!("fast")));
        assert_eq!(changed.destinations, previous.destinations);
        assert_eq!(changed.skill_destinations, previous.skill_destinations);
    }

    #[test]
    fn unregister_destination_never_deletes_files_or_ownership_history() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let target_dir = dir.path().join("custom/agents");
        fs::create_dir_all(&target_dir).unwrap();
        let target_file = target_dir.join("scout.md");
        fs::write(
            &target_file,
            b"---\ndescription: x\nmode: subagent\n---\nbody\n",
        )
        .unwrap();
        let destination = Destination::new("Custom", target_dir.to_string_lossy().into_owned());
        register_destination(&paths, destination.clone()).unwrap();
        assert_eq!(
            load_destinations(&paths).unwrap(),
            vec![destination.clone()]
        );

        let state_bytes = br#"{"installed_by_destination":{"/tmp/example":{"scout.md":"abc"}}}"#;
        fs::write(&paths.state_file, state_bytes).unwrap();

        assert!(unregister_destination(&paths, "Custom").unwrap());
        assert!(!unregister_destination(&paths, "Custom").unwrap());
        assert!(load_destinations(&paths).unwrap().is_empty());
        assert_eq!(
            fs::read(&target_file).unwrap(),
            b"---\ndescription: x\nmode: subagent\n---\nbody\n",
            "unregistering must never delete destination files"
        );
        assert_eq!(
            fs::read(&paths.state_file).unwrap(),
            state_bytes,
            "unregistering must preserve ownership history"
        );
    }

    #[test]
    fn destination_rejects_parent_components_including_symlink_bypass() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);

        // Plain `..` is rejected rather than lexically collapsed.
        let parent = Destination::new(
            "Parent",
            dir.path().join("custom/../agents").to_string_lossy(),
        );
        let err = validate_destination(&paths, &parent)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains(".."),
            "expected parent-component rejection: {err}"
        );

        // A symlink followed by `..` can resolve to the canonical
        // source even when lexical normalization would point elsewhere.
        #[cfg(unix)]
        {
            let link = dir.path().join("source-link");
            std::os::unix::fs::symlink(&paths.canonical_dir, &link).unwrap();
            let bypass =
                Destination::new("Bypass", link.join("..").join("agents").to_string_lossy());
            let err = validate_destination(&paths, &bypass)
                .unwrap_err()
                .to_string();
            assert!(
                err.contains(".."),
                "expected symlink/../ source bypass rejection: {err}"
            );
        }
    }

    #[test]
    fn update_destination_renames_in_place_without_touching_files_ownership_or_order() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let team_dir = dir.path().join("team/agents");
        let scratch_dir = dir.path().join("scratch/agents");
        fs::create_dir_all(&team_dir).unwrap();
        let target_file = team_dir.join("scout.md");
        fs::write(&target_file, b"keep me").unwrap();
        let state_bytes = br#"{"installed_by_destination":{"/tmp/old":{"scout.md":"hash"}}}"#;
        fs::write(&paths.state_file, state_bytes).unwrap();
        let original = Destination::new("Team", team_dir.to_string_lossy().into_owned());
        save_destinations(
            &paths,
            &[
                original.clone(),
                Destination::new("Scratch", scratch_dir.to_string_lossy().into_owned()),
            ],
        )
        .unwrap();

        update_destination(
            &paths,
            &original,
            Destination::new("Team Renamed", team_dir.to_string_lossy().into_owned()),
        )
        .unwrap();

        let loaded = load_destinations(&paths).unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].name, "Team Renamed");
        assert_eq!(
            loaded[0].path, original.path,
            "path stays on the same directory"
        );
        assert_eq!(loaded[1].name, "Scratch", "order is preserved in place");
        assert_eq!(fs::read(&target_file).unwrap(), b"keep me");
        assert_eq!(fs::read(&paths.state_file).unwrap(), state_bytes);
    }

    #[test]
    fn update_destination_path_change_keeps_files_and_ownership_on_old_path() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let old_dir = dir.path().join("old-agents");
        let new_dir = dir.path().join("new-agents");
        fs::create_dir_all(&old_dir).unwrap();
        fs::write(old_dir.join("scout.md"), b"old file").unwrap();
        let state_bytes = format!(
            r#"{{"installed_by_destination":{{"{}":{{"scout.md":"oldhash"}}}}}}"#,
            old_dir.display()
        );
        fs::write(&paths.state_file, &state_bytes).unwrap();
        let original = Destination::new("Team", old_dir.to_string_lossy().into_owned());
        register_destination(&paths, original.clone()).unwrap();

        update_destination(
            &paths,
            &original,
            Destination::new("Team", new_dir.to_string_lossy().into_owned()),
        )
        .unwrap();

        let loaded = load_destinations(&paths).unwrap();
        assert_eq!(loaded[0].path, new_dir.to_string_lossy());
        assert_eq!(
            fs::read(old_dir.join("scout.md")).unwrap(),
            b"old file",
            "editing must never move or delete old target files"
        );
        assert!(
            !new_dir.exists(),
            "editing metadata must not create or move into the new directory"
        );
        assert_eq!(
            fs::read_to_string(&paths.state_file).unwrap(),
            state_bytes,
            "ownership stays bound to the old path and is not transferred"
        );
        let state: crate::store::State = crate::store::State::load(&paths.state_file).unwrap();
        assert!(state
            .installed_by_destination
            .contains_key(&old_dir.to_string_lossy().into_owned()));
        assert!(!state
            .installed_by_destination
            .contains_key(&new_dir.to_string_lossy().into_owned()));
    }

    #[test]
    fn update_destination_rejects_collisions_and_invalid_updates_without_writing() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let team_dir = dir.path().join("team/agents");
        let other_dir = dir.path().join("other/agents");
        let original = Destination::new("Team", team_dir.to_string_lossy().into_owned());
        save_destinations(
            &paths,
            &[
                original.clone(),
                Destination::new("Other", other_dir.to_string_lossy().into_owned()),
            ],
        )
        .unwrap();
        let before = fs::read(&paths.settings_file).unwrap();

        let duplicate_name = Destination::new("Other", team_dir.to_string_lossy().into_owned());
        let err = update_destination(&paths, &original, duplicate_name)
            .unwrap_err()
            .to_string();
        assert!(err.contains("duplicate destination name"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let duplicate_path = Destination::new("Team", other_dir.to_string_lossy().into_owned());
        let err = update_destination(&paths, &original, duplicate_path)
            .unwrap_err()
            .to_string();
        assert!(err.contains("duplicate destination path"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let overlap = Destination::new("Team", paths.canonical_dir.to_string_lossy().into_owned());
        let err = update_destination(&paths, &original, overlap)
            .unwrap_err()
            .to_string();
        assert!(err.contains("overlaps the canonical source"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let parent = Destination::new(
            "Team",
            dir.path().join("custom/../agents").to_string_lossy(),
        );
        let err = update_destination(&paths, &original, parent)
            .unwrap_err()
            .to_string();
        assert!(err.contains(".."), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let relative = Destination::new("Team", "relative/agents");
        let err = update_destination(&paths, &original, relative)
            .unwrap_err()
            .to_string();
        assert!(err.contains("absolute"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);
    }

    #[test]
    fn update_destination_rejects_stale_original_identity() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let team_dir = dir.path().join("team/agents");
        let original = Destination::new("Team", team_dir.to_string_lossy().into_owned());
        register_destination(&paths, original.clone()).unwrap();
        let before = fs::read(&paths.settings_file).unwrap();

        let stale = Destination::new("Team", dir.path().join("moved/agents").to_string_lossy());
        let err = update_destination(
            &paths,
            &stale,
            Destination::new("New", team_dir.to_string_lossy().into_owned()),
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let stale_name = Destination::new("Old name", team_dir.to_string_lossy().into_owned());
        let err = update_destination(
            &paths,
            &stale_name,
            Destination::new("New", team_dir.to_string_lossy().into_owned()),
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);
    }

    #[test]
    fn directory_state_reports_available_missing_and_inaccessible() {
        let dir = TempDir::new().unwrap();
        let available = dir.path().join("available");
        fs::create_dir_all(&available).unwrap();
        assert_eq!(directory_state(&available), DirectoryState::Available);

        let missing = dir.path().join("missing");
        assert_eq!(directory_state(&missing), DirectoryState::Missing);

        let file = dir.path().join("file.txt");
        fs::write(&file, b"x").unwrap();
        assert!(matches!(
            directory_state(&file),
            DirectoryState::Inaccessible { ref reason } if reason.contains("not a directory")
        ));

        assert!(matches!(
            directory_state(Path::new("relative/path")),
            DirectoryState::Inaccessible { ref reason } if reason.contains("absolute")
        ));

        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&available, &link).unwrap();
            assert!(matches!(
                directory_state(&link),
                DirectoryState::Inaccessible { ref reason } if reason.contains("symlink")
            ));
        }
    }

    #[test]
    fn detect_destination_suggestions_uses_correct_opencode_and_codex_agents_paths() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let opencode_root = paths.target_dir.parent().unwrap().to_path_buf();
        let codex_root = dir.path().join(".codex");
        fs::create_dir_all(&opencode_root).unwrap();
        fs::create_dir_all(&codex_root).unwrap();

        let suggestions = detect_destination_suggestions(&paths, None, None);
        assert_eq!(suggestions.len(), 2);
        assert_eq!(suggestions[0].tool, "opencode");
        assert_eq!(suggestions[0].label, "OpenCode");
        assert_eq!(
            suggestions[0].path,
            opencode_root.join("agents").to_string_lossy()
        );
        assert_eq!(suggestions[0].directory_state, DirectoryState::Missing);
        assert_eq!(suggestions[1].tool, "codex");
        assert_eq!(suggestions[1].label, "Codex");
        assert_eq!(
            suggestions[1].path,
            codex_root.join("agents").to_string_lossy()
        );

        fs::create_dir_all(opencode_root.join("agents")).unwrap();
        let refreshed = detect_destination_suggestions(&paths, None, None);
        assert_eq!(refreshed[0].directory_state, DirectoryState::Available);

        let custom_codex = dir.path().join("custom-codex");
        fs::create_dir_all(&custom_codex).unwrap();
        let with_override = detect_destination_suggestions(&paths, Some(&custom_codex), None);
        assert_eq!(
            with_override[1].path,
            custom_codex.join("agents").to_string_lossy()
        );
    }

    #[test]
    fn detect_destination_suggestions_detects_path_executables_without_creating_config() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let bin = dir.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        let opencode_bin = bin.join("opencode");
        fs::write(&opencode_bin, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&opencode_bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path_env = bin.to_string_lossy().into_owned();
        let before = fs::read(&paths.settings_file).unwrap();

        let suggestions = detect_destination_suggestions(&paths, None, Some(&path_env));
        assert_eq!(suggestions.len(), 1);
        assert_eq!(suggestions[0].tool, "opencode");
        assert_eq!(suggestions[0].path, paths.target_dir.to_string_lossy());
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);
        assert!(!paths.target_dir.exists());
        assert!(!dir.path().join(".codex").exists());
    }

    #[test]
    fn detect_destination_suggestions_returns_nothing_when_tools_are_absent() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        assert!(detect_destination_suggestions(&paths, None, None).is_empty());
    }

    #[test]
    fn invalid_destination_can_be_repaired_and_removed_without_relaxing_operational_validation() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let good_dir = dir.path().join("good/agents");
        let bad_path = dir.path().join("bad-agents");
        let real_target = dir.path().join("real-target");
        fs::create_dir_all(&real_target).unwrap();
        let good = Destination::new("Good", good_dir.to_string_lossy().into_owned());
        let bad = Destination::new("Bad", bad_path.to_string_lossy().into_owned());
        save_destinations(&paths, &[good.clone(), bad.clone()]).unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_target, &bad_path).unwrap();
        #[cfg(not(unix))]
        {
            fs::write(&bad_path, b"not a directory").unwrap();
        }

        assert!(
            load_destinations(&paths).is_err(),
            "operational reader must keep refusing the invalid list"
        );
        let raw = load_settings(&paths.settings_file)
            .unwrap()
            .unwrap()
            .destinations;
        assert_eq!(raw, vec![good.clone(), bad.clone()]);
        assert!(validate_destination(&paths, &raw[1]).is_err());

        let repaired = Destination::new(
            "Bad",
            dir.path()
                .join("repaired/agents")
                .to_string_lossy()
                .into_owned(),
        );
        update_destination(&paths, &bad, repaired.clone()).unwrap();
        let loaded = load_destinations(&paths).unwrap();
        assert_eq!(loaded, vec![good.clone(), repaired]);
        let before_remove = fs::read(&paths.settings_file).unwrap();
        assert!(unregister_destination(&paths, "Good").unwrap());
        assert_eq!(load_destinations(&paths).unwrap().len(), 1);
        assert_ne!(fs::read(&paths.settings_file).unwrap(), before_remove);
    }

    #[test]
    fn removing_invalid_destination_validates_the_resulting_list_before_writing() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let bad_a = Destination::new(
            "Bad A",
            dir.path().join("bad/a").to_string_lossy().into_owned(),
        );
        let bad_b = Destination::new(
            "Bad B",
            dir.path().join("bad/b").to_string_lossy().into_owned(),
        );
        save_destinations(&paths, &[bad_a, bad_b]).unwrap();
        // Two destinations now collide with the canonical source; removing
        // only one would leave the resulting list invalid.
        let colliding_a =
            Destination::new("Bad A", paths.canonical_dir.to_string_lossy().into_owned());
        let colliding_b = Destination::new(
            "Bad B",
            paths
                .canonical_dir
                .join("nested")
                .to_string_lossy()
                .into_owned(),
        );
        let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
        settings.destinations = vec![colliding_a, colliding_b];
        save_settings(&paths.settings_file, &settings).unwrap();
        let before = fs::read(&paths.settings_file).unwrap();

        let err = unregister_destination(&paths, "Bad A")
            .unwrap_err()
            .to_string();
        assert!(err.contains("overlaps the canonical source"), "got: {err}");
        assert_eq!(
            fs::read(&paths.settings_file).unwrap(),
            before,
            "an invalid resulting list must not be written"
        );
    }

    #[test]
    fn unregister_destination_if_matches_requires_original_path_and_preserves_other_entries() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let old_dir = dir.path().join("old/agents");
        let new_dir = dir.path().join("new/agents");
        let original = Destination::new("Team", old_dir.to_string_lossy().into_owned());
        save_destinations(
            &paths,
            &[
                original.clone(),
                Destination::new("Other", new_dir.to_string_lossy().into_owned()),
            ],
        )
        .unwrap();
        // Simulate an external reassignment of the same name to another path.
        let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
        settings.destinations[0].path = new_dir.to_string_lossy().into_owned();
        settings.destinations[1].path = old_dir.to_string_lossy().into_owned();
        save_settings(&paths.settings_file, &settings).unwrap();
        let before = fs::read(&paths.settings_file).unwrap();

        let err = unregister_destination_if_matches(&paths, &original)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(fs::read(&paths.settings_file).unwrap(), before);

        let reassigned = Destination::new("Team", new_dir.to_string_lossy().into_owned());
        assert!(unregister_destination_if_matches(&paths, &reassigned).unwrap());
        let loaded = load_destinations(&paths).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].name, "Other");
    }

    #[cfg(unix)]
    #[test]
    fn stale_symlink_original_path_cannot_edit_or_remove_reassigned_destination() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let path_a = dir.path().join("team-a");
        let path_b = dir.path().join("team-b");
        fs::create_dir_all(&path_b).unwrap();
        std::os::unix::fs::symlink(&path_b, &path_a).unwrap();

        let persisted_b = Destination::new("Team", path_b.to_string_lossy().into_owned());
        let stale_a = Destination::new("Team", path_a.to_string_lossy().into_owned());
        save_destinations(&paths, &[persisted_b.clone()]).unwrap();
        let before = fs::read(&paths.settings_file).unwrap();

        let replacement = Destination::new(
            "Team",
            dir.path().join("team-c").to_string_lossy().into_owned(),
        );
        let err = update_destination(&paths, &stale_a, replacement)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(
            fs::read(&paths.settings_file).unwrap(),
            before,
            "stale edit through a symlink alias must not rewrite the reassigned destination"
        );

        let err = unregister_destination_if_matches(&paths, &stale_a)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not currently registered"), "got: {err}");
        assert_eq!(
            fs::read(&paths.settings_file).unwrap(),
            before,
            "stale removal through a symlink alias must not delete the reassigned destination"
        );
        assert_eq!(
            load_destinations(&paths).unwrap(),
            vec![persisted_b.clone()]
        );

        assert!(unregister_destination_if_matches(&paths, &persisted_b).unwrap());
        assert!(load_destinations(&paths).unwrap().is_empty());
    }

    #[test]
    fn trailing_separator_cannot_bypass_symlink_directory_state_or_destination_validation() {
        #[cfg(unix)]
        {
            let dir = TempDir::new().unwrap();
            let paths = setup_destination_paths(&dir);
            let real_target = dir.path().join("real-target");
            fs::create_dir_all(&real_target).unwrap();
            let link = dir.path().join("linked-agents");
            std::os::unix::fs::symlink(&real_target, &link).unwrap();
            let trailing = PathBuf::from(format!("{}/", link.display()));

            assert!(
                matches!(
                    directory_state(&trailing),
                    DirectoryState::Inaccessible { ref reason } if reason.contains("symlink")
                ),
                "trailing separator must not turn a symlink into Available: {:?}",
                directory_state(&trailing)
            );
            let destination = Destination::new("Linked", trailing.to_string_lossy().into_owned());
            let err = validate_destination(&paths, &destination)
                .unwrap_err()
                .to_string();
            assert!(err.contains("symlink"), "got: {err}");
        }
    }

    #[test]
    fn skill_destinations_start_empty_and_explicit_opencode_registration_persists() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let default = default_skill_destination(&paths);
        assert_eq!(default.name, DEFAULT_SKILL_DESTINATION_NAME);
        assert_eq!(default.path, paths.skills_dir.to_string_lossy());
        assert!(
            load_skill_destinations(&paths).unwrap().is_empty(),
            "missing skill_destinations must not imply an OpenCode destination"
        );
        assert!(load_skill_destination_records(&paths).unwrap().is_empty());

        let legacy_path = dir.path().join("legacy-settings.json");
        fs::write(&legacy_path, br#"{"checkout_path":"/some/abs/path"}"#).unwrap();
        let legacy = load_settings(&legacy_path).unwrap().unwrap();
        assert!(legacy.skill_destinations.is_empty());

        register_skill_destination(&paths, default.clone()).unwrap();
        assert_eq!(load_skill_destinations(&paths).unwrap(), vec![default.clone()]);
        let err = register_skill_destination(&paths, default.clone())
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("duplicate skill destination name"),
            "duplicate explicit OpenCode registration must be rejected, got: {err}"
        );
        assert_eq!(load_skill_destinations(&paths).unwrap(), vec![default.clone()]);

        let custom_dir = dir.path().join("custom-skills");
        let custom = SkillDestination::new(
            "Custom",
            custom_dir.to_string_lossy().into_owned(),
        );
        register_skill_destination(&paths, custom.clone()).unwrap();
        assert_eq!(
            load_skill_destinations(&paths).unwrap(),
            vec![default.clone(), custom.clone()]
        );
        assert!(
            load_destinations(&paths).unwrap().is_empty(),
            "skill destinations must not appear in agent destinations"
        );
        assert!(
            !custom_dir.exists(),
            "registering a skill destination must not create its directory"
        );
        let persisted = load_settings(&paths.settings_file).unwrap().unwrap();
        assert_eq!(persisted.skill_destinations, vec![default.clone(), custom.clone()]);

        assert!(unregister_skill_destination_if_matches(&paths, &default).unwrap());
        assert_eq!(load_skill_destinations(&paths).unwrap(), vec![custom.clone()]);
        assert!(unregister_skill_destination(&paths, "Custom").unwrap());
        assert!(
            load_skill_destinations(&paths).unwrap().is_empty(),
            "an explicit removal must not revive the OpenCode default"
        );
        let written = fs::read_to_string(&paths.settings_file).unwrap();
        assert!(
            written.contains("\"skill_destinations\": []"),
            "explicit empty list must be persisted, got: {written}"
        );
        assert_eq!(
            load_settings(&paths.settings_file)
                .unwrap()
                .unwrap()
                .skill_destinations,
            Vec::new()
        );

        let err = unregister_skill_destination_if_matches(&paths, &default)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not currently registered"), "got: {err}");

        // Agent destination CRUD must preserve the explicit skill list.
        let agent_dir = dir.path().join("agent-dest/agents");
        save_destinations(
            &paths,
            &[Destination::new(
                "Agent",
                agent_dir.to_string_lossy().into_owned(),
            )],
        )
        .unwrap();
        assert!(load_skill_destinations(&paths).unwrap().is_empty());
        assert_eq!(load_destinations(&paths).unwrap().len(), 1);
    }

    #[test]
    fn skill_destinations_validate_paths_overlaps_symlinks_and_stay_separate_from_agents() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let good_path = dir.path().join("skills-good");
        let good = SkillDestination::new(
            "Good",
            good_path.to_string_lossy().into_owned(),
        );
        assert!(validate_skill_destination(&paths, &good).is_ok());
        assert!(validate_skill_destinations(&paths, std::slice::from_ref(&good)).is_ok());

        let mut empty_name = good.clone();
        empty_name.name = " ".to_string();
        assert!(validate_skill_destination(&paths, &empty_name).is_err());

        let relative = SkillDestination::new("Relative", "relative/skills");
        let err = validate_skill_destination(&paths, &relative)
            .unwrap_err()
            .to_string();
        assert!(err.contains("absolute"), "got: {err}");

        let parent = SkillDestination::new(
            "Parent",
            dir.path().join("custom/../skills").to_string_lossy(),
        );
        let err = validate_skill_destination(&paths, &parent)
            .unwrap_err()
            .to_string();
        assert!(err.contains(".."), "got: {err}");

        for overlapping in [
            paths.canonical_dir.clone(),
            paths.canonical_dir.parent().unwrap().to_path_buf(),
            paths.canonical_dir.parent().unwrap().join("skills"),
        ] {
            let destination = SkillDestination::new(
                "Overlap",
                overlapping.to_string_lossy().into_owned(),
            );
            let err = validate_skill_destination(&paths, &destination)
                .unwrap_err()
                .to_string();
            assert!(err.contains("overlap"), "{overlapping:?}: {err}");
        }

        let duplicate_name = SkillDestination::new(
            "Good",
            dir.path().join("other-skills").to_string_lossy().into_owned(),
        );
        let err = validate_skill_destinations(&paths, &[good.clone(), duplicate_name])
            .unwrap_err()
            .to_string();
        assert!(err.contains("duplicate skill destination name"), "got: {err}");

        // Use a spelling that normalizes to the same path as `good`.
        let same_dir = format!("{}/./", good_path.display());
        let duplicate_path = SkillDestination::new("Other", same_dir);
        let err = validate_skill_destinations(&paths, &[good.clone(), duplicate_path])
            .unwrap_err()
            .to_string();
        assert!(err.contains("duplicate skill destination path"), "got: {err}");

        let nested = SkillDestination::new(
            "Nested",
            good_path.join("nested").to_string_lossy().into_owned(),
        );
        let err = validate_skill_destinations(&paths, &[good.clone(), nested])
            .unwrap_err()
            .to_string();
        assert!(err.contains("overlaps skill destination"), "got: {err}");

        let file = dir.path().join("skill-file");
        fs::write(&file, b"x").unwrap();
        let not_dir = SkillDestination::new(
            "File",
            file.to_string_lossy().into_owned(),
        );
        let err = validate_skill_destination(&paths, &not_dir)
            .unwrap_err()
            .to_string();
        assert!(err.contains("not a directory"), "got: {err}");

        #[cfg(unix)]
        {
            let real = dir.path().join("real-skills");
            fs::create_dir_all(&real).unwrap();
            let link = dir.path().join("linked-skills");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            let linked = SkillDestination::new(
                "Linked",
                link.to_string_lossy().into_owned(),
            );
            let err = validate_skill_destination(&paths, &linked)
                .unwrap_err()
                .to_string();
            assert!(err.contains("symlink"), "got: {err}");
            let trailing = SkillDestination::new(
                "Trailing",
                format!("{}/", link.display()),
            );
            let err = validate_skill_destination(&paths, &trailing)
                .unwrap_err()
                .to_string();
            assert!(err.contains("symlink"), "got: {err}");
        }

        // Shared/nested paths with an agent destination are rejected.
        let shared = dir.path().join("shared-tree");
        save_destinations(
            &paths,
            &[Destination::new(
                "Agent",
                shared.to_string_lossy().into_owned(),
            )],
        )
        .unwrap();
        for skill_path in [shared.clone(), shared.join("skills")] {
            let destination = SkillDestination::new(
                "Mixed",
                skill_path.to_string_lossy().into_owned(),
            );
            let err = register_skill_destination(&paths, destination)
                .unwrap_err()
                .to_string();
            assert!(err.contains("overlaps agent destination"), "got: {err}");
        }
    }

    #[test]
    fn skill_destination_update_is_in_place_and_does_not_transfer_files_or_ownership() {
        use crate::store::{write_state, OwnedSkill, State};
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let old_dir = dir.path().join("old-skills");
        let new_dir = dir.path().join("new-skills");
        fs::create_dir_all(&old_dir).unwrap();
        fs::write(old_dir.join("alpha.txt"), b"old").unwrap();
        let mut state = State::default();
        state.installed_skills_by_destination.insert(
            normalize_absolute_path(&old_dir)
                .to_string_lossy()
                .into_owned(),
            std::collections::BTreeMap::from([(
                "alpha".to_string(),
                OwnedSkill {
                    tree_hash: "hash-alpha".to_string(),
                    skill_name: "alpha".to_string(),
                },
            )]),
        );
        write_state(&paths.state_file, &state).unwrap();
        let state_bytes = fs::read(&paths.state_file).unwrap();

        let original = SkillDestination::new(
            "Team",
            old_dir.to_string_lossy().into_owned(),
        );
        register_skill_destination(&paths, original.clone()).unwrap();
        update_skill_destination(
            &paths,
            &original,
            SkillDestination::new("Team Renamed", new_dir.to_string_lossy().into_owned()),
        )
        .unwrap();
        let loaded = load_skill_destinations(&paths).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].name, "Team Renamed");
        assert_eq!(loaded[0].path, new_dir.to_string_lossy());
        assert_eq!(
            fs::read(old_dir.join("alpha.txt")).unwrap(),
            b"old",
            "editing metadata must not move or delete target files"
        );
        assert!(!new_dir.exists(), "editing metadata must not create the new path");
        assert_eq!(
            fs::read(&paths.state_file).unwrap(),
            state_bytes,
            "ownership stays bound to the old path and is not transferred"
        );

        let before_settings = fs::read(&paths.settings_file).unwrap();
        let stale = SkillDestination::new(
            "Team",
            old_dir.to_string_lossy().into_owned(),
        );
        assert!(update_skill_destination(
            &paths,
            &stale,
            SkillDestination::new("New", new_dir.to_string_lossy().into_owned()),
        )
        .is_err());
        assert!(unregister_skill_destination_if_matches(&paths, &stale).is_err());
        assert_eq!(
            fs::read(&paths.settings_file).unwrap(),
            before_settings,
            "stale identity must not mutate settings"
        );

        assert!(unregister_skill_destination(&paths, "Team Renamed").unwrap());
        assert_eq!(fs::read(old_dir.join("alpha.txt")).unwrap(), b"old");
        assert_eq!(fs::read(&paths.state_file).unwrap(), state_bytes);
    }

    #[test]
    fn agent_destinations_cannot_overlap_configured_skill_destinations() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        let skill_dir = dir.path().join("skills-tree");
        register_skill_destination(
            &paths,
            SkillDestination::new("Skills", skill_dir.to_string_lossy().into_owned()),
        )
        .unwrap();
        for agent_path in [
            skill_dir.clone(),
            skill_dir.join("nested"),
            paths.skills_dir.clone(),
        ] {
            let err = register_destination(
                &paths,
                Destination::new("Agents", agent_path.to_string_lossy().into_owned()),
            )
            .unwrap_err()
            .to_string();
            assert!(
                err.contains("overlaps skill destination"),
                "{agent_path:?}: {err}"
            );
        }
        assert!(load_destinations(&paths).unwrap().is_empty());
    }

    #[test]
    fn agent_destinations_cannot_overlap_legacy_opencode_after_explicit_skill_removal() {
        let dir = TempDir::new().unwrap();
        let paths = setup_destination_paths(&dir);
        assert!(load_skill_destinations(&paths).unwrap().is_empty());
        let default = default_skill_destination(&paths);
        register_skill_destination(&paths, default.clone()).unwrap();
        assert!(unregister_skill_destination_if_matches(&paths, &default).unwrap());
        assert!(load_skill_destinations(&paths).unwrap().is_empty());
        for agent_path in [
            paths.skills_dir.clone(),
            paths.skills_dir.parent().unwrap().to_path_buf(),
        ] {
            let err = register_destination(
                &paths,
                Destination::new("Agents", agent_path.to_string_lossy().into_owned()),
            )
            .unwrap_err()
            .to_string();
            assert!(
                err.contains("overlaps skill destination"),
                "{agent_path:?}: expected legacy OpenCode overlap rejection, got: {err}"
            );
        }
        assert!(load_destinations(&paths).unwrap().is_empty());
    }

    #[test]
    fn legacy_active_profile_preserves_arbitrary_json_values_without_interpreting() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let path = settings_file_path(root);
        std::fs::create_dir_all(root).unwrap();
        for document in [
            serde_json::json!({
                "checkout_path": "/some/abs/path",
                "activeProfile": {"id": "fast", "nested": [1, true, null]}
            }),
            serde_json::json!({"checkout_path": "/some/abs/path", "activeProfile": 42}),
            serde_json::json!({"checkout_path": "/some/abs/path", "activeProfile": false}),
            serde_json::json!({"checkout_path": "/some/abs/path", "activeProfile": null}),
        ] {
            let expected = document.get("activeProfile").cloned().unwrap();
            std::fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
            let loaded = load_settings(&path).unwrap().unwrap();
            assert_eq!(loaded.checkout_path, "/some/abs/path");
            assert_eq!(loaded.legacy_active_profile, Some(expected.clone()));

            save_settings(&path, &loaded).unwrap();
            let written: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(written.get("activeProfile"), Some(&expected));
        }
    }
}
