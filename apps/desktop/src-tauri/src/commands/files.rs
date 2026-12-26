//! Commands that read and write files, and the settings of the core.
use crate::*;

/// For each path: the file or folder exists.
#[tauri::command(async)]
pub(crate) fn paths_exist(paths: Vec<String>) -> Vec<bool> {
	paths.iter().map(|p| Path::new(p).exists()).collect()
}

/// Make a folder and the folders above it. No error when it is there already.
#[tauri::command(async)]
pub(crate) fn make_folder(path: String) -> Result<(), String> {
	std::fs::create_dir_all(&path).map_err(|e| format!("{path}: {e}"))
}

/// For each path: the time of the last change in ms, or null when there is no such file.
#[tauri::command(async)]
pub(crate) fn file_times(paths: Vec<String>) -> Vec<Option<u64>> {
	let time = |p: &String| Some(std::fs::metadata(p).ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64);
	paths.iter().map(time).collect()
}

/// Write a shapefile set (SHP, SHX, DBF, CPG). The coordinates are as the UI gives them (TB coordinates).
#[tauri::command]
pub(crate) async fn shp_write(path: String, kind: shp::Kind, shapes: Vec<shp::Shape>) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || shp::write(Path::new(&path), kind, &shapes)).await.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
pub(crate) struct ShpFile {
	kind: shp::Kind,
	shapes: Vec<shp::Shape>,
}

/// Read a shapefile and its DBF.
#[tauri::command]
pub(crate) async fn shp_read(path: String) -> Result<ShpFile, String> {
	tauri::async_runtime::spawn_blocking(move || shp::read(Path::new(&path)).map(|(kind, shapes)| ShpFile { kind, shapes }))
		.await
		.map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
pub(crate) struct RoadsLib {
	types: Vec<roads::RoadType>,
	warnings: Vec<String>,
}

/// Read a RoadsLib.cfg (the road types of the roads shapefile).
#[tauri::command]
pub(crate) async fn roads_read(path: String) -> Result<RoadsLib, String> {
	let text = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
	let (types, warnings) = roads::parse(&text).map_err(|e| format!("{path}: {e}"))?;
	Ok(RoadsLib { types, warnings })
}

/// Read a file as bytes. With `len`: only `len` bytes from `offset` (a large file comes in parts, see `readBytes` in data.ts).
#[tauri::command]
pub(crate) async fn read_bytes(path: String, offset: Option<u64>, len: Option<u64>) -> Result<Response, String> {
	work(move || {
		let err = |e: std::io::Error| format!("{path}: {e}");
		let Some(len) = len else {
			return std::fs::read(&path).map_err(err);
		};
		let mut f = std::fs::File::open(&path).map_err(err)?;
		std::io::Seek::seek(&mut f, std::io::SeekFrom::Start(offset.unwrap_or(0))).map_err(err)?;
		let mut b = Vec::new();
		std::io::Read::read_to_end(&mut std::io::Read::take(f, len), &mut b).map_err(err)?;
		Ok(b)
	})
	.await
}

/// False when the IPC of this session is in the slow JSON mode (see `body_bytes`). The UI sends one byte as raw bytes.
#[tauri::command]
pub(crate) fn ipc_fast(request: tauri::ipc::Request<'_>) -> bool {
	matches!(request.body(), tauri::ipc::InvokeBody::Raw(_))
}

/// Write the request body to a file (temporary file, then rename). The path is in the header `path` (URI-encoded).
/// A large file comes in parts (see `writeBytes` in data.ts): the header `part` is `first`, `next`, or `last`. The parts go into the
/// temporary file. The last part renames it.
#[tauri::command]
pub(crate) async fn write_bytes(request: tauri::ipc::Request<'_>) -> Result<(), String> {
	let body = body_bytes(&request)?;
	let bytes: &[u8] = &body;
	let path = request.headers().get("path").and_then(|v| v.to_str().ok()).ok_or("write_bytes needs the header path")?;
	let path = percent_decode(path);
	let Some(part) = request.headers().get("part").and_then(|v| v.to_str().ok()) else {
		return write_atomic(Path::new(&path), bytes);
	};
	let tmp = format!("{path}.tmp");
	let err = |e: std::io::Error| format!("{path}: {e}");
	let first = part == "first";
	let mut f = std::fs::OpenOptions::new().create(true).write(true).append(!first).truncate(first).open(&tmp).map_err(err)?;
	std::io::Write::write_all(&mut f, bytes).map_err(err)?;
	drop(f);
	if part == "last" {
		std::fs::rename(&tmp, &path).map_err(err)?;
	}
	Ok(())
}

/// Read an object text file (TB import). TB writes ANSI text. Each byte becomes one character (Latin-1), so that the export can write the same bytes again.
#[tauri::command]
pub(crate) async fn read_text(path: String) -> Result<String, String> {
	let b = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
	Ok(b.iter().map(|&c| c as char).collect())
}

/// Write an object text file (TB export). Each character becomes one byte (Latin-1). A character above 255 is an error.
#[tauri::command]
pub(crate) async fn write_text(path: String, text: String) -> Result<(), String> {
	let b = text
		.chars()
		.map(|c| u8::try_from(c).map_err(|_| format!("{path}: the character {c:?} is not in the ANSI (Latin-1) range")))
		.collect::<Result<Vec<u8>, String>>()?;
	write_atomic(Path::new(&path), &b)
}


/// binarize_x64.exe and the glTF folder (Settings tab, Paths): the tool reads ODOL models from their glTF export (see gltf.rs).
#[tauri::command]
pub(crate) fn set_gltf(binarize: String, folder: String) {
	gltf::set(&binarize, &folder);
}

/// An error when the binarize of the settings cannot export models (for example an old version of the Arma 3 Tools).
#[tauri::command(async)]
pub(crate) fn check_gltf() -> Result<(), String> {
	gltf::check()
}

/// The work drive root (Settings tab, Paths): textures and materials that no model folder has come from their game path on it.
#[tauri::command]
pub(crate) fn set_work_root(root: String) {
	objdb::set_work_root(&root);
}

/// binarize_x64.exe of the Arma 3 Tools in Steam, for an empty binarize setting. Empty when it is not there.
#[tauri::command]
pub(crate) fn default_binarize() -> String {
	gltf::find_binarize().map(|p| p.display().to_string()).unwrap_or_default()
}
