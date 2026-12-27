import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this check with npm run test:package');
const root = fileURLToPath(new URL('../', import.meta.url));
const tsc = createRequire(import.meta.url).resolve('typescript/lib/tsc.js');
const consumer = await mkdtemp(join(tmpdir(), 'mentionjs-package-'));

try {
    const [pack] = JSON.parse(execFileSync(process.execPath, [
        npm, 'pack', '--json', '--foreground-scripts=false', '--pack-destination', consumer,
    ], { cwd: root, encoding: 'utf8' }));
    const files = pack.files.map(({ path }) => path);
    for (const path of ['mention.js', 'mention.css', 'mention.d.ts', 'dist/mention.min.js', 'dist/mention.min.css', 'dist/mention.d.ts', 'LICENSE']) {
        assert.ok(files.includes(path), `${path} is missing from the archive`);
    }

    await writeFile(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    execFileSync(process.execPath, [
        npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', join(consumer, pack.filename),
    ], { cwd: consumer, stdio: 'inherit' });

    await writeFile(join(consumer, 'runtime.mjs'), `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import MentionJS from '@shelamkoff/mentionjs';

const require = createRequire(import.meta.url);
assert.equal(typeof MentionJS, 'function');
assert.equal(typeof MentionJS.create, 'function');
assert.equal(require('@shelamkoff/mentionjs'), MentionJS);
assert.equal(typeof require('@shelamkoff/mentionjs/mention.js'), 'function');
for (const specifier of ['@shelamkoff/mentionjs/mention.css', '@shelamkoff/mentionjs/dist/mention.min.css']) {
    assert.match(readFileSync(require.resolve(specifier), 'utf8'), /\\.mention-dropdown/);
}
`);
    execFileSync(process.execPath, ['runtime.mjs'], { cwd: consumer, stdio: 'inherit' });
    await copyFile(join(root, 'tests/package-consumer.mts'), join(consumer, 'consumer.mts'));
    for (const [module, resolution] of [['NodeNext', 'NodeNext'], ['ESNext', 'Bundler']]) {
        execFileSync(process.execPath, [
            tsc, '--noEmit', '--strict', '--noUncheckedSideEffectImports', '--target', 'ES2022', '--module', module,
            '--moduleResolution', resolution, 'consumer.mts',
        ], { cwd: consumer, stdio: 'inherit' });
    }
    console.log(`Installed ${pack.filename}: CommonJS, ESM default import, CSS and strict NodeNext/Bundler declarations passed`);
} finally {
    await rm(consumer, { recursive: true, force: true });
}
