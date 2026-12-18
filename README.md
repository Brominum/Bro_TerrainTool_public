# Terrain Tool

Terrain Tool is an offline terrain editor for Arma 3 on Windows. It replaces Terrain Builder for terrain editing and export.

## How it is built

- Desktop app (apps\desktop): Tauri 2, React, Three.js, and TypeScript.
- Core (crates): Rust. The core reads and writes the Arma 3 file formats.
- The output is a portable TerrainTool.exe. There is no installer.

## Prerequisites

To use the tool:

- Windows 10 or 11.
- Arma 3 Tools, with the project drive (P:) mounted and the game data extracted to P:\a3.
- Terrain Tool cannot read binarized P3D and WRP files. It exports binarized models (for example the vanilla models) to glTF with binarize_x64.exe of the Arma 3 Tools. Set binarize and a glTF folder in the Settings (Paths).

To build the tool:

- Rust (rustup.rs).
- Node.js LTS.

## Build

- Run the tests: cargo test --release
- Run the desktop app: in apps\desktop, run npm install, then npm run tauri dev.
- Build the portable exe: in apps\desktop, run npm run tauri build. The file is target\release\TerrainTool.exe. run.bat does this and starts the exe.

## License & Disclaimers

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see the [LICENSE](LICENSE) file for the full license text and [NOTICE](NOTICE) for additional Section 7 terms.

### Arma 3 EULA & Non-Affiliation Disclaimer
* **No Affiliation:** `Bro_TerrainTool` is an independent community tool and is not affiliated with, endorsed by, or supported by Bohemia Interactive a.s. "Arma 3" is a trademark of Bohemia Interactive a.s.
* **Authorized Use Only:** This tool is intended solely for legitimate Arma 3 terrain development in compliance with the [Bohemia Interactive End User License Agreement (EULA)](https://www.bohemia.net/community/licenses). The author does not support, condone, or accept responsibility for any third-party forks, modifications, or uses that violate Bohemia Interactive's EULA or intellectual property rights.
* **Modified Forks:** Any third-party fork or derivative version of this software is solely the responsibility of its distributor and must be clearly marked as modified under the terms of the GPL-3.0.
