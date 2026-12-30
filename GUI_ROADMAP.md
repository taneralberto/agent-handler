# Hoja de ruta GUI — estado actual y handoff

Actualizado en Unidad 3. La arquitectura activa es **solo web**: Angular 22 +
Axum en un único binario `agenthd`, servido en loopback
`http://127.0.0.1:14721` (`AGENTHD_WEB_PORT` configurable). Tauri, la TUI, el
launcher desktop y los binarios `agenthd-web`/`agenthd-gui` están retirados.

## Estado actual

- **Unidad 1 (completada):** eliminado Tauri/desktop/IPC del crate
  `spikes/tauri-angular/src-tauri`; el frontend usa solo HTTP/SSE y el backend
  Axum conserva los contratos y la seguridad loopback/same-origin.
- **Unidad 2 (completada):** eliminados TUI y launcher raíz (`src/app`,
  `src/main.rs`, `src/launcher.rs`, `tests/cli_launch.rs`) y sus dependencias.
  La biblioteca raíz `agenthd` conserva dominio y workflows. Único binario:
  `agenthd` desde `spikes/tauri-angular/src-tauri`; rechaza argumentos no
  soportados (incluido `--repo`) antes de arrancar. `Paths::from_env` usa
  `USERPROFILE` como fallback de `HOME` en Windows.
- **Unidad 3 (esta unidad):** `scripts/install.mjs` y `packaging/arch` adaptados
  al binario único + assets Angular en `<prefix>/share/agenthd/web`; documentación
  activa actualizada; instalador no borra ejecutables antiguos ni datos.
  Validación real aislada con `--root` temporal y pendientes de entorno Arch en
  el reporte de la unidad.

## Contrato operativo vigente

- Desarrollo: `npm run web` desde la raíz (compila Angular y lanza `agenthd`
  con `AGENTHD_WEB_DIST` apuntando al `dist/` real).
- Instalación: `npm run install:global` o
  `npm run install:global -- --root <prefix>`.
  - Binario: `<prefix>/bin/agenthd(.exe)`.
  - Assets: `<prefix>/share/agenthd/web/`.
  - Precedencia de root: `--root > CARGO_INSTALL_ROOT > CARGO_HOME > $HOME/.cargo`.
  - `--force` se reenvía al único `cargo install` y sustituye solo
    `agenthd(.exe)`; sin `--force` Cargo puede rechazar por conflicto. No toca
    otros binarios ni datos. Se rechazan symlink/junction en
    `share/agenthd/web`, hardlinks destino y solapamientos raíz/dist antes de
    npm/cargo.
  - El instalador nunca borra `agenthd-gui`/`agenthd-web` antiguos, datos de
    usuario ni settings/state de `agenthd`.
- Resolución de assets: `AGENTHD_WEB_DIST` explícito en desarrollo; si falta,
  `<prefix>/bin/agenthd` -> `<prefix>/share/agenthd/web` (no cwd).
- URL local: `http://127.0.0.1:14721` (loopback only).
- Configuración del checkout: desde Settings de la UI web. `--repo`, `tui`,
  `gui` y argumentos posicionales quedan obsoletos y el binario web los rechaza.

## Migración resumida

1. Stops anteriores (`agenthd`, `agenthd gui`, `agenthd tui`, `agenthd-web`,
   `agenthd-gui`) y `npm run tauri ...` son comandos obsoletos.
2. Actualizar con `npm run install:global` (o `--root` para prefijo portable).
3. Lanzar `<prefix>/bin/agenthd` y abrir `http://127.0.0.1:14721`.
4. Configurar el checkout en Settings; conservar `~/.agenthd` y los datos de
   usuario existentes. Los ejecutables antiguos pueden quedar en el prefijo: el
   instalador no los destruye.

## Validación automatizada y pendientes

- Tests de dominio: `cargo test --lib --locked --offline` en la raíz
  (biblioteca `agenthd`).
- Frontend/backend web: `npm run build`, `npm run test:unit`,
  `cargo check --manifest-path spikes/tauri-angular/src-tauri/Cargo.toml --locked --offline`,
  `cargo test --manifest-path spikes/tauri-angular/src-tauri/Cargo.toml --lib --locked --offline`.
- Instalador/paquete: `node --test scripts/install.test.mjs`,
  `node --test scripts/package-arch.test.mjs`, `bash -n packaging/arch/PKGBUILD.in`.
- Pendientes: build real `makepkg` del árbol actual en Arch/CachyOS provisionado,
  validación nativa externa y aceptación visual humana. Los fallos CRLF de
  `static-template` y los fallos Rust de separadores/entorno Windows son
  preexistentes y no bloquean esta migración.

## Historial (no vigente)

Las fases D1–D6 anteriores (Tauri + Angular, `agenthd gui`/`agenthd-gui`,
launcher paired, empaquetado paired con `custom-protocol`, GTK/WebKit, TUI con
ratatui/crossterm y sus conteos de tests) quedan conservadas en el historial de
Git, `spikes/tauri-angular/EVIDENCE.md` y documentos históricos. No describen
el runtime actual ni deben usarse como comandos vigentes.
