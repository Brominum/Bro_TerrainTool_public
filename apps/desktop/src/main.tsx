import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { rescue } from "./projectfile";
import "remixicon/fonts/remixicon.css";
import "./styles.css";

// The browser throws InvalidStateError when the pointer is not active any more, for example when a dialog took the mouse up
// (TransformControls captures at each pointer down). The capture only keeps a drag outside the view, so a failed capture is ignored.
const capture = Element.prototype.setPointerCapture;
Element.prototype.setPointerCapture = function (id: number) {
	try {
		capture.call(this, id);
	} catch {
		// The pointer is not active: no capture.
	}
};

// The WebView2 menu of the right mouse button has Refresh, which closes the open map without a question. No menu, except in text
// fields (cut, copy, paste). The developer tools stay on F12.
document.addEventListener("contextmenu", (e) => {
	const t = e.target as HTMLElement | null;
	if (!t?.closest("input, textarea, [contenteditable='true']")) e.preventDefault();
});

// Without this, an error during start or render gives an empty window. It shows the error, saves a copy of the open map, and lets the user
// clear the saved settings.
class Crash extends Component<{ children: ReactNode }, { error?: unknown; saved: string }> {
	state: { error?: unknown; saved: string } = { saved: "" };
	static getDerivedStateFromError(error: unknown) {
		return { error };
	}
	componentDidCatch() {
		if (!rescue.run) return;
		this.setState({ saved: "Saving a copy of the open map. Do not close the window." });
		rescue.run().then(
			(p) => this.setState({ saved: p ? `A copy of the open map is in ${p}. Open it after the reload. Your project file is not changed.` : "" }),
			(e) => this.setState({ saved: `There is no copy of the open map: ${e}. Your project file is not changed.` }),
		);
	}
	render() {
		const e = this.state.error;
		if (e === undefined) return this.props.children;
		const reset = () => {
			for (const k of Object.keys(localStorage)) if (k.startsWith("terrainTool.")) localStorage.removeItem(k);
			location.reload();
		};
		return (
			<div style={{ padding: 24, color: "#ddd", font: "14px sans-serif", whiteSpace: "pre-wrap" }}>
				<h3>Terrain Tool stopped with an error</h3>
				{this.state.saved && <p><b>{this.state.saved}</b></p>}
				<code>{e instanceof Error ? `${e.message}\n\n${e.stack}` : String(e)}</code>
				<p>
					<button onClick={() => location.reload()}>Reload</button> <button onClick={reset}>Clear the saved settings and reload</button>
				</p>
			</div>
		);
	}
}
createRoot(document.getElementById("root")!).render(
	<Crash>
		<App />
	</Crash>,
);
