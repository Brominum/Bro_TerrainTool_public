//! Writer for PAA textures: DXT1 and DXT5 with all mipmaps, LZO1X for the large ones. The layout is the same as in the layer tiles of the
//! vanilla maps (tags CGVA, CXAM, GALF, SFFO; the mipmaps go down to 4 x 4 px; from 256 px the data is compressed). See paa.rs.
use crate::paa::Format;
use std::sync::OnceLock;

/// The smallest side of a mipmap that gets LZO.
const LZO_SIDE: usize = 256;
/// Mipmap data must be smaller than this (uint24).
const MAX_SIZE: usize = 1 << 24;

/// What the image is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
	/// DXT1 (satellite tiles, `_lco`, and other images without alpha).
	Color,
	/// DXT5 with the slot codes of a mask tile (`_lca`, see tiles::SLOT_CODES).
	Mask,
}

/// Make a PAA from RGBA pixels. The sides must be a power of two, 4 or more.
pub fn encode(rgba: &[u8], width: usize, height: usize, kind: Kind) -> Result<Vec<u8>, String> {
	if ![width, height].iter().all(|v| v.is_power_of_two() && (4..=8192).contains(v)) || rgba.len() != width * height * 4 {
		return Err(format!("the image has {width} x {height} px: a PAA needs sides of 4, 8, 16, ... 8192 px"));
	}
	let format = if kind == Kind::Color { Format::Dxt1 } else { Format::Dxt5 };
	let mut out: Vec<u8> = if format == Format::Dxt1 { vec![0x01, 0xFF] } else { vec![0x05, 0xFF] };
	let mut tag = |name: &[u8; 4], data: &[u8]| {
		out.extend(b"GGAT");
		out.extend(name);
		out.extend((data.len() as u32).to_le_bytes());
		out.extend(data);
	};
	let sum = rgba.chunks_exact(4).fold([0u64; 4], |s, p| [0, 1, 2, 3].map(|c| s[c] + p[c] as u64));
	let mean = sum.map(|v| (v / (width * height) as u64) as u8);
	// The mean and the largest color, as BGRA.
	tag(b"CGVA", &[mean[2], mean[1], mean[0], if kind == Kind::Color { 255 } else { mean[3] }]);
	tag(b"CXAM", &[255; 4]);
	if kind == Kind::Mask && rgba.chunks_exact(4).any(|p| p[3] < 255) {
		tag(b"GALF", &[1, 0, 0, 0]);
	}
	tag(b"SFFO", &[0; 64]);
	let table = out.len() - 64;
	// No palette.
	out.extend([0, 0]);
	let (mut w, mut h) = (width, height);
	let mut small: Vec<u8> = Vec::new();
	for level in 0..16 {
		let px = if level == 0 { rgba } else { &small };
		let raw = blocks(px, w, h, kind, level == 0);
		let packed = (w >= LZO_SIDE && h >= LZO_SIDE).then(|| lzo1x(&raw)).filter(|p| p.len() < raw.len());
		let data = packed.as_ref().unwrap_or(&raw);
		if data.len() >= MAX_SIZE {
			return Err(format!("the image has {width} x {height} px: its data is too large for a PAA"));
		}
		let at = (out.len() as u32).to_le_bytes();
		out[table + level * 4..table + level * 4 + 4].copy_from_slice(&at);
		out.extend((w as u16 | if packed.is_some() { 0x8000 } else { 0 }).to_le_bytes());
		out.extend((h as u16).to_le_bytes());
		out.extend(&(data.len() as u32).to_le_bytes()[..3]);
		out.extend(data);
		if w == 4 || h == 4 {
			break;
		}
		let next = half(px, w, h);
		small = next;
		(w, h) = (w / 2, h / 2);
	}
	// A mipmap of size 0 ends the list, then two bytes of 0.
	out.extend([0; 6]);
	Ok(out)
}

/// The image at half the size: the mean of each 2 x 2 pixels.
fn half(px: &[u8], w: usize, h: usize) -> Vec<u8> {
	let mut out = Vec::with_capacity(w * h);
	for y in (0..h).step_by(2) {
		let (a, b) = (&px[y * w * 4..(y + 1) * w * 4], &px[(y + 1) * w * 4..(y + 2) * w * 4]);
		for (a, b) in a.chunks_exact(8).zip(b.chunks_exact(8)) {
			for c in 0..4 {
				out.push(((a[c] as u32 + a[c + 4] as u32 + b[c] as u32 + b[c + 4] as u32 + 2) / 4) as u8);
			}
		}
	}
	out
}

/// The DXT blocks of an image. `exact`: a mask with pure slot codes (not a mipmap of it).
fn blocks(px: &[u8], w: usize, h: usize, kind: Kind, exact: bool) -> Vec<u8> {
	let mut out = Vec::with_capacity(w * h);
	let mut block = [[0u8; 4]; 16];
	for y in (0..h).step_by(4) {
		for x in (0..w).step_by(4) {
			for (j, row) in block.chunks_exact_mut(4).enumerate() {
				let o = ((y + j) * w + x) * 4;
				for (p, s) in row.iter_mut().zip(px[o..o + 16].chunks_exact(4)) {
					p.copy_from_slice(s);
				}
			}
			if kind == Kind::Mask {
				alpha_block(&block, &mut out);
				if exact {
					two_colors(&mut block);
				}
			}
			color_block(&block, &mut out);
		}
	}
	out
}

/// A DXT block has only two exact colors. A mask block with three or four slot colors keeps the two with the most pixels, and the other
/// pixels take the nearest of them. Else they get a mix, and the game shows a mix as a different layer.
fn two_colors(b: &mut [[u8; 4]; 16]) {
	let id = |p: &[u8; 4]| (p[0] >> 7 | p[1] >> 7 << 1 | p[2] >> 7 << 2) as usize;
	let mut n = [0u8; 8];
	b.iter().for_each(|p| n[id(p)] += 1);
	if n.iter().filter(|&&v| v > 0).count() < 3 {
		return;
	}
	let mut order = [0, 1, 2, 3, 4, 5, 6, 7];
	order.sort_by_key(|&i| std::cmp::Reverse(n[i]));
	let keep = [order[0], order[1]];
	let old = *b;
	for i in 0..16 {
		if keep.contains(&id(&old[i])) {
			continue;
		}
		// The nearest pixel in the block with a color that stays.
		let from = (0..16)
			.filter(|&k| keep.contains(&id(&old[k])))
			.min_by_key(|&k| {
				let (dx, dy) = ((k % 4) as i32 - (i % 4) as i32, (k / 4) as i32 - (i / 4) as i32);
				(dx * dx + dy * dy, id(&old[k]) != keep[0])
			})
			.unwrap();
		b[i][..3].copy_from_slice(&old[from][..3]);
	}
}

/// The palette of a DXT color block.
fn palette(c: [u16; 2]) -> [[i32; 3]; 4] {
	let [a, b] = c.map(|c| {
		let (r, g, b) = ((c >> 11) as i32, (c >> 5 & 63) as i32, (c & 31) as i32);
		[r << 3 | r >> 2, g << 2 | g >> 4, b << 3 | b >> 2]
	});
	[a, b, [0, 1, 2].map(|i| (2 * a[i] + b[i]) / 3), [0, 1, 2].map(|i| (a[i] + 2 * b[i]) / 3)]
}

/// For each value 0 to 255: the two 5-bit (or 6-bit) ends whose color 2 (two thirds of the first, one third of the second) is nearest.
fn flat_ends(bits: u32) -> &'static [[u8; 2]; 256] {
	static T: [OnceLock<[[u8; 2]; 256]>; 2] = [OnceLock::new(), OnceLock::new()];
	T[bits as usize - 5].get_or_init(|| {
		let n = 1i32 << bits;
		let wide = |v: i32| if bits == 5 { v << 3 | v >> 2 } else { v << 2 | v >> 4 };
		std::array::from_fn(|v| {
			let ends = (0..n).flat_map(|a| (0..n).map(move |b| (a, b)));
			let (a, b) = ends.min_by_key(|&(a, b)| ((2 * wide(a) + wide(b)) / 3 - v as i32).abs() * 64 + (a - b).abs()).unwrap();
			[a as u8, b as u8]
		})
	})
}

fn to565(c: [f32; 3]) -> u16 {
	let q = |v: f32, max: f32| (v * max / 255.0 + 0.5).clamp(0.0, max) as u16;
	q(c[0], 31.0) << 11 | q(c[1], 63.0) << 5 | q(c[2], 31.0)
}

/// The nearest palette color of each pixel (2 bits each), and the sum of the squared errors.
fn indices(px: &[[i32; 3]; 16], c: [u16; 2]) -> (u32, i32) {
	let pal = palette(c);
	let (mut bits, mut sum) = (0u32, 0i32);
	for (i, p) in px.iter().enumerate() {
		let e = pal.map(|q| (p[0] - q[0]).pow(2) + (p[1] - q[1]).pow(2) + (p[2] - q[2]).pow(2));
		let k = (e[1] < e[0]) as usize;
		let m = 2 + (e[3] < e[2]) as usize;
		let k = if e[m] < e[k] { m } else { k };
		bits |= (k as u32) << (2 * i);
		sum += e[k];
	}
	(bits, sum)
}

fn color_block(b: &[[u8; 4]; 16], out: &mut Vec<u8>) {
	let px: [[i32; 3]; 16] = b.map(|p| [p[0] as i32, p[1] as i32, p[2] as i32]);
	let (mut c, mut bits);
	if px.iter().all(|p| *p == px[0]) {
		let [r, g, l] = [flat_ends(5)[px[0][0] as usize], flat_ends(6)[px[0][1] as usize], flat_ends(5)[px[0][2] as usize]];
		c = [0, 1].map(|i| (r[i] as u16) << 11 | (g[i] as u16) << 5 | l[i] as u16);
		// All pixels have color 2.
		bits = 0xAAAA_AAAA;
	} else {
		let f = px.map(|p| p.map(|v| v as f32));
		let mean = f.iter().fold([0f32; 3], |s, p| [0, 1, 2].map(|i| s[i] + p[i])).map(|v| v / 16.0);
		// The main direction of the colors: some steps of the power method on their covariance.
		let mut cov = [[0f32; 3]; 3];
		for p in &f {
			let d = [0, 1, 2].map(|i| p[i] - mean[i]);
			for i in 0..3 {
				for j in 0..3 {
					cov[i][j] += d[i] * d[j];
				}
			}
		}
		// The start is the row of the channel with the largest variance: it is never at a right angle to the main direction.
		let mut axis = cov[(0..3).max_by(|&i, &j| cov[i][i].total_cmp(&cov[j][j])).unwrap()];
		for _ in 0..4 {
			let v = [0, 1, 2].map(|i| cov[i][0] * axis[0] + cov[i][1] * axis[1] + cov[i][2] * axis[2]);
			let n = v.iter().fold(0f32, |m, a| m.max(a.abs())).max(1e-9);
			axis = v.map(|a| a / n);
		}
		let on = |p: &[f32; 3]| (p[0] - mean[0]) * axis[0] + (p[1] - mean[1]) * axis[1] + (p[2] - mean[2]) * axis[2];
		let (lo, hi) = f.iter().map(on).enumerate().fold(((0, f32::MAX), (0, f32::MIN)), |(l, h), (i, t)| (if t < l.1 { (i, t) } else { l }, if t > h.1 { (i, t) } else { h }));
		c = [to565(f[hi.0]), to565(f[lo.0])];
		let mut error;
		(bits, error) = indices(&px, c);
		// Better ends for these indices (least squares), while the error goes down.
		for _ in 0..3 {
			if error == 0 {
				break;
			}
			let (mut aa, mut ab, mut bb, mut ax, mut bx) = (0f32, 0f32, 0f32, [0f32; 3], [0f32; 3]);
			for (i, p) in f.iter().enumerate() {
				let a = [1.0, 0.0, 2.0 / 3.0, 1.0 / 3.0][(bits >> (2 * i) & 3) as usize];
				let b = 1.0 - a;
				(aa, ab, bb) = (aa + a * a, ab + a * b, bb + b * b);
				for k in 0..3 {
					ax[k] += a * p[k];
					bx[k] += b * p[k];
				}
			}
			let det = aa * bb - ab * ab;
			if det.abs() < 1e-4 {
				break;
			}
			let n = [to565([0, 1, 2].map(|k| (ax[k] * bb - bx[k] * ab) / det)), to565([0, 1, 2].map(|k| (bx[k] * aa - ax[k] * ab) / det))];
			let (nb, ne) = indices(&px, n);
			if ne >= error {
				break;
			}
			(c, bits, error) = (n, nb, ne);
		}
	}
	// The first color must be the larger number: else the block has 3 colors and black.
	if c[0] < c[1] {
		c.swap(0, 1);
		bits ^= 0x5555_5555;
	} else if c[0] == c[1] {
		bits = 0;
	}
	out.extend(c[0].to_le_bytes());
	out.extend(c[1].to_le_bytes());
	out.extend(bits.to_le_bytes());
}

fn alpha_block(b: &[[u8; 4]; 16], out: &mut Vec<u8>) {
	let a = b.map(|p| p[3] as i32);
	let (lo, hi) = (*a.iter().min().unwrap(), *a.iter().max().unwrap());
	// Mode 1: 8 values from the largest to the smallest. Mode 2: 6 values, and 0 and 255. Mode 2 has the 3 values of a mask exactly.
	let inner = |start: i32, f: fn(i32, i32) -> i32| a.iter().filter(|&&v| v != 0 && v != 255).fold(start, |m, &v| f(m, v));
	let (l2, h2) = (inner(255, i32::min), inner(0, i32::max));
	let (l2, h2) = if l2 > h2 { (0, 0) } else { (l2, h2) };
	let eight: [i32; 8] = std::array::from_fn(|i| if i < 2 { [hi, lo][i] } else { ((8 - i as i32) * hi + (i as i32 - 1) * lo) / 7 });
	let six: [i32; 8] = std::array::from_fn(|i| match i {
		0 | 1 => [l2, h2][i],
		6 => 0,
		7 => 255,
		_ => ((6 - i as i32) * l2 + (i as i32 - 1) * h2) / 5,
	});
	let pick = |pal: &[i32; 8]| {
		a.iter().enumerate().fold((0u64, 0i32), |(bits, sum), (i, v)| {
			let k = (0..8).min_by_key(|&k| (pal[k] - v).abs()).unwrap();
			(bits | (k as u64) << (3 * i), sum + (pal[k] - v).pow(2))
		})
	};
	let (b1, e1) = pick(&eight);
	// With equal ends, mode 1 is not possible: the game reads the block as mode 2 (its first value is the same).
	let (ends, bits) = if hi == lo {
		([hi, lo], 0)
	} else {
		let (b2, e2) = pick(&six);
		if e2 < e1 { ([l2, h2], b2) } else { ([hi, lo], b1) }
	};
	out.extend([ends[0] as u8, ends[1] as u8]);
	out.extend(&bits.to_le_bytes()[..6]);
}

/// Compress data with LZO1X (greedy, one hash table of the last places). `paa::lzo1x` and the game read it.
pub fn lzo1x(src: &[u8]) -> Vec<u8> {
	const BITS: u32 = 15;
	// The largest distances of the three match types.
	const M2: usize = 0x800;
	const M3: usize = 0x4000;
	const M4: usize = 0xBFFF;
	let n = src.len();
	let mut out = Vec::with_capacity(n / 2 + 64);
	let mut last = vec![u32::MAX; 1 << BITS];
	let word = |i: usize| u32::from_le_bytes([src[i], src[i + 1], src[i + 2], src[i + 3]]);
	// A length that does not fit in its bits: a run of zero bytes (255 each), then the rest (1 to 255).
	let long = |out: &mut Vec<u8>, mut v: usize| {
		while v > 255 {
			out.push(0);
			v -= 255;
		}
		out.push(v as u8);
	};
	let literals = |out: &mut Vec<u8>, lit: &[u8]| {
		let t = lit.len();
		if t == 0 {
			return;
		}
		if out.is_empty() && t <= 238 {
			out.push(17 + t as u8);
		} else if t <= 3 && !out.is_empty() {
			// The count goes into the last 2 bits of the match before: the second byte from the end for all match types.
			let k = out.len() - 2;
			out[k] |= t as u8;
		} else if t <= 18 {
			out.push(t as u8 - 3);
		} else {
			out.push(0);
			long(out, t - 18);
		}
		out.extend_from_slice(lit);
	};
	let (mut i, mut from) = (0, 0);
	// Steps over data without matches get longer.
	let mut miss = 0;
	while i + 4 <= n {
		let w = word(i);
		let slot = &mut last[(w.wrapping_mul(0x9E37_79B1) >> (32 - BITS)) as usize];
		let at = std::mem::replace(slot, i as u32) as usize;
		if at == u32::MAX as usize || i - at > M4 || word(at) != w {
			miss += 1;
			i += 1 + (miss >> 6);
			continue;
		}
		miss = 0;
		let (back, mut len) = (i - at, 4);
		while i + len < n && src[at + len] == src[i + len] {
			len += 1;
		}
		literals(&mut out, &src[from..i]);
		if back <= M2 && len <= 8 {
			let d = back - 1;
			out.push(((len - 1) << 5 | (d & 7) << 2) as u8);
			out.push((d >> 3) as u8);
		} else {
			let d;
			if back <= M3 {
				d = back - 1;
				if len <= 33 {
					out.push(32 | (len - 2) as u8);
				} else {
					out.push(32);
					long(&mut out, len - 33);
				}
			} else {
				d = back - 0x4000;
				let high = (d >> 11 & 8) as u8;
				if len <= 9 {
					out.push(16 | high | (len - 2) as u8);
				} else {
					out.push(16 | high);
					long(&mut out, len - 9);
				}
			}
			out.push((d << 2) as u8);
			out.push((d >> 6) as u8);
		}
		i += len;
		from = i;
	}
	literals(&mut out, &src[from..]);
	// End marker.
	out.extend([17, 0, 0]);
	out
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::paa;
	use crate::sat::decode_dxt_rgba;
	use crate::tiles::SLOT_CODES;
	fn decode(b: &[u8]) -> (paa::Paa, Vec<u8>) {
		let p = paa::read(b).unwrap();
		let m = &p.mips[0];
		let px = decode_dxt_rgba(p.format, m.width as usize, m.height as usize, &m.data).unwrap();
		(p, px)
	}
	#[test]
	fn lzo_round_trip() {
		let mut seed = 7u32;
		let mut r = || {
			seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
			seed >> 16
		};
		// Runs, random bytes, and copies from far back, with parts of many lengths.
		let mut data = Vec::new();
		for k in 0..900usize {
			match k % 4 {
				0 => data.extend(std::iter::repeat_n(k as u8, r() as usize % 700)),
				1 | 3 => data.extend((0..r() as usize % [5, 40, 400][k % 3]).map(|_| r() as u8)),
				_ => {
					let n = r() as usize % 300;
					let back = (1 + r() as usize % 50_000).min(data.len());
					let at = data.len() - back;
					(0..n).for_each(|i| data.push(data[at + i.min(back - 1)]));
				}
			}
		}
		assert!(data.len() > 100_000);
		for d in [&data[..], &data[..1], &data[..3], &data[1000..1019], &data[5000..5300], &[9; 5000]] {
			let z = lzo1x(d);
			assert_eq!(paa::lzo1x(&z, d.len()).unwrap(), d);
		}
		assert!(lzo1x(&[9; 5000]).len() < 40);
	}
	#[test]
	fn the_layout_is_the_same_as_in_a_vanilla_tile() {
		// 512 px: mipmaps from 512 to 4, and LZO down to 256 px.
		let px: Vec<u8> = (0..512 * 512u32).flat_map(|i| [(i % 512 / 2) as u8, (i / 1024) as u8, 90, 255]).collect();
		let b = encode(&px, 512, 512, Kind::Color).unwrap();
		let (p, d) = decode(&b);
		assert_eq!(p.format, Format::Dxt1);
		assert_eq!(p.tags.iter().map(|t| &t.0).collect::<Vec<_>>(), [b"CGVA", b"CXAM", b"SFFO"]);
		assert_eq!((&p.tags[0].1[..], &p.tags[1].1[..]), (&[90, 127, 127, 255][..], &[255; 4][..]));
		assert_eq!(p.mips.iter().map(|m| m.width).collect::<Vec<_>>(), [512, 256, 128, 64, 32, 16, 8, 4]);
		// SFFO has the place of each mipmap.
		for (i, m) in p.mips.iter().enumerate() {
			let at = u32::from_le_bytes(p.tags[2].1[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
			let w = u16::from_le_bytes([b[at], b[at + 1]]);
			assert_eq!((w & 0x7FFF, w & 0x8000 != 0), (m.width, m.width >= 256));
		}
		assert_eq!(&b[b.len() - 6..], [0; 6]);
		assert!(px.iter().zip(&d).all(|(a, b)| a.abs_diff(*b) <= 6));
		assert!(encode(&px[..500 * 512 * 4], 500, 512, Kind::Color).is_err());
	}
	#[test]
	fn mask_codes_stay_exact() {
		// Each pair of slots in a block, with the alpha of a near blue area on the other pixels.
		let mut px = vec![0u8; 24 * 4 * 24 * 4 * 4];
		let mut want = px.clone();
		for y in 0..96 {
			for x in 0..96 {
				let c = SLOT_CODES[if x % 4 < 2 { x / 4 % 6 } else { y / 4 % 6 }];
				let o = (y * 96 + x) * 4;
				px[o..o + 4].copy_from_slice(&c);
				want[o..o + 4].copy_from_slice(&c);
			}
		}
		let mut big = vec![0u8; 128 * 128 * 4];
		for y in 0..96 {
			big[y * 512..y * 512 + 384].copy_from_slice(&px[y * 384..(y + 1) * 384]);
		}
		let (p, d) = decode(&encode(&big, 128, 128, Kind::Mask).unwrap());
		assert_eq!((p.format, p.alpha()), (Format::Dxt5, true));
		assert_eq!(d, big);
		// A mask without alpha has no flag.
		assert!(!decode(&encode(&[0, 255, 0, 255].repeat(64), 8, 8, Kind::Mask).unwrap()).0.alpha());
	}
	#[test]
	fn a_mask_block_has_no_mixed_colors() {
		// Black, red, and green in one block: green has the fewest pixels.
		let mut px: Vec<u8> = (0..16).flat_map(|i| SLOT_CODES[if i % 4 < 2 { 0 } else { 1 }]).collect();
		px[15 * 4..].copy_from_slice(&SLOT_CODES[2]);
		let (_, d) = decode(&encode(&px, 4, 4, Kind::Mask).unwrap());
		assert_eq!(&d[15 * 4..], &SLOT_CODES[1]);
		assert_eq!(&d[..15 * 4], &px[..15 * 4]);
	}
	#[test]
	fn flat_colors_are_near() {
		for v in [[1u8, 2, 3], [120, 119, 7], [201, 77, 250], [255, 255, 255], [0, 0, 0]] {
			let (_, d) = decode(&encode(&[v[0], v[1], v[2], 255].repeat(16), 4, 4, Kind::Color).unwrap());
			assert!(d.iter().zip([v[0], v[1], v[2], 255].iter().cycle()).all(|(a, b)| a.abs_diff(*b) <= 2), "{v:?} {:?}", &d[..4]);
		}
	}
}
