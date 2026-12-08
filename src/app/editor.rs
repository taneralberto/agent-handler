//! Agent editor + model picker UI: types (AgentDraft, EditorField,
//! EditorMode, EditorOp), render / open / handle / save / discard paths,
//! the pure field-navigation helpers, the external-prompt editor helper,
//! and the rename-then-save helper.
//!
//! This module implements both the editor and the model picker screens.
//! The parent `app` module retains the `Screen::Editor` and
//! `Screen::ModelPicker` variants and dispatches them through the
//! `Screen::Editor { .. } => self.handle_editor_key(...)` and
//! `Screen::ModelPicker { .. } => self.handle_model_picker_key(...)`
//! arms of `handle_key`; the parent also keeps the contextual footer
//! for these screens. `editor_draft`,
//! `editor_original_name`, and `editor_prior_hash` stay on `App` so the
//! model picker (which replaces `screen`) can still mutate the draft
//! and restore the editor with the picked model applied.
//!
//! Every method on `App` declared here is `pub(super)` so the parent
//! `app` module (and its test submodule) can call them while keeping
//! the visibility footprint minimal. `AgentDraft`, `EditorField`,
//! `EditorMode`, and `EditorOp` are `pub(super)` so the parent's
//! `Screen` variants and the existing tests in `mod tests` can match
//! on them.

use super::{
    border_style_for, centered_rect, panel, render_popup, selected_style, App, PendingDelete,
    Screen, ACCENT, MUTED, SURFACE,
};
use crate::agent::{Agent, PermissionAction, PERMISSION_KEYS};
use crate::models::{self, Discovery};
use crate::store::{hash_file, Paths};
use crate::workflows::save_agent;
use anyhow::{anyhow, Result};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Paragraph, Wrap};
use ratatui::Frame;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

/// Editable view of an agent.
#[derive(Debug, Clone)]
pub(super) struct AgentDraft {
    pub(super) agent: Agent,
    pub(super) permissions_view: Vec<(String, Option<PermissionAction>)>,
    pub(super) prompt: String,
}

impl AgentDraft {
    pub(super) fn from_agent(agent: Agent) -> Self {
        let permissions_view = PERMISSION_KEYS
            .iter()
            .map(|key| {
                let value = agent.permissions.get(*key).copied();
                ((*key).to_string(), value)
            })
            .collect();
        let prompt = agent.prompt.clone();
        AgentDraft {
            agent,
            permissions_view,
            prompt,
        }
    }

    pub(super) fn materialize(&self) -> Agent {
        let mut agent = self.agent.clone();
        agent.prompt = self.prompt.clone();
        agent.permissions.clear();
        for (key, value) in &self.permissions_view {
            if let Some(action) = value {
                agent.permissions.insert(key.clone(), *action);
            }
        }
        agent
    }

    pub(super) fn validate(&self) -> Result<()> {
        self.materialize().validate()
    }

    pub(super) fn is_dirty(&self, original: Option<&Agent>) -> bool {
        let material = self.materialize();
        match original {
            Some(orig) => &material != orig,
            None => {
                !material.description.trim().is_empty()
                    || !material.prompt.trim().is_empty()
                    || !material.fallback_models.is_empty()
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EditorField {
    Name,
    Description,
    Mode,
    Model,
    Fallbacks,
    Prompt,
    Permissions(usize),
}

impl EditorField {
    #[allow(dead_code)]
    fn label(&self) -> &'static str {
        match self {
            EditorField::Name => "Name",
            EditorField::Description => "Description",
            EditorField::Mode => "Mode",
            EditorField::Model => "Model",
            EditorField::Fallbacks => "Fallbacks",
            EditorField::Prompt => "Prompt",
            EditorField::Permissions(_) => "Permissions",
        }
    }

    /// Fields whose values are free-form text and therefore accept
    /// INSERT-mode typing. Mode, Model, Fallbacks, and Permissions cycle or
    /// manage fixed values, so `i` is a no-op there.
    fn accepts_insert(&self) -> bool {
        matches!(
            self,
            EditorField::Name | EditorField::Description | EditorField::Prompt
        )
    }
}

/// Whether the picker writes the chosen selector to `model` or appends it to
/// `fallbackModels`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PickerPurpose {
    Primary,
    Fallback,
}

/// One `provider/model` row in the picker. `variants` holds the full
/// `provider/model#variant` selectors in catalog order; the base selector
/// itself is the default choice and is not repeated there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ModelGroup {
    pub(super) base: String,
    pub(super) variants: Vec<String>,
}

/// Fold the flat catalog into one entry per distinct `provider/model`,
/// preserving first-seen order. Variants stay nested so the main picker never
/// expands them by default. The base index makes the fold linear in the
/// catalog size instead of rescanning the accumulated groups.
pub(super) fn model_groups(models: &[String]) -> Vec<ModelGroup> {
    let mut groups: Vec<ModelGroup> = Vec::new();
    let mut base_index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for selector in models {
        let base = selector
            .split_once('#')
            .map(|(base, _)| base)
            .unwrap_or(selector);
        if base.is_empty() {
            continue;
        }
        match base_index.get(base).copied() {
            Some(index) => {
                let group = &mut groups[index];
                if selector != base && !group.variants.iter().any(|variant| variant == selector) {
                    group.variants.push(selector.clone());
                }
            }
            None => {
                let index = groups.len();
                let mut group = ModelGroup {
                    base: base.to_string(),
                    variants: Vec::new(),
                };
                if selector != base {
                    group.variants.push(selector.clone());
                }
                groups.push(group);
                base_index.insert(base.to_string(), index);
            }
        }
    }
    groups
}

/// Indexes of the groups whose base selector contains `query`,
/// case-insensitively. An empty query keeps every group.
pub(super) fn filtered_group_indices(groups: &[ModelGroup], query: &str) -> Vec<usize> {
    let needle = query.to_lowercase();
    groups
        .iter()
        .enumerate()
        .filter(|(_, group)| needle.is_empty() || group.base.to_lowercase().contains(&needle))
        .map(|(index, _)| index)
        .collect()
}

/// One-row label for a base model in the grouped picker.
pub(super) fn model_group_label(group: &ModelGroup) -> String {
    if group.variants.is_empty() {
        format!("  {}", group.base)
    } else {
        format!(
            "  {}  [v: {} variant{}]",
            group.base,
            group.variants.len(),
            if group.variants.len() == 1 { "" } else { "s" }
        )
    }
}

/// Vim-style editor mode. Starts in NORMAL on every fresh editor session;
/// INSERT is only reachable from NORMAL via `i` on a text field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EditorMode {
    Normal,
    Insert,
}

impl EditorMode {
    fn label(self) -> &'static str {
        match self {
            EditorMode::Normal => "NORMAL",
            EditorMode::Insert => "INSERT",
        }
    }
}

/// Outcomes of handling a single editor key. Holding this in a small enum
/// avoids double-borrowing `self` while destructuring the editor screen.
pub(super) enum EditorOp {
    Discard,
    RequestDiscard,
    Save {
        original_name: Option<String>,
        material: Agent,
    },
}

impl App {
    /// Whether `App` currently holds an editor draft. Used as a precondition
    /// for actions that need to read or mutate it.
    pub(super) fn has_editor_draft(&self) -> bool {
        self.editor_draft.is_some()
    }

    /// Re-enter the editor screen using the draft held on `App`. The picker
    /// uses this to hand control back after a model is applied or cancelled.
    /// Always returns to NORMAL so the editor never re-enters in INSERT.
    pub(super) fn restore_editor_screen(&mut self, status: Option<String>) {
        self.restore_editor_screen_at(EditorField::Model, status);
    }

    fn restore_editor_screen_at(&mut self, field: EditorField, status: Option<String>) {
        if self.editor_draft.is_some() {
            self.screen = Screen::Editor {
                field,
                mode: EditorMode::Normal,
                status,
                confirm_discard: false,
            };
        } else {
            // No draft to restore; fall back to the agents list so we never
            // leave the picker with no exit path.
            self.screen = Screen::Main { selected: 0 };
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn render_editor(
        &self,
        frame: &mut Frame,
        area: Rect,
        draft: &AgentDraft,
        field: EditorField,
        mode: EditorMode,
        status: Option<&str>,
        confirm_discard: bool,
    ) {
        let rows = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(1),
                Constraint::Length(3),
                Constraint::Length(3),
                Constraint::Length(3),
                Constraint::Length(3),
                Constraint::Min(4),
                Constraint::Min(5),
                Constraint::Min(5),
            ])
            .split(area);
        self.render_mode_bar(frame, rows[0], field, mode);
        self.render_field_input(
            frame,
            rows[1],
            "Name",
            &draft.agent.name,
            field == EditorField::Name,
        );
        self.render_field_input(
            frame,
            rows[2],
            "Description",
            &draft.agent.description,
            field == EditorField::Description,
        );
        self.render_field_input(
            frame,
            rows[3],
            "Mode",
            draft.agent.mode.as_str(),
            field == EditorField::Mode,
        );
        let model_text = draft.agent.model.as_deref().unwrap_or("(inherit)");
        self.render_field_input(
            frame,
            rows[4],
            "Model",
            model_text,
            field == EditorField::Model,
        );

        self.render_fallbacks(frame, rows[5], draft, field);

        let prompt_block =
            panel("Prompt").border_style(border_style_for(field == EditorField::Prompt));
        let prompt = Paragraph::new(draft.prompt.as_str())
            .block(prompt_block)
            .wrap(Wrap { trim: false });
        frame.render_widget(prompt, rows[6]);

        self.render_permissions(frame, rows[7], &draft.permissions_view, field);

        if confirm_discard {
            render_popup(
                frame,
                area,
                "Discard changes?",
                "Unsaved changes will be lost. Press Esc again to discard, or any other key to cancel.",
            );
        }
        if let Some(text) = status {
            render_popup(frame, area, "Notice", text);
        }
    }

    fn render_mode_bar(
        &self,
        frame: &mut Frame,
        area: Rect,
        _field: EditorField,
        mode: EditorMode,
    ) {
        // The footer is the sole shortcut reference. This row only keeps the
        // current Vim-style mode visible while editing.
        let line = Line::from(Span::styled(
            format!(" {} ", mode.label()),
            Style::default()
                .fg(SURFACE)
                .bg(ACCENT)
                .add_modifier(Modifier::BOLD),
        ));
        frame.render_widget(Paragraph::new(line), area);
    }

    fn render_field_input(
        &self,
        frame: &mut Frame,
        area: Rect,
        title: &str,
        value: &str,
        active: bool,
    ) {
        let style = border_style_for(active);
        let block = panel(title).border_style(style);
        let paragraph = Paragraph::new(value).block(block);
        frame.render_widget(paragraph, area);
    }

    fn render_fallbacks(
        &self,
        frame: &mut Frame,
        area: Rect,
        draft: &AgentDraft,
        field: EditorField,
    ) {
        let active = field == EditorField::Fallbacks;
        let block = panel("Fallbacks").border_style(border_style_for(active));
        let inner = block.inner(area);
        let entries = &draft.agent.fallback_models;
        let height = (inner.height as usize).max(1);
        let selected = self
            .editor_fallback_selected
            .min(entries.len().saturating_sub(1));
        let offset = picker_scroll(selected, 0, height, entries.len());
        let mut lines: Vec<Line> = Vec::new();
        if entries.is_empty() {
            lines.push(
                Line::from("  (none) — press a to add a fallback")
                    .style(Style::default().fg(MUTED)),
            );
        } else {
            let end = (offset + height).min(entries.len());
            for (i, selector) in entries.iter().enumerate().take(end).skip(offset) {
                let text = format!("  {}. {}", i + 1, selector);
                let line = if active && i == selected {
                    Line::from(text).style(selected_style())
                } else {
                    Line::from(text)
                };
                lines.push(line);
            }
        }
        frame.render_widget(Paragraph::new(lines).block(block), area);
    }

    fn render_permissions(
        &self,
        frame: &mut Frame,
        area: Rect,
        view: &[(String, Option<PermissionAction>)],
        field: EditorField,
    ) {
        let active = matches!(field, EditorField::Permissions(_));
        let block = panel("Permissions").border_style(border_style_for(active));
        let inner = block.inner(area);
        let rows = Layout::default()
            .direction(Direction::Vertical)
            .constraints(
                (0..view.len())
                    .map(|_| Constraint::Length(1))
                    .collect::<Vec<_>>(),
            )
            .split(inner);
        let active_idx = match field {
            EditorField::Permissions(idx) => Some(idx),
            _ => None,
        };
        for (i, (key, value)) in view.iter().enumerate() {
            let text = format!(
                "{:<18} {}",
                key,
                value.map(|a| a.as_str()).unwrap_or("inherit")
            );
            let line = if active_idx == Some(i) {
                Line::from(text).style(selected_style())
            } else {
                Line::from(text)
            };
            frame.render_widget(Paragraph::new(line), rows[i]);
        }
        frame.render_widget(block, area);
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn render_model_picker(
        &self,
        frame: &mut Frame,
        area: Rect,
        purpose: PickerPurpose,
        discovery: &Discovery,
        groups: &[ModelGroup],
        manual: &str,
        selected: usize,
        scroll: usize,
        manual_open: bool,
        search: &str,
        search_open: bool,
        variant_base: Option<&str>,
        status: Option<&str>,
    ) {
        let height = picker_list_height(area.height);
        let compact_manual = manual_open && area.height < 9;
        let mut lines: Vec<Line> = Vec::new();
        let status_text = match status {
            Some(text) => format!("Status · {} · {}", discovery.status_text(), text),
            None => format!("Status · {}", discovery.status_text()),
        };
        if compact_manual && area.height < 4 {
            // No room for the status line plus a value row: the manual
            // value itself becomes the only visible row.
            lines.push(Line::from(format!("Manual · {}", manual)).style(selected_style()));
        } else {
            lines.push(Line::from(status_text).style(Style::default().fg(MUTED)));
            if compact_manual {
                // Short terminals keep the value inline instead of a
                // popup whose borders would hide it.
                lines.push(Line::from(format!("Manual · {}", manual)).style(selected_style()));
            } else if let Some(base) = variant_base {
                lines.push(
                    Line::from(format!("Variants · {}", base)).style(Style::default().fg(MUTED)),
                );
            } else if search_open {
                lines.push(
                    Line::from(format!("Search · /{}/", search)).style(Style::default().fg(MUTED)),
                );
            } else {
                lines.push(Line::from(""));
            }
        }

        if let Some(base) = variant_base {
            match groups.iter().find(|group| group.base == base) {
                Some(group) => {
                    let rows: Vec<String> = std::iter::once(group.base.clone())
                        .chain(group.variants.iter().cloned())
                        .collect();
                    let offset = picker_scroll(selected, scroll, height, rows.len());
                    let start = offset.min(rows.len());
                    let end = (start + height).min(rows.len());
                    for (i, selector) in rows.iter().enumerate().take(end).skip(start) {
                        let line = Line::from(model_picker_label(selector, &rows));
                        lines.push(if i == selected {
                            line.style(selected_style())
                        } else {
                            line
                        });
                    }
                }
                None => lines.push(
                    Line::from("  that model is no longer in the catalog")
                        .style(Style::default().fg(MUTED)),
                ),
            }
        } else {
            let query = if search_open { search } else { "" };
            let visible = filtered_group_indices(groups, query);
            if visible.is_empty() {
                let message = if search_open {
                    "  no models match the search"
                } else {
                    "  no models discovered"
                };
                lines.push(Line::from(message).style(Style::default().fg(MUTED)));
            } else {
                let offset = picker_scroll(selected, scroll, height, visible.len());
                let start = offset.min(visible.len());
                let end = (start + height).min(visible.len());
                for (row, group_index) in visible.iter().enumerate().take(end).skip(start) {
                    let line = Line::from(model_group_label(&groups[*group_index]));
                    lines.push(if row == selected {
                        line.style(selected_style())
                    } else {
                        line
                    });
                }
            }
        }

        let title = if manual_open {
            match purpose {
                PickerPurpose::Primary => "Model picker (manual)",
                PickerPurpose::Fallback => "Fallback picker (manual)",
            }
        } else if variant_base.is_some() {
            "Model picker (variants)"
        } else if search_open {
            "Model picker (search)"
        } else {
            match purpose {
                PickerPurpose::Primary => "Model picker",
                PickerPurpose::Fallback => "Fallback picker",
            }
        };
        let block = panel(title);
        // No wrapping here: a selector is longer than the
        // screen often enough, and a wrapped row would take
        // several lines and push the selected row out of the
        // window the scroll offset describes. The rows are
        // truncated horizontally instead, so one entry is
        // exactly one row.
        let para = Paragraph::new(lines).block(block);
        frame.render_widget(para, area);

        if manual_open && !compact_manual {
            // Normal terminals keep the framed popup, sized to one content
            // row for the value plus the short hint and spacer.
            let popup_height = 5.min(area.height);
            let popup_width = ((area.width as u32 * 60) / 100).max(1) as u16;
            let popup_area = Rect {
                x: area.x + area.width.saturating_sub(popup_width) / 2,
                y: area.y + area.height.saturating_sub(popup_height) / 2,
                width: popup_width,
                height: popup_height,
            };
            let manual_lines = vec![
                Line::from("provider/model[#variant]"),
                Line::from(""),
                Line::from(manual),
            ];
            let manual_block = panel("Manual model");
            let manual_para = Paragraph::new(manual_lines).block(manual_block);
            frame.render_widget(Clear, popup_area);
            frame.render_widget(manual_para, popup_area);
        }
    }

    pub(super) fn open_editor_new(&mut self) {
        let suggested = self.next_agent_name();
        match Agent::new_default(suggested.clone()) {
            Ok(agent) => {
                self.pending_delete = PendingDelete::default();
                self.status_bar = None;
                self.editor_draft = Some(AgentDraft::from_agent(agent));
                self.editor_original_name = None;
                self.editor_prior_hash = None;
                self.editor_fallback_selected = 0;
                self.screen = Screen::Editor {
                    field: EditorField::Name,
                    mode: EditorMode::Normal,
                    status: None,
                    confirm_discard: false,
                };
            }
            Err(e) => self.status_bar = Some(format!("error: {}", e)),
        }
    }

    pub(super) fn open_editor_existing(&mut self, summary: &super::AgentSummary) {
        let path = self
            .paths
            .canonical_dir
            .join(format!("{}.md", summary.name));
        let prior_hash = hash_file(&path).unwrap_or(None);
        match Agent::read(&path) {
            Ok(agent) => {
                self.editor_original_name = Some(agent.name.clone());
                self.editor_draft = Some(AgentDraft::from_agent(agent));
                self.editor_prior_hash = prior_hash;
                self.editor_fallback_selected = 0;
                self.pending_delete = PendingDelete::default();
                self.status_bar = None;
                self.screen = Screen::Editor {
                    field: EditorField::Name,
                    mode: EditorMode::Normal,
                    status: None,
                    confirm_discard: false,
                };
            }
            Err(e) => self.status_bar = Some(format!("error: {}", e)),
        }
    }

    fn next_agent_name(&self) -> String {
        let map = crate::store::load_canonical(&self.paths).unwrap_or_default();
        for i in 1..1000 {
            let candidate = format!("agent-{}", i);
            if !map.contains_key(&candidate) {
                return candidate;
            }
        }
        "agent".to_string()
    }

    pub(super) fn handle_editor_key(&mut self, key: KeyEvent, paths: &Paths) {
        // First-Esc-of-dirty edit: confirm-discard popup is active.
        let in_confirm = matches!(
            self.screen,
            Screen::Editor {
                confirm_discard: true,
                ..
            }
        );
        if in_confirm {
            if key.code == KeyCode::Esc {
                self.apply_editor_op(EditorOp::Discard);
            } else if let Screen::Editor {
                confirm_discard, ..
            } = &mut self.screen
            {
                *confirm_discard = false;
            }
            return;
        }

        // Snapshot the active mode and field. INSERT is only reachable from
        // NORMAL via `i` on a text field, and we restore the editor in
        // NORMAL after every model-picker round-trip, so these snapshots
        // always describe a consistent editor state.
        let (mode, field) = match &self.screen {
            Screen::Editor { mode, field, .. } => (*mode, *field),
            _ => unreachable!("handle_editor_key called outside the editor"),
        };

        if mode == EditorMode::Insert {
            self.handle_editor_key_insert(key, field);
            return;
        }

        // NORMAL: every action returns early so unrecognized keys can never
        // reach `edit_text_field`. The only free-text path is INSERT, via
        // `handle_editor_key_insert` above.
        match key.code {
            KeyCode::Esc => {
                self.editor_esc_or_discard(paths);
                return;
            }
            KeyCode::Char('s') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.editor_try_save();
                return;
            }
            KeyCode::Char('q') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.editor_esc_or_discard(paths);
                return;
            }
            KeyCode::Char('w') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.editor_try_save();
                return;
            }
            KeyCode::Char('i') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                if field.accepts_insert() {
                    if let Screen::Editor { mode, .. } = &mut self.screen {
                        *mode = EditorMode::Insert;
                    }
                }
                return;
            }
            KeyCode::Up | KeyCode::Char('k') => {
                let perm_len = self
                    .editor_draft
                    .as_ref()
                    .map(|d| d.permissions_view.len())
                    .unwrap_or(0);
                if let Screen::Editor { field, .. } = &mut self.screen {
                    prev_field(field, perm_len);
                }
                return;
            }
            KeyCode::Down | KeyCode::Char('j') => {
                let perm_len = self
                    .editor_draft
                    .as_ref()
                    .map(|d| d.permissions_view.len())
                    .unwrap_or(0);
                if let Screen::Editor { field, .. } = &mut self.screen {
                    next_field(field, perm_len);
                }
                return;
            }
            KeyCode::Left | KeyCode::Char('h') => {
                self.editor_apply_horizontal(field, true);
                return;
            }
            KeyCode::Right | KeyCode::Char('l') => {
                self.editor_apply_horizontal(field, false);
                return;
            }
            _ => {}
        }

        // Field-local NORMAL actions that depend on which field is active:
        // Enter on Model opens the picker; Tab/BackTab step between the
        // Prompt and the permission list; Space on a permission row cycles
        // the value. Each branch returns; there is no fall-through to
        // `edit_text_field`, so any other printable key is a no-op here.
        match field {
            EditorField::Model => {
                if key.code == KeyCode::Enter {
                    let model = self
                        .editor_draft
                        .as_ref()
                        .expect("editor screen implies draft")
                        .agent
                        .model
                        .clone();
                    self.open_model_picker(model);
                }
            }
            EditorField::Fallbacks => {
                if key.code == KeyCode::Enter || key.code == KeyCode::Char('a') {
                    self.open_fallback_picker();
                } else if key.code == KeyCode::Char('x') && key.modifiers.is_empty() {
                    self.remove_selected_fallback();
                }
            }
            EditorField::Prompt => {
                if key.code == KeyCode::Char('e') {
                    self.edit_prompt_in_system_editor();
                } else if key.code == KeyCode::Tab || key.code == KeyCode::BackTab {
                    let mut field = EditorField::Prompt;
                    let perm_len = self
                        .editor_draft
                        .as_ref()
                        .map(|d| d.permissions_view.len())
                        .unwrap_or(0);
                    if key.code == KeyCode::Tab {
                        next_field(&mut field, perm_len);
                    } else {
                        prev_field(&mut field, perm_len);
                    }
                    if let Screen::Editor { field: slot, .. } = &mut self.screen {
                        *slot = field;
                    }
                }
                // All other keys in NORMAL on Prompt are explicit no-ops.
            }
            EditorField::Name | EditorField::Description => {
                // NORMAL never mutates text on Name or Description. INSERT
                // is the only path that calls `edit_text_field`.
            }
            EditorField::Permissions(idx) => match key.code {
                KeyCode::Tab | KeyCode::BackTab => {
                    let mut field = EditorField::Permissions(idx);
                    let perm_len = self
                        .editor_draft
                        .as_ref()
                        .map(|d| d.permissions_view.len())
                        .unwrap_or(0);
                    if key.code == KeyCode::Tab {
                        next_field(&mut field, perm_len);
                    } else {
                        prev_field(&mut field, perm_len);
                    }
                    if let Screen::Editor { field: slot, .. } = &mut self.screen {
                        *slot = field;
                    }
                }
                KeyCode::Char(' ') => {
                    let mut draft = self
                        .editor_draft
                        .take()
                        .expect("editor screen implies draft");
                    let (_, value) = &mut draft.permissions_view[idx];
                    *value = match value {
                        None => Some(PermissionAction::Allow),
                        Some(PermissionAction::Allow) => Some(PermissionAction::Ask),
                        Some(PermissionAction::Ask) => Some(PermissionAction::Deny),
                        Some(PermissionAction::Deny) => None,
                    };
                    self.editor_draft = Some(draft);
                }
                _ => {}
            },
            EditorField::Mode => {
                // Already handled above via editor_apply_horizontal (h/l/Left/Right).
            }
        }
    }

    /// Open the full prompt in the user's editor and replace the draft only
    /// after that editor exits successfully.
    fn edit_prompt_in_system_editor(&mut self) {
        let prompt = self
            .editor_draft
            .as_ref()
            .expect("editor screen implies draft")
            .prompt
            .clone();
        match edit_prompt_externally(&prompt) {
            Ok(edited) => {
                self.editor_draft
                    .as_mut()
                    .expect("editor screen implies draft")
                    .prompt = edited;
                self.status_bar = Some("prompt returned from system editor".to_string());
            }
            Err(e) => self.status_bar = Some(format!("error: prompt editor: {}", e)),
        }
    }

    /// Apply a Left/Right (or h/l) keypress: cycle Mode on the Mode field,
    /// step between permission rows on the Permissions field, step the
    /// highlighted fallback row on Fallbacks, no-op on the remaining fields.
    /// `back` selects `prev`/decrement; otherwise `next`/increment.
    fn editor_apply_horizontal(&mut self, field: EditorField, back: bool) {
        match field {
            EditorField::Mode => {
                let mut draft = self
                    .editor_draft
                    .take()
                    .expect("editor screen implies draft");
                draft.agent.mode = if back {
                    draft.agent.mode.prev()
                } else {
                    draft.agent.mode.next()
                };
                self.editor_draft = Some(draft);
            }
            EditorField::Permissions(idx) => {
                let len = self
                    .editor_draft
                    .as_ref()
                    .map(|d| d.permissions_view.len())
                    .unwrap_or(0);
                if back {
                    if idx > 0 {
                        if let Screen::Editor { field, .. } = &mut self.screen {
                            *field = EditorField::Permissions(idx - 1);
                        }
                    }
                } else if idx + 1 < len {
                    if let Screen::Editor { field, .. } = &mut self.screen {
                        *field = EditorField::Permissions(idx + 1);
                    }
                }
            }
            EditorField::Fallbacks => {
                let len = self
                    .editor_draft
                    .as_ref()
                    .map(|d| d.agent.fallback_models.len())
                    .unwrap_or(0);
                if len == 0 {
                    return;
                }
                if back {
                    self.editor_fallback_selected = self.editor_fallback_selected.saturating_sub(1);
                } else if self.editor_fallback_selected + 1 < len {
                    self.editor_fallback_selected += 1;
                }
            }
            _ => {
                // Name, Description, Model, Prompt: explicit no-op so
                // h/l never leak into the text buffer.
            }
        }
    }

    /// INSERT-mode key handler: only character keys (including q, w, h, j,
    /// k, l), Backspace, and Esc reach here. Esc returns to NORMAL without
    /// touching the dirty flag; character keys append to the active text
    /// field. All other keys are ignored so navigation, save, and quit
    /// commands can never consume text in INSERT mode.
    fn handle_editor_key_insert(&mut self, key: KeyEvent, field: EditorField) {
        if key.code == KeyCode::Esc {
            if let Screen::Editor { mode, .. } = &mut self.screen {
                *mode = EditorMode::Normal;
            }
            return;
        }
        if !field.accepts_insert() {
            // Defensive: `i` is only honored on text fields, but if INSERT
            // is somehow active on a non-text field, swallow all keys rather
            // than mutate values that don't take free-form text.
            return;
        }
        let mut draft = self
            .editor_draft
            .take()
            .expect("editor screen implies draft");
        match field {
            EditorField::Name => edit_text_field(key, &mut draft.agent.name),
            EditorField::Description => edit_text_field(key, &mut draft.agent.description),
            EditorField::Prompt => edit_text_field(key, &mut draft.prompt),
            _ => {}
        }
        self.editor_draft = Some(draft);
    }

    /// Esc-in-NORMAL and `q`-in-NORMAL share the existing dirty-confirm
    /// behavior: clean draft discards immediately, dirty draft arms the
    /// confirmation popup.
    fn editor_esc_or_discard(&mut self, paths: &Paths) {
        let dirty = {
            let draft = self
                .editor_draft
                .as_ref()
                .expect("editor screen implies draft");
            let original_agent = self.editor_original_name.as_ref().and_then(|name| {
                Agent::read(&paths.canonical_dir.join(format!("{}.md", name))).ok()
            });
            draft.is_dirty(original_agent.as_ref())
        };
        if dirty {
            if let Screen::Editor {
                confirm_discard, ..
            } = &mut self.screen
            {
                *confirm_discard = true;
            }
            self.apply_editor_op(EditorOp::RequestDiscard);
        } else {
            self.apply_editor_op(EditorOp::Discard);
        }
    }

    /// Ctrl+S and `w`-in-NORMAL share the same validate-and-save path. On a
    /// validation failure the editor state stays intact and the error is
    /// surfaced through the status bar.
    fn editor_try_save(&mut self) {
        let op = {
            let draft = self
                .editor_draft
                .as_ref()
                .expect("editor screen implies draft");
            match draft.validate() {
                Ok(()) => EditorOp::Save {
                    original_name: self.editor_original_name.clone(),
                    material: draft.materialize(),
                },
                Err(e) => {
                    self.status_bar = Some(format!("error: {}", e));
                    return;
                }
            }
        };
        self.apply_editor_op(op);
    }

    pub(super) fn apply_editor_op(&mut self, op: EditorOp) {
        match op {
            EditorOp::Discard => {
                self.editor_draft = None;
                self.editor_original_name = None;
                self.editor_prior_hash = None;
                self.open_agents();
            }
            EditorOp::RequestDiscard => {
                self.status_bar = Some("Unsaved changes. Press Esc again to discard.".to_string());
            }
            EditorOp::Save {
                original_name,
                material,
            } => {
                // Clone, don't take: a failed save must leave the editor state
                // intact so the user can fix the conflict and retry without
                // re-opening.
                let prior_hash = self.editor_prior_hash.clone();
                match save_agent(&self.paths, original_name.clone(), prior_hash, material) {
                    Ok(name) => {
                        self.status_bar = Some(format!("saved `{}`", name));
                        self.editor_draft = None;
                        self.editor_original_name = None;
                        self.editor_prior_hash = None;
                        self.open_agents();
                    }
                    Err(e) => {
                        self.status_bar = Some(format!("error: {}", e));
                    }
                }
            }
        }
    }

    pub(super) fn open_model_picker(&mut self, current: Option<String>) {
        let discovery = models::discover_models();
        self.open_model_picker_with(current, discovery);
    }

    pub(super) fn open_fallback_picker(&mut self) {
        let discovery = models::discover_models();
        self.open_fallback_picker_with(discovery);
    }

    /// Open the primary-model picker with an already-discovered catalog. The
    /// seam keeps the picker's own tests offline (no `opencode` spawn) and
    /// lets a caller inject a catalog that carries model variants.
    pub(super) fn open_model_picker_with(&mut self, current: Option<String>, discovery: Discovery) {
        self.open_picker_with(
            current.unwrap_or_default(),
            discovery,
            PickerPurpose::Primary,
        );
    }

    /// Open the same picker in append mode for the fallback list. The manual
    /// field starts blank because the values being added are new entries, not
    /// an edit of the primary model.
    pub(super) fn open_fallback_picker_with(&mut self, discovery: Discovery) {
        self.open_picker_with(String::new(), discovery, PickerPurpose::Fallback);
    }

    fn open_picker_with(&mut self, manual: String, discovery: Discovery, purpose: PickerPurpose) {
        self.status_bar = None;
        self.picker_viewport = DEFAULT_PICKER_VIEWPORT;
        self.picker_manual_visible = true;
        let groups = model_groups(discovery.models());
        self.screen = Screen::ModelPicker {
            purpose,
            discovery,
            groups,
            manual,
            selected: 0,
            scroll: 0,
            manual_open: false,
            search: String::new(),
            search_open: false,
            variant_base: None,
            status: None,
        };
    }

    pub(super) fn handle_model_picker_key(&mut self, key: KeyEvent) {
        enum Action {
            Cancel,
            Refresh,
            Apply(String),
            ApplyManual(String),
            Type(char),
            Backspace,
            ToggleManual,
            None,
        }
        let purpose = match &self.screen {
            Screen::ModelPicker { purpose, .. } => *purpose,
            _ => return,
        };
        let action = {
            if let Screen::ModelPicker {
                discovery,
                groups,
                manual,
                selected,
                scroll,
                manual_open,
                search,
                search_open,
                variant_base,
                status,
                ..
            } = &mut self.screen
            {
                let viewport = self.picker_viewport;
                let manual_visible = self.picker_manual_visible;
                if *manual_open {
                    // Text-entry mode: shortcut letters are text, and only
                    // Tab/Enter/Esc/Backspace act as commands.
                    match key.code {
                        KeyCode::Esc => {
                            *manual_open = false;
                            Action::None
                        }
                        KeyCode::Tab | KeyCode::Enter if manual_visible => {
                            Action::ApplyManual(manual.clone())
                        }
                        KeyCode::Backspace => Action::Backspace,
                        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                            Action::Type(c)
                        }
                        _ => Action::None,
                    }
                } else if let Some(base) = variant_base.clone() {
                    let rows: Vec<String> = groups
                        .iter()
                        .find(|group| group.base == base)
                        .map(|group| {
                            std::iter::once(group.base.clone())
                                .chain(group.variants.iter().cloned())
                                .collect()
                        })
                        .unwrap_or_default();
                    match key.code {
                        KeyCode::Esc => {
                            *variant_base = None;
                            if *search_open {
                                // Return to the filtered result list with the
                                // query and highlighted row intact.
                                let visible = filtered_group_indices(groups, search);
                                let position = visible
                                    .iter()
                                    .position(|index| groups[*index].base == base)
                                    .unwrap_or(0);
                                *selected = position;
                                *scroll = picker_scroll(position, 0, viewport, visible.len());
                            } else {
                                let position = groups
                                    .iter()
                                    .position(|group| group.base == base)
                                    .unwrap_or(0);
                                *selected = position;
                                *scroll = picker_scroll(position, 0, viewport, groups.len());
                            }
                            Action::None
                        }
                        KeyCode::Up | KeyCode::Char('k') => {
                            picker_step(selected, scroll, viewport, rows.len(), true);
                            Action::None
                        }
                        KeyCode::Down | KeyCode::Char('j') => {
                            picker_step(selected, scroll, viewport, rows.len(), false);
                            Action::None
                        }
                        KeyCode::Enter => {
                            if viewport == 0 {
                                Action::None
                            } else {
                                rows.get(*selected)
                                    .cloned()
                                    .map(Action::Apply)
                                    .unwrap_or(Action::None)
                            }
                        }
                        _ => Action::None,
                    }
                } else if *search_open {
                    // Search is also text-entry: `m`, `r`, `v`, `j`, `k`
                    // and `/` are query characters, not shortcuts.
                    match key.code {
                        KeyCode::Esc => {
                            *search_open = false;
                            search.clear();
                            *selected = 0;
                            *scroll = 0;
                            Action::None
                        }
                        KeyCode::Enter => {
                            if viewport == 0 {
                                Action::None
                            } else {
                                let visible = filtered_group_indices(groups, search);
                                visible
                                    .get(*selected)
                                    .map(|index| Action::Apply(groups[*index].base.clone()))
                                    .unwrap_or(Action::None)
                            }
                        }
                        KeyCode::Right => {
                            if viewport > 0 {
                                let visible = filtered_group_indices(groups, search);
                                if let Some(index) = visible.get(*selected) {
                                    let group = &groups[*index];
                                    if !group.variants.is_empty() {
                                        *variant_base = Some(group.base.clone());
                                        *selected = 0;
                                        *scroll = 0;
                                    }
                                }
                            }
                            Action::None
                        }
                        KeyCode::Up => {
                            let visible = filtered_group_indices(groups, search);
                            picker_step(selected, scroll, viewport, visible.len(), true);
                            Action::None
                        }
                        KeyCode::Down => {
                            let visible = filtered_group_indices(groups, search);
                            picker_step(selected, scroll, viewport, visible.len(), false);
                            Action::None
                        }
                        KeyCode::Backspace => {
                            search.pop();
                            *selected = 0;
                            *scroll = 0;
                            Action::None
                        }
                        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                            search.push(c);
                            *selected = 0;
                            *scroll = 0;
                            Action::None
                        }
                        _ => Action::None,
                    }
                } else {
                    let visible = filtered_group_indices(groups, "");
                    match key.code {
                        KeyCode::Esc => Action::Cancel,
                        KeyCode::Up | KeyCode::Char('k') => {
                            picker_step(selected, scroll, viewport, visible.len(), true);
                            Action::None
                        }
                        KeyCode::Down | KeyCode::Char('j') => {
                            picker_step(selected, scroll, viewport, visible.len(), false);
                            Action::None
                        }
                        KeyCode::Enter => {
                            if viewport == 0 {
                                Action::None
                            } else {
                                visible
                                    .get(*selected)
                                    .map(|index| Action::Apply(groups[*index].base.clone()))
                                    .unwrap_or(Action::None)
                            }
                        }
                        KeyCode::Right | KeyCode::Char('v')
                            if !key.modifiers.contains(KeyModifiers::CONTROL) =>
                        {
                            if viewport > 0 {
                                if let Some(index) = visible.get(*selected) {
                                    let group = &groups[*index];
                                    if !group.variants.is_empty() {
                                        *variant_base = Some(group.base.clone());
                                        *selected = 0;
                                        *scroll = 0;
                                    }
                                }
                            }
                            Action::None
                        }
                        KeyCode::Char('/') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                            *search_open = true;
                            search.clear();
                            *selected = 0;
                            *scroll = 0;
                            Action::None
                        }
                        KeyCode::Char('m') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                            Action::ToggleManual
                        }
                        KeyCode::Char('r') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                            let refreshed = models::discover_models();
                            let refreshed_groups = model_groups(refreshed.models());
                            *discovery = refreshed;
                            *groups = refreshed_groups;
                            *selected = 0;
                            *scroll = 0;
                            *variant_base = None;
                            *search_open = false;
                            search.clear();
                            *manual_open = false;
                            *status = Some("refreshed".to_string());
                            Action::Refresh
                        }
                        _ => Action::None,
                    }
                }
            } else {
                Action::None
            }
        };
        match action {
            Action::Apply(value) => match purpose {
                PickerPurpose::Primary => self.apply_model_value(Some(value)),
                PickerPurpose::Fallback => self.add_fallback_value(&value),
            },
            Action::ApplyManual(manual) => match purpose {
                PickerPurpose::Primary => self.apply_manual_model(&manual),
                PickerPurpose::Fallback => self.add_manual_fallback(&manual),
            },
            Action::Cancel => self.cancel_model_picker(),
            Action::Refresh => {}
            Action::ToggleManual => {
                if let Screen::ModelPicker { manual_open, .. } = &mut self.screen {
                    *manual_open = !*manual_open;
                }
            }
            Action::Type(c) => {
                if let Screen::ModelPicker {
                    manual_open: true,
                    manual,
                    ..
                } = &mut self.screen
                {
                    manual.push(c);
                }
            }
            Action::Backspace => {
                if let Screen::ModelPicker {
                    manual_open: true,
                    manual,
                    ..
                } = &mut self.screen
                {
                    manual.pop();
                }
            }
            Action::None => {}
        }
    }

    fn add_manual_fallback(&mut self, manual: &str) {
        if manual.trim().is_empty() {
            self.set_picker_status("error: fallback model must not be empty".to_string());
            return;
        }
        self.add_fallback_value(manual);
    }

    /// Append one validated selector to the fallback list. Identical entries
    /// are refused so repeated applies cannot duplicate a row; all other
    /// ordering and pre-existing values are left untouched.
    fn add_fallback_value(&mut self, value: &str) {
        let selector = value.trim().to_string();
        if let Err(e) = Agent::validate_fallback_model(&selector) {
            self.set_picker_status(format!("error: {}", e));
            return;
        }
        let outcome = match self.editor_draft.as_mut() {
            Some(draft) => {
                if draft
                    .agent
                    .fallback_models
                    .iter()
                    .any(|existing| existing == &selector)
                {
                    Err(format!("fallback already present: `{}`", selector))
                } else {
                    draft.agent.fallback_models.push(selector.clone());
                    Ok(())
                }
            }
            None => Err("error: no editor draft to update".to_string()),
        };
        match outcome {
            Ok(()) => {
                self.status_bar = Some(format!("fallback added: `{}`", selector));
                if let Screen::ModelPicker {
                    manual,
                    manual_open,
                    status,
                    ..
                } = &mut self.screen
                {
                    manual.clear();
                    *manual_open = false;
                    *status = Some(format!("added fallback `{}`", selector));
                }
            }
            Err(message) => self.set_picker_status(message),
        }
    }

    fn set_picker_status(&mut self, message: String) {
        if let Screen::ModelPicker { status, .. } = &mut self.screen {
            *status = Some(message.clone());
            self.status_bar = Some(message);
        } else {
            self.status_bar = Some(message);
        }
    }

    fn remove_selected_fallback(&mut self) {
        let (removed, remaining) = {
            let draft = match self.editor_draft.as_mut() {
                Some(draft) => draft,
                None => return,
            };
            let len = draft.agent.fallback_models.len();
            if len == 0 {
                return;
            }
            let index = self.editor_fallback_selected.min(len - 1);
            let removed = draft.agent.fallback_models.remove(index);
            (removed, draft.agent.fallback_models.len())
        };
        self.editor_fallback_selected = self
            .editor_fallback_selected
            .min(remaining.saturating_sub(1));
        self.status_bar = Some(format!("removed fallback `{}`", removed));
    }

    fn cancel_model_picker(&mut self) {
        if !self.has_editor_draft() {
            // No draft to return to — drop straight to main so the user is
            // never trapped in the picker.
            self.screen = Screen::Main { selected: 0 };
            return;
        }
        let field = match &self.screen {
            Screen::ModelPicker {
                purpose: PickerPurpose::Fallback,
                ..
            } => EditorField::Fallbacks,
            _ => EditorField::Model,
        };
        self.restore_editor_screen_at(field, None);
    }

    fn apply_manual_model(&mut self, manual: &str) {
        let value = if manual.trim().is_empty() {
            None
        } else {
            Some(manual.trim().to_string())
        };
        self.apply_model_value(value);
    }

    pub(super) fn apply_model_value(&mut self, value: Option<String>) {
        if let Err(e) = Agent::validate_model_opt(&value) {
            self.status_bar = Some(format!("error: {}", e));
            return;
        }
        let draft = match self.editor_draft.as_mut() {
            Some(d) => d,
            None => {
                self.status_bar = Some("error: no editor draft to update".to_string());
                self.screen = Screen::Main { selected: 0 };
                return;
            }
        };
        draft.agent.model = value.clone();
        self.status_bar = Some(match &value {
            Some(v) => format!("model set to `{}`", v),
            None => "model cleared (inherit)".to_string(),
        });
        self.restore_editor_screen(self.status_bar.clone());
    }
}

/// Human label for one discovered model selector.
///
/// A base selector (`provider/model`) whose model also offers
/// variants is the default choice for that model, so it is
/// marked `(default)`; the variant selectors
/// (`provider/model#variant`) are indented under their base
/// entry. The selector itself is rendered verbatim so the
/// value the user picks is the value that gets saved.
pub(super) fn model_picker_label(selector: &str, models: &[String]) -> String {
    if selector.contains('#') {
        return format!("    {}", selector);
    }
    let prefix = format!("{}#", selector);
    if models.iter().any(|m| m.starts_with(&prefix)) {
        format!("  {} (default)", selector)
    } else {
        format!("  {}", selector)
    }
}

/// Rows the model picker assumes before the first render has
/// measured the real viewport. The picker scrolls either way;
/// this only decides how far the first `Down` moves the
/// viewport.
pub(super) const DEFAULT_PICKER_VIEWPORT: usize = 10;

/// Number of model rows the picker can show at once. The panel
/// border and the status / spacer lines are not part of the
/// list.
pub(super) fn picker_list_height(area_height: u16) -> usize {
    area_height.saturating_sub(4) as usize
}

/// Scroll offset that keeps `selected` visible inside a
/// viewport of `height` rows. The offset never scrolls past the
/// end of the list, so the last page shows the final rows
/// instead of empty space.
pub(super) fn picker_scroll(selected: usize, scroll: usize, height: usize, len: usize) -> usize {
    if height == 0 || len == 0 {
        return 0;
    }
    let max_scroll = len.saturating_sub(height);
    let mut scroll = scroll.min(max_scroll);
    if selected < scroll {
        scroll = selected;
    } else if selected >= scroll + height {
        scroll = selected + 1 - height;
    }
    scroll.min(max_scroll)
}

/// Move the picker selection by one row and keep it inside the viewport.
pub(super) fn picker_step(
    selected: &mut usize,
    scroll: &mut usize,
    viewport: usize,
    len: usize,
    back: bool,
) {
    if len == 0 {
        *selected = 0;
        *scroll = 0;
        return;
    }
    if back {
        *selected = selected.saturating_sub(1);
    } else if *selected + 1 < len {
        *selected += 1;
    }
    *scroll = picker_scroll(*selected, *scroll, viewport, len);
}

fn edit_prompt_externally(prompt: &str) -> Result<String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "agenthd-prompt-{}-{}.md",
        std::process::id(),
        stamp
    ));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| anyhow!("create temporary file: {}", e))?;
        file.write_all(prompt.as_bytes())
            .map_err(|e| anyhow!("write temporary file: {}", e))?;
        drop(file);

        let editor = std::env::var_os("VISUAL")
            .or_else(|| std::env::var_os("EDITOR"))
            .unwrap_or_else(|| {
                if cfg!(windows) {
                    "notepad.exe".into()
                } else {
                    "vi".into()
                }
            });
        let status = Command::new(editor)
            .arg(&path)
            .status()
            .map_err(|e| anyhow!("start editor: {}", e))?;
        if !status.success() {
            return Err(anyhow!("editor exited with {}", status));
        }
        fs::read_to_string(&path).map_err(|e| anyhow!("read edited prompt: {}", e))
    })();
    let _ = fs::remove_file(&path);
    result
}

pub(super) fn edit_text_field(key: KeyEvent, value: &mut String) {
    match key.code {
        KeyCode::Backspace => {
            value.pop();
        }
        KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            value.push(c);
        }
        _ => {}
    }
}

pub(super) fn next_field(field: &mut EditorField, perm_len: usize) {
    *field = match *field {
        EditorField::Name => EditorField::Description,
        EditorField::Description => EditorField::Mode,
        EditorField::Mode => EditorField::Model,
        EditorField::Model => EditorField::Fallbacks,
        EditorField::Fallbacks => EditorField::Prompt,
        EditorField::Prompt => EditorField::Permissions(0),
        EditorField::Permissions(idx) => {
            if idx + 1 < perm_len {
                EditorField::Permissions(idx + 1)
            } else {
                EditorField::Name
            }
        }
    };
}

pub(super) fn prev_field(field: &mut EditorField, perm_len: usize) {
    *field = match *field {
        EditorField::Name => {
            if perm_len == 0 {
                EditorField::Name
            } else {
                EditorField::Permissions(perm_len - 1)
            }
        }
        EditorField::Description => EditorField::Name,
        EditorField::Mode => EditorField::Description,
        EditorField::Model => EditorField::Mode,
        EditorField::Fallbacks => EditorField::Model,
        EditorField::Prompt => EditorField::Fallbacks,
        EditorField::Permissions(0) => EditorField::Prompt,
        EditorField::Permissions(idx) => EditorField::Permissions(idx - 1),
    };
}
