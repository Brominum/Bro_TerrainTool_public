# Terrain Tool 1.0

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

## License

MIT. See LICENSE.
