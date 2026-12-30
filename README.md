# agenthd

`agenthd` administra definiciones de agentes (y skills/tools asociados) bajo un
checkout controlado por el usuario y las sincroniza de forma segura hacia
OpenCode y Pi. La interfaz vigente es una **aplicación web local** (Angular 22
+ backend Axum + SSE) servida por un **único binario `agenthd`** en loopback.

El checkout canónico vive en disco y se configura desde la pantalla Settings de
la UI; no hay modo Local/Compare ni copia oculta del checkout.

## Migración a solo web (Unidades 1–3)

La arquitectura anterior TUI + Tauri/desktop fue retirada:

- Eliminados TUI (`ratatui`/`crossterm`), launcher desktop raíz, IPC Tauri,
  `@tauri-apps/*`, `agenthd-gui`, `agenthd-web`, `tauri.conf.json`,
  capabilities e iconos Tauri.
- Se conserva la biblioteca de dominio `agenthd` (`agent`, `store`, `workflows`,
  `models`, `tools`, `operation`).
- Único ejecutable: `agenthd`, construido desde
  `spikes/tauri-angular/src-tauri` con `--bin agenthd`.
- Las rutas físicas `spikes/tauri-angular/` y `src-tauri/` se mantienen por
  compatibilidad operativa aunque el nombre contenga “tauri”.

Comandos y contratos **obsoletos**:

```sh
agenthd gui                 # obsoleto (no existe agenthd-gui)
agenthd tui                 # obsoleto (no hay TUI)
agenthd --repo <path>       # obsoleto: el binario web rechaza argumentos
agenthd-web                 # obsoleto (renombrado a agenthd)
agenthd-gui                 # obsoleto
npm run tauri dev|build     # obsoleto (sin Tauri)
cargo install --path .      # obsoleto para instalar la app web
```

El binario web no acepta argumentos CLI: cualquier argumento (`--repo`,
`--repo=...`, posicionales) se rechaza antes de arrancar con error claro y
código distinto de cero. El checkout se cambia en **Settings** dentro de la UI.

## URL y uso

- Desarrollo desde la raíz:

  ```sh
  npm run web
  ```

  Compila Angular y lanza `scripts/run-web.mjs`, que ejecuta el binario `agenthd`
  con `AGENTHD_WEB_DIST` apuntando a
  `spikes/tauri-angular/dist/agenthd-tauri-angular-spike/browser`.

- Abrir en el navegador: **`http://127.0.0.1:14721`**.
  - `AGENTHD_WEB_PORT` cambia el puerto.
  - El servidor escucha solo en `127.0.0.1` (nunca `0.0.0.0`).
  - `AGENTHD_WEB_DIST` es un override explícito de desarrollo; si no se define,
    el binario resuelve los assets respecto al ejecutable:
    `<prefix>/bin/agenthd(.exe)` -> `<prefix>/share/agenthd/web` (no desde cwd).

- Instalación en prefijo de usuario:

  ```sh
  npm run install:global
  # Prefijo portable / aislado:
  npm run install:global -- --root /absolute/path/to/prefix
  ```

  El instalador construye Angular, instala el único binario en
  `<prefix>/bin/agenthd(.exe)` y copia los assets browser en
  `<prefix>/share/agenthd/web/`. Después:

  ```sh
  <prefix>/bin/agenthd
  # abrir http://127.0.0.1:14721
  ```

## Instalador

`scripts/install.mjs` (invocado por `npm run install:global`) es un orquestador
local, no `npm install -g`, no requiere `sudo` y no publica paquetes.

- Orden de resolución de root:
  `--root > CARGO_INSTALL_ROOT > CARGO_HOME > $HOME/.cargo`
  (los valores vacíos se ignoran).
- Flags: `--root <dir>`, `--root=<dir>`, `--force`, `--help`/`-h`.
  `--root ''`, `--root` sin valor, duplicados y argumentos desconocidos se
  rechazan antes de ejecutar npm/cargo.
- `--force` se reenvía al único `cargo install --path
  spikes/tauri-angular/src-tauri --locked --bin agenthd --root <prefix>` y
  sustituye únicamente el binario `agenthd(.exe)` de destino gestionado por
  este crate; no toca otros binarios (por ejemplo antiguos `agenthd-gui` o
  `agenthd-web`) ni datos. Sin `--force`, Cargo puede rechazar la instalación
  con un conflicto de sobrescritura si el `agenthd(.exe)` existente no coincide
  con lo que Cargo instalaría; en ese caso hay que repetir con `--force`.
- Los assets se copian a `<prefix>/share/agenthd/web`; se sobrescriben archivos
  regulares con el mismo nombre, pero **no se borran** archivos obsoletos ni
  datos. Se rechazan componentes symlink/junction en `share/agenthd/web` y
  subdirectorios, destinos con `nlink > 1` (hardlinks) y raíces dentro de
  `dist` Angular o solapadas con el origen (incluidos aliases existentes) antes
  de ejecutar npm/cargo.
- El instalador nunca lanza el servidor, nunca escribe `settings.json`/`state.json`
  de `agenthd` y **no elimina** ejecutables antiguos como `agenthd-gui` o
  `agenthd-web` que puedan existir en el prefijo. Si ya no se usan, pueden
  retirarse manualmente por el usuario.
- La atomicidad no está prometida; cualquier fallo npm/cargo/assets aborta con
  fase, ruta y código.

Requisitos: Node.js/npm con Angular 22 (`^22.22.3 || ^24.15.0 || >=26.0.0`),
Rust/cargo en `PATH`. En Windows el binario usa `USERPROFILE` como fallback de
`HOME` si `HOME` falta o está vacío. No requiere GTK/WebKit ni Tauri WebView2.

## Flujo de dominio y salvaguardas

- **Checkout:** ruta absoluta, existente, directorio, con subdirectorio
  `agents/` y sin symlink; un checkout inválido/movido es error explícito.
- **Settings:** la UI valida y persiste el checkout con el mismo workflow de la
  biblioteca; errores de validación se muestran sin pérdida silenciosa.
- **Agentes:** carga/edición/alta/rename/delete sobre el checkout configurado,
  con `prior_hash` SHA-256 y rechazo de escrituras obsoletas; rename no atómico
  sin rollback automático.
- **Sync OpenCode/Pi:** plan/apply por target con ownership en `state.json`,
  preservando destinos no propios o modificados; conflictos requieren acción
  explícita; los fallos parciales se conservan y reportan.
- **Skills:** sincronización por árbol completo con hash determinista, rechazo
  de symlinks, `SKILL.md` con nombre coincidente y sin force-overwrite.
- **Tools:** instalación de catálogo incorporado (`pi-psql`) solo si el destino
  está ausente; verificación de pin SHA y sin shell/interpolación.
- **Jobs largos:** cancelación cooperativa en checkpoints seguros, snapshots
  retenidos con `seq` monótono, eventos SSE reanudables y recuperación por
  `op_current`/`op_status`; sin rollback automático.
- **Seguridad web:** mismo origen (`Host` loopback y `Origin` exactos,
  `Sec-Fetch-Site`), POST JSON, sin CORS/preflight, CSP restrictiva,
  `X-Frame-Options: DENY`, estáticos contenidos en dist e identificación de
  instancia para bloquear acciones tras un reinicio del servidor.

## Rutas de datos

| Propósito | Ruta |
| --- | --- |
| Settings (checkout configurado) | `$HOME/.agenthd/settings.json` (`%USERPROFILE%\.agenthd\settings.json` si falta HOME en Windows) |
| Manifiesto de ownership | `$HOME/.agenthd/state.json` |
| Agentes canónicos | `<checkout-configurado>/agents/*.md` |
| Skills del checkout | `<checkout-configurado>/skills/<nombre>/` |
| Agentes OpenCode | `$XDG_CONFIG_HOME/opencode/agents/*.md` (fallback `$HOME/.config/opencode/agents/*.md`) |
| Skills OpenCode | `$XDG_CONFIG_HOME/opencode/skills/<nombre>/` (fallback `$HOME/.config/opencode/skills/<nombre>/`) |
| Agentes Pi | `$HOME/.pi/agent/agents/*.md` |
| Assets instalados web | `<prefix>/share/agenthd/web/` |

## Source layout

- `src/agent.rs`, `src/models.rs`, `src/operation.rs`, `src/workflows.rs` —
  dominio compartido y workflows.
- `src/store/` — `Paths`, settings, canónicos, sync y skills.
- `src/tools/` — catálogo e instalación segura de tools.
- `spikes/tauri-angular/src/` — frontend Angular (transporte HTTP/SSE en
  `src/app/transport.ts`).
- `spikes/tauri-angular/src-tauri/src/` — backend Axum (`web.rs`, `jobs.rs`,
  `lib.rs`, `web_main.rs`).
- `spikes/tauri-angular/src-tauri/Cargo.toml` — crate del binario `agenthd`.
- `scripts/install.mjs` — instalador del binario + assets.
- `packaging/arch/` — receta local Arch/CachyOS (snapshot + PKGBUILD).
- `tests/tools_install_smoke.rs` — smoke de red ignorado por defecto.

## Desarrollo y validación

```sh
# Biblioteca raíz
cargo check --lib --locked --offline
cargo test --lib --locked --offline

# Crate web / binario único
cargo check --manifest-path spikes/tauri-angular/src-tauri/Cargo.toml --locked --offline
cargo build --manifest-path spikes/tauri-angular/src-tauri/Cargo.toml --locked --offline --bin agenthd
cargo test --manifest-path spikes/tauri-angular/src-tauri/Cargo.toml --lib --locked --offline
cargo test --manifest-path spikes/tauri-angular/src-tauri/Cargo.toml --bin agenthd --locked --offline

# Frontend y scripts
cd spikes/tauri-angular
npm run build
npm run test:unit
cd ../..
node --test scripts/install.test.mjs
node --test scripts/package-arch.test.mjs
bash -n packaging/arch/PKGBUILD.in
```

Límites conocidos en este checkout Windows: asserts `static-template` del
frontend fallan por CRLF en `app.component.html`; algunos tests Rust esperan
separadores `/` o tiempos de discover más holgados; `starter_fixture` tiene dos
asserts de baseline desalineados con los `agents/*.md` locales. El harness de
`package-arch.test.mjs` requiere GNU tar/mv/gzip, bash POSIX y permisos de
symlink. La validación real `makepkg` del árbol actual queda pendiente de un
entorno Arch/CachyOS provisionado.

## Historial (no vigente)

La TUI anterior (ratatui/crossterm), el launcher `agenthd gui`/`agenthd-gui`,
Tauri v2 + `custom-protocol`, el empaquetado paired CLI + GUI, GTK/WebKit y las
métricas de tests antiguas quedan conservados únicamente como historial en Git,
`spikes/tauri-angular/EVIDENCE.md`, `packaging/arch/` (secciones históricas) y
el handoff de `GUI_ROADMAP.md`. No son comandos ni contratos vigentes.

## Out of scope

Local mode, Compare/import/export, modo proyecto-local, runner de agentes,
historial/rollback, catálogo remoto, mouse, temas, localización, watching en
background, publicación AUR o instalación automática del host.
