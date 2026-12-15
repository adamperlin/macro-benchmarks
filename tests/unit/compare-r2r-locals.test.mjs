import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
    delta, measurementOrder, parseOptions, publishedLocals, summarize, validatePublishedLocals, validateResult,
} from '../../bench/compare-r2r-locals.mjs';

test('runner validates sampling and publisher overrides without enabling other runtime modes', () => {
    const args = ['--runtime-repo', '/runtime'];
    const options = parseOptions([...args, '--sdk', '/sdk', '--exclude-source', 'one', '--exclude-source', 'two']);
    assert.equal(options.rounds, 4);
    assert.equal(options['cold-runs'], 10);
    assert.deepEqual(options['exclude-source'], ['one', 'two']);
    assert.throws(() => parseOptions([]), /runtime-repo is required/);
    for (const value of ['0', '-1', '1.5', 'Infinity', '9007199254740992']) {
        assert.throws(() => parseOptions([...args, `--rounds=${value}`]), /positive safe integer/);
    }
    assert.throws(() => parseOptions([...args, '--tfm', 'invalid']), /must be a TFM/);
    assert.throws(() => parseOptions([...args, '--variant', 'aot']), /Unknown option/);
    assert.throws(() => parseOptions([...args, '--crossgen2-dir', '/compiler', '--use-sdk-crossgen2']), /not both/);
});

test('measurement rounds alternate arm order and deltas reject unusable baselines', () => {
    assert.deepEqual([0, 1, 2, 3].map(measurementOrder), [
        ['control', 'treatment'], ['treatment', 'control'],
        ['control', 'treatment'], ['treatment', 'control'],
    ]);
    assert.deepEqual(delta(100, 75), { control: 100, treatment: 75, difference: -25, percent: -25 });
    assert.equal(delta(100, 0).percent, -100);
    for (const baseline of [0, -1, NaN, Infinity, null]) assert.throws(() => delta(baseline, 1), /baseline/);
    assert.throws(() => delta(1, undefined), /baseline/);
});

test('comparison requires the same published module selection and fewer declared locals', () => {
    const control = { modules: [{ name: 'owner.wasm' }], totalLocals: 3 };
    validatePublishedLocals(control, { ...control, totalLocals: 1 });
    for (const totalLocals of [3, 4]) {
        assert.throws(() => validatePublishedLocals(control, { ...control, totalLocals }), /did not reduce/);
    }
    assert.throws(() => validatePublishedLocals(control, { modules: [], totalLocals: 0 }), /selections differ/);
    assert.throws(() => validatePublishedLocals({ ...control, totalLocals: 0 }, control), /No control locals/);
});

const counts = { 'cold-runs': 2, 'warm-runs': 2, 'walkthrough-runs': 2 };
function result(profile, values = [10.25, 20.75], download = 100) {
    const rawSamples = Object.fromEntries([
        'time-to-reach-managed-cold', 'time-to-reach-managed-warm',
        'time-to-create-dotnet-cold', 'time-to-create-dotnet-warm',
        ...(profile === 'desktop' ? ['havit-walkthrough'] : []),
    ].map(metric => [metric, [...values]]));
    return {
        meta: { engine: 'chrome', profile, runtime: 'coreclr', preset: 'aot' },
        rawSamples,
        samples: Object.fromEntries(Object.keys(rawSamples).map(metric => [metric, values.length])),
        metrics: { ...Object.fromEntries(Object.keys(rawSamples).map(metric => [metric, 999])),
            'download-size-cold': download },
    };
}

test('measurement validation refuses partial raw data, missing walkthroughs, invalid timings and profiles', () => {
    validateResult(result('desktop'), 'desktop', counts);
    validateResult(result('mobile'), 'mobile', counts);
    for (const change of [
        value => { value.rawSamples['time-to-reach-managed-cold'].pop(); },
        value => { delete value.rawSamples['havit-walkthrough']; },
        value => { value.rawSamples['time-to-create-dotnet-warm'][0] = NaN; },
        value => { value.samples['time-to-reach-managed-warm'] = 1; },
        value => { value.metrics['havit-walkthrough'] = 0; },
        value => { delete value.metrics['download-size-cold']; },
    ]) {
        const value = result('desktop');
        change(value);
        assert.throws(() => validateResult(value, 'desktop', counts));
    }
    assert.throws(() => validateResult(result('other'), 'other', counts), /Unexpected browser profile/);
});

test('summary aggregates unrounded raw samples and one cold-download observation per invocation', () => {
    const measurements = [];
    for (const round of [1, 2]) {
        for (const arm of ['control', 'treatment']) {
            measurements.push({ round, arm, results: ['desktop', 'mobile'].map(profile => ({
                result: result(profile, arm === 'control' ? [10.25, 20.75] : [5.125, 10.375],
                    arm === 'control' ? round * 100 : round * 80),
            })) });
        }
    }
    const summary = summarize(measurements);
    assert.equal(summary['desktop/time-to-reach-managed-cold'].control, 15.5);
    assert.equal(summary['desktop/time-to-reach-managed-cold'].percent, -50);
    assert.equal(summary['desktop/time-to-reach-managed-cold'].controlSamples, 4);
    assert.equal(summary['desktop/download-size-cold'].control, 150);
    assert.equal(summary['desktop/download-size-cold'].controlSamples, 2);
    assert.equal(summary['desktop/download-size-cold'].treatment, 120);
    assert.equal(summary['mobile/havit-walkthrough'], undefined);
    assert.throws(() => summarize(measurements.filter(item => item.arm === 'control')), /Incomplete comparison/);
    assert.throws(() => summarize(measurements.slice(1)), /Incomplete comparison/);
});

function moduleBytes(locals, payload = 42) {
    const section = (id, bytes) => [id, bytes.length, ...bytes];
    return Buffer.from([
        0, 97, 115, 109, 1, 0, 0, 0,
        ...section(1, [1, 0x60, 1, 0x7f, 0]),
        ...section(3, [1, 0]),
        ...section(10, [1, 4, 1, locals, 0x7f, 0x0b]),
        ...section(11, [1, 1, 1, payload]),
    ]);
}

async function publishedArm(t, locals, payload = 42) {
    const publishDir = await mkdtemp(join(tmpdir(), 'r2r-published-'));
    t.after(() => rm(publishDir, { recursive: true, force: true }));
    const framework = join(publishDir, 'wwwroot/_framework');
    await mkdir(framework, { recursive: true });
    const boot = { resources: {
        coreAssembly: [{ virtualPath: 'owner.r2r.wasm', name: 'owner.r2r.fingerprint.wasm', tableSize: 1 }],
        assembly: [{ virtualPath: 'facade.wasm', name: 'facade.fingerprint.wasm' }],
        wasmNative: [{ name: 'dotnet.native.wasm' }],
    } };
    const loader = `export const config = /*json-start*/${JSON.stringify(boot)}/*json-end*/;`;
    await writeFile(join(framework, 'owner.r2r.fingerprint.wasm'), moduleBytes(locals, payload));
    await writeFile(join(framework, 'facade.fingerprint.wasm'), moduleBytes(0));
    await writeFile(join(framework, 'unused.r2r.wasm'), moduleBytes(100));
    await writeFile(join(framework, 'dotnet.js'), loader);
    return { manifest: { publishDir } };
}

test('publication counts actual managed modules, not unused stubs or native runtime, without hash checks', async t => {
    const before = await publishedLocals(await publishedArm(t, 3));
    const after = await publishedLocals(await publishedArm(t, 1, 43));
    assert.equal(before.totalLocals, 3);
    assert.equal(after.totalLocals, 1);
    assert.deepEqual(after.modules.map(module => [module.name, module.kind, module.locals]), [
        ['facade.wasm', 'il-only', [0]], ['owner.r2r.wasm', 'r2r', [1]],
    ]);
    validatePublishedLocals(before, after);
});

test('publication rejects malformed modules, empty/duplicate selections and out-of-scope paths', async t => {
    const arm = await publishedArm(t, 3);
    const framework = join(arm.manifest.publishDir, 'wwwroot/_framework');
    await writeFile(join(framework, 'owner.r2r.fingerprint.wasm'), Buffer.from([0]));
    await assert.rejects(publishedLocals(arm), /Truncated/);
    for (const [resources, error] of [
        [{}, /No published/],
        [{ assembly: [{ virtualPath: 'a', name: 'unused.r2r.wasm' }, { virtualPath: 'a', name: 'unused.r2r.wasm' }] }, /duplicate/],
        [{ assembly: [{ virtualPath: 'a', name: '../outside.wasm' }] }, /Invalid managed module path/],
    ]) {
        await writeFile(join(framework, 'dotnet.js'), `/*json-start*/${JSON.stringify({ resources })}/*json-end*/`);
        await assert.rejects(publishedLocals(arm), error);
    }
});
