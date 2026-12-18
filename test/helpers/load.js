// Resolve `require('vscode')` to the mock, then load compiled modules from out/.
const Module = require('module');
const path = require('path');
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') { return path.join(__dirname, 'vscode-mock.js'); }
  return orig.call(this, request, ...rest);
};
module.exports = name => require(path.join(__dirname, '..', '..', 'out', name));
