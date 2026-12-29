import {
	ENTERING_STEPS,
	FRAME_MS,
	HIGHLIGHT_STEPS,
	PRESS_FLASH_MS,
	SGR_ATTR,
	SGR_RESET,
	fadeStyled,
	fadeTone,
	paintSpanRow,
	paintTone,
	pressedRow,
	sliceStyledCells,
	spinnerFrame,
	styledCells,
	toneSgr,
	type GallerySection,
	type ThemeTone,
} from '../deps/core.js';

const scrub = (s: string): string => s;

const LABEL_CELLS = 7;

const BODY_TONE: Record<string, ThemeTone | null> = {plain: null, dim: 'muted', add: 'added', del: 'removed', warn: 'warn', info: 'accent'};

const reads = [
	{name: 'Read', input: {file_path: 'src/parse.ts'}, isError: false, text: 'code', startedAt: 1000, durationMs: 300},
	{name: 'Read', input: {file_path: 'src/wrap.ts'}, isError: false, text: 'code', startedAt: 1400, durationMs: 300},
	{name: 'Grep', input: {pattern: 'TODO'}, isError: false, text: 'src/a.ts', startedAt: 2000, durationMs: 400},
];

const bashRequest = {
	kind: 'tool' as const,
	id: 'p1',
	seq: 1,
	toolName: 'Bash' as const,
	input: {command: 'npm test -- --watch=false'},
	cwd: '/workplace/yena',
	highlights: [],
	defaultToNo: false,
	always: false as const,
	oversize: false,
};

// Other chat modules stay out of the plugin start: they are loaded when the gallery is shown.
export const motionGallerySection: GallerySection = {
	name: 'motion',
	title: 'Motion',
	description: 'New live blocks frame by frame: running tool row, finished fold ✓, agent row, plan widget, permission card, press flash',
	load: async () => {
		const [card, agents, panel, plan, prompt, state] = await Promise.all([
			import('./tool-card.js'),
			import('./agents.js'),
			import('./agent-panel.js'),
			import('./plan-widget.js'),
			import('./PermissionPrompt.js'),
			import('./prompt-state.js'),
		]);
		const spawn = {type: 'ui', event: {kind: 'tool-use', toolUseId: 'a1', name: 'Agent', input: {subagent_type: 'coder', description: 'Fix the parser'}}} as const;
		const box = agents.reduceAgents(agents.initialAgents(), spawn);
		const view = {
			items: [
				{content: 'Read the parser', status: 'completed' as const},
				{content: 'Patch parse()', status: 'in_progress' as const, activeForm: 'Patching parse()'},
				{content: 'Run the tests', status: 'pending' as const},
			],
			running: true,
			stale: false,
			expanded: false,
		};
		return ({width, depth, ascii}) => {
			const inner = Math.max(1, Math.min(width, 80) - 1 - LABEL_CELLS);
			const cut = (row: string): string => (styledCells(row) > width - 1 ? sliceStyledCells(row, 0, Math.max(0, width - 1)) : row);
			const label = (ms: number): string => paintTone(`${String(ms).padStart(3)} ms `, 'muted', depth);
			const block = (heading: string, steps: number, render: (step: number | undefined) => string[]): string[] => {
				const out = [cut(heading)];
				for (let i = 0; i <= steps; i++) {
					for (const row of render(i < steps ? i : undefined)) if (row !== '') out.push(cut(`${label(i * FRAME_MS)}${row}`));
				}
				return out;
			};
			const spinner = spinnerFrame(0, {ascii, style: 'blink'});
			const planRows = (): string[] => plan.planWidgetRows(view, {columns: inner + 1, rows: 40, maxRows: 1, scrub, spinner, now: 0});
			const running = {id: 'r1', name: 'Read', input: {file_path: 'src/parse.ts'}, elapsedSeconds: 1, startedAt: 1000};
			const header = prompt.toolHeader(bashRequest, scrub);
			const bodyRows = state.toolBodyRows(bashRequest, scrub, inner - 2);
			return [
				...block('running tool row', ENTERING_STEPS, step => [fadeStyled(card.runningToolRow(running, scrub, inner, spinner, 2000), step, depth)]),
				...block('finished fold', HIGHLIGHT_STEPS, lift => card.formatToolGroup(reads, scrub, inner, lift).split('\n')),
				...block('agent row', ENTERING_STEPS, step => {
					const look = {columns: inner, rows: 24, maxRows: 12, scrub, spinner, ...(step !== undefined && {entering: new Map([[box.order[0] ?? 'a1', step]])})};
					return panel.layoutPanel(box, look).rows.map(row => paintSpanRow(row, depth));
				}),
				...block('plan widget', ENTERING_STEPS, step => planRows().map(row => fadeStyled(row, step, depth))),
				...block('permission card', ENTERING_STEPS, step => [
					step !== undefined ? paintTone(header, 'muted', depth) : `${toneSgr('warn', depth)}${SGR_ATTR.bold}${header}${SGR_RESET}`,
					...bodyRows.map(row => {
						if (row.styled === true) return `│ ${fadeStyled(row.text, step, depth)}`;
						const tone = BODY_TONE[row.tone] ?? null;
						const open = step !== undefined ? fadeTone(tone, step, depth) : tone === null ? '' : toneSgr(tone, depth);
						return open === '' ? `│ ${row.text}` : `│ ${open}${row.text}${SGR_RESET}`;
					}),
				]),
				...block('press flash', PRESS_FLASH_MS / FRAME_MS, step => planRows().slice(0, 1).map(row => (step !== undefined ? pressedRow(row, depth) : row))),
			];
		};
	},
};
