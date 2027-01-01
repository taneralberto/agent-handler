//! Store unit tests. The `pub(super)` helper visibility matches the
//! existing convention; consumers reach into the store via the
//! `crate::store` re-exports.

use super::canonical::source_hash;
use super::sha256_hex;
use super::*;
use crate::agent::{starter_agent, Agent, Mode, PermissionAction, STARTERS};
use crate::operation::{CancelToken, Finish, Progress};
use std::collections::BTreeMap;
use std::fs;
use tempfile::TempDir;

fn setup_paths(dir: &TempDir) -> Paths {
    let paths = Paths {
        agenthd_root: dir.path().join(".agenthd"),
        canonical_dir: dir.path().join(".agenthd").join("agents"),
        state_file: dir.path().join(".agenthd").join("state.json"),
        target_dir: dir.path().join(".config").join("opencode").join("agents"),
        pi_target_dir: dir.path().join(".pi").join("agent").join("agents"),
        skills_dir: dir.path().join(".config").join("opencode").join("skills"),
        settings_file: dir.path().join(".agenthd").join("settings.json"),
    };
    paths.ensure_dirs().unwrap();
    paths
}

/// Build a `Paths` whose `canonical_dir` points at a real
/// `<checkout>/agents` directory inside the tempdir, and seed the
/// bundled starters into it. Mirrors what the production runtime
/// does after `with_settings` is called: the canonical directory is
/// the checkout's `agents/`, the agenthd root stays empty of
/// agent files.
fn setup_paths_with_checkout(dir: &TempDir) -> (Paths, std::path::PathBuf) {
    let paths = setup_paths(dir);
    let checkout = dir.path().join("checkout");
    let agents = checkout.join("agents");
    fs::create_dir_all(&agents).unwrap();
    for starter in STARTERS {
        fs::write(
            agents.join(format!("{}.md", starter.name)),
            starter_agent(starter).render(),
        )
        .unwrap();
    }
    let paths = Paths {
        canonical_dir: agents,
        ..paths
    };
    fs::create_dir_all(&paths.target_dir).unwrap();
    fs::create_dir_all(&paths.pi_target_dir).unwrap();
    let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
    settings.destinations = vec![opencode_destination(&paths), pi_destination(&paths)];
    save_settings(&paths.settings_file, &settings).unwrap();
    (paths, checkout)
}

fn opencode_destination(paths: &Paths) -> Destination {
    Destination::new("OpenCode", paths.target_dir.to_string_lossy().into_owned())
}

fn pi_destination(paths: &Paths) -> Destination {
    Destination::new("Pi", paths.pi_target_dir.to_string_lossy().into_owned())
}

fn opencode_owned(state: &State, paths: &Paths) -> BTreeMap<String, String> {
    state.installed_for_destination(paths, &paths.target_dir)
}

fn pi_owned(state: &State, paths: &Paths) -> BTreeMap<String, String> {
    state.installed_for_destination(paths, &paths.pi_target_dir)
}

fn read_target(paths: &Paths, name: &str) -> Option<String> {
    let path = paths.target_dir.join(format!("{}.md", name));
    fs::read_to_string(&path).ok()
}

fn read_pi_target(paths: &Paths, name: &str) -> Option<String> {
    let path = paths.pi_target_dir.join(format!("{}.md", name));
    fs::read_to_string(&path).ok()
}

fn configure_destinations(paths: &Paths, destinations: &[Destination]) {
    fs::create_dir_all(paths.settings_file.parent().unwrap()).unwrap();
    let mut settings = load_settings(&paths.settings_file)
        .unwrap()
        .unwrap_or_else(|| Settings::new(checkout_path_for(paths)));
    settings.destinations = destinations.to_vec();
    save_settings(&paths.settings_file, &settings).unwrap();
}

fn checkout_path_for(paths: &Paths) -> String {
    paths
        .canonical_dir
        .parent()
        .unwrap_or(&paths.canonical_dir)
        .to_string_lossy()
        .into_owned()
}

#[test]
fn paths_resolve_agenthd_root_follows_home_only() {
    let p = Paths::resolve(Some("/tmp/abc"), Some("/tmp/home")).unwrap();
    assert_eq!(p.agenthd_root, PathBuf::from("/tmp/home/.agenthd"));
    assert_eq!(p.canonical_dir, PathBuf::from("/tmp/home/.agenthd/agents"));
    assert_eq!(p.state_file, PathBuf::from("/tmp/home/.agenthd/state.json"));
    assert_eq!(p.target_dir, PathBuf::from("/tmp/abc/opencode/agents"));
    assert_eq!(p.pi_target_dir, PathBuf::from("/tmp/home/.pi/agent/agents"));
    assert_eq!(
        p.settings_file,
        PathBuf::from("/tmp/home/.agenthd/settings.json")
    );
}

#[test]
fn paths_resolve_target_falls_back_to_home_config() {
    let p = Paths::resolve(None, Some("/tmp/home")).unwrap();
    assert_eq!(p.agenthd_root, PathBuf::from("/tmp/home/.agenthd"));
    assert_eq!(
        p.target_dir,
        PathBuf::from("/tmp/home/.config/opencode/agents")
    );
    assert_eq!(p.pi_target_dir, PathBuf::from("/tmp/home/.pi/agent/agents"));
    assert_eq!(
        p.skills_dir,
        PathBuf::from("/tmp/home/.config/opencode/skills")
    );
}

#[test]
fn paths_resolve_does_not_pull_agenthd_under_xdg() {
    let p = Paths::resolve(Some("/xdg/override"), Some("/home/me")).unwrap();
    assert_eq!(p.agenthd_root, PathBuf::from("/home/me/.agenthd"));
    assert!(p.canonical_dir.starts_with("/home/me/.agenthd"));
    assert!(!p.canonical_dir.starts_with("/xdg/override"));
    assert_eq!(p.target_dir, PathBuf::from("/xdg/override/opencode/agents"));
    assert_eq!(p.pi_target_dir, PathBuf::from("/home/me/.pi/agent/agents"));
    assert_eq!(p.skills_dir, PathBuf::from("/xdg/override/opencode/skills"));
}

#[test]
fn paths_reject_empty_xdg() {
    assert!(Paths::resolve(Some(""), Some("/tmp")).is_err());
}

#[test]
fn paths_reject_missing_home() {
    assert!(Paths::resolve(Some("/xdg"), None).is_err());
    assert!(Paths::resolve(None, None).is_err());
}

#[test]
fn paths_reject_empty_home() {
    assert!(Paths::resolve(Some("/xdg"), Some("")).is_err());
    assert!(Paths::resolve(None, Some("")).is_err());
}

#[test]
fn settings_default_canonical_dir_is_local_default() {
    // Without a `with_settings` call the canonical dir is the
    // historical local default. The runtime always re-points it
    // through `with_settings` on startup; tests rely on this so
    // they can construct a `Paths` and immediately mutate it.
    let p = Paths::resolve(None, Some("/tmp/home")).unwrap();
    assert_eq!(p.canonical_dir, PathBuf::from("/tmp/home/.agenthd/agents"));
}

#[test]
fn with_settings_repoints_canonical_dir() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let checkout = dir.path().join("checkout");
    fs::create_dir_all(checkout.join("agents")).unwrap();
    let settings = Settings::new(checkout.to_string_lossy().into_owned());
    let after = paths.with_settings(&settings).unwrap();
    assert_eq!(after.canonical_dir, checkout.join("agents"));
}

#[test]
fn with_settings_rejects_missing_checkout() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    // Use a non-existent subpath of an existing tempdir so the
    // path is absolute on the host platform. The Unix-style
    // literal `/this/path/...` is NOT absolute on Windows and
    // would trip the absolute-path gate instead of the
    // missing-checkout gate this test is asserting.
    let missing = dir.path().join("does-not-exist");
    let settings = Settings::new(missing.to_string_lossy());
    let err = paths.with_settings(&settings).unwrap_err().to_string();
    assert!(
        err.contains("does not exist"),
        "expected missing-checkout error, got: {err}"
    );
}

#[test]
fn compute_plan_is_read_only() {
    let dir = TempDir::new().unwrap();
    let home = dir.path().to_str().unwrap();
    // Compute-plan now validates the configured canonical source
    // up front, so the "read-only" contract is exercised against
    // a real (but empty) checkout instead of an absent one. A
    // missing checkout is an explicit error covered by the
    // `plan_for_rejects_missing_source` test below.
    let mut paths = Paths::resolve(None, Some(home)).unwrap();
    let checkout = dir.path().join("checkout");
    std::fs::create_dir_all(checkout.join("agents")).unwrap();
    paths.canonical_dir = checkout.join("agents");
    assert!(compute_plan(&paths, &State::default()).unwrap().is_empty());
    // The planner must not create target directories on a fresh
    // checkout that has nothing to install.
    assert!(!paths.target_dir.exists());
    assert!(!paths.pi_target_dir.exists());
    // And it must not silently recreate the agenthd-root agents
    // shortcut that the single-source design retired.
    assert!(!paths.agenthd_root.join("agents").exists());
}

#[test]
fn apply_safe_fresh_install() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let statuses: Vec<&str> = plan.iter().map(|i| i.status.label()).collect();
    assert!(statuses.iter().all(|s| *s == "not installed"));
    let (state, outcomes) = apply_safe(&paths, state, plan).unwrap();
    assert!(outcomes.iter().all(|o| o.ok));
    let after = compute_plan(&paths, &state).unwrap();
    assert!(after
        .iter()
        .all(|i| matches!(i.status, SyncStatus::UpToDate)));
    for starter in STARTERS {
        assert!(read_target(&paths, starter.name).is_some());
    }
}

#[test]
fn every_destination_receives_direct_markdown() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    assert!(plan
        .iter()
        .filter(|item| item.destination == pi_destination(&paths))
        .all(|item| matches!(item.status, SyncStatus::NotInstalled)));

    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    let canonical = fs::read_to_string(paths.canonical_dir.join("scout.md")).unwrap();
    let pi_scout = read_pi_target(&paths, "scout").unwrap();
    let opencode_scout = read_target(&paths, "scout").unwrap();
    assert_eq!(pi_scout, canonical);
    assert_eq!(opencode_scout, canonical);
    assert!(pi_scout.contains("mode: subagent"));
    assert!(!pi_scout.contains("acceptanceRole:"));
    assert_eq!(pi_owned(&state, &paths).len(), STARTERS.len());
    assert!(compute_plan(&paths, &state)
        .unwrap()
        .iter()
        .filter(|item| item.destination == pi_destination(&paths))
        .all(|item| matches!(item.status, SyncStatus::UpToDate)));
}

#[test]
fn sync_keeps_fallback_models_in_direct_markdown_for_all_destinations() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let mut agent = Agent::new_default("fallback".into()).unwrap();
    agent.description = "fallback sync".into();
    agent.model = Some("openai/gpt-5.2#high".into());
    agent.fallback_models = vec!["minimax/MiniMax-M4".into(), "openai/gpt-5.2#high".into()];
    agent.prompt = "body".into();
    fs::write(paths.canonical_dir.join("fallback.md"), agent.render()).unwrap();

    let (_, outcomes) = apply_safe(
        &paths,
        State::default(),
        compute_plan(&paths, &State::default()).unwrap(),
    )
    .unwrap();
    assert!(outcomes.iter().all(|o| o.ok));

    let canonical = fs::read(paths.canonical_dir.join("fallback.md")).unwrap();
    for destination in [opencode_destination(&paths), pi_destination(&paths)] {
        let synced = fs::read(destination.path_buf().join("fallback.md")).unwrap();
        assert_eq!(synced, canonical);
        assert!(String::from_utf8(synced)
            .unwrap()
            .contains("fallbackModels: [\"minimax/MiniMax-M4\", \"openai/gpt-5.2#high\"]"));
    }
}

#[test]
fn apply_safe_noop_when_up_to_date() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let first = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, first).unwrap();
    let second = compute_plan(&paths, &state).unwrap();
    let (state, outcomes) = apply_safe(&paths, state, second).unwrap();
    assert!(outcomes.iter().all(|o| o.action == "kept"));
    assert_eq!(opencode_owned(&state, &paths).len(), STARTERS.len());
}

#[test]
fn apply_safe_update_when_target_matches_last_installed() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let first = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, first).unwrap();

    let scout_path = paths.canonical_dir.join("scout.md");
    let prior = hash_file(&scout_path).unwrap();
    let mut agent = Agent::read(&scout_path).unwrap();
    agent.prompt.push_str("\nUpdated.");
    save_canonical(&paths, &agent, prior.as_deref()).unwrap();

    let plan = compute_plan(&paths, &state).unwrap();
    let scout = plan.iter().find(|i| i.filename == "scout.md").unwrap();
    assert_eq!(scout.status, SyncStatus::UpdateAvailable);
    let (_, outcomes) = apply_safe(&paths, state, plan).unwrap();
    let scout_outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(scout_outcome.action, "updated");
    let target = read_target(&paths, "scout").unwrap();
    assert!(target.contains("Updated."));
}

#[test]
fn safe_sync_preserves_unowned_target() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let unowned = paths.target_dir.join("external.md");
    let original = "---\ndescription: external\nmode: subagent\n---\nbody\n";
    fs::write(&unowned, original).unwrap();
    let plan = compute_plan(&paths, &state).unwrap();
    let external = plan.iter().find(|i| i.filename == "external.md").unwrap();
    assert_eq!(external.status, SyncStatus::Unowned);
    let (_, outcomes) = apply_safe(&paths, state, plan).unwrap();
    let external_outcome = outcomes
        .iter()
        .find(|o| o.filename == "external.md")
        .unwrap();
    assert_eq!(external_outcome.action, "skipped");
    assert_eq!(fs::read_to_string(&unowned).unwrap(), original);
}

#[test]
fn safe_sync_preserves_externally_modified_owned_target() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    let target = paths.target_dir.join("scout.md");
    let original = fs::read_to_string(&target).unwrap();
    let mutated = original.replace("read-only codebase scout", "tampered");
    fs::write(&target, mutated.as_bytes()).unwrap();

    let plan = compute_plan(&paths, &state).unwrap();
    let scout = plan.iter().find(|i| i.filename == "scout.md").unwrap();
    assert_eq!(scout.status, SyncStatus::Conflict);
    let (_, outcomes) = apply_safe(&paths, state, plan).unwrap();
    let scout_outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(scout_outcome.action, "skipped");
    assert_eq!(fs::read_to_string(&target).unwrap(), mutated);
}

#[test]
fn safe_removal_only_when_target_unchanged() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    delete_canonical(&paths, "scout").unwrap();
    let plan = compute_plan(&paths, &state).unwrap();
    let scout = plan.iter().find(|i| i.filename == "scout.md").unwrap();
    assert_eq!(scout.status, SyncStatus::Remove);
    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    assert!(!paths.target_dir.join("scout.md").exists());

    let reviewer = paths.canonical_dir.join("reviewer.md");
    let prior = hash_file(&reviewer).unwrap();
    save_canonical(&paths, &Agent::read(&reviewer).unwrap(), prior.as_deref()).unwrap();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    let target = paths.target_dir.join("reviewer.md");
    let original = fs::read_to_string(&target).unwrap();
    fs::write(&target, original.replace("disciplined", "tampered")).unwrap();
    delete_canonical(&paths, "reviewer").unwrap();
    let plan = compute_plan(&paths, &state).unwrap();
    let reviewer = plan.iter().find(|i| i.filename == "reviewer.md").unwrap();
    assert_eq!(reviewer.status, SyncStatus::PreserveModified);
    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    assert!(paths.target_dir.join("reviewer.md").exists());
    assert!(!opencode_owned(&state, &paths).contains_key("reviewer.md"));
}

#[test]
fn force_install_overwrites_conflict() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    let target = paths.target_dir.join("scout.md");
    let original = fs::read_to_string(&target).unwrap();
    let mutated = original.replace("read-only", "tampered");
    fs::write(&target, mutated.as_bytes()).unwrap();

    let plan = compute_plan(&paths, &state).unwrap();
    let scout = plan.iter().find(|i| i.filename == "scout.md").unwrap();
    assert_eq!(scout.status, SyncStatus::Conflict);

    let (state, outcome) =
        force_install(&paths, state, &opencode_destination(&paths), "scout.md").unwrap();
    assert!(outcome.ok);
    assert!(fs::read_to_string(&target).unwrap().contains("read-only"));
    assert!(opencode_owned(&state, &paths).contains_key("scout.md"));
}

#[test]
fn stale_manifest_entries_are_cleaned_up() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    for starter in STARTERS {
        fs::remove_file(paths.canonical_dir.join(format!("{}.md", starter.name))).unwrap();
        fs::remove_file(paths.target_dir.join(format!("{}.md", starter.name))).unwrap();
        fs::remove_file(paths.pi_target_dir.join(format!("{}.md", starter.name))).unwrap();
    }
    let plan = compute_plan(&paths, &state).unwrap();
    assert!(plan.iter().all(|i| matches!(i.status, SyncStatus::Unowned)));
    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    assert!(opencode_owned(&state, &paths).is_empty());
}

#[test]
fn state_recovery_when_source_and_target_match() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (_, _) = apply_safe(&paths, state, plan).unwrap();

    fs::remove_file(&paths.state_file).unwrap();
    let state = State::load(&paths.state_file).unwrap();
    let plan = compute_plan(&paths, &state).unwrap();
    assert!(plan
        .iter()
        .all(|i| matches!(i.status, SyncStatus::UpToDate)));
    let (state, outcomes) = apply_safe(&paths, state, plan).unwrap();
    assert_eq!(opencode_owned(&state, &paths).len(), STARTERS.len());
    assert!(outcomes.iter().all(|o| o.action == "kept"));
}

#[test]
fn canonical_crud_and_rename() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);

    let mut new_agent = Agent::new_default("helper".to_string()).unwrap();
    new_agent.description = "A new helper agent".to_string();
    new_agent.prompt = "Do helpful things.".to_string();
    save_canonical(&paths, &new_agent, None).unwrap();
    assert!(paths.canonical_dir.join("helper.md").exists());

    let helper_path = paths.canonical_dir.join("helper.md");
    let prior = hash_file(&helper_path).unwrap();
    new_agent.prompt = "Do helpful things, more carefully.".to_string();
    save_canonical(&paths, &new_agent, prior.as_deref()).unwrap();
    let bytes = fs::read_to_string(&helper_path).unwrap();
    assert!(bytes.contains("more carefully"));

    rename_canonical(&paths, "helper", "assistant").unwrap();
    assert!(!paths.canonical_dir.join("helper.md").exists());
    assert!(paths.canonical_dir.join("assistant.md").exists());

    let err = rename_canonical(&paths, "assistant", "scout");
    assert!(err.is_err());

    delete_canonical(&paths, "assistant").unwrap();
    assert!(!paths.canonical_dir.join("assistant.md").exists());
}

#[test]
fn rejects_non_regular_target() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let first = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, first).unwrap();
    fs::remove_file(paths.target_dir.join("scout.md")).unwrap();
    fs::create_dir(paths.target_dir.join("scout.md")).unwrap();
    let result = compute_plan(&paths, &state);
    assert!(result.is_err());
}

#[test]
fn atomic_write_target_replaces_file() {
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("foo.md");
    fs::write(&target, b"old").unwrap();
    write_target(&target, b"new").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new");
}

#[test]
fn save_canonical_rejects_collision_when_prior_is_none() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);

    let mut agent = Agent::read(&paths.canonical_dir.join("scout.md")).unwrap();
    agent.name = "scout".to_string();
    let err = save_canonical(&paths, &agent, None)
        .unwrap_err()
        .to_string();
    assert!(err.contains("refusing to overwrite"));
    assert!(fs::read_to_string(paths.canonical_dir.join("scout.md"))
        .unwrap()
        .contains("read-only codebase scout"));
}

#[test]
fn save_canonical_rejects_stale_write() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);

    let scout_path = paths.canonical_dir.join("scout.md");
    let stale_hash = hash_file(&scout_path).unwrap();
    let original = fs::read_to_string(&scout_path).unwrap();
    let external = original.replace("read-only codebase scout", "externally rewritten");
    fs::write(&scout_path, &external).unwrap();

    let mut agent = Agent::read(&scout_path).unwrap();
    agent.prompt = "Editor edit".to_string();
    let err = save_canonical(&paths, &agent, stale_hash.as_deref())
        .unwrap_err()
        .to_string();
    assert!(err.contains("changed on disk"));
    assert!(fs::read_to_string(&scout_path)
        .unwrap()
        .contains("externally rewritten"));
}

#[test]
fn ghost_manifest_entry_has_distinct_reason() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    // The planner now validates the canonical source up front, so
    // seed an empty checkout-shaped agents directory for the
    // manifest-only scenario this test exercises.
    let checkout = dir.path().join("ghost-checkout");
    std::fs::create_dir_all(checkout.join("agents")).unwrap();
    let paths = Paths {
        canonical_dir: checkout.join("agents"),
        ..paths
    };
    let destination = opencode_destination(&paths);
    configure_destinations(&paths, std::slice::from_ref(&destination));
    let mut state = State::default();
    state.record_owned(&paths, &paths.target_dir, "ghost.md", "abc");
    let plan = compute_plan(&paths, &state).unwrap();
    let item = plan.iter().find(|i| i.filename == "ghost.md").unwrap();
    assert_eq!(item.status, SyncStatus::Unowned);
    assert!(item.reason().contains("stale manifest"));
}

#[test]
fn force_install_adopts_when_target_now_matches_canonical() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    let target = paths.target_dir.join("scout.md");
    let original = fs::read_to_string(&target).unwrap();
    fs::write(&target, original.replace("read-only", "tampered")).unwrap();
    fs::write(&target, &original).unwrap();

    let (state, outcome) =
        force_install(&paths, state, &opencode_destination(&paths), "scout.md").unwrap();
    assert_eq!(outcome.action, "kept");
    assert!(opencode_owned(&state, &paths).contains_key("scout.md"));
}

#[test]
fn malformed_state_is_reported() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    fs::create_dir_all(paths.state_file.parent().unwrap()).unwrap();
    fs::write(&paths.state_file, b"{not json").unwrap();
    let err = State::load(&paths.state_file).unwrap_err().to_string();
    assert!(err.contains("malformed"));
}

#[test]
fn new_default_user_agent_has_safe_defaults() {
    let agent = Agent::new_default("helper".to_string()).unwrap();
    assert_eq!(agent.mode, Mode::subagent);
    assert_eq!(agent.permissions.get("edit"), Some(&PermissionAction::Ask));
    assert_eq!(agent.permissions.get("bash"), Some(&PermissionAction::Ask));
    assert_eq!(
        agent.permissions.get("external_directory"),
        Some(&PermissionAction::Ask)
    );
    assert!(agent.model.is_none());
}

#[test]
fn plan_includes_manifest_only_target_as_unowned() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    // Seed an empty checkout-shaped agents directory so the
    // canonical-source validation gate accepts the path. The test
    // itself only inspects a manifest-only ghost entry, so the
    // checkout stays empty.
    let checkout = dir.path().join("manifest-only-checkout");
    std::fs::create_dir_all(checkout.join("agents")).unwrap();
    let paths = Paths {
        canonical_dir: checkout.join("agents"),
        ..paths
    };
    let destination = opencode_destination(&paths);
    configure_destinations(&paths, std::slice::from_ref(&destination));
    let mut state = State::default();
    state.record_owned(&paths, &paths.target_dir, "ghost.md", "abc");
    let plan = compute_plan(&paths, &state).unwrap();
    assert!(plan.iter().any(|i| i.filename == "ghost.md"));
    assert_eq!(
        plan.iter()
            .find(|i| i.filename == "ghost.md")
            .unwrap()
            .status,
        SyncStatus::Unowned
    );
}

#[test]
fn plan_includes_targets_with_duplicate_unowned_state() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    // Seed an empty checkout-shaped agents directory so the
    // canonical-source validation gate accepts the path. The test
    // focuses on a target-side orphan, not on canonical contents.
    let checkout = dir.path().join("target-orphan-checkout");
    std::fs::create_dir_all(checkout.join("agents")).unwrap();
    let paths = Paths {
        canonical_dir: checkout.join("agents"),
        ..paths
    };
    fs::create_dir_all(&paths.target_dir).unwrap();
    fs::write(paths.target_dir.join("extra.md"), b"hello").unwrap();
    let destination = opencode_destination(&paths);
    configure_destinations(&paths, std::slice::from_ref(&destination));
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    assert!(plan.iter().any(|i| i.filename == "extra.md"));
}

#[test]
fn source_hash_matches_render() {
    let agent = starter_agent(&STARTERS[0]);
    let h1 = source_hash(&agent);
    let h2 = sha256_hex(agent.render().as_bytes());
    assert_eq!(h1, h2);
}

#[test]
fn load_canonical_collects_invalid_files() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    // `ensure_dirs` no longer creates `canonical_dir`: create it
    // here because the loader needs an actual directory to read.
    fs::create_dir_all(&paths.canonical_dir).unwrap();
    fs::write(
        paths.canonical_dir.join("good.md"),
        starter_agent(&STARTERS[0]).render(),
    )
    .unwrap();
    fs::write(paths.canonical_dir.join("bad.md"), b"not frontmatter").unwrap();
    let err = load_canonical(&paths).unwrap_err().to_string();
    assert!(err.contains("bad.md"));
}

#[test]
fn load_canonical_accepts_empty_agents_directory() {
    // An empty `agents/` directory is intentional. A freshly cloned
    // checkout with no `.md` files produces an empty map, not an
    // error — the user may have cleared the directory themselves.
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let agents = dir.path().join("checkout-empty").join("agents");
    fs::create_dir_all(&agents).unwrap();
    let paths = Paths {
        canonical_dir: agents,
        ..paths
    };
    let agents = load_canonical(&paths).unwrap();
    assert!(agents.is_empty());
}

#[test]
fn ensure_dirs_does_not_create_canonical() {
    // `Paths::ensure_dirs` creates the agenthd root (settings +
    // state parents) and the output target trees. It must NOT
    // create `canonical_dir`: before a checkout is configured
    // there is no local canonical directory, and creating one
    // would silently turn `<agenthd_root>/agents` into a real
    // source that the runtime never intends to ship.
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    // Reset to a fresh resolve so canonical_dir is the default and
    // ensure_dirs has not yet been called.
    let paths = Paths::resolve(None, Some(dir.path().to_str().unwrap())).unwrap();
    paths.ensure_dirs().unwrap();
    let agenthd_agents = paths.agenthd_root.join("agents");
    assert!(
        !agenthd_agents.exists(),
        "ensure_dirs must not create the local canonical directory"
    );
    // Fixed agent target dirs are no longer auto-created: fresh
    // settings have an empty destination list, so only agenthd-owned
    // state and the still-fixed OpenCode skills root are created.
    assert!(!paths.target_dir.exists());
    assert!(!paths.pi_target_dir.exists());
    assert!(paths.skills_dir.is_dir());
    assert!(paths.agenthd_root.is_dir());
}

#[test]
fn ensure_dirs_does_not_create_checkout_agents() {
    // The same contract applies after `with_settings` re-points
    // canonical_dir at a configured checkout: ensure_dirs still
    // must not create `<checkout>/agents/`. A configured checkout
    // must already contain an `agents/` directory (validated at
    // settings load); the runtime never has to make it.
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let checkout = dir.path().join("checkout");
    fs::create_dir_all(checkout.join("agents")).unwrap();
    let settings = Settings::new(checkout.to_string_lossy().into_owned());
    let paths = paths.with_settings(&settings).unwrap();
    paths.ensure_dirs().unwrap();
    let agenthd_agents = paths.agenthd_root.join("agents");
    assert!(
        !agenthd_agents.exists(),
        "ensure_dirs must not create <agenthd_root>/agents even after with_settings"
    );
    // The configured checkout's agents directory is untouched by
    // ensure_dirs.
    assert!(checkout.join("agents").is_dir());
}

#[test]
fn startup_does_not_create_agenthd_agents() {
    // The runtime never writes into `<agenthd_root>/agents/`: the
    // canonical directory is always the configured checkout's
    // `agents/`. After `Paths::resolve` + `with_settings` +
    // `ensure_dirs` the agenthd-root agents directory must NOT
    // exist: there is no legacy sibling directory the runtime
    // creates for backwards compatibility — the binary never had
    // a Local mode in the single-source design. This test pins the
    // contract: a fresh machine with a configured checkout never
    // has its agenthd-root agents touched by a CRUD round-trip.
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let checkout = dir.path().join("checkout");
    fs::create_dir_all(checkout.join("agents")).unwrap();
    let settings = Settings::new(checkout.to_string_lossy().into_owned());
    let paths = paths.with_settings(&settings).unwrap();
    let agenthd_agents = paths.agenthd_root.join("agents");
    assert!(
        !agenthd_agents.exists(),
        "agenthd_root/agents must never exist"
    );
    assert!(!agenthd_agents.join("scout.md").exists());
    // CRUD round-trip on the checkout does not touch the absent
    // legacy directory.
    let mut agent = Agent::new_default("helper".to_string()).unwrap();
    agent.description = "Test helper".to_string();
    agent.prompt = "help".into();
    save_canonical(&paths, &agent, None).unwrap();
    assert!(checkout.join("agents").join("helper.md").exists());
    assert!(!agenthd_agents.join("helper.md").exists());
}

#[test]
fn settings_round_trip() {
    let dir = TempDir::new().unwrap();
    let path = settings_file_path(&dir.path().join(".agenthd"));
    let settings = Settings::new("/some/abs/path");
    save_settings(&path, &settings).unwrap();
    let loaded = load_settings(&path).unwrap().unwrap();
    assert_eq!(loaded, settings);
}

#[test]
fn canonical_dir_from_rejects_missing_checkout() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join(".agenthd");
    // Non-existent subpath of an existing tempdir so the path is
    // absolute on the host platform (the Unix-style literal
    // `/this/path/...` is NOT absolute on Windows and would trip
    // the absolute-path gate instead of the missing-checkout
    // gate this test is asserting).
    let missing = dir.path().join("does-not-exist");
    let settings = Settings::new(missing.to_string_lossy());
    let err = canonical_dir_from(&root, &settings)
        .unwrap_err()
        .to_string();
    assert!(err.contains("does not exist"), "got: {err}");
}

#[test]
fn canonical_dir_from_rejects_empty_checkout_path() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join(".agenthd");
    let settings = Settings::new("");
    let err = canonical_dir_from(&root, &settings)
        .unwrap_err()
        .to_string();
    assert!(err.contains("no checkout_path"), "got: {err}");
}

#[test]
fn validate_checkout_accepts_empty_agents_dir() {
    let dir = TempDir::new().unwrap();
    let agents = dir.path().join("agents");
    fs::create_dir_all(&agents).unwrap();
    validate_checkout_path(dir.path()).unwrap();
}

#[test]
fn validate_checkout_rejects_missing_agents_subdir() {
    let dir = TempDir::new().unwrap();
    let err = validate_checkout_path(dir.path()).unwrap_err().to_string();
    assert!(err.contains("does not exist"), "got: {err}");
}

#[test]
fn _ensure_mode_action_in_scope() {
    let mut map: BTreeMap<String, Mode> = BTreeMap::new();
    map.insert("a".into(), Mode::subagent);
    let _action = PermissionAction::Allow;
    assert!(map.contains_key("a"));
}

// ---------- Safety tests: canonical-source validation ----------
//
// The four tests below pin the missing-checkout / missing-agents /
// symlinked-source fail-closed contract that the runtime now
// enforces at every store entry point. The contract is the same
// one `with_settings` / `validate_checkout_path` already enforce at
// startup; the new tests cover what happens when the configured
// source disappears or is replaced with a symlink AFTER startup —
// the case the original silent-empty `load_canonical` and
// `read_md_filenames` paths got wrong.

/// `load_canonical` must surface an explicit error when the
/// configured checkout has been removed between launches — not
/// return an empty map the UI would then render as "no agents".
/// The runtime cannot tell the difference between a checkout the
/// user genuinely cleared and a checkout that was deleted out of
/// band, so it must fail closed and surface the failure rather
/// than silently treat the missing source as an empty set.
#[test]
fn load_canonical_rejects_missing_canonical_dir() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    // `setup_paths` leaves `canonical_dir` pointing at the
    // never-created `<agenthd_root>/agents`. The validation gate
    // must refuse to load from a missing source.
    let err = load_canonical(&paths).unwrap_err().to_string();
    assert!(
        err.contains("does not exist") || err.contains("`agents/`"),
        "expected missing-source error, got: {err}"
    );
}

/// `load_canonical` on a checkout root that is a symlink must be
/// refused even if the symlink target is a valid directory. The
/// canonical source is the only indirection the runtime permits —
/// anything else (especially a symlink pointing at an unrelated
/// directory the user did not pick) must surface as an error so
/// the user can repoint the configuration through Settings.
#[test]
fn load_canonical_rejects_symlinked_source() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let target = dir.path().join("real-source");
    fs::create_dir_all(target.join("agents")).unwrap();
    let link = dir.path().join("checkout-link");
    #[cfg(unix)]
    let made_link = std::os::unix::fs::symlink(&target, &link).is_ok();
    #[cfg(windows)]
    let made_link = std::os::windows::fs::symlink_dir(&target, &link).is_ok();
    if !made_link {
        // Symlink creation can fail in sandboxed CI environments
        // or on Windows without SeCreateSymbolicLinkPrivilege.
        return;
    }
    let paths = Paths {
        canonical_dir: link.join("agents"),
        ..paths
    };
    let err = load_canonical(&paths).unwrap_err().to_string();
    assert!(
        err.contains("symlink") || err.contains("not a directory"),
        "expected symlink rejection, got: {err}"
    );
}

/// A valid empty checkout must still produce an empty map and MUST
/// NOT create `<agenthd_root>/agents/`. The safety gate must not
/// reintroduce the historical local-default canonical shortcut the
/// single-source design retired.
#[test]
fn load_canonical_on_valid_empty_dir_does_not_create_agenthd_agents() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let checkout = dir.path().join("empty-checkout");
    fs::create_dir_all(checkout.join("agents")).unwrap();
    let paths = Paths {
        canonical_dir: checkout.join("agents"),
        ..paths
    };
    let agents = load_canonical(&paths).unwrap();
    assert!(agents.is_empty());
    assert!(
        !paths.agenthd_root.join("agents").exists(),
        "loading an empty checkout must not recreate <agenthd_root>/agents"
    );
}

/// `plan_for` must refuse to plan when the configured canonical
/// source is missing. Without this check, a removed checkout would
/// produce an empty plan that downstream UI would happily render
/// — and a precomputed `Remove` entry for an installed target
/// would silently delete that target on the next `apply_safe`.
#[test]
fn plan_for_rejects_missing_source() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let err = plan_for(&paths, &State::default(), &opencode_destination(&paths))
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("does not exist") || err.contains("`agents/`"),
        "expected missing-source error, got: {err}"
    );
}

/// Simulates the directory-removal-after-launch scenario the
/// safety gate is built for: the user installs an agent, then the
/// checkout is removed out of band. A subsequent `plan_for` must
/// error (rather than produce a `Remove` plan), and `apply_safe`
/// invoked with the stale precomputed `Remove` plan must NOT
/// delete the installed target — the validation gate must run
/// before any item in the plan is honored, including the
/// precomputed `Remove` entry the previous `plan_for` produced
/// before the checkout vanished.
///
/// This is the regression test for the bug where a precomputed
/// `Remove` could remove an installed target after the configured
/// checkout disappears: the runtime must keep the installed
/// target on disk until the user resolves the missing-source error.
#[test]
fn apply_safe_with_precomputed_remove_does_not_delete_target_after_source_removal() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    // Install a starter so the target is owned by agenthd.
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    let scout_target = paths.target_dir.join("scout.md");
    assert!(
        scout_target.exists(),
        "scout.md must be installed on the OpenCode target"
    );
    // Drop the canonical file AND the entire checkout out of band
    // — this is the state the runtime would observe if the user
    // `rm -rf`'d their checkout between two Install/Update ticks.
    fs::remove_file(paths.canonical_dir.join("scout.md")).unwrap();
    fs::remove_dir_all(&checkout).unwrap();
    // A fresh planner call MUST error rather than produce an empty
    // or `Remove`-laden plan.
    let plan_err = plan_for(&paths, &state, &opencode_destination(&paths)).unwrap_err();
    assert!(
        plan_err.to_string().contains("does not exist"),
        "fresh plan after source removal must fail closed, got: {plan_err}"
    );
    // And a stale precomputed `Remove` plan (which we hand-craft
    // here to model the bug) MUST be refused by `apply_safe`
    // before any file is removed. The installed target stays put.
    let stale_remove = vec![SyncItem {
        destination: opencode_destination(&paths),
        filename: "scout.md".to_string(),
        status: SyncStatus::Remove,
        canonical_hash: None,
        target_hash: Some(sha256_hex(b"placeholder")),
        last_installed_hash: Some(sha256_hex(b"placeholder")),
        canonical_path: paths.canonical_dir.join("scout.md"),
        target_path: scout_target.clone(),
    }];
    let apply_err = apply_safe(&paths, state, stale_remove).unwrap_err();
    assert!(
        apply_err.to_string().contains("does not exist"),
        "stale precomputed Remove plan must fail closed, got: {apply_err}"
    );
    assert!(
        scout_target.exists(),
        "installed target must survive a precomputed Remove plan after source removal"
    );
}

/// `apply_safe` must also refuse to install or update when the
/// configured checkout has been removed. Without this check, a
/// precomputed `NotInstalled` or `UpdateAvailable` plan could
/// re-create an installed target from a now-missing source (which
/// would silently recreate the missing checkout via
/// `write_target`'s parent-creation behavior).
#[test]
fn apply_safe_rejects_install_or_update_after_source_removal() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    // Hand-craft an `UpdateAvailable` item so the apply path
    // would otherwise write to the target.
    let canonical_path = paths.canonical_dir.join("scout.md");
    let target_path = paths.target_dir.join("scout.md");
    fs::remove_dir_all(&checkout).unwrap();
    let item = SyncItem {
        destination: opencode_destination(&paths),
        filename: "scout.md".to_string(),
        status: SyncStatus::UpdateAvailable,
        canonical_hash: Some(sha256_hex(b"placeholder-canonical")),
        target_hash: Some(sha256_hex(b"placeholder-target")),
        last_installed_hash: Some(sha256_hex(b"placeholder-target")),
        canonical_path: canonical_path.clone(),
        target_path: target_path.clone(),
    };
    let apply_err = apply_safe(&paths, state, vec![item]).unwrap_err();
    assert!(
        apply_err.to_string().contains("does not exist"),
        "apply_safe with an UpdateAvailable item must fail closed after source removal, got: {apply_err}"
    );
}

/// `save_canonical` must refuse to write a new agent file when the
/// configured checkout has been removed. This is the regression
/// test for the silent checkout-recreation bug: previously,
/// `write_target`'s parent-directory creation would silently
/// recreate the missing checkout (or worse, fall back to
/// `<agenthd_root>/agents`) the moment the user clicked Save on
/// a brand-new agent. The validation gate now blocks the write
/// before any directory is created.
#[test]
fn save_canonical_does_not_recreate_missing_checkout() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    // User removes the entire checkout.
    fs::remove_dir_all(&checkout).unwrap();
    let mut agent = Agent::new_default("helper".to_string()).unwrap();
    agent.description = "Should never be written".to_string();
    agent.prompt = "Should never be written".to_string();
    let err = save_canonical(&paths, &agent, None)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("does not exist") || err.contains("`agents/`"),
        "save_canonical must refuse to recreate a missing checkout, got: {err}"
    );
    // Neither the configured checkout's `agents/` nor the historical
    // `<agenthd_root>/agents/` shortcut must exist.
    assert!(!paths.canonical_dir.exists());
    assert!(
        !paths.agenthd_root.join("agents").exists(),
        "<agenthd_root>/agents must never be recreated by save_canonical"
    );
}

/// `delete_canonical` must surface a missing source as an
/// explicit error rather than silently returning Ok. The
/// historical NotFound-on-file path was about race conditions on
/// the agent file itself; the validation gate handles the
/// distinct case where the configured checkout has vanished.
#[test]
fn delete_canonical_rejects_missing_source() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    fs::remove_dir_all(&checkout).unwrap();
    let err = delete_canonical(&paths, "scout").unwrap_err().to_string();
    assert!(
        err.contains("does not exist") || err.contains("`agents/`"),
        "delete_canonical must fail closed on missing source, got: {err}"
    );
}

/// `rename_canonical` must surface a missing source as an
/// explicit error rather than silently returning Ok or
/// accidentally creating a new agent file in a freshly-created
/// checkout.
#[test]
fn rename_canonical_rejects_missing_source() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    fs::remove_dir_all(&checkout).unwrap();
    let err = rename_canonical(&paths, "scout", "renamed")
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("does not exist") || err.contains("`agents/`"),
        "rename_canonical must fail closed on missing source, got: {err}"
    );
}

/// `force_install` must surface a missing source as an explicit
/// error. The function reads from canonical and writes into the
/// target — without the validation gate, a missing source would
/// return NotFound on the canonical read and the call would
/// error confusingly from inside `target_bytes` rather than from
/// the source check.
#[test]
fn force_install_rejects_missing_source() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    fs::remove_dir_all(&checkout).unwrap();
    let err = force_install(
        &paths,
        State::default(),
        &opencode_destination(&paths),
        "scout.md",
    )
    .unwrap_err()
    .to_string();
    assert!(
        err.contains("does not exist") || err.contains("`agents/`"),
        "force_install must fail closed on missing source, got: {err}"
    );
}

/// A user can still create a new agent inside an existing empty
/// checkout. The validation gate accepts a present-and-empty
/// `agents/` directory; the historical local-default shortcut is
/// not recreated by this save.
#[test]
fn save_canonical_into_empty_but_existing_agents_dir_succeeds() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let checkout = dir.path().join("empty-checkout");
    fs::create_dir_all(checkout.join("agents")).unwrap();
    let paths = Paths {
        canonical_dir: checkout.join("agents"),
        ..paths
    };
    let mut agent = Agent::new_default("helper".to_string()).unwrap();
    agent.description = "A new helper agent".to_string();
    agent.prompt = "Do helpful things.".to_string();
    save_canonical(&paths, &agent, None).unwrap();
    assert!(paths.canonical_dir.join("helper.md").exists());
    assert!(
        !paths.agenthd_root.join("agents").join("helper.md").exists(),
        "save_canonical into the configured checkout must not touch <agenthd_root>/agents"
    );
}

// ---------- Safety tests: apply_safe per-item revalidation ----------
//
// The tests below pin the fail-closed per-item revalidation
// contract `apply_safe` enforces against a stale `SyncItem`
// snapshot. Each test hand-crafts a `SyncItem` whose plan-time
// observations no longer match the filesystem (source/target
// changed, vanished, reappeared, or replaced with a symlink) and
// asserts that `apply_safe` honors the live filesystem rather than
// the snapshot.
//
// Helper: build a SyncItem with all snapshot fields explicit so a
// test can stage any combination of plan-vs-truth.

fn make_sync_item(
    paths: &Paths,
    destination: Destination,
    filename: &str,
    status: SyncStatus,
    canonical_hash: Option<String>,
    target_hash: Option<String>,
    last_installed_hash: Option<String>,
) -> SyncItem {
    let target_path = destination.path_buf().join(filename);
    SyncItem {
        destination,
        filename: filename.to_string(),
        status,
        canonical_hash,
        target_hash,
        last_installed_hash,
        canonical_path: paths.canonical_dir.join(filename),
        target_path,
    }
}

/// Stale UpdateAvailable snapshot: the target was externally
/// modified between plan and apply (its byte hash no longer matches
/// `last_installed_hash`). `apply_safe` MUST skip the update and
/// preserve both the existing target bytes and the manifest entry.
#[test]
fn apply_safe_skips_update_when_target_changed_externally() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    // Mutate the target behind apply_safe's back.
    let target_path = paths.target_dir.join("scout.md");
    let original = fs::read_to_string(&target_path).unwrap();
    let tampered = original.replace("read-only", "TAMPERED");
    fs::write(&target_path, &tampered).unwrap();
    let tampered_hash = sha256_hex(tampered.as_bytes());

    // Hand-craft an UpdateAvailable plan that still records the
    // *pre-mutation* hashes — modeling the bug where apply_safe
    // trusts the snapshot without re-hashing the target.
    let canonical_path = paths.canonical_dir.join("scout.md");
    let canonical_bytes = fs::read(&canonical_path).unwrap();
    let canonical_hash = sha256_hex(&canonical_bytes);
    let owned_hash = sha256_hex(original.as_bytes());
    let item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "scout.md",
        SyncStatus::UpdateAvailable,
        Some(canonical_hash.clone()),
        Some(owned_hash.clone()),
        Some(owned_hash.clone()),
    );
    let (state, outcomes) = apply_safe(&paths, state, vec![item]).unwrap();
    let outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(outcome.action, "error");
    assert!(!outcome.ok);
    // Target bytes are untouched.
    assert_eq!(fs::read_to_string(&target_path).unwrap(), tampered);
    // Manifest is preserved.
    assert_eq!(
        opencode_owned(&state, &paths).get("scout.md"),
        Some(&owned_hash)
    );
    let _ = tampered_hash;
}

/// Stale Remove snapshot: the canonical reappears between plan and
/// apply. The Remove MUST NOT delete the target and MUST NOT drop
/// the ownership entry — both will be re-evaluated by the next
/// plan.
#[test]
fn apply_safe_skips_remove_when_canonical_reappears() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    // Delete the canonical file so a fresh plan would classify
    // scout.md as Remove.
    let canonical_path = paths.canonical_dir.join("scout.md");
    fs::remove_file(&canonical_path).unwrap();
    let plan = compute_plan(&paths, &state).unwrap();
    let remove_item = plan
        .iter()
        .find(|i| i.filename == "scout.md")
        .unwrap()
        .clone();
    assert_eq!(remove_item.status, SyncStatus::Remove);

    // Canonical comes back before apply_safe runs.
    let new_canonical = starter_agent(&STARTERS[0]).render();
    fs::write(&canonical_path, &new_canonical).unwrap();
    let owned_hash = opencode_owned(&state, &paths)
        .get("scout.md")
        .cloned()
        .unwrap();
    let target_path = paths.target_dir.join("scout.md");
    let target_bytes = fs::read(&target_path).unwrap();
    let _target_hash = sha256_hex(&target_bytes);

    // The plan's Remove snapshot still claims canonical_hash = None;
    // live filesystem disagrees.
    let (state, outcomes) = apply_safe(&paths, state, vec![remove_item]).unwrap();
    let outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(outcome.action, "error");
    assert!(!outcome.ok);
    assert!(outcome.detail.contains("reappeared"));
    // Target is still on disk.
    assert!(target_path.exists());
    assert_eq!(fs::read(&target_path).unwrap(), target_bytes);
    // Ownership entry is preserved.
    assert_eq!(
        opencode_owned(&state, &paths).get("scout.md"),
        Some(&owned_hash)
    );
}

/// Stale NotInstalled snapshot: the target appeared after plan
/// (e.g. the user dropped a file there). `apply_safe` MUST NOT
/// overwrite it. The manifest entry stays empty (NotInstalled
/// recorded no owner) so the next plan will surface the situation
/// as either UpToDate, Conflict, or Unowned.
#[test]
fn apply_safe_skips_install_when_target_appeared_after_plan() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let scout_item = plan
        .iter()
        .find(|i| i.filename == "scout.md" && i.destination == opencode_destination(&paths))
        .cloned()
        .unwrap();
    assert_eq!(scout_item.status, SyncStatus::NotInstalled);

    // The user drops a hand-written file into the OpenCode target
    // before apply runs.
    let target_path = scout_item.target_path.clone();
    let user_bytes = b"user-owned-content\n";
    fs::write(&target_path, user_bytes).unwrap();
    let user_hash = sha256_hex(user_bytes);

    let (state, outcomes) = apply_safe(&paths, state, vec![scout_item]).unwrap();
    let outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(outcome.action, "error");
    assert!(!outcome.ok);
    assert!(outcome.detail.contains("appeared after plan"));
    // User file is untouched.
    assert_eq!(fs::read(&target_path).unwrap(), user_bytes);
    // Manifest stays empty for this row.
    assert!(!opencode_owned(&state, &paths).contains_key("scout.md"));
    let _ = user_hash;
}

/// Source disappears after plan: `apply_safe` must surface a
/// non-panic error for the affected item and CONTINUE processing
/// other items. Before this revalidation, a `NotInstalled` /
/// `UpdateAvailable` plan whose canonical source vanished between
/// plan and apply would `.expect()` and panic, killing the whole
/// sync batch.
#[test]
fn apply_safe_continues_after_source_disappears_no_panic() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let _plan = compute_plan(&paths, &state).unwrap();

    // Remove two canonicals after plan but before apply.
    fs::remove_file(paths.canonical_dir.join("scout.md")).unwrap();
    fs::remove_file(paths.canonical_dir.join("reviewer.md")).unwrap();
    // Rebuild a plan-like SyncItem list using the pre-removal
    // hashes by re-hashing the now-missing files would fail, so we
    // use the canonical contents we already wrote to disk during
    // `setup_paths_with_checkout` — they are still available via
    // the starter fixtures.
    let scout_bytes = starter_agent(&STARTERS[0]).render().into_bytes();
    let reviewer_bytes = starter_agent(&STARTERS[1]).render().into_bytes();
    let scout_hash = sha256_hex(&scout_bytes);
    let reviewer_hash = sha256_hex(&reviewer_bytes);
    let scout_item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "scout.md",
        SyncStatus::NotInstalled,
        Some(scout_hash),
        None,
        None,
    );
    let reviewer_item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "reviewer.md",
        SyncStatus::NotInstalled,
        Some(reviewer_hash),
        None,
        None,
    );
    // A third item whose canonical is still present — must succeed
    // even though its siblings failed.
    let worker_bytes = starter_agent(&STARTERS[2]).render().into_bytes();
    let worker_hash = sha256_hex(&worker_bytes);
    let worker_item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "worker.md",
        SyncStatus::NotInstalled,
        Some(worker_hash),
        None,
        None,
    );

    let (state, outcomes) =
        apply_safe(&paths, state, vec![scout_item, reviewer_item, worker_item]).unwrap();

    let scout_outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(scout_outcome.action, "error");
    assert!(!scout_outcome.ok);
    assert!(scout_outcome.detail.contains("disappeared after plan"));
    let reviewer_outcome = outcomes
        .iter()
        .find(|o| o.filename == "reviewer.md")
        .unwrap();
    assert_eq!(reviewer_outcome.action, "error");
    let worker_outcome = outcomes.iter().find(|o| o.filename == "worker.md").unwrap();
    assert_eq!(worker_outcome.action, "installed");
    assert!(worker_outcome.ok);
    // Worker is actually installed.
    assert!(paths.target_dir.join("worker.md").exists());
    // Scout and reviewer targets stay absent.
    assert!(!paths.target_dir.join("scout.md").exists());
    assert!(!paths.target_dir.join("reviewer.md").exists());
    // Only the successful row is recorded in the manifest.
    assert!(opencode_owned(&state, &paths).contains_key("worker.md"));
    assert!(!opencode_owned(&state, &paths).contains_key("scout.md"));
    assert!(!opencode_owned(&state, &paths).contains_key("reviewer.md"));
}

/// Source changes after plan: `apply_safe` must surface a
/// non-panic error and refuse to write the now-stale snapshot
/// bytes. The existing manifest entry (if any) is preserved.
#[test]
fn apply_safe_skips_install_when_source_changed_after_plan() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    let scout_canonical = paths.canonical_dir.join("scout.md");
    let prior = hash_file(&scout_canonical).unwrap();
    let mut agent = Agent::read(&scout_canonical).unwrap();
    agent.prompt.push_str("\nUpdated.");
    save_canonical(&paths, &agent, prior.as_deref()).unwrap();

    // Build a NotInstalled-ish plan item that records the OLD
    // canonical hash from before the save — modeling the bug
    // where the planner snapshot is no longer accurate.
    let old_hash = prior.unwrap();
    let target_path = paths.target_dir.join("scout.md");
    let target_hash_before = hash_file(&target_path).unwrap();
    let item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "scout.md",
        SyncStatus::UpdateAvailable,
        Some(old_hash.clone()),
        target_hash_before.clone(),
        target_hash_before,
    );

    let (state, outcomes) = apply_safe(&paths, state, vec![item]).unwrap();
    let outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(outcome.action, "error");
    assert!(!outcome.ok);
    assert!(outcome.detail.contains("changed since plan"));
    // Target is untouched (still has the original install bytes).
    let on_disk = fs::read_to_string(&target_path).unwrap();
    assert!(on_disk.contains("read-only codebase scout"));
    assert!(!on_disk.contains("Updated."));
    // Manifest preserves the original install hash.
    assert_eq!(
        opencode_owned(&state, &paths).get("scout.md"),
        Some(&old_hash)
    );
}

/// Per-target state isolation: a failed Pi row must not pollute the
/// OpenCode ownership map and vice versa. The cleanup pass at the
/// end of `apply_safe` must only touch the targets the caller
/// passed in.
#[test]
fn apply_safe_isolates_failed_rows_per_target() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    let opencode_owned_before = opencode_owned(&state, &paths);
    let pi_owned_before = pi_owned(&state, &paths);

    // Force a NotInstalled snapshot for Pi that targets a
    // canonical we then delete. apply_safe must record an error
    // outcome for the Pi row, leave Pi's ownership map alone, and
    // leave OpenCode's ownership map completely untouched.
    let pi_canonical = paths.canonical_dir.join("scout.md");
    let pi_bytes = starter_agent(&STARTERS[0]).render().into_bytes();
    let pi_canonical_hash = sha256_hex(&pi_bytes);
    fs::remove_file(&pi_canonical).unwrap();
    let pi_item = make_sync_item(
        &paths,
        pi_destination(&paths),
        "scout.md",
        SyncStatus::NotInstalled,
        Some(pi_canonical_hash),
        None,
        None,
    );
    let (state, outcomes) = apply_safe(&paths, state, vec![pi_item]).unwrap();
    let pi_outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(pi_outcome.action, "error");
    // OpenCode ownership map is byte-for-byte unchanged.
    assert_eq!(opencode_owned(&state, &paths), opencode_owned_before);
    // Pi ownership map is unchanged (entry was never recorded).
    assert_eq!(pi_owned(&state, &paths), pi_owned_before);
}

/// Successes continue after a failed row: a single failed
/// `NotInstalled` row must not prevent subsequent successful rows
/// from being applied and recorded in the manifest.
#[test]
fn apply_safe_continues_successes_after_failed_row() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let _plan = compute_plan(&paths, &state).unwrap();

    // Build a batch: scout (will be poisoned by removing its
    // canonical after planning), reviewer (will succeed), worker
    // (will succeed).
    fs::remove_file(paths.canonical_dir.join("scout.md")).unwrap();
    let scout_bytes = starter_agent(&STARTERS[0]).render().into_bytes();
    let reviewer_bytes = starter_agent(&STARTERS[1]).render().into_bytes();
    let worker_bytes = starter_agent(&STARTERS[2]).render().into_bytes();
    let scout_item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "scout.md",
        SyncStatus::NotInstalled,
        Some(sha256_hex(&scout_bytes)),
        None,
        None,
    );
    let reviewer_item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "reviewer.md",
        SyncStatus::NotInstalled,
        Some(sha256_hex(&reviewer_bytes)),
        None,
        None,
    );
    let worker_item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "worker.md",
        SyncStatus::NotInstalled,
        Some(sha256_hex(&worker_bytes)),
        None,
        None,
    );
    let (state, outcomes) =
        apply_safe(&paths, state, vec![scout_item, reviewer_item, worker_item]).unwrap();

    let scout_outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(scout_outcome.action, "error");
    let reviewer_outcome = outcomes
        .iter()
        .find(|o| o.filename == "reviewer.md")
        .unwrap();
    assert_eq!(reviewer_outcome.action, "installed");
    assert!(reviewer_outcome.ok);
    let worker_outcome = outcomes.iter().find(|o| o.filename == "worker.md").unwrap();
    assert_eq!(worker_outcome.action, "installed");
    assert!(worker_outcome.ok);
    // Reviewer and worker are actually installed.
    assert!(paths.target_dir.join("reviewer.md").exists());
    assert!(paths.target_dir.join("worker.md").exists());
    assert!(!paths.target_dir.join("scout.md").exists());
    // Manifest records only the successful rows.
    assert!(opencode_owned(&state, &paths).contains_key("reviewer.md"));
    assert!(opencode_owned(&state, &paths).contains_key("worker.md"));
    assert!(!opencode_owned(&state, &paths).contains_key("scout.md"));
}

/// Stale UpdateAvailable regression: the plan claimed an update was
/// available, but between plan and apply the target was externally
/// edited AND the manifest still records the old owned hash.
/// `apply_safe` must NOT silently become an install (the user's
/// ownership hash no longer matches the bytes on disk — this is
/// what `UpdateAvailable` was supposed to catch as `Conflict`).
/// Adding the regression locks the documented behavior so a future
/// "lenient overwrite" change has to update the test on purpose.
#[test]
fn apply_safe_rejects_stale_update_available_on_changed_target() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    let target_path = paths.target_dir.join("scout.md");
    let original = fs::read_to_string(&target_path).unwrap();
    let owned_hash = opencode_owned(&state, &paths)
        .get("scout.md")
        .cloned()
        .unwrap();

    // Hand-craft an UpdateAvailable row that still records the
    // pre-edit hashes — the plan-time classification was correct
    // when it ran, but the user has since edited the target.
    let canonical_path = paths.canonical_dir.join("scout.md");
    let canonical_bytes = fs::read(&canonical_path).unwrap();
    let canonical_hash = sha256_hex(&canonical_bytes);
    let mut item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "scout.md",
        SyncStatus::UpdateAvailable,
        Some(canonical_hash.clone()),
        Some(owned_hash.clone()),
        Some(owned_hash.clone()),
    );

    // Now do the actual external edit between plan and apply.
    let tampered = original.replace("read-only", "TAMPERED");
    fs::write(&target_path, &tampered).unwrap();

    // Confirm the live target hash no longer matches the plan's
    // target_hash/last_installed_hash. Either mismatch trips the
    // skip; the spec wants errors here, not silent overwrites.
    item.target_hash = Some(sha256_hex(owned_hash.as_bytes())); // pre-edit hash
    item.last_installed_hash = Some(owned_hash.clone());

    let (state, outcomes) = apply_safe(&paths, state, vec![item]).unwrap();
    let outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(outcome.action, "error");
    assert!(!outcome.ok);
    // Target bytes are untouched (the "no silent overwrite"
    // contract).
    assert_eq!(fs::read_to_string(&target_path).unwrap(), tampered);
    // Manifest preserves the prior install hash — we did not
    // re-insert anything for a row we did not actually update.
    assert_eq!(
        opencode_owned(&state, &paths).get("scout.md"),
        Some(&owned_hash)
    );
}

/// Symlinked source between plan and apply: `apply_safe` must fail
/// the per-item revalidation on the symlink check (canonical must
/// be a regular file), keep the existing ownership entry intact,
/// and continue with the rest of the batch.
#[test]
fn apply_safe_skips_when_canonical_is_symlink_after_plan() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    // Replace the canonical scout.md with a symlink pointing at
    // some unrelated content. Plan said `UpToDate`; live is now a
    // symlink (not a regular file). The revalidation must detect
    // this and refuse to adopt.
    let canonical_path = paths.canonical_dir.join("scout.md");
    let original_canonical = fs::read(&canonical_path).unwrap();
    fs::remove_file(&canonical_path).unwrap();
    let real_target = dir.path().join("real-canonical.md");
    fs::write(&real_target, b"symlink-target\n").unwrap();
    #[cfg(unix)]
    let made_link = std::os::unix::fs::symlink(&real_target, &canonical_path).is_ok();
    #[cfg(windows)]
    let made_link = std::os::windows::fs::symlink_file(&real_target, &canonical_path).is_ok();
    if !made_link {
        // Symlink creation can fail in sandboxed CI environments
        // or on Windows without SeCreateSymbolicLinkPrivilege.
        return;
    }

    let canonical_hash = sha256_hex(&original_canonical);
    let item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "scout.md",
        SyncStatus::UpToDate,
        Some(canonical_hash.clone()),
        Some(canonical_hash.clone()),
        Some(canonical_hash.clone()),
    );
    let owned_hash_before = opencode_owned(&state, &paths).get("scout.md").cloned();

    let (state, outcomes) = apply_safe(&paths, state, vec![item]).unwrap();
    let outcome = &outcomes[0];
    assert_eq!(outcome.action, "error");
    assert!(!outcome.ok);
    // Truthful message: the source is still on disk as a symlink,
    // so it did not "disappear"; surface the real reason.
    assert!(outcome.detail.contains("not a regular file"));
    assert!(!outcome.detail.contains("disappeared"));
    // Manifest is preserved.
    assert_eq!(
        opencode_owned(&state, &paths).get("scout.md"),
        owned_hash_before.as_ref()
    );
    // Restore the file so cleanup doesn't see a stale symlink.
    fs::remove_file(&canonical_path).unwrap();
    fs::write(&canonical_path, &original_canonical).unwrap();
}

/// Symlinked target between plan and apply: a symlink at the
/// target path is not a regular file and must never be
/// overwritten or deleted by `apply_safe`.
#[test]
fn apply_safe_skips_when_target_is_symlink_after_plan() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();

    let target_path = paths.target_dir.join("scout.md");
    let real_target = dir.path().join("real-target.md");
    fs::write(&real_target, b"target-backing-content\n").unwrap();
    fs::remove_file(&target_path).unwrap();
    #[cfg(unix)]
    let made_link = std::os::unix::fs::symlink(&real_target, &target_path).is_ok();
    #[cfg(windows)]
    let made_link = std::os::windows::fs::symlink_file(&real_target, &target_path).is_ok();
    if !made_link {
        return;
    }

    let canonical_path = paths.canonical_dir.join("scout.md");
    let canonical_bytes = fs::read(&canonical_path).unwrap();
    let canonical_hash = sha256_hex(&canonical_bytes);
    // Force an UpdateAvailable by changing the canonical bytes
    // (we don't actually re-plan here — the stale plan still
    // thinks the file is UpToDate at the manifest).
    let item = make_sync_item(
        &paths,
        opencode_destination(&paths),
        "scout.md",
        SyncStatus::UpToDate,
        Some(canonical_hash.clone()),
        Some(canonical_hash.clone()),
        Some(canonical_hash.clone()),
    );

    let owned_hash_before = opencode_owned(&state, &paths).get("scout.md").cloned();
    let (state, outcomes) = apply_safe(&paths, state, vec![item]).unwrap();
    let outcome = outcomes.iter().find(|o| o.filename == "scout.md").unwrap();
    assert_eq!(outcome.action, "error");
    assert!(!outcome.ok);
    assert!(outcome.detail.contains("not a regular file"));
    // Symlink is left in place; the backing file is untouched.
    assert!(fs::symlink_metadata(&target_path)
        .unwrap()
        .file_type()
        .is_symlink());
    assert_eq!(fs::read(&real_target).unwrap(), b"target-backing-content\n");
    // Manifest is preserved.
    assert_eq!(
        opencode_owned(&state, &paths).get("scout.md"),
        owned_hash_before.as_ref()
    );
}

// ---------- load_agent_for_edit ----------
//
// These tests pin the fail-closed editor seam `load_agent_for_edit`.
// The seam is the GUI editor's only path into the canonical
// source; its guarantees (parse + hash in one read, name validation
// up front, no symlinks, no non-regular files, fail closed on a
// missing source) are the only thing standing between a naive
// editor and a silent canonical write against a vanished or
// symlinked checkout.

/// Snapshot roundtrip via the editor seam. Loading a real
/// canonical `.md` yields the parsed `Agent` plus the SHA-256 of
/// the **bytes the parser just consumed**. The hash must match
/// `hash_file` for the same file so the editor's stale-write
/// check uses the same number the store would compute if asked
/// again.
#[test]
fn load_agent_for_edit_hashes_same_bytes_as_hash_file() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let (agent, prior_hash) = load_agent_for_edit(&paths, "scout").unwrap();
    assert_eq!(agent.name, "scout");
    assert_eq!(agent.mode, Mode::subagent);
    assert!(!agent.prompt.is_empty());
    let file_hash = hash_file(&paths.canonical_dir.join("scout.md"))
        .unwrap()
        .expect("scout.md must exist");
    assert_eq!(prior_hash, file_hash);
}

/// The seam rejects names that `Agent::validate_name` rejects
/// (`..`, leading/trailing hyphen, mixed case, etc.) so the
/// editor cannot reach `paths.canonical_dir/<name>.md` for a
/// path that escapes the agents directory.
#[test]
fn load_agent_for_edit_rejects_invalid_name() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    for bad in ["", "../escape", "dot..name", "Mixed-Case"] {
        let err = load_agent_for_edit(&paths, bad).unwrap_err().to_string();
        assert!(
            err.contains("invalid agent name") || err.contains("agent name"),
            "expected name validation error for `{}`, got: {err}",
            bad
        );
    }
}

/// The seam fail-closed when the configured checkout has been
/// removed between two loads — the same contract `load_canonical`
/// and `plan_for` already pin. Without this check, an editor
/// could open a phantom agent (or worse, write one) against a
/// checkout the user already dropped.
#[test]
fn load_agent_for_edit_rejects_missing_canonical_source() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    fs::remove_dir_all(&checkout).unwrap();
    let err = load_agent_for_edit(&paths, "scout")
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("does not exist") || err.contains("`agents/`"),
        "expected missing-source error, got: {err}"
    );
}

/// The seam fail-closed on a symlinked canonical source. The
/// editor must never parse bytes that live behind a symlink the
/// runtime did not vet — even if the target is a valid file.
#[test]
fn load_agent_for_edit_rejects_symlinked_canonical() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let canonical = paths.canonical_dir.join("scout.md");
    let original = fs::read(&canonical).unwrap();
    fs::remove_file(&canonical).unwrap();
    let real = dir.path().join("real-scout.md");
    fs::write(&real, &original).unwrap();
    #[cfg(unix)]
    let made_link = std::os::unix::fs::symlink(&real, &canonical).is_ok();
    #[cfg(windows)]
    let made_link = std::os::windows::fs::symlink_file(&real, &canonical).is_ok();
    if !made_link {
        // Symlink creation can fail in sandboxed CI environments
        // or on Windows without SeCreateSymbolicLinkPrivilege.
        return;
    }
    let err = load_agent_for_edit(&paths, "scout")
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("symlink"),
        "expected symlink rejection, got: {err}"
    );
}

/// The seam rejects bytes that fail `Agent::parse` (malformed
/// frontmatter, unknown permission, etc.) so the editor cannot
/// hand the user a half-parsed draft. The error must surface
/// the canonical file path so the user can fix the source by
/// hand.
#[test]
fn load_agent_for_edit_rejects_unparseable_canonical() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let canonical = paths.canonical_dir.join("scout.md");
    fs::write(&canonical, b"not frontmatter").unwrap();
    let err = load_agent_for_edit(&paths, "scout")
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("scout.md") && err.contains("parse"),
        "expected parse error mentioning scout.md, got: {err}"
    );
}

/// The seam fails when the requested name does not exist on
/// disk (after the source itself has been validated). This is
/// the "open a high-fidelity edit on a deleted file" case: the
/// editor must refuse, not silently create a new agent from
/// what would have been an empty draft.
#[test]
fn load_agent_for_edit_rejects_missing_agent_file() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let err = load_agent_for_edit(&paths, "ghost")
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("ghost.md") || err.contains("No such file"),
        "expected missing-file error, got: {err}"
    );
}

/// The hash returned by the seam is the lowercase hex of the
/// same `Vec<u8>` the parser consumed. This is the strongest
/// static guarantee we can make about the editor's stale-write
/// contract: even if the editor hands the prior_hash back to
/// `save_canonical`, the hash matches the canonical file as it
/// was at open time. (The runtime still re-hashes before writing
/// — see `save_canonical_rejects_stale_write`.)
#[test]
fn load_agent_for_edit_hash_is_lowercase_hex_of_bytes() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let (_agent, prior_hash) = load_agent_for_edit(&paths, "scout").unwrap();
    assert_eq!(prior_hash.len(), 64);
    assert!(prior_hash
        .chars()
        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
}

// ---------- D3 cooperative-cancellation tests (apply_safe_controlled) ----------
//
// These tests pin the contract for `apply_safe_controlled`:
// - pre-cancel writes nothing for any row, returns Cancelled
//   with the unchanged freshly-loaded state.
// - mid-run cancel preserves the partial state for already-
//   committed rows; the report's `partial` (State,
//   Vec<ApplyOutcome>) is the snapshot the caller must keep.
// - a full run matches the legacy `apply_safe` exactly: same
//   outcomes, same final state, same cleanup behavior.
// - cancellation OMITS the global target cleanup pass
//   (the `retain` over `state.installed_mut(target)`),
//   so a previously-owned target that the plan did not
//   include is left untouched on a cancelled path.
// - the manifest is persisted per row when a row actually
//   changed the state, so a cancelled run still has every
//   completed row on disk.
// - `Finish::Completed` wins over a late cancel that arrives
//   after the last row has already committed.

fn record_progress() -> (
    std::rc::Rc<std::cell::RefCell<Vec<Progress>>>,
    impl FnMut(Progress),
) {
    let captured: std::rc::Rc<std::cell::RefCell<Vec<Progress>>> =
        std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let sink_captured = captured.clone();
    let sink = move |p: Progress| sink_captured.borrow_mut().push(p);
    (captured, sink)
}

#[test]
fn apply_safe_controlled_pre_cancel_writes_nothing() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    assert!(!plan.is_empty());
    let token = CancelToken::default();
    token.request();
    let (_captured, mut sink) = record_progress();
    let report = apply_safe_controlled(&paths, state, plan, &token, &mut sink);
    assert_eq!(report.finish, Finish::Cancelled);
    let (state_after, outcomes) = report.partial;
    assert!(
        outcomes.is_empty(),
        "pre-cancel must produce no outcomes, got {}",
        outcomes.len()
    );
    assert!(
        opencode_owned(&state_after, &paths).is_empty()
            && pi_owned(&state_after, &paths).is_empty(),
        "pre-cancel must not mutate the manifest"
    );
    // No target file should have been written.
    for starter in STARTERS {
        let opencode_path = paths.target_dir.join(format!("{}.md", starter.name));
        let pi_path = paths.pi_target_dir.join(format!("{}.md", starter.name));
        assert!(
            !opencode_path.exists() && !pi_path.exists(),
            "no target file should exist for {} after pre-cancel",
            starter.name
        );
    }
}

#[test]
fn apply_safe_controlled_mid_run_cancel_preserves_first_target() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let mut plan = compute_plan(&paths, &state).unwrap();
    // Restrict to OpenCode to keep the test scoped; Pi rows
    // would otherwise compete for the same cancel checkpoint.
    plan.retain(|i| i.destination == opencode_destination(&paths));
    assert!(
        plan.len() > 1,
        "need more than one OpenCode row to test mid-run cancel"
    );
    let first_filename = plan[0].filename.clone();
    let token = CancelToken::default();
    let counter = std::cell::Cell::new(0usize);
    let mut hooked_sink = |_p: Progress| {
        counter.set(counter.get() + 1);
        if counter.get() == 1 {
            token.request();
        }
    };
    let report = apply_safe_controlled(&paths, state, plan, &token, &mut hooked_sink);
    assert_eq!(report.finish, Finish::Cancelled);
    let (state_after, outcomes) = report.partial;
    assert_eq!(outcomes.len(), 1, "exactly one row should have completed");
    assert_eq!(outcomes[0].filename, first_filename);
    // First row's manifest record must be there.
    assert!(opencode_owned(&state_after, &paths).contains_key(&first_filename));
    // Other OpenCode rows that the plan listed but the cancel
    // skipped must NOT appear in the manifest.
    for (filename, _) in opencode_owned(&state_after, &paths).iter() {
        assert_eq!(filename, &first_filename);
    }
    // And the corresponding target file was written.
    assert!(paths.target_dir.join(&first_filename).is_file());
    // state.json was written.
    assert!(paths.state_file.exists());
}

#[test]
fn apply_safe_controlled_full_run_matches_legacy() {
    fn run_controlled() -> (State, Vec<ApplyOutcome>) {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let state = State::default();
        let plan = compute_plan(&paths, &state).unwrap();
        let token = CancelToken::default();
        let (_captured, mut sink) = record_progress();
        let report = apply_safe_controlled(&paths, state, plan, &token, &mut sink);
        assert_eq!(report.finish, Finish::Completed);
        report.partial
    }
    fn run_legacy() -> (State, Vec<ApplyOutcome>) {
        let dir = TempDir::new().unwrap();
        let (paths, _checkout) = setup_paths_with_checkout(&dir);
        let state = State::default();
        let plan = compute_plan(&paths, &state).unwrap();
        apply_safe(&paths, state, plan).unwrap()
    }
    let (legacy_state, leg_outcomes) = run_legacy();
    let (ctrl_state, ctrl_outcomes) = run_controlled();
    assert_eq!(ctrl_state.installed, legacy_state.installed);
    assert_eq!(ctrl_state.pi_installed, legacy_state.pi_installed);
    assert_eq!(ctrl_state.installed_skills, legacy_state.installed_skills);
    let mut ctrl_maps: Vec<_> = ctrl_state.installed_by_destination.values().collect();
    let mut leg_maps: Vec<_> = legacy_state.installed_by_destination.values().collect();
    ctrl_maps.sort();
    leg_maps.sort();
    assert_eq!(
        ctrl_maps, leg_maps,
        "per-directory ownership must match legacy"
    );
    assert_eq!(ctrl_outcomes.len(), leg_outcomes.len());
    for (a, b) in ctrl_outcomes.iter().zip(leg_outcomes.iter()) {
        assert_eq!(a.filename, b.filename);
        assert_eq!(a.action, b.action);
        assert_eq!(a.ok, b.ok);
    }
}

#[test]
fn apply_safe_controlled_does_not_sweep_unprocessed_targets() {
    // Build the regular install plan, run it under the legacy
    // path so the manifest is populated, then take that state
    // into a controlled run with the plan listing only a
    // single OpenCode row. Cancellation BEFORE that row must
    // leave all OTHER previously-owned entries in the manifest
    // (no `retain` cleanup pass runs on a controlled cancel).
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let (state, _) = apply_safe(&paths, state, plan).unwrap();
    let original_installed: Vec<String> = opencode_owned(&state, &paths).keys().cloned().collect();
    assert!(original_installed.len() > 1);
    // Take just the first row, request cancel before any work.
    let one_row_plan: Vec<SyncItem> = compute_plan(&paths, &state)
        .unwrap()
        .into_iter()
        .take(1)
        .collect();
    let token = CancelToken::default();
    token.request();
    let (_captured, mut sink) = record_progress();
    let report = apply_safe_controlled(&paths, state, one_row_plan, &token, &mut sink);
    assert_eq!(report.finish, Finish::Cancelled);
    let (state_after, _) = report.partial;
    // Every previously-owned entry must still be in the manifest.
    for name in &original_installed {
        assert!(
            opencode_owned(&state_after, &paths).contains_key(name),
            "previously-owned entry {name} must be untouched on cancel"
        );
    }
}

/// Controlled Completed must run the legacy per-target `retain`
/// cleanup pass for the targets the caller actually processed.
/// A stale ownership entry whose canonical AND target files
/// are both absent is dropped by the Completed cleanup; the
/// OTHER harness's manifest is left untouched because its
/// target was never in the processed set.
#[test]
fn apply_safe_controlled_completed_drops_stale_ownership_for_processed_target() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    // Seed the manifest with a stale OpenCode entry (no
    // canonical, no target) and a stale Pi entry. The
    // OpenCode entry must be cleaned up by the Completed
    // pass; the Pi entry must be untouched because the
    // caller only planned OpenCode.
    let mut state = State::default();
    state.record_owned(
        &paths,
        &paths.target_dir,
        "ghost-opencode.md",
        &"deadbeef".repeat(8),
    );
    state.record_owned(
        &paths,
        &paths.pi_target_dir,
        "ghost-pi.md",
        &"cafebabe".repeat(8),
    );
    // Run a controlled install of the bundled starters
    // (OpenCode target only). The Completed cleanup pass
    // must drop `ghost-opencode.md` (canonical AND target
    // both absent) and must NOT touch `ghost-pi.md`.
    let plan = plan_for(&paths, &state, &opencode_destination(&paths)).unwrap();
    assert!(
        plan.iter()
            .any(|i| i.filename == "ghost-opencode.md" || i.filename == "ghost-pi.md"),
        "seed must include the ghost entries in the plan"
    );
    let token = CancelToken::default();
    let (_captured, mut sink) = record_progress();
    let report = apply_safe_controlled(&paths, state, plan, &token, &mut sink);
    assert_eq!(report.finish, Finish::Completed);
    let (state_after, _) = report.partial;
    assert!(
        !opencode_owned(&state_after, &paths).contains_key("ghost-opencode.md"),
        "ghost-opencode.md must be cleaned up by Completed retain"
    );
    assert!(
        pi_owned(&state_after, &paths).contains_key("ghost-pi.md"),
        "ghost-pi.md must NOT be touched — its destination was never processed"
    );
}

/// Manifest persistence failure: when `state.json` cannot be
/// written (because the state file path is a directory,
/// simulating a read-only or otherwise unwritable target),
/// the controlled apply surfaces `Finish::Failed` with the
/// partial state, the partial outcomes, and the explicit
/// "manifest may have changed" message. No rollback of
/// already-committed rows.
#[test]
fn apply_safe_controlled_manifest_persistence_failure_reports_failed() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    // Make `state.json` an existing directory so the first
    // `write_state` call fails (write_target cannot create a
    // sibling temp file next to a path that is a directory).
    let state_file = paths.state_file.clone();
    if state_file.exists() {
        std::fs::remove_file(&state_file).unwrap();
    }
    std::fs::create_dir_all(&state_file).unwrap();
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    assert!(!plan.is_empty());
    let token = CancelToken::default();
    let (_captured, mut sink) = record_progress();
    let report = apply_safe_controlled(&paths, state, plan, &token, &mut sink);
    assert_eq!(report.finish, Finish::Failed);
    let (state_after, outcomes) = report.partial;
    // The partial report must retain every per-row outcome
    // observed before the persistence failure. The number
    // is at least 1 (some row committed before the failing
    // write); the rest were never attempted because the
    // post-row write ran first.
    assert!(
        !outcomes.is_empty(),
        "partial must retain outcomes from rows that ran before the failure"
    );
    let msg = report.error.as_deref().unwrap_or("");
    assert!(
        msg.contains("manifest write failed") || msg.contains("manifest may have changed"),
        "expected explicit persistence-failure message, got: {msg}"
    );
    // The in-memory state must reflect the row(s) that
    // committed before the failure — the install/keep
    // branch populated the manifest.
    assert!(
        !opencode_owned(&state_after, &paths).is_empty()
            || !pi_owned(&state_after, &paths).is_empty(),
        "in-memory state must show the rows that committed"
    );
    // No row was lost: the per-target-row outcomes use the
    // legacy action labels, so the report is internally
    // consistent.
}

/// A cancel that arrives after the loop has already produced
/// the final progress emission is honored as `Finish::Completed`
/// (the work is done; we never claim a no-op run as cancelled).
#[test]
fn apply_safe_controlled_late_cancel_after_last_row_is_completed() {
    // Contract: "Last row already completed => Completed beats
    // late cancel." A cancel request that arrives after every
    // row has committed is honored as `Completed` because the
    // work is done — the runtime never reports a no-op run as
    // cancelled. We flip the token inside the very last
    // progress emission (after the last row's outcome is
    // already pushed) and assert EXACT `Finish::Completed`.
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let plan = compute_plan(&paths, &state).unwrap();
    let token = CancelToken::default();
    let counter = std::cell::Cell::new(0usize);
    let plan_len = plan.len();
    let mut hooked_sink = |_p: Progress| {
        counter.set(counter.get() + 1);
        if counter.get() == plan_len {
            // After the Nth sink emission the loop has
            // emitted its per-row post-checkpoint for the
            // last row. The cancel fires before the final
            // wrap-up emission runs. The wrap-up must still
            // observe every row's outcome as committed.
            token.request();
        }
    };
    let report = apply_safe_controlled(&paths, state, plan, &token, &mut hooked_sink);
    assert_eq!(
        report.finish,
        Finish::Completed,
        "late cancel after the last row must NOT beat Completed"
    );
    let (state_after, outcomes) = report.partial;
    assert_eq!(
        outcomes.len(),
        plan_len,
        "every row's outcome must already be in the report"
    );
    assert!(
        !opencode_owned(&state_after, &paths).is_empty()
            || !pi_owned(&state_after, &paths).is_empty()
    );
}

#[test]
fn custom_destination_syncs_direct_markdown_with_per_directory_isolation() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let first_dir = dir.path().join("custom-a/agents");
    let second_dir = dir.path().join("custom-b/agents");
    fs::create_dir_all(&first_dir).unwrap();
    fs::create_dir_all(&second_dir).unwrap();
    let first = Destination::new("Custom A", first_dir.to_string_lossy());
    let second = Destination::new("Custom B", second_dir.to_string_lossy());
    configure_destinations(&paths, &[first.clone(), second.clone()]);
    fs::write(second_dir.join("external.md"), b"unowned external").unwrap();

    let state = State::default();
    let plan_a = plan_for(&paths, &state, &first).unwrap();
    assert!(plan_a.iter().all(|item| item.destination == first));
    assert!(!plan_a.iter().any(|item| item.filename == "external.md"));

    let (state, outcomes) = apply_safe(&paths, state, plan_a).unwrap();
    assert!(outcomes.iter().all(|outcome| outcome.ok));
    let canonical = fs::read(paths.canonical_dir.join("scout.md")).unwrap();
    assert_eq!(fs::read(first_dir.join("scout.md")).unwrap(), canonical);
    assert!(state
        .installed_for_destination(&paths, &first_dir)
        .contains_key("scout.md"));
    assert!(state
        .installed_for_destination(&paths, &second_dir)
        .is_empty());
    assert!(opencode_owned(&state, &paths).is_empty());
    assert_eq!(
        fs::read(second_dir.join("external.md")).unwrap(),
        b"unowned external",
        "other destination files must remain untouched"
    );

    let second_plan = plan_for(&paths, &state, &second).unwrap();
    let external = second_plan
        .iter()
        .find(|item| item.filename == "external.md")
        .unwrap();
    assert_eq!(external.status, SyncStatus::Unowned);
}

#[test]
fn legacy_ownership_history_is_inert_preserved_and_never_authorizes_another_directory() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let canonical = fs::read(paths.canonical_dir.join("scout.md")).unwrap();
    let canonical_hash = sha256_hex(&canonical);
    fs::write(paths.target_dir.join("scout.md"), &canonical).unwrap();

    // Unbound legacy history (no directory key) must not authorize
    // ownership or removal for any directory, including the legacy path.
    let legacy_state = State {
        installed: BTreeMap::from([("scout.md".to_string(), canonical_hash.clone())]),
        pi_installed: BTreeMap::from([("reviewer.md".to_string(), "legacy-pi-hash".to_string())]),
        ..State::default()
    };
    let legacy_plan = plan_for(&paths, &legacy_state, &opencode_destination(&paths)).unwrap();
    let legacy_scout = legacy_plan
        .iter()
        .find(|item| item.filename == "scout.md")
        .unwrap();
    assert_eq!(legacy_scout.status, SyncStatus::UpToDate);
    assert!(
        legacy_scout.last_installed_hash.is_none(),
        "unbound legacy installed map must not be read as ownership"
    );

    fs::remove_file(paths.canonical_dir.join("scout.md")).unwrap();
    let legacy_remove_plan =
        plan_for(&paths, &legacy_state, &opencode_destination(&paths)).unwrap();
    assert_eq!(
        legacy_remove_plan
            .iter()
            .find(|item| item.filename == "scout.md")
            .unwrap()
            .status,
        SyncStatus::Unowned,
        "unbound legacy history must not authorize a Remove"
    );

    // Applying to a directory records only the bound per-directory map
    // and never mirrors or mutates the legacy fields.
    let legacy_before = legacy_state.clone();
    let custom_dir = dir.path().join("custom/agents");
    fs::create_dir_all(&custom_dir).unwrap();
    let custom = Destination::new("Custom", custom_dir.to_string_lossy());
    configure_destinations(&paths, std::slice::from_ref(&custom));
    let plan = plan_for(&paths, &legacy_state, &custom).unwrap();
    let (after, outcomes) = apply_safe(&paths, legacy_state, plan).unwrap();
    assert!(outcomes.iter().all(|outcome| outcome.ok));
    assert_eq!(after.installed, legacy_before.installed);
    assert_eq!(after.pi_installed, legacy_before.pi_installed);
    assert!(opencode_owned(&after, &paths).get("scout.md").is_none());

    // Applying to the historical legacy path must also record only
    // bound per-directory ownership and never mirror new hashes into
    // the legacy maps.
    let legacy_destination = opencode_destination(&paths);
    configure_destinations(&paths, std::slice::from_ref(&legacy_destination));
    let legacy_plan = plan_for(&paths, &after, &legacy_destination).unwrap();
    let (after, outcomes) = apply_safe(&paths, after, legacy_plan).unwrap();
    assert!(outcomes.iter().all(|outcome| outcome.ok));
    assert_eq!(after.installed, legacy_before.installed);
    assert_eq!(after.pi_installed, legacy_before.pi_installed);
    assert!(
        opencode_owned(&after, &paths).get("worker.md").is_some(),
        "new installs belong to the bound per-directory map"
    );

    // A state bound to one directory path must never authorize a
    // different directory after an XDG-style path change.
    let mut bound = State::default();
    let stray_bytes = b"unrelated";
    bound.record_owned(
        &paths,
        &paths.target_dir,
        "worker.md",
        &sha256_hex(stray_bytes),
    );
    let new_xdg_target = dir.path().join("new-xdg/opencode/agents");
    fs::create_dir_all(&new_xdg_target).unwrap();
    let mut changed_paths = paths.clone();
    changed_paths.target_dir = new_xdg_target.clone();
    let new_destination = opencode_destination(&changed_paths);
    configure_destinations(&changed_paths, std::slice::from_ref(&new_destination));
    fs::write(new_xdg_target.join("worker.md"), stray_bytes).unwrap();
    fs::remove_file(paths.canonical_dir.join("worker.md")).unwrap();
    let changed_plan = plan_for(&changed_paths, &bound, &new_destination).unwrap();
    let worker = changed_plan
        .iter()
        .find(|item| item.filename == "worker.md")
        .unwrap();
    assert!(
        worker.last_installed_hash.is_none(),
        "old directory ownership must not authorize a new XDG target"
    );
    assert_eq!(worker.status, SyncStatus::Unowned);

    // JSON written by older builds loads and preserves legacy fields.
    let legacy_json = serde_json::json!({
        "installed": {"scout.md": canonical_hash},
        "pi_installed": {"reviewer.md": "legacy-pi-hash"}
    });
    let loaded: State = serde_json::from_value(legacy_json).unwrap();
    assert!(loaded.installed.contains_key("scout.md"));
    assert!(loaded.pi_installed.contains_key("reviewer.md"));
}

#[test]
fn removed_or_redirected_cached_destination_cannot_plan_apply_or_force() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let first_dir = dir.path().join("custom-a/agents");
    let second_dir = dir.path().join("custom-b/agents");
    fs::create_dir_all(&first_dir).unwrap();
    fs::create_dir_all(&second_dir).unwrap();
    let cached = Destination::new("Custom", first_dir.to_string_lossy());
    configure_destinations(&paths, std::slice::from_ref(&cached));

    let plan = plan_for(&paths, &State::default(), &cached).unwrap();
    assert!(!plan.is_empty());

    // Unregister the cached destination.
    configure_destinations(&paths, &[]);
    let err = plan_for(&paths, &State::default(), &cached)
        .unwrap_err()
        .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
    let err = apply_safe(&paths, State::default(), plan.clone())
        .unwrap_err()
        .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
    let err = force_install(&paths, State::default(), &cached, "scout.md")
        .unwrap_err()
        .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
    assert_eq!(fs::read_dir(&first_dir).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&second_dir).unwrap().count(), 0);
    assert!(!paths.state_file.exists());

    // Redirect the same name to a different directory: the old cached
    // destination must stay rejected and the new directory untouched.
    configure_destinations(&paths, std::slice::from_ref(&cached));
    let plan = plan_for(&paths, &State::default(), &cached).unwrap();
    let redirected = Destination::new("Custom", second_dir.to_string_lossy());
    configure_destinations(&paths, std::slice::from_ref(&redirected));
    let err = plan_for(&paths, &State::default(), &cached)
        .unwrap_err()
        .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
    let err = apply_safe(&paths, State::default(), plan)
        .unwrap_err()
        .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
    let err = force_install(&paths, State::default(), &cached, "scout.md")
        .unwrap_err()
        .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
    assert_eq!(fs::read_dir(&first_dir).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&second_dir).unwrap().count(), 0);
    assert!(!paths.state_file.exists());
}

#[test]
fn controlled_apply_rechecks_destination_registration_before_each_row() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let custom_dir = dir.path().join("custom/agents");
    fs::create_dir_all(&custom_dir).unwrap();
    let destination = Destination::new("Custom", custom_dir.to_string_lossy());

    // Removed before the call: fail closed with no writes.
    configure_destinations(&paths, std::slice::from_ref(&destination));
    let plan = plan_for(&paths, &State::default(), &destination).unwrap();
    configure_destinations(&paths, &[]);
    let token = CancelToken::default();
    let (_captured, mut sink) = record_progress();
    let report = apply_safe_controlled(&paths, State::default(), plan, &token, &mut sink);
    assert_eq!(report.finish, Finish::Failed);
    let (state_after, outcomes) = report.partial;
    assert!(outcomes.is_empty());
    assert_eq!(state_after, State::default());
    assert!(report
        .error
        .as_deref()
        .is_some_and(|e| e.contains("not currently registered")));
    assert_eq!(fs::read_dir(&custom_dir).unwrap().count(), 0);
    assert!(!paths.state_file.exists());

    // Removed mid-run: the first row commits, the second is refused
    // before any mutation because the cached destination is no longer
    // registered.
    configure_destinations(&paths, std::slice::from_ref(&destination));
    let plan = plan_for(&paths, &State::default(), &destination).unwrap();
    assert!(plan.len() > 1);
    let first_filename = plan[0].filename.clone();
    let second_filename = plan[1].filename.clone();
    let mut seen_rows = 0usize;
    let mut removing_sink = |_p: Progress| {
        if _p.item.is_some() {
            seen_rows += 1;
            if seen_rows == 2 {
                configure_destinations(&paths, &[]);
            }
        }
    };
    let report = apply_safe_controlled(&paths, State::default(), plan, &token, &mut removing_sink);
    assert_eq!(report.finish, Finish::Failed);
    let (_state_after, outcomes) = report.partial;
    assert_eq!(outcomes.len(), 1);
    assert!(report
        .error
        .as_deref()
        .is_some_and(|e| e.contains("not currently registered")));
    assert!(custom_dir.join(&first_filename).is_file());
    assert!(!custom_dir.join(&second_filename).exists());
}

#[test]
fn ordinary_apply_rechecks_registration_mid_run_preserves_partial_outcomes_and_manifest() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let custom_dir = dir.path().join("custom/agents");
    fs::create_dir_all(&custom_dir).unwrap();
    let destination = Destination::new("Custom", custom_dir.to_string_lossy());
    configure_destinations(&paths, std::slice::from_ref(&destination));

    let mut initial_state = State::default();
    initial_state.record_owned(&paths, &custom_dir, "aaa-ghost.md", &"ghost".repeat(8));
    let plan = plan_for(&paths, &initial_state, &destination).unwrap();
    assert!(plan.len() >= 4);
    let ghost = plan[0].filename.clone();
    let installed = plan[1].filename.clone();
    let refused = plan[2].filename.clone();

    let mut calls = 0usize;
    let report = super::sync::apply_safe_report_observed(
        &paths,
        initial_state,
        plan,
        &mut |_item| {
            calls += 1;
            if calls == 3 {
                configure_destinations(&paths, &[]);
            }
        },
    )
    .unwrap();

    assert!(report.manifest_error.is_none());
    assert_eq!(report.outcomes.len(), 3);
    assert_eq!(report.outcomes[0].filename, ghost);
    assert_eq!(report.outcomes[0].action, "skipped");
    assert_eq!(report.outcomes[1].filename, installed);
    assert_eq!(report.outcomes[1].action, "installed");
    assert!(report.outcomes[1].ok);
    assert_eq!(report.outcomes[2].filename, refused);
    assert_eq!(report.outcomes[2].action, "error");
    assert!(!report.outcomes[2].ok);
    assert!(report.outcomes[2]
        .detail
        .contains("not currently registered"));

    let owned = report.state.installed_for_destination(&paths, &custom_dir);
    assert!(
        owned.contains_key(&ghost),
        "aborted apply must skip stale ownership cleanup"
    );
    assert!(owned.contains_key(&installed));
    assert!(!owned.contains_key(&refused));
    assert!(custom_dir.join(&installed).is_file());
    assert!(!custom_dir.join(&refused).exists());

    let persisted = State::load(&paths.state_file).unwrap();
    let persisted_owned = persisted.installed_for_destination(&paths, &custom_dir);
    assert!(persisted_owned.contains_key(&ghost));
    assert!(persisted_owned.contains_key(&installed));
    assert!(!persisted_owned.contains_key(&refused));
}

#[test]
fn owned_manifest_keys_cannot_escape_destination_and_valid_names_survive() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let custom_dir = dir.path().join("custom/agents");
    fs::create_dir_all(&custom_dir).unwrap();
    let destination = Destination::new("Custom", custom_dir.to_string_lossy());
    configure_destinations(&paths, std::slice::from_ref(&destination));

    let outside = dir.path().join("custom/escaped.md");
    let outside_bytes = b"must not be deleted\n";
    fs::write(&outside, outside_bytes).unwrap();
    let absolute_outside = dir.path().join("absolute-escaped.md");
    fs::write(&absolute_outside, b"absolute must not be touched\n").unwrap();

    let valid_name = "valid.agent-v1.md";
    let valid_bytes = b"valid target inside destination\n";
    fs::write(custom_dir.join(valid_name), valid_bytes).unwrap();

    let mut state = State::default();
    state.record_owned(&paths, &custom_dir, valid_name, &sha256_hex(valid_bytes));
    state.record_owned(
        &paths,
        &custom_dir,
        "../escaped.md",
        &sha256_hex(outside_bytes),
    );
    state.record_owned(
        &paths,
        &custom_dir,
        absolute_outside.to_string_lossy().as_ref(),
        &sha256_hex(b"absolute must not be touched\n"),
    );

    let plan = plan_for(&paths, &state, &destination).unwrap();
    assert!(
        !plan.iter().any(|item| item.filename == "../escaped.md"),
        "parent escape key must never enter the plan"
    );
    assert!(
        !plan
            .iter()
            .any(|item| item.filename == absolute_outside.to_string_lossy()),
        "absolute key must never enter the plan"
    );
    assert!(
        plan.iter().any(|item| item.filename == valid_name),
        "valid dotted/hyphenated owned filename must survive validation"
    );
    let valid_item = plan
        .iter()
        .find(|item| item.filename == valid_name)
        .unwrap();
    assert_eq!(valid_item.status, SyncStatus::Remove);

    let (state_after, _outcomes) = apply_safe(&paths, state, plan).unwrap();
    assert_eq!(
        fs::read(&outside).unwrap(),
        outside_bytes,
        "traversal owned key must not delete outside the bound destination"
    );
    assert!(outside.exists());
    assert!(absolute_outside.exists());
    assert!(
        !custom_dir.join(valid_name).exists(),
        "valid owned target inside destination must still be removed"
    );
    let owned = state_after.installed_for_destination(&paths, &custom_dir);
    assert!(!owned.contains_key("../escaped.md"));
    assert!(!owned.contains_key(absolute_outside.to_string_lossy().as_ref()));
    assert!(!owned.contains_key(valid_name));
}

#[test]
fn plan_for_agent_limits_plan_and_rejects_non_plain_names() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let state = State::default();
    let destination = opencode_destination(&paths);
    let scout = plan_for_agent(&paths, &state, &destination, "scout.md")
        .unwrap()
        .expect("scout is in the plan");
    assert_eq!(scout.filename, "scout.md");
    assert_eq!(scout.status, SyncStatus::NotInstalled);
    assert!(plan_for_agent(&paths, &state, &destination, "missing.md")
        .unwrap()
        .is_none());
    for bad in [
        "../scout.md",
        "sub/scout.md",
        "scout",
        "scout.txt",
        "",
        "..",
    ] {
        let err = plan_for_agent(&paths, &state, &destination, bad)
            .unwrap_err()
            .to_string();
        assert!(err.contains("plain .md file name"), "{bad}: {err}");
    }
}

#[test]
fn apply_safe_controlled_scoped_does_not_prune_foreign_ownership() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let destination = opencode_destination(&paths);
    let plan = plan_for(&paths, &State::default(), &destination).unwrap();
    let (mut state, _) = apply_safe(&paths, State::default(), plan).unwrap();
    state.record_owned(&paths, &paths.target_dir, "ghost.md", &"deadbeef".repeat(8));
    let scout = plan_for_agent(&paths, &state, &destination, "scout.md")
        .unwrap()
        .unwrap();
    let token = CancelToken::default();
    let (_captured, mut sink) = record_progress();
    let scope: std::collections::HashSet<String> =
        std::iter::once("scout.md".to_string()).collect();
    let report =
        apply_safe_controlled_scoped(&paths, state, vec![scout], &token, &mut sink, &scope);
    assert_eq!(report.finish, Finish::Completed);
    let (state_after, outcomes) = report.partial;
    assert_eq!(outcomes.len(), 1);
    assert_eq!(outcomes[0].action, "kept");
    assert!(
        state_after
            .installed_for_destination(&paths, &paths.target_dir)
            .contains_key("ghost.md"),
        "scoped apply must not prune foreign ownership"
    );
}

#[test]
fn apply_removals_controlled_deletes_only_confirmed_unchanged_rows() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let destination = opencode_destination(&paths);
    let plan = plan_for(&paths, &State::default(), &destination).unwrap();
    let (state, _) = apply_safe(&paths, State::default(), plan).unwrap();
    delete_canonical(&paths, "scout").unwrap();
    delete_canonical(&paths, "worker").unwrap();
    let plan = plan_for(&paths, &state, &destination).unwrap();
    let mk = |filename: &str| {
        let item = plan.iter().find(|item| item.filename == filename).unwrap();
        assert_eq!(item.status, SyncStatus::Remove);
        RemovalSelection {
            filename: item.filename.clone(),
            target_hash: item.target_hash.clone().unwrap(),
            owned_hash: item.last_installed_hash.clone().unwrap(),
        }
    };
    let scout = mk("scout.md");
    let worker = mk("worker.md");
    fs::write(
        paths.target_dir.join("worker.md"),
        b"changed after confirmation",
    )
    .unwrap();
    let token = CancelToken::default();
    let (_captured, mut sink) = record_progress();
    let report = apply_removals_controlled(
        &paths,
        state.clone(),
        &destination,
        vec![scout, worker],
        &token,
        &mut sink,
    );
    assert_eq!(report.finish, Finish::Completed);
    let (state_after, outcomes) = report.partial;
    let scout_outcome = outcomes
        .iter()
        .find(|outcome| outcome.filename == "scout.md")
        .unwrap();
    assert!(scout_outcome.ok);
    assert_eq!(scout_outcome.action, "removed");
    assert!(!paths.target_dir.join("scout.md").exists());
    let worker_outcome = outcomes
        .iter()
        .find(|outcome| outcome.filename == "worker.md")
        .unwrap();
    assert!(!worker_outcome.ok);
    assert_eq!(worker_outcome.action, "error");
    assert!(worker_outcome
        .detail
        .contains("no longer a removal candidate"));
    assert_eq!(
        fs::read(paths.target_dir.join("worker.md")).unwrap(),
        b"changed after confirmation"
    );
    let owned = state_after.installed_for_destination(&paths, &paths.target_dir);
    assert!(!owned.contains_key("scout.md"));
    assert!(owned.contains_key("worker.md"));
}

#[test]
fn apply_removals_controlled_rejects_empty_duplicate_manipulated_and_stale_selections() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let destination = opencode_destination(&paths);
    let plan = plan_for(&paths, &State::default(), &destination).unwrap();
    let (state, _) = apply_safe(&paths, State::default(), plan).unwrap();
    delete_canonical(&paths, "scout").unwrap();
    let plan = plan_for(&paths, &state, &destination).unwrap();
    let item = plan
        .iter()
        .find(|item| item.filename == "scout.md")
        .unwrap();
    let valid = RemovalSelection {
        filename: item.filename.clone(),
        target_hash: item.target_hash.clone().unwrap(),
        owned_hash: item.last_installed_hash.clone().unwrap(),
    };
    let token = CancelToken::default();
    let (_captured, mut sink) = record_progress();

    let cases: Vec<(Vec<RemovalSelection>, &str)> = vec![
        (Vec::new(), "no removals selected"),
        (
            vec![RemovalSelection {
                filename: "../scout.md".to_string(),
                ..valid.clone()
            }],
            "plain .md file name",
        ),
        (vec![valid.clone(), valid.clone()], "duplicate removal"),
        (
            vec![RemovalSelection {
                owned_hash: String::new(),
                ..valid.clone()
            }],
            "incomplete",
        ),
    ];
    for (selections, expected) in cases {
        let report = apply_removals_controlled(
            &paths,
            state.clone(),
            &destination,
            selections,
            &token,
            &mut sink,
        );
        assert_eq!(report.finish, Finish::Failed, "{expected}");
        assert!(
            report.error.as_deref().unwrap().contains(expected),
            "expected `{expected}`, got {:?}",
            report.error
        );
        assert!(paths.target_dir.join("scout.md").is_file());
    }

    let stale = RemovalSelection {
        target_hash: "0".repeat(64),
        ..valid.clone()
    };
    let report = apply_removals_controlled(
        &paths,
        state.clone(),
        &destination,
        vec![stale],
        &token,
        &mut sink,
    );
    assert_eq!(report.finish, Finish::Completed);
    let (_, outcomes) = report.partial;
    assert_eq!(outcomes.len(), 1);
    assert!(!outcomes[0].ok);
    assert!(outcomes[0].detail.contains("changed since confirmation"));
    assert!(paths.target_dir.join("scout.md").is_file());
    assert!(state
        .installed_for_destination(&paths, &paths.target_dir)
        .contains_key("scout.md"));

    let unregistered =
        Destination::new("Elsewhere", paths.target_dir.to_string_lossy().into_owned());
    let report =
        apply_removals_controlled(&paths, state, &unregistered, vec![valid], &token, &mut sink);
    assert_eq!(report.finish, Finish::Failed);
    assert!(report
        .error
        .as_deref()
        .unwrap()
        .contains("not currently registered"));
    assert!(paths.target_dir.join("scout.md").is_file());
}

#[test]
fn compare_for_destination_returns_readable_rendered_diff_without_other_files() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let destination = opencode_destination(&paths);
    let plan = plan_for(&paths, &State::default(), &destination).unwrap();
    let (state, _) = apply_safe(&paths, State::default(), plan).unwrap();
    let target = paths.target_dir.join("scout.md");
    let mut mutated = fs::read_to_string(&target).unwrap();
    mutated.push_str("\nexternal line\n");
    fs::write(&target, &mutated).unwrap();
    fs::write(paths.target_dir.join("secret.md"), b"TOP SECRET OTHER FILE").unwrap();

    let comparison = compare_for_destination(&paths, &state, &destination, "scout.md").unwrap();
    assert_eq!(comparison.filename, "scout.md");
    assert_eq!(comparison.status, SyncStatus::Conflict);
    let canonical = fs::read_to_string(paths.canonical_dir.join("scout.md")).unwrap();
    assert_eq!(comparison.source_text.as_deref(), Some(canonical.as_str()));
    assert_eq!(comparison.target_text.as_deref(), Some(mutated.as_str()));
    assert_eq!(
        comparison.source_hash.as_deref(),
        Some(sha256_hex(canonical.as_bytes()).as_str())
    );
    assert!(comparison.diff.contains("--- source (rendered)"));
    assert!(comparison.diff.contains("+ external line"));
    assert!(!comparison.diff.contains("TOP SECRET OTHER FILE"));
    assert_eq!(
        comparison
            .source_text
            .as_deref()
            .unwrap()
            .contains("TOP SECRET"),
        false
    );

    for bad in ["../scout.md", "sub/scout.md", "scout", "scout.txt"] {
        let err = compare_for_destination(&paths, &state, &destination, bad)
            .unwrap_err()
            .to_string();
        assert!(err.contains("plain .md file name"), "{bad}: {err}");
    }
    let err = compare_for_destination(&paths, &state, &destination, "missing.md")
        .unwrap_err()
        .to_string();
    assert!(err.contains("not in the current sync plan"), "{err}");
    let unregistered =
        Destination::new("Elsewhere", paths.target_dir.to_string_lossy().into_owned());
    let err = compare_for_destination(&paths, &state, &unregistered, "scout.md")
        .unwrap_err()
        .to_string();
    assert!(err.contains("not currently registered"), "{err}");
}

#[cfg(unix)]
#[test]
fn ensure_destination_registered_rejects_symlink_alias_after_reassignment() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let checkout = dir.path().join("checkout");
    fs::create_dir_all(checkout.join("agents")).unwrap();
    let real_parent = dir.path().join("real-parent");
    fs::create_dir_all(real_parent.join("team")).unwrap();
    let link_parent = dir.path().join("link-parent");
    std::os::unix::fs::symlink(&real_parent, &link_parent).unwrap();
    let bound_path = real_parent.join("team");
    let alias_path = link_parent.join("team");
    let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
    settings.destinations = vec![Destination::new(
        "Team",
        bound_path.to_string_lossy().into_owned(),
    )];
    save_settings(&paths.settings_file, &settings).unwrap();
    let paths = paths.with_settings(&settings).unwrap();

    ensure_destination_registered(
        &paths,
        &Destination::new("Team", bound_path.to_string_lossy().to_string()),
    )
    .unwrap();
    let err = ensure_destination_registered(
        &paths,
        &Destination::new("Team", alias_path.to_string_lossy().to_string()),
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
}

#[cfg(unix)]
#[test]
fn ensure_destination_registered_requires_exact_persisted_trailing_slash() {
    let dir = TempDir::new().unwrap();
    let paths = setup_paths(&dir);
    let checkout = dir.path().join("checkout");
    fs::create_dir_all(checkout.join("agents")).unwrap();
    let target = dir.path().join("team");
    fs::create_dir_all(&target).unwrap();
    let raw_with_slash = format!("{}/", target.to_string_lossy());
    let mut settings = Settings::new(checkout.to_string_lossy().into_owned());
    settings.destinations = vec![Destination::new("Team", raw_with_slash.clone())];
    save_settings(&paths.settings_file, &settings).unwrap();
    let paths = paths.with_settings(&settings).unwrap();

    ensure_destination_registered(&paths, &Destination::new("Team", raw_with_slash)).unwrap();
    let err = ensure_destination_registered(
        &paths,
        &Destination::new("Team", target.to_string_lossy().into_owned()),
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("not currently registered"), "got: {err}");
}

#[test]
fn legacy_active_profile_with_distinct_or_invalid_profile_syncs_canonical_base_and_preserves_profiles() {
    let dir = TempDir::new().unwrap();
    let (paths, checkout) = setup_paths_with_checkout(&dir);
    let first_dir = dir.path().join("dest-distinct/agents");
    let second_dir = dir.path().join("dest-invalid/agents");
    fs::create_dir_all(&first_dir).unwrap();
    fs::create_dir_all(&second_dir).unwrap();
    let first = Destination::new("Distinct", first_dir.to_string_lossy());
    let second = Destination::new("Invalid", second_dir.to_string_lossy());
    configure_destinations(&paths, &[first.clone(), second.clone()]);

    let profiles_dir = checkout.join("profiles");
    fs::create_dir_all(&profiles_dir).unwrap();
    let distinct_profile = profiles_dir.join("fast.json");
    fs::write(
        &distinct_profile,
        br#"{"name":"Fast","description":"backup","agents":{"worker":{"model":"openai/override#low"}}}"#,
    )
    .unwrap();
    let invalid_profile = profiles_dir.join("broken.json");
    fs::write(&invalid_profile, b"{not-json").unwrap();
    let distinct_before = fs::read(&distinct_profile).unwrap();
    let invalid_before = fs::read(&invalid_profile).unwrap();

    let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
    settings.legacy_active_profile = Some(serde_json::json!("fast"));
    save_settings(&paths.settings_file, &settings).unwrap();
    let canonical = fs::read(paths.canonical_dir.join("worker.md")).unwrap();

    let plan = plan_for(&paths, &State::default(), &first).unwrap();
    let (state, outcomes) = apply_safe(&paths, State::default(), plan).unwrap();
    assert!(outcomes.iter().all(|outcome| outcome.ok), "{outcomes:?}");
    assert_eq!(fs::read(first_dir.join("worker.md")).unwrap(), canonical);
    assert!(!fs::read_to_string(first_dir.join("worker.md"))
        .unwrap()
        .contains("openai/override"));
    assert_eq!(fs::read(&distinct_profile).unwrap(), distinct_before);

    let mut settings = load_settings(&paths.settings_file).unwrap().unwrap();
    settings.legacy_active_profile = Some(serde_json::json!("broken"));
    save_settings(&paths.settings_file, &settings).unwrap();
    let plan = plan_for(&paths, &state, &second).unwrap();
    let (state, outcomes) = apply_safe(&paths, state, plan).unwrap();
    assert!(outcomes.iter().all(|outcome| outcome.ok), "{outcomes:?}");
    assert_eq!(fs::read(second_dir.join("worker.md")).unwrap(), canonical);
    assert_eq!(fs::read(&invalid_profile).unwrap(), invalid_before);
    assert_eq!(
        load_settings(&paths.settings_file)
            .unwrap()
            .unwrap()
            .legacy_active_profile
            .as_ref(),
        Some(&serde_json::json!("broken"))
    );
    assert_eq!(fs::read(&distinct_profile).unwrap(), distinct_before);
    let _ = state;
}

#[test]
fn compare_for_destination_reports_line_ending_or_final_newline_differences() {
    let dir = TempDir::new().unwrap();
    let (paths, _checkout) = setup_paths_with_checkout(&dir);
    let destination = opencode_destination(&paths);
    let canonical = fs::read_to_string(paths.canonical_dir.join("scout.md")).unwrap();
    assert!(canonical.ends_with('\n'));

    for mutated in [
        canonical.replace('\n', "\r\n"),
        canonical.trim_end_matches('\n').to_string(),
    ] {
        fs::write(paths.target_dir.join("scout.md"), &mutated).unwrap();
        let comparison =
            compare_for_destination(&paths, &State::default(), &destination, "scout.md").unwrap();
        assert_eq!(comparison.source_text.as_deref(), Some(canonical.as_str()));
        assert_eq!(comparison.target_text.as_deref(), Some(mutated.as_str()));
        assert_ne!(comparison.source_hash, comparison.target_hash);
        assert_ne!(comparison.status, SyncStatus::UpToDate);
        assert!(
            !comparison.diff.contains("no changes"),
            "line-ending-only difference must not report no changes: {}",
            comparison.diff
        );
        assert!(
            comparison
                .diff
                .contains("line endings or final newline differ"),
            "{}",
            comparison.diff
        );
    }

    fs::write(paths.target_dir.join("scout.md"), &canonical).unwrap();
    let comparison =
        compare_for_destination(&paths, &State::default(), &destination, "scout.md").unwrap();
    assert!(comparison.diff.contains("(no changes)"));
}
