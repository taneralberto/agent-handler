//! Settings screen: configure the canonical checkout path and the
//! machine-local list of named agent destinations.
//!
//! The settings file lives at `$HOME/.agenthd/settings.json`; the
//! runtime reads it on every launch and re-points `Paths.canonical_dir`
//! at `<checkout>/agents`. Destinations are registered/unregistered as
//! metadata only: removing one never deletes files or ownership history.
//!
//! Key conventions:
//! - `↑/↓`: move the validation / status list (read-only rows that
//!   describe the current effective path).
//! - `Esc`: cancel the current step.
//!   - When the inline editor is open: cancel the edit, restoring the
//!     buffer to the on-disk / pre-edit value so a stray Esc does
//!     not destroy a typed path.
//!   - When the inline editor is closed: return to the main menu.
//!     First-run is gated, so `Esc` is a no-op there — the user must
//!     pick a checkout before any other screen is reachable.
//! - `Enter`: open the inline path editor from the summary; on the
//!   editor, validate + apply (and write `settings.json`).
//!
//! On the path editor:
//!   - printable characters append
//!   - `Backspace` deletes
//!   - `Ctrl+U` clears the buffer in one keystroke
//!   - `Enter` validates + applies (and writes `settings.json`)
//!   - `Esc` cancels the edit

use super::{panel, selected_style, App, Screen, DANGER};
use crate::store::{
    find_checkout_root_from, load_destinations, register_destination, unregister_destination,
    Destination,
};
use crate::workflows::{self, CheckoutStatus};
use anyhow::Result;
use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style, Stylize};
use ratatui::text::Line;
use ratatui::widgets::{List, ListItem, ListState, Paragraph, Wrap};
use ratatui::Frame;
use std::path::PathBuf;

/// Editor state for the inline checkout-path input.
#[derive(Debug, Clone)]
pub(super) struct PathInputState {
    pub(super) buffer: String,
    /// Snapshot of the buffer as it was when the editor was opened
    /// (or the screen was opened, when editing started immediately).
    /// `Esc` restores the buffer to this value so the user does not
    /// lose a typed path on a stray cancel.
    pub(super) initial: String,
    pub(super) error: Option<String>,
}

/// Which field of the add-destination form is active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DestinationEditField {
    Name,
    Path,
}

/// Full screen state.
#[derive(Debug)]
pub(super) struct SettingsState {
    /// `true` when the screen gates the rest of the app on first run;
    /// `Esc` / `q` are no-ops in that case so the user must pick.
    pub(super) gated: bool,
    pub(super) path_input: PathInputState,
    /// `true` while the user is editing the inline path buffer.
    pub(super) path_editing: bool,
    /// Last success / failure message from the most recent apply.
    pub(super) status: Option<String>,
    /// Banner shown above the editor when the screen was opened to
    /// recover from a stale persisted checkout. The banner makes the
    /// failure visible; the user must type a new path (or `Esc` /
    /// `--repo` may repair) rather than have the runtime silently
    /// fall back. `None` for the first-run / menu entries.
    pub(super) recovery_error: Option<String>,
    /// Persisted named destinations loaded from settings.
    pub(super) destinations: Vec<Destination>,
    pub(super) destination_selected: usize,
    /// Active add-destination form, if any.
    pub(super) destination_editing: Option<DestinationEditField>,
    pub(super) destination_name_buffer: String,
    pub(super) destination_path_buffer: String,
    pub(super) destination_error: Option<String>,
}

impl SettingsState {
    fn new(
        gated: bool,
        initial: Option<PathBuf>,
        initial_raw_invalid: Option<PathBuf>,
        recovery_error: Option<String>,
    ) -> Self {
        // Three buffer sources, in priority order:
        //   1. `initial_raw_invalid`: the persisted path that
        //      failed validation. We surface it as the editor
        //      buffer so the user can edit in place rather than
        //      retype the (now-broken) path from memory. The
        //      accompanying banner carries the validation error.
        //   2. `initial`: either a valid persisted path or, on the
        //      first run, a cwd-ancestor hint. The hint is a
        //      suggestion only — the user must still press Enter
        //      to apply and validate it.
        //   3. Empty buffer when nothing is available; the user
        //      must type one.
        let buffer = initial_raw_invalid
            .as_ref()
            .or(initial.as_ref())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        // The `initial` snapshot is what `Esc` restores the buffer
        // to. For the invalid-stored-path case the snapshot is the
        // raw invalid text (matching the buffer) so a stray Esc
        // does not destroy the user's chance to edit-in-place.
        let initial_snapshot = buffer.clone();
        // Drop into path-edit mode automatically when the user
        // must act: first run (gated, no valid persisted path),
        // or recovering from a stale persisted checkout. A
        // valid persisted path opened from the menu keeps the
        // screen in the summary view so the user can Esc back
        // out (and only Enter drops into the editor).
        //
        // On the first run, even when `find_checkout_root_from`
        // produced a cwd-ancestor hint, the editor opens so the
        // user actively confirms or replaces the suggestion. The
        // hint is buffer text only; it is NOT auto-applied.
        let path_editing = initial.is_none() || recovery_error.is_some() || gated;
        // `recovery_error` is the single source of truth for the
        // stale-checkout banner: the constructor must NOT mirror it
        // into `path_input.error`. Doing so would cause the renderer
        // to emit the same banner twice (once as the recovery banner,
        // once as a validation error). `path_input.error` is reserved
        // for messages that arrive AFTER the screen opens — i.e. a
        // validation error from a subsequent `apply_settings_path_input`.
        Self {
            gated,
            path_input: PathInputState {
                initial: initial_snapshot,
                buffer,
                error: None,
            },
            path_editing,
            status: None,
            recovery_error,
            destinations: Vec::new(),
            destination_selected: 0,
            destination_editing: None,
            destination_name_buffer: String::new(),
            destination_path_buffer: String::new(),
            destination_error: None,
        }
    }

    pub(super) fn is_destination_editing(&self) -> bool {
        self.destination_editing.is_some()
    }

    /// `true` while the inline path editor is active. The parent
    /// reads this to swap the footer into the editor-specific keymap.
    pub(super) fn is_path_editing(&self) -> bool {
        self.path_editing
    }
}

impl App {
    /// Open the Settings screen. Called either on the first run
    /// (when `settings.json` is absent) or from the Settings main
    /// menu entry.
    pub fn open_settings(&mut self, gated: bool) {
        self.open_settings_with_error(gated, None);
    }

    /// Open the Settings screen with an optional banner explaining
    /// why the runtime dropped the user here. Used by `run` when the
    /// persisted `settings.json` points at a checkout that has moved
    /// or otherwise failed validation: the failure is surfaced
    /// visibly inside the screen rather than as a hard startup
    /// error, and `--repo` is still available to repair it.
    pub fn open_settings_with_error(&mut self, gated: bool, error: Option<String>) {
        // Pull the persisted path through the shared workflow so
        // the editor reflects the on-disk truth; an in-memory
        // cached value would be wrong if the user re-launched
        // with --repo. The raw (un-validated) value is what the
        // recovery banner is about, so we keep it in the buffer
        // (so the user can see the now-invalid path they had
        // configured) and surface the error above the editor.
        //
        // Both a missing settings file and a load error fall
        // through to the cwd-ancestor hint: the workflow surfaces
        // `Empty` for the former and `Err` for the latter, and the
        // TUI treats both as first-run (matching the historical
        // "fallback on load error" behavior). On the first-run
        // branch we still want a helpful starting point: if the
        // user launched agenthd from inside a tree whose cwd
        // ancestor carries an `agents/` directory, suggest that
        // path as the initial buffer text. The suggestion is
        // local to the editor — it is NOT persisted to
        // `settings.json`, and it does NOT auto-confirm: the
        // user must still press Enter (or type a different path)
        // before the runtime writes anything.
        let (initial, initial_raw_invalid) =
            match workflows::read_checkout(&self.paths.settings_file) {
                Ok(CheckoutStatus::Ready(p)) => (Some(p), None),
                Ok(CheckoutStatus::Stale { raw, .. }) => {
                    // Stored path is invalid (e.g. the checkout
                    // was moved). Put the raw invalid text into
                    // the editor buffer so the user can edit it
                    // in place; the supplied banner above the
                    // editor carries the underlying validation
                    // error.
                    (None, Some(raw))
                }
                Ok(CheckoutStatus::Empty) | Err(_) => {
                    // No persisted settings yet (or the file is
                    // unreadable / malformed) — first run. Try
                    // to prefill from a cwd ancestor with an
                    // `agents/` child. The walk is cheap and
                    // side-effect free; `find_checkout_root_from`
                    // is intentionally permissive (it does not
                    // insist on absolute path or non-symlink);
                    // the editor's submit step still runs
                    // `validate_checkout_path` before persisting,
                    // so a non-absolute or symlinked suggestion
                    // is refused at apply time. We never persist
                    // the suggestion automatically.
                    let hint = std::env::current_dir().ok().and_then(|cwd| {
                        find_checkout_root_from(&cwd)
                            .map(|root| root.to_string_lossy().into_owned())
                    });
                    (hint.map(PathBuf::from), None)
                }
            };
        let mut state = SettingsState::new(gated, initial, initial_raw_invalid, error);
        match load_destinations(&self.paths) {
            Ok(destinations) => state.destinations = destinations,
            Err(e) => state.destination_error = Some(e.to_string()),
        }
        self.screen = Screen::Settings { state };
    }

    pub(super) fn render_settings(
        &self,
        frame: &mut Frame,
        area: Rect,
        state: &SettingsState,
        status: Option<&str>,
    ) {
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(3),
                Constraint::Length(3),
                Constraint::Min(3),
                Constraint::Min(4),
            ])
            .split(area);
        let intro = if state.gated {
            "First-run setup: pick the absolute path to a checkout that contains an `agents/` directory. agenthd reads and writes agent definitions only inside that directory."
        } else {
            "Configure the checkout path and the named destination directories that receive synced agents. Removing a destination never deletes files."
        };
        frame.render_widget(
            Paragraph::new(intro)
                .wrap(Wrap { trim: false })
                .block(panel("Settings")),
            chunks[0],
        );
        let current = state.path_input.buffer.clone();
        let rows: Vec<ListItem> = vec![ListItem::new(Line::from(vec![
            "Checkout path: ".bold(),
            if current.is_empty() {
                "(type the absolute path to your checkout)".into()
            } else {
                current.into()
            },
        ]))];
        let mut list_state = ListState::default();
        list_state.select(Some(0));
        let list = List::new(rows)
            .block(panel("Path"))
            .highlight_style(selected_style())
            .highlight_symbol("▌ ");
        frame.render_stateful_widget(list, chunks[1], &mut list_state);

        // Destinations panel: list of configured destination names/paths
        // or the add-destination form. The selected index is only
        // highlighted on the summary view.
        let mut dest_items: Vec<ListItem> = Vec::new();
        if let Some(field) = state.destination_editing {
            match field {
                DestinationEditField::Name => {
                    dest_items.push(ListItem::new(Line::from(format!(
                        "Destination name: {}",
                        state.destination_name_buffer
                    ))));
                }
                DestinationEditField::Path => {
                    dest_items.push(ListItem::new(Line::from(format!(
                        "Name: {}",
                        state.destination_name_buffer
                    ))));
                    dest_items.push(ListItem::new(Line::from(format!(
                        "Absolute directory: {}",
                        state.destination_path_buffer
                    ))));
                }
            }
        } else if state.destinations.is_empty() {
            dest_items.push(ListItem::new(Line::from(
                "No destinations configured. Press 'a' to add a name and an absolute directory.",
            )));
        } else {
            for destination in &state.destinations {
                dest_items.push(ListItem::new(Line::from(format!(
                    "{} — {}",
                    destination.name, destination.path
                ))));
            }
        }
        let mut dest_state = ListState::default();
        if !state.path_editing && !state.is_destination_editing() && !state.destinations.is_empty()
        {
            dest_state.select(Some(
                state.destination_selected.min(state.destinations.len() - 1),
            ));
        }
        let dest_title = if state.is_destination_editing() {
            "Destinations — add destination"
        } else {
            "Destinations"
        };
        let dest_list = List::new(dest_items)
            .block(panel(dest_title))
            .highlight_style(selected_style())
            .highlight_symbol("▌ ");
        frame.render_stateful_widget(dest_list, chunks[2], &mut dest_state);

        let mut lines: Vec<Line> = Vec::new();
        if let Some(banner) = &state.recovery_error {
            lines.push(Line::from(format!("error: {banner}")).style(error_style()));
        }
        if let Some(err) = &state.path_input.error {
            lines.push(Line::from(format!("error: {err}")).style(error_style()));
        }
        if let Some(err) = &state.destination_error {
            lines.push(Line::from(format!("error: {err}")).style(error_style()));
        }
        if let Some(s) = &state.status {
            lines.push(Line::from(s.clone()));
        }
        if let Some(s) = status {
            lines.push(Line::from(s));
        }
        if lines.is_empty() {
            lines.push(Line::from(
                "Enter: edit checkout path · a: add destination · x: remove selected · ↑/↓: select · Esc: back (only when opened from the menu).",
            ));
        }
        let status_area = chunks[3];
        let bordered_height_needed = lines.len() as u16 + 2;
        let can_border = status_area.height >= bordered_height_needed.max(3);
        let mut render_lines = lines;
        if !can_border
            && (state.recovery_error.is_some()
                || state.path_input.error.is_some()
                || state.destination_error.is_some())
            && render_lines.len() > 1
        {
            render_lines.remove(0);
        }
        let paragraph = Paragraph::new(render_lines).wrap(Wrap { trim: false });
        if can_border {
            frame.render_widget(paragraph.block(panel("Status")), status_area);
        } else {
            frame.render_widget(paragraph, status_area);
        }
    }

    /// Handle a key event while the Settings screen is on top.
    pub(super) fn handle_settings_key(&mut self, key: KeyEvent) -> Result<()> {
        if key.kind != KeyEventKind::Press {
            return Ok(());
        }
        let (path_editing, gated, destination_field, destination_selected) = match &self.screen {
            Screen::Settings { state } => (
                state.path_editing,
                state.gated,
                state.destination_editing,
                state.destination_selected,
            ),
            _ => return Ok(()),
        };
        if let Some(field) = destination_field {
            match key.code {
                KeyCode::Esc => {
                    let Screen::Settings { state } = &mut self.screen else {
                        return Ok(());
                    };
                    state.destination_editing = None;
                    state.destination_name_buffer.clear();
                    state.destination_path_buffer.clear();
                    state.destination_error = None;
                }
                KeyCode::Enter => match field {
                    DestinationEditField::Name => {
                        let Screen::Settings { state } = &mut self.screen else {
                            return Ok(());
                        };
                        if state.destination_name_buffer.trim().is_empty() {
                            state.destination_error =
                                Some("destination name must not be empty".to_string());
                        } else {
                            state.destination_editing = Some(DestinationEditField::Path);
                            state.destination_error = None;
                        }
                    }
                    DestinationEditField::Path => self.apply_add_destination(),
                },
                KeyCode::Backspace => {
                    let Screen::Settings { state } = &mut self.screen else {
                        return Ok(());
                    };
                    match state.destination_editing {
                        Some(DestinationEditField::Name) => {
                            state.destination_name_buffer.pop();
                        }
                        Some(DestinationEditField::Path) => {
                            state.destination_path_buffer.pop();
                        }
                        None => {}
                    }
                    state.destination_error = None;
                }
                KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                    let Screen::Settings { state } = &mut self.screen else {
                        return Ok(());
                    };
                    match state.destination_editing {
                        Some(DestinationEditField::Name) => state.destination_name_buffer.clear(),
                        Some(DestinationEditField::Path) => state.destination_path_buffer.clear(),
                        None => {}
                    }
                    state.destination_error = None;
                }
                KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                    let Screen::Settings { state } = &mut self.screen else {
                        return Ok(());
                    };
                    match state.destination_editing {
                        Some(DestinationEditField::Name) => state.destination_name_buffer.push(c),
                        Some(DestinationEditField::Path) => state.destination_path_buffer.push(c),
                        None => {}
                    }
                    state.destination_error = None;
                }
                _ => {}
            }
            return Ok(());
        }
        match key.code {
            KeyCode::Esc => {
                if path_editing {
                    let Screen::Settings { state } = &mut self.screen else {
                        return Ok(());
                    };
                    let initial = state.path_input.initial.clone();
                    state.path_input.buffer = initial.clone();
                    state.path_input.error = None;
                    state.path_editing = state.recovery_error.is_some() || state.gated;
                } else if !gated {
                    self.screen = Screen::Main { selected: 0 };
                }
            }
            KeyCode::Char('q') if !path_editing && !gated => {
                self.screen = Screen::Main { selected: 0 };
            }
            KeyCode::Up | KeyCode::Char('k') if !path_editing => {
                let Screen::Settings { state } = &mut self.screen else {
                    return Ok(());
                };
                state.destination_selected = state.destination_selected.saturating_sub(1);
            }
            KeyCode::Down | KeyCode::Char('j') if !path_editing => {
                let Screen::Settings { state } = &mut self.screen else {
                    return Ok(());
                };
                if !state.destinations.is_empty() {
                    state.destination_selected =
                        (state.destination_selected + 1).min(state.destinations.len() - 1);
                }
            }
            KeyCode::Char('a') if !path_editing => {
                let Screen::Settings { state } = &mut self.screen else {
                    return Ok(());
                };
                state.destination_editing = Some(DestinationEditField::Name);
                state.destination_name_buffer.clear();
                state.destination_path_buffer.clear();
                state.destination_error = None;
            }
            KeyCode::Char('x') if !path_editing => {
                let name = match &self.screen {
                    Screen::Settings { state } => state
                        .destinations
                        .get(destination_selected.min(state.destinations.len().saturating_sub(1)))
                        .map(|destination| destination.name.clone()),
                    _ => None,
                };
                if let Some(name) = name {
                    self.apply_remove_destination(&name);
                }
            }
            KeyCode::Enter => {
                if !path_editing {
                    let Screen::Settings { state } = &mut self.screen else {
                        return Ok(());
                    };
                    state.path_input.initial = state.path_input.buffer.clone();
                    state.path_editing = true;
                    state.path_input.error = None;
                } else {
                    self.apply_settings_path_input()?;
                }
            }
            KeyCode::Backspace if path_editing => {
                let Screen::Settings { state } = &mut self.screen else {
                    return Ok(());
                };
                state.path_input.buffer.pop();
                state.path_input.error = None;
            }
            KeyCode::Char('u') if path_editing && key.modifiers.contains(KeyModifiers::CONTROL) => {
                let Screen::Settings { state } = &mut self.screen else {
                    return Ok(());
                };
                state.path_input.buffer.clear();
                state.path_input.error = None;
            }
            KeyCode::Char(c) if path_editing && !key.modifiers.contains(KeyModifiers::CONTROL) => {
                let Screen::Settings { state } = &mut self.screen else {
                    return Ok(());
                };
                if state.path_input.buffer == state.path_input.initial
                    && !state.path_input.initial.is_empty()
                {
                    state.path_input.buffer.clear();
                }
                state.path_input.buffer.push(c);
                state.path_input.error = None;
            }
            _ => {}
        }
        Ok(())
    }

    fn apply_add_destination(&mut self) {
        let (name, path) = match &self.screen {
            Screen::Settings { state } => (
                state.destination_name_buffer.clone(),
                state.destination_path_buffer.clone(),
            ),
            _ => return,
        };
        match register_destination(&self.paths, Destination::new(name.clone(), path)) {
            Ok(()) => {
                let destinations = load_destinations(&self.paths).unwrap_or_default();
                let selected = destinations
                    .iter()
                    .position(|destination| destination.name == name)
                    .unwrap_or(0);
                if let Screen::Settings { state } = &mut self.screen {
                    state.destinations = destinations;
                    state.destination_selected = selected;
                    state.destination_editing = None;
                    state.destination_name_buffer.clear();
                    state.destination_path_buffer.clear();
                    state.destination_error = None;
                    state.status = Some(format!(
                        "added destination `{name}` (sync to copy agent files; nothing was deleted)"
                    ));
                }
            }
            Err(err) => {
                if let Screen::Settings { state } = &mut self.screen {
                    state.destination_error = Some(err.to_string());
                }
            }
        }
    }

    fn apply_remove_destination(&mut self, name: &str) {
        match unregister_destination(&self.paths, name) {
            Ok(removed) => {
                let destinations = load_destinations(&self.paths).unwrap_or_default();
                if let Screen::Settings { state } = &mut self.screen {
                    state.destinations = destinations;
                    state.destination_selected = state
                        .destination_selected
                        .min(state.destinations.len().saturating_sub(1));
                    state.destination_error = None;
                    if removed {
                        state.status = Some(format!(
                            "removed destination `{name}` (files and ownership history were preserved)"
                        ));
                    }
                }
            }
            Err(err) => {
                if let Screen::Settings { state } = &mut self.screen {
                    state.destination_error = Some(err.to_string());
                }
            }
        }
    }

    fn apply_settings_path_input(&mut self) -> Result<()> {
        // Snapshot the buffer; the workflow may set
        // `state.path_input.error` on the way out, which would
        // invalidate the immutable borrow we hold here.
        let buffer = match &self.screen {
            Screen::Settings { state } => state.path_input.buffer.clone(),
            _ => return Ok(()),
        };
        // Hand the input to the shared workflow. The ordering
        // (trim → empty → absolute → validate → save → revalidate
        // → mutate) and the exact error texts / prefixes live in
        // `crate::workflows` so a future GUI client gets the same
        // visible contract for free.
        match workflows::apply_checkout(&mut self.paths, &buffer) {
            Ok(path) => {
                if let Screen::Settings { state } = &mut self.screen {
                    // A successful apply means the recovery
                    // banner has been satisfied: drop it so the
                    // screen returns to its normal non-error
                    // look. The new "initial" is the just-saved
                    // path; a future Esc on this Settings entry
                    // restores to it rather than to the stale one.
                    let path_str = path.to_string_lossy().into_owned();
                    state.path_input.initial = path_str.clone();
                    state.path_input.buffer = path_str;
                    state.path_editing = false;
                    state.path_input.error = None;
                    state.recovery_error = None;
                    state.status = Some(format!("saved checkout path: {}", path.display()));
                }
                let destinations = load_destinations(&self.paths).unwrap_or_default();
                if let Screen::Settings { state } = &mut self.screen {
                    state.destinations = destinations;
                    state.destination_selected = state
                        .destination_selected
                        .min(state.destinations.len().saturating_sub(1));
                }
                self.status_bar = Some(format!("saved checkout path: {}", path.display()));
            }
            Err(err) => {
                if let Screen::Settings { state } = &mut self.screen {
                    state.path_input.error = Some(err.message());
                }
            }
        }
        Ok(())
    }
}

/// Semantic style for a validation error: the screen-level error lives
/// inside the Status panel, not the bottom status bar, so it cannot
/// borrow the global `status_style_for` (which expects the bottom-bar
/// semantics). Keeping the helper here keeps the rendering site
/// self-contained.
fn error_style() -> Style {
    Style::default().fg(DANGER).add_modifier(Modifier::BOLD)
}
