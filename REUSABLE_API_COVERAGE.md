# Reusable API coverage (inventario factual)

Inventario breve de la superficie reutilizable vigente de la biblioteca
`agenthd` y de su cobertura de tests tras la migración a solo web (Unidades
1–3). El backend Axum de `spikes/tauri-angular/src-tauri` consume esta
biblioteca por path; la TUI y el launcher desktop fueron retirados.

## Alcance y fuentes

- Biblioteca raíz: `src/agent.rs`, `src/model_selector.rs`, `src/models.rs`,
  `src/operation.rs`, `src/store/{mod,canonical,settings,skills,sync}.rs`,
  `src/tools/{mod,pi_psql/mod}.rs`, `src/workflows.rs`.
- Backend web: `spikes/tauri-angular/src-tauri/src/{lib,jobs,web,web_main}.rs`.
- Tests: módulos `#[cfg(test)]` de la biblioteca, `src/store/skills_tests.rs`,
  `src/tools/tests.rs`, `src/store/tests.rs`, tests del crate web y el smoke
  ignorado de red `tests/tools_install_smoke.rs`.
- La cobertura de referencia fue verificada en Windows con Node 24 y Rust 1.98;
  no constituye auditoría completa de plataformas ni aceptación visual.

## Módulos y cobertura

| Módulo / archivo | Superficie pública principal | Cobertura vigente |
| --- | --- | --- |
| `agent` — `src/agent.rs` | `Agent`, `Mode`, `PermissionAction`, parse/render OpenCode y Pi, validación de nombre/modelo/permisos; `STARTERS`/`starter_agent` solo test | `agent::tests::*` (parse/render/round-trip/validaciones); fixture re-incluido solo en tests; dos asserts de baseline de `agents/*.md` fallan por configuración local actual de modelos |
| `store` — `src/store/mod.rs` | `Paths::resolve`, `Paths::from_env`, `Paths::with_settings`, `Paths::ensure_dirs`, `State`, `write_target`, helpers SHA-256 | `store::tests::paths_*`, `home_from_values_prefers_home_then_windows_userprofile`, `paths_reject_empty_home`; `from_env` usa `HOME` o `USERPROFILE` en Windows |
| `store` canónicos — `src/store/canonical.rs` | `load_canonical`, `load_agent_for_edit`, `save_canonical`, `rename_canonical`, `delete_canonical` | tests de CRUD canónico, hash de edición, stale-write, colisiones, symlinks y fallos sin escritura en `store/tests.rs` |
| `store` settings — `src/store/settings.rs` | `Settings`, `load_settings`, `save_settings`, `validate_checkout_path`, `canonical_dir_from`, `settings_file_path`, `find_checkout_root_from` | `store::settings::tests::*` y tests de checkpoint en `store/tests.rs` |
| `store` skills — `src/store/skills.rs` | `plan_skills`, `apply_skills`, `apply_skills_controlled`, `OwnedSkill`, `SkillAction`, `SkillPlanItem`, `SkillOutcome` | `src/store/skills_tests.rs` (árbol hash, ownership, conflictos, staging/backup, cancelación cooperativa) |
| `store` sync — `src/store/sync.rs` | `compute_plan`, `plan_for`, `apply_safe`, `apply_safe_controlled`, `force_install`, `SyncStatus`, `SyncTarget`, `SyncItem`, `ApplyOutcome` | `store/tests.rs` (plan/apply por target, ownership, conflictos, remociones seguras, cancelación, compatibilidad de manifiesto) |
| `tools` — `src/tools/{mod,pi_psql/mod}.rs` | `DEFAULT_CATALOG`, `ToolCatalogEntry`, `ToolStatus`, `ToolItem`, `install_tool`, `install_tool_with`, `install_tool_at_controlled`, `tool_status`, primitiva rename no-replace Linux/Windows | `tools::tests::*` y smoke `tests/tools_install_smoke.rs` (ignorado, red, solo Linux) |
| `models` — `src/models.rs` | `Discovery`, `discover_models`, `discover_models_controlled`, `parse_model_catalog`, `parse_models` | `models::tests::*` (catálogo/CLI fallback, cancelación, timeouts, EOF, Windows shim) |
| `operation` — `src/operation.rs` | `CancelToken`, `OperationReport`, `Progress`, `Finish` | `operation::tests::*` |
| `workflows` — `src/workflows.rs` | `read_checkout`, `apply_checkout`, `list_canonical_agents`, `save_agent`, `plan_then_apply_agents_safe[_controlled]`, `plan_then_apply_skills[_controlled]` | `workflows::tests::*` (checkout ready/stale/empty, apply/repoint, safe-sync, rename-then-save) |
| Backend web — `spikes/tauri-angular/src-tauri/src/` | 14 comandos HTTP/SSE (`settings_status`, `list_agents`, `apply_checkout`, editor CRUD, `op_*`, plan, tools, permissions), `web::serve`, `select_dist_dir`/`validate_args` | `lib.rs` tests de composición, `jobs.rs` tests de registry, `web::tests::*` de seguridad/SSE/estático/instancia; `web_main.rs` tests de dist y argumentos |

## Invariantes transversales conservados

- **Checkout único:** validación fail-closed; `Paths::with_settings` re-apunta
  solo al checkout `Ready`; nunca se infiere silenciosamente desde cwd.
- **Escrituras seguras:** temp+rename para archivos; manifest `state.json`;
  guardas de ownership y stale hash; rename de agentes no atómico sin rollback
  automático.
- **Skills/Tools:** tree hash y no-replace en skills; tools install-only sin
  sobrescribir conflictos; `pi-psql` externo no se toca salvo ownership.
- **Contrato web:** loopback `127.0.0.1`, same-origin estricto, POST JSON, sin
  CORS, CSP restrictiva, SSE con secuencia monótona e instancia de proceso.
- **Instalación:** binario único `agenthd` + assets `share/agenthd/web`;
  instalador no borra ejecutables antiguos ni datos de usuario.

## Límites actuales

- Fallos preexistentes documentados: baseline de `starter_fixture` por cambios
  locales de `agents/*.md`; tests Windows que esperan separador `/`; timeout de
  discover; asserts `static-template` CRLF del frontend.
- `package-arch.test.mjs` requiere entorno POSIX/GNU (tar/mv/gzip/bash) y
  permisos de symlink; el runner Windows nativo no satisface todo el harness.
- No hay TUI, launcher desktop, IPC Tauri ni `--repo` CLI en la arquitectura
  vigente; las referencias históricas a esos elementos quedan en
  `spikes/tauri-angular/EVIDENCE.md` y el historial Git.
