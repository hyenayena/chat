import {createEasedSize, type EasedSize, type EasedSizeOptions} from '../deps/core.js';

export type HeaderEase = {
	plan: EasedSize;
	team: EasedSize;
	panel: EasedSize;
	moving(): boolean;
	finish(): void;
	ceiling(): number;
	subscribe(fn: () => void): () => void;
};

export function createHeaderEase(options?: EasedSizeOptions): HeaderEase {
	const plan = createEasedSize(0, options);
	const team = createEasedSize(0, options);
	const panel = createEasedSize(0, options);
	const all = [plan, team, panel];
	return {
		plan,
		team,
		panel,
		moving: () => all.some(e => e.moving()),
		finish() {
			for (const e of all) e.finish();
		},
		ceiling: () => all.reduce((n, e) => n + e.ceiling(), 0),
		subscribe(fn) {
			const offs = all.map(e => e.subscribe(fn));
			return () => {
				for (const off of offs) off();
			};
		},
	};
}
