#!/usr/bin/env node
// Vérifie qu'un plugin Obsidian compilé peut se charger sans Node (iOS, Android).
// Usage : node check-mobile.mjs [dossier contenant manifest.json et main.js]
// Attention : exécute le premier niveau de main.js. À lancer sur son propre code
// (le module vm de Node n'est pas un bac à sable de sécurité).
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const dir = resolve(process.argv[2] ?? '.');
const errors = [];
const warnings = [];

for (const f of ['manifest.json', 'main.js']) {
	if (!existsSync(join(dir, f))) {
		console.error(`ERREUR  ${f} introuvable dans ${dir} (lancer npm run build ?)`);
		process.exit(1);
	}
}

const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
for (const k of ['id', 'name', 'version', 'minAppVersion', 'description', 'author']) {
	if (typeof manifest[k] !== 'string' || !manifest[k]) errors.push(`manifest.json : "${k}" manquant`);
}
if (manifest.isDesktopOnly !== false) errors.push('manifest.json : isDesktopOnly doit valoir false pour iOS/Android');
if (!/^[a-z0-9-]+$/.test(manifest.id ?? '') || /obsidian|plugin$/.test(manifest.id ?? '')) {
	errors.push(`manifest.json : id "${manifest.id}" refusé (minuscules et tirets, sans "obsidian", ne finit pas par "plugin")`);
}
if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? '')) errors.push('manifest.json : version doit être au format x.y.z');

const code = readFileSync(join(dir, 'main.js'), 'utf8');
if (/\(\?<[=!]/.test(code)) errors.push('main.js : regex lookbehind, illisible par iOS < 16.4');

const isNode = (m) => m === 'electron' || m.startsWith('node:') || builtinModules.includes(m);
const required = new Set([...code.matchAll(/\b(?:require|import)\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map((m) => m[1]));
for (const m of required) {
	if (isNode(m)) warnings.push(`main.js : charge "${m}", à garder derrière Platform.isDesktopApp`);
}
if (/\bBroadcastChannel\b/.test(code)) warnings.push('main.js : BroadcastChannel est absent d’iOS < 15.4');
if (/(?<![.\w$])fetch\(/.test(code)) warnings.push('main.js : fetch() est soumis à CORS, préférer requestUrl');

// Objet factice : utilisable comme classe, fonction ou espace de noms.
const stub = () => new Proxy(class {}, {
	get(t, k) {
		if (k in t || typeof k === 'symbol') return t[k];
		return (t[k] = stub());
	},
	apply: () => stub(),
});
const provided = (m) => m === 'obsidian' || /^@(codemirror|lezer)\//.test(m);
const module = { exports: {} };
const sandbox = {
	module, exports: module.exports, console,
	require(m) {
		if (provided(m)) return stub();
		throw new Error(`module "${m}" indisponible sur mobile`);
	},
};
// API web présentes dans une WebView ; ni process, ni Buffer, ni global.
for (const k of ['URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'crypto', 'fetch', 'Request', 'Response',
	'Headers', 'FormData', 'Blob', 'AbortController', 'AbortSignal', 'Event', 'EventTarget', 'WebSocket',
	'ReadableStream', 'WritableStream', 'TransformStream', 'atob', 'btoa', 'structuredClone', 'queueMicrotask',
	'BroadcastChannel',
	'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) {
	if (k in globalThis) sandbox[k] = globalThis[k];
}
for (const k of ['document', 'navigator', 'localStorage', 'indexedDB', 'HTMLElement', 'Element', 'Node']) sandbox[k] = stub();
sandbox.window = sandbox.self = sandbox.activeWindow = sandbox;
sandbox.activeDocument = sandbox.document;

try {
	// Comme Obsidian : enveloppé dans une fonction, pour que les variables du bundle restent locales.
	const wrapped = `(function (module, exports, require) {${code}\n})(module, exports, require)`;
	vm.runInNewContext(wrapped, sandbox, { filename: 'main.js', timeout: 10_000 });
	const out = module.exports;
	if (typeof (out?.default ?? out) !== 'function') errors.push('main.js : aucune classe exportée par défaut');
} catch (e) {
	errors.push(`main.js : échec du chargement sans Node : ${e?.message ?? e}`);
}

for (const w of warnings) console.log(`ATTENTION  ${w}`);
for (const e of errors) console.log(`ERREUR  ${e}`);
if (!errors.length) console.log('OK  main.js se charge sans Node (onload() non exécuté)');
process.exit(errors.length ? 1 : 0);
