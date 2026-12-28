const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');

/**
 * Guard against ES6 `class` syntax in the client bundle and shared modules.
 *
 * Paseo's mobile Hermes runtime evaluates `clientBundle` via `Function(...)`
 * without Babel transpilation; ES6 `class` declarations/expressions throw a
 * SyntaxError and silently prevent updated client bundles from loading on iOS.
 */
function stripCommentsAndStrings(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
}

function collectTsFiles(rootDir, relDir) {
  const out = [];
  const full = path.join(rootDir, relDir);
  if (!fs.existsSync(full)) return out;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(rootDir, rel));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

test('client and shared sources contain no ES6 class syntax (Hermes Function() compatibility)', () => {
  const root = path.resolve(__dirname, '..');
  const files = [
    'index.client.tsx',
    ...collectTsFiles(root, 'client'),
    ...collectTsFiles(root, 'shared'),
  ];

  const offenders = [];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    const stripped = stripCommentsAndStrings(text);
    if (/\bclass\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\s*(?:extends\b|\{)|extends\b|\{)/.test(stripped)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `ES6 class syntax found in client/shared sources (breaks mobile Hermes): ${offenders.join(', ')}`,
  );
});

test('PluginsBoundary works via ES5 prototype inheritance without class syntax', () => {
  require('./register-typescript.cjs');
  const originalLoad = Module._load;
  function BaseComponent(props) {
    this.props = props || {};
    this.state = {};
  }
  BaseComponent.prototype.setState = function setState(next) {
    this.state = Object.assign({}, this.state, next);
  };
  const stubReact = {
    Component: BaseComponent,
    createElement: (type, props) => ({ type, props }),
  };
  Module._load = function load(request) {
    if (request === 'react') return stubReact;
    if (request === 'react-native') return { Text: function () {}, View: function () {} };
    return originalLoad.apply(this, arguments);
  };
  const guardPath = require.resolve('../client/dsh-plugins-guard.tsx');
  delete require.cache[guardPath];
  let PluginsBoundary;
  try {
    ({ PluginsBoundary } = require(guardPath));
  } finally {
    Module._load = originalLoad;
    delete require.cache[guardPath];
  }

  assert.equal(typeof PluginsBoundary, 'function');
  const err = new Error('boom');
  assert.deepEqual(PluginsBoundary.getDerivedStateFromError(err), { failed: true, error: err });
  const instance = new PluginsBoundary({
    fallback: (e) => `ERR:${e && e.message}`,
    children: 'OK',
  });
  assert.equal(instance.state.failed, false);
  assert.equal(instance.render(), 'OK');
  instance.setState({ failed: true, error: err });
  assert.equal(instance.render(), 'ERR:boom');
  assert.equal(typeof instance.componentDidCatch, 'function');
});
