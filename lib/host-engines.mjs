/**
 * lib/host-engines.mjs — 引擎 provider 归一化、凭据读写、音色清单/池子与诊断报告
 *
 * 从 host.mjs 拆出（1.3.22 / 第 4A 批）：
 *  - 统一 normalizeProvider() 供 restore() 与 POST /engine 共用（彻底终结坑 62）；
 *  - diagReport() 改用 readTailLines() 只读尾部 128 KB 切片，避免大日志整文件同步读两遍。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { openSync, fstatSync, readSync, closeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTts, ENGINE_KINDS, GEN_MODES, pickCallStyle, voiceCatalogue, pickEngineVoice, normalizeCatalogue, mergeCatalogue, catalogueGroups } from './tts.mjs';

export const VOICE_POOLS = new Set(['all', 'mine', 'system']);

/** P3（1.3.22）：只读文件尾部最多 maxBytes（默认 128 KB）并切出末尾 maxLines 条非空行。 */
export function readTailLines(file, maxLines = 40, maxBytes = 131072) {
  let fd = -1;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (!size) return [];
    const readLen = Math.min(size, Math.max(4096, Number(maxBytes) || 131072));
    const offset = Math.max(0, size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    const got = readSync(fd, buf, 0, readLen, offset);
    let text = buf.subarray(0, got).toString('utf8');
    // 若从文件中间截断，丢弃第一条不完整残行
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl >= 0) text = text.slice(firstNl + 1);
    }
    return text.split(/\r?\n/).filter((one) => one.trim()).slice(-Math.max(1, maxLines));
  } catch {
    return [];
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function createEngineManager(deps) {
  const {
    cfg,
    ctx,
    dataDir,
    cacheDir,
    getTts,
    setTts,
    persist,
    note,
    activeSceneId,
    effectiveMaxChars,
    getPendingLinesCount,
    ledger,
    getLastVoiceFailure,
    PLUGIN_VERSION,
    hostEntryName,
  } = deps;

  /* ───────── （A2）：引擎 = 本机 BreezeTTS2 或任意 OpenAI 兼容云端 ───────── */

  /**
   * 云端 provider 的 key 落点（凭据库不可用时的兜底）。
   *
   * 文件名也走同一套 slug——`id` 来自用户输入，
   * 含 `/` 或 `..` 时直接拼进路径能逃出 `keys/` 目录。旧文件名仍在读时兜一次。
   */
  function keyFileFor(id) {
    return join(dataDir(), 'keys', `${credIdFor(id)}.txt`);
  }

  /** 旧版文件名（`keys/<原始 id>.txt`）。**只用于读兼容**，新写入一律走 `keyFileFor`。 */
  function legacyKeyFileFor(id) {
    const base = String(id ?? '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '_');
    return join(dataDir(), 'keys', `${base || 'default'}.txt`);
  }

  /* ───────── （A3）：key 进 DSH 凭据库 + 音色清单/指北 ───────── */

  /**
   * 凭据库的键空间是**严格**的 `<scope>/<id>`：正好两段，每段
   * `^[a-z][a-z0-9-]*$`（`@deepseek-ai/dsh-credentials` 的 `parseCredentialKey`）。
   * scope 用本插件注册名 `voice-breeze`；id 由 provider id 规范化成 `engine-<slug>`。
   *
   *  一开始写成 `voice-breeze/engine/<id>`（三段），`modifyRecord()` 不校验键名，
   * 落盘成功；下次启动 `parseRecords()` 读到这个键直接抛 TypeError，整个
   * `credentials-local` 服务激活失败，所有依赖它的插件全部卡住，DSH 起不来。
   * 所以这里**不能**把用户可编辑的 provider id 原样拼进键：必须 slug 化，并在
   * 拼接后再验一遍；不合法就返回 null，退回 `keys/<id>.txt`，绝不写坏键。
   */
  const CRED_SCOPE = 'voice-breeze';
  /** 与 dsh-credentials 的 KEY_SEGMENT_PATTERN 同规则：两段，各段小写字母开头。 */
  const CRED_KEY_PATTERN = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;

  /** provider id → 合法且稳定的 id 段。改过名的 id 带 6 位哈希，避免 a.b / a-b 撞键。 */
  function credIdFor(id) {
    const raw = String(id ?? '').trim().toLowerCase();
    let slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) slug = 'default';
    if (!/^[a-z]/.test(slug)) slug = `p-${slug}`;
    if (slug !== raw) slug = `${slug}-${createHash('sha1').update(raw).digest('hex').slice(0, 6)}`;
    return `engine-${slug}`;
  }

  /** 合法键；不合法返回 null（调用方必须处理 null）。 */    function credKeyFor(id) {
    const key = `${CRED_SCOPE}/${credIdFor(id)}`;
    if (!CRED_KEY_PATTERN.test(key)) {
      note('engine:key-invalid', `${id} → ${key} 不是 <scope>/<id>，改用 keys/${id}.txt`);
      return null;
    }
    return key;
  }

  /**
   * 凭据键自检。事故 `logs/132` 的教训 —— 凭据库**写入时不校验键名**，
   * 一个坏键要等到下次启动才炸，而且会把整个 DSH 起不来。
   * 所以每次启动都跑一遍：拿一批最脏的 provider id 走 `credKeyFor()`，全部必须合法。
   */
  function credentialKeySelfTest() {
    const probes = ['sf', 'SF', 'my.engine', 'a_b', '../evil', '', '1abc', '  sf  '];
    const bad = [];
    for (const id of probes) {
      const key = credKeyFor(id);
      if (!key || !CRED_KEY_PATTERN.test(key)) bad.push(`${JSON.stringify(id)}→${key}`);
    }
    note('engine:cred-selftest', bad.length ? `FAIL ${bad.join(' ')}` : `ok ${probes.length} 个 id 全部合法`);
  }

  /** `credentials` 是**可选**服务：拿不到就返回 null，绝不让一次 get 把整条播报链拖垮。 */
  function credentialsService() {
    try {
      return (typeof ctx.get === 'function' ? ctx.get('credentials') : null) || null;
    } catch {
      return null;
    }
  }

  /** 读 key：凭据库优先，其次旧的 `keys/<id>.txt`（老安装迁移用）。 */
  async function readEngineKey(id) {
    const creds = credentialsService();
    const credKey = credKeyFor(id);
    if (creds && credKey) {
      try {
        const record = await creds.readRecord(credKey);
        if (record && record.kind === 'api-key' && typeof record.key === 'string' && record.key.trim()) {
          return record.key.trim();
        }
      } catch (error) {
        note('engine:key-read-fail', `${id} ${(error && error.message) || error}`);
      }
    }
    // 文件兜底：新文件名优先，读不到再试旧版（`<原始 id>.txt`）——老安装不用手动搬文件
    for (const file of [keyFileFor(id), legacyKeyFileFor(id)]) {
      try {
        const value = String(await readFile(file, 'utf8')).trim();
        if (value) return value;
      } catch { /* 换下一个 */ }
    }
    return '';
  }

  /**
   * 写 key：进凭据库，**不写 `state.json`**；
   * 凭据库不可用才落到 `keys/<id>.txt`，并在日志里留痕。写成功后删掉旧的明文文件。
   */
  async function writeEngineKey(id, value) {
    const key = String(value || '').trim();
    if (!key) return false;
    const creds = credentialsService();
    const credKey = credKeyFor(id);
    if (creds && credKey) {
      try {
        await creds.modifyRecord(credKey, async () => ({ kind: 'api-key', key }));
        await rm(keyFileFor(id), { force: true }).catch(() => {});
        await rm(legacyKeyFileFor(id), { force: true }).catch(() => {});
        return true;
      } catch (error) {
        note('engine:key-write-fail', `${id} ${(error && error.message) || error}`);
      }
    }
    try {
      await mkdir(join(dataDir(), 'keys'), { recursive: true });
      await writeFile(keyFileFor(id), key, 'utf8');
      if (legacyKeyFileFor(id) !== keyFileFor(id)) {
        await rm(legacyKeyFileFor(id), { force: true }).catch(() => {});
      }
      note('engine:key-file', `${id} 凭据库不可用，暂存 keys/${id}.txt`);
      return true;
    } catch (error) {
      note('engine:key-write-fail', `${id} ${(error && error.message) || error}`);
      return false;
    }
  }

  async function deleteEngineKey(id) {
    const creds = credentialsService();
    const credKey = credKeyFor(id);
    if (creds && credKey) await creds.deleteRecord(credKey).catch(() => {});
    await rm(keyFileFor(id), { force: true }).catch(() => {});
    await rm(legacyKeyFileFor(id), { force: true }).catch(() => {});
  }

  async function engineKeyPresent(id) {
    if (await readEngineKey(id)) return true;
    return existsSync(keyFileFor(id));
  }

  /**
   * 厂商识别 + 音色指北（`15` §4.9）。认不出就走通用兜底；
   * 文案必须回答三件事：**现在用谁 / 为什么藏了音色 / 想换音色怎么办**。
   */
  const VENDOR_NOTES = {
    openai: {
      vendor: 'openai',
      presets: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer', 'verse'],
      how: 'OpenAI 官方没有「列出音色」的接口，可用名就是上面这一串；在音色框里改成其中一个，点试听确认即可。',
    },
    siliconflow: {
      vendor: 'siliconflow',
      // 官方文档 §2.1 的 8 个系统预置音色（男 alex/benjamin/charles/david，女 anna/bella/claire/diana）。
      // 它家的 `voice` 要带模型前缀，形如 `FunAudioLLM/CosyVoice2-0.5B:alex`，前缀在 voiceProfile() 里拼。
      presets: ['alex', 'benjamin', 'charles', 'david', 'anna', 'bella', 'claire', 'diana'],
      voicePrefix: true,
      how: '硅基流动的 voice 要写成「模型名:音色名」，例如 FunAudioLLM/CosyVoice2-0.5B:alex；官方有 8 个系统音色，也能用 /v1/uploads/audio/voice 上传参考音频建自己的音色，拿到的 uri 直接当 voice 填。',
    },
    groq: { vendor: 'groq', presets: [], how: 'Groq 的音色随所选 TTS 模型而定，换 model 或 voice 后点试听确认。' },
    minimax: {
      vendor: 'minimax',
      // 官方文档给的系统音色示例（`voice_setting.voice_id`）；完整清单走 Get Voice 接口或控制台。
      presets: [
        'Chinese (Mandarin)_Lyrical_Voice',
        'Chinese (Mandarin)_HK_Flight_Attendant',
        'English_Graceful_Lady',
        'English_radiant_girl',
      ],
      how: 'MiniMax 的音色叫 voice_id，必须填（不填直接 400）。先用上面这几个系统音色试，完整清单在控制台或 Get Voice 接口里；自己克隆的音色也会给一个 voice_id，填进来即可。',
    },
    elevenlabs: { vendor: 'elevenlabs', presets: [], how: 'ElevenLabs 有 `GET /voices`，专用适配会直接列出来（A4）；眼下先把 voice_id 手填进来。' },
    volc: { vendor: 'volc', presets: [], how: '火山/豆包的音色是 `voice_type` 且要 appid/cluster，不是纯 OpenAI 兼容端点，需专用适配（A4）。' },
    generic: {
      vendor: 'generic',
      presets: [],
      how: '去该服务商的文档找 `voice` 参数的可选值填进来，点试听验证（能出声就是对的）；若它支持上传参考音频做音色克隆，先在那边建好音色再填名字/ID；有些引擎自带默认音色，留空也能出声。',
    },
  };

  /**
   * （A4b）：**识别厂商专用的 kind**。
   *
   * 起因：面板表单原先写死 `kind:'openai-compat'`，于是 MiniMax 被存成兼容端点，
   * 请求打到 `/v1/audio/speech` 拿 404。
   * 现在两层兜：客户端按域名猜 + 宿主在这里再纠正一次（老数据、手改 state.json 都能自愈）。
   */
  function coerceKind(kind, baseUrl) {
    const wanted = ENGINE_KINDS.includes(kind) && kind !== 'breeze' ? kind : '';
    if (wanted === 'minimax') return 'minimax';
    let host = '';
    try {
      host = new URL(String(baseUrl || '')).hostname.toLowerCase();
    } catch { /* 地址不合法就只看 kind */ }
    if (host.includes('minimax') || host.includes('minimaxi')) return 'minimax';
    return wanted || 'openai-compat';
  }

  /**
   * P2：把面板/不信任来源递来的 `style` 洗成能用的一小块。
   *
   * 只留白名单字段、数值夹到合法区间、空字段直接不写 —— 因为这一段会被原样交给
   * `lib/tts.mjs` 塞进请求体，脏值最容易的表现是"整条合成 400"或"音色被悄悄改掉"。
   * **这里不做"这家支不支持"的判断**：那是 `engineCaps()` / `sanitizeForEngine()` 的活。
   */
  function coerceStyle(raw) {
    // G0（0.96.0）：白名单/夹值这件事收进 `lib/tts.mjs` 的 `pickCallStyle()` ——
    // 面板上的全局风格与 `speak` 的一次性参数必须用同一套规则，否则"同样是 speed"两处会夹到不同的区间。
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = pickCallStyle(src);
    // （P4a）：多音色混音。官方限制「最多 4 个、权重 1~100」——这里就按这个洗。
    // 少于 2 条不写（一条不叫混音，留空让 voice_id 走正常路径）。
    if (Array.isArray(src.timbreWeights)) {
      const mixes = src.timbreWeights
        .map((one) => ({
          voice_id: String(one && one.voice_id ? one.voice_id : '').trim(),
          weight: Math.min(100, Math.max(1, Math.round(Number(one && one.weight) || 0))),
        }))
        .filter((one) => one.voice_id && one.weight > 0)
        .slice(0, 4);
      if (mixes.length >= 2) out.timbreWeights = mixes;
    }
    // P4a：两个可选项也走白名单（不洗的话面板传过来会被静默丢掉）
    if (src.outputMode === 'url') out.outputMode = 'url';
    if (src.subtitles === true) out.subtitles = true;
    return out;
  }

  function vendorOf(baseUrl) {
    let host = '';
    try {
      host = new URL(String(baseUrl || '')).hostname.toLowerCase();
    } catch {
      return VENDOR_NOTES.generic;
    }
    if (host === 'api.openai.com') return VENDOR_NOTES.openai;
    if (host.includes('siliconflow')) return VENDOR_NOTES.siliconflow;
    if (host.includes('groq')) return VENDOR_NOTES.groq;
    if (host.includes('minimax') || host.includes('minimaxi')) return VENDOR_NOTES.minimax;
    if (host.includes('elevenlabs')) return VENDOR_NOTES.elevenlabs;
    if (host.includes('bytedance') || host.includes('volces')) return VENDOR_NOTES.volc;
    return VENDOR_NOTES.generic;
  }

  /** 一个 provider 的音色现状：能不能列清单 / 清单是什么 / 该怎么跟用户说。 */
  function voiceProfile(provider) {
    const info = vendorOf(provider.baseUrl);
    const model = String(provider.model || 'tts-1').trim();
    // 有的家（硅基流动）voice 必须带模型前缀，这里统一拼好，用户看到的就是能直接用的名字
    const presets = (Array.isArray(info.presets) ? info.presets : [])
      .map((name) => (info.voicePrefix ? `${model}:${name}` : name));
    const known = Array.isArray(provider.knownVoices) ? provider.knownVoices : [];
    // 1.2.1：把"拉取清单"存下的整份目录也并进来 —— 生成页的音色下拉读的就是 `items`。
    // 1.3.9（B2）：清单现在可能是 `{id, group, desc}` 记录（旧数据是字符串）；先归一化，再取 id
    const catalogue = normalizeCatalogue(provider.voiceCatalogue);
    const items = voiceCatalogue(known, catalogue, presets);
    const mode = items.length ? 'list' : 'manual';
    const label = provider.label || provider.id || '云端引擎';
    return {
      voiceMode: mode,
      vendor: info.vendor,
      presetVoices: presets,
      knownVoices: known,
      items,
      guidance: mode === 'list'
        ? ''
        : `当前用的是「${label}」（${info.vendor}）。这个端点没有提供音色清单，所以音色选项被隐藏了。想换音色：${info.how}`,
    };
  }

  /** 当前引擎的音色现状（`breeze` 的音色来自它自己的声音库，永远算"能列"）。 */
  function activeVoiceProfile() {
    const live = getTts();
    const rec = live ? live.engine : activeRecord();
    if (rec.kind === 'breeze') return { voiceMode: 'list', vendor: 'breeze', presetVoices: [], knownVoices: [], items: [], guidance: '' };
    const found = engineConfig().providers.find((one) => one && String(one.id) === rec.id) || {};
    return voiceProfile({ ...found, id: rec.id, baseUrl: rec.baseUrl, label: rec.label });
  }

  /**
   * 1.3.9（B2）：**「我的 / 系统」两个 id 列表的唯一来源**。
   *
   * 优先从记录里的 `group` 派生；记录还没分组（1.3.8 及以前的数据）时才退回 `voiceGroups`。
   * 这样"分组"只有一个写入口（记录），读的地方随便派生 —— 不会再出现 `195` 那种
   * "POST /engine 忘了保 groups 就丢分组"的缝。
   */
  function groupsOfProvider(provider) {
    const derived = catalogueGroups(normalizeCatalogue(provider && provider.voiceCatalogue));
    if (derived.system.length || derived.mine.length) return derived;
    const legacy = provider && provider.voiceGroups && typeof provider.voiceGroups === 'object' ? provider.voiceGroups : {};
    return {
      system: Array.isArray(legacy.system) ? legacy.system.slice(0, 400) : [],
      mine: Array.isArray(legacy.mine) ? legacy.mine.slice(0, 400) : [],
    };
  }

  /**
   * 1.3.9（B2）：**读盘时的迁移** —— 老数据三种形状统一成 `{id, group, desc}`：
   * ① 纯字符串数组（1.3.8 及以前，没有 group/desc）；
   * ② 记录已经带 group，但只有旧 `voiceGroups` 知道归属；
   * ③ 已经是完整记录（原样保留）。
   * 只做"补空"，**不覆盖**已经写好的分组 —— 迁移必须可重复执行（每次启动都会跑）。
   */
  function migrateCatalogue(provider) {
    const entries = normalizeCatalogue(provider && provider.voiceCatalogue);
    const legacy = provider && provider.voiceGroups && typeof provider.voiceGroups === 'object' ? provider.voiceGroups : {};
    const systemSet = new Set(Array.isArray(legacy.system) ? legacy.system.map((one) => String(one || '').trim()) : []);
    const mineSet = new Set(Array.isArray(legacy.mine) ? legacy.mine.map((one) => String(one || '').trim()) : []);
    for (const entry of entries) {
      if (entry.group) continue;
      if (systemSet.has(entry.id)) entry.group = 'system';
      else if (mineSet.has(entry.id)) entry.group = 'mine';
    }
    return entries.slice(0, 400);
  }

  /**
   * 1.3.8 / 1.3.9（A3）：**播报音色池的完整摘要** —— `/state.engine` 与 `tts_state` / 诊断共用一份。
   *
   * 三个池：`all`（我的在前 + 这家清单）/ `mine`（自己造、复刻）/ `system`（官方 300+）。
   * 池子空而 `all` 非空时**回退 all** 并带 `fallback` 标志（下拉突然空白比"多列了"更像坏了）。
   * 以前这段只写在 `/state` 的一大段内联 IIFE 里，模型（`tts_state`）看不到 ——
   * 于是"该不该换池"只能靠猜；现在两处读同一个函数（`06` 坑 55 的老道理）。
   */
  /**
   * 1.3.9（A2）：**一键诊断** —— 把"要看的十样东西"揉成一段纯文本。
   *
   * 为什么现在做：这台机器的 DSH 是桌面版，WebServer 只放行 Electron 渲染进程
   * ，于是**取证变难了**。以后排障/发 issue/交接，
   * 让用户点一下（或模型调 `tts_diag`）就能拿到：版本、运行起点、设置、引擎、池子、账目、
   * `events.log` 尾部、像错误的那几行、`engine.log` 尾部 —— 不用再一句句问。
   *
   * **只读**：不合成、不写盘（除非 `save`），不碰设置。**不含任何密钥**（key 只说有没有）。
   */
  function diagReport(options = {}) {
    const lines = Math.max(5, Math.min(300, Number(options.lines) || 40));
    const pool = voicePoolSummary();
    const prof = activeVoiceProfile();
    const curTts = getTts();
    const rec = (curTts ? curTts.engine : activeRecord()) || {};
    const conf = engineConfig();
    const provider = (conf.providers || []).find((one) => one && String(one.id) === String(rec.id)) || {};
    const startedAt = new Date(Date.now() - Math.round(process.uptime() * 1000));
    const entry = hostEntryName || 'host';
    const eventsPath = join(dataDir(), 'events.log');
    const engineLogPath = join(dataDir(), 'engine.log');
    // 1.3.22（P3）：只读 events.log 末尾 128 KB 切片一次，同时服务尾部与错误过滤
    const eventsTailAll = readTailLines(eventsPath, Math.max(400, lines));
    // "像错误"的行：只从尾巴里捞，避免把正常日志当错误（`audio:abort` 是中断不是错误，但它值得看一眼）
    const bad = eventsTailAll.slice(-400)
      .filter((one) => /(mediaerror|audio:abort|stream:error|server:timeout|voice:dropped|engine:exit|convert:error|gen:error|page:render-fail|engine:voice-delete-fail)/.test(one))
      .slice(-8);
    const caps = (curTts && curTts.caps) || {};
    const capsBrief = {
      kind: caps.kind,
      pauseTag: caps.pauseTag || null,
      emotions: Array.isArray(caps.emotions) ? caps.emotions.length : 0,
      voiceSetting: Boolean(caps.voiceSetting),
      designEndpoint: Boolean(caps.designEndpoint),
      canDeleteVoice: Boolean(caps.canDeleteVoice),
      maxChars: Number(caps.maxChars) || 0,
    };
    const rows = [
      '===== dsh-voice-lilt 诊断 =====',
      `生成于 ${new Date().toISOString()} · 插件 ${PLUGIN_VERSION} · 宿主入口 ${entry}`,
      `进程 pid=${process.pid} · 启动于 ${startedAt.toISOString()} · 已跑 ${Math.round(process.uptime())} 秒`,
      `数据目录 ${dataDir()}`,
      '',
      '--- 播报设置 ---',
      `enabled=${!!cfg.enabled} fallback=${cfg.fallback} narration=${cfg.narrationMode} strength=${cfg.strength}`
        + ` voice=${cfg.voice || '(设计)'} multiVoice=${!!cfg.multiVoice} profile=${cfg.voicePreset || '-'}`,
      `scene=${activeSceneId() || '_default'} volume=${Number(cfg.volume)} chunkChars=${Number(cfg.chunkChars) || 0}`
        + ` voicePool=${pool.pool} trashMaxBytes=${Number(cfg.trashMaxBytes)}`,
      `maxChars(实际生效)=${effectiveMaxChars()} pending=${getPendingLinesCount()} ledger=${ledger.size}`
        + ` failure=${getLastVoiceFailure() ? `${getLastVoiceFailure().count} 句 / ${getLastVoiceFailure().reason}` : '无'}`,
      '',
      '--- 引擎 ---',
      `active=${rec.id} kind=${rec.kind} label=${rec.label} model=${rec.model} base=${rec.baseUrl}`
        + ` fallbackEngine=${conf.fallbackEngine || '-'}`,
      `voiceMode=${prof.voiceMode} catalogue=${pool.catalogueSize}`
        + (pool.currentInPool === null
          ? ' pools=(本机引擎无清单，音色池不参与)'
          : ` pools(我的/系统/全部)=${pool.counts.mine}/${pool.counts.system}/${pool.counts.all}`
            + ` currentInPool=${pool.currentInPool}`)
        + ` defaultVoice=${provider.defaultVoice || rec.defaultVoice || '-'}`,
      `providers=${(conf.providers || []).map((one) => `${one.id}(${one.kind}, 目录 ${normalizeCatalogue(one.voiceCatalogue).length})`).join(' · ') || '(无)'}`,
      `caps=${JSON.stringify(capsBrief)}`,
      '',
      `--- events.log 末尾 ${lines} 行 ---`,
      ...eventsTailAll.slice(-lines),
      '',
      '--- 尾巴里像错误的 8 行 ---',
      ...(bad.length ? bad : ['(无)']),
      '',
      '--- engine.log 末尾 10 行 ---',
      ...readTailLines(engineLogPath, 10),
    ];
    return rows.join('\n');
  }

  function voicePoolSummary() {      const prof = activeVoiceProfile();
    const curTts = getTts();
        const rec = (curTts ? curTts.engine : activeRecord()) || {};
    const provider = engineConfig().providers.find((one) => one && String(one.id) === String(rec.id)) || {};
    const groups = groupsOfProvider(provider);
    const all = Array.isArray(prof.items) ? prof.items : [];
    const uniq = (list) => [...new Set(list
      .map((one) => String((one && typeof one === 'object' ? (one.id || '') : one) || '').trim())
      .filter(Boolean))].slice(0, 400);
    const pools = {
      all: uniq([...groups.mine, ...all]),
      mine: uniq(groups.mine),
      system: uniq(groups.system),
    };
    const pool = VOICE_POOLS.has(cfg.voicePool) ? cfg.voicePool : 'all';
    const fallback = !pools[pool].length && pools.all.length > 0;
    const current = String(cfg.voice || '').trim();
    const items = fallback ? pools.all : pools[pool];
    return {
      pool,
      fallback,
      items,
      counts: { all: pools.all.length, mine: pools.mine.length, system: pools.system.length },
      /*
       * 1.3.10：**池子不参与时别报"不在池里"**。
       * 本机引擎（breeze）的 `activeVoiceProfile().items` 恒为空 → 三个池都是 0 条 →
       * `items.includes(current)` 必然 false，于是每次 `tts_state` 都印「⚠ 当前嗓子不在这一池里」、
       * 诊断也写着 `currentInPool=false`。可 breeze 下池子本来就不参与（它只筛云端那个下拉，
       * 面板那张卡在 breeze 下也不渲染）—— 这是纯噪声，还会让人误判成"在云端且选错了嗓子"。
       * 判据：**只有"这一池里真的能选东西"时，"在不在池里"才有意义**；不能选就给 null（字段缺省）。
       */
      currentInPool: items.length ? (!current || items.includes(current)) : null,
      groups,
      defaultVoice: String(provider.defaultVoice || rec.defaultVoice || ''),
      catalogueSize: normalizeCatalogue(provider.voiceCatalogue).length,
    };
  }

  /**
   * 1.2.1：**把"拉取清单"的结果记进 provider**。
   *
   * 以前「拉取清单」只 `setVoiceList()` 到引擎页的局部 state —— 于是生成页永远看不到（它读 `/engine.items`）。
   * 现在整份目录存 `voiceCatalogue`（最多 400 条：MiniMax 官方库 300+），
   * 与 `knownVoices`（用过的那 24 个）分开存：后者会被 `rememberVoice()` 的"只留最近 24"反复截断，
   * 混在一起会让刚拉到的目录被下一句合成洗掉。
   */
  async function rememberVoiceCatalogue(engineId, items) {
    /*
     * 1.3.9：入参从「一堆 id」换成**带分组的记录** `[{id, group, desc}]`。
     * 分组与描述从这一刻起跟 id 存在同一条记录里 —— `voiceGroups` 不再是独立真相（读的时候现算）。
     * 老调用方传字符串数组也能跑（`normalizeCatalogue()` 兼容），只是 group/desc 会是空的。
     */
    const incoming = normalizeCatalogue(items);
    if (!incoming.length) return 0;
    const conf = engineConfig();
    const target = conf.providers.find((one) => one && String(one.id) === engineId);
    if (!target) return 0;
    /*
     * 1.3.5：**合并，不是替换**。
     *
     * 原来这里是 `target.voiceCatalogue = uniq` —— 一次「拉取清单」就把
     * `rememberDesignedVoice()` 刚塞进去的设计音色整个冲掉（事故现场：327 条系统音色 vs 1 条自己的）。
     * 语义收进 `lib/tts.mjs` 的纯函数 `mergeCatalogue()`（旧的前面保留、新的按 id 合并、限长）。
     */
    const merged = mergeCatalogue(target.voiceCatalogue, incoming, 400);
    target.voiceCatalogue = merged.list;
    // 派生的分组视图：老代码（与 1.3.8 的池子）读 `voiceGroups` 时仍然有东西吃，但它**从记录算出来**
    target.voiceGroups = catalogueGroups(merged.list);
    cfg.engine = { ...conf, providers: conf.providers };
    await persist();
    note('engine:voice-catalogue', `id=${engineId} n=${merged.total} was=${merged.was} added=${merged.added}`);
    return merged.total;
  }

  /**
   * A5-1（1.3.0）：**新造出来的音色要当场进这家的清单**。
   *
   * 不这么做的话，用户刚花 13 秒造出来的 `tts-voice-…` 在音色下拉里根本看不到
   * ——"造完就丢"是比"造不出来"更让人火大的一种失败（`06` 坑 34 的同族：
   * 结果必须出现在用户能看见的地方）。
   *
   * 1.3.9（B2）起存的是 `{id, group:'generation', desc:''}`：**一条记录既当 id 又当分组**，
   * 不再"id 数组 + 并行 voiceGroups 两处改"（那正是坑 61 / `195` 的病根）。
   */
  async function rememberDesignedVoice(engineId, voiceId) {
    const id = String(voiceId || '').trim();
    if (!id) return 0;
    const conf = engineConfig();
    const target = conf.providers.find((one) => one && String(one.id) === engineId);
    if (!target) return 0;
    // 新造的排最前面（用户马上要用它），同 id 只留一条
    const rest = normalizeCatalogue(target.voiceCatalogue).filter((one) => one.id !== id);
    const next = [{ id, group: 'generation', desc: '' }, ...rest].slice(0, 400);
    target.voiceCatalogue = next;
    target.voiceGroups = catalogueGroups(next);
    cfg.engine = { ...conf, providers: conf.providers };
    await persist();
    note('design:voice', `id=${engineId} voice=${id} catalogue=${next.length}`);
    return next.length;
  }

  /** A3：成功合成过的音色名记进 provider 的 `knownVoices`（按 provider 分桶、去重、只留最近 24 个）。 */
  function rememberVoice(engineId, voice) {
    const name = String(voice || '').trim();
    if (!name) return;
    const conf = engineConfig();
    const target = conf.providers.find((one) => one && String(one.id) === engineId);
    if (!target) return;
    const known = Array.isArray(target.knownVoices) ? target.knownVoices : [];
    if (known.includes(name)) return;
    target.knownVoices = [...known, name].slice(-24);
    cfg.engine = { ...conf, providers: conf.providers };
    void persist();
    note('engine:voice-known', `${engineId} +${name}`);
  }

  /** 本机引擎的天然记录：字段全来自 cfg —— 等价于 0.76.0 的行为。 */
  function breezeRecord() {
    return {
      id: 'breeze',
      kind: 'breeze',
      label: '本机 BreezeTTS2',
      baseUrl: cfg.baseUrl,
      model: 'tts-1',
      audioFormat: 'wav',
      timeoutMs: Number(cfg.timeoutMs) || 120000,
    };
  }

  function engineConfig() {
    const raw = cfg.engine && typeof cfg.engine === 'object' ? cfg.engine : {};
    return {
      active: String(raw.active || 'breeze'),
      fallbackEngine: String(raw.fallbackEngine || ''),
      providers: Array.isArray(raw.providers) ? raw.providers : [],
    };
  }

  /** 把一条 provider 记录变成 `createTts` 认得的形状（补 key 解析器）。 */
  function recordFor(provider) {
    const id = String(provider.id);
    return {
      ...provider,
      id,
      kind: ENGINE_KINDS.includes(provider.kind) && provider.kind !== 'breeze' ? provider.kind : 'openai-compat',
      timeoutMs: Number(provider.timeoutMs) || Number(cfg.timeoutMs) || 120000,
      // key 每次用时现读（凭据库优先）—— 换了 key 不用重启、也不用重建适配器。
      apiKeyResolver: () => readEngineKey(id),
      apiKeyFile: '',
    };
  }

  /** 当前生效的记录。找不到就回本机，并留一条日志（不静默换引擎）。 */
  function activeRecord() {
    const conf = engineConfig();
    if (conf.active === 'breeze') return breezeRecord();
    const found = conf.providers.find((one) => one && String(one.id) === conf.active);
    if (!found) {
      note('engine:missing', `${conf.active} 不在 providers 里，先按本机引擎播`);
      return breezeRecord();
    }
    return recordFor(found);
  }

  function recordById(id) {
    if (id === 'breeze') return breezeRecord();
    const found = engineConfig().providers.find((one) => one && String(one.id) === id);
    return found ? recordFor(found) : null;
  }

  /**
   * 重建适配器。切引擎 = 换一条 provider 记录 + `createTts` 重建一次，
   * 播报链、账目、路由、客户端全都不动。
   */
  function rebuildTts() {
    const record = activeRecord();
    const next = createTts({ cfg, cacheDir, logger: ctx.logger, provider: record });
    setTts(next);
    // 1.3.17：当前活跃引擎就是 breeze 时，让 localTts 也指向同一个实例，避免双队列撞 409
    if (next.engine.kind === 'breeze') localTts = next;
    // 这一行是"宿主真的加载了引擎记录"的硬证据（坑 1：只重启窗口/会话不一定重启宿主）。
    note('engine:init', `id=${next.engine.id} kind=${next.engine.kind} base=${next.engine.baseUrl}`);
    return next;
  }

  let localTts = null;
  /**
   * 本机引擎的固定实例。安装引导、设计音色（`tts_save_voice`）、出厂预设自举、`tts_probe`
   * 这些**BreezeTTS 专属**的活用它 —— 它们不受"当前引擎"影响（`15` §8 第 4 条）。
   * 1.3.17：当当前活跃引擎就是 `breeze` 时直接复用 `tts`，确保共用同一条串行队列与 `lastError`。
   */
  function breezeTts() {
    const tts = getTts();
    if (tts && tts.engine && tts.engine.kind === 'breeze') return tts;
    if (!localTts) localTts = createTts({ cfg, cacheDir, logger: ctx.logger, provider: breezeRecord() });
    return localTts;
  }

  /**
   * A2：把「要用的嗓子」换成**当前引擎认得**的名字。
   *
   * 本机音色名（`你的音色id` 之类）在云端根本不存在 —— 原样发过去轻则 400，重则云端
   * 静默换成别的嗓子念（那比报错更难查）。规则（`15` §5 第 4 条）：
   * 当前引擎不是 breeze 时 → 用它的 `defaultVoice`；**没配就整个 voice 字段不发**
   * （先出声优先：宁可让引擎用它自己的默认嗓子，也不能因为音色对不上就不出声）。
   */
  /**
   * 1.2.3：**云端音色映射不能"一律换成默认"**。
   *
   * 以前这里是：`不是 defaultVoice 就返回 defaultVoice` —— 那是为**播报**写的（会话里记的是本机音色 id，
   * 云端没有那把嗓子，不换就 404）。但它同样作用在**生成页**上：用户从那家的清单里挑了一把男声，
   * 照样被换回默认女声 —— 表现就是"音色选得中，但不参与生成"。
   * 现在判据只有一条：**这个 id 是不是当前引擎自己的**（在它的清单里）。是就放行，不是才回退。
   * 判断本身抽到 `lib/tts.mjs` 的 `pickEngineVoice()`（纯函数，有自测）。
   */
  const voiceMapSeen = new Set();
  function voiceForEngine(voice) {
    const rec = getTts().engine;
    const known = rec.kind === 'breeze' ? [] : (activeVoiceProfile().items || []);
    const sent = pickEngineVoice({
      kind: rec.kind,
      wanted: voice,
      defaultVoice: rec.defaultVoice,
      known,
    });
    // 只在**真的换掉了**的时候记一行（同一对只记一次）：这正是"我选的男声去哪了"的答案
    const wanted = String(voice || '').trim();
    if (wanted && sent !== wanted) {
      const key = `${rec.kind}:${wanted}->${sent}`;
      if (!voiceMapSeen.has(key)) {
        voiceMapSeen.add(key);
        note('voice:mapped', `kind=${rec.kind} ${wanted} → ${sent || '(不发)'}（这个 id 不在 ${rec.id} 的清单里）`);
      }
    }
    return sent;
  }

  /**
   * P1：把「当前引擎认识哪些记号」翻成人话交给模型。
   *
   * **为什么不是"切引擎就换提示词"**：系统提示词在会话内不刷新（`06` 坑 18，三次实测），
   * 换一套写死的能力表，切引擎后模型拿到的还是旧的那套 —— 它会继续对 breeze 写 `(laughs)`，
   * 而 breeze 会把"括号 laughs 括号"照字念出来。所以：
   *   提示词只写一句恒定的话「能写哪些以 `engineHints` 为准」，
   *   具体能力由这里读 `tts.caps` 现算（`lib/tts.mjs` 的 `engineCaps()` 是唯一真相）。
   */
  function engineHints() {
    const live = getTts();
    const cap = (live && live.caps) || {};
    const hints = [];
    if (cap.pauseTag) {
      hints.push(`可以写 <#0.5#> 做停顿（${cap.pauseTag.min}~${cap.pauseTag.max} 秒，两个停顿之间必须有可念的字，不能连着写）`);
    }
    if (Array.isArray(cap.interjections) && cap.interjections.length) {
      hints.push(`可以写括号语气词，只能用这几个：${cap.interjections.join(' / ')}`);
    }
    if (Array.isArray(cap.emotions) && cap.emotions.length) {
      hints.push(`可以指定情绪：${cap.emotions.join(' / ')}`);
    }
    // G0（0.96.0）：这三项是"参数级"能力（走 `voice_setting`），与记号不同 ——
    // 只在这家认识时出现，免得模型对 breeze 传 speed 然后以为生效了。
    if (cap.voiceSetting) {
      hints.push('可以一次性改 `speed`（0.5~2，1=原速）/ `vol`（0.01~10）/ `pitch`（-12~12）：用 `speak` 的同名参数给，只影响这一次');
    }
    if (cap.voiceModify) {
      hints.push('可以一次性给 `voiceModify`（音色微调 `{pitch,intensity,timbre,soundEffects}`，例如 `lofi_telephone`）');
    }
    if (!hints.length) {
      hints.push('当前引擎不认识任何记号：不要写 <#x#> 停顿，不要写括号语气词，不要指定情绪（照字念出来会变成噪音）');
    }
    return hints;
  }

  /**
   * P3：当前引擎的**写法手册**（官方文档里"怎么喂文本它才念得好"的那部分）。
   *
   * 手册本体在 `lib/tts.mjs` 的 `playbookFor()`，按 kind + caps 生成；这里只是转发。
   * **为什么手册不进系统提示词**：理由与能力表完全相同（`06` 坑 27）——提示词会话内不刷新，
   * 切引擎后写死的那套会变成谎话。走 `tts_state` 返回，切一次引擎就换一份。
   */
  function enginePlaybookLines() {
    try {
      const live = getTts();
      const lines = live && live.playbook;
      return Array.isArray(lines) && lines.length
        ? lines
        : ['按普通口语写：短句、标点断句、不写引擎记号'];
    } catch {
      return ['按普通口语写：短句、标点断句、不写引擎记号'];
    }
  }

  /**
   * P1：能力摘要，一行中文，给卡片看 —— 让「这台引擎支持什么」对**用户**也可见。
   * 与 `engineHints()` 同源（都读 `tts.caps`）：一个给模型，一个给人。
   */
  function engineSupportLine() {
    const live = getTts();
    const cap = (live && live.caps) || {};
    const bits = [];
    if (cap.pauseTag) bits.push('停顿');
    if (Array.isArray(cap.interjections) && cap.interjections.length) bits.push(`语气词${cap.interjections.length}`);
    if (Array.isArray(cap.emotions) && cap.emotions.length) bits.push(`情绪${cap.emotions.length}档`);
    if (cap.voiceModify) bits.push('调音台');
    if (cap.voiceSetting) bits.push('语速音量音调');
    if (cap.timbreMix) bits.push('混音');
    if (cap.wordTimestamps) bits.push('词级字幕');
    return bits.length ? bits.join('·') : '无记号';
  }

  /**
   * 当前引擎合成失败 → 按 `engine.fallbackEngine` 回退一次（默认空 = 不回退）。
   * 回退也失败就把**原来的**错误抛出去，交给现有兜底链（`10` §6，永不静音）。
   */
  async function withEngineFallback(run) {
    const primary = getTts();
    try {
      return await run(primary);
    } catch (error) {
      const conf = engineConfig();
      if (!conf.fallbackEngine || primary.engine.id === conf.fallbackEngine) throw error;
      const record = recordById(conf.fallbackEngine);
      if (!record) throw error;
      const backup = createTts({ cfg, cacheDir, logger: ctx.logger, provider: record });
      if (!(await backup.healthy().catch(() => false))) throw error;
      note('engine:fallback', `${primary.engine.id}→${backup.engine.id} ${(error && error.message) || error}`);
      const result = await run(backup);
      if (result && typeof result === 'object') result.engineFallback = true;
      return result;
    }
  }

  /** 面板/路由看的引擎快照（**不含 key**，只报 keyPresent；A3 起带音色现状与指北）。 */
  async function engineSnapshot() {
    const conf = engineConfig();
    const liveTts = getTts();
        const live = liveTts ? liveTts.engine : activeRecord();
    const providers = [];
    for (const one of conf.providers) {
      const profile = voiceProfile(one);
      providers.push({
        id: one.id,
        kind: one.kind,
        label: one.label,
        baseUrl: one.baseUrl,
        model: one.model,
        defaultVoice: one.defaultVoice || '',
        supportsInstructions: Boolean(one.supportsInstructions),
        // P2：这一家的风格（情绪 / 语速 / 音量 / 音调 / 调音台），面板据此回填
        style: one.style && typeof one.style === 'object' ? one.style : {},
        keyPresent: await engineKeyPresent(one.id),
        voiceMode: profile.voiceMode,
        vendor: profile.vendor,
        items: profile.items,
        // 1.3.6 / 1.3.9（B2）：两组 id **从记录派生**（`group` 就写在每条记录里）；
        // 老数据（1.3.8 及以前只有 id 数组 + 并行 groups）退回 `voiceGroups`
        voiceGroups: groupsOfProvider(one),
        guidance: profile.guidance,
      });
    }
    const activeProfile = liveTts ? activeVoiceProfile() : { voiceMode: 'list', vendor: 'breeze', items: [], guidance: '' };
    const activeProvider = conf.providers.find((one) => one && String(one.id) === String(live.id)) || null;
    const activeGroups = activeProvider ? groupsOfProvider(activeProvider) : { system: [], mine: [] };
    return {
      active: conf.active,
      // 1.3.6：生成页的「系统 / 我的」切换读这一份（当前引擎的两组 id）
      voiceGroups: activeGroups,
      fallbackEngine: conf.fallbackEngine,
      effective: {
        id: live.id,
        kind: live.kind,
        label: live.label,
        baseUrl: live.baseUrl,
        model: live.model,
      },
      kinds: ENGINE_KINDS,
      // （P4a）：当前引擎的写法手册 —— 面板「当前引擎」卡里摊开给用户看，
      // 与模型拿到的 `tts_state.enginePlaybook` 是同一份（同一个 `tts.playbook`）。
      playbook: enginePlaybookLines(),
      /*
       * G2：**把能力表交给面板**。生成页要"按这家认识什么现渲染控件"，
       * 而能力表的唯一真相在 `lib/tts.mjs` 的 `engineCaps()`（宿主与模型读的是同一份）。
       * 面板**不许按域名猜**（引擎页当初就是这么猜 minimax 的，域名一改就瞎）；
       * 这里把可序列化的那几项原样给出去，面板只管照着画。
       */
      caps: (() => {
        const cap = (liveTts && liveTts.caps) || {};
        return {
          kind: String(cap.kind || 'breeze'),
          pauseTag: cap.pauseTag ? { min: Number(cap.pauseTag.min), max: Number(cap.pauseTag.max) } : null,
          interjections: Array.isArray(cap.interjections) ? cap.interjections.slice(0, 40) : [],
          emotions: Array.isArray(cap.emotions) ? cap.emotions.slice(0, 20) : [],
          voiceModify: Boolean(cap.voiceModify),
          voiceSetting: Boolean(cap.voiceSetting),
          timbreMix: Boolean(cap.timbreMix),
          wordTimestamps: Boolean(cap.wordTimestamps),
          urlOutput: Boolean(cap.urlOutput),
          maxChars: Number(cap.maxChars) || 2000,
          // B1（0.98.0）：这家能打哪几种生成模式 + 有没有独立的变声入口。
          // 面板的「生成」页按它渲染模式切换器 —— 能力表的真相只在 `engineCaps()` 一份。
          /*
           * `changer` 不在 `GEN_MODES` 里（那是 `runGenerate` 的 mode 集合，变声走另一条链路），
           * 所以过滤时**要单独放它一个** —— 否则能力表把"变声"这档自己滤掉了，
           * 面板永远看不到第四个模式（B3 第一次跑自测就撞上）。
           */
          modes: Array.isArray(cap.modes)
            ? cap.modes.filter((one) => one === 'changer' || GEN_MODES.includes(one)).slice(0, 6)
            : ['clone'],
          convert: Boolean(cap.convert),
          // B2：这家认哪些采样参数（面板「高级」区照它渲染，键名与工具参数一致）
          sampling: Array.isArray(cap.sampling) ? cap.sampling.slice(0, 12) : [],
          /*
           * 1.3.7：**A5-1 / A5-2 的两个能力位以前漏在这份白名单外**。
           *
           * `engineCaps()` 里明明写着 `designEndpoint` / `previewMaxChars` / `canDeleteVoice`，
           * 但 `/engine` 快照只挑了一部分字段出去 → 面板拿不到，只好退化成"看 modes / 看 items 猜"。
           * 后果是 `03` §2.9.16/§2.9.17 写的契约（"面板按 caps.designEndpoint 换文案"
           * "按 caps.canDeleteVoice 渲染删除"）在界面那一侧根本没生效 —— 契约与实现漂了两次。
           * 这里补齐，判据仍然只有一条：能力表的真相只在 `engineCaps()`。
           */
          designEndpoint: Boolean(cap.designEndpoint),
          previewMaxChars: Number(cap.previewMaxChars) || 0,
          canDeleteVoice: Boolean(cap.canDeleteVoice),
        };
      })(),
      voiceMode: activeProfile.voiceMode,
      items: activeProfile.items,
      guidance: activeProfile.guidance,
      keyBackend: credentialsService() ? 'credentials' : 'file',
      providers,
    };
  }

  /**
   * 1.3.22（终结坑 62）：统一云端 provider 归一化 —— restore() 与 POST /engine 共用这一份。
   * @param {object} raw 新提交或盘上读出的记录
   * @param {object} [before] 已存在的旧记录（用于保留服务端拉取过的 voiceCatalogue / knownVoices）
   * @param {{ requireHttpUrl?: boolean, fillDefaultVoice?: boolean }} [opts]
   */
  function normalizeProvider(raw, before, opts = {}) {
    const id = String(raw?.id || '').trim();
    if (!id || id === 'breeze') return null;
    const baseUrl = String(raw?.baseUrl || '').trim();
    if (opts.requireHttpUrl && !/^https?:\/\//i.test(baseUrl)) return null;
    const source = before || raw || {};
    const entries = migrateCatalogue(source);
    const g = source.voiceGroups && typeof source.voiceGroups === 'object' ? source.voiceGroups : {};
    const clean = (list) => (Array.isArray(list)
      ? [...new Set(list.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))].slice(-400)
      : []);
    const legacyGroups = { system: clean(g.system), mine: clean(g.mine) };
    let derived = catalogueGroups(entries);
    if (!derived.system.length && !derived.mine.length && !legacyGroups.system.length && !legacyGroups.mine.length && entries.length) {
      for (const one of entries) one.group = 'system';
      derived = catalogueGroups(entries);
    }
    const voiceGroups = (derived.system.length || derived.mine.length) ? derived : legacyGroups;
    const knownSrc = before ? before.knownVoices : raw?.knownVoices;
    const entry = {
      id,
      kind: coerceKind(raw?.kind, baseUrl),
      label: String(raw?.label || id).trim(),
      baseUrl,
      model: String(raw?.model || 'tts-1').trim(),
      defaultVoice: String(raw?.defaultVoice || '').trim(),
      audioFormat: 'wav',
      supportsInstructions: Boolean(raw?.supportsInstructions),
      knownVoices: Array.isArray(knownSrc)
        ? [...new Set(knownSrc.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()))].slice(-24)
        : [],
      voiceCatalogue: entries,
      voiceGroups,
      style: coerceStyle(raw?.style),
    };
    if (opts.fillDefaultVoice && !entry.defaultVoice) {
      entry.defaultVoice = voiceProfile(entry).items[0] || '';
    }
    return entry;
  }

  return {
    keyFileFor,
    legacyKeyFileFor,
    credIdFor,
    credentialKeySelfTest,
    credentialsService,
    readEngineKey,
    writeEngineKey,
    deleteEngineKey,
    engineKeyPresent,
    coerceKind,
    coerceStyle,
    normalizeProvider,
    vendorOf,
    voiceProfile,
    activeVoiceProfile,
    groupsOfProvider,
    migrateCatalogue,
    diagReport,
    voicePoolSummary,
    rememberVoiceCatalogue,
    rememberDesignedVoice,
    rememberVoice,
    breezeRecord,
    engineConfig,
    recordFor,
    activeRecord,
    recordById,
    rebuildTts,
    breezeTts,
    voiceForEngine,
    engineHints,
    enginePlaybookLines,
    engineSupportLine,
    withEngineFallback,
    engineSnapshot,
  };
}
