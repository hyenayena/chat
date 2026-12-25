import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {listProjectFiles, matchFiles, mentionFiles} from '../src/files.js';

const root = mkdtempSync(path.join(tmpdir(), 'chat-files-'));
after(() => rmSync(root, {recursive: true, force: true}));
const put = (file: string): void => {
	mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
	writeFileSync(path.join(root, file), '');
};
for (const f of ['yena/src/app.ts', 'web/src/login.php', 'web/.env', 'web/vendor/x/a.php', 'web/.yena-worktrees/fix/src/login.php']) put(f);

test('`@` offers the isolated projects by full path, then the folder of the chat', async () => {
	const web = path.join(root, 'web');
	const files = await mentionFiles(path.join(root, 'yena'), [web, path.join(root, 'gone')]);
	assert.deepEqual(files, [path.join(web, 'src/login.php'), 'src/app.ts']);
	assert.deepEqual(matchFiles(files, 'login'), [path.join(web, 'src/login.php')]);
	assert.deepEqual(matchFiles(files, 'web/src'), [path.join(web, 'src/login.php')]);
	assert.deepEqual(await mentionFiles(path.join(root, 'yena'), []), await listProjectFiles(path.join(root, 'yena')));
});
