//! Binarized files: the ODOL P3D and the OPRW WRP.
//! Terrain Tool does not read these files: they give the error `NOT_SUPPORTED`, and ODOL models come from the glTF export of the
//! Arma 3 Tools (see gltf.rs).
use crate::p3d::{Mesh, Odol};
use crate::wrp::Wrp;

/// Error text when the tool must read a binarized file.
pub const NOT_SUPPORTED: &str = "Terrain Tool cannot read binarized files (ODOL P3D, OPRW WRP)";

/// The ODOL header (see `p3d::read_odol`), or the error `NOT_SUPPORTED`.
pub(crate) fn read_odol(_b: &[u8]) -> Result<Odol, String> {
	Err(NOT_SUPPORTED.into())
}

/// One ODOL LOD (see `p3d::odol_lod`), or the error `NOT_SUPPORTED`.
pub(crate) fn odol_lod(_b: &[u8], _o: &Odol, _lod: usize) -> Result<Mesh, String> {
	Err(NOT_SUPPORTED.into())
}

/// A binarized WRP (see `wrp::read`), or the error `NOT_SUPPORTED`.
pub(crate) fn read_oprw(_b: &[u8]) -> Result<Wrp, String> {
	Err(NOT_SUPPORTED.into())
}
