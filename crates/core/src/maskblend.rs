//! Satellite blend: a staging layer over the satellite image (Paint tab). Each mask layer gives the ground texture of its layers.cfg
//! entry, with its own opacity and blend mode, and the staging layer has one opacity for all. The 2D and 3D views show it over the
//! satellite image (see `composite`). Apply paints it into the image as one undo step. The layer keeps no pixels: a pixel comes from the
//! satellite image, the mask, and the textures when the view or Apply needs it, so a change of a setting shows at once.
//! `LayerColors` is a second staging layer below it, with the same rules: a color change of the whole image and of each mask layer.
use crate::mask::Mask;
use crate::sat::{adjust_rgb, Adjust, Ground, Sat, Texture};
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
	/// The mean color of each texture (0 to 255), and its brightness (0 to 1).
	color: Vec<[f32; 3]>,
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
		let color: Vec<[f32; 3]> = tex.iter().map(|t| t.as_ref().map_or([128.0; 3], |l| Ground::new(&l[0], repeat).mean())).collect();
		let mean = color.iter().map(|c| lum(c.map(|v| v / 255.0)).max(0.02)).collect();
		MaskBlend { layers, opacity: opacity.clamp(0.0, 1.0), repeat, tex, color, mean }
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
		let tc = Ground::with_mean(t, self.repeat, self.color[layer as usize]).at(x, y).map(|v| v / 255.0);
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

	/// Blend RGBA pixels of `Sat::region` for the preview (see the function `composite`).
	pub fn composite(&self, rgba: &mut [u8], level: u32, x: u32, y: u32, w: u32, h: u32, img: [u32; 2], mask: &Mask) {
		composite(rgba, level, [x, y, w, h], img, |s, x, y| self.pixel(s, x, y, layer_at(mask, img, x, y), level));
	}

	/// Paint the blend into the satellite image (see the function `apply`).
	pub fn apply(&self, sat: &mut Sat, mask: &Mask) -> Option<Rect> {
		let img = [sat.width, sat.height];
		apply(sat, |s, x, y| self.pixel(s, x, y, layer_at(mask, img, x, y), 0))
	}
}

/// A color change of the satellite image: `all` for each pixel, then the change of the mask layer of the pixel (palette index). With a
/// soft border, a pixel near a layer border gets a mix of the two changes.
pub struct LayerColors {
	all: Option<Adjust>,
	/// The different changes. The first one is no change. Layers with the same change have the same entry, so there is no border between them.
	changes: Vec<Option<Adjust>>,
	/// The entry in `changes` of each palette index.
	entry: Vec<u8>,
	/// The offsets (image pixels) at which a pixel looks at the mask for the mix. Empty: a sharp border.
	taps: Vec<[i32; 2]>,
}

/// The number of offsets of a soft border. They are on a spiral, so that a border in any direction gets about this number of steps.
/// shortcut: the parts of the mask that are much smaller than the soft border (a third of it) get an uneven mix.
const TAPS: usize = 32;

impl LayerColors {
	/// `soft`: the change of a layer fades out over this number of image pixels on the two sides of its border (0: a sharp border).
	/// None when no value changes a color.
	pub fn new(all: Adjust, layers: Vec<Adjust>, soft: f32) -> Option<LayerColors> {
		let some = |a: Adjust| (a != Adjust::default()).then_some(a);
		let mut changes = vec![None];
		let entry = layers
			.into_iter()
			.map(|a| {
				let a = some(a);
				changes.iter().position(|c| *c == a).unwrap_or_else(|| {
					changes.push(a);
					changes.len() - 1
				}) as u8
			})
			.collect();
		let golden = std::f32::consts::PI * (3.0 - 5f32.sqrt());
		let tap = |i: usize| {
			let (r, a) = (soft * ((i as f32 + 0.5) / TAPS as f32).sqrt(), i as f32 * golden);
			[(r * a.cos()).round() as i32, (r * a.sin()).round() as i32]
		};
		let taps = if soft > 0.0 && changes.len() > 1 { (0..TAPS).map(tap).collect() } else { Vec::new() };
		let c = LayerColors { all: some(all), changes, entry, taps };
		(c.all.is_some() || c.changes.len() > 1).then_some(c)
	}

	/// The new color of a satellite pixel `s` at image pixel (x, y). None: no change.
	#[inline]
	fn pixel(&self, s: [u8; 3], x: u32, y: u32, img: [u32; 2], mask: Option<&Mask>) -> Option<[u8; 3]> {
		let all = self.all.as_ref().map(|a| adjust_rgb(s, a));
		let c = all.unwrap_or(s);
		let Some(mask) = mask else { return all };
		let entry = |x: u32, y: u32| self.entry.get(layer_at(mask, img, x, y) as usize).copied().unwrap_or(0);
		let own = |e: u8| self.changes[e as usize].as_ref().map(|a| adjust_rgb(c, a));
		if self.taps.is_empty() {
			return own(entry(x, y)).or(all);
		}
		let mut near = [0u8; TAPS];
		for (n, t) in near.iter_mut().zip(&self.taps) {
			*n = entry(x.saturating_add_signed(t[0]).min(img[0] - 1), y.saturating_add_signed(t[1]).min(img[1] - 1));
		}
		if near.iter().all(|n| *n == near[0]) {
			return own(near[0]).or(all);
		}
		near.sort_unstable();
		let mut sum = [0.0; 3];
		for part in near.chunk_by(|a, b| a == b) {
			let n = own(part[0]).unwrap_or(c);
			for k in 0..3 {
				sum[k] += n[k] as f32 * part.len() as f32;
			}
		}
		Some(sum.map(|v| (v / TAPS as f32).round() as u8))
	}

	/// Change RGBA pixels of `Sat::region` for the preview (see the function `composite`). Without a mask, only `all` has an effect.
	pub fn composite(&self, rgba: &mut [u8], level: u32, x: u32, y: u32, w: u32, h: u32, img: [u32; 2], mask: Option<&Mask>) {
		composite(rgba, level, [x, y, w, h], img, |s, x, y| self.pixel(s, x, y, img, mask));
	}

	/// Change the satellite image (see the function `apply`).
	pub fn apply(&self, sat: &mut Sat, mask: Option<&Mask>) -> Option<Rect> {
		let img = [sat.width, sat.height];
		apply(sat, |s, x, y| self.pixel(s, x, y, img, mask))
	}
}

/// The mask layer at a pixel of an image of `img` (width, height). A mask of another size is scaled to the image.
#[inline]
fn layer_at(mask: &Mask, img: [u32; 2], x: u32, y: u32) -> u8 {
	if [mask.width, mask.height] == img {
		return mask.get(x, y);
	}
	let (mx, my) = ((x as u64 * mask.width as u64 / img[0] as u64) as u32, (y as u64 * mask.height as u64 / img[1] as u64) as u32);
	mask.get(mx.min(mask.width - 1), my.min(mask.height - 1))
}

/// Change RGBA pixels of `Sat::region` (level, and the area x, y, w, h) with `f(color, image x, image y)`; None is no change. A level
/// pixel uses the image pixel at its center. The rows go to all CPU cores for a large region.
fn composite(rgba: &mut [u8], level: u32, [x, y, w, h]: Rect, img: [u32; 2], f: impl Fn([u8; 3], u32, u32) -> Option<[u8; 3]> + Sync) {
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
			if let Some(n) = f([px[o], px[o + 1], px[o + 2]], fx, fy) {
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

/// Change the whole satellite image with `f(color, x, y)` (one undo step), on all CPU cores. Returns the changed area.
fn apply(sat: &mut Sat, f: impl Fn([u8; 3], u32, u32) -> Option<[u8; 3]> + Sync) -> Option<Rect> {
	let img = [sat.width, sat.height];
	sat.end_step();
	let r = sat.s.apply_par([0, 0, img[0] as i64, img[1] as i64], |x, y, cur, _, out| {
		let Some(n) = f([cur[0], cur[1], cur[2]], x, y) else { return false };
		out.copy_from_slice(&n);
		true
	});
	if let Some(d) = r {
		sat.changed(d);
	}
	sat.end_step();
	r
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
	fn a_color_change_of_one_layer_keeps_the_others() {
		// The mask has half the size of the image: layer 0 is the left half.
		let mask = Mask::from_fn(300, 300, vec![[0; 3], [255; 3]], |x, _| (x / 150) as u8);
		let none = Adjust::default();
		let red = [200, 40, 40];
		let mut sat = Sat::from_fn(600, 600, |_, _| red);
		assert!(LayerColors::new(none, vec![none; 2], 3.0).is_none());
		let c = LayerColors::new(none, vec![none, Adjust { hue: 120.0, ..none }], 0.0).unwrap();
		let mut px = sat.region(0, 298, 5, 4, 1);
		c.composite(&mut px, 0, 298, 5, 4, 1, [600, 600], Some(&mask));
		assert_eq!((&px[4..7], &px[8..11]), (&red[..], &[40, 200, 40][..]));
		// Apply: the same colors, one undo step.
		c.apply(&mut sat, Some(&mask)).unwrap();
		assert_eq!((sat.get(299, 9), sat.get(300, 9)), (red, [40, 200, 40]));
		sat.undo();
		assert_eq!(sat.get(300, 9), red);
		// The change of the whole image comes first, also without a mask.
		let c = LayerColors::new(Adjust { hue: 120.0, ..none }, vec![none, Adjust { saturation: -1.0, ..none }], 0.0).unwrap();
		c.apply(&mut sat, Some(&mask));
		assert_eq!((sat.get(0, 0), sat.get(599, 0)), ([40, 200, 40], [120, 120, 120]));
		sat.undo();
		c.apply(&mut sat, None);
		assert_eq!(sat.get(599, 0), [40, 200, 40]);
	}

	#[test]
	fn a_soft_border_fades_on_the_two_sides() {
		let none = Adjust::default();
		let dark = Adjust { lightness: -1.0, ..none };
		// Layers 0, 1, and 2 are 100 px wide. Layers 1 and 2 have the same change.
		let mask = Mask::from_fn(300, 40, vec![[0; 3], [1; 3], [2; 3]], |x, _| (x / 100) as u8);
		let mut sat = Sat::from_fn(300, 40, |_, _| [200, 200, 200]);
		LayerColors::new(none, vec![none, dark, dark], 10.0).unwrap().apply(&mut sat, Some(&mask)).unwrap();
		let v: Vec<u8> = (0..300).map(|x| sat.get(x, 20)[0]).collect();
		// Past 10 px, the change is full or zero. There is no border between the layers 1 and 2.
		assert!(v[..90].iter().all(|c| *c == 200) && v[110..].iter().all(|c| *c == 0), "{v:?}");
		assert!(v.windows(2).all(|w| w[0] >= w[1] && w[0] - w[1] < 40), "{v:?}");
		assert!((80..=120).contains(&v[100]), "{}", v[100]);
	}

	#[test]
	fn detail_keeps_the_satellite_color() {
		// A texture with one dark and three light pixels in each row: Detail makes the satellite darker and lighter, the hue stays.
		let t = Texture { width: 4, height: 1, rgb: [[40, 40, 40], [120, 120, 120], [120, 120, 120], [120, 120, 120]].concat() };
		let b = MaskBlend::new(&[Some(Arc::new(t))], vec![LayerBlend { opacity: 1.0, mode: Mode::Detail }], 1.0, 4.0);
		let px: Vec<[u8; 3]> = (0..64).map(|x| b.pixel([100, 50, 20], x, 0, 0, 0).unwrap()).collect();
		let (dark, light) = (px.iter().min().unwrap(), px.iter().max().unwrap());
		assert!(dark[0] < 100 && light[0] > 100, "{dark:?} {light:?}");
		assert!(dark[0] > dark[1] && dark[1] > dark[2]);
	}
}
