import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gallerySections, registerGallerySection, styledCells, stripStyles, withColorDepth, type ColorDepth} from '../../src/deps/core.js';
import {chatGallerySection, diffGallerySection, layoutGallerySection, planGallerySection, statusGallerySection, streamGallerySection, toolsGallerySection} from '../../src/ui/gallery.js';
import {motionGallerySection} from '../../src/ui/motion-gallery.js';

const ESC = String.fromCharCode(27);

test('the chat section renders at 39, 79 and 159 columns within the width', async () => {
	const render = await chatGallerySection.load();
	for (const width of [39, 79, 159]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii: false}));
			assert.ok(rows.length > 12);
			for (const row of rows) assert.ok(styledCells(row) <= width, `${width} ${depth}: ${stripStyles(row)}`);
		}
	}
});

test('the rows hold only SGR escapes and the sample pieces', async () => {
	const render = await chatGallerySection.load();
	const rows = withColorDepth('256', () => render({width: 79, rows: 24, depth: '256', ascii: false}));
	const rest = rows.join('\n').replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');
	assert.ok(!rest.includes(ESC));
	for (const part of ['Fix the failing test', 'Skeptic', 'check this claim', 'thinking', 'Edit', '$ npm test', 'Error: ']) assert.ok(rest.includes(part), part);
});

test('registering the section is accepted once', () => {
	assert.equal(registerGallerySection(chatGallerySection), true);
	assert.equal(registerGallerySection(chatGallerySection), false);
	assert.ok(gallerySections().some(s => s.name === 'chat'));
});

test('the diff section renders at 39, 79, 159 and 200 columns within the width', async () => {
	const render = await diffGallerySection.load();
	for (const width of [39, 79, 159, 200]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii: false}));
			assert.ok(rows.length > 20);
			for (const row of rows) assert.ok(styledCells(row) <= width, `${width} ${depth}: ${stripStyles(row)}`);
			const text = rows.map(stripStyles).join('\n');
			assert.match(text, /⋯ 34 unchanged lines/);
			assert.match(text, /\+\d+ lines \(ctrl\+o to expand\)/);
			if (width >= 160) assert.ok(rows.map(stripStyles).some(r => r.split('│').length === 3));
			else assert.match(text, /side-by-side from 160 columns/);
		}
	}
	const rows = withColorDepth('truecolor', () => render({width: 79, rows: 24, depth: 'truecolor', ascii: false}));
	assert.ok(rows.join('\n').includes('38;2;198;120;221'), 'syntax colours after the preload');
});

test('the diff section is registered next to the chat one', () => {
	assert.equal(registerGallerySection(diffGallerySection), true);
	assert.equal(registerGallerySection(diffGallerySection), false);
	assert.ok(gallerySections().some(s => s.name === 'diff'));
});

test('the tools section renders at 39, 79, 159 and 200 columns within the width', async () => {
	const render = await toolsGallerySection.load();
	for (const width of [39, 79, 159, 200]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii: false}));
			for (const row of rows) assert.ok(styledCells(row) <= width, `${width} ${depth}: ${stripStyles(row)}`);
			const text = rows.map(stripStyles).join('\n');
			for (const part of ['Read 3 files, searched 2 patterns', 'exit 1', 'earlier lines', 'denied', '+2 lines', 'github:search_issues', '! git status --short', 'exit 2', 'stopped']) {
				if (width >= 79) assert.ok(text.includes(part), `${width} ${part}`);
			}
		}
	}
});

test('the markdown section renders at 39, 79 and 159 columns within the width', async () => {
	const {markdownGallerySection} = await import('../../src/ui/markdown-gallery.js');
	assert.equal(markdownGallerySection.name, 'markdown');
	const render = await markdownGallerySection.load();
	for (const width of [39, 79, 159]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii: false}));
			const text = rows.map(stripStyles).join('\n');
			for (const row of rows) assert.ok(styledCells(row) <= width, `${width} ${depth}: ${stripStyles(row)}`);
			for (const part of ['Heading one', 'nested item', '╭─ typescript', '╭─ bash', '┬', '⋯ +10 lines', '✻ thinking · 12s (ctrl+o)']) assert.ok(text.includes(part), `${width} ${depth}: ${part}`);
			assert.ok(!text.includes('copy'));
			assert.ok(!rows.join('\n').replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '').includes(ESC));
		}
	}
});

test('the status section renders within the width at every depth and is registered', async () => {
	const render = await statusGallerySection.load();
	for (const width of [39, 79, 159]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			for (const ascii of [false, true]) {
				const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii}));
				assert.ok(rows.length > 10);
				for (const row of rows) assert.ok(styledCells(row) <= width, `${width} ${depth}: ${stripStyles(row)}`);
			}
		}
	}
	const text = withColorDepth('none', () => render({width: 159, rows: 24, depth: 'none', ascii: false})).map(stripStyles).join('\n');
	for (const part of ['idle', 'awaiting approval', '⏵⏵ edits', 'interrupted', '3 files +42', 'context meter easing', '  0 ms ', '450 ms ']) assert.ok(text.includes(part), part);
	assert.equal(registerGallerySection(statusGallerySection), true);
});

test('the plan section renders within the width in every mode, with notes', async () => {
	const render = await planGallerySection.load();
	for (const width of [39, 79, 159]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			for (const ascii of [false, true]) {
				const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii}));
				for (const row of rows) assert.ok(styledCells(row) <= width, `${width} ${depth}: ${stripStyles(row)}`);
				const text = rows.map(stripStyles).join('\n');
				assert.match(text, /Plan 2\/6/);
				assert.match(text, /\+\d+ more/);
				assert.match(text, /Plan done/);
				assert.match(text, /Plan · 6 steps/);
			}
		}
	}
});

test('every chat section stays within width - 1 at 50, 100 and 160 columns and has no stray blank row', async () => {
	const {markdownGallerySection} = await import('../../src/ui/markdown-gallery.js');
	const sections = [chatGallerySection, diffGallerySection, toolsGallerySection, statusGallerySection, planGallerySection, markdownGallerySection, layoutGallerySection, motionGallerySection];
	for (const section of sections) {
		const render = await section.load();
		const tall = section.name === 'plan' || section.name === 'layout' ? [12, 24, 40, 50] : [24];
		for (const width of [50, 100, 160]) {
			for (const rows of tall) {
				const out = withColorDepth('none', () => render({width, rows, depth: 'none', ascii: false})).map(stripStyles);
				assert.ok(out.length > 0, `${section.name} ${width}x${rows}`);
				for (const row of out) assert.ok(styledCells(row) <= width - 1, `${section.name} ${width}x${rows}: ${row}`);
				const blank = out.flatMap((row, i) => (row.trim() === '' ? [i] : []));
				if (section.name === 'markdown' || section.name === 'chat') assert.ok(blank.every((at, i) => i === 0 || at !== blank[i - 1]! + 1), `${section.name} ${width}: two blank rows in a row`);
				else assert.deepEqual(blank, [], `${section.name} ${width}x${rows}: blank rows`);
			}
		}
	}
});

test('the layout section starts with a frame of the rows it is given and then shows the easing', async () => {
	const render = await layoutGallerySection.load();
	for (const width of [50, 100, 160]) {
		for (const rows of [6, 12, 24, 40, 50]) {
			const out = withColorDepth('none', () => render({width, rows, depth: 'none', ascii: false})).map(stripStyles);
			assert.ok(out.length >= rows, `${width}x${rows}`);
			const frame = out.slice(0, rows);
			assert.ok(frame.some(r => r.includes('transcript')) || rows <= 12, `${width}x${rows}`);
			const text = out.slice(rows).join('\n');
			for (const title of ['plan expand, one frame per 50 ms tick', 'plan collapse', 'agent row added']) assert.ok(text.includes(title), `${width}x${rows}: ${title}`);
			if (rows >= 24) assert.match(text, /t=50ms · header \d+ rows · live \d+ of cap \d+/);
		}
	}
	assert.equal(registerGallerySection(layoutGallerySection), true);
	assert.ok(gallerySections().some(s => s.name === 'layout'));
});

test('the stream section renders at 39, 79 and 159 columns within the width', async () => {
	const render = await streamGallerySection.load();
	for (const width of [39, 79, 159]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii: false}));
			assert.ok(rows.length > 12);
			for (const row of rows) assert.ok(styledCells(row) <= width - 1, `${width} ${depth}: ${stripStyles(row)}`);
		}
	}
});

test('the motion section renders at every depth and 39, 79 and 159 columns within the width', async () => {
	const render = await motionGallerySection.load();
	for (const width of [39, 79, 159]) {
		for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
			const rows = withColorDepth(depth, () => render({width, rows: 24, depth, ascii: false}));
			assert.ok(rows.length > 20, `${width} ${depth}: ${rows.length}`);
			for (const row of rows) assert.ok(styledCells(row) <= width - 1, `${width} ${depth}: ${stripStyles(row)}`);
			assert.ok(rows.every(row => stripStyles(row).trim() !== ''), `${width} ${depth}: blank row`);
		}
	}
	const text = withColorDepth('none', () => render({width: 79, rows: 24, depth: 'none', ascii: false})).map(stripStyles).join('\n');
	for (const part of ['running tool row', 'finished fold', 'agent row', 'plan widget', 'permission card', 'press flash', '  0 ms ', ' 50 ms ', '100 ms ', '150 ms ']) assert.ok(text.includes(part), part);
});

test('the motion section is registered by the plugin list', () => {
	assert.equal(motionGallerySection.name, 'motion');
	assert.equal(motionGallerySection.title, 'Motion');
});
