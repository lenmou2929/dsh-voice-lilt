/**
 * 唤醒词检测的**父进程侧**（F8 / P1，2026-11-30）
 *
 * 这一层只做三件事：**找到 node → 拉起 `lib/kws-worker.mjs` → 把 PCM 喂进去、把命中读出来**。
 * 所有 native 代码都在 worker 里（`sherpa-onnx-node` 是原生 addon，崩了不能拖 DSH 主进程，见 `06` 坑 46）。
 *
 * 对宿主暴露的只有 `WakeSpotter`：
 *   `await ensure()`          拉起并初始化（幂等；失败抛出但**不致命**，调用方降级即可）
 *   `await push(key, buffer)` 喂一段 16 kHz / 单声道 / PCM16 小端字节，返回这一段的命中
 *   `reset(key)` / `stop()`  丢流 / 收工
 *   `status()`               给 `/state` 与诊断看的快照（永不抛错）
 *
 * **硬规矩**（与 `lib/tts.mjs` 里那套一致）：
 *  ① 任何失败都只让"这次没听见"，**绝不影响播报**；
 *  ② worker 的输出与退出码要能查（`onLog` 回调，宿主写进 `events.log`）；
 *  ③ 不做"常驻轮询"——没有声音进来就没有任何定时器。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

/** 默认模型目录名（与 sherpa-onnx 发布包同名，解压即可用）。 */
export const KWS_MODEL_DIR_NAME = 'sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01';

/**
 * 内置唤醒词的拼音切分表。
 *
 * 为什么是一张手写表而不是通用分词：sherpa 的关键词文件要的是**它自己 tokens.txt 里的韵母/声母 token**
 * （`q` `īng` `y` `ǔ` …），通用汉字→拼音还得处理多音字与儿化，属于 P4 的活。
 * P1 只保证默认唤醒词可用；表里没有的字返回 `null`，调用方回退到上一次可用的词并记一条日志
 * （宁可"词没换成功"，也不能拿错的词去听 —— 那样会静默永远唤不醒）。
 */
const WAKE_WORD_TOKENS = {
  轻语在吗: ['q', 'īng', 'y', 'ǔ', 'z', 'ài', 'm', 'a'],
  小爱同学: ['x', 'iǎo', 'ài', 't', 'óng', 'x', 'ué'],
  你好小语: ['n', 'ǐ', 'h', 'ǎo', 'x', 'iǎo', 'y', 'ǔ'],
};

/** 一句话 → sherpa 关键词行；拼音表里没有就返回 null（调用方回退）。 */
export function keywordsLineFor(word) {
  const tokens = WAKE_WORD_TOKENS[String(word || '').trim()];
  if (!tokens) return null;
  return `${tokens.join(' ')} @${String(word).trim()}`;
}

/** 在 `kws/` 根下找模型目录：优先约定名，其次任何带 `tokens.txt` + int8 编码器的目录。 */
export function findModelDir(root) {
  try {
    const exact = path.join(root, KWS_MODEL_DIR_NAME);
    if (fs.existsSync(path.join(exact, 'tokens.txt'))) return exact;
    const names = fs.readdirSync(root, { withFileTypes: true }).filter((one) => one.isDirectory());
    for (const one of names) {
      const dir = path.join(root, one.name);
      if (fs.existsSync(path.join(dir, 'tokens.txt')) && fs.existsSync(path.join(dir, 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx'))) return dir;
    }
  } catch { /* 目录不存在就是没装 */ }
  return null;
}

/**
 * 找能跑 worker 的 node。
 *
 * DSH Desktop 自己就带了一份（`~/.dsh/dsh-runtimes/<runtime>/dependencies/node/bin/node.exe`），
 * 优先用它 —— 那是随 DSH 一起验过的版本；其次环境变量；最后退回 PATH 上的 `node`。
 */
export function findNodeBin() {
  const candidates = [];
  if (process.env.DSH_KWS_NODE) candidates.push(process.env.DSH_KWS_NODE);
  try {
    const runtimeRoot = path.join(os.homedir(), '.dsh', 'dsh-runtimes');
    for (const one of fs.readdirSync(runtimeRoot, { withFileTypes: true })) {
      if (!one.isDirectory()) continue;
      const bin = path.join(runtimeRoot, one.name, 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
      if (fs.existsSync(bin)) candidates.push(bin);
    }
  } catch { /* 没有 dsh-runtimes 就走下面的 */ }
  if (process.env.DSH_APP_ROOT) {
    const bundled = path.join(process.env.DSH_APP_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'node.exe' : 'node');
    if (fs.existsSync(bundled)) candidates.push(bundled);
  }
  for (const one of candidates) {
    try { if (fs.existsSync(one)) return one; } catch { /* 忽略 */ }
  }
  return process.platform === 'win32' ? 'node.exe' : 'node';
}

/** 这一层能报给界面的状态（永远可序列化、永远不抛）。 */
export class WakeSpotter {
  constructor(options = {}) {
    this.kwsDir = String(options.kwsDir || '');
    this.modelDir = String(options.modelDir || '');
    this.workerPath = String(options.workerPath || '');
    this.moduleDir = String(options.moduleDir || '');
    this.threshold = Number.isFinite(options.threshold) ? Number(options.threshold) : 0.25;
    this.threads = Number.isFinite(options.threads) ? Number(options.threads) : 1;
    this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
    this.child = null;
    this.ready = false;
    this.error = '';
    this.keywords = [];
    this.pending = new Map();
    this.seq = 0;
    this.buffer = '';
    this.starting = null;
    this.restarts = 0;
    this.lastHitAt = 0;
  }

  /** 唤醒词文件路径（`<kwsDir>/keywords.txt`）；没有就按默认词生成一份。 */
  keywordsPath() {
    return path.join(this.kwsDir, 'keywords.txt');
  }

  /** 写唤醒词文件。返回真正生效的词（拼音表里没有时沿用上一次的）。 */
  writeKeywords(word) {
    const line = keywordsLineFor(word);
    if (!line) return { ok: false, word: '', reason: 'unsupported-word' };
    try {
      fs.mkdirSync(this.kwsDir, { recursive: true });
      fs.writeFileSync(this.keywordsPath(), line + '\n', 'utf8');
      return { ok: true, word: String(word).trim(), line };
    } catch (error) {
      return { ok: false, word: '', reason: String((error && error.message) || error) };
    }
  }

  status() {
    return {
      ready: this.ready,
      error: this.error,
      modelDir: this.modelDir || '',
      keywords: this.keywords,
      pid: this.child ? this.child.pid : 0,
      restarts: this.restarts,
      lastHitAt: this.lastHitAt,
    };
  }

  /** 拉起 worker 并 init；并发调用共享同一次启动。失败抛错，但状态留在 `status().error`。 */
  async ensure() {
    if (this.ready && this.child) return this.status();
    if (this.starting) return await this.starting;
    this.starting = this.startOnce().finally(() => { this.starting = null; });
    return await this.starting;
  }

  async startOnce() {
    if (!this.modelDir || !fs.existsSync(path.join(this.modelDir, 'tokens.txt'))) {
      this.error = `模型没装（${this.modelDir || '未配置'}）`;
      throw new Error(this.error);
    }
    if (!fs.existsSync(this.keywordsPath())) {
      const made = this.writeKeywords('轻语在吗');
      if (!made.ok) { this.error = `唤醒词文件写不出来：${made.reason}`; throw new Error(this.error); }
    }
    const nodeBin = findNodeBin();
    const child = spawn(nodeBin, [this.workerPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // worker 里用 `DSH_APP_ROOT` 兜底找 `sherpa-onnx-node`：`<app>/node_modules/sherpa-onnx-node`
      env: { ...process.env, DSH_APP_ROOT: this.moduleDir ? path.dirname(path.dirname(this.moduleDir)) : (process.env.DSH_APP_ROOT || '') },
    });
    this.child = child;
    this.ready = false;
    this.error = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    // 坑 53：worker 的输出要落地（宿主的 onLog 会写进 events.log / engine.log），并且要 unref 掉句柄，
    // 否则 DSH 主进程会一直被这根管道吊住、表现为"关不掉"。
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) this.onLog('kws:stderr', text.slice(0, 400));
    });
    child.stdout.unref?.();
    child.stderr.unref?.();
    child.on('exit', (code, signal) => {
      // **只认自己那一个** 换唤醒词时是先 stop 旧进程、再拉新进程，旧进程的 exit 会晚到，
      // 若无条件清 `this.child`，就会把刚拉起来的新进程"注销"掉，于是下一次 push 又拉一个（两个并存）。
      if (this.child !== child) {
        this.onLog('kws:exit-stale', `code=${code} signal=${signal || '-'}`);
        return;
      }
      this.ready = false;
      this.child = null;
      for (const [, item] of this.pending) item.reject(new Error('kws worker 退出了'));
      this.pending.clear();
      if (code !== 0 || signal) {
        this.restarts += 1;
        this.error = `worker 退出 code=${code} signal=${signal || '-'}`;
        this.onLog('kws:exit', this.error);
      }
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('worker 启动超时（10s）')); }, 10000);
      const onReady = (msg) => {
        clearTimeout(timer);
        this.ready = true;
        this.keywords = Array.isArray(msg.keywords) ? msg.keywords : [];
        this.onLog('kws:ready', `pid=${child.pid} keywords=${this.keywords.join(',')}`);
        resolve();
      };
      this.onceReady = onReady;
      this.onceFail = (error) => { clearTimeout(timer); reject(error); };
      // 顺序要紧：先挂上 ready/fail 的回调，再发 init —— 反过来会在极端快的情况下错过 `ready`
      this.send({
        type: 'init',
        moduleDir: this.moduleDir,
        modelDir: this.modelDir,
        keywordsFile: this.keywordsPath(),
        threshold: this.threshold,
        threads: this.threads,
      });
    });
    return this.status();
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === 'ready') {
        if (this.onceReady) { const fn = this.onceReady; this.onceReady = null; fn(msg); }
        continue;
      }
      if (msg.type === 'hit') {
        this.lastHitAt = Date.now();
        const key = String(msg.stream || 'default');
        const item = this.pending.get(key);
        if (item) {
          item.hits.push({ keyword: String(msg.keyword || ''), at: Number(msg.at || 0) });
          item.finish();
        }
        this.onLog('wake:hit', `keyword=${msg.keyword} at=${Number(msg.at || 0).toFixed(2)}s`);
        continue;
      }
      if (msg.type === 'error') {
        this.error = String(msg.message || 'worker 报错');
        this.onLog('kws:error', `${msg.fatal ? 'fatal ' : ''}${this.error}`);
        if (msg.fatal) {
          this.ready = false;
          if (this.onceFail) { const fn = this.onceFail; this.onceFail = null; fn(new Error(this.error)); }
        }
        continue;
      }
      if (msg.type === 'pong') {
        this.onLog('kws:pong', `streams=${msg.streams} ready=${msg.ready}`);
        continue;
      }
    }
  }

  /**
   * 喂一段 PCM16 小端字节；返回这一段里命中的关键词（没命中就是空数组）。
   *
   * worker **不保证每段都回消息**（没命中就什么都不发），所以这里用"命中立刻返回，否则 120 ms 后返回空"
   * 的短窗口 —— 320 ms 的段，120 ms 足够 worker 推完解码；命中则不用等满。
   */
  async push(key, buffer) {
    if (!buffer || !buffer.length) return [];
    await this.ensure();
    const name = String(key || 'default');
    const b64 = buffer.toString('base64');
    return await new Promise((resolve, reject) => {
      const hits = [];
      const entry = { hits, done: false, timer: null, finish: null, reject: null };
      entry.finish = () => {
        if (entry.done) return;
        entry.done = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (this.pending.get(name) === entry) this.pending.delete(name);
        resolve(hits);
      };
      entry.reject = (error) => {
        if (entry.done) return;
        entry.done = true;
        if (entry.timer) clearTimeout(entry.timer);
        if (this.pending.get(name) === entry) this.pending.delete(name);
        reject(error);
      };
      entry.timer = setTimeout(entry.finish, 120);
      this.pending.set(name, entry);
      this.send({ type: 'pcm', stream: name, b64 });
    });
  }

  /** 丢掉某个会话的流（换会话、重新开始听、或者长时间没声音）。 */
  reset(key) {
    const name = String(key || 'default');
    this.pending.delete(name);
    if (this.child && this.ready) this.send({ type: 'reset', stream: name });
  }

  /**
   * 换唤醒词之后必须重启 worker：**关键词文件是 init 时读进模型里的**（sherpa 的 spotter 不支持热换词）。
   * 下一次 `ensure()` 会带着新文件重新拉起。
   */
  restart() {
    this.stop();
    for (const [, item] of this.pending) item.reject(new Error('kws 重启'));
    this.pending.clear();
    this.ready = false;
    this.error = '';
  }

  send(obj) {
    try {
      if (this.child && this.child.stdin.writable) this.child.stdin.write(JSON.stringify(obj) + '\n');
    } catch (error) {
      this.onLog('kws:write-fail', String((error && error.message) || error));
    }
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.ready = false;
    if (!child) return;
    try { child.stdin.write(JSON.stringify({ type: 'quit' }) + '\n'); } catch { /* 忽略 */ }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 忽略 */ } }, 1500);
    timer.unref?.();
  }
}
