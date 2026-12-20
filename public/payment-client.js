import { createWalletClient, custom, encodeFunctionData } from 'viem';
import { base } from 'viem/chains';
import { x402Client } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { EthereumProvider } from '@walletconnect/ethereum-provider';

const PENDING_KEY = 'liq_gap_pending_order_v2';
const ERC20_TRANSFER_ABI = [{
  name: 'transfer',
  type: 'function',
  stateMutability: 'nonpayable',
  inputs: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' }
  ],
  outputs: [{ name: '', type: 'bool' }]
}];
let config;
let modal;
let walletPromise;
let busy = false;
let polling = false;
let unlocked = false;
let checkTimer;
let bootstrapPromise;
const nativeFetch = window.fetch.bind(window);

async function api(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await nativeFetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = {}; }
    if (!response.ok && response.status !== 402) {
      const error = new Error(data.error || (response.status >= 500
        ? `服务暂时不可用（HTTP ${response.status}），请稍后重试，勿重复支付。`
        : `HTTP ${response.status}`));
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return { response, data };
  } finally { clearTimeout(timer); }
}
function pendingOrder() {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY) || 'null'); } catch (_) { return null; }
}
function savePending(order) { localStorage.setItem(PENDING_KEY, JSON.stringify(order)); }
function clearPending() { localStorage.removeItem(PENDING_KEY); }
function message(text) {
  const el = document.getElementById('payment-status');
  if (el) el.textContent = text;
}
function lock() {
  localStorage.removeItem('liq_gap_x402_token');
  if (unlocked) {
    // Reload clears chart data already in memory. Server auth remains the security boundary.
    location.reload();
    return;
  }
  document.body.classList.add('payment-locked');
  if (modal) modal.hidden = false;
}
function grant(data, orderId) {
  if (!data.hasAccess && !data.success) return;
  const expiry = document.getElementById('access-expiry');
  if (expiry) {
    const date = new Date(data.expiresAt);
    expiry.hidden = !Number.isFinite(data.expiresAt) || !Number.isFinite(date.getTime());
    const time = expiry.querySelector('time');
    if (!expiry.hidden && time.dateTime !== date.toISOString()) {
      time.dateTime = date.toISOString();
      time.textContent = date.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
    }
  }
  if (data.token) localStorage.setItem('liq_gap_x402_token', data.token);
  if (orderId && pendingOrder()?.id === orderId) clearPending();
  if (!unlocked) {
    unlocked = true;
    document.body.classList.remove('payment-locked');
    if (modal) modal.hidden = true;
    window.dispatchEvent(new Event('payment-access-granted'));
  }
}
async function checkAccess() {
  try {
    const token = localStorage.getItem('liq_gap_x402_token');
    const { data } = await api('/api/payment/status', {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    if (data.hasAccess) grant(data, data.orderId);
    else {
      localStorage.removeItem('liq_gap_x402_token');
      lock();
    }
    return !!data.hasAccess;
  } catch (_) {
    if (!unlocked) message('暂时无法检查权限，请检查网络后重试；不会自动再次扣费。');
    return false;
  }
}

async function walletConnect() {
  if (!walletPromise) {
    walletPromise = EthereumProvider.init({
      projectId: config.projectId,
      chains: [config.chainId],
      showQrModal: true,
      methods: ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4'],
      optionalMethods: ['wallet_switchEthereumChain'],
      events: ['chainChanged', 'accountsChanged'],
      rpcMap: { [config.chainId]: config.rpcUrl || 'https://mainnet.base.org' },
      metadata: { name: 'Liquidity Gap', description: '行情分析工具访问授权',
        url: location.origin, icons: [] },
      qrModalOptions: { themeMode: 'dark', themeVariables: { '--wcm-z-index': '10001' } }
    }).catch(error => { walletPromise = null; throw error; });
  }
  const provider = await walletPromise;
  const hasValidSession = () => Number(provider.session?.expiry) * 1000 > Date.now();
  if (provider.session && !hasValidSession()) await provider.disconnect();
  // `connected` only describes the relay transport, not wallet authorization.
  if (!provider.session) await provider.connect();
  if (!hasValidSession()) {
    throw new Error('手机钱包尚未完成连接，请重新连接并在钱包中批准授权。');
  }
  const chainPrefix = `eip155:${config.chainId}:`;
  const accounts = Object.values(provider.session.namespaces || {})
    .flatMap(namespace => namespace.accounts || []);
  if (!accounts.some(account => account.startsWith(chainPrefix))) {
    throw new Error('手机钱包未授权 Base 主网账户，请点击“重置钱包连接”后重新连接并批准 Base 网络。');
  }
  return provider;
}
async function resetConnection() {
  if (busy) return;
  if (walletPromise) {
    try { const provider = await walletPromise; if (provider.session) await provider.disconnect(); } catch (_) { /* expired */ }
  }
  walletPromise = null;
  message('已断开旧会话。请重新连接手机钱包，已创建的订单和支付记录不会删除。');
}
function friendlyError(error) {
  const text = String(error.shortMessage || error.message || '');
  if (error.status) return text || '请求未完成，请稍后重试。';
  if ([4001, 'ACTION_REJECTED'].includes(error.code) || /reject|denied|cancel/i.test(text)) {
    return '已取消钱包操作，未创建新的支付授权或转账。';
  }
  if (/exceeds balance|transfer amount exceeds/i.test(text)) {
    return '钱包 Base 主网 USDC 余额不足，请确认余额后重试。';
  }
  if (/insufficient funds/i.test(text)) {
    return '钱包 Base ETH（链上矿工费）或 Base USDC 余额不足，请确认余额后重试。';
  }
  if (/reset|disconnect|expired|pairing|proposal|call connect\(\) before request\(\)/i.test(text)) {
    return '手机钱包连接已中断。请回到此页面，点击“重置钱包连接”后重新连接；已有订单请继续查询，不要重复支付。';
  }
  return text || '操作未完成，请检查钱包网络并重试。';
}

async function queryOrder() {
  const order = pendingOrder();
  if (!order || polling) return;
  polling = true;
  try {
    const { data } = await api(`/api/payment/orders/${order.id}`, { headers: { 'X-Order-Key': order.key } });
    if (data.hasAccess) grant(data, order.id);
    else if (data.state === 'failed') {
      clearPending();
      message(data.error || '链上确认该支付未执行，可以重新选择套餐支付。');
    }
    else if (data.state === 'revoked' || data.state === 'deleted' || data.state === 'paid' || data.state === 'cancelled') {
      clearPending();
      message(data.state === 'revoked'
        ? '该订单权限已被撤销，可以重新选择套餐支付。'
        : data.state === 'deleted'
          ? '该订单凭证已被删除，可以重新选择套餐支付。'
          : data.state === 'cancelled'
            ? '订单已取消，可以重新选择套餐支付。'
            : '该订单权限已到期，可以重新选择套餐支付。');
    } else if (data.state === 'pending') {
      message(`订单 ${order.id}：${data.error || '支付已提交，正在核对链上到账；切回本页面可继续查询。'}`);
    } else if (order.txHash && order.wallet) {
      await submitDirectTransfer(order);
    } else {
      message('订单已保存，点击原套餐支付按钮可继续签名或提交。');
    }
  } catch (error) {
    if (error && error.status === 404) {
      clearPending();
      message('原订单已不存在或已被删除，可以重新选择套餐支付。');
    } else {
      message(`订单查询暂未完成：${friendlyError(error)} 请勿重复支付。`);
    }
  } finally { polling = false; }
}

async function cancelUnsubmittedOrder() {
  if (busy) return;
  const order = pendingOrder();
  if (!order) { message('没有待处理订单。'); return; }
  if (order.txHash) {
    message('该订单已发起链上转账，不能取消，正在提交核对到账记录。');
    try { await submitDirectTransfer(order); } catch (error) { message(friendlyError(error)); }
    return;
  }
  try {
    await api(`/api/payment/orders/${order.id}`, { method: 'DELETE', headers: { 'X-Order-Key': order.key } });
    clearPending();
    message('未提交的订单已取消，可以重新选择套餐或重新签名。已提交结算的订单不能通过此操作取消。');
  } catch (error) {
    if (error && error.status === 404) {
      clearPending();
      message('原订单已不存在，可以重新选择套餐支付。');
    } else {
      message(friendlyError(error));
    }
  }
}

function selectedMethod() {
  const checked = modal && modal.querySelector('input[name="payment-method"]:checked');
  return checked && checked.value === 'x402' ? 'x402' : 'direct';
}

async function pay(type, mobile, method = selectedMethod()) {
  if (busy) return;
  if (!document.getElementById('payment-consent').checked) {
    message('请先阅读并勾选免责声明。');
    return;
  }
  busy = true;
  const controls = modal.querySelectorAll('[data-mobile], input[name="payment-plan"], input[name="payment-method"]');
  controls.forEach(el => { el.disabled = true; });
  try {
    if (!window.isSecureContext || !window.crypto?.subtle) {
      throw new Error('钱包支付需要 HTTPS 安全连接；手机请使用 HTTPS 域名访问，不能使用局域网 HTTP 地址。');
    }
    let order = pendingOrder();
    if (order) {
      let existing;
      try {
        ({ data: existing } = await api(`/api/payment/orders/${order.id}`, { headers: { 'X-Order-Key': order.key } }));
      } catch (err) {
        if (err && err.status === 404) {
          clearPending();
          order = null;
        } else {
          throw err;
        }
      }
      if (order) {
        if (existing.hasAccess) { grant(existing, order.id); return; }
        if (['revoked', 'deleted', 'cancelled', 'failed', 'paid'].includes(existing.state)) {
          clearPending();
          order = null;
        } else if (order.type !== type) {
          throw new Error('有未完成订单，请先查询原订单，避免重复付款。');
        } else if (existing.state !== 'new') {
          await queryOrder();
          return;
        } else if (order.txHash) {
          await submitDirectTransfer(order);
          return;
        } else if (order.signature) {
          await submitSignedOrder(order);
          return;
        }
      }
    }
    message(mobile
      ? '正在连接钱包，请在手机钱包中批准连接，并返回此页面完成支付。'
      : '正在连接浏览器钱包，请确认切换到 Base 主网。');
    const provider = mobile ? await walletConnect() : window.ethereum;
    if (!provider) throw new Error('未检测到浏览器钱包。手机可使用钱包内置浏览器，或选择手机钱包连接。');
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    if (!accounts.length) throw new Error('钱包尚未授权账户');
    const address = accounts[0];
    const chainId = Number(await provider.request({ method: 'eth_chainId' }));
    if (chainId !== config.chainId) {
      const targetHex = config.chainHex || `0x${config.chainId.toString(16)}`;
      try {
        await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: targetHex }] });
      } catch (switchErr) {
        if (switchErr?.code === 4902) {
          await provider.request({
            method: 'wallet_addEthereumChain',
            params: [{
              chainId: targetHex,
              chainName: config.chainName || 'Base',
              nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
              rpcUrls: [config.rpcUrl || 'https://mainnet.base.org'],
              blockExplorerUrls: [config.explorerUrl || 'https://basescan.org']
            }]
          });
        } else {
          throw switchErr;
        }
      }
      if (Number(await provider.request({ method: 'eth_chainId' })) !== config.chainId) throw new Error('请切换到 Base 主网');
    }
    if (!order) {
      const { data } = await api('/api/payment/orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, disclaimerVersion: config.disclaimerVersion })
      });
      order = { ...data, type, method };
      savePending(order);
    } else if (order.method !== method) {
      order.method = method;
      savePending(order);
    }
    const expected = config.plans[type];
    if (method === 'direct') {
      if (!order.txHash) {
        const calldata = encodeFunctionData({
          abi: ERC20_TRANSFER_ABI,
          functionName: 'transfer',
          args: [config.payTo, BigInt(expected.amount)]
        });
        message(`请在钱包确认发送 ${expected.price} USDC（Base 主网），需极少量 Base ETH 支付链上矿工费。`);
        const txHash = await provider.request({
          method: 'eth_sendTransaction',
          params: [{ from: address, to: config.asset, data: calldata }]
        });
        if (typeof txHash !== 'string' || !/^0x[a-f0-9]{64}$/i.test(txHash)) {
          throw new Error('钱包未返回有效的交易哈希，请检查钱包记录后重试。');
        }
        order.method = 'direct';
        order.txHash = txHash;
        order.wallet = address.toLowerCase();
        savePending(order); // Persist txHash immediately so network drops never trigger a duplicate transfer.
      }
      await submitDirectTransfer(order);
      return;
    }
    const url = `/api/payment/orders/${order.id}/pay`;
    if (!order.signature) {
      const { response, data } = await api(url, { method: 'POST', headers: { 'X-Order-Key': order.key } });
      if (response.status !== 402) { if (data.hasAccess) grant(data, order.id); else await queryOrder(); return; }
      const required = decodePaymentRequiredHeader(response.headers.get('PAYMENT-REQUIRED'));
      const accepted = required.accepts[0];
      if (required.accepts.length !== 1 || accepted.amount !== expected.amount ||
          accepted.network !== config.network || accepted.asset.toLowerCase() !== config.asset.toLowerCase() ||
          accepted.payTo.toLowerCase() !== config.payTo.toLowerCase()) throw new Error('支付要求与展示套餐不一致，已停止');
      const wallet = createWalletClient({ account: address, chain: base, transport: custom(provider) });
      const client = new x402Client();
      client.setSpendControls({ maxAmountPerPayment: `$${expected.price}` });
      client.register(config.network, new ExactEvmScheme({
        address, signTypedData: args => wallet.signTypedData({ ...args, account: address })
      }));
      message(`请在钱包确认 ${expected.price} USDC（Base 主网）的 x402 支付授权签名（不是普通登录签名）。`);
      const payload = await client.createPaymentPayload(required);
      order.method = 'x402';
      order.signature = encodePaymentSignatureHeader(payload);
      savePending(order); // Retry the same authorization after network loss, never sign another charge.
    }
    await submitSignedOrder(order);
  } catch (error) {
    message(friendlyError(error));
  } finally {
    busy = false;
    controls.forEach(el => { el.disabled = false; });
  }
}

async function submitDirectTransfer(order) {
  message('直转交易已广播，正在提交服务端核对 Base 链上到账记录，请勿重复转账。');
  const { data } = await api(`/api/payment/orders/${order.id}/transfer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Order-Key': order.key },
    body: JSON.stringify({ txHash: order.txHash, wallet: order.wallet })
  });
  if (data.hasAccess) {
    grant(data, order.id);
    return;
  }
  if (data.state === 'failed') {
    clearPending();
    message(data.error || '链上转账核验未通过，请核对钱包记录后重新支付。');
    return;
  }
  message(`订单 ${order.id}：${data.error || '直转交易已提交，等待 Base 链上确认，请勿重复转账。'}`);
  setTimeout(() => {
    if (!unlocked && pendingOrder()?.id === order.id) queryOrder();
  }, 3500);
}

async function submitSignedOrder(order) {
  message('正在提交原订单的支付授权，请勿重复签名或转账。');
  try {
    const { data } = await api(`/api/payment/orders/${order.id}/pay`, { method: 'POST', headers: {
      'X-Order-Key': order.key, 'PAYMENT-SIGNATURE': order.signature
    } });
    if (data.hasAccess) grant(data, order.id);
    else await queryOrder();
  } catch (error) {
    // Only clear the cached signature when the server explicitly rejected verification
    // before reserving/settling the order; never clear on ambiguous network/5xx errors.
    if (error && error.status === 400 && error.data && error.data.canResign) {
      const current = pendingOrder();
      if (current && current.id === order.id && current.signature) {
        delete current.signature;
        savePending(current);
      }
    }
    throw error;
  }
}

function render() {
  document.body.classList.add('payment-locked');
  const plans = Object.entries(config.plans);
  const saved = pendingOrder();
  const savedType = saved?.type;
  const selected = Object.hasOwn(config.plans, savedType) ? savedType : plans[0][0];
  const initialMethod = saved?.method === 'x402' || (!saved?.method && config.defaultMethod === 'x402') ? 'x402' : 'direct';
  modal = document.createElement('section');
  modal.id = 'payment-dialog';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'payment-title');
  modal.innerHTML = `<div class="payment-card">
    <div class="payment-brand"><strong>Base USDC</strong><span>直转 · x402 双模式</span></div>
    <h2 id="payment-title">解锁行情分析工具</h2>
    <p class="payment-intro">支持 Base 主网真实 USDC 直转（无风控误报）或 x402 零 Gas 支付，到账后开始计时，不自动续费。</p>
    <fieldset class="payment-picker"><legend>选择使用时长</legend>
      <div class="payment-plans">${plans.map(([type, plan]) => `
        <label class="payment-plan"><input type="radio" name="payment-plan" value="${type}" ${type === selected ? 'checked' : ''}>
          <span class="payment-tile"><span class="payment-duration">${plan.label}</span>
          <span class="payment-price"><b>${plan.price}</b> USDC</span></span>
        </label>`).join('')}</div>
    </fieldset>
    <fieldset class="payment-picker payment-method-picker"><legend>选择支付方式</legend>
      <div class="payment-methods">
        <label class="payment-method"><input type="radio" name="payment-method" value="direct" ${initialMethod === 'direct' ? 'checked' : ''}>
          <span class="payment-method-tile"><span class="payment-method-head"><b>USDC 直转</b><em class="payment-badge">推荐</em></span>
          <span class="payment-method-desc">无红牌误报 · 需极少量 Base ETH</span></span>
        </label>
        <label class="payment-method"><input type="radio" name="payment-method" value="x402" ${initialMethod === 'x402' ? 'checked' : ''}>
          <span class="payment-method-tile"><span class="payment-method-head"><b>x402 支付</b><em class="payment-badge">0 Gas</em></span>
          <span class="payment-method-desc">离线授权签名 · 节点代付 Gas</span></span>
        </label>
      </div>
    </fieldset>
    <label class="payment-consent"><input id="payment-consent" type="checkbox"><span>我已阅读并同意<a href="/disclaimer.html" target="_blank" rel="noopener">免责声明与支付说明</a>。链上支付一经确认无法撤回，可能无法退款。</span></label>
    <div class="payment-wallets"><button type="button" data-mobile="false">Web3 浏览器钱包</button>
      <button type="button" data-mobile="true">手机钱包 / 扫码</button></div>
    <div id="payment-status" role="status" aria-live="polite"></div>
    <details><summary>已支付？用钱包恢复访问</summary>
      <p>连接原付款账户，只签一次登录消息。不转账、不续期，原浏览器仍可使用。</p>
      <div class="payment-actions"><button type="button" data-recover="browser">用浏览器钱包恢复</button>
        <button type="button" data-recover="mobile">用手机钱包恢复</button></div>
    </details>
    <details><summary>订单与连接</summary><div class="payment-actions"><button id="payment-query">查询已有订单</button><button id="payment-reset">重置钱包连接</button><button id="payment-cancel">取消未提交订单</button></div></details>
    <details><summary>白名单登录</summary><form id="whitelist-login">
      <input name="username" aria-label="白名单账号" placeholder="白名单账号" autocomplete="username" maxlength="48" required>
      <input name="password" type="password" aria-label="白名单密码" placeholder="白名单密码" autocomplete="current-password" required>
      <button>登录并进入行情</button>
    </form></details>
    <div class="payment-foot"><span>请勿提供助记词或私钥</span><a href="/admin.html">管理员通道</a></div>
  </div>`;
  document.body.appendChild(modal);
  modal.querySelectorAll('[data-recover]').forEach(button => button.addEventListener('click',
    () => recoverAccess(button.dataset.recover === 'mobile')));
  modal.querySelectorAll('[data-mobile]').forEach(button => button.addEventListener('click', () => {
    const choice = modal.querySelector('input[name="payment-plan"]:checked');
    if (choice) pay(choice.value, button.dataset.mobile === 'true', selectedMethod());
  }));
  document.getElementById('payment-query').onclick = () => {
    if (pendingOrder()) queryOrder(); else checkAccess();
  };
  document.getElementById('payment-reset').onclick = resetConnection;
  document.getElementById('payment-cancel').onclick = cancelUnsubmittedOrder;
  document.getElementById('whitelist-login').onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const button = form.querySelector('button');
    busy = button.disabled = true;
    try {
      const { data } = await api('/api/payment/whitelist/login', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      localStorage.removeItem('liq_gap_x402_token');
      form.reset();
      grant(data);
    } catch (error) { message(friendlyError(error)); }
    finally { busy = button.disabled = false; }
  };
}

async function recoverAccess(mobile) {
  if (busy) return;
  busy = true;
  const controls = modal.querySelectorAll('[data-recover], [data-mobile]');
  controls.forEach(el => { el.disabled = true; });
  try {
    if (!window.isSecureContext) throw new Error('请通过 HTTPS 打开本站后恢复访问。');
    message('请连接原付款账户，再确认登录消息。');
    const provider = mobile ? await walletConnect() : window.ethereum;
    if (!provider) throw new Error('未检测到浏览器钱包，请使用手机钱包恢复。');
    const [address] = await provider.request({ method: 'eth_requestAccounts' });
    if (!address) throw new Error('钱包尚未授权账户。');
    const post = (path, body) => api(`/api/payment/recovery/${path}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const { data } = await post('challenge', { address });
    const wallet = createWalletClient({ account: address, transport: custom(provider) });
    const signature = await wallet.signMessage({ message: data.message });
    const result = await post('verify', { signature });
    localStorage.removeItem('liq_gap_x402_token');
    grant(result.data);
  } catch (error) { message(friendlyError(error)); }
  finally { busy = false; controls.forEach(el => { el.disabled = false; }); }
}

export function initPaymentUI() {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    try {
      ({ data: config } = await api('/api/payment/config'));
      render();
      await checkAccess();
      if (!unlocked && pendingOrder()) queryOrder();
      checkTimer = setInterval(() => {
        if (document.hidden) return;
        if (!unlocked && pendingOrder()) queryOrder();
        else if (unlocked) checkAccess();
      }, 10000);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { checkAccess(); if (pendingOrder()) queryOrder(); }
      });
      window.addEventListener('payment-access-revoked', lock);
      // Do not modify cross-origin wallet or CDN requests.
      window.fetch = async (...args) => {
        const response = await nativeFetch(...args);
        const url = new URL(args[0] instanceof Request ? args[0].url : args[0], location.href);
        if (response.status === 401 && url.origin === location.origin && url.pathname.startsWith('/api/')) lock();
        return response;
      };
      window.addEventListener('pagehide', () => clearInterval(checkTimer), { once: true });
    } catch (_) {
      const error = document.createElement('p');
      error.textContent = '支付服务暂不可用，请检查网络后刷新页面。未授权时不会加载行情。';
      document.body.prepend(error);
    }
  })();
  return bootstrapPromise;
}
