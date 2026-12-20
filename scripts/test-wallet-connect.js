'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { encodeFunctionData } = require('viem');

const source = fs.readFileSync(path.join(process.cwd(), 'public/payment-client.js'), 'utf8');
const abiSource = source.slice(source.indexOf('const ERC20_TRANSFER_ABI ='), source.indexOf('let config;'));
const connectionSource = source.slice(source.indexOf('async function walletConnect()'), source.indexOf('async function queryOrder()'));
const paymentSource = source.slice(source.indexOf('function selectedMethod()'), source.indexOf('function render()'));
const address = '0x1111111111111111111111111111111111111111';
const session = (chain = 8453) => ({
  expiry: Math.floor(Date.now() / 1000) + 3600,
  namespaces: { eip155: { accounts: [`eip155:${chain}:${address}`] } }
});

function harness(overrides = {}) {
  const calls = [];
  const provider = {
    connected: true,
    session: undefined,
    async connect() { calls.push('connect'); this.session = session(); },
    async disconnect() { calls.push('disconnect'); this.session = undefined; },
    async request({ method }) {
      assert.ok(this.session, 'No wallet request may run without a session');
      calls.push(method);
      if (method === 'eth_requestAccounts') return [address];
      if (method === 'eth_chainId') return '0x2105';
      throw new Error(`Unexpected request: ${method}`);
    },
    ...overrides
  };
  const messages = [];
  const sandbox = {
    config: {
      chainId: 8453,
      chainHex: '0x2105',
      chainName: 'Base',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: '0x5c8E2fd639AaBa1DdB76504fC33A608528c6f975',
      plans: {
        daily: { label: '24 小时', amount: '1000000', price: '1' },
        weekly: { label: '7 天', amount: '5000000', price: '5' },
        monthly: { label: '30 天', amount: '15000000', price: '15' }
      },
      projectId: 'test',
      disclaimerVersion: 'test'
    },
    walletPromise: undefined,
    busy: false,
    unlocked: false,
    encodeFunctionData,
    setTimeout: () => 0,
    modal: { querySelectorAll: () => [], querySelector: () => null },
    EthereumProvider: { async init() { calls.push('init'); return provider; } },
    location: { origin: 'https://example.test' },
    window: { isSecureContext: true, crypto: { subtle: {} }, ethereum: provider },
    document: { getElementById: () => ({ checked: true }) },
    pendingOrder: () => null,
    savePending: () => {},
    clearPending: () => {},
    grant: () => {},
    queryOrder: async () => {},
    message: text => messages.push(text),
    // Stop before any actual order, signature, or payment is created.
    api: async () => { calls.push('order'); throw new Error('test-stop-before-payment'); }
  };
  vm.createContext(sandbox);
  vm.runInContext(`${abiSource}\n${connectionSource}\n${paymentSource}`, sandbox);
  return { sandbox, provider, calls, messages };
}

test('relay connected without a session still awaits wallet approval before requests', async () => {
  const { sandbox, provider, calls } = harness();
  let approve;
  provider.connect = () => {
    calls.push('connect');
    return new Promise(resolve => {
      approve = () => { provider.session = session(); resolve(); };
    });
  };
  const payment = sandbox.pay('daily', true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['init', 'connect']);
  approve();
  await payment;
  assert.deepEqual(calls, ['init', 'connect', 'eth_requestAccounts', 'eth_chainId', 'order']);
});

test('valid restored session is reused regardless of relay connected flag', async () => {
  const { sandbox, calls } = harness({ connected: false, session: session() });
  await sandbox.walletConnect();
  await sandbox.walletConnect();
  assert.deepEqual(calls, ['init']);
});

test('expired session is disconnected and replaced before account requests', async () => {
  const expired = { ...session(), expiry: Math.floor(Date.now() / 1000) - 1 };
  const { sandbox, calls } = harness({ session: expired });
  await sandbox.pay('daily', true);
  assert.deepEqual(calls, ['init', 'disconnect', 'connect', 'eth_requestAccounts', 'eth_chainId', 'order']);
});

test('rejected connection makes no request or order and can be retried', async () => {
  const { sandbox, provider, calls, messages } = harness({
    async connect() { throw Object.assign(new Error('User rejected'), { code: 4001 }); }
  });
  await sandbox.pay('daily', true);
  assert.deepEqual(calls, ['init']);
  assert.match(messages.at(-1), /已取消/);
  assert.equal(sandbox.busy, false);
  provider.connect = async () => { provider.session = session(); };
  await sandbox.pay('daily', true);
  assert.deepEqual(calls, ['init', 'eth_requestAccounts', 'eth_chainId', 'order']);
});

for (const [name, nextSession] of [
  ['missing', undefined],
  ['expired', { ...session(), expiry: 1 }],
  ['invalid expiry', { ...session(), expiry: undefined }],
  ['wrong network', session(1)],
  ['missing accounts', { ...session(), namespaces: {} }]
]) {
  test(`${name} session after connect stops before account requests and order creation`, async () => {
    const { sandbox, calls, messages } = harness({
      async connect() { this.session = nextSession; }
    });
    await sandbox.pay('daily', true);
    assert.deepEqual(calls, ['init']);
    assert.match(messages.at(-1), /手机钱包/);
    assert.equal(sandbox.busy, false);
  });
}

test('disconnect race error has a Chinese recovery message', () => {
  const { sandbox } = harness();
  assert.match(sandbox.friendlyError(new Error('Please call connect() before request()')), /重置钱包连接/);
});

test('browser wallet keeps the injected-provider account authorization flow', async () => {
  const { sandbox, calls } = harness({ session: session() });
  await sandbox.pay('daily', false);
  assert.deepEqual(calls, ['eth_requestAccounts', 'eth_chainId', 'order']);
});

test('saved signature retries only the original order without reconnecting a wallet', async () => {
  const { sandbox, calls } = harness();
  sandbox.pendingOrder = () => ({ id: 'saved', key: 'private', type: 'daily', signature: 'same-signature' });
  sandbox.api = async (url, options) => {
    calls.push(url);
    assert.equal(options.headers['X-Order-Key'], 'private');
    if (options.method === 'POST') assert.equal(options.headers['PAYMENT-SIGNATURE'], 'same-signature');
    return { data: { state: options.method ? 'pending' : 'new' } };
  };
  sandbox.queryOrder = async () => calls.push('query');
  await sandbox.pay('daily', true);
  assert.deepEqual(calls, ['/api/payment/orders/saved', '/api/payment/orders/saved/pay', 'query']);
});

test('HTTP 400 with canResign clears rejected signature so next pay can re-sign cleanly', async () => {
  const { sandbox, calls, messages } = harness({ session: session() });
  let stored = { id: 'saved', key: 'private', type: 'daily', signature: 'rejected-sig' };
  sandbox.pendingOrder = () => stored ? { ...stored } : null;
  sandbox.savePending = next => { stored = { ...next }; };
  sandbox.api = async (url, options) => {
    calls.push(`${options?.method || 'GET'} ${url}`);
    if (options?.method === 'POST' && options.headers['PAYMENT-SIGNATURE']) {
      throw Object.assign(new Error('钱包 Base 主网 USDC 余额不足'), {
        status: 400,
        data: { canResign: true, invalidReason: 'invalid_exact_evm_insufficient_balance' }
      });
    }
    return { response: { status: 200 }, data: { state: 'new' } };
  };
  await sandbox.pay('daily', false);
  assert.equal(stored.id, 'saved');
  assert.equal(stored.signature, undefined);
  assert.match(messages.at(-1), /余额不足/);
  // Next attempt proceeds to wallet authorization instead of looping the rejected signature
  sandbox.api = async (url, options) => {
    calls.push(`${options?.method || 'GET'} ${url}`);
    if (!options?.method) return { data: { state: 'new' } };
    throw new Error('stop-at-challenge');
  };
  await sandbox.pay('daily', false);
  assert.ok(calls.includes('eth_requestAccounts'));
});

test('HTTP 502 preserves saved signature and does not misclassify HTTP errors as wallet disconnects', async () => {
  const { sandbox, messages } = harness();
  let stored = { id: 'saved', key: 'private', type: 'daily', signature: 'keep-sig' };
  sandbox.pendingOrder = () => ({ ...stored });
  sandbox.savePending = next => { stored = { ...next }; };
  sandbox.api = async (_url, options) => {
    if (options?.method === 'POST') {
      throw Object.assign(new Error('服务暂时不可用（HTTP 502），请稍后重试，勿重复支付。'), { status: 502, data: {} });
    }
    return { data: { state: 'new' } };
  };
  await sandbox.pay('daily', false);
  assert.equal(stored.signature, 'keep-sig');
  assert.match(messages.at(-1), /HTTP 502/);
  const expiredHttp = Object.assign(new Error('支付授权签名已过期 (expired)'), { status: 400 });
  assert.equal(sandbox.friendlyError(expiredHttp), '支付授权签名已过期 (expired)');
});

for (const [label, response] of [
  ['revoked', { data: { state: 'revoked', hasAccess: false } }],
  ['deleted', { data: { state: 'deleted', hasAccess: false } }],
  ['expired paid', { data: { state: 'paid', hasAccess: false } }],
  ['missing (404)', Object.assign(new Error('订单不存在或凭证无效'), { status: 404 })]
]) {
  test(`admin ${label} order is auto-cleared so user can pay again even on another plan`, async () => {
    const { sandbox, calls } = harness({ session: session() });
    let stored = { id: 'old-order', key: 'old-key', type: 'daily', signature: 'old-sig' };
    sandbox.pendingOrder = () => stored ? { ...stored } : null;
    sandbox.clearPending = () => { stored = null; };
    sandbox.api = async (url, options) => {
      calls.push(`${options?.method || 'GET'} ${url}`);
      if (url === '/api/payment/orders/old-order') {
        if (response instanceof Error) throw response;
        return response;
      }
      throw new Error('stop-at-new-order');
    };
    await sandbox.pay('monthly', false);
    assert.equal(stored, null);
    assert.deepEqual(calls, [
      'GET /api/payment/orders/old-order',
      'eth_requestAccounts',
      'eth_chainId',
      'POST /api/payment/orders'
    ]);
  });
}

test('direct transfer sends standard 68-byte USDC transfer calldata and submits txHash', async () => {
  const sent = [];
  const txHash = '0x' + 'ab'.repeat(32);
  const { sandbox, calls } = harness({
    session: session(),
    async request({ method, params }) {
      calls.push(method);
      if (method === 'eth_requestAccounts') return [address];
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_sendTransaction') {
        sent.push(params[0]);
        return txHash;
      }
      throw new Error(`Unexpected request: ${method}`);
    }
  });
  let stored = null;
  let granted = null;
  sandbox.pendingOrder = () => stored ? { ...stored } : null;
  sandbox.savePending = order => { stored = { ...order }; };
  sandbox.grant = (data, orderId) => { granted = { data, orderId }; };
  sandbox.api = async (url, options) => {
    calls.push(`${options?.method || 'GET'} ${url}`);
    if (url === '/api/payment/orders') return { data: { id: 'dir-1', key: 'dir-key' } };
    if (url === '/api/payment/orders/dir-1/transfer') {
      const body = JSON.parse(options.body);
      assert.equal(body.txHash, txHash);
      assert.equal(body.wallet, address);
      return { data: { hasAccess: true, state: 'paid', txHash } };
    }
    throw new Error(`Unexpected api: ${url}`);
  };
  await sandbox.pay('daily', false, 'direct');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  assert.equal(sent[0].data.length, 2 + 68 * 2); // 0x + 4-byte selector + 32-byte to + 32-byte amount
  assert.ok(sent[0].data.startsWith('0xa9059cbb'));
  assert.equal(stored.txHash, txHash);
  assert.equal(granted.orderId, 'dir-1');
});

test('saved direct txHash retries submission without triggering another transfer', async () => {
  const { sandbox, calls } = harness({ session: session() });
  const txHash = '0x' + 'cd'.repeat(32);
  let stored = { id: 'dir-2', key: 'dir-key', type: 'daily', method: 'direct', txHash, wallet: address };
  sandbox.pendingOrder = () => ({ ...stored });
  sandbox.api = async (url, options) => {
    calls.push(`${options?.method || 'GET'} ${url}`);
    if (url === '/api/payment/orders/dir-2') return { data: { state: 'new', hasAccess: false } };
    if (url === '/api/payment/orders/dir-2/transfer') {
      return { data: { state: 'pending', hasAccess: false, txHash } };
    }
    throw new Error(`Unexpected api: ${url}`);
  };
  await sandbox.pay('daily', false, 'direct');
  assert.deepEqual(calls, [
    'GET /api/payment/orders/dir-2',
    'POST /api/payment/orders/dir-2/transfer'
  ]);
});
