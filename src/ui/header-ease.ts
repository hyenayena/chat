import {createEasedSize, type EasedSize, type EasedSizeOptions} from '../deps/core.js';

export type HeaderEase = {
	plan: EasedSize;
	panel: EasedSize;
	moving(): boolean;
	finish(): void;
	ceiling(): number;
	subscribe(fn: () => void): () => void;
};

export function createHeaderEase(options?: EasedSizeOptions): HeaderEase {
	const plan = createEasedSize(0, options);
	const panel = createEasedSize(0, options);
	return {
		plan,
		panel,
		moving: () => plan.moving() || panel.moving(),
		finish() {
			plan.finish();
			panel.finish();
		},
		ceiling: () => plan.ceiling() + panel.ceiling(),
		subscribe(fn) {
			const offs = [plan.subscribe(fn), panel.subscribe(fn)];
			return () => {
				for (const off of offs) off();
			};
		},
	};
}
