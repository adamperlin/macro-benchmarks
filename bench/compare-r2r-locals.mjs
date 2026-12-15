import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rmdir, stat, writeFile } from 'node:fs/promises';
import { cpus, hostname, release, totalmem } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runCommand } from './local-command.mjs';
import { probeBrowsers } from './local-prerequisites.mjs';
import { discover, parseOptions as parsePublishOptions, publish, selectTar } from './local-runtime.mjs';
import { discoverOptimizer, inspectModule } from './r2r-locals.mjs';
import { sortedIQM, sortedMedian } from './src/lib/stats.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const loader = join(repoRoot, 'bench/node_modules/tsx/dist/loader.mjs');
const measurementScript = pathToFileURL(join(repoRoot, 'bench/src/scripts/measure-local-runtime.ts')).href;
const publisherStrings = [
    'sdk', 'packages-dir', 'runtime-version', 'wasm-sdk-version',
    'crossgen2-tasks', 'crossgen2-dir', 'tfm', 'aspnet-version', 'runtime-commit',
];
const help = `Compare untreated Havit composite R2R with wasm-opt --coalesce-locals (Node.js >= 24).

node bench/compare-r2r-locals.mjs --runtime-repo <path> [options]

  --wasm-opt <executable>       Default: runtime checkout's provisioned Binaryen
  --system-chrome              Use installed Google Chrome, otherwise installed Playwright Chromium
  --rounds <n>                 Default: 4, alternating control/treatment then treatment/control
  --cold-runs <n>              Default: 10 per arm/profile/round
  --warm-runs <n>              Default: 10 per arm/profile/round
  --walkthrough-runs <n>       Default: 10 desktop samples per arm/round
  --timeout <ms>               Default: 60000
  --output <directory>         Default: artifacts/r2r-locals-comparisons
  --configuration <value>      Release (default) or Debug, used for both arms
  --help                      Show this help

Both arms use Chrome desktop and simulated mobile, CoreCLR, and composite R2R.
Publisher overrides forwarded to BOTH arms:
${publisherStrings.map(key => `--${key}`).join(', ')},
--use-sdk-crossgen2, and repeatable --exclude-source.
No runtime source builds, checkout changes, tool installs, browser fallback, or cached baselines.`;

// Validate sampling here; leave SDK/package/compiler option rules to the existing publisher.
export function parseOptions(args) {
    const { values } = parseArgs({
        args,
        options: {
            'runtime-repo': { type: 'string' },
            ...Object.fromEntries(publisherStrings.map(key => [key, { type: 'string' }])),
            'use-sdk-crossgen2': { type: 'boolean', default: false },
            'exclude-source': { type: 'string', multiple: true },
            configuration: { type: 'string', default: 'Release' },
            'wasm-opt': { type: 'string' },
            'system-chrome': { type: 'boolean', default: false },
            rounds: { type: 'string', default: '4' },
            'cold-runs': { type: 'string', default: '10' },
            'warm-runs': { type: 'string', default: '10' },
            'walkthrough-runs': { type: 'string', default: '10' },
            timeout: { type: 'string', default: '60000' },
            output: { type: 'string', default: join(repoRoot, 'artifacts/r2r-locals-comparisons') },
            help: { type: 'boolean', default: false },
        },
    });
    if (values.help) return values;
    for (const key of ['rounds', 'cold-runs', 'warm-runs', 'walkthrough-runs', 'timeout']) {
        if (!/^[1-9]\d*$/.test(values[key]) || !Number.isSafeInteger(Number(values[key]))) {
            throw new Error(`--${key} requires a positive safe integer.`);
        }
        values[key] = Number(values[key]);
    }
    parsePublishOptions(publishArgs(values, 'control'));
    return values;
}

function publishArgs(options, arm, optimizer) {
    const args = ['--runtime', 'coreclr', '--variant', 'composite',
        '--configuration', options.configuration, '--label', `locals-${arm}`];
    if (options['runtime-repo']) args.push('--runtime-repo', resolve(options['runtime-repo']));
    for (const key of publisherStrings) {
        if (options[key]) args.push(`--${key}`, options[key]);
    }
    for (const source of options['exclude-source'] ?? []) args.push('--exclude-source', source);
    if (options['use-sdk-crossgen2']) args.push('--use-sdk-crossgen2');
    if (arm === 'control') args.push('--record-r2r-modules');
    else args.push('--r2r-wasm-opt', 'coalesce-locals', '--wasm-opt', optimizer);
    return args;
}

// Alternate which arm goes first; browser measurements are always sequential.
export function measurementOrder(round) {
    return round % 2 === 0 ? ['control', 'treatment'] : ['treatment', 'control'];
}

export function delta(control, treatment) {
    assert.ok(Number.isFinite(control) && control > 0 && Number.isFinite(treatment) && treatment >= 0,
        'Comparison requires a positive baseline and a nonnegative finite treatment');
    return { control, treatment, difference: treatment - control, percent: (treatment / control - 1) * 100 };
}

async function browserIdentity(options) {
    const [check] = await probeBrowsers({ engines: ['chrome'], systemChrome: options['system-chrome'] });
    if (!check?.ok) throw new Error(`Selected Chrome browser is unavailable: ${check?.detail}\n` +
        'Install the selected browser explicitly; no browser will be installed or substituted.');
    return { channel: options['system-chrome'] ? 'chrome' : 'chromium', version: check.detail };
}

async function loadArm(manifestPath) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.runtime, 'coreclr');
    assert.equal(manifest.variant, 'composite');
    const evidence = JSON.parse(await readFile(manifest.r2rProcessing.evidencePath, 'utf8'));
    return { manifestPath, manifest, evidence };
}

// Count the modules actually served, excluding native runtime WASM and unused generated stubs.
export async function publishedLocals(arm) {
    const root = join(arm.manifest.publishDir, 'wwwroot', '_framework');
    const text = await readFile(join(root, 'dotnet.js'), 'utf8');
    const match = /\/\*json-start\*\/([\s\S]*?)\/\*json-end\*\//.exec(text);
    assert.ok(match, 'Missing embedded boot configuration');
    const boot = JSON.parse(match[1]);
    const resources = [...(boot.resources.coreAssembly ?? []), ...(boot.resources.assembly ?? [])];
    assert.ok(resources.length > 0, 'No published managed modules');
    const seen = new Set(), modules = [];
    for (const resource of resources) {
        assert.ok(typeof resource.virtualPath === 'string' && !seen.has(resource.virtualPath),
            'Missing or duplicate published module name');
        seen.add(resource.virtualPath);
        const path = resolve(root, resource.name);
        assert.ok(path.startsWith(root + sep) && path.endsWith('.wasm'), 'Invalid managed module path');
        modules.push({ name: resource.virtualPath, kind: resource.tableSize > 0 ? 'r2r' : 'il-only',
            ...inspectModule(await readFile(path)) });
    }
    return { modules: modules.sort((a, b) => a.name.localeCompare(b.name)),
        totalLocals: modules.reduce((sum, module) => sum + module.totalLocals, 0) };
}

// Compare published local counts directly; Binaryen/build encoding differences are not rejected.
export function validatePublishedLocals(control, treatment) {
    assert.deepEqual(control.modules.map(module => module.name), treatment.modules.map(module => module.name),
        'Published module selections differ');
    assert.ok(control.modules.length > 0 && Number.isSafeInteger(control.totalLocals) && control.totalLocals > 0,
        'No control locals to compare');
    assert.ok(Number.isSafeInteger(treatment.totalLocals) && treatment.totalLocals >= 0, 'Invalid treatment local count');
    assert.ok(treatment.totalLocals < control.totalLocals, 'Published treatment did not reduce total declared locals');
}

const startupMetrics = [
    'time-to-reach-managed-cold', 'time-to-reach-managed-warm',
    'time-to-create-dotnet-cold', 'time-to-create-dotnet-warm',
];

// Aggregate metrics can look valid after a partial failure; require complete, valid raw samples too.
export function validateResult(result, profile, options) {
    assert.ok(['desktop', 'mobile'].includes(profile), 'Unexpected browser profile');
    assert.equal(result.meta?.engine, 'chrome');
    assert.equal(result.meta?.profile, profile);
    assert.equal(result.meta?.runtime, 'coreclr');
    assert.equal(result.meta?.preset, 'aot');
    const metrics = profile === 'desktop' ? [...startupMetrics, 'havit-walkthrough'] : startupMetrics;
    for (const metric of metrics) {
        const count = options[metric === 'havit-walkthrough' ? 'walkthrough-runs' :
            metric.endsWith('-cold') ? 'cold-runs' : 'warm-runs'];
        const samples = result.rawSamples?.[metric];
        assert.ok(Array.isArray(samples) && samples.length === count &&
            samples.every(value => Number.isFinite(value) && value > 0), `Incomplete/invalid raw samples: ${metric}`);
        assert.equal(result.samples?.[metric], count, `Incomplete sample count: ${metric}`);
        assert.ok(Number.isFinite(result.metrics?.[metric]) && result.metrics[metric] > 0, `Invalid metric: ${metric}`);
    }
    assert.ok(Number.isFinite(result.metrics?.['download-size-cold']) && result.metrics['download-size-cold'] > 0,
        'Missing cold download observation');
}

// Use paths returned by this invocation, avoiding "latest results" races or stale measurement reuse.
async function measure(arm, round, options, directory) {
    const recordPath = join(directory, `round-${round + 1}-${arm.name}.json`);
    const args = ['--profile', 'desktop,mobile'];
    for (const key of ['cold-runs', 'warm-runs', 'walkthrough-runs', 'timeout']) args.push(`--${key}`, String(options[key]));
    if (options['system-chrome']) args.push('--system-chrome');
    const code = `import {writeFile} from 'node:fs/promises';
import {measureManifest} from ${JSON.stringify(measurementScript)};
const record = await measureManifest(${JSON.stringify(arm.manifestPath)}, ${JSON.stringify(args)});
await writeFile(${JSON.stringify(recordPath)}, JSON.stringify(record));`;
    await runCommand(process.execPath, ['--import', loader, '--input-type=module', '--eval', code], {
        cwd: repoRoot, logPath: join(directory, `round-${round + 1}-${arm.name}.log`),
    });
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    const status = JSON.parse(await readFile(record.statusPath, 'utf8'));
    assert.equal(status.status, 'passed', 'Measurement did not pass');
    assert.equal(status.resultsDir, record.resultsDir);
    assert.equal(status.contextPath, record.contextPath);
    const results = [];
    for (const name of (await readdir(record.resultsDir)).filter(name => name.endsWith('.json') && name !== 'context.json').sort()) {
        const path = join(record.resultsDir, name), bytes = await readFile(path);
        const result = JSON.parse(bytes);
        validateResult(result, result.meta?.profile, options);
        assert.equal(result.meta.sdkVersion, arm.manifest.sdkInfo.sdkVersion, 'Measured SDK differs');
        assert.equal(result.meta.runtimeGitHash, arm.manifest.sdkInfo.runtimeGitHash, 'Measured runtime differs');
        results.push({ path, result });
    }
    assert.deepEqual(results.map(item => item.result.meta.profile).sort(), ['desktop', 'mobile']);
    return { ...record, round: round + 1, arm: arm.name, results };
}

// Pool unrounded timings with the harness statistic; download has only one observation per round.
export function summarize(measurements) {
    const summary = {};
    for (const profile of ['desktop', 'mobile']) {
        for (const metric of [...startupMetrics, ...(profile === 'desktop' ? ['havit-walkthrough'] : []), 'download-size-cold']) {
            const samples = arm => measurements.filter(item => item.arm === arm).flatMap(item =>
                item.results.filter(item => item.result.meta.profile === profile).flatMap(({ result }) =>
                    metric === 'download-size-cold' ? [result.metrics[metric]] : result.rawSamples[metric]));
            const control = samples('control'), treatment = samples('treatment');
            assert.ok(control.length > 0 && control.length === treatment.length &&
                [...control, ...treatment].every(value => Number.isFinite(value) && value > 0),
            `Incomplete comparison samples: ${profile}/${metric}`);
            const aggregate = metric === 'download-size-cold' ? sortedMedian : sortedIQM;
            summary[`${profile}/${metric}`] = {
                ...delta(aggregate(control), aggregate(treatment)),
                controlSamples: control.length, treatmentSamples: treatment.length,
                aggregation: metric === 'download-size-cold' ? 'median of first-cold observations' : 'sortedIQM',
            };
        }
    }
    return summary;
}

export async function runExperiment(options) {
    assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Node.js >= 24 is required');
    await stat(loader).catch(error => {
        throw new Error('Bench measurement loader is unavailable; run npm ci --prefix bench.', { cause: error });
    });
    const local = await discover(parsePublishOptions(publishArgs(options, 'control')));
    const optimizer = await discoverOptimizer(local.runtimeRepo, options['wasm-opt']);
    await selectTar();
    const browser = await browserIdentity(options);
    const output = resolve(options.output), lock = join(output, '.lock');
    await mkdir(output, { recursive: true });
    // The output lock prevents overlapping experiments from contaminating browser measurements.
    await mkdir(lock).catch(error => {
        if (error.code === 'EEXIST') throw new Error(`Experiment output is locked: ${lock}. Check for an active run before removing a stale lock.`);
        throw error;
    });
    let directory, record;
    const save = () => writeFile(join(directory, 'experiment.json'), JSON.stringify(record, null, 2) + '\n');
    try {
        directory = await mkdtemp(join(output, 'experiment-'));
        record = {
            schemaVersion: 1, status: 'running', startedAt: new Date().toISOString(), options, browser,
            host: { hostname: hostname(), platform: process.platform, arch: process.arch, release: release(),
                cpus: cpus().map(cpu => cpu.model), totalmem: totalmem(), node: process.version },
            inputs: local, optimizer, arms: {}, measurements: [],
            interpretation: 'Binaryen rewriting plus coalescing, not proof of locals-only causality. ' +
                'Locals are WASM declarations, not native registers or stack slots. Startup runs from main.mjs ' +
                'to managed root initialization, not first paint. Mobile is simulated; cold download includes all resources. ' +
                'Published local counts are checked; module/input hashes and payload preservation are not checked.',
        };
        console.log(`Experiment: ${directory}`);
        await save();
        // Fresh build labels/caches isolate the arms; only the treatment enables rewriting.
        for (const name of ['control', 'treatment']) {
            const manifestPath = await publish(parsePublishOptions(publishArgs(options, name, optimizer.executable)));
            record.arms[name] = { name, ...await loadArm(manifestPath) };
            await save();
            assert.equal(record.arms[name].evidence.treatment, name === 'control' ? 'none' : 'coalesce-locals');
        }
        record.publication = {};
        for (const name of ['control', 'treatment']) {
            record.publication[name] = await publishedLocals(record.arms[name]);
        }
        validatePublishedLocals(record.publication.control, record.publication.treatment);
        const published = record.publication.treatment.modules;
        console.log(`Published R2R modules: ${published.filter(module => module.kind === 'r2r').length}; ` +
            `published IL-only Webcil modules: ${published.filter(module => module.kind === 'il-only').length}`);
        await save();
        for (let round = 0; round < options.rounds; round++) {
            for (const name of measurementOrder(round)) {
                record.measurements.push(await measure(record.arms[name], round, options, directory));
                await save();
            }
        }
        assert.deepEqual(await browserIdentity(options), browser, 'Browser changed during experiment');
        record.summary = summarize(record.measurements);
        const treated = record.arms.treatment.evidence;
        record.moduleSummary = {
            locals: delta(record.publication.control.totalLocals, record.publication.treatment.totalLocals),
            generatedBytes: delta(treated.modules.reduce((n, m) => n + m.before.bytes, 0),
                treated.modules.reduce((n, m) => n + m.after.bytes, 0)),
            publishedR2RBytes: delta(...['control', 'treatment'].map(arm =>
                record.publication[arm].modules.filter(module => module.kind === 'r2r').reduce((n, m) => n + m.bytes, 0))),
            optimizerElapsedMs: treated.elapsedMs,
            modules: record.publication.control.modules.map(before => {
                const after = record.publication.treatment.modules.find(module => module.name === before.name);
                return { name: before.name, bytes: delta(before.bytes, after.bytes),
                    beforeLocals: before.totalLocals, afterLocals: after.totalLocals };
            }),
        };
        record.status = 'passed';
        record.finishedAt = new Date().toISOString();
        await save();
        console.table(record.summary);
        console.log(`Published managed-module locals: ${record.publication.control.totalLocals} -> ${record.publication.treatment.totalLocals}`);
        console.log(`Experiment: ${join(directory, 'experiment.json')}`);
        return join(directory, 'experiment.json');
    } catch (error) {
        // Retain partial publishes/logs/samples as failure evidence, never as a successful comparison.
        if (record) {
            record.status = 'failed';
            record.error = error instanceof Error ? error.message : String(error);
            await save();
        }
        throw error;
    } finally {
        await rmdir(lock);
    }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    try {
        const options = parseOptions(process.argv.slice(2));
        if (options.help) console.log(help);
        else await runExperiment(options);
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
