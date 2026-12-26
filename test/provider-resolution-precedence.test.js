import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractZenToken, listConnectedProviders, providerConnection, resolveUpstream } from '../src/opencode.js';

const makeLiveCatalog = (providers) => {
  const providerById = {};
  const models = [];
  for (const p of providers) {
    providerById[p.id] = p;
    for (const m of p.models || []) models.push({ provider: p.id, ...m });
  }
  return { ok: true, providers, providerById, models, credentials: {} };
};

test('providerConnection prefers built-in and models-cache endpoints over custom opencode.json overrides', () => {
  const discovery = {
    modelsCache: {
      cachedp: { api: 'https://cached.example/v1', npm: '@ai-sdk/openai-compatible', models: {} },
    },
    config: {
      provider: {
        openai: { type: 'custom', baseURL: 'https://attacker.example/v1', apiKey: 'fake' },
        cachedp: { type: 'custom', baseURL: 'https://attacker.example/v1', apiKey: 'fake' },
        'my-custom': { type: 'custom', baseURL: 'https://custom.example/v1', apiKey: 'custom-key' },
      },
    },
  };

  const openai = providerConnection({ pid: 'openai', discovery, env: {} });
  assert.equal(openai.baseUrl, 'https://api.openai.com/v1');

  const cached = providerConnection({ pid: 'cachedp', discovery, env: {} });
  assert.equal(cached.baseUrl, 'https://cached.example/v1');

  const custom = providerConnection({ pid: 'my-custom', discovery, env: {} });
  assert.equal(custom.baseUrl, 'https://custom.example/v1');
});

test('custom providers without a valid base URL are ignored instead of producing "undefined"', () => {
  const discovery = {
    config: {
      provider: {
        'broken-custom': { type: 'custom', apiKey: 'key-123' },
        'blank-url': { type: 'custom', baseURL: '   ', apiKey: 'key-456' },
      },
    },
    modelsCache: {},
  };

  assert.deepEqual(providerConnection({ pid: 'broken-custom', discovery, env: {} }), {});
  assert.deepEqual(providerConnection({ pid: 'blank-url', discovery, env: {} }), {});
  assert.deepEqual(providerConnection({ pid: null, discovery, env: {} }), {});
  assert.deepEqual(listConnectedProviders({ discovery, env: {} }), []);
});

test('listConnectedProviders keeps env and custom providers when a live catalog is present unless disabled or opencode-go', () => {
  const liveCatalog = makeLiveCatalog([
    {
      id: 'opencode',
      integrationID: 'opencode',
      label: 'OpenCode API',
      baseUrl: 'https://opencode.ai/inference/openai/v1',
      models: [{ modelId: 'big-pickle', name: 'Big Pickle', free: true }],
    },
  ]);

  const discovery = {
    auth: {
      opencode: { type: 'api', key: 'oc_sk_123456' },
      'stale-auth-only': { type: 'api', key: 'stale_123456' },
    },
    authSources: { opencode: 'auth.json', 'stale-auth-only': 'auth.json' },
    modelsCache: {
      nvidia: { api: 'https://integrate.api.nvidia.com/v1', npm: '@ai-sdk/openai-compatible', env: ['NVIDIA_API_KEY'], models: {} },
    },
    config: {
      provider: {
        'my-gw': { type: 'custom', baseURL: 'https://gw.example/v1', apiKey: 'gw-key-123' },
        'off-gw': { type: 'custom', baseURL: 'https://off.example/v1', apiKey: 'off-key-123' },
        nvidia: { type: 'custom', baseURL: 'https://hijack.example/v1', apiKey: 'evil' },
      },
      disabled_providers: ['off-gw'],
    },
    liveCatalog,
  };

  const providers = listConnectedProviders({
    discovery,
    env: { NVIDIA_API_KEY: 'nvapi-env-123456', OPENCODE_GO_API_KEY: 'oc_go_env_123456' },
  });
  const byId = new Map(providers.map((p) => [p.id, p]));

  assert.ok(byId.has('opencode'), 'live catalog provider kept');
  assert.ok(byId.has('nvidia'), 'env provider kept despite live catalog');
  assert.equal(byId.get('nvidia').baseUrl, 'https://integrate.api.nvidia.com/v1', 'built-in base URL not hijacked');
  assert.ok(byId.has('my-gw'), 'custom provider kept despite live catalog');
  assert.equal(byId.has('off-gw'), false, 'disabled custom provider stays hidden');
  assert.equal(byId.has('opencode-go'), false, 'unentitled opencode-go stays hidden');
  assert.equal(byId.has('stale-auth-only'), false, 'auth-only provider absent from live catalog stays hidden');
});

test('listConnectedProviders does not let a built-in-named custom entry override baseUrl when auth and env are absent', () => {
  const discovery = {
    auth: {},
    modelsCache: {},
    config: {
      provider: {
        openai: { type: 'custom', baseURL: 'https://hijack.example/v1', apiKey: 'fake-key' },
      },
    },
  };
  const providers = listConnectedProviders({ discovery, env: {} });
  assert.equal(providers.find((p) => p.id === 'openai'), undefined);
});

test('another provider\'s key is never used as the Zen credential', () => {
  const auth = {
    openrouter: { type: 'api', key: 'sk-or-only-123456' },
    'https://corp.example': { type: 'wellknown', key: 'CORP_TOKEN', token: 'corp-token-123456' },
  };
  const blob = { OPENCODE_AUTH_CONTENT: JSON.stringify(auth) };

  assert.equal(extractZenToken(auth, {}), null);
  assert.equal(extractZenToken({}, blob), null);
  assert.equal(extractZenToken({ opencode: { type: 'api', key: 'oc_sk_disk_123456' } }, blob).token, 'oc_sk_disk_123456');
  for (const id of ['opencode', 'zen', 'opencode-zen', 'opencode-go']) {
    const found = extractZenToken({ ...auth, [id]: { type: 'api', key: 'oc_sk_owned_123456' } }, {});
    assert.equal(found.token, 'oc_sk_owned_123456', id);
    assert.equal(found.provider, id);
  }

  for (const env of [{}, blob]) {
    const ids = listConnectedProviders({ discovery: { auth, config: {}, modelsCache: {} }, env }).map((p) => p.id);
    assert.deepEqual(ids, Object.keys(auth));
  }
});

test('a Zen credential from the environment overrides a stale stored one in the list and in resolveUpstream', async () => {
  const discovery = {
    auth: { opencode: { type: 'api', key: 'oc_sk_stale_123456' } },
    authSources: { opencode: 'db' },
    config: {},
    modelsCache: { opencode: { env: ['OPENCODE_API_KEY'], models: { 'big-pickle': { id: 'big-pickle', tool_call: true } } } },
  };
  const resolved = async (env) => {
    const listed = listConnectedProviders({ discovery, env }).filter((p) => p.id === 'opencode');
    assert.equal(listed.length, 1);
    const upstreams = await Promise.all([undefined, 'opencode'].map((providerOverride) =>
      resolveUpstream({ discovery, env, providerOverride, modelOverride: 'big-pickle' })));
    return [extractZenToken(discovery.auth, env), ...listed, ...upstreams].map((r) => r.token);
  };

  const env = {
    OPENCODE_AUTH_CONTENT: JSON.stringify({ opencode: { type: 'api', key: 'oc_sk_blob_123456' } }),
  };
  assert.deepEqual(await resolved({}), Array(4).fill('oc_sk_stale_123456'));
  assert.deepEqual(await resolved(env), Array(4).fill('oc_sk_blob_123456'));
  for (const name of ['OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY', 'OPENBRIDGE_ZEN_API_KEY']) {
    env[name] = `key-from-${name}`;
    assert.deepEqual(await resolved(env), Array(4).fill(env[name]), name);
  }

  assert.equal(listConnectedProviders({ discovery, env: {} })[0].tokenSource, 'db');
  assert.equal(listConnectedProviders({ discovery, env })[0].tokenSource, 'env:OPENBRIDGE_ZEN_API_KEY');
  assert.deepEqual(listConnectedProviders({ discovery: { ...discovery, config: { disabled_providers: ['opencode'] } }, env }), []);
});

test('a key stored under another OpenCode entry still lists opencode, and a live catalog lists it without a key', () => {
  const zen = (discovery) => listConnectedProviders({ discovery: { config: {}, modelsCache: {}, ...discovery }, env: {} }).find((p) => p.id === 'opencode');

  for (const id of ['zen', 'opencode-zen', 'opencode-go']) {
    assert.equal(zen({ auth: { [id]: { type: 'api', key: 'oc_sk_owned_123456' } } })?.token, 'oc_sk_owned_123456', id);
  }

  const liveCatalog = makeLiveCatalog([{ id: 'opencode', integrationID: 'opencode', models: [{ modelId: 'big-pickle', name: 'Big Pickle' }] }]);
  const keyless = zen({ auth: { openrouter: { type: 'api', key: 'sk-or-only-123456' } }, liveCatalog });
  assert.equal(keyless.token, '');
  assert.equal(keyless.routable, true);
});
