'use strict';

// Exercise the actual frontend state-machine source with deterministic transports.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(require('node:path').join(process.cwd(), 'public/app.js'), 'utf8');
function scale() {
  return {
    calls: 0, listener: null, range: { from: 10, to: 20 },
    getVisibleRange() { return this.range; },
    setVisibleRange(range) { this.calls++; this.range = range; this.listener?.(range); },
    subscribeVisibleTimeRangeChange(fn) { this.listener = fn; }
  };
}
const scales = Array.from({ length: 4 }, scale);
const timers = new Map();
let sequence = 0;
const setTimer = fn => { timers.set(++sequence, fn); return sequence; };
const sandbox = {
  console: { info() {}, warn() {}, error() {} }, URLSearchParams, Date, Math, Promise,
  setTimeout: setTimer, clearTimeout: id => timers.delete(id),
  setInterval: setTimer, clearInterval: id => timers.delete(id),
  requestAnimationFrame: setTimer, cancelAnimationFrame: id => timers.delete(id),
  mainChart: { timeScale: () => scales[0] }, volumeChart: { timeScale: () => scales[1] },
  cvdChart: { timeScale: () => scales[2] }, oiChart: { timeScale: () => scales[3] }
};
vm.createContext(sandbox);
vm.runInContext(source.slice(source.indexOf('  const allTimeScales = ['), source.indexOf('  // ---- 流动性热图')), sandbox);
scales[1].listener({ from: 11, to: 15 });
assert.equal(scales[0].calls, 0);
scales[0].listener({ from: 10, to: 20 });
assert.equal(scales[0].calls, 0);
assert.equal(scales[1].calls, 1);
console.log('PASS: 副图更新不能反向改变主图，主图可同步副图');

class FakeSource {
  constructor() { this.handlers = {}; this.readyState = 1; }
  addEventListener(event, fn) { this.handlers[event] = fn; }
  emit(event, data) { this.handlers[event]?.({ data: JSON.stringify(data) }); }
  close() { this.closed = true; this.readyState = 2; }
}
let mainRenders = 0;
Object.assign(sandbox, {
  EventSource: FakeSource, KLINE_LIMIT: 200, SUBCHART_LIMIT: 500,
  els: { symbol: { value: 'BTCUSDT' }, market: { value: 'futures' }, interval: { value: '1h' } },
  obDepthForInterval: () => 50, setStatus() {}, nowBJTimeHMS: () => '12:00:00',
  renderMain: () => { mainRenders++; }, renderOrderBook() {},
  window: { dispatchEvent() {} }, Event: class {}, renderOpenInterest() {},
  oiAggregateParam: () => '', _cvdAggregate: false, lastCandles: [], fitCharts() {},
  _restoreHoverCrosshairs() {}, refreshCvdDisplay() {},
  document: {
    hidden: false,
    listeners: {},
    addEventListener(event, fn) { this.listeners[event] = fn; }
  },
  POLL_INTERVAL_MS: 10000, pollTimer: null
});
const start = source.indexOf('  const SSE_RENDER_THROTTLE_MS');
const end = source.indexOf('  /**\n   * Binance USD', start);
vm.runInContext(
  source.slice(start, end) +
  '\nthis.testState={startSSE,restartSSE,scheduleSSEReconnect,sseState,poll,startAutoPoll,stopAutoPoll,handlePageVisible};',
  sandbox
);
const state = sandbox.testState;
state.startSSE();
state.sseState.es.emit('snapshot', { klines: [{ openTime: 1 }], symbol: 'BTCUSDT', market: 'futures', interval: '1h' });
assert.equal(state.sseState.everReady, true);
state.scheduleSSEReconnect();
assert.equal(state.sseState.everReady, true);
assert.equal(state.sseState.candles.length, 1);
assert.equal(state.sseState.es, null);
const reconnect = timers.get(state.sseState.reconnectTimer);
reconnect();
assert.equal(state.sseState.everReady, true);
assert.equal(state.sseState.backoffMs, 2000);
state.restartSSE();
assert.equal(state.sseState.everReady, false);
console.log('PASS: 自动重连保留所有权与数据，手动切换才重置，退避递增');

// 回归验证 1：长时间后台期间 SSE 推新 K 线把 OI 画平，切回后新 OI 到达必须完整修复历史平线
{
  function makeSeries() {
    return {
      data: [],
      setDataCalls: 0,
      updateCalls: 0,
      applyOptions() {},
      setData(pts) { this.setDataCalls += 1; this.data = pts.slice(); },
      update(pt) {
        this.updateCalls += 1;
        const idx = this.data.findIndex(p => p.time === pt.time);
        if (idx >= 0) this.data[idx] = pt;
        else this.data.push(pt);
      }
    };
  }
  const oiCandleSeries = makeSeries();
  const oiSeries = makeSeries();
  const oiSandbox = {
    WeakMap, Array, Number, Math,
    els: { oiPane: {} },
    lastCandles: [],
    oiSeries,
    oiCandleSeries,
    hideChartLoading() {},
    syncSubChartsToMain() {},
    toLwSeconds: ms => Math.floor(ms / 1000),
    document: { getElementById: () => null }
  };
  vm.createContext(oiSandbox);
  const smartSrc = source.slice(
    source.indexOf('  const _seriesPrev = new WeakMap();'),
    source.indexOf('  // ============================================================\n  // 历史 K 线动态加载')
  );
  const oiSrc = source.slice(
    source.indexOf('  let _lastOiResp = null;'),
    source.indexOf('  // OI 范围切换')
  );
  vm.runInContext(`${smartSrc}\n${oiSrc}\nthis.renderOpenInterest=renderOpenInterest;`, oiSandbox);

  const mkCandle = (i) => ({ openTime: (i + 1) * 300_000, closeTime: (i + 2) * 300_000 - 1, close: 100 });
  const initialCandles = [0, 1, 2].map(mkCandle);
  const staleOiResp = {
    supported: true,
    data: [
      { openTime: 300_000, openInterest: 1000 },
      { openTime: 600_000, openInterest: 1050 },
      { openTime: 900_000, openInterest: 1100 }
    ]
  };
  oiSandbox.renderOpenInterest(staleOiResp, initialCandles);
  assert.equal(oiCandleSeries.data.length, 3);
  assert.equal(oiCandleSeries.setDataCalls, 1);

  // 模拟页面长时间在后台：SSE 陆续推入 3 根新 K 线，renderMain 用旧 _lastOiResp 重绘出 3 根平线
  let candles = initialCandles.slice();
  for (const idx of [3, 4, 5]) {
    candles = candles.concat(mkCandle(idx));
    oiSandbox.renderOpenInterest(staleOiResp, candles);
  }
  assert.equal(oiCandleSeries.data.length, 6);
  assert.equal(oiCandleSeries.data[3].close, 1100);
  assert.equal(oiCandleSeries.data[4].close, 1100);
  assert.equal(oiCandleSeries.data[5].close, 1100);

  // 同数据高频重复渲染不应触发无意义的 setData 或 update（保住 crosshair）
  const beforeNoopSet = oiCandleSeries.setDataCalls;
  const beforeNoopUpdate = oiCandleSeries.updateCalls;
  oiSandbox.renderOpenInterest(staleOiResp, candles);
  assert.equal(oiCandleSeries.setDataCalls, beforeNoopSet);
  assert.equal(oiCandleSeries.updateCalls, beforeNoopUpdate);

  // 切回前台 poll() 拉到最新 OI（含第 3~5 根真实值），长度不变但历史点变更 → 必须全量重写修复全部平线
  const freshOiResp = {
    supported: true,
    data: [
      ...staleOiResp.data,
      { openTime: 1_200_000, openInterest: 1180 },
      { openTime: 1_500_000, openInterest: 1260 },
      { openTime: 1_800_000, openInterest: 1220 }
    ]
  };
  oiSandbox.renderOpenInterest(freshOiResp, candles);
  assert.equal(oiCandleSeries.setDataCalls, beforeNoopSet + 1);
  assert.deepEqual(Array.from(oiCandleSeries.data, p => p.close), [1000, 1050, 1100, 1180, 1260, 1220]);
  assert.deepEqual(Array.from(oiCandleSeries.data, p => p.open), [1000, 1000, 1050, 1100, 1180, 1260]);

  // 仅最后一根 OI 变化时仍走增量 update，不触发 setData
  const lastOnlyResp = {
    supported: true,
    data: [
      ...freshOiResp.data.slice(0, 5),
      { openTime: 1_800_000, openInterest: 1235 }
    ]
  };
  const setBeforeLastOnly = oiCandleSeries.setDataCalls;
  const updBeforeLastOnly = oiCandleSeries.updateCalls;
  oiSandbox.renderOpenInterest(lastOnlyResp, candles);
  assert.equal(oiCandleSeries.setDataCalls, setBeforeLastOnly);
  assert.equal(oiCandleSeries.updateCalls, updBeforeLastOnly + 1);
  assert.equal(oiCandleSeries.data[5].close, 1235);
  console.log('PASS: 持仓量补齐历史平线时全量重写修复，高频同值/末根更新仍走增量');
}

async function race() {
  const pending = [];
  sandbox.fetchJsonSoft = url => new Promise(resolve => pending.push({ url, resolve }));
  sandbox.fetchJsonSoft.lastErrors = {};
  sandbox.fetchJsonSoft.cacheInfo = {};
  const request = state.poll();
  state.sseState.es.emit('snapshot', { klines: [{ openTime: 2 }], symbol: 'BTCUSDT', market: 'futures', interval: '1h' });
  const afterSnapshot = mainRenders;
  pending.forEach(item => item.resolve({ candles: [], data: [] }));
  await request;
  assert.equal(mainRenders, afterSnapshot);
  console.log('PASS: SSE接管后返回的旧轮询不能覆盖主图');

  // 回归验证 2：从后台切回前台时立即补拉 OI，且命中 stale 缓存时自动调度 2.5s 快捷补拉
  const fetchedUrls = [];
  let staleMode = true;
  sandbox.fetchJsonSoft = async url => {
    fetchedUrls.push(url);
    sandbox.fetchJsonSoft.cacheInfo[url] = { stale: staleMode, ageMs: staleMode ? 120000 : 0 };
    return { supported: true, data: [] };
  };
  sandbox.fetchJsonSoft.lastErrors = {};
  sandbox.fetchJsonSoft.cacheInfo = {};
  state.startAutoPoll();
  sandbox.document.hidden = true;
  state.handlePageVisible();
  assert.equal(fetchedUrls.length, 0);

  // 切回前台且 SSE 在后台静默超过 30s → 立即 poll + 触发 SSE 重连
  state.sseState.ready = true;
  state.sseState.lastKlineAt = Date.now() - 60_000;
  state.sseState.lastBookAt = 0;
  state.sseState.lastHeartbeatAt = 0;
  sandbox.document.hidden = false;
  const timersBefore = new Set(timers.keys());
  state.handlePageVisible();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(fetchedUrls.some(u => u.includes('/api/openInterest')), '切回前台应立即请求 openInterest');
  assert.ok(state.sseState.reconnectTimer, '后台静默超时切回前台应立即调度 SSE 重连');

  // 命中 stale 响应应额外调度一个 2.5s 快捷补拉定时器
  const newTimers = Array.from(timers.keys()).filter(id => !timersBefore.has(id) && id !== state.sseState.reconnectTimer);
  assert.ok(newTimers.length >= 1, '命中 stale 缓存应调度快捷补拉');
  const countBeforeQuickRetry = fetchedUrls.length;
  staleMode = false;
  timers.get(newTimers[newTimers.length - 1])();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(fetchedUrls.length > countBeforeQuickRetry, '快捷补拉应再次拉取最新 OI');
  state.stopAutoPoll();
  console.log('PASS: 切回前台立即补拉OI、检测后台静默SSE重连、stale缓存自动快捷补拉');
}
race().catch(error => { console.error(error); process.exitCode = 1; });
