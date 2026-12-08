// Test-only preload. Trace transcript accesses at the Node filesystem API boundary.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const path = process.env.PI_PROBE_SESSION_TRACE;
if (path) {
  function wrap(object, name) {
    const original = object[name];
    if (typeof original !== 'function') return;
    object[name] = function (target, ...args) {
      if ((typeof target === 'string' || target instanceof URL) && /\.jsonl$/i.test(String(target))) {
        fs.appendFileSync(path, `${name} ${String(target)}\n`);
      }
      return original.call(this, target, ...args);
    };
  }
  for (const name of ['createReadStream', 'readFile', 'readFileSync', 'open', 'openSync']) wrap(fs, name);
  for (const name of ['readFile', 'open']) wrap(fs.promises, name);
  syncBuiltinESMExports();
}
