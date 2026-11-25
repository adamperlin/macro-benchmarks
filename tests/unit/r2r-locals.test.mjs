import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectModule, validateTransformation, optimizeModules, recordModules } from '../../bench/r2r-locals.mjs';

const section = (id, bytes) => [id, bytes.length, ...bytes];
function moduleBytes(locals = 3, payload = 42) {
    return Buffer.from([
        0, 97, 115, 109, 1, 0, 0, 0,
        ...section(1, [1, 0x60, 1, 0x7f, 0]),
        ...section(3, [1, 0]),
        ...section(10, [1, 4, 1, locals, 0x7f, 0x0b]),
        ...section(11, [1, 1, 1, payload]),
        ...section(0, [1, 120, 99]),
    ]);
}

test('local inspection excludes parameters and permits non-code rewriting without hash checks', () => {
    const before = inspectModule(moduleBytes()), after = inspectModule(moduleBytes(1));
    assert.deepEqual(before.locals, [3]);
    validateTransformation(before, after);
    validateTransformation(before, inspectModule(moduleBytes(1, 43)));
    const changedCustom = moduleBytes(1);
    changedCustom[changedCustom.length - 1] = 100;
    validateTransformation(before, inspectModule(changedCustom));
    assert.throws(() => validateTransformation(before, { locals: [] }), /function count/);
});

test('local inspection rejects truncation, invalid framing, unsupported types and function counts', () => {
    assert.throws(() => inspectModule(moduleBytes().subarray(0, -1)), /Truncated/);
    assert.throws(() => inspectModule(Buffer.from([0, 1])), /Truncated/);
    const unsupported = moduleBytes();
    unsupported[13] = 0x63;
    assert.throws(() => inspectModule(unsupported), /Unsupported/);
    const invalidLeb = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 10, 255, 255, 255, 255, 31]);
    assert.throws(() => inspectModule(invalidLeb), /Invalid WASM u32/);
    const invalidCount = moduleBytes();
    invalidCount[17] = 0;
    assert.throws(() => inspectModule(invalidCount), /contents|count/);
});

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'r2r-locals-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'owner.r2r.wasm'), evidencePath = join(root, 'evidence.json');
    await writeFile(file, moduleBytes());
    return { root, file, files: [file], evidencePath, optimizer: 'fixture-wasm-opt',
        identify: async () => ({ executable: 'fixture-wasm-opt', version: 'fixture' }) };
}

test('optimization stages a validated reduction and records per-function local counts', async t => {
    const options = await fixture(t);
    const evidence = await optimizeModules({
        ...options,
        run: async (_command, args) => {
            assert.equal(args[1], '--coalesce-locals');
            assert.ok(!args.some(arg => /^-O/.test(arg)));
            await writeFile(args.at(-1), moduleBytes(1));
        },
    });
    assert.equal(evidence.beforeLocals, 3);
    assert.equal(evidence.afterLocals, 1);
    assert.deepEqual(evidence.modules[0].before.locals, [3]);
    assert.deepEqual(evidence.modules[0].after.locals, [1]);
    assert.deepEqual(await readFile(options.file), moduleBytes(1));
    assert.equal(JSON.parse(await readFile(options.evidencePath)).treatment, 'coalesce-locals');
});

test('failed or no-op optimizers never replace originals and clean temporary files', async t => {
    const options = await fixture(t);
    for (const kind of ['failure', 'noop', 'malformed']) {
        await assert.rejects(optimizeModules({
            ...options,
            run: async (_command, args) => {
                await writeFile(args.at(-1), kind === 'malformed' ? Buffer.from([0]) : moduleBytes(kind === 'noop' ? 3 : 1));
                if (kind === 'failure') throw new Error('optimizer failed');
            },
        }), /optimizer failed|did not reduce|Truncated/);
        assert.deepEqual(await readFile(options.file), moduleBytes());
        assert.ok(!(await readdir(options.root)).some(name => name.endsWith('.tmp')));
    }
});

test('module selection rejects empty, duplicate, and out-of-scope paths before running tools', async t => {
    const options = await fixture(t);
    await assert.rejects(recordModules({ ...options, files: [] }), /No generated/);
    await assert.rejects(recordModules({ ...options, files: [options.file, options.file] }), /duplicate/);
    await assert.rejects(recordModules({ ...options, root: tmpdir() }), /Invalid/);
    const recorded = await recordModules(options);
    assert.equal(recorded.treatment, 'none');
    assert.deepEqual(recorded.modules[0].before, recorded.modules[0].after);
});
