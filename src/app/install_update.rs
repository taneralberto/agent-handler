//! Install/Update screen: render / open / refresh / handle key / safe-install
//! and force-overwrite.
//!
//! Two-phase UI driven by `Screen::InstallUpdate.destination`:
//! - `destination = None`: the configured destinations + Skills selector
//!   is on screen. `Enter` on a destination plans it via `plan_for` and
//!   switches to the list view. `Enter` on Skills routes to the separate
//!   `Screen::Skills` list (different safety contract, no force-overwrite
//!   path). `Esc` returns to the main menu.
//! - `destination = Some(d)`: the per-file list for that destination is
//!   on screen. `i` / `o` / `r` all operate on `d` only — they call
//!   `plan_for` and `apply_safe` scoped to that destination and cannot
//!   reach another destination's files or ownership map.
//!
//! The screen is driven by `crate::store::plan_for`, which returns the
//! per-file `SyncItem` rows for one destination. `force_overwrite` accepts
//! a `Destination` and asserts it matches the current screen destination
//! before touching disk, so a force-install cannot cross destinations.
//! Every method on `App` declared here is `pub(super)` so the parent `app`
//! module (and its test submodule) can call them while keeping the
//! visibility footprint minimal. `Screen::InstallUpdate` stays in the
//! parent so the global key dispatch and the contextual footer can match
//! on its variants.

use super::{panel, render_popup, selected_style, truncate, App, Screen, DANGER, SUCCESS};
use crate::store::{
    force_install, load_canonical, load_destinations, plan_for, ApplyOutcome, Destination, State,
    SyncItem, SyncStatus,
};
use crate::workflows::plan_then_apply_agents_safe;
use crossterm::event::{KeyCode, KeyEvent};
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Style, Stylize};
use ratatui::text::Line;
use ratatui::widgets::{List, ListItem, ListState, Paragraph};
use ratatui::Frame;

/// Selector detail line for a registered destination.
fn destination_detail(destination: &Destination) -> String {
    format!("Sync agents into {}", destination.path)
}

const SKILLS_DETAIL: &str =
    "Sync configured-checkout `skills/` into the OpenCode global skills directory";

impl App {
    #[allow(clippy::too_many_arguments)]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn render_install_update(
        &self,
        frame: &mut Frame,
        area: Rect,
        items: &[SyncItem],
        selected: usize,
        last_outcomes: &[ApplyOutcome],
        status: Option<&str>,
        confirm_overwrite: Option<&(Destination, String)>,
        destination: Option<&Destination>,
        destinations: &[Destination],
    ) {
        // The confirm-overwrite popup is the highest-priority overlay:
        // it always wins over the selector, the list, and any transient
        // status message. Esc on an armed popup must cancel the popup,
        // not the list navigation underneath.
        if let Some((overwrite_target, filename)) = confirm_overwrite {
            let body = format!(
                "Overwrite `{}` on `{}` with current canonical? Press Y to confirm, N/Esc to cancel.",
                filename,
                overwrite_target.label()
            );
            render_popup(frame, area, "Overwrite?", &body);
            return;
        }
        match destination {
            None => self.render_install_update_selector(frame, area, selected, destinations),
            Some(destination) => {
                self.render_install_update_list(
                    frame,
                    area,
                    items,
                    selected,
                    last_outcomes,
                    status,
                    destination,
                );
            }
        }
    }

    fn render_install_update_selector(
        &self,
        frame: &mut Frame,
        area: Rect,
        selected: usize,
        destinations: &[Destination],
    ) {
        let (guidance_area, list_area) = if destinations.is_empty() {
            let chunks = Layout::default()
                .direction(Direction::Vertical)
                .constraints([Constraint::Length(3), Constraint::Min(1)])
                .split(area);
            (Some(chunks[0]), chunks[1])
        } else {
            (None, area)
        };
        if let Some(guidance_area) = guidance_area {
            frame.render_widget(
                Paragraph::new("No destinations configured. Add a name and absolute directory in Settings to sync agents.")
                    .block(panel("Install / Update — pick destination")),
                guidance_area,
            );
        }
        let mut rows: Vec<ListItem> = destinations
            .iter()
            .map(|destination| {
                ListItem::new(vec![
                    Line::from(destination.name.clone()),
                    Line::from(destination_detail(destination)),
                ])
            })
            .collect();
        rows.push(ListItem::new(vec![
            Line::from("Skills"),
            Line::from(SKILLS_DETAIL),
        ]));
        let title = if guidance_area.is_some() {
            "Skills"
        } else {
            "Install / Update — pick destination"
        };
        let list = List::new(rows)
            .block(panel(title))
            .highlight_style(selected_style())
            .highlight_symbol("▌ ");
        let mut state = ListState::default();
        let selectable = destinations.len().saturating_add(1);
        state.select(Some(selected.min(selectable.saturating_sub(1))));
        frame.render_stateful_widget(list, list_area, &mut state);
    }

    #[allow(clippy::too_many_arguments)]
    fn render_install_update_list(
        &self,
        frame: &mut Frame,
        area: Rect,
        items: &[SyncItem],
        selected: usize,
        last_outcomes: &[ApplyOutcome],
        status: Option<&str>,
        destination: &Destination,
    ) {
        let outcome_height = if last_outcomes.is_empty() { 0 } else { 8 };
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(5), Constraint::Length(outcome_height)])
            .split(area);
        let header = format!("{:<22} {:<20} {}", "file", "status", "reason");
        let mut list_items: Vec<ListItem> = Vec::new();
        list_items.push(ListItem::new(Line::from(header.bold())));
        for (idx, item) in items.iter().enumerate() {
            let line = Line::from(format!(
                "{:<22} {:<20} {}",
                truncate(&item.filename, 22),
                item.status.label(),
                truncate(&item.reason(), 50),
            ));
            let style = if idx == selected {
                selected_style()
            } else if matches!(item.status, SyncStatus::Conflict) {
                Style::default().fg(DANGER)
            } else if item.status.is_safe_action() {
                Style::default().fg(SUCCESS)
            } else {
                Style::default()
            };
            list_items.push(ListItem::new(line).style(style));
        }
        let title = format!("Install / Update — {}", destination.label());
        let list = List::new(list_items).block(panel(&title));
        frame.render_widget(list, chunks[0]);

        if !last_outcomes.is_empty() {
            let mut lines: Vec<Line> = Vec::new();
            for outcome in last_outcomes {
                let line = format!(
                    "{}: {} ({})",
                    outcome.filename, outcome.action, outcome.detail
                );
                let style = if outcome.ok {
                    Style::default()
                } else {
                    Style::default().fg(DANGER)
                };
                lines.push(Line::from(line).style(style));
            }
            let block = panel("Last action");
            frame.render_widget(Paragraph::new(lines).block(block), chunks[1]);
        }
        if let Some(text) = status {
            render_popup(frame, area, "Notice", text);
        }
    }

    pub(super) fn open_install_update(&mut self) {
        // Land on the harness selector with no items loaded. Items are
        // computed only after the user picks a target so we never touch
        // a directory we don't need to read this session.
        let destinations = match load_destinations(&self.paths) {
            Ok(destinations) => destinations,
            Err(e) => {
                self.status_bar = Some(format!("error: {}", e));
                Vec::new()
            }
        };
        self.status_bar = None;
        self.screen = Screen::InstallUpdate {
            items: Vec::new(),
            selected: 0,
            last_outcomes: Vec::new(),
            status: None,
            confirm_overwrite: None,
            destination: None,
            destinations,
        };
    }

    /// Re-plan the current target and update the on-screen items.
    /// `target` is the only harness that gets read or written by this
    /// call; the other harness's directory, manifest entries, and
    /// on-disk files are never touched.
    pub(super) fn refresh_install_update(&mut self) {
        let state = match State::load(&self.paths.state_file) {
            Ok(s) => s,
            Err(e) => {
                self.status_bar = Some(format!("error: {}", e));
                return;
            }
        };
        self.state = state;
        let destination = match &self.screen {
            Screen::InstallUpdate {
                destination: Some(destination),
                ..
            } => destination.clone(),
            // Refresh only makes sense once a destination is picked;
            // ignore stray refreshes that arrive while the selector is
            // on screen. The selector has its own navigation keys.
            _ => return,
        };
        match plan_for(&self.paths, &self.state, &destination) {
            Ok(items) => {
                let len = items.len();
                let (selected, outcomes, destinations) = if let Screen::InstallUpdate {
                    selected,
                    last_outcomes,
                    destinations,
                    ..
                } = &self.screen
                {
                    (*selected, last_outcomes.clone(), destinations.clone())
                } else {
                    (0, Vec::new(), Vec::new())
                };
                self.status_bar = None;
                self.screen = Screen::InstallUpdate {
                    items,
                    selected: if len == 0 { 0 } else { selected.min(len - 1) },
                    last_outcomes: outcomes,
                    status: None,
                    confirm_overwrite: None,
                    destination: Some(destination),
                    destinations,
                };
            }
            Err(e) => self.status_bar = Some(format!("error: {}", e)),
        }
    }

    pub(super) fn handle_install_update_key(&mut self, key: KeyEvent) {
        enum Op {
            ConfirmForce(Destination, String),
            CancelConfirm,
            Refresh,
            Install,
            BeginForce(SyncItem),
            MoveSelection(i32),
            MoveSelector(i32),
            PickDestination(Destination),
            PickSkills,
            PopToSelector,
            PopToMain,
            MarkNonConflict(String),
        }
        let op: Op;
        if let Screen::InstallUpdate {
            items,
            selected,
            confirm_overwrite,
            destination,
            destinations,
            ..
        } = &mut self.screen
        {
            if confirm_overwrite.is_some() {
                match key.code {
                    KeyCode::Char('y') | KeyCode::Char('Y') => {
                        let (t, filename) = confirm_overwrite.take().unwrap();
                        op = Op::ConfirmForce(t, filename);
                    }
                    KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => {
                        *confirm_overwrite = None;
                        op = Op::CancelConfirm;
                    }
                    _ => return,
                }
            } else if destination.is_none() {
                op = match key.code {
                    KeyCode::Esc => Op::PopToMain,
                    KeyCode::Up | KeyCode::Char('k') => Op::MoveSelector(-1),
                    KeyCode::Down | KeyCode::Char('j') => Op::MoveSelector(1),
                    KeyCode::Enter => {
                        if let Some(picked) = destinations.get(*selected) {
                            Op::PickDestination(picked.clone())
                        } else {
                            Op::PickSkills
                        }
                    }
                    _ => return,
                };
            } else {
                op = match key.code {
                    KeyCode::Esc => Op::PopToSelector,
                    KeyCode::Up | KeyCode::Char('k') => Op::MoveSelection(-1),
                    KeyCode::Down | KeyCode::Char('j') => Op::MoveSelection(1),
                    KeyCode::Char('r') => Op::Refresh,
                    KeyCode::Char('i') => Op::Install,
                    KeyCode::Char('o') => {
                        if let Some(item) = items.get(*selected) {
                            if matches!(item.status, SyncStatus::Conflict) {
                                Op::BeginForce(item.clone())
                            } else {
                                Op::MarkNonConflict(item.filename.clone())
                            }
                        } else {
                            return;
                        }
                    }
                    _ => return,
                };
            }
        } else {
            return;
        }
        match op {
            Op::ConfirmForce(target, filename) => self.force_overwrite(target, &filename),
            Op::CancelConfirm => self.status_bar = Some("overwrite cancelled".to_string()),
            Op::Refresh => self.refresh_install_update(),
            Op::Install => self.apply_safe_install(),
            Op::BeginForce(item) => {
                if let Screen::InstallUpdate {
                    confirm_overwrite, ..
                } = &mut self.screen
                {
                    *confirm_overwrite = Some((item.destination.clone(), item.filename.clone()));
                }
            }
            Op::MoveSelection(delta) => {
                if let Screen::InstallUpdate {
                    items, selected, ..
                } = &mut self.screen
                {
                    if items.is_empty() {
                        return;
                    }
                    if delta < 0 {
                        *selected = selected.saturating_sub(1);
                    } else if *selected + 1 < items.len() {
                        *selected += 1;
                    }
                }
            }
            Op::MoveSelector(delta) => {
                if let Screen::InstallUpdate {
                    selected,
                    destinations,
                    ..
                } = &mut self.screen
                {
                    if delta < 0 {
                        *selected = selected.saturating_sub(1);
                    } else if *selected + 1 < destinations.len() + 1 {
                        *selected += 1;
                    }
                }
            }
            Op::PickDestination(destination) => {
                let destinations = match &self.screen {
                    Screen::InstallUpdate { destinations, .. } => destinations.clone(),
                    _ => Vec::new(),
                };
                self.screen = Screen::InstallUpdate {
                    items: Vec::new(),
                    selected: 0,
                    last_outcomes: Vec::new(),
                    status: None,
                    confirm_overwrite: None,
                    destination: Some(destination),
                    destinations,
                };
                self.refresh_install_update();
            }
            Op::PickSkills => {
                // Skills uses a separate `Screen::Skills` because its
                // safety contract (whole-tree hash, no force-overwrite)
                // is not the agent sync contract.
                self.open_skills();
            }
            Op::PopToSelector => {
                // Drop the target binding so the next Enter on the
                // selector picks again. Items, last_outcomes, and the
                // selection are cleared because the user explicitly
                // backed out of the list.
                let destinations = match &self.screen {
                    Screen::InstallUpdate { destinations, .. } => destinations.clone(),
                    _ => Vec::new(),
                };
                self.screen = Screen::InstallUpdate {
                    items: Vec::new(),
                    selected: 0,
                    last_outcomes: Vec::new(),
                    status: None,
                    confirm_overwrite: None,
                    destination: None,
                    destinations,
                };
                self.status_bar = None;
            }
            Op::PopToMain => {
                self.screen = Screen::Main { selected: 0 };
                self.status_bar = None;
            }
            Op::MarkNonConflict(name) => {
                // Match `CancelConfirm`: surface the notice through
                // the status bar only. Writing the screen popup too
                // makes the message stick across j/k navigation —
                // there's no code path that clears it on Move, and the
                // next action's popup would silently overwrite it
                // anyway. Status bar carries the message once and is
                // naturally replaced by the next key.
                self.status_bar = Some(format!("`{}` is not a conflict", name));
            }
        }
    }

    /// Apply all safe actions for the bound target only. The plan is
    /// computed via `workflows::plan_then_apply_agents_safe`, which
    /// owns `load_canonical → plan_for → empty-plan no-op →
    /// apply_safe` end-to-end on the bound path. The TUI keeps its
    /// `State::load` + `self.state` assignment, the bound-target
    /// guard, and the post-apply `last_outcomes` / `status` /
    /// refresh wiring; the bound-target guard runs first in the
    /// TUI and, only if a target is bound, the workflow then runs
    /// its `load_canonical → plan_for → …` sequence. The other
    /// harness's files and ownership entries are guaranteed not to
    /// appear in the plan; `apply_safe`'s cleanup pass is scoped to
    /// the targets present in the items, which is exactly the bound
    /// target here — the other harness's ownership map is left
    /// untouched even if it contains stale entries.
    ///
    /// On the no-target path the TUI runs `load_canonical` once
    /// on its own to preserve the original inline ordering
    /// (source-load fail-closed surfaces before "pick a harness
    /// first"), then reports the bound-target message.
    pub(super) fn apply_safe_install(&mut self) {
        let state = match State::load(&self.paths.state_file) {
            Ok(s) => s,
            Err(e) => {
                self.status_bar = Some(format!("error: {}", e));
                return;
            }
        };
        self.state = state;
        // Resolve the bound target. The dispatcher routes
        // `Op::Install` here only from `Screen::InstallUpdate`
        // with `target.is_some()`, so the `else` arm is
        // unreachable from the live UI; we fall back to
        // `pick a harness first` rather than panicking so a
        // future caller that forgets the screen guard still
        // degrades to the same status the inline version
        // produced.
        let destination = if let Screen::InstallUpdate {
            destination: Some(d),
            ..
        } = &self.screen
        {
            d.clone()
        } else {
            // No harness bound: run `load_canonical` once to
            // preserve the original ordering (source-load
            // fail-closed surfaces before the target guard),
            // then map to the bound-target message. This is
            // the only branch where the TUI calls
            // `load_canonical` directly — the workflow is the
            // single owner on the normal path.
            if let Err(e) = load_canonical(&self.paths) {
                self.status_bar = Some(format!("error: {}", e));
                return;
            }
            self.status_bar = Some("pick a harness first".to_string());
            return;
        };
        match plan_then_apply_agents_safe(&self.paths, self.state.clone(), &destination) {
            Ok(None) => {
                // Empty plan is the safe no-op path: the workflow
                // did not call `apply_safe` (which would still walk
                // cleanup, even though no destinations would qualify),
                // and the TUI surfaces a clear message to the user.
                self.status_bar = Some(format!("nothing to install for {}", destination.label()));
            }
            Ok(Some((state, outcomes))) => {
                self.state = state;
                let succeeded: usize = outcomes.iter().filter(|o| o.ok).count();
                let failed: usize = outcomes.iter().filter(|o| !o.ok).count();
                if let Screen::InstallUpdate {
                    last_outcomes,
                    status,
                    ..
                } = &mut self.screen
                {
                    *last_outcomes = outcomes;
                    *status = Some(format!(
                        "safe install {}: {} ok, {} failed",
                        destination.label(),
                        succeeded,
                        failed
                    ));
                }
                self.status_bar = Some(format!(
                    "safe install {}: {} ok, {} failed",
                    destination.label(),
                    succeeded,
                    failed
                ));
                self.refresh_install_update();
            }
            Err(e) => self.status_bar = Some(format!("error: {}", e)),
        }
    }

    /// Force-overwrite a single conflict. `target` must equal the bound
    /// target; the assertion is the cross-harness guard the Install/Update
    /// session relies on, so a stale UI call (e.g. from a queued key event
    /// after the user backed out to the selector) cannot accidentally
    /// write the other harness.
    pub(super) fn force_overwrite(&mut self, destination: Destination, filename: &str) {
        let current = match &self.screen {
            Screen::InstallUpdate {
                destination: Some(current),
                ..
            } => current.clone(),
            _ => {
                self.status_bar = Some("overwrite refused: no destination is selected".to_string());
                return;
            }
        };
        if current != destination {
            self.status_bar = Some(format!(
                "overwrite refused: bound to {}, cannot overwrite {}",
                current.label(),
                destination.label()
            ));
            return;
        }
        let state = match State::load(&self.paths.state_file) {
            Ok(s) => s,
            Err(e) => {
                self.status_bar = Some(format!("error: {}", e));
                return;
            }
        };
        self.state = state;
        match force_install(&self.paths, self.state.clone(), &destination, filename) {
            Ok((state, outcome)) => {
                self.state = state;
                if let Screen::InstallUpdate {
                    last_outcomes,
                    status,
                    ..
                } = &mut self.screen
                {
                    last_outcomes.push(outcome.clone());
                    *status = Some(format!("{}: {}", outcome.filename, outcome.action));
                }
                self.status_bar = Some(format!(
                    "force installed {} `{}`",
                    destination.label(),
                    filename
                ));
                self.refresh_install_update();
            }
            Err(e) => self.status_bar = Some(format!("error: {}", e)),
        }
    }
}
