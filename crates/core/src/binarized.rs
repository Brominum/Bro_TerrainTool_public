//! Hook for the readers of binarized files: the ODOL P3D and the OPRW WRP.
//! BI asks tool developers to not publish the source code of tools that read binarized models and maps. Thus Terrain Tool does not
//! read these files: they give the error `NOT_SUPPORTED`, and ODOL models come from the glTF export of the Arma 3 Tools (see gltf.rs).
use crate::p3d::{Mesh, Odol};
use crate::wrp::Wrp;
use std::sync::OnceLock;

/// Error text when the tool must read a binarized file and no reader is registered.
pub const NOT_SUPPORTED: &str = "Terrain Tool cannot read binarized files (ODOL P3D, OPRW WRP)";

/// The readers for binarized files.
pub trait Reader: Send + Sync {
	/// Read the ODOL header and find the byte range of each LOD.
	fn read_odol(&self, b: &[u8]) -> Result<Odol, String>;
	/// Read one ODOL LOD and make a mesh. The positions are centered (the binarizer shift is not added).
	fn odol_lod(&self, b: &[u8], o: &Odol, lod: usize) -> Result<Mesh, String>;
	/// Read a binarized WRP. The result is an editable WRP: `write()` gives an 8WVR file.
	fn read_oprw(&self, b: &[u8]) -> Result<Wrp, String>;
}

static READER: OnceLock<&'static dyn Reader> = OnceLock::new();

/// Register the readers. Call this one time at the start of the program. A second call has no effect.
pub fn set(r: &'static dyn Reader) {
	let _ = READER.set(r);
}

/// True when a reader for binarized files is registered.
pub fn available() -> bool {
	READER.get().is_some()
}

/// The registered readers, or the error `NOT_SUPPORTED`.
pub(crate) fn reader() -> Result<&'static dyn Reader, String> {
	READER.get().copied().ok_or_else(|| NOT_SUPPORTED.to_string())
}
