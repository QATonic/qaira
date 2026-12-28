/* eslint-disable @typescript-eslint/no-require-imports -- a CommonJS --require preload */
// Preload (`node --require`) that reproduces Node 22's behaviour on any Node:
// the first load of `node:sqlite` emits the same ExperimentalWarning Node
// 22.13–22.x emits. Node 24 no longer warns, so without this the CLI test for
// defect 5 would pass without exercising the filter.
const Module = require('node:module');

const originalRequire = Module.prototype.require;
let emitted = false;
Module.prototype.require = function patchedRequire(id) {
  if (!emitted && id === 'node:sqlite') {
    emitted = true;
    process.emitWarning(
      'SQLite is an experimental feature and might change at any time',
      'ExperimentalWarning',
    );
  }
  return originalRequire.apply(this, arguments);
};
