import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {loadWorkplace} from '../src/deps/workplace.js';

test('a subchat may commit in the nested repositories of its worktree too, and touch no hooks and no config', async t => {
	const root = mkdtempSync(path.join(os.tmpdir(), 'yena-workplace-'));
	t.after(() => rmSync(root, {recursive: true, force: true}));
	const [work, data] = [path.join(root, 'work'), path.join(root, 'data')];
	const app = path.join(work, 'app');
	const tree = path.join(app, '.yena-worktrees', 'fix');
	mkdirSync(path.join(data, 'project'), {recursive: true});
	writeFileSync(path.join(data, 'project', 'state.json'), JSON.stringify({v: 1, workplace: work, stage: path.join(root, 'stage'), session: {isolated: ['app'], stages: []}}));
	for (const rel of ['', 'modules/a']) {
		const admin = path.join(app, rel, '.git', 'worktrees', 'fix');
		mkdirSync(admin, {recursive: true});
		mkdirSync(path.join(tree, rel), {recursive: true});
		writeFileSync(path.join(tree, rel, '.git'), `gitdir: ${admin}\n`);
	}
	writeFileSync(path.join(app, '.git', 'worktrees', 'fix', 'yena-nested'), 'modules/a\n');
	const place = await loadWorkplace(path.join(data, 'chat'));
	assert.equal(place?.project('other'), undefined);
	const writes = place!.project('app')!.writes('fix');
	assert.equal(writes[0], tree);
	assert.ok(writes.includes(path.join(app, 'modules/a/.git/objects')));
	assert.ok(writes.includes(path.join(app, 'modules/a/.git/worktrees/fix')));
	assert.ok(!writes.some(w => w.endsWith('.git') || w.includes('hooks') || w.endsWith('config')));
});
