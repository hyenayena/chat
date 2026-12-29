import {wrapRows} from '../../deps/core.js';

export type ViewerLine = string | {render(width: number): string[]};

export type Viewer = {lines: ViewerLine[]; top: number; wrapped?: {width: number; rows: string[]}};

export function viewerRowsOf(v: Viewer, columns: number): string[] {
	const width = Math.max(1, columns - 1);
	if (v.wrapped?.width !== width) v.wrapped = {width, rows: v.lines.flatMap(l => (typeof l === 'string' ? wrapRows(l, width, {mode: 'char'}) : l.render(width)))};
	return v.wrapped.rows;
}
