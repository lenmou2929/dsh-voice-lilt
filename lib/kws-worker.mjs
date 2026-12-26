/**
 * 唤醒词检测 worker（F8 / P1，2026-11-30）
 *
 * **为什么要单独一个进程**：唤醒词检测用的是 `sherpa-onnx-node`——一个 **native addon**。
 * 它要是在 DSH 主进程里段错误，整个 DSH 跟着没（本项目已经因为"外部进程崩了看不出原因"吃过亏，
 * 见 `06` 坑 46）。所以这里照 SenseVoice provider 的做法：**native 代码只活在子进程里**，
 * 主进程只负责"把声音喂进去、把命中读出来"。
 *
 * 协议（都走 stdio，**一行一条 JSON**，UTF-8）：
 *   父 → 子：
 *     {type:'init', modelDir, keywordsFile, threshold, threads}   建 spotter（幂等）
 *     {type:'pcm', stream, b64}                                  一段 16 kHz / 单声道 / PCM16 小端字节
 *     {type:'reset', stream}                                      丢掉某个会话的流（换会话 / 重新开始听）
 *     {type:'ping'}                                               健康检查
 *     {type:'quit'}                                               退出
 *   子 → 父：
 *     {type:'ready', keywords:[…]}
 *     {type:'hit', stream, keyword, at}
 *     {type:'pong', streams:N}
 *     {type:'error', message, fatal:boolean}
 *
 * 为什么音频用 base64 而不是"裸字节走 stdin"：一行一条 JSON 好调试、好抓日志，
 * 而且 320 ms 的 16 kHz PCM16 只有 10 KB（base64 ≈ 13.7 KB），三个/秒的带宽可以忽略。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

let spotter = null;
let base64Decoder = null;
let threshold = 0.25;
const MAX_STREAMS = 32;
const STREAM_IDLE_MS = 10 * 60 * 1000;
const streams = new Map(); // streamKey -> { stream, lastUsed }

function freeStreamEntry(one) {
  try { one?.stream?.free?.(); } catch { /* 忽略 */ }
}

function pruneStreams(now) {
  for (const [k, one] of streams) {
    if (now - one.lastUsed > STREAM_IDLE_MS) {
      freeStreamEntry(one);
      streams.delete(k);
    }
  }
  while (streams.size > MAX_STREAMS) {
    let oldestKey = '';
    let oldestAt = Infinity;
    for (const [k, one] of streams) {
      if (one.lastUsed < oldestAt) {
        oldestAt = one.lastUsed;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    freeStreamEntry(streams.get(oldestKey));
    streams.delete(oldestKey);
  }
}

const send = (obj) => {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { /* 父进程没了就只能走 */ }
};

/** 找 `sherpa-onnx-node`：与 `spike/kws-check.mjs` 同一套候选（正式代码只有这一处）。 */
function resolveSherpaDir(moduleDir) {
  const requireFromHere = createRequire(import.meta.url);
  const candidates = [];
  if (moduleDir) candidates.push(moduleDir);
  try { candidates.push(path.dirname(requireFromHere.resolve('sherpa-onnx-node/package.json'))); } catch { /* 本项目里没装，正常 */ }
  const roots = [
    process.env.DSH_APP_ROOT,
    process.resourcesPath && path.join(process.resourcesPath, 'app'),
    process.env.DSH_APP_DIR,
  ].filter(Boolean);
  for (const root of roots) candidates.push(path.join(root, 'node_modules', 'sherpa-onnx-node'));
  for (const one of candidates) {
    try {
      if (fs.existsSync(path.join(one, 'package.json'))) return one;
    } catch { /* 忽略 */ }
  }
  return null;
}

function init(msg) {
  if (spotter) return;
  const sherpaDir = resolveSherpaDir(msg.moduleDir);
  if (!sherpaDir) throw new Error('找不到 sherpa-onnx-node（可用 DSH_APP_ROOT 指定 DSH 安装目录）');
  const require = createRequire(path.join(sherpaDir, 'noop.js'));
  const { KeywordSpotter } = require(sherpaDir);
  const dir = String(msg.modelDir || '');
  const enc = path.join(dir, 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx');
  const dec = path.join(dir, 'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx');
  const joi = path.join(dir, 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx');
  const tokens = path.join(dir, 'tokens.txt');
  for (const one of [enc, dec, joi, tokens]) {
    if (!fs.existsSync(one)) throw new Error(`KWS 模型文件缺失：${one}`);
  }
  const keywordsFile = String(msg.keywordsFile || '');
  if (!fs.existsSync(keywordsFile)) throw new Error(`唤醒词文件缺失：${keywordsFile}`);
  threshold = Number.isFinite(msg.threshold) ? Number(msg.threshold) : 0.25;
  spotter = new KeywordSpotter({
    featConfig: { samplingRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: enc, decoder: dec, joiner: joi },
      tokens,
      numThreads: Number.isFinite(msg.threads) ? Number(msg.threads) : 1,
      provider: 'cpu',
      debug: 0,
    },
    maxActivePaths: 4,
    numTrailingBlanks: 1,
    keywordsScore: 1.0,
    keywordsThreshold: threshold,
    keywordsFile,
  });
  base64Decoder = (b64) => Buffer.from(b64, 'base64');
  const keywords = fs.readFileSync(keywordsFile, 'utf8')
    .split('\n').map((one) => one.trim()).filter(Boolean)
    .map((one) => (one.split('@')[1] || one).trim());
  send({ type: 'ready', keywords, key: 'kws' });
}

function streamFor(key) {
  const name = String(key || 'default');
  const now = Date.now();
  let one = streams.get(name);
  if (!one) {
    pruneStreams(now);
    one = { stream: spotter.createStream(), lastUsed: now };
    streams.set(name, one);
    if (streams.size > MAX_STREAMS) pruneStreams(now);
  } else {
    one.lastUsed = now;
  }
  return one;
}

/** 把一段 PCM16 小端字节喂进指定流，返回这一段的命中列表。 */
function feed(key, b64) {
  const buf = base64Decoder(String(b64 || ''));
  const frames = Math.floor(buf.length / 2);
  if (!frames) return [];
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) samples[i] = buf.readInt16LE(i * 2) / 32768;
  const one = streamFor(key);
  one.stream.acceptWaveform({ samples, sampleRate: 16000 });
  const hits = [];
  // 循环推完所有就绪帧，避免超分片输入造成帧积压
  while (spotter.isReady(one.stream)) {
    spotter.decode(one.stream);
    const result = spotter.getResult(one.stream);
    if (result && result.keyword) {
      hits.push({ keyword: String(result.keyword), at: Number(result.start_time || 0) });
      spotter.reset(one.stream);
    }
  }
  return hits;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let msg = null;
    try { msg = JSON.parse(line); } catch { send({ type: 'error', message: 'bad json', fatal: false }); continue; }
    try {
      if (msg.type === 'init') {
        init(msg);
      } else if (msg.type === 'pcm') {
        if (!spotter) throw new Error('还没有 init');
        const hits = feed(msg.stream, msg.b64);
        for (const hit of hits) send({ type: 'hit', stream: String(msg.stream || 'default'), keyword: hit.keyword, at: hit.at });
      } else if (msg.type === 'reset') {
        const key = String(msg.stream || 'default');
        freeStreamEntry(streams.get(key));
        streams.delete(key);
      } else if (msg.type === 'ping') {
        send({ type: 'pong', streams: streams.size, ready: Boolean(spotter) });
      } else if (msg.type === 'quit') {
        for (const [, one] of streams) freeStreamEntry(one);
        streams.clear();
        process.exit(0);
      }
    } catch (error) {
      const message = String((error && error.message) || error);
      // 模型/关键词初始化失败是致命的（功能用不了）；单段喂数据失败不是（跳过这一段）
      const fatal = msg.type === 'init';
      send({ type: 'error', message, fatal });
      if (fatal) process.exit(1);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
process.on('uncaughtException', (error) => {
  send({ type: 'error', message: String((error && error.message) || error), fatal: true });
  process.exit(1);
});
