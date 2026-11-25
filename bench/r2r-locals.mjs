import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, rename, rm, realpath } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCommand } from './local-command.mjs';

// Enable the generated modules' WASM features without selecting any extra optimization passes.
export const compatibilityFlags = [
    '--enable-bulk-memory', '--enable-simd', '--enable-exception-handling',
    '--enable-mutable-globals', '--enable-nontrapping-float-to-int',
    '--enable-sign-ext', '--enable-reference-types',
];

// Bound every read so malformed lengths or encodings fail before any intermediate is replaced.
class Reader {
    constructor(bytes) { this.bytes = bytes; this.at = 0; }
    byte() {
        if (this.at >= this.bytes.length) throw new Error('Truncated WASM');
        return this.bytes[this.at++];
    }
    uint() {
        let value = 0;
        for (let shift = 0; shift < 35; shift += 7) {
            const byte = this.byte();
            if (shift === 28 && (byte & 0xf0)) throw new Error('Invalid WASM u32');
            value += (byte & 127) * 2 ** shift;
            if (!(byte & 128)) return value;
        }
        throw new Error('Invalid WASM LEB');
    }
    take(size) {
        if (!Number.isSafeInteger(size) || size < 0 || this.at + size > this.bytes.length) {
            throw new Error('Truncated WASM section');
        }
        const bytes = this.bytes.subarray(this.at, this.at + size);
        this.at += size;
        return bytes;
    }
    done() {
        if (this.at !== this.bytes.length) throw new Error('Unexpected WASM section contents');
    }
}

function vector(reader, read) {
    const result = [];
    for (let n = reader.uint(); n > 0; n--) result.push(read(reader));
    return result;
}

function valueType(reader) {
    const type = reader.byte();
    if (![0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f, 0x69].includes(type)) {
        throw new Error(`Unsupported WASM value type: ${type}`);
    }
    return type;
}

// Inspect section framing and local declarations, not WASM instructions. Reject unsupported formats.
export function inspectModule(bytes) {
    const reader = new Reader(bytes);
    assert.deepEqual([...reader.take(8)], [0, 97, 115, 109, 1, 0, 0, 0], 'Invalid WASM header');
    const sections = new Map();
    while (reader.at < bytes.length) {
        const id = reader.byte(), body = reader.take(reader.uint());
        if (id !== 0) {
            if (sections.has(id) || id > 13) throw new Error('Duplicate or unsupported WASM section');
            sections.set(id, body);
        }
    }
    const readSection = (id, read, fallback = []) => {
        if (!sections.has(id)) return fallback;
        const r = new Reader(sections.get(id)), value = read(r);
        r.done();
        return value;
    };
    const types = readSection(1, r => vector(r, r => {
        if (r.byte() !== 0x60) throw new Error('Unsupported WASM type definition');
        return [vector(r, valueType), vector(r, valueType)];
    }));
    const typeAt = index => {
        if (!types[index]) throw new Error('Invalid WASM type index');
        return types[index];
    };
    const functions = readSection(3, r => vector(r, r => typeAt(r.uint())));
    const locals = readSection(10, r => vector(r, r => {
        const body = new Reader(r.take(r.uint()));
        // Code-body declarations exclude parameters, so these are declared non-parameter locals.
        const groups = vector(body, r => [r.uint(), valueType(r)]);
        if (body.at === body.bytes.length || body.bytes.at(-1) !== 0x0b) {
            throw new Error('Invalid WASM function body');
        }
        return groups.reduce((sum, [count]) => sum + count, 0);
    }));
    if (locals.length !== functions.length) throw new Error('WASM code/function count mismatch');
    return {
        bytes: bytes.length, locals,
        totalLocals: locals.reduce((a, b) => a + b, 0),
    };
}

export function validateTransformation(before, after) {
    assert.equal(after.locals.length, before.locals.length, 'Optimizer changed function count');
}

async function selectedPaths(files, root) {
    // Restrict writes to this build's R2R directory, including after resolving symlinks.
    const canonicalRoot = await realpath(root), seen = new Set(), paths = [];
    for (const file of files) {
        const path = await realpath(file);
        if (!path.startsWith(canonicalRoot + sep) || dirname(path) !== canonicalRoot ||
            !path.endsWith('.wasm') || seen.has(path)) throw new Error(`Invalid/duplicate R2R output: ${file}`);
        seen.add(path);
        paths.push(path);
    }
    if (!paths.length) throw new Error('No generated R2R modules were selected');
    return paths.sort();
}

export async function recordModules({ files, root, evidencePath }) {
    // Capture the untreated control in the same evidence format without rewriting its modules.
    const modules = [];
    for (const path of await selectedPaths(files, root)) {
        const before = inspectModule(await readFile(path));
        modules.push({ name: path.slice(dirname(path).length + 1), before, after: before });
    }
    const evidence = { schemaVersion: 1, treatment: 'none', modules };
    await writeFile(evidencePath, JSON.stringify(evidence) + '\n');
    return evidence;
}

export async function optimizerIdentity(path) {
    const executable = await realpath(path);
    const version = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim();
    if (!/wasm-opt version/.test(version)) throw new Error(`Not wasm-opt: ${path}`);
    return { executable, version };
}

export async function optimizeModules({
    files, root, optimizer, evidencePath, run = runCommand, identify = optimizerIdentity,
}) {
    const paths = await selectedPaths(files, root), staged = [], modules = [];
    const identity = await identify(optimizer);
    const started = performance.now();
    try {
        // Validate every temporary output before replacing any original build output.
        for (const path of paths) {
            const before = inspectModule(await readFile(path));
            const temporary = `${path}.coalesced.tmp`;
            staged.push({ path, temporary });
            await run(identity.executable, [path, '--coalesce-locals', ...compatibilityFlags, '-o', temporary], {
                logPath: `${evidencePath}.${modules.length}.log`,
            });
            const after = inspectModule(await readFile(temporary));
            validateTransformation(before, after);
            modules.push({ name: path.slice(dirname(path).length + 1), before, after });
        }
        // Forwarding stubs may remain unchanged; require a reduction across the complete R2R set.
        const beforeLocals = modules.reduce((n, m) => n + m.before.totalLocals, 0);
        const afterLocals = modules.reduce((n, m) => n + m.after.totalLocals, 0);
        if (!modules.length || afterLocals >= beforeLocals) throw new Error('R2R optimization did not reduce total declared locals');
        assert.deepEqual(await identify(optimizer), identity, 'Optimizer changed during processing');
        for (const { path, temporary } of staged) await rename(temporary, path);
        const evidence = {
            schemaVersion: 1, treatment: 'coalesce-locals', optimizer: identity,
            args: ['--coalesce-locals', ...compatibilityFlags],
            beforeLocals, afterLocals, elapsedMs: Math.round(performance.now() - started), modules,
        };
        await writeFile(evidencePath, JSON.stringify(evidence) + '\n');
        return evidence;
    } finally {
        // Retain logs and evidence, but do not leave temporary modules for a later build to consume.
        await Promise.all(staged.map(({ temporary }) => rm(temporary, { force: true })));
    }
}

export async function discoverOptimizer(runtimeRepo, override, env = process.env) {
    if (override) return optimizerIdentity(resolve(override));
    // Linked runtime worktrees share the main checkout's version-keyed tool cache unless overridden.
    const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: runtimeRepo, encoding: 'utf8',
    }).trim();
    const version = (await readFile(join(runtimeRepo, 'src/mono/browser/emscripten-version.txt'), 'utf8')).trim();
    const host = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
    const cache = env.DOTNET_WASM_TOOL_CACHE_DIR ?? join(dirname(gitDir), '.dotnet', 'wasm-tools');
    const sdk = env.EMSDK_PATH || join(cache, 'emscripten', `${version}-${host}-${process.arch}`);
    return optimizerIdentity(join(sdk, 'bin', process.platform === 'win32' ? 'wasm-opt.exe' : 'wasm-opt'));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    try {
        const [mode, root, list, optimizer, evidencePath] = process.argv.slice(2);
        const files = (await readFile(list, 'utf8')).split(/\r?\n/).filter(Boolean);
        if (mode === 'record') await recordModules({ root, files, evidencePath });
        else if (mode === 'coalesce-locals') await optimizeModules({ root, files, optimizer, evidencePath });
        else throw new Error(`Unknown R2R processing mode: ${mode}`);
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    }
}
