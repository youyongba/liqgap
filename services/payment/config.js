'use strict';

const DAY = 86400000;
const plans = {
  daily: { label: '24 小时', amount: '1000000', price: '1', duration: DAY },
  weekly: { label: '7 天', amount: '5000000', price: '5', duration: 7 * DAY },
  monthly: { label: '30 天', amount: '15000000', price: '15', duration: 30 * DAY }
};
const chainId = 8453;
const chainHex = '0x2105';
const chainName = 'Base';
const network = 'eip155:8453';
const v1Network = 'base';
const asset = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const payTo = process.env.PAYMENT_PAY_TO || '0x5c8E2fd639AaBa1DdB76504fC33A608528c6f975';
const rpcUrl = process.env.PAYMENT_RPC_URL || 'https://mainnet.base.org';
const publicRpcUrl = 'https://mainnet.base.org';
const explorerUrl = 'https://basescan.org';
const projectId = process.env.WALLETCONNECT_PROJECT_ID || '9cea3b242316cfb3d6ab12e8604fea22';
function requirements(order) {
  return {
    scheme: 'exact',
    network,
    asset,
    amount: order.amount,
    payTo,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'eip3009' }
  };
}
module.exports = {
  plans, chainId, chainHex, chainName, network, v1Network,
  asset, payTo, rpcUrl, publicRpcUrl, explorerUrl, projectId, requirements
};
