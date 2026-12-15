//! Satellite blend: a staging layer over the satellite image (Paint tab). Each mask layer gives the ground texture of its layers.cfg
//! entry, with its own opacity and blend mode, and the staging layer has one opacity for all. The 2D and 3D views show it over the
//! satellite image (see `composite`). Apply paints it into the image as one undo step. The layer keeps no pixels: a pixel comes from the
//! satellite image, the mask, and the textures when the view or Apply needs it, so a change of a setting shows at once.
use crate::mask::Mask;
use crate::sat::{Sat, Texture};
use crate::tilestore::Rect;
use std::sync::Arc;

/// How the texture of a mask layer goes on the satellite pixel.
#[derive(Clone, Copy, PartialEq, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
	/// The texture color.
	Normal,
	/// Satellite times texture: darker.
	Multiply,
	/// Contrast: dark satellite parts get darker, light parts lighter, with the texture.
	Overlay,
	/// A gentle overlay.
	SoftLight,
	/// The satellite color with the light and dark of the texture (the texture brightness divided by its mean brightness).
	Detail,
	/// The texture color with the brightness of the satellite (the texture divided by its mean brightness, times the satellite brightness).
	Color,
}

/// The blend of one mask layer (palette index).
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct LayerBlend {
	/// 0 to 1. 0: the layer does not change the image.
	pub opacity: f32,
	pub mode: Mode,
}

pub struct MaskBlend {
	layers: Vec<LayerBlend>,
	opacity: f32,
	repeat: f64,
	/// The texture of each palette index at each preview level: level 0 has one repeat in `repeat` pixels, each next level half the size.
	tex: Vec<Option<Vec<Texture>>>,
	/// The mean brightness of each texture (0 to 1).
	mean: Vec<f32>,
}

const LUM: [f32; 3] = [0.299, 0.587, 0.114];

fn lum(c: [f32; 3]) -> f32 {
	c[0] * LUM[0] + c[1] * LUM[1] + c[2] * LUM[2]
}

impl MaskBlend {
	/// `textures`: the texture of each palette index at the size of one repeat (`repeat` pixels), None without a texture.
	pub fn new(textures: &[Option<Arc<Texture>>], layers: Vec<LayerBlend>, opacity: f32, repeat: f64) -> MaskBlend {
		let repeat = repeat.max(1.0);
		let tex: Vec<Option<Vec<Texture>>> = textures
			.iter()
			.map(|t| {
				let t = t.as_ref()?;
				let mut levels = vec![t.resized(t.width)];
				let mut size = t.width;
				while size > 1 && levels.len() < 16 {
					size = size.div_ceil(2);
					levels.push(t.resized(size));
				}
				Some(levels)
			})
			.collect();
		let mean = tex
			.iter()
			.map(|t| {
				let Some(t) = t.as_ref().and_then(|l| l.last()) else { return 0.5 };
				let n = (t.rgb.len() / 3).max(1) as f32;
				let sum = t.rgb.chunks_exact(3).fold([0f32; 3], |s, p| [s[0] + p[0] as f32, s[1] + p[1] as f32, s[2] + p[2] as f32]);
				lum(sum.map(|v| v / n / 255.0)).max(0.02)
			})
			.collect();
		MaskBlend { layers, opacity: opacity.clamp(0.0, 1.0), repeat, tex, mean }
	}

	/// The new color of a satellite pixel `s` at image pixel (x, y) on the mask layer `layer`, with the texture of a preview level.
	/// None: no change.
	#[inline]
	fn pixel(&self, s: [u8; 3], x: u32, y: u32, layer: u8, level: u32) -> Option<[u8; 3]> {
		let lb = self.layers.get(layer as usize)?;
		let a = lb.opacity.clamp(0.0, 1.0) * self.opacity;
		if a <= 0.0 {
			return None;
		}
		let levels = self.tex.get(layer as usize)?.as_ref()?;
		let t = &levels[(level as usize).min(levels.len() - 1)];
		let (u, v) = (((x as f64 / self.repeat).fract() * t.width as f64) as usize, ((y as f64 / self.repeat).fract() * t.height as f64) as usize);
		let i = (v.min(t.height - 1) * t.width + u.min(t.width - 1)) * 3;
		let tc = [t.rgb[i] as f32 / 255.0, t.rgb[i + 1] as f32 / 255.0, t.rgb[i + 2] as f32 / 255.0];
		let sc = s.map(|c| c as f32 / 255.0);
		let mean = self.mean[layer as usize];
		let r: [f32; 3] = match lb.mode {
			Mode::Normal => tc,
			Mode::Multiply => [0, 1, 2].map(|c| sc[c] * tc[c]),
			Mode::Overlay => [0, 1, 2].map(|c| if sc[c] < 0.5 { 2.0 * sc[c] * tc[c] } else { 1.0 - 2.0 * (1.0 - sc[c]) * (1.0 - tc[c]) }),
			Mode::SoftLight => [0, 1, 2].map(|c| (1.0 - 2.0 * tc[c]) * sc[c] * sc[c] + 2.0 * tc[c] * sc[c]),
			Mode::Detail => {
				let k = lum(tc) / mean;
				sc.map(|c| c * k)
			}
			Mode::Color => {
				let k = lum(sc) / mean;
				tc.map(|c| c * k)
			}
		};
		Some([0, 1, 2].map(|c| ((sc[c] + (r[c].clamp(0.0, 1.0) - sc[c]) * a) * 255.0).round().clamp(0.0, 255.0) as u8))
	}

	/// The mask layer at a pixel of an image of `img` (width, height). A mask of another size is scaled to the image.
	#[inline]
	fn layer_at(mask: &Mask, img: [u32; 2], x: u32, y: u32) -> u8 {
		let (mx, my) = ((x as u64 * mask.width as u64 / img[0] as u64) as u32, (y as u64 * mask.height as u64 / img[1] as u64) as u32);
		mask.get(mx.min(mask.width - 1), my.min(mask.height - 1))
	}

	/// Blend RGBA pixels of `Sat::region` (level, x, y, w, h) for the preview. A level pixel uses the mask and the texture at its center.
	/// The rows go to all CPU cores for a large region.
	pub fn composite(&self, rgba: &mut [u8], level: u32, x: u32, y: u32, w: u32, h: u32, img: [u32; 2], mask: &Mask) {
		let half = (1u32 << level) / 2;
		let row = |j: u32, px: &mut [u8]| {
			let fy = ((y + j) << level) + half;
			if fy >= img[1] {
				return;
			}
			for i in 0..w {
				let fx = ((x + i) << level) + half;
				if fx >= img[0] {
					continue;
				}
				let o = i as usize * 4;
				let s = [px[o], px[o + 1], px[o + 2]];
				if let Some(n) = self.pixel(s, fx, fy, Self::layer_at(mask, img, fx, fy), level) {
					px[o..o + 3].copy_from_slice(&n);
				}
			}
		};
		let stride = w as usize * 4;
		if stride == 0 {
			return;
		}
		let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
		if (w as usize * h as usize) < 1 << 16 || threads < 2 {
			for (j, px) in rgba.chunks_mut(stride).enumerate().take(h as usize) {
				row(j as u32, px);
			}
			return;
		}
		let band = (h as usize).div_ceil(threads).max(1);
		std::thread::scope(|sc| {
			for (k, part) in rgba[..stride * h as usize].chunks_mut(stride * band).enumerate() {
				let row = &row;
				sc.spawn(move || {
					for (j, px) in part.chunks_mut(stride).enumerate() {
						row((k * band + j) as u32, px);
					}
				});
			}
		});
	}

	/// Paint the blend into the satellite image (one undo step), on all CPU cores. Returns the changed area.
	pub fn apply(&self, sat: &mut Sat, mask: &Mask) -> Option<Rect> {
		let img = [sat.width, sat.height];
		sat.end_step();
		let r = sat.s.apply_par([0, 0, img[0] as i64, img[1] as i64], |x, y, cur, _, out| {
			let Some(n) = self.pixel([cur[0], cur[1], cur[2]], x, y, Self::layer_at(mask, img, x, y), 0) else { return false };
			out.copy_from_slice(&n);
			true
		});
		if let Some(d) = r {
			sat.changed(d);
		}
		sat.end_step();
		r
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn tex(rgb: [u8; 3]) -> Option<Arc<Texture>> {
		Some(Arc::new(Texture { width: 4, height: 4, rgb: rgb.repeat(16) }))
	}

	#[test]
	fn layers_blend_with_their_mode_and_opacity() {
		let mask = Mask::from_fn(8, 4, vec![[0; 3], [255; 3], [9; 3]], |x, _| (x / 3) as u8);
		let mut sat = Sat::from_fn(8, 4, |_, _| [100, 100, 100]);
		let layers = vec![
			LayerBlend { opacity: 1.0, mode: Mode::Normal },
			LayerBlend { opacity: 0.5, mode: Mode::Normal },
			LayerBlend { opacity: 0.0, mode: Mode::Normal },
		];
		let b = MaskBlend::new(&[tex([200, 0, 0]), tex([0, 0, 200]), tex([0, 200, 0])], layers, 1.0, 4.0);
		// The preview: layer 0 is the texture, layer 1 half of it, layer 2 does not change.
		let mut px = sat.region(0, 0, 0, 8, 1);
		b.composite(&mut px, 0, 0, 0, 8, 1, [8, 4], &mask);
		assert_eq!(&px[0..3], &[200, 0, 0]);
		assert_eq!(&px[4 * 4..4 * 4 + 3], &[50, 50, 150]);
		assert_eq!(&px[7 * 4..7 * 4 + 3], &[100, 100, 100]);
		// Apply: the same colors, one undo step.
		b.apply(&mut sat, &mask).unwrap();
		assert_eq!(sat.get(0, 2), [200, 0, 0]);
		assert_eq!(sat.get(4, 2), [50, 50, 150]);
		assert_eq!(sat.get(7, 2), [100, 100, 100]);
		sat.undo();
		assert_eq!(sat.get(0, 2), [100, 100, 100]);
	}

	#[test]
	fn detail_keeps_the_satellite_color() {
		// A texture with one dark and three light pixels in each row: Detail makes the satellite darker and lighter, the hue stays.
		let t = Texture { width: 4, height: 1, rgb: [[40, 40, 40], [120, 120, 120], [120, 120, 120], [120, 120, 120]].concat() };
		let b = MaskBlend::new(&[Some(Arc::new(t))], vec![LayerBlend { opacity: 1.0, mode: Mode::Detail }], 1.0, 4.0);
		let dark = b.pixel([100, 50, 20], 0, 0, 0, 0).unwrap();
		let light = b.pixel([100, 50, 20], 1, 0, 0, 0).unwrap();
		assert!(dark[0] < 100 && light[0] > 100, "{dark:?} {light:?}");
		assert!(dark[0] > dark[1] && dark[1] > dark[2]);
	}
}
