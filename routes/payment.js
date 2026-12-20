'use strict';

const express = require('express');
const crypto = require('crypto');
const { getAddress, verifyMessage } = require('viem');
const { createSiweMessage } = require('viem/siwe');
const { encodePaymentRequiredHeader, decodePaymentSignatureHeader } = require('@x402/core/http');
const { ProxyAgent, fetch: httpFetch } = require('undici');
const { createStore } = require('../services/payment/store');
const config = require('../services/payment/config');
const disclaimerVersion = '2026-12-13';
const usernameOf = value => typeof value === 'string' && /^[\p{Script=Han}a-zA-Z0-9_-]{1,48}$/u.test(value.trim()) ? value.trim() : null;
const validExpiry = value => Number.isSafeInteger(value) && value > Date.now() && value <= 8640000000000000;
const { createSettlementService } = require('../services/payment/settlement');

function normalizeFacilitatorUrl(raw) {
  const input = (raw || 'https://x402facilitator.24os.cn/facilitator').trim();
  try {
    const parsed = new URL(input);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/facilitator';
    }
    return parsed.toString().replace(/\/$/, '');
  } catch (_) {
    return input.replace(/\/$/, '');
  }
}

function isLoopbackUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

const proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY;
// A SOCKS URL is not an HTTP proxy. Never silently rewrite proxy protocols.
const dispatcher = proxy && /^https?:\/\//.test(proxy) ? new ProxyAgent(proxy) : undefined;
const fetchPayment = (url, options) => httpFetch(url, {
  ...options,
  ...(dispatcher && !isLoopbackUrl(url) ? { dispatcher } : {})
});
const facilitatorUrl = normalizeFacilitatorUrl(process.env.X402_FACILITATOR_URL);
const facilitatorProtocol = (process.env.X402_FACILITATOR_PROTOCOL || 'v1').trim().toLowerCase();
const facilitatorAuthToken = (process.env.X402_FACILITATOR_AUTH_TOKEN || process.env.FACILITATOR_AUTH_TOKEN || '').trim();
const facilitatorTimeoutMs = 30000;

function toAbsoluteResourceUrl(rawUrl) {
  if (typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl)) return rawUrl;
  const pathPart = typeof rawUrl === 'string' && rawUrl.startsWith('/') ? rawUrl : '/api/payment';
  return `https://liqgap.24os.cn${pathPart}`;
}

function buildFacilitatorBody(paymentPayload, paymentRequirements, protocol = facilitatorProtocol) {
  if (protocol === 'v2') {
    return { x402Version: 2, paymentPayload, paymentRequirements };
  }
  // Self-hosted @x402-sovereign/core facilitator implements x402 v1 (network: "base", maxAmountRequired).
  // The underlying EIP-3009 TransferWithAuthorization signature is identical between v1 and v2.
  const v1Network = paymentRequirements.network === config.network ? config.v1Network : paymentRequirements.network;
  return {
    x402Version: 1,
    paymentPayload: {
      x402Version: 1,
      scheme: paymentRequirements.scheme || 'exact',
      network: v1Network,
      payload: paymentPayload.payload
    },
    paymentRequirements: {
      scheme: paymentRequirements.scheme || 'exact',
      network: v1Network,
      maxAmountRequired: String(paymentRequirements.amount),
      resource: toAbsoluteResourceUrl(paymentPayload?.resource?.url),
      description: paymentPayload?.resource?.description || '行情分析工具访问权限',
      mimeType: paymentPayload?.resource?.mimeType || 'application/json',
      payTo: paymentRequirements.payTo,
      maxTimeoutSeconds: paymentRequirements.maxTimeoutSeconds || 300,
      asset: paymentRequirements.asset,
      extra: {
        name: paymentRequirements.extra?.name || 'USD Coin',
        version: paymentRequirements.extra?.version || '2'
      }
    }
  };
}

async function control(operation, paymentPayload, paymentRequirements) {
  const headers = { 'Content-Type': 'application/json' };
  if (facilitatorAuthToken) headers.Authorization = `Bearer ${facilitatorAuthToken}`;
  const response = await fetchPayment(`${facilitatorUrl}/${operation}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildFacilitatorBody(paymentPayload, paymentRequirements)),
    signal: AbortSignal.timeout(facilitatorTimeoutMs)
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (_) { body = null; }
  if (operation === 'verify' && body && typeof body === 'object' && 'isValid' in body) return body;
  if (!response.ok) {
    const detail = text ? `: ${text.slice(0, 160)}` : '';
    throw new Error(`Facilitator HTTP ${response.status}${detail}`);
  }
  return body;
}

function formatVerifyFailure(verification) {
  const reason = String(verification?.invalidReason || '');
  const detail = `${reason} ${String(verification?.invalidMessage || '')}`;
  if (/insufficient_balance|insufficient_funds|exceeds balance/i.test(detail)) {
    return '钱包 Base 主网 USDC 余额不足，请确认余额足够且为 Base 主网 USDC 后重试。';
  }
  if (/valid_before|deadline_expired|expired/i.test(detail)) {
    return '支付授权签名已过期（有效期 5 分钟），请重新点击支付按钮再次签名。';
  }
  if (/valid_after|too_early/i.test(detail)) {
    return '设备系统时间与链上时间偏差较大，请校准系统时间后重新签名。';
  }
  if (/nonce_already_used|authorization is used/i.test(detail)) {
    return '该支付授权已在链上使用，请先点击“查询已有订单”，或取消未提交订单后重试。';
  }
  if (/pay_to|recipient|whitelist|not allowed/i.test(detail)) {
    return '收款地址未通过结算节点白名单校验，请联系运营方核对收款配置。';
  }
  if (/signature|signer/i.test(reason)) {
    return '钱包签名验证未通过，请确认使用普通 EVM 账户（非不支持 EIP-3009 的合约钱包）且已切换到 Base 主网后重试。';
  }
  if (/eip3009_not_supported|token_name|token_version|network_mismatch/i.test(reason)) {
    return '当前网络或代币合约不匹配，请确认钱包已切换到 Base 主网后重试。';
  }
  return reason
    ? `支付签名验证未通过（${reason}），请检查余额、网络和钱包支持。`
    : '支付签名验证未通过，请检查余额、网络和钱包支持。';
}

function createPaymentRouter({ store = createStore(), verify = (p, r) => control('verify', p, r),
  settlement } = {}) {
  const router = express.Router();
  const service = settlement || createSettlementService(store, {
    settle: (p, r) => control('settle', p, r), fetchPayment
  });
  const streams = new Map();
  const challenges = new Map();
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  function bearer(req) {
    const authorization = req.get('authorization') || '';
    const cookie = (req.headers.cookie || '').match(/(?:^|;\s*)liq_gap_token=([^;]+)/);
    return authorization.startsWith('Bearer ') ? authorization.slice(7) : cookie && cookie[1];
  }
  function setAccess(req, res, order) {
    res.cookie('liq_gap_token', order.token, { httpOnly: true, sameSite: 'lax',
      secure: req.secure, path: '/', maxAge: Math.max(0, order.expiresAt - Date.now()) });
  }
  function requireAdmin(req, res, next) {
    const expected = process.env.AUTO_TRADE_API_TOKEN;
    const supplied = req.body && req.body.secret;
    if (!expected) return res.status(503).json({ error: '管理员凭证未配置' });
    if (typeof supplied !== 'string' || Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
        !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
      return res.status(403).json({ error: '管理员密码错误' });
    }
    next();
  }
  function closeStream(res) {
    if (!res.writableEnded) res.end('event: access-revoked\ndata: {}\n\n');
  }
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use('/recovery', (req, res, next) => {
    try {
      const origin = new URL(req.get('origin'));
      if (!/^https?:$/.test(origin.protocol) || origin.host !== req.get('host') ||
          origin.origin !== req.get('origin')) throw new Error();
      req.recoveryOrigin = origin;
      next();
    } catch (_) { res.status(403).json({ error: '请在本站页面发起钱包恢复' }); }
  });
  const recoveryCookie = 'liq_gap_recovery';
  const recoveryPath = '/api/payment/recovery';
  router.post('/recovery/challenge', (req, res) => {
    let address;
    try { address = getAddress(req.body.address); }
    catch (_) { return res.status(400).json({ error: '无效的钱包地址' }); }
    const now = Date.now(), ttl = 300000;
    for (const [key, entry] of challenges) {
      if (entry.expiresAt > now) break;
      challenges.delete(key);
    }
    if (challenges.size >= 4096) return res.status(429).json({ error: '登录请求较多，请稍后重试' });
    const browserKey = crypto.randomBytes(32).toString('hex');
    const origin = req.recoveryOrigin;
    const message = createSiweMessage({ domain: origin.host, uri: origin.origin, address,
      version: '1', chainId: config.chainId, nonce: crypto.randomBytes(16).toString('hex'),
      issuedAt: new Date(now), expirationTime: new Date(now + ttl),
      statement: 'Restore Liquidity Gap access on this browser. Login only; no transaction, payment or renewal.' });
    challenges.set(browserKey, { address, origin: origin.origin, message, expiresAt: now + ttl });
    res.cookie(recoveryCookie, browserKey, { path: recoveryPath, httpOnly: true, sameSite: 'strict',
      secure: origin.protocol === 'https:', maxAge: ttl });
    res.json({ message });
  });
  router.post('/recovery/verify', wrap(async (req, res) => {
    const key = (req.headers.cookie || '').match(/(?:^|;\s*)liq_gap_recovery=([a-f0-9]{64})(?:;|$)/)?.[1];
    const challenge = challenges.get(key);
    challenges.delete(key); // Consume before asynchronous verification, including failed attempts.
    res.clearCookie(recoveryCookie, { path: recoveryPath });
    const signature = req.body?.signature;
    let valid = false;
    if (challenge && challenge.origin === req.recoveryOrigin.origin && challenge.expiresAt > Date.now() &&
        typeof signature === 'string' && /^0x[a-f0-9]{130}$/i.test(signature)) {
      try { valid = await verifyMessage({ address: challenge.address, message: challenge.message, signature }); }
      catch (_) { /* malformed signature */ }
    }
    if (!valid) return res.status(401).json({ error: '登录签名无效或已过期，请重新发起恢复' });
    const session = store.recoverWallet(challenge.address);
    if (!session) return res.status(403).json({ error: '此钱包没有已到账且仍有效的订单，请确认使用的是原付款账户。' });
    setAccess(req, res, session);
    res.json({ hasAccess: true, expiresAt: session.expiresAt });
  }));
  router.get('/config', (_req, res) => res.json({
    plans: config.plans,
    methods: ['direct', 'x402'],
    defaultMethod: 'direct',
    network: config.network,
    chainId: config.chainId,
    chainHex: config.chainHex,
    chainName: config.chainName,
    asset: config.asset,
    payTo: config.payTo,
    rpcUrl: config.publicRpcUrl,
    explorerUrl: config.explorerUrl,
    projectId: config.projectId,
    testnet: false,
    disclaimerVersion
  }));
  router.post('/admin/whitelist', requireAdmin, (req, res) => {
    const username = usernameOf(req.body.username);
    const { expiresAt } = req.body;
    if (!username || !validExpiry(expiresAt)) return res.status(400).json({ error: '请输入有效账号和未来的到期时间' });
    try { res.status(201).json(store.createWhitelist(username, expiresAt)); }
    catch (err) {
      if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return res.status(409).json({ error: '该账号已存在，请调整原账号的有效期' });
      throw err;
    }
  });
  router.post('/admin/whitelist/:id/expiry', requireAdmin, (req, res) => {
    const { expiresAt } = req.body;
    if (!validExpiry(expiresAt)) return res.status(400).json({ error: '到期时间必须在未来' });
    if (!store.setWhitelistExpiry(req.params.id, expiresAt)) return res.status(404).json({ error: '账号不存在或已撤销' });
    res.json({ success: true, expiresAt });
  });
  router.post('/whitelist/login', (req, res) => {
    const username = usernameOf(req.body?.username);
    const password = req.body?.password;
    const order = username && typeof password === 'string' && /^[0-9a-f]{64}$/.test(password) &&
      store.loginWhitelist(username, password);
    if (!order) return res.status(401).json({ error: '账号或密码不正确，或授权已失效' });
    setAccess(req, res, order);
    res.json({ hasAccess: true, expiresAt: order.expiresAt });
  });
  router.post('/admin/grant', requireAdmin, (req, res) => {
    const order = store.create('admin', '0', 365 * 86400000, true);
    setAccess(req, res, order);
    res.json({ success: true, token: order.token, expiresAt: order.expiresAt });
  });
  router.post('/admin/tokens', requireAdmin, (_req, res) => {
    res.json({ success: true, tokens: Object.fromEntries(store.list().map(row => [row.id, row])) });
  });
  router.post('/admin/revoke', requireAdmin, (req, res) => {
    const order = store.get(String(req.body.token || ''));
    if (!order || !store.revoke(order.id)) return res.status(404).json({ error: '授权不存在' });
    for (const response of streams.get(order.token) || []) closeStream(response);
    res.json({ success: true });
  });
  router.delete('/admin/credentials/:id', requireAdmin, (req, res) => {
    const order = store.get(req.params.id);
    if (!order || order.state === 'deleted') return res.status(404).json({ error: '凭证不存在或已删除' });
    if (!store.deleteCredential(order.id)) return res.status(409).json({ error: '订单正在核实到账，暂不能删除' });
    for (const response of streams.get(order.token) || []) closeStream(response);
    res.json({ success: true });
  });
  router.get('/status', (req, res) => {
    // Accept the old local token once, then issue an HttpOnly cookie.
    const token = bearer(req) || req.query.token;
    const order = store.access(token);
    if (order) setAccess(req, res, { token, expiresAt: order.expiresAt });
    else res.clearCookie('liq_gap_token', { path: '/' });
    res.json({ hasAccess: !!order, orderId: order && order.id, type: order && order.type, expiresAt: order && order.expiresAt });
  });
  router.post('/orders', (req, res) => {
    const type = req.body && req.body.type;
    const plan = Object.hasOwn(config.plans, type) && config.plans[type];
    if (!plan || req.body.disclaimerVersion !== disclaimerVersion) {
      return res.status(400).json({ error: '请选择有效套餐并阅读免责声明' });
    }
    const order = store.create(req.body.type, plan.amount, plan.duration);
    res.json({ id: order.id, key: order.key });
  });
  function requireOrder(req, res, next) {
    const order = store.authorize(req.params.id, req.get('X-Order-Key'));
    if (!order) return res.status(404).json({ error: '订单不存在或凭证无效' });
    req.order = order;
    next();
  }
  function replyOrder(req, res) {
    const order = store.get(req.order.id);
    const hasAccess = !!store.access(order.token);
    if (hasAccess) setAccess(req, res, order);
    const state = order.state === 'deleted' ? 'deleted' : order.revokedAt ? 'revoked' : order.state;
    res.json({ success: hasAccess, state,
      hasAccess, expiresAt: order.expiresAt, txHash: order.txHash,
      token: hasAccess ? order.token : undefined, error: order.error });
  }
  router.get('/orders/:id', requireOrder, (req, res) => {
    if (req.order.state === 'pending' && !req.order.revokedAt) service.start(req.order.id);
    replyOrder(req, res);
  });
  router.delete('/orders/:id', requireOrder, (req, res) => {
    if (!store.cancel(req.order.id)) return res.status(409).json({ error: '订单已提交结算，不能取消，请继续查询' });
    res.json({ success: true });
  });
  router.post('/orders/:id/pay', requireOrder, wrap(async (req, res) => {
    let order = req.order;
    if (order.state !== 'new' || order.revokedAt) {
      if (order.state === 'pending' && !order.revokedAt) service.start(order.id);
      return replyOrder(req, res);
    }
    const required = config.requirements(order);
    const header = req.get('PAYMENT-SIGNATURE');
    if (!header) {
      const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
      const host = req.get('host');
      const resourceUrl = host ? `${proto}://${host}${req.originalUrl}` : toAbsoluteResourceUrl(req.originalUrl);
      const paymentRequired = { x402Version: 2,
        resource: { url: resourceUrl, description: '行情分析工具访问权限', mimeType: 'application/json' },
        accepts: [required] };
      return res.status(402).set('PAYMENT-REQUIRED', encodePaymentRequiredHeader(paymentRequired)).json(paymentRequired);
    }
    let payload;
    try {
      payload = decodePaymentSignatureHeader(header);
      const accepted = payload.accepted;
      if (payload.x402Version !== 2 || !accepted ||
          ['scheme', 'network', 'asset', 'amount', 'payTo'].some(k =>
            String(accepted[k]).toLowerCase() !== String(required[k]).toLowerCase())) throw new Error();
      const auth = payload.payload.authorization;
      if (!auth || !/^0x[a-f0-9]{40}$/i.test(auth.from) || !/^0x[a-f0-9]{64}$/i.test(auth.nonce) ||
          String(auth.to).toLowerCase() !== required.payTo.toLowerCase() ||
          String(auth.value) !== required.amount) throw new Error();
    } catch (_) {
      return res.status(400).json({ error: '支付签名或套餐不匹配', canResign: true });
    }
    const auth = payload.payload.authorization;
    const verification = await verify(payload, required);
    if (!verification || !verification.isValid) {
      console.warn('[payment verify rejected]', order.id, verification?.invalidReason || 'unknown',
        verification?.payer || auth.from, verification?.invalidMessage || '');
      return res.status(400).json({
        error: formatVerifyFailure(verification),
        invalidReason: verification?.invalidReason || null,
        canResign: true
      });
    }
    const block = await service.blockNumber();
    const paymentKey = `${config.network}:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
    try {
      if (!store.reserve(order.id, auth.from.toLowerCase(), paymentKey, payload, block)) {
        return res.status(409).json({ error: '订单状态已变化，请查询订单' });
      }
    } catch (err) {
      if (err.code && err.code.startsWith('SQLITE_CONSTRAINT')) {
        return res.status(409).json({ error: '这份支付授权已用于另一订单，请恢复原订单' });
      }
      throw err;
    }
    service.start(order.id);
    res.status(202);
    replyOrder(req, res);
  }));
  router.post('/orders/:id/transfer', requireOrder, wrap(async (req, res) => {
    const order = req.order;
    if (order.state !== 'new' || order.revokedAt) {
      if (order.state === 'pending' && !order.revokedAt) service.start(order.id);
      return replyOrder(req, res);
    }
    const txHash = typeof req.body?.txHash === 'string' ? req.body.txHash.trim() : '';
    const wallet = typeof req.body?.wallet === 'string' ? req.body.wallet.trim() : '';
    if (!/^0x[a-f0-9]{64}$/i.test(txHash) || !/^0x[a-f0-9]{40}$/i.test(wallet)) {
      return res.status(400).json({ error: '无效的链上交易哈希或付款钱包地址' });
    }
    const normalizedTx = txHash.toLowerCase();
    const normalizedWallet = wallet.toLowerCase();
    const paymentKey = `direct:${config.network}:${normalizedTx}`;
    const payload = {
      method: 'direct',
      network: config.network,
      asset: config.asset,
      payTo: config.payTo,
      from: normalizedWallet,
      amount: order.amount,
      txHash: normalizedTx,
      submittedAt: Date.now()
    };
    try {
      if (!store.reserveDirect(order.id, normalizedWallet, paymentKey, payload, 'direct', normalizedTx)) {
        return res.status(409).json({ error: '订单状态已变化，请查询订单' });
      }
    } catch (err) {
      if (err.code && err.code.startsWith('SQLITE_CONSTRAINT')) {
        return res.status(409).json({ error: '这笔链上转账已用于另一订单，请查询或恢复原订单' });
      }
      throw err;
    }
    if (typeof service.verifyOnce === 'function') await service.verifyOnce(order.id);
    else service.start(order.id);
    const updated = store.get(order.id);
    res.status(updated && updated.state === 'pending' ? 202 : 200);
    replyOrder(req, res);
  }));
  // Retire unsafe legacy endpoints: a client-supplied transaction hash is not proof of ownership.
  router.post('/buy/:type', (_req, res) => res.status(410).json({ error: '支付流程已升级，请刷新页面' }));
  router.checkAuth = (req, res, next) => {
    const order = store.access(bearer(req));
    if (!order) return res.status(401).json({ success: false, error: 'Payment required' });
    if (req.path === '/stream/sse') {
      const set = streams.get(order.token) || new Set();
      set.add(res);
      streams.set(order.token, set);
      const timer = setInterval(() => { if (!store.access(order.token)) closeStream(res); }, 1000);
      timer.unref();
      res.once('close', () => { clearInterval(timer); set.delete(res); if (!set.size) streams.delete(order.token); });
    }
    next();
  };
  router.use((err, _req, res, _next) => {
    console.error('[payment]', err.message);
    if (!res.headersSent) res.status(503).json({ error: '支付服务暂时不可用，订单已保留，请稍后重试，勿重复付款' });
  });
  return router;
}

// Lazy creation keeps tests isolated and avoids opening a database during tooling imports.
let liveRouter;
function getRouter() { return liveRouter || (liveRouter = createPaymentRouter()); }
module.exports = (req, res, next) => getRouter()(req, res, next);
module.exports.checkAuth = (req, res, next) => getRouter().checkAuth(req, res, next);
module.exports.createPaymentRouter = createPaymentRouter;
module.exports.buildFacilitatorBody = buildFacilitatorBody;
module.exports.normalizeFacilitatorUrl = normalizeFacilitatorUrl;
module.exports.isLoopbackUrl = isLoopbackUrl;
