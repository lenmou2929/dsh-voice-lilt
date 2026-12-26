/**
 * lib/host-install.mjs — BreezeTTS2 安装引导、硬件探测、KWS 模型下载与统一体检快照
 *
 * 从 host.mjs 拆出（1.3.22 / 第 4A 批）。
 */
import { createHash } from 'node:crypto';
import { mkdir, stat, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync, statfsSync, statSync, readdirSync, writeFileSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { hasBatchMeta } from './tts.mjs';
import { WakeSpotter, findModelDir, findSherpaDir } from './kws.mjs';

export /**
 * 安装引导的锁定清单（，M1）。
 * 程序锁定 v0.1.3；权重按显存推荐，数字来自官方 docs/models.md。
 * 说明：`sha256` 留空时只记录不校验——等真实下载一次、把哈希填进来再启用强校验。
 */
const TTS_LOCK = {
  version: 'v0.1.3',
  asset: 'breeze-tts-2-v0.1.3-windows-x64-vulkan.zip',
  programUrl: 'https://github.com/HoppouAI/Breeze-TTS-2.cpp/releases/download/v0.1.3/breeze-tts-2-v0.1.3-windows-x64-vulkan.zip',
  programSha256: '',
  weightsBase: 'https://huggingface.co/HoppouAI/Breeze-TTS-2.cpp/resolve/main/',
  weightsMirrorBase: 'https://hf-mirror.com/HoppouAI/Breeze-TTS-2.cpp/resolve/main/',
};
export const TTS_TIERS = {
  f16: { label: 'F16 原版', file: 'breeze-tts-2-f16.gguf', sizeGb: 5.9, vramGb: 7, note: '质量最高、未压缩；显存要 8 GB 以上' },
  q8_0: { label: 'Q8_0', file: 'breeze-tts-2-q8_0.gguf', sizeGb: 3.3, vramGb: 4, note: '几乎听不出与原版的差别，6~8 GB 显存的首选' },
  q6_k: { label: 'Q6_K', file: 'breeze-tts-2-q6_k.gguf', sizeGb: 2.9, vramGb: 3.5, note: '很接近 Q8_0，4~6 GB 显存' },
  q4_k: { label: 'Q4_K', file: 'breeze-tts-2-q4_k.gguf', sizeGb: 2.4, vramGb: 3, note: '明显压缩，长句可能发闷；4 GB 左右或核显用' },
};

/**
 * F8：**唤醒模型的下载清单**。
 *
 * 为什么只下 4 个文件而不是官方那个 31 MB 整包：我们只用 int8 三件 + 词表（`lib/kws.mjs` 的 `findModelDir`
 * 也只认这三件 + `tokens.txt`），**合计 4.82 MB** —— 下整包等于多下 26 MB 用不上的 fp32 权重。
 *
 * 为什么主源是 ModelScope：本机实测 —— `github.com` ECONNRESET（release 直链下不动）、
 * `huggingface.co` 连接超时、`hf-mirror.com` 上没有这个 repo（404）；
 * 只有 `modelscope.cn` 通（200，且支持 Range，能出进度）。镜像可经 `wake.modelBase` 覆盖。
 * 许可 **Apache-2.0**（sherpa-onnx 官方 KWS 模型，作者 pkufool），落到本机就是普通文件，不联网也能用。
 */
export const WAKE_MODEL = {
  dir: 'sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01',
  base: 'https://modelscope.cn/models/pkufool/sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01/resolve/master/',
  license: 'Apache-2.0',
  files: [
    { name: 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx', bytes: 4807159 },
    { name: 'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx', bytes: 181025 },
    { name: 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx', bytes: 65208 },
    { name: 'tokens.txt', bytes: 1627 },
  ],
};
WAKE_MODEL.totalBytes = WAKE_MODEL.files.reduce((sum, one) => sum + one.bytes, 0);

/** 1.3.22：仅允许本地环回 HTTP 地址（供离线测试夹具使用），拒绝任意远程自定义下载 URL。 */
export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.username || u.password) return false;
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  } catch {
    return false;
  }
}

export function createInstallManager(deps) {
  const {
    cfg,
    dataDir,
    getTts,
    breezeTts,
    persist,
    note,
    ensurePresetVoice,
    ensureWakeKeywords,
    getWakeWordSynced,
    setWakeWordSynced,
    moveFileCrossDevice,
    PRESET_VOICES,
    PLUGIN_VERSION,
  } = deps;

  /* ───────────────── 安装引导（· M1） ───────────────── */

  /** 安装任务进度（单例：同一时间只允许一个安装）。 */
  const installJob = {
    state: 'idle', // idle | running | done | error
    phase: '',
    percent: 0,
    received: 0,
    total: 0,
    dir: '',
    tier: '',
    message: '',
    error: '',
    startedAt: 0,
    finishedAt: 0,
  };
  let installing = false;
  let installAbort = null;

  /** 校验安装下载源：只允许 https（或本地测试环回 http），拒绝带凭据 URL。 */
  function validateInstallUrl(rawUrl) {
    let u;
    try {
      u = new URL(String(rawUrl || ''));
    } catch {
      throw new Error(`下载地址不合法：${rawUrl}`);
    }
    if (u.username || u.password) throw new Error('下载地址不允许带用户名/密码');
    if (u.protocol === 'https:') return u;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (u.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) return u;
    throw new Error(`下载地址只允许 https（或本地环回测试），已拒绝：${u.protocol}//${u.host}`);
  }

  /** ready（装了且在跑）/ stopped（装了没启动）/ missing（没装）。 */
  async function installState() {
    if (await breezeTts().healthy()) return { state: 'ready', dir: cfg.installDir || '', script: cfg.startScript || '' };
    const script = String(cfg.startScript || '');
    const scriptExists = script ? existsSync(script) : false;
    return { state: scriptExists ? 'stopped' : 'missing', dir: cfg.installDir || '', script };
  }

  function runExe(file, args, timeout) {
    return new Promise((resolve) => {
      execFile(file, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        resolve(error ? '' : String(stdout || ''));
      });
    });
  }
  const runPwsh = (script, timeout) => runExe('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], timeout || 15000);

  /** 硬件探测：显卡/显存、内存、Vulkan、CPU、各盘剩余空间。 */
  async function probeHardware() {
    const out = { gpu: [], vramGb: 0, ramGb: 0, cpu: '', vulkan: false, disks: [], notes: [] };
    const smi = await runExe('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'], 8000);
    for (const line of smi.split(/\r?\n/)) {
      const [name, mem, driver] = line.split(',').map((x) => String(x || '').trim());
      if (!name) continue;
      const gb = Math.round((Number(mem) / 1024) * 10) / 10;
      out.gpu.push({ name, vramGb: gb, driver });
      out.vramGb = Math.max(out.vramGb, gb || 0);
    }
    if (!out.gpu.length) {
      const json = await runPwsh('Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion | ConvertTo-Json -Compress');
      try {
        const parsed = JSON.parse(json || '[]');
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) {
          if (!item || !item.Name) continue;
          // AdapterRAM 在 32 位字段里会溢出，只当"有没有独显"用，不当显存读数
          out.gpu.push({ name: String(item.Name), vramGb: null, driver: String(item.DriverVersion || '') });
        }
        out.notes.push('读不到精确显存（非 NVIDIA 或无驱动），显存按保守值估算');
      } catch { /* ignore */ }
    }
    const sys = await runPwsh('$c=Get-CimInstance Win32_ComputerSystem; $p=Get-CimInstance Win32_Processor; [pscustomobject]@{ram=[math]::Round($c.TotalPhysicalMemory/1GB,1); cpu=($p.Name)} | ConvertTo-Json -Compress');
    try {
      const info = JSON.parse(sys || '{}');
      out.ramGb = Number(info.ram) || 0;
      out.cpu = String(info.cpu || '').trim();
    } catch { /* ignore */ }
    out.vulkan = existsSync('C:\\Windows\\System32\\vulkan-1.dll');
    const disks = await runPwsh('Get-PSDrive -PSProvider FileSystem | Select-Object Name,Free | ConvertTo-Json -Compress');
    try {
      const parsed = JSON.parse(disks || '[]');
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!item || !item.Name) continue;
        out.disks.push({ drive: `${item.Name}:`, freeGb: Math.round((Number(item.Free) / 1073741824) * 10) / 10 });
      }
    } catch { /* ignore */ }
    return out;
  }

  /** 按显存给推荐档位（规则见开发记录 §4）。 */
  function recommendTiers(vramGb) {
    const v = Number(vramGb) || 0;
    if (v >= 8) return { primary: 'q8_0', alternatives: ['f16', 'q6_k'] };
    if (v >= 6) return { primary: 'q8_0', alternatives: ['q6_k'] };
    if (v >= 4) return { primary: 'q6_k', alternatives: ['q4_k'] };
    if (v > 0) return { primary: 'q4_k', alternatives: ['q6_k'] };
    return { primary: 'q4_k', alternatives: [] };
  }

  /** 1.3.17：安装相关路径安全校验（安装目录 / 本地程序包 / 本地权重）：绝对路径、纯 ASCII、无空格、无批处理元字符。 */
  function validateInstallPathValue(rawPath, label = '路径') {
    const value = String(rawPath || '').trim();
    const problems = [];
    if (!value) problems.push(`没有给${label}`);
    else if (!isAbsolute(value)) problems.push(`${label}必须是绝对路径，例如 D:\\tts`);
    else if (!/^[A-Za-z]:[\\/]/.test(value)) problems.push(`${label}必须是盘符开头的 Windows 路径`);
    else {
      if (/[^\x00-\x7F]/.test(value)) problems.push(`${label}里有中文或其它非 ASCII 字符，.bat 容易出错，请换纯英文路径`);
      if (/\s/.test(value)) problems.push(`${label}里不能含空格，请换无空格路径`);
      if (hasBatchMeta(value)) problems.push(`${label}含批处理元字符（& | ^ % ! " < > 或换行/控制字符），已拒绝`);
    }
    return problems;
  }

  /** 安装目录校验：绝对路径、非中文、无空格、无批处理元字符；父目录能建、空间够。 */
  function validateInstallDir(dir, tierKey) {
    const value = String(dir || '').trim();
    const problems = validateInstallPathValue(value, '安装路径');
    const warnings = [];
    if (problems.length === 0) {
      const spec = TTS_TIERS[tierKey] || null;
      if (spec) {
        try {
          const parent = dirname(value);
          const st = statfsSync(existsSync(parent) ? parent : dirname(parent));
          const freeGb = (Number(st.bavail) * Number(st.bsize)) / 1073741824;
          const needGb = spec.sizeGb + 4;
          if (freeGb < needGb) problems.push(`目标盘只剩 ${Math.round(freeGb * 10) / 10} GB，至少要 ${Math.round(needGb * 10) / 10} GB`);
        } catch { warnings.push('读不到磁盘剩余空间，自己确认一下'); }
      }
    }
    return { ok: problems.length === 0, problems, warnings };
  }

  async function sha256Of(file) {
    const { createReadStream } = await import('node:fs');
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      createReadStream(file)
        .on('data', (chunk) => hash.update(chunk))
        .on('error', reject)
        .on('end', () => resolve(hash.digest('hex')));
    });
  }

  async function downloadTo(url, dest, label, signal) {
    validateInstallUrl(url);
    const timeoutSig = AbortSignal.timeout(600000);
    const combined = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeoutSig])
      : (signal || timeoutSig);
    const res = await fetch(url, { redirect: 'follow', signal: combined });
    if (res.url) validateInstallUrl(res.url);
    if (!res.ok || !res.body) throw new Error(`${label} 下载失败：HTTP ${res.status}`);
    installJob.phase = label;
    installJob.total = Number(res.headers.get('content-length') || 0);
    installJob.received = 0;
    installJob.percent = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        installJob.received += chunk.length;
        if (installJob.total) installJob.percent = Math.min(99, Math.round((installJob.received / installJob.total) * 100));
        cb(null, chunk);
      },
    });
    await mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.part`;
    await rm(tmp, { force: true }).catch(() => {});
    let committed = false;
    try {
      await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(tmp), { signal: combined });
      await moveFileCrossDevice(tmp, dest);
      committed = true;
    } finally {
      if (!committed) await rm(tmp, { force: true }).catch(() => {});
    }
    installJob.percent = 100;
    return { bytes: installJob.received };
  }

  async function downloadWithFallback(urls, dest, label, signal) {
    const list = urls.filter(Boolean);
    let lastErr = null;
    for (let idx = 0; idx < list.length; idx += 1) {
      if (signal && signal.aborted) throw new Error('已取消安装');
      const currentUrl = list[idx];
      try {
        return await downloadTo(currentUrl, dest, label, signal);
      } catch (error) {
        if (signal && signal.aborted) throw new Error('已取消安装');
        lastErr = error;
        if (idx + 1 < list.length) {
          note('install:mirror-fallback', `label=${label} failed=${currentUrl} err=${String((error && error.message) || error)}`);
        }
      }
    }
    throw lastErr || new Error(`${label} 下载失败`);
  }

  function unzipTo(zipFile, target) {
    return new Promise((resolve, reject) => {
      const child = spawn('tar', ['-xf', zipFile, '-C', target], { windowsHide: true });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`解压失败（tar exit=${code}）`))));
    });
  }

  /** 解压后找到真正的 app 目录（zip 里带一层版本号文件夹）。 */
  function findAppDir(root) {
    const candidates = [];
    const walk = (dir, depth) => {
      if (depth > 3) return;
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const full = join(dir, entry.name);
          if (existsSync(join(full, 'breeze-server.exe'))) candidates.push(full);
          walk(full, depth + 1);
        }
      } catch { /* ignore */ }
    };
    walk(root, 0);
    return candidates[0] || '';
  }

  function writeStartScript(installDir, appDir, weightsPath, port) {
    // 1.3.17：写 .bat 前再做一道硬防线，绝不把批处理元字符或换行写进 start-server.bat
    for (const [label, val] of [['installDir', installDir], ['appDir', appDir], ['weightsPath', weightsPath]]) {
      if (hasBatchMeta(val) || /\s/.test(String(val || ''))) {
        throw new Error(`${label} 包含非法字符或空格，拒绝写入 start-server.bat`);
      }
    }
    const safePort = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535 ? Number(port) : 8080;
    const bat = [
      '@echo off',
      `cd /d "${appDir}"`,
      'echo ============================================',
      'echo  Breeze TTS 2 server starting...',
      `echo  Web UI: http://127.0.0.1:${safePort}`,
      'echo  Keep this window open while using it.',
      'echo ============================================',
      `"${join(appDir, 'breeze-server.exe')}" "${weightsPath}" --webui --chunk-max 40`,
      'pause',
      '',
    ].join('\r\n');
    const path = join(installDir, 'start-server.bat');
    writeFileSync(path, bat, 'utf8');
    return path;
  }

  /** 后台执行安装：下载（带镜像回退与 .part）→ 校验 → 解压 → 生成启动脚本 → 写配置 → 启动并入库出厂音色。 */
  async function runInstall(opts) {
    const dir = String(opts.dir || '').trim();
    const tierKey = String(opts.tier || 'q8_0');
    const spec = TTS_TIERS[tierKey];
    const source = String(opts.source || 'auto').toLowerCase();
    installAbort = new AbortController();
    const signal = installAbort.signal;
    try {
      if (!spec) throw new Error(`未知权重档位：${tierKey}`);
      // 1.3.17：严格校验安装目录以及 localProgram / localWeights，防批处理命令注入
      const dirCheck = validateInstallDir(dir, tierKey);
      if (!dirCheck.ok) throw new Error(dirCheck.problems.join('；'));
      if (opts.localProgram) {
        const pErr = validateInstallPathValue(opts.localProgram, '本地程序包路径');
        if (pErr.length) throw new Error(pErr.join('；'));
      }
      if (opts.localWeights) {
        const wErr = validateInstallPathValue(opts.localWeights, '本地权重路径');
        if (wErr.length) throw new Error(wErr.join('；'));
      }
      installJob.state = 'running';
      installJob.phase = '准备目录';
      installJob.error = '';
      installJob.message = '';
      installJob.received = 0;
      installJob.total = 0;
      installJob.percent = 0;
      installJob.dir = dir;
      installJob.tier = tierKey;
      installJob.startedAt = Date.now();
      installJob.finishedAt = 0;
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, '_download');
      await mkdir(tmp, { recursive: true });

      // ① 程序包
      const zipPath = opts.localProgram ? String(opts.localProgram) : join(tmp, TTS_LOCK.asset);
      if (!opts.localProgram) {
        const programUrls = opts.programUrl
          ? [String(opts.programUrl)]
          : [TTS_LOCK.programUrl];
        await downloadWithFallback(programUrls, zipPath, '程序包', signal);
      }
      if (signal.aborted) throw new Error('已取消安装');
      if (TTS_LOCK.programSha256) {
        installJob.phase = '校验程序包';
        const got = await sha256Of(zipPath);
        if (got !== TTS_LOCK.programSha256) throw new Error(`程序包校验失败（sha256=${got.slice(0, 12)}…）`);
      }
      installJob.phase = '解压程序包';
      await mkdir(join(dir, 'app'), { recursive: true });
      await unzipTo(zipPath, join(dir, 'app'));
      if (signal.aborted) throw new Error('已取消安装');

      // ② 权重（默认国内镜像优先，失败自动回退官方源）
      const modelsDir = join(dir, 'models');
      await mkdir(modelsDir, { recursive: true });
      const weightsPath = opts.localWeights ? String(opts.localWeights) : join(modelsDir, spec.file);
      if (!opts.localWeights) {
        const officialUrl = `${TTS_LOCK.weightsBase}${spec.file}`;
        const mirrorUrl = `${TTS_LOCK.weightsMirrorBase}${spec.file}`;
        let weightUrls;
        if (opts.weightsUrl) {
          weightUrls = [String(opts.weightsUrl)];
        } else if (Array.isArray(opts.weightsUrls) && opts.weightsUrls.length) {
          weightUrls = opts.weightsUrls.map(String);
        } else if (source === 'official') {
          weightUrls = [officialUrl, mirrorUrl];
        } else {
          weightUrls = [mirrorUrl, officialUrl];
        }
        await downloadWithFallback(weightUrls, weightsPath, `权重 ${spec.label}`, signal);
      }
      if (signal.aborted) throw new Error('已取消安装');

      // ③ 启动脚本
      installJob.phase = '生成启动脚本';
      const appDir = findAppDir(join(dir, 'app')) || join(dir, 'app');
      if (!existsSync(join(appDir, 'breeze-server.exe'))) throw new Error('解压后没找到 breeze-server.exe');
      const batPath = writeStartScript(dir, appDir, weightsPath, 8080);

      // ④ 写配置
      installJob.phase = '写入配置';
      cfg.installDir = dir;
      cfg.installWeights = spec.file;
      cfg.startScript = batPath;
      await persist();

      let finalMsg = `已装到 ${dir}（${spec.label}）`;
      // ⑤ 1.3.20：装完先启动引擎等就绪，再入库出厂音色（修掉原时序反了导致必失败的暗坑）
      if (opts.autoStart !== false) {
        installJob.phase = '启动引擎并验收';
        const up = await breezeTts().ensureServer(Number(opts.startWaitMs) || Number(cfg.startWaitMs) || 90000);
        if (up && installJob.voicePreset) {
          try {
            installJob.phase = '装出厂音色';
            const got = await ensurePresetVoice(installJob.voicePreset);
            cfg.voice = got.voice;
            cfg.voicePreset = got.preset;
            await persist();
            finalMsg = `已装到 ${dir}（${spec.label}）· 默认音色 ${got.label}`;
            note('install:preset', `preset=${got.preset} imported=${got.imported}`);
          } catch (error) {
            note('install:preset-error', String((error && error.message) || error));
            finalMsg = `已装到 ${dir}（${spec.label}），出厂音色稍后自动补齐`;
          }
        } else if (!up) {
          finalMsg = `文件已装到 ${dir}（${spec.label}），但自动启动超时，请点「启动引擎」或检查 Vulkan 驱动`;
        }
      }

      installJob.state = 'done';
      installJob.phase = '安装完成';
      installJob.percent = 100;
      installJob.message = finalMsg;
      installJob.finishedAt = Date.now();
      note('install:done', `dir=${dir} tier=${tierKey} bat=${batPath}`);
    } catch (error) {
      const aborted = Boolean(signal && signal.aborted);
      installJob.state = aborted ? 'idle' : 'error';
      installJob.error = aborted ? '已取消安装' : String((error && error.message) || error);
      installJob.phase = aborted ? '已取消' : '失败';
      installJob.finishedAt = Date.now();
      note(aborted ? 'install:cancel' : 'install:error', installJob.error);
    } finally {
      installing = false;
      installAbort = null;
    }
  }

  /**
   * 找 `sherpa-onnx-node` 的目录（KWS worker 要用它）。
   *
   * 它不是本项目的依赖，是 **DSH 自己带进来的**（SenseVoice provider 依赖 `sherpa-onnx-node@1.13.8`），
   * 所以只能按"DSH 装在哪"去猜。候选顺序：环境变量 → Electron 的 `resourcesPath` → 可执行文件同级
   * → 工作目录。全都不中就返回空串，让 worker 再自己找一遍（它会用 DSH_APP_ROOT / require.resolve）。
   */
  function resolveSherpaModuleDir() {
    const candidates = [];
    if (process.env.DSH_APP_ROOT) candidates.push(join(process.env.DSH_APP_ROOT, 'node_modules', 'sherpa-onnx-node'));
    try {
      if (process.resourcesPath) candidates.push(join(process.resourcesPath, 'app', 'node_modules', 'sherpa-onnx-node'));
    } catch { /* 不是 Electron 就没有 */ }
    try { candidates.push(join(dirname(process.execPath), 'resources', 'app', 'node_modules', 'sherpa-onnx-node')); } catch { /* 忽略 */ }
    try { candidates.push(join(process.cwd(), 'node_modules', 'sherpa-onnx-node')); } catch { /* 忽略 */ }
    for (const one of candidates) {
      try { if (existsSync(join(one, 'package.json'))) return one; } catch { /* 忽略 */ }
    }
    return '';
  }

  /**
   * F8（1.3.13）：**唤醒词检测**的宿主侧句柄。
   *
   * 它自己不加载任何 native 代码 —— 只拉起 `lib/kws-worker.mjs` 子进程（sherpa-onnx 的原生 addon 活在那边，
   * 崩了不会拖垮 DSH；见 `lib/kws.mjs` 的说明）。`kwsDir` / `modelDir` 每次用之前按 `cfg.wake` 现算，
   * 这样用户在面板里改目录也能立刻生效，不用重启。
   */
  const wakeSpotter = new WakeSpotter({
    workerPath: join(dirname(fileURLToPath(import.meta.url)), 'kws-worker.mjs'),
    moduleDir: resolveSherpaModuleDir(),
    threshold: 0.25,
    onLog: (kind, text) => note(kind, text),
  });

  /** 唤醒词的落地路径：`<dataDir>/kws`（或用户在 `wake.kwsDir` 指定的目录）+ 里面的模型目录。 */
  function wakePaths() {
    const root = (cfg.wake && cfg.wake.kwsDir) ? String(cfg.wake.kwsDir) : join(dataDir(), 'kws');
    return { root, modelDir: findModelDir(root) };
  }

  /**
   * F8（1.3.14）：`/wake/status` 与 `/state.wakeStatus` 共用的**唯一**快照。
   *
   * 为什么要收成一处：1.3.13 的 `/state` 只交了 `wakeSpotter.status()`，
   * 里面**没有 `installed`**；而客户端"能不能开麦"的守卫读的正是 `wakeStatus.installed === false`。
   * 于是把模型目录挪走后：`GET /wake/status` 老实回 `installed:false`，`/state` 却什么都不说
   * → 守卫永不成立 → **麦克风照开、dock 小点照绿**，面板只能退到 `error` 那一句。
   * 同一个事实有两个出口，就必须只有一个算法（同 `06` 坑 55 / 63）。
   */
  function wakeSnapshot() {
    const { root, modelDir } = wakePaths();
    wakeSpotter.kwsDir = root;
    wakeSpotter.modelDir = modelDir || '';
    return {
      ok: true,
      enabled: Boolean(cfg.wake.enabled),
      word: cfg.wake.word,
      mode: cfg.wake.mode,
      submit: Boolean(cfg.wake.submit),
      windowMs: Number(cfg.wake.windowMs) || 8000,
      kwsDir: root,
      modelDir: modelDir || '',
      // 判据只认"真找到带 tokens.txt 的模型目录"，不认"目录还在"（见 lib/kws.mjs 的 findModelDir）
      installed: Boolean(modelDir),
      model: wakeModelStatus(),
      ...wakeSpotter.status(),
    };
  }

  /** 1.3.20：统一组件体检快照（面板「安装」页与工具 `tts_setup_status` 共用同一份真相）。 */
  async function setupSnapshot() {
    const usingCloud = getTts().engine.kind !== 'breeze';
    const inst = await installState();
    let activeReady = false;
    try {
      activeReady = usingCloud ? await getTts().healthy() : (inst.state === 'ready');
    } catch { activeReady = false; }
    const ws = wakeSnapshot();
    const sherpaDir = findSherpaDir(wakeSpotter.moduleDir) || '';
    const wakeEnabled = Boolean(cfg.wake && cfg.wake.enabled);
    const modelInstalled = Boolean(ws.model && ws.model.installed);
    const sherpaFound = Boolean(sherpaDir);
    const missingItems = [];
    if (!usingCloud && inst.state === 'missing') missingItems.push('tts-missing');
    else if (!usingCloud && inst.state === 'stopped') missingItems.push('tts-stopped');
    else if (usingCloud && !activeReady) missingItems.push('tts-cloud-offline');
    if (wakeEnabled) {
      if (!modelInstalled) missingItems.push('wake-model');
      if (!sherpaFound) missingItems.push('wake-runtime');
    }
    return {
      ok: true,
      version: PLUGIN_VERSION,
      tts: {
        activeEngineId: getTts().engine.id,
        activeEngineKind: getTts().engine.kind,
        activeEngineLabel: getTts().engine.label || getTts().engine.id,
        usingCloud,
        localState: inst.state,
        localDir: inst.dir || '',
        localScript: inst.script || '',
        ready: activeReady,
        installed: usingCloud ? true : inst.state !== 'missing',
        voice: cfg.voice || '',
        voicePreset: cfg.voicePreset || '',
        installJob: { ...installJob },
        tiers: TTS_TIERS,
      },
      wake: {
        enabled: wakeEnabled,
        word: cfg.wake.word,
        modelInstalled,
        modelBytes: WAKE_MODEL.totalBytes,
        modelMissing: (ws.model && ws.model.missing) || [],
        modelJob: (ws.model && ws.model.job) || { ...wakeJob },
        sherpaFound,
        sherpaDir,
        workerReady: Boolean(ws.ready),
        workerError: String(ws.error || ''),
        hostReady: Boolean(modelInstalled && sherpaFound),
      },
      missingItems,
      missingCount: missingItems.length,
      allReady: missingItems.length === 0,
    };
  }

  /** F8（1.3.15）：唤醒模型下载任务的**唯一**进度对象（面板轮询 `/wake/status` 看它）。 */
  const wakeJob = { state: 'idle', phase: '', dir: '', base: '', total: WAKE_MODEL.totalBytes, received: 0, percent: 0, file: '', fileAt: 0, message: '', verified: false, verifyError: '', startedAt: 0, finishedAt: 0 };

  /**
   * F8（1.3.15）：**唤醒模型的安装状态**（工具 + 面板共用；只读、不下载）。
   *
   * `installed` 与 `wakePaths().modelDir` 是两件事：后者是"能不能听"，前者是"这家装齐了没"。
   * 判据只认**每个文件的字节数**（官方文件大小是固定的，比"文件存在"硬得多）。
   */
  /** 唤醒模型单文件字节区间校验（与上游 int8 权重轻微波动兼容，且状态检测与下载共用同一口径）。 */
  function isValidWakeFileSize(one, size) {
    if (!Number.isFinite(size) || size < 1024) return false;
    const minBytes = Math.floor(one.bytes * 0.9);
    const maxBytes = Math.ceil(one.bytes * 1.15);
    return size >= minBytes && size <= maxBytes;
  }

  /** 校验唤醒模型下载源：只允许 `https:` 或本地测试环回地址，拒绝带凭据的 URL。 */
  function validateWakeBaseUrl(rawUrl) {
    let u;
    try {
      u = new URL(String(rawUrl || ''));
    } catch {
      throw new Error(`唤醒模型下载源不是合法 URL：${rawUrl}`);
    }
    if (u.username || u.password) throw new Error('唤醒模型下载源不允许带用户名/密码');
    if (u.protocol === 'https:') return u;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (u.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) return u;
    throw new Error(`唤醒模型下载源只允许 https（或本地 127.0.0.1 测试），已拒绝：${u.protocol}//${u.host}`);
  }

  function wakeModelStatus() {
    const { root } = wakePaths();
    const dir = join(root, WAKE_MODEL.dir);
    const missing = WAKE_MODEL.files.filter((one) => {
      try {
        const size = statSync(join(dir, one.name)).size;
        return !isValidWakeFileSize(one, size);
      } catch { return true; }
    }).map((one) => one.name);
    return {
      dir,
      installed: missing.length === 0,
      missing,
      total: WAKE_MODEL.files.length,
      bytes: WAKE_MODEL.totalBytes,
      license: WAKE_MODEL.license,
      base: String((cfg.wake && cfg.wake.modelBase) || WAKE_MODEL.base),
      job: { ...wakeJob },
    };
  }

  /** 下载一个文件（**不复用 `downloadTo`**：那个的进度是按单个文件算的，多文件会算错总数）。 */
  async function downloadWakeFile(url, dest, onBytes, timeoutMs = 120000) {
    validateWakeBaseUrl(url);
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    if (res.url) validateWakeBaseUrl(res.url);
    if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);
    const counter = new Transform({
      transform(chunk, _enc, cb) { onBytes(chunk.length); cb(null, chunk); },
    });
    await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(dest));
  }

  let wakeInstallPromise = null;
  /**
   * 后台下载唤醒模型：逐文件写 `.part` → 校验字节区间 → 改名 → 下一条。
   * 已存在且字节合法的**跳过**；并发调用直接返回当前进度；失败在 finally 清理 `.part`。
   */
  async function runWakeInstall(opts) {
    if (wakeInstallPromise || wakeJob.state === 'running') return { ...wakeJob };
    const run = (async () => {
      const { root } = wakePaths();
      const dir = join(root, WAKE_MODEL.dir);
      const rawBase = String((opts && opts.baseUrl) || (cfg.wake && cfg.wake.modelBase) || WAKE_MODEL.base).replace(/\/?$/, '/');
      const startedAt = Date.now();
      wakeJob.state = 'running';
      wakeJob.phase = '准备目录';
      wakeJob.dir = dir;
      wakeJob.base = rawBase;
      wakeJob.total = WAKE_MODEL.totalBytes;
      wakeJob.received = 0;
      wakeJob.percent = 0;
      wakeJob.file = '';
      wakeJob.message = '';
      wakeJob.startedAt = startedAt;
      wakeJob.finishedAt = 0;
      note('wake:model-start', `dir=${dir} base=${rawBase}`);
      try {
        const checkedBase = validateWakeBaseUrl(rawBase).href.replace(/\/?$/, '/');
        await mkdir(dir, { recursive: true });
        for (const one of WAKE_MODEL.files) {
          const dest = join(dir, one.name);
          let have = -1;
          try { have = statSync(dest).size; } catch { have = -1; }
          if (isValidWakeFileSize(one, have)) { wakeJob.received += one.bytes; continue; }
          wakeJob.phase = `下载 ${one.name}`;
          wakeJob.file = one.name;
          wakeJob.fileAt = wakeJob.received;
          const tmp = `${dest}.part`;
          await rm(tmp, { force: true });
          let committed = false;
          try {
            let inFile = 0;
            await downloadWakeFile(`${checkedBase}${one.name}`, tmp, (n) => {
              inFile += n;
              wakeJob.received = wakeJob.fileAt + inFile;
              wakeJob.percent = Math.min(99, Math.round((wakeJob.received / wakeJob.total) * 100));
            });
            const got = statSync(tmp).size;
            if (!isValidWakeFileSize(one, got)) {
              throw new Error(`${one.name} 字节数不在合法区间（${got}，期望约 ${one.bytes}）`);
            }
            await rename(tmp, dest);
            committed = true;
          } finally {
            if (!committed) await rm(tmp, { force: true }).catch(() => {});
          }
          wakeJob.received = Math.max(wakeJob.received, 0);
        }
        wakeJob.received = wakeJob.total;
        wakeJob.percent = 100;
        wakeJob.file = '';
        wakeJob.phase = '自动校验唤醒进程';
        wakeJob.verified = false;
        wakeJob.verifyError = '';
        note('wake:model-done', `dir=${dir} ms=${Date.now() - startedAt}`);
        // 1.3.20：下完立即对齐关键词并 ping 验通，原地生效无需重启或刷新
        try {
          wakeSpotter.stop();
          setWakeWordSynced(false);
          ensureWakeKeywords();
          const pong = await wakeSpotter.ping(5000);
          wakeJob.verified = Boolean(pong && pong.ok);
          wakeJob.message = `唤醒模型已装好并自检通过（${(WAKE_MODEL.totalBytes / 1048576).toFixed(2)} MB，立即可用）`;
          note('wake:model-verified', `keywords=${(pong && pong.keywords || []).join(',')}`);
        } catch (verifyErr) {
          const vmsg = String((verifyErr && verifyErr.message) || verifyErr);
          wakeJob.verified = false;
          wakeJob.verifyError = vmsg;
          wakeJob.message = `模型已下载（${(WAKE_MODEL.totalBytes / 1048576).toFixed(2)} MB），但运行时未就绪：${vmsg}`;
          note('wake:model-verify-fail', vmsg);
        }
        wakeJob.state = 'done';
        wakeJob.phase = '完成';
        wakeJob.finishedAt = Date.now();
      } catch (error) {
        wakeJob.state = 'error';
        wakeJob.phase = '失败';
        wakeJob.message = String((error && error.message) || error);
        wakeJob.finishedAt = Date.now();
        note('wake:model-fail', wakeJob.message);
      }
      return { ...wakeJob };
    })();
    wakeInstallPromise = run.finally(() => { wakeInstallPromise = null; });
    return run;
  }

  function getInstallJob() { return installJob; }
  function isInstalling() { return installing; }
  function setInstalling(v) { installing = Boolean(v); }
  function cancelInstall() {
    const had = Boolean(installAbort);
    if (installAbort) {
      try { installAbort.abort(); } catch { /* ignore */ }
    }
    return had;
  }

  return {
    wakeSpotter,
    wakeJob,
    installJob,
    getInstallJob,
    isInstalling,
    setInstalling,
    cancelInstall,
    validateInstallUrl,
    installState,
    runExe,
    probeHardware,
    recommendTiers,
    validateInstallPathValue,
    validateInstallDir,
    sha256Of,
    downloadTo,
    downloadWithFallback,
    unzipTo,
    findAppDir,
    writeStartScript,
    runInstall,
    resolveSherpaModuleDir,
    wakePaths,
    wakeSnapshot,
    setupSnapshot,
    isValidWakeFileSize,
    validateWakeBaseUrl,
    wakeModelStatus,
    downloadWakeFile,
    runWakeInstall,
  };
}
