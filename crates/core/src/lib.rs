//! Core library of Terrain Tool. Parsers and writers for Arma 3 terrain files. No UI code.
/// Progress of a long job: it gets the part that is done (0 to 1) and returns false when the user cancels the job.
pub type Progress<'a> = &'a mut dyn FnMut(f64) -> bool;
/// Error text of a cancelled job.
pub const CANCELLED: &str = "cancelled";
/// Run `f` for the jobs 0 to n - 1 on all CPU cores. The results are in the order of the jobs. A thread takes the next job when it is
/// free, so jobs of different sizes keep all cores busy.
pub fn par_map<T: Send>(n: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
	let threads = std::thread::available_parallelism().map_or(4, |t| t.get()).min(n);
	if threads <= 1 {
		return (0..n).map(f).collect();
	}
	let next = std::sync::atomic::AtomicUsize::new(0);
	let mut parts: Vec<(usize, T)> = std::thread::scope(|sc| {
		let workers: Vec<_> = (0..threads)
			.map(|_| {
				sc.spawn(|| {
					let mut done = Vec::new();
					loop {
						let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
						if i >= n {
							break done;
						}
						done.push((i, f(i)));
					}
				})
			})
			.collect();
		workers.into_iter().flat_map(|w| w.join().unwrap()).collect()
	});
	parts.sort_unstable_by_key(|p| p.0);
	parts.into_iter().map(|p| p.1).collect()
}
pub mod alb;
pub mod asc;
pub mod binarized;
pub mod building;
pub mod catalog;
pub mod cfg;
pub mod clutter;
pub mod deformer;
pub mod fill;
pub mod flow;
pub mod game;
pub mod gltf;
pub mod height;
pub mod imprint;
pub mod layers_cfg;
pub mod lcp;
pub mod limits;
pub mod mask;
pub mod mask_src;
pub mod maskblend;
pub mod mission;
pub mod objdb;
pub mod p3d;
pub mod paa;
pub mod paaconv;
pub mod paawrite;
pub mod roads;
pub mod rvmat;
pub mod sat;
pub mod saveset;
pub mod shp;
pub mod ter;
pub mod tiles;
pub mod tilestore;
pub mod wrp;
