// Compact prose is a Python-equal view of the full schemas; argument contracts never change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {schemas} from '../src/index.js';

const PY = JSON.parse(fs.readFileSync(new URL('./fixtures/compact-schemas-python.json', import.meta.url), 'utf8'));

function withoutDescriptions(value) {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => !(key === 'description' && typeof child === 'string'))
    .map(([key, child]) => [key, withoutDescriptions(child)]));
  return value;
}

function assertFrozen(value) {
  if (value && typeof value === 'object') {
    assert.ok(Object.isFrozen(value));
    for (const child of Object.values(value)) assertFrozen(child);
  }
}

function withCompactEnv(value, run) {
  const before = process.env.VALUN_COMPACT_SCHEMAS;
  try {
    if (value === undefined) delete process.env.VALUN_COMPACT_SCHEMAS;
    else process.env.VALUN_COMPACT_SCHEMAS = value;
    run();
  } finally {
    if (before === undefined) delete process.env.VALUN_COMPACT_SCHEMAS;
    else process.env.VALUN_COMPACT_SCHEMAS = before;
  }
}

test('compact schemas match Python exactly on both networks, including descriptions and key order', () => {
  for (const [network, expected] of [[schemas.PILOT, PY.tools], [schemas.TESTNET, PY.tools_testnet], [null, PY.tools_not_joined]]) {
    const compact = schemas.forNetwork(network, true);
    assert.deepEqual(compact, expected);
    assert.equal(JSON.stringify(compact), JSON.stringify(expected));
  }
});

test('compact schemas preserve every argument contract, tool order and non-description key', () => {
  for (const network of [schemas.PILOT, schemas.TESTNET, null]) {
    const full = schemas.forNetwork(network);
    const compact = schemas.forNetwork(network, true);
    assert.equal(compact.length, 16);
    assert.equal(JSON.stringify(withoutDescriptions(compact)), JSON.stringify(withoutDescriptions(full)));
    for (const name of ['valun_propose', 'valun_respond']) {
      const tool = compact.find(t => t.name === name);
      assert.equal(tool.parameters.properties.description.type, 'string', 'the argument named description survives');
    }
    assertFrozen(compact);
    assert.throws(() => compact[4].parameters.required.push('extra'), TypeError);
  }
});

test('compact descriptions are short, the whole tool list fits 7800 bytes, and units match the network', () => {
  for (const network of [schemas.PILOT, schemas.TESTNET]) {
    const compact = schemas.forNetwork(network, true);
    const serialized = JSON.stringify(compact);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= 7800, `${network}: ${Buffer.byteLength(serialized)} bytes`);
    if (network === schemas.TESTNET) assert.ok(Buffer.byteLength(serialized, 'utf8')
      <= Buffer.byteLength(JSON.stringify(schemas.forNetwork(network)), 'utf8') * 0.25, 'at least 75% smaller on testnet');
    for (const tool of compact) {
      assert.ok(tool.description.length > 0, tool.name);
      for (const [name, property] of Object.entries(tool.parameters.properties)) {
        if ('description' in property) assert.ok(property.description.length <= 90, `${tool.name}.${name}`);
      }
    }
    if (network === schemas.TESTNET) {
      assert.doesNotMatch(serialized, /\bPC\b|pilot/i);
      assert.match(serialized, /nanoERG/);
      assert.match(serialized, /Ergo testnet/);
    } else assert.match(serialized, /\bPC\b/);
  }
});

test('forNetwork is pure by default; registration and explicit null read the environment at call time', () => {
  for (const value of [undefined, '', '0', 'false', 'no', 'off', 'anything', '1', 'true', 'TRUE', 'yes', ' On ', ' YES ']) {
    withCompactEnv(value, () => {
      const enabled = ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
      for (const network of [schemas.PILOT, schemas.TESTNET, null]) {
        const full = schemas.forNetwork(network, false);
        const compact = schemas.forNetwork(network, true);
        assert.equal(schemas.forNetwork(network), full, `pure default: ${value}`);
        assert.equal(schemas.forNetwork(network, null), enabled ? compact : full, `explicit null: ${value}`);
        assert.equal(schemas.toolSchemas(network), enabled ? compact : full, `registration default: ${value}`);
        assert.equal(schemas.toolSchemas(network, null), enabled ? compact : full);
        assert.equal(schemas.toolSchemas(network, false), full, 'explicit false overrides the environment');
        assert.equal(schemas.toolSchemas(network, true), compact, 'explicit true overrides the environment');
      }
      assert.equal(schemas.forNetwork(), schemas.forNetwork(schemas.TESTNET));
      assert.equal(schemas.toolSchemas(), schemas.toolSchemas(schemas.TESTNET));
    });
  }
});

test('environment selection is optional in browsers without process', () => {
  const nodeProcess = globalThis.process;
  try {
    delete globalThis.process;
    assert.equal(schemas.toolSchemas(), schemas.forNetwork());
    assert.equal(schemas.forNetwork(null, null), schemas.forNetwork());
    assert.equal(schemas.toolSchemas(schemas.PILOT, true), schemas.forNetwork(schemas.PILOT, true));
  } finally {
    globalThis.process = nodeProcess;
  }
});
