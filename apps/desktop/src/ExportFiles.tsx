// Export tab, Single files page: each part of the map as its own file, for TB and for other programs: the heightmap, the mask, the satellite
// image, the shapes, and the objects. The export for the game has its own page (GameExport.tsx).
import type { MaskInfo, Terrain } from "./data";
import type { Editor } from "./editor";
import type { Say } from "./messages";
import { ObjectExport } from "./ObjectExport";
import { Btn, inTauri } from "./ui";

export function ExportFiles({ ed, terrain, hasAsc, mask, hasMaskSrc, sat, hasShapes, decimals, setDecimals, exportAsc, exportTer, exportMask, exportSat, exportShp, relative, setRelative, busy, onBusy, onError }: {
	ed: Editor;
	terrain?: Terrain;
	hasAsc: boolean;
	mask?: MaskInfo;
	hasMaskSrc: boolean;
	sat?: { width: number; height: number };
	hasShapes: boolean;
	decimals: string;
	setDecimals: (v: string) => void;
	exportAsc: () => void;
	exportTer: () => void;
	exportMask: () => void;
	exportSat: () => void;
	exportShp: () => void;
	relative: boolean;
	setRelative: (v: boolean) => void;
	busy: string;
	onBusy: (label: string) => void;
	onError: Say;
}) {
	const no = !inTauri || !!busy;
	return (
		<>
			<b className="sub">Heightmap</b>
			<div className="muted">{terrain ? `${terrain.ncols} x ${terrain.nrows} points, cell ${terrain.cell} m` : "No heightmap"}</div>
			<label className="field-row" title="Decimal places of the changed rows in the ASC. Empty: as in the source ASC, and 2 or more. Rows without a change keep their original text.">ASC decimals <input type="number" min={0} max={9} placeholder="auto" value={decimals} onChange={(e) => setDecimals(e.target.value)} /></label>
			<div className="row wrap">
				<Btn icon="file-download-line" disabled={no || !hasAsc} onClick={exportAsc} title="Write the heightmap as an ASC with the header of the source">ASC</Btn>
				<Btn icon="file-download-line" disabled={no || !hasAsc} onClick={exportTer} title="Write the heightmap as a Terragen file (.ter) for terrain programs, for example Terragen or World Machine. The heights are 16-bit numbers (a map with a height range of 800 m has steps of about 1 cm), and the file has no map corner.">Terragen</Btn>
			</div>
			<b className="sub">Images</b>
			<div className="row wrap">
				<Btn icon="file-download-line" disabled={no || (!mask && !hasMaskSrc)} onClick={exportMask} title="Write the mask as one RGB PNG with the palette colors. Without layers.cfg: write the mask image (for example after Clean).">Mask PNG</Btn>
				<Btn icon="file-download-line" disabled={no || !sat} onClick={exportSat} title="Write the satellite image as one 8-bit RGB PNG">Satellite PNG</Btn>
			</div>
			<b className="sub">Shapes</b>
			<div className="row wrap">
				<Btn icon="file-download-line" disabled={no || !hasShapes} onClick={exportShp} title="Write one SHP set for each shape layer, in TB coordinates. A layer named roads gives roads.shp.">SHP files</Btn>
			</div>
			<ObjectExport ed={ed} relative={relative} setRelative={setRelative} onError={onError} onBusy={onBusy} />
		</>
	);
}
