# Matriz de validación — paquete Arch `agenthd` web

Actualizado en Unidad 3 (solo web, sin Tauri/TUI). Esta matriz separa evidencia
actual de evidencia histórica; no es aceptación humana firmada.

## Alcance vigente

El paquete Arch instala `/usr/bin/agenthd`, `/usr/share/agenthd/web/` y
`/usr/share/licenses/agenthd/LICENSE`. La URL local por defecto es
`http://127.0.0.1:14721` (`AGENTHD_WEB_PORT` configurable). No incluye
`agenthd-gui`, `agenthd-web`, Tauri, GTK/WebKit, TUI ni launcher desktop.

## Evidencia de esta unidad

| Comprobación | Entorno | Resultado / límite |
| --- | --- | --- |
| `node --test scripts/install.test.mjs` | Windows, Node 24 | PASS: 34/34; cubre binario único, assets en `share/agenthd/web`, `--root`, `--force` acotado a `agenthd`, no borrar ejecutables/archivos previos, fallos `npm`/`cargo`/assets, rechazo de symlink/junction en componentes y subdirs, hardlinks destino y solapamiento raíz/dist/alias antes de npm |
| `node --test scripts/package-arch.test.mjs` | Windows, Node 24 | Limitado por entorno: requiere GNU `tar`/`mv`/`gzip`, `bash` POSIX y permisos de symlink; el runner nativo Windows no satisface el harness completo. La lógica de snapshot/receta se revisó y `bash -n packaging/arch/PKGBUILD.in` pasa. Reejecutar en Linux/Arch/Git Bash con herramientas GNU. |
| `bash -n packaging/arch/PKGBUILD.in` | Git Bash | PASS |
| `npm run build` / `npm run test:unit` | Windows, Angular 22 / Node 24 | Build PASS; unit 172 pass / 6 fallos preexistentes `static-template` por CRLF en `app.component.html` |
| `cargo check --locked --offline` y `cargo test --lib` | Windows, Rust 1.98 | Check PASS; lib 121 pass / 6 fallos preexistentes de plataforma/entorno ya reportados en Unidad 1 |
| Instalador real aislado con `--root` temporal | Windows, prefijo `C:\Users\taner\AppData\Local\Temp\opencode\agenthd-web-install-qa-20261230-105224` | PASS: `npm run install:global -- --root <QA>` instaló `bin/agenthd.exe` + `share/agenthd/web/{index.html,main-3X737GTK.js,styles-NUD264X4.css}`; smoke aislado `GET /` 200 y `POST /api/settings_status` 200 `empty`; prefijo dejado para QA; sin instalación global |

## Pendiente / límites

- Build real `makepkg --nodeps --noconfirm` del paquete actual en Arch/CachyOS
  queda pendiente de un entorno provisionado; no se ejecutó en este host Windows.
- No se reclama reproducibilidad binaria, clean chroot ni cobertura multiplataforma
  nativa completa.
- Los fallos `static-template` CRLF del frontend y los fallos de tests Rust por
  separadores Windows/entorno son preexistentes y no pertenecen al empaquetado.

## Historial (no vigente)

La evidencia anterior de paquetes paired CLI + GUI Tauri (`gtk3`, `webkit2gtk-4.1`,
`dbus`, `custom-protocol`, `/usr/bin/agenthd-gui`, `--remap-path-prefix` sobre
dos binarios, snapshots `agenthd-arch-remapped`/`agenthd-arch-final` y logs bajo
`/tmp/opencode/`) corresponde a la arquitectura retirada en Unidades 1–3. Se
conserva como historial, no como validación del paquete web actual.
