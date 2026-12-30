// Build only the modules changed by the runtime patches, in a private npm install.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const require = createRequire(resolve('package.json'));
const ts = require('typescript');
const modules = 'node_modules/@earendil-works';
const pi = `${modules}/pi-coding-agent`;
for (const [pkg, files] of [
  ['agent', ['agent']],
  ['coding-agent', ['core/agent-session', 'core/session-manager', 'core/extensions/types', 'core/extensions/runner', 'modes/interactive/interactive-mode', 'modes/interactive/components/user-message']],
]) {
  const dest = `${modules}/pi-${pkg === 'agent' ? 'agent-core' : pkg}`;
  if (json(`${dest}/package.json`).version !== '1.11.0') throw Error(`Unexpected runtime: ${dest}`);
  for (const name of files) {
    const fileName = `source/packages/${pkg}/src/${name}.ts`;
    const result = ts.transpileModule(read(fileName), {
      fileName, reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext,
        rewriteRelativeImportExtensions: true, sourceMap: true, inlineSources: true },
    });
    if (result.diagnostics.length) throw Error(JSON.stringify(result.diagnostics));
    const output = `${dest}/dist/${name}.js`;
    writeFileSync(output, result.outputText);
    writeFileSync(`${output}.map`, result.sourceMapText);
  }
}
const { loadExtensions } = await import(pathToFileURL(resolve(pi, 'dist/core/extensions/loader.js')));
const paths = json('bundle/package.json').pi.extensions.map(file => resolve('bundle', file));
const { extensions, errors } = await loadExtensions(paths, process.cwd());
if (errors.length || extensions.length !== 16 || new Set(paths).size !== 16) {
  throw Error(`Expected 16 extensions. Loaded ${extensions.length}. ${JSON.stringify(errors)}`);
}
console.log(`Loaded ${extensions.length} Narada extensions.`);
