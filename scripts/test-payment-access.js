'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
globalThis.crypto = globalThis.crypto || require('node:crypto').webcrypto;
const { keccak256, toHex } = require('viem');
const { privateKeyToAccount } = require('viem/accounts');
const { x402Client } = require('@x402/core/client');
const { ExactEvmScheme } = require('@x402/evm/exact/client');
const { encodePaymentSignatureHeader } = require('@x402/core/http');
const { createStore } = require('../services/payment/store');
const config = require('../services/payment/config');
const {
  createPaymentRouter,
  buildFacilitatorBody,
  normalizeFacilitatorUrl,
  isLoopbackUrl
} = require('../routes/payment');
const { isPaymentReceipt, isDirectTransferReceipt, createSettlementService } = require('../services/payment/settlement');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liq-payment-test-'));
  const filename = path.join(dir, 'payments.sqlite');
  let store = createStore(filename);
  const oldSecret = process.env.AUTO_TRADE_API_TOKEN;
  process.env.AUTO_TRADE_API_TOKEN = 'test-only-admin-secret';
  let submitted = 0;
  const app = express();
  app.use(express.json());
  const router = createPaymentRouter({ store,
    verify: async payload => {
      if (payload.payload.signature === 'invalid') {
        return { isValid: false, invalidReason: 'invalid_exact_evm_insufficient_balance' };
      }
      if (payload.payload.signature === 'expired') {
        return { isValid: false, invalidReason: 'invalid_exact_evm_payload_authorization_valid_before' };
      }
      return { isValid: true };
    },
    settlement: { blockNumber: async () => '0x100', start: () => { submitted++; } }
  });
  app.use('/api/payment', router);
  app.use('/api', router.checkAuth);
  app.get('/api/private', (_req, res) => res.json({ success: true }));
  app.get('/api/stream/sse', (_req, res) => { res.set('Content-Type', 'text/event-stream'); res.write('data: ready\n\n'); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(url, body, headers = {}) {
    const response = await fetch(base + url, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  const account = privateKeyToAccount('0x' + '01'.repeat(32)); // Synthetic key; never funded or broadcast.
  let paidOrder;
  try {
    assert.equal((await request('/api/private')).status, 401);
    assert.equal((await request('/api/private', null, { Cookie: 'liq_gap_token=forged' })).status, 401);
    assert.equal((await request('/api/payment/admin/grant', { secret: 'admin123' })).status, 403);
    delete process.env.AUTO_TRADE_API_TOKEN;
    assert.equal((await request('/api/payment/admin/grant', {})).status, 503);
    process.env.AUTO_TRADE_API_TOKEN = 'test-only-admin-secret';
    assert.equal((await request('/api/payment/buy/daily', { txHash: 'forged' })).status, 410);
    assert.equal((await request('/api/payment/orders', { type: 'weekly' })).status, 400);
    console.log('PASS: 未授权、伪造凭证、旧接口和默认密码均拒绝');
    const paymentConfig = (await request('/api/payment/config')).data;
    const { disclaimerVersion } = paymentConfig;
    assert.equal(paymentConfig.chainId, 8453);
    assert.equal(paymentConfig.chainHex, '0x2105');
    assert.equal(paymentConfig.network, 'eip155:8453');
    assert.equal(paymentConfig.asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    assert.equal(paymentConfig.payTo, '0x5c8E2fd639AaBa1DdB76504fC33A608528c6f975');
    assert.deepEqual(paymentConfig.methods, ['direct', 'x402']);
    assert.equal(paymentConfig.defaultMethod, 'direct');
    assert.equal(paymentConfig.testnet, false);
    assert.equal(normalizeFacilitatorUrl('https://x402facilitator.24os.cn/'), 'https://x402facilitator.24os.cn/facilitator');
    assert.equal(normalizeFacilitatorUrl('http://127.0.0.1:4020/facilitator/'), 'http://127.0.0.1:4020/facilitator');
    assert.equal(isLoopbackUrl('http://127.0.0.1:4020/facilitator'), true);
    assert.equal(isLoopbackUrl('https://x402facilitator.24os.cn/facilitator'), false);
    const sampleV1 = buildFacilitatorBody(
      { x402Version: 2, resource: { url: '/api/payment/orders/test/pay' }, payload: { signature: '0x1234', authorization: { from: account.address } } },
      config.requirements({ amount: config.plans.daily.amount }),
      'v1'
    );
    assert.equal(sampleV1.x402Version, 1);
    assert.equal(sampleV1.paymentPayload.network, 'base');
    assert.equal(sampleV1.paymentRequirements.network, 'base');
    assert.equal(sampleV1.paymentRequirements.maxAmountRequired, '1000000');
    assert.equal(sampleV1.paymentRequirements.extra.name, 'USD Coin');
    assert.equal(sampleV1.paymentRequirements.extra.version, '2');
    assert.match(sampleV1.paymentRequirements.resource, /^https:\/\//);
    assert.equal((await request('/api/payment/orders', { type: 'daily', disclaimerVersion: '2026-11-18' })).status, 400);
    const secret = process.env.AUTO_TRADE_API_TOKEN;
    const adminPath = '/api/payment/admin/whitelist';
    const expiresAt = Date.now() + 86400000;
    const spec = { username: '试用-A', expiresAt };
    assert.equal((await request(adminPath, spec)).status, 403);
    assert.equal((await request(adminPath, { ...spec, secret, expiresAt: Date.now() - 1 })).status, 400);
    const created = await request(adminPath, { ...spec, secret });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('set-cookie'), null);
    const { password, id } = created.data;
    assert.equal((await request(adminPath, { ...spec, secret, username: '试用-a' })).status, 409);
    const listing = (await request('/api/payment/admin/tokens', { secret })).data.tokens;
    assert.equal(listing[id].username, spec.username);
    assert.ok(!JSON.stringify(listing).includes(password));
    const login = pwd => request('/api/payment/whitelist/login', { username: '试用-a', password: pwd });
    assert.equal((await login('wrong')).status, 401);
    const session = await login(password);
    assert.equal(session.status, 200);
    assert.equal(session.data.expiresAt, expiresAt);
    const cookie = session.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    const authHeaders = { Cookie: cookie.split(';')[0] };
    assert.equal((await request('/api/private', null, authHeaders)).status, 200);
    assert.equal((await request(adminPath, spec, authHeaders)).status, 403);
    const editPath = `${adminPath}/${id}/expiry`;
    assert.equal((await request(editPath, { expiresAt })).status, 403);
    store.db.prepare('UPDATE orders SET expiresAt=? WHERE id=?').run(Date.now() - 1, id);
    assert.equal((await login(password)).status, 401);
    assert.equal((await request('/api/private', null, authHeaders)).status, 401);
    assert.equal((await request(editPath, { secret, expiresAt })).status, 200);
    assert.equal((await login(password)).status, 200);
    assert.equal((await request('/api/payment/admin/revoke', { secret, token: id })).status, 200);
    assert.equal((await request(editPath, { secret, expiresAt })).status, 404);
    assert.equal((await login(password)).status, 401);
    assert.equal((await request('/api/private', null, authHeaders)).status, 401);
    console.log('PASS: 白名单创建、重复账号、登录、授权隔离、失效、续期、撤销');
    const deleteCredential = (id, secret) => fetch(`${base}/api/payment/admin/credentials/${id}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret })
    });
    const disposable = store.createWhitelist('delete-test', expiresAt);
    const accessBeforeDelete = store.loginWhitelist(disposable.username, disposable.password);
    assert.equal((await deleteCredential(disposable.id, 'wrong')).status, 403);
    assert.equal((await deleteCredential(disposable.id, secret)).status, 200);
    assert.equal((await deleteCredential(disposable.id, secret)).status, 404);
    assert.ok(!store.access(accessBeforeDelete.token));
    assert.ok(!store.loginWhitelist(disposable.username, disposable.password));
    assert.ok(!store.list().some(row => row.id === disposable.id));

    for (const [type, plan] of Object.entries(config.plans)) {
      const order = (await request('/api/payment/orders', { type, disclaimerVersion })).data;
      const headers = { 'X-Order-Key': order.key };
      const url = `/api/payment/orders/${order.id}/pay`;
      assert.equal((await request(url, {})).status, 404);
      const challenge = await request(url, {}, headers);
      assert.equal(challenge.status, 402);
      assert.equal(challenge.data.accepts[0].amount, plan.amount);
      const client = new x402Client();
      client.setSpendControls({ maxAmountPerPayment: `$${plan.price}` });
      client.register(config.network, new ExactEvmScheme(account));
      const payload = await client.createPaymentPayload(challenge.data);
      assert.equal(payload.payload.authorization.value, plan.amount);
      const wrong = structuredClone(payload);
      wrong.accepted.amount = '1';
      assert.equal((await request(url, {}, { ...headers, 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(wrong) })).status, 400);
      wrong.accepted.amount = plan.amount;
      wrong.payload.signature = 'invalid';
      const insufficientRes = await request(url, {}, { ...headers, 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(wrong) });
      assert.equal(insufficientRes.status, 400);
      assert.equal(insufficientRes.data.canResign, true);
      assert.equal(insufficientRes.data.invalidReason, 'invalid_exact_evm_insufficient_balance');
      assert.match(insufficientRes.data.error, /余额不足/);
      wrong.payload.signature = 'expired';
      const expiredRes = await request(url, {}, { ...headers, 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(wrong) });
      assert.equal(expiredRes.status, 400);
      assert.equal(expiredRes.data.canResign, true);
      assert.equal(expiredRes.data.invalidReason, 'invalid_exact_evm_payload_authorization_valid_before');
      assert.match(expiredRes.data.error, /已过期/);
      assert.equal(store.get(order.id).state, 'new');
      const submittedOrder = await request(url, {}, { ...headers, 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) });
      assert.equal(submittedOrder.status, 202);
      assert.equal((await deleteCredential(order.id, secret)).status, 409);
      assert.equal(submittedOrder.data.hasAccess, false);
      assert.equal(store.access(store.get(order.id).token), undefined);
      const duplicate = (await request('/api/payment/orders', { type, disclaimerVersion })).data;
      assert.equal((await request(`/api/payment/orders/${duplicate.id}/pay`, {}, {
        'X-Order-Key': duplicate.key, 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload)
      })).status, 409);

      const stored = store.get(order.id);
      const topic = address => '0x' + address.slice(2).toLowerCase().padStart(64, '0');
      const receipt = { status: '0x1', logs: [
        { address: config.asset, topics: [keccak256(toHex('AuthorizationUsed(address,bytes32)')),
          topic(account.address), payload.payload.authorization.nonce], data: '0x' },
        { address: config.asset, topics: [keccak256(toHex('Transfer(address,address,uint256)')),
          topic(account.address), topic(config.payTo)], data: toHex(BigInt(plan.amount)) }
      ] };
      assert.equal(isPaymentReceipt(receipt, stored), true);
      assert.equal(isPaymentReceipt({ ...receipt, status: '0x0' }, stored), false);
      assert.equal(isPaymentReceipt({ ...receipt, logs: [receipt.logs[1]] }, stored), false);
      const incorrect = structuredClone(receipt);
      incorrect.logs[1].data = '0x01';
      assert.equal(isPaymentReceipt(incorrect, stored), false);
      incorrect.logs[1].address = '0x' + 'ff'.repeat(20);
      assert.equal(isPaymentReceipt(incorrect, stored), false);
      const txHash = '0x' + order.id.repeat(2);
      let settles = 0;
      const service = createSettlementService(store, {
        settle: async () => { settles++; throw new Error('Should recover without re-settling'); },
        fetchPayment: async (_url, options) => {
          const rpc = JSON.parse(options.body);
          return { ok: true, json: async () => ({ result: rpc.method === 'eth_getLogs'
            ? [{ transactionHash: txHash }] : receipt }) };
        }
      });
      service.start(order.id);
      service.start(order.id);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settles, 0);
      assert.equal(store.get(order.id).state, 'paid');
      const status = await request(`/api/payment/orders/${order.id}`, null, headers);
      assert.equal(status.data.hasAccess, true);
      assert.match(status.headers.get('set-cookie'), /HttpOnly/);
      assert.equal(store.get(order.id).expiresAt - Date.now() <= plan.duration, true);
      paidOrder = store.get(order.id);
    }
    console.log('PASS: 三套餐真实SDK签名、402挑战、金额校验、重放拒绝、链上日志核验与恢复');
    assert.ok(submitted >= 3);
    const cancelled = store.create('daily', config.plans.daily.amount, config.plans.daily.duration);
    assert.equal(store.cancel(cancelled.id), 1);
    assert.equal(store.reserve(cancelled.id, account.address, 'cancelled-nonce', {}, '0x100'), 0);
    store.complete(cancelled.id, '0x' + '11'.repeat(32));
    assert.equal(store.get(cancelled.id).state, 'cancelled');
    const expired = store.create('daily', config.plans.daily.amount, config.plans.daily.duration);
    store.reserve(expired.id, account.address, 'expired-nonce',
      { payload: { authorization: { nonce: '0x' + '22'.repeat(32), validBefore: '1' } } }, '0x100');
    let getLogsCallsOnUnused = 0;
    const expiryService = createSettlementService(store, {
      settle: async () => { throw new Error('Expired unused authorization must not settle'); },
      fetchPayment: async (_url, options) => {
        const { method } = JSON.parse(options.body);
        if (method === 'eth_getLogs') {
          getLogsCallsOnUnused++;
          return { ok: false, status: 413, text: async () => 'eth_getLogs is limited to a 200 range' };
        }
        return { ok: true, json: async () => ({ result:
          method === 'eth_getBlockByNumber' ? { timestamp: '0x1000' } : '0x0' }) };
      }
    });
    expiryService.start(expired.id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getLogsCallsOnUnused, 0);
    assert.equal(store.get(expired.id).state, 'failed');
    assert.equal(store.access(expired.token), undefined);

    // Verify chunked eth_getLogs recovers an order >200 blocks behind latest without hitting HTTP 413.
    const chunkedOrder = store.create('daily', config.plans.daily.amount, config.plans.daily.duration);
    const chunkNonce = '0x' + '33'.repeat(32);
    const chunkTx = '0x' + '44'.repeat(32);
    store.reserve(chunkedOrder.id, account.address.toLowerCase(), 'chunked-nonce',
      { payload: { authorization: { nonce: chunkNonce, validBefore: String(Math.floor(Date.now() / 1000) + 300) } } }, '0x100');
    const topicAddr = addr => '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
    const chunkReceipt = { status: '0x1', logs: [
      { address: config.asset, topics: [keccak256(toHex('AuthorizationUsed(address,bytes32)')),
        topicAddr(account.address), chunkNonce], data: '0x' },
      { address: config.asset, topics: [keccak256(toHex('Transfer(address,address,uint256)')),
        topicAddr(account.address), topicAddr(config.payTo)], data: toHex(BigInt(config.plans.daily.amount)) }
    ] };
    const logRanges = [];
    const chunkService = createSettlementService(store, {
      settle: async () => { throw new Error('Should recover from chunked logs'); },
      fetchPayment: async (_url, options) => {
        const { method, params } = JSON.parse(options.body);
        if (method === 'eth_call') return { ok: true, json: async () => ({ result: '0x1' }) };
        if (method === 'eth_blockNumber') return { ok: true, json: async () => ({ result: '0x500' }) };
        if (method === 'eth_getLogs') {
          const span = BigInt(params[0].toBlock) - BigInt(params[0].fromBlock);
          assert.ok(span <= 200n, `RPC 200-block limit exceeded: ${span}`);
          logRanges.push([BigInt(params[0].fromBlock), BigInt(params[0].toBlock)]);
          const hit = BigInt(params[0].fromBlock) <= 0x1e0n && BigInt(params[0].toBlock) >= 0x1e0n;
          return { ok: true, json: async () => ({ result: hit ? [{ transactionHash: chunkTx }] : [] }) };
        }
        return { ok: true, json: async () => ({ result: chunkReceipt }) };
      }
    });
    chunkService.start(chunkedOrder.id);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(logRanges.length >= 2);
    assert.equal(store.get(chunkedOrder.id).state, 'paid');

    // Admin revoking a pending order stops settlement and allows deleting it afterwards.
    const stuckPending = store.create('daily', config.plans.daily.amount, config.plans.daily.duration);
    store.reserve(stuckPending.id, account.address.toLowerCase(), 'stuck-pending-nonce',
      { payload: { authorization: { nonce: '0x' + '55'.repeat(32), validBefore: String(Math.floor(Date.now() / 1000) + 300) } } }, '0x100');
    assert.equal((await deleteCredential(stuckPending.id, secret)).status, 409);
    assert.equal((await request('/api/payment/admin/revoke', { secret, token: stuckPending.id })).status, 200);
    store.complete(stuckPending.id, '0x' + '66'.repeat(32));
    assert.equal(store.get(stuckPending.id).state, 'pending');
    assert.ok(store.get(stuckPending.id).revokedAt);
    assert.equal((await deleteCredential(stuckPending.id, secret)).status, 200);
    assert.equal((await request(`/api/payment/orders/${stuckPending.id}`, null, { 'X-Order-Key': stuckPending.key })).data.state, 'deleted');
    console.log('PASS: 已取消/撤销订单不会被激活，RPC 200区块限制分段查询及过期未执行订单可结束');
    const token = paidOrder.token;
    const origin = { Origin: base };
    const recovery = '/api/payment/recovery';
    const challenge = async address => {
      const response = await request(`${recovery}/challenge`, { address }, origin);
      assert.equal(response.status, 200);
      return { message: response.data.message, headers: { ...origin, Cookie: response.headers.get('set-cookie').split(';')[0] } };
    };
    const verifyLogin = (signature, headers) => request(`${recovery}/verify`, { signature }, headers);
    const other = privateKeyToAccount('0x' + '02'.repeat(32));
    const wrong = await challenge(account.address);
    assert.equal((await verifyLogin(await other.signMessage(wrong), wrong.headers)).status, 401);
    const missing = await challenge(other.address);
    assert.equal((await verifyLogin(await other.signMessage(missing), missing.headers)).status, 403);
    const loginChallenge = await challenge(account.address);
    const sig = await account.signMessage(loginChallenge);
    assert.equal((await verifyLogin(sig, origin)).status, 401);
    const recovered = await verifyLogin(sig, loginChallenge.headers);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.expiresAt, paidOrder.expiresAt);
    const recoveredToken = recovered.headers.get('set-cookie').match(/liq_gap_token=([a-f0-9]{64})/)[1];
    assert.notEqual(recoveredToken, token);
    const secondDevice = { Cookie: `liq_gap_token=${recoveredToken}` };
    assert.equal((await request('/api/private', null, secondDevice)).status, 200);
    assert.equal((await verifyLogin(sig, loginChallenge.headers)).status, 401);
    assert.equal(store.get(paidOrder.id).expiresAt, paidOrder.expiresAt);
    console.log('PASS: 原钱包一次性签名跨设备恢复，不重复结算、不续期，签名不可重用');
    assert.equal((await request('/api/private', null, { Authorization: `Bearer ${token}` })).status, 200);
    const sse = await fetch(base + '/api/stream/sse', { headers: { Authorization: `Bearer ${token}` } });
    const reader = sse.body.getReader();
    await reader.read();
    assert.equal((await request('/api/payment/admin/revoke', {
      secret: process.env.AUTO_TRADE_API_TOKEN, token: paidOrder.id
    })).data.success, true);
    const remaining = await reader.read();
    assert.match(new TextDecoder().decode(remaining.value), /access-revoked/);
    assert.equal((await reader.read()).done, true);
    assert.equal((await request('/api/private', null, secondDevice)).status, 401);
    assert.equal((await request('/api/private', null, { Authorization: `Bearer ${token}` })).status, 401);
    // After admin revokes and deletes a paid order, the same wallet can immediately pay again.
    const repayOrder = (await request('/api/payment/orders', { type: 'daily', disclaimerVersion })).data;
    const repayHeaders = { 'X-Order-Key': repayOrder.key };
    const repayChallenge = await request(`/api/payment/orders/${repayOrder.id}/pay`, {}, repayHeaders);
    assert.equal(repayChallenge.status, 402);
    const repayClient = new x402Client();
    repayClient.setSpendControls({ maxAmountPerPayment: '$1' });
    repayClient.register(config.network, new ExactEvmScheme(account));
    const repayPayload = await repayClient.createPaymentPayload(repayChallenge.data);
    const repaySubmitted = await request(`/api/payment/orders/${repayOrder.id}/pay`, {}, {
      ...repayHeaders, 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(repayPayload)
    });
    assert.equal(repaySubmitted.status, 202);
    store.complete(repayOrder.id, '0x' + '77'.repeat(32));
    assert.equal((await request('/api/private', null, { Authorization: `Bearer ${store.get(repayOrder.id).token}` })).status, 200);
    assert.equal((await deleteCredential(repayOrder.id, secret)).status, 200);
    assert.equal((await request(`/api/payment/orders/${repayOrder.id}`, null, repayHeaders)).data.state, 'deleted');
    const admin = (await request('/api/payment/admin/grant', { secret: process.env.AUTO_TRADE_API_TOKEN })).data;
    assert.equal((await request('/api/payment/status', null, { Authorization: `Bearer ${admin.token}` })).data.hasAccess, true);
    store.close();
    store = createStore(filename);
    assert.ok(store.get(id).revokedAt);
    assert.ok(!store.loginWhitelist(spec.username, password));
    assert.ok(store.access(admin.token));
    assert.equal(store.access(token), undefined);
    assert.ok(store.get(paidOrder.id).revokedAt);
    store.db.prepare('UPDATE orders SET expiresAt=? WHERE token=?').run(Date.now() - 1, admin.token);
    assert.equal(store.access(admin.token), undefined);
    console.log('PASS: SQLite重开后授权/撤销保留、授权到期拒绝、SSE撤销立即关闭');

    // Direct Base USDC.transfer compatibility & security verification tests.
    const directAccount = privateKeyToAccount('0x' + '03'.repeat(32));
    const directWallet = directAccount.address.toLowerCase();
    const nowSec = Math.floor(Date.now() / 1000);
    const makeDirectReceipt = ({
      status = '0x1',
      from = directWallet,
      asset = config.asset,
      to = config.payTo,
      amount = config.plans.daily.amount,
      blockNumber = '0x200'
    } = {}) => ({
      status,
      from,
      blockNumber,
      logs: [{
        address: asset,
        topics: [
          keccak256(toHex('Transfer(address,address,uint256)')),
          topicAddr(from),
          topicAddr(to)
        ],
        data: toHex(BigInt(amount))
      }]
    });
    const fakeDirectOrder = {
      wallet: directWallet,
      amount: config.plans.daily.amount,
      createdAt: Date.now()
    };
    assert.equal(isDirectTransferReceipt(makeDirectReceipt(), fakeDirectOrder, nowSec), true);
    assert.equal(isDirectTransferReceipt(makeDirectReceipt({ status: '0x0' }), fakeDirectOrder, nowSec), false);
    assert.equal(isDirectTransferReceipt(makeDirectReceipt({ from: account.address }), fakeDirectOrder, nowSec), false);
    assert.equal(isDirectTransferReceipt(makeDirectReceipt({ to: account.address }), fakeDirectOrder, nowSec), false);
    assert.equal(isDirectTransferReceipt(makeDirectReceipt({ asset: account.address }), fakeDirectOrder, nowSec), false);
    assert.equal(isDirectTransferReceipt(makeDirectReceipt({ amount: '999999' }), fakeDirectOrder, nowSec), false);
    assert.equal(isDirectTransferReceipt(makeDirectReceipt(), fakeDirectOrder, nowSec - 120), false);

    const directReceipts = new Map();
    const directBlockTs = new Map();
    const directSettlement = createSettlementService(store, {
      settle: async () => { throw new Error('Direct transfer must not call x402 facilitator'); },
      fetchPayment: async (_url, options) => {
        const { method, params } = JSON.parse(options.body);
        if (method === 'eth_getTransactionReceipt') {
          return { ok: true, json: async () => ({ result: directReceipts.get(params[0].toLowerCase()) || null }) };
        }
        if (method === 'eth_getBlockByNumber' || method === 'eth_getBlockByHash') {
          const ts = directBlockTs.get(params[0]) ?? Math.floor(Date.now() / 1000);
          return { ok: true, json: async () => ({ result: { timestamp: '0x' + ts.toString(16) } }) };
        }
        if (method === 'eth_getTransactionByHash') {
          return { ok: true, json: async () => ({ result: null }) };
        }
        return { ok: true, json: async () => ({ result: '0x200' }) };
      }
    });
    const directApp = express();
    directApp.use(express.json());
    const directRouter = createPaymentRouter({ store, settlement: directSettlement });
    directApp.use('/api/payment', directRouter);
    directApp.use('/api', directRouter.checkAuth);
    directApp.get('/api/private', (_req, res) => res.json({ success: true }));
    const directServer = directApp.listen(0, '127.0.0.1');
    await once(directServer, 'listening');
    const directBase = `http://127.0.0.1:${directServer.address().port}`;
    const directReq = async (url, body, headers = {}) => {
      const response = await fetch(directBase + url, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      return { status: response.status, data: await response.json(), headers: response.headers };
    };
    try {
      // 1) Confirmed Base USDC.transfer unlocks immediately and rejects replay on a second order.
      const dOrder1 = (await directReq('/api/payment/orders', { type: 'daily', disclaimerVersion })).data;
      const dHeaders1 = { 'X-Order-Key': dOrder1.key };
      assert.equal((await directReq(`/api/payment/orders/${dOrder1.id}/transfer`,
        { txHash: '0xbad', wallet: directWallet }, dHeaders1)).status, 400);
      const tx1 = '0x' + 'aa'.repeat(32);
      directReceipts.set(tx1, makeDirectReceipt({ blockNumber: '0x201' }));
      directBlockTs.set('0x201', Math.floor(Date.now() / 1000));
      const paid1 = await directReq(`/api/payment/orders/${dOrder1.id}/transfer`,
        { txHash: tx1, wallet: directWallet }, dHeaders1);
      assert.equal(paid1.status, 200);
      assert.equal(paid1.data.hasAccess, true);
      assert.equal(paid1.data.txHash, tx1);
      assert.equal((await directReq('/api/private', null, { Authorization: `Bearer ${paid1.data.token}` })).status, 200);

      // Replay with the same txHash on a new order must be rejected (409).
      const dOrderReplay = (await directReq('/api/payment/orders', { type: 'daily', disclaimerVersion })).data;
      const replayRes = await directReq(`/api/payment/orders/${dOrderReplay.id}/transfer`,
        { txHash: tx1, wallet: directWallet }, { 'X-Order-Key': dOrderReplay.key });
      assert.equal(replayRes.status, 409);

      // 2) Pending txHash returns 202 and later unlocks once mined.
      const dOrder2 = (await directReq('/api/payment/orders', { type: 'weekly', disclaimerVersion })).data;
      const dHeaders2 = { 'X-Order-Key': dOrder2.key };
      const tx2 = '0x' + 'bb'.repeat(32);
      const pend2 = await directReq(`/api/payment/orders/${dOrder2.id}/transfer`,
        { txHash: tx2, wallet: directWallet }, dHeaders2);
      assert.equal(pend2.status, 202);
      assert.equal(pend2.data.state, 'pending');
      directReceipts.set(tx2, makeDirectReceipt({ amount: config.plans.weekly.amount, blockNumber: '0x202' }));
      directBlockTs.set('0x202', Math.floor(Date.now() / 1000));
      await directSettlement.verifyOnce(dOrder2.id);
      const done2 = await directReq(`/api/payment/orders/${dOrder2.id}`, null, dHeaders2);
      assert.equal(done2.data.hasAccess, true);

      // 3) Reverted / wrong-amount / historical tx is rejected as failed.
      const dOrderBad = (await directReq('/api/payment/orders', { type: 'daily', disclaimerVersion })).data;
      const txOld = '0x' + 'cc'.repeat(32);
      directReceipts.set(txOld, makeDirectReceipt({ blockNumber: '0x199' }));
      directBlockTs.set('0x199', Math.floor(Date.now() / 1000) - 300);
      const badRes = await directReq(`/api/payment/orders/${dOrderBad.id}/transfer`,
        { txHash: txOld, wallet: directWallet }, { 'X-Order-Key': dOrderBad.key });
      assert.equal(badRes.data.state, 'failed');
      assert.equal(badRes.data.hasAccess, false);

      // 4) Direct-transfer paid wallet works seamlessly with SIWE cross-device recovery.
      const dOrigin = { Origin: directBase };
      const dCh = await directReq('/api/payment/recovery/challenge', { address: directAccount.address }, dOrigin);
      assert.equal(dCh.status, 200);
      const dCookie = dCh.headers.get('set-cookie').split(';')[0];
      const dSig = await directAccount.signMessage({ message: dCh.data.message });
      const dRec = await directReq('/api/payment/recovery/verify', { signature: dSig }, { ...dOrigin, Cookie: dCookie });
      assert.equal(dRec.status, 200);
      assert.equal(dRec.data.hasAccess, true);
      console.log('PASS: Base 主网 USDC.transfer 直转核验、防重放、防历史冒领、pending恢复与SIWE跨设备恢复');
    } finally {
      directServer.closeAllConnections();
      await new Promise(resolve => directServer.close(resolve));
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (oldSecret === undefined) delete process.env.AUTO_TRADE_API_TOKEN;
    else process.env.AUTO_TRADE_API_TOKEN = oldSecret;
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
