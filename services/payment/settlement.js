'use strict';

const { keccak256, toHex } = require('viem');
const config = require('./config');
const TRANSFER = keccak256(toHex('Transfer(address,address,uint256)'));
const USED = keccak256(toHex('AuthorizationUsed(address,bytes32)'));
const topicAddress = address => '0x' + address.toLowerCase().slice(2).padStart(64, '0');

function isPaymentReceipt(receipt, order) {
  if (!receipt || receipt.status !== '0x1') return false;
  const auth = JSON.parse(order.payload).payload.authorization;
  const logs = (receipt.logs || []).filter(log => log.address.toLowerCase() === config.asset.toLowerCase());
  const used = logs.some(log => log.topics[0] === USED &&
    log.topics[1] === topicAddress(order.wallet) && log.topics[2] === auth.nonce.toLowerCase());
  const transfer = logs.some(log => log.topics[0] === TRANSFER &&
    log.topics[1] === topicAddress(order.wallet) && log.topics[2] === topicAddress(config.payTo) &&
    BigInt(log.data) === BigInt(order.amount));
  return used && transfer;
}

function isDirectPayload(payload) {
  return Boolean(payload && payload.method === 'direct');
}

function isDirectTransferReceipt(receipt, order, blockTimestamp) {
  if (!receipt || receipt.status !== '0x1') return false;
  if (!order || !order.wallet) return false;
  if (!receipt.from || receipt.from.toLowerCase() !== order.wallet.toLowerCase()) return false;
  const logs = (receipt.logs || []).filter(log => log && log.address && log.address.toLowerCase() === config.asset.toLowerCase());
  const transfer = logs.some(log => Array.isArray(log.topics) && log.topics[0] === TRANSFER &&
    log.topics[1] === topicAddress(order.wallet) && log.topics[2] === topicAddress(config.payTo) &&
    BigInt(log.data) === BigInt(order.amount));
  if (!transfer) return false;
  if (blockTimestamp !== undefined && blockTimestamp !== null) {
    const ts = Number(blockTimestamp);
    if (!Number.isFinite(ts) || ts < Math.floor(order.createdAt / 1000) - 30) return false;
  }
  return true;
}

const LOG_BLOCK_CHUNK = 180n;
const MAX_LOG_CHUNKS = 20;
const DIRECT_MISSING_TIMEOUT_MS = 15 * 60 * 1000;

function createSettlementService(store, { settle, fetchPayment }) {
  const running = new Set();
  const lastAttempt = new Map();
  async function rpc(method, params = []) {
    const response = await fetchPayment(config.rpcUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.text()).slice(0, 160); } catch (_) { /* ignore */ }
      throw new Error(detail ? `RPC HTTP ${response.status}: ${detail}` : `RPC HTTP ${response.status}`);
    }
    const body = await response.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }
  async function readAuthorizationUsed(order, auth) {
    const data = keccak256(toHex('authorizationState(address,bytes32)')).slice(0, 10) +
      topicAddress(order.wallet).slice(2) + auth.nonce.slice(2);
    const used = await rpc('eth_call', [{ to: config.asset, data }, 'latest']);
    if (typeof used === 'string' && /^0x[0-9a-f]+$/i.test(used)) {
      return BigInt(used) !== 0n;
    }
    return null;
  }
  async function findAuthorizationTxHash(order, auth) {
    const topics = [USED, topicAddress(order.wallet), auth.nonce];
    if (!order.fromBlock || !/^0x[0-9a-f]+$/i.test(order.fromBlock)) {
      const logs = await rpc('eth_getLogs', [{
        address: config.asset, fromBlock: order.fromBlock || 'latest', toBlock: 'latest', topics
      }]);
      return logs && logs[0] && logs[0].transactionHash;
    }
    const latestHex = await rpc('eth_blockNumber');
    if (typeof latestHex !== 'string' || !/^0x[0-9a-f]+$/i.test(latestHex)) {
      const logs = await rpc('eth_getLogs', [{
        address: config.asset, fromBlock: order.fromBlock, toBlock: 'latest', topics
      }]);
      return logs && logs[0] && logs[0].transactionHash;
    }
    const start = BigInt(order.fromBlock);
    const latest = BigInt(latestHex);
    if (latest < start) return null;
    // Public Base Sepolia RPC enforces a 200-block eth_getLogs window (HTTP 413 above that).
    // Scan forward in <=180-block windows from reservation block; EIP-3009 validBefore is ~150 blocks.
    let from = start;
    for (let chunk = 0; from <= latest && chunk < MAX_LOG_CHUNKS; chunk++) {
      const to = from + LOG_BLOCK_CHUNK - 1n < latest ? from + LOG_BLOCK_CHUNK - 1n : latest;
      const logs = await rpc('eth_getLogs', [{
        address: config.asset,
        fromBlock: '0x' + from.toString(16),
        toBlock: '0x' + to.toString(16),
        topics
      }]);
      if (Array.isArray(logs) && logs[0] && logs[0].transactionHash) {
        return logs[0].transactionHash;
      }
      from = to + 1n;
    }
    return null;
  }
  async function reconcile(order, knownAuthUsed) {
    if (!order || order.state !== 'pending' || order.revokedAt) return true;
    let txHash = order.txHash;
    if (!txHash) {
      const auth = JSON.parse(order.payload).payload.authorization;
      // Avoid unnecessary eth_getLogs scans while the EIP-3009 nonce is still unused on-chain.
      const used = knownAuthUsed !== undefined ? knownAuthUsed : await readAuthorizationUsed(order, auth);
      if (used === false) return false;
      txHash = await findAuthorizationTxHash(order, auth);
    }
    if (!txHash) return false;
    const receipt = await rpc('eth_getTransactionReceipt', [txHash]);
    if (!isPaymentReceipt(receipt, order)) return false;
    store.complete(order.id, txHash);
    return true;
  }
  async function readReceiptBlockTimestamp(receipt) {
    let block = null;
    if (receipt.blockNumber) {
      block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
    }
    if ((!block || !block.timestamp) && receipt.blockHash) {
      block = await rpc('eth_getBlockByHash', [receipt.blockHash, false]);
    }
    if (!block || !block.timestamp) {
      throw new Error('Unable to read receipt block timestamp');
    }
    return Number(BigInt(block.timestamp));
  }
  async function runDirect(id, order, payload) {
    if (!order.txHash) {
      store.fail(id, '缺少链上交易哈希，请重新发起支付');
      return;
    }
    const receipt = await rpc('eth_getTransactionReceipt', [order.txHash]);
    if (!receipt) {
      const submittedAt = Number(payload.submittedAt) || order.createdAt;
      if (Date.now() - submittedAt > DIRECT_MISSING_TIMEOUT_MS) {
        const tx = await rpc('eth_getTransactionByHash', [order.txHash]);
        if (!tx) {
          store.fail(id, '长时间未在 Base 链上检测到该笔转账交易，请核对钱包记录后重新支付');
          return;
        }
      }
      store.pending(id, order.txHash, '直转交易已提交，等待 Base 链上确认，请勿重复转账');
      return;
    }
    if (receipt.status !== '0x1') {
      store.fail(id, '链上 USDC 转账执行失败（交易已回滚），未扣款，可以重新支付');
      return;
    }
    const blockTimestamp = await readReceiptBlockTimestamp(receipt);
    if (!isDirectTransferReceipt(receipt, order, blockTimestamp)) {
      store.fail(id, '链上转账与当前订单不匹配（请核对网络、USDC 金额、收款地址与下单时间）');
      return;
    }
    store.complete(order.id, order.txHash);
  }
  async function run(id) {
    let order = store.get(id);
    try {
      if (!order || order.state !== 'pending' || order.revokedAt) return;
      const payload = JSON.parse(order.payload);
      if (isDirectPayload(payload)) {
        await runDirect(id, order, payload);
        return;
      }
      const auth = payload.payload.authorization;
      const authUsed = order.txHash ? undefined : await readAuthorizationUsed(order, auth);
      if (await reconcile(order, authUsed)) return;
      order = store.get(id);
      if (!order || order.state !== 'pending' || order.revokedAt) return;
      if (Date.now() / 1000 > Number(auth.validBefore) + 60) {
        const block = await rpc('eth_getBlockByNumber', ['latest', false]);
        const used = authUsed !== undefined && authUsed !== null ? authUsed : await readAuthorizationUsed(order, auth);
        // A timeout alone is not failure. Only expire after chain time passes the
        // validity window AND the contract confirms this nonce was never consumed.
        if (Number(BigInt(block.timestamp)) > Number(auth.validBefore) + 60 && used === false) {
          store.fail(id, '支付授权已过期，链上确认未执行；可以重新选择套餐');
          return;
        }
      }
      if (order.txHash) {
        store.pending(id, order.txHash, '交易已广播，等待链上确认，请勿重复支付');
        return;
      }
      const result = await settle(payload, config.requirements(order));
      if (result && !result.success && (result.errorReason || result.errorMessage)) {
        console.warn('[payment settle rejected]', id, result.errorReason || '', result.errorMessage || '');
      }
      if (result && result.transaction && /^0x[a-f0-9]{64}$/i.test(result.transaction)) {
        store.pending(id, result.transaction.toLowerCase(), '正在核对链上到账记录');
      }
      order = store.get(id);
      if (await reconcile(order)) return;
      store.pending(id, null, result.success ? '结算已提交，等待链上确认' :
        '尚未确认到账，请继续查询原订单；不要再次支付');
    } catch (err) {
      order = store.get(id);
      if (order && order.state === 'pending' && !order.revokedAt) {
        store.pending(id, null, '网络或结算服务暂不可用，订单已保存；请继续查询，勿重复支付');
      }
      console.warn('[payment settlement]', id, err.message);
    } finally {
      running.delete(id);
      lastAttempt.set(id, Date.now());
      if (lastAttempt.size > 1000) lastAttempt.delete(lastAttempt.keys().next().value);
    }
  }
  return {
    blockNumber: () => rpc('eth_blockNumber'),
    async verifyOnce(id) {
      const order = store.get(id);
      if (!order || order.state !== 'pending' || order.revokedAt || running.has(id)) return;
      running.add(id);
      await run(id);
    },
    start(id) {
      const order = store.get(id);
      if (!order || order.state !== 'pending' || order.revokedAt || running.has(id)) return;
      let cooldown = 10000;
      try {
        if (isDirectPayload(JSON.parse(order.payload))) cooldown = 3000;
      } catch (_) { /* ignore */ }
      if (Date.now() - (lastAttempt.get(id) || 0) < cooldown) return;
      running.add(id);
      void run(id);
    }
  };
}

module.exports = { createSettlementService, isPaymentReceipt, isDirectTransferReceipt };
