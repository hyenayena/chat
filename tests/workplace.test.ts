import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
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

test('folders are opened by name: projects and folders in them, and folders of the hub; a link leads nowhere else', async t => {
	const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'yena-workplace-')));
	t.after(() => rmSync(root, {recursive: true, force: true}));
	const at = (...p: string[]): string => path.join(root, ...p);
	for (const d of ['work/app/src', 'work/shop/docs', 'work/.hidden', 'data/project', 'data/md/projects/app', 'data/md/guides', 'data/md/skills/x', 'secret']) mkdirSync(at(d), {recursive: true});
	writeFileSync(at('work/app/file.txt'), 'x');
	symlinkSync(at('secret'), at('work/app/out'));
	writeFileSync(at('data/project/state.json'), JSON.stringify({v: 1, workplace: at('work'), stage: at('stage'), session: {isolated: ['app'], stages: []}}));
	const place = (await loadWorkplace(at('data/chat')))!;
	assert.deepEqual(place.folders({read: ['shop/docs', 'app'], know: ['projects/app']}), [at('work/shop/docs'), at('work/app'), at('data/md/projects/app')]);
	assert.deepEqual(place.folders({read: [at('work/shop')], know: ['.']}), [at('work/shop'), at('data/md')]);
	for (const read of ['../secret', 'app/out', 'app/file.txt', 'none', '/etc']) assert.throws(() => place.folders({read: [read]}), /There is no project or folder/, read);
	assert.throws(() => place.folders({know: ['../project']}), /There is no knowledge folder/);
	assert.deepEqual(place.places(), {read: ['app', 'shop'], know: ['guides', 'projects', 'projects/app']});
	assert.equal(place.isKnowledge(at('data/md/projects/app')), true);
	assert.equal(place.isKnowledge(at('work/app')), false);
});
