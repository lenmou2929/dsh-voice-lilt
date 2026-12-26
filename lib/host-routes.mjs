/**
 * lib/host-routes.mjs — HTTP 29 条路由 + 生成 / 变声 / 音色设计 / 垃圾桶执行层
 *
 * 从 host.mjs 拆出（1.3.22 / 第 4A 批）。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, stat, rename, rm, unlink, utimes, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { join, basename, extname, resolve } from 'node:path';
import { createTts, cleanForSpeech, normalizeWav, sniffAudioContainer, pickCallStyle, resolveGenMode, GEN_MODES, normalizeCatalogue, catalogueGroups } from './tts.mjs';
import { findSherpaDir } from './kws.mjs';
import { saveGeneratedAudio, saveGeneratedWav, sanitizeGenName, withinDir, readGeneratedIndex, writeGeneratedIndex, updateGeneratedIndex, reorderEntries, planTrashPrune, trashEntryTimeMs, TRASH_DEFAULT_MAX_BYTES, GEN_EXT } from './generated.mjs';
import { STRENGTHS } from './host-speech.mjs';
import { TTS_TIERS, isLoopbackUrl } from './host-install.mjs';
import { VOICE_POOLS } from './host-engines.mjs';

export function createHostRoutes(deps) {
  const {
    cfg,
    ctx,
    runtime,
    dataDir,
    cacheDir,
    getTts,
    nextSeq,
    getSeq,
    isServerStarting,
    FALLBACKS,
    pendingLines,
    kickServer,
    effectiveMaxChars,
    ledger,
    turnState,
    messageTurn,
    remember,
    releaseEntryChunks,
    persist,
    note,
    numOrNull,
    moveFileCrossDevice,
    clampVolume,
    chunkMaxChars,
    normWake,
    applyWakeWord,
    ensureWakeKeywords,
    setWakeWordSynced,
    unsafeUserDirReason,
    voiceForSession,
    speakOnce,
    wakeSpotter,
    scenes,
    engines,
    install,
    PRESET_VOICES,
    ROUTE_PREFIX,
    TAG,
  } = deps;

  const {
    CARD_WRITE_MAX, PERSONA_MAX_CHARS, trashDir,
    listScenes, activeSceneId, sceneFile, setActiveScene, pruneSceneIndex,
    isSafeSceneId, sceneDirOf, atomicWriteText, backupOnce, castShapeError,
    ensureScene, invalidateCardCaches, leadSpeaker, readCast, readPersona,
    characterCards, syncTone,
  } = scenes;

  const {
    engineConfig, engineSnapshot, normalizeProvider, coerceKind, coerceStyle, voiceProfile, activeVoiceProfile,
    activeRecord, recordById, recordFor, readEngineKey,
    voicePoolSummary, voiceForEngine, writeEngineKey, deleteEngineKey, rebuildTts, breezeTts,
    withEngineFallback, rememberVoiceCatalogue, rememberDesignedVoice,
    credentialsService, diagReport,
  } = engines;

  const {
    probeHardware, recommendTiers, validateInstallDir, validateInstallPathValue,
    installState, runInstall, wakePaths, wakeSnapshot, setupSnapshot, wakeModelStatus,
    runWakeInstall,
  } = install;

  // 1.3.24：词典目录（lib/ 的上一级 / locale/）与内存缓存
  const LOCALE_DIR = fileURLToPath(new URL('../locale/', import.meta.url));
  const localeCache = new Map();

  function sendJson(res, code, value) {
    const body = JSON.stringify(value);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  /**
   * B3（1.0.0）：**原样读请求体**（不解析）。
   *
   * 为什么浏览器上传不用 multipart：我们要的只是"一个 wav 文件 + 几个数字"，
   * 而 multipart 解析是纯粹的额外风险（边界、编码、内存翻倍）。改成"**body 就是 wav 字节、
   * 参数全在 query 上**"，宿主这边一行解析都不用写，客户端也只需要 `fetch(url, {body: file})`。
   *
   * 与 `readBody()`（JSON 专用）并列；上限自己兜（`MAX_UPLOAD_BYTES`）。
   */
  async function readRawBody(req, limit) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (limit && total > limit) throw new Error(`上传太大（>${Math.round(limit / 1024 / 1024)} MB）`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  const MAX_JSON_BODY_BYTES = 1024 * 1024;
  async function readBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
    // 1.3.17：流式累计字节上限（默认 1 MB，超限 413）+ 非空且带非 JSON Content-Type 拒绝（415，防无预检跨站 POST）
    const rawCtype = String((req && req.headers && req.headers['content-type']) || '').trim();
    const mediaType = rawCtype ? rawCtype.split(';')[0].trim().toLowerCase() : '';
    const badContentType = Boolean(mediaType && mediaType !== 'application/json' && !mediaType.endsWith('+json'));
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!buf.length) continue;
      if (badContentType) {
        throw Object.assign(new Error(`不支持的 Content-Type：${mediaType}（仅接受 application/json）`), { status: 415 });
      }
      total += buf.length;
      if (maxBytes && total > maxBytes) {
        throw Object.assign(new Error(`请求体过大（超过 ${maxBytes} 字节上限）`), { status: 413 });
      }
      chunks.push(buf);
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return {};
    }
  }

  /**
   * 读出 BreezeTTS 声音库里的音色（GET /v1/voices）。
   * 只回已保存的（saved !== false），哈希临时条目重启就没了，列给用户会误导。
   * 60 秒缓存，避免每次开面板都去打一次上游。
   */
  let voicesCache = { at: 0, items: [], loaded: false };
  async function listVoices() {
    if (voicesCache.loaded && Date.now() - voicesCache.at < 60000) return voicesCache.items;
    try {
      const res = await fetch(new URL('/v1/voices', cfg.baseUrl), { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return voicesCache.items;
      const raw = await res.json();
      const list = Array.isArray(raw) ? raw : (raw?.voices || raw?.items || []);
      const items = list
        .filter((item) => item && typeof item.id === 'string' && item.saved !== false)
        .map((item) => ({ id: item.id, description: item.description || '', seconds: item.seconds ?? null }));
      voicesCache = { at: Date.now(), items, loaded: true };
      return items;
    } catch {
      return voicesCache.items;
    }
  }

  /* ─────────────── G1（0.96.0）：生成页的后端 ───────────────
   *
   * 拍板：生成页是**语音素材生产**入口 ——
   * 写一段文本、按当前引擎调一调、落成 wav 文件，模型也能生成（`tts_generate`，G3 再接）。
   * 这一层只做四件事，全在 `lib/generated.mjs` 里可测：
   *   ① 输出目录（面板填，空 = `<dataDir>/generated`），全部读写都锁在这个目录内；
   *   ② 重名 `xxx` → `xxx-1` → `xxx-2`…（`.wav`/`.mp3` 都算占用，`wx` 写盘防并发覆盖）；
   *   ③ `generated/index.json` 只追加记账（原子写）；
   *   ④ 只出 wav，落盘前无条件 `normalizeWav()`（坑 25）。
   */

  /** 输出目录：面板填了就用它，没填用 `<dataDir>/generated`。 */
  function generatedDir() {
    const raw = String((cfg.generated && cfg.generated.dir) || '').trim();
    return raw ? resolve(raw) : join(dataDir(), 'generated');
  }

  /** 设置输出目录：必须能建、能写（写一个探针文件再删掉），不可写就不改配置。 */
  async function setGeneratedDir(raw) {
    const want = String(raw || '').trim();
    if (!want) {
      cfg.generated = { ...(cfg.generated || {}), dir: '' };
      await persist();
      return { ok: true, dir: generatedDir() };
    }
    const bad = unsafeUserDirReason(want);
    if (bad) return { ok: false, error: bad, dir: generatedDir() };
    const abs = resolve(want);
    const probe = join(abs, `.write-probe-${process.pid}`);
    try {
      await mkdir(abs, { recursive: true });
      await writeFile(probe, 'ok', 'utf8');
      await rm(probe, { force: true });
    } catch (error) {
      return { ok: false, error: `目录不可写：${(error && error.message) || error}`, dir: generatedDir() };
    }
    cfg.generated = { ...(cfg.generated || {}), dir: abs };
    await persist();
    note('gen:dir', abs);
    return { ok: true, dir: abs };
  }

  /** 一小段 WAV 有多长（毫秒）：给面板显示用，读 `fmt` 的 byteRate 与 `data` 的长度。 */
  function wavDurationMs(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 44) return 0;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
    let pos = 12;
    let byteRate = 0;
    while (pos + 8 <= buf.length) {
      const id = buf.toString('ascii', pos, pos + 4);
      const len = buf.readUInt32LE(pos + 4);
      if (id === 'fmt ' && pos + 20 <= buf.length) byteRate = buf.readUInt32LE(pos + 16) || 0;
      if (id === 'data') {
        const dataLen = Math.min(len, Math.max(0, buf.length - (pos + 8)));
        return byteRate ? Math.round((dataLen / byteRate) * 1000) : 0;
      }
      pos += 8 + len + (len % 2);
    }
    return 0;
  }

  /** 生成列表：**文件还在**的记录才列（手工删了文件就别留下死条目）。 */
  /**
   * 2026-11-18：把"列表/用户给的名字"解析成**真实存在的那个文件**。
   *
   * 删除 / 重命名 / 变声取源这三条路原来各自用 `sanitizeGenName()` 洗一遍再拼路径 ——
   * 而洗名字会**去掉中英文句读**：磁盘上叫 `这是 G3 的落盘验收，.wav`（0.97.0 之前生成的），
   * 洗完变成 `…验收.wav`，于是"明明在列表里"却**删不掉、改不了名、当不了源**。
   * `logs/168` 只修了变声那条出口，另外两条漏了 —— 所以这里收成一个函数，谁也别再各写一遍。
   *
   * 规则：**先按 `generatedList()` 精确匹配**（`file` / `file + .wav` / 记录的 `name` 三种都认），
   * 匹配不到才退回"洗名字"（照顾那些只给了个新名字的调用方）。
   * 返回 `{ file, name }`：`file` 是绝对路径，`name` 是**真实文件名**（记账要用它）。
   */
  async function resolveGeneratedName(wantedRaw) {
    const wanted = String(wantedRaw || '').trim();
    if (!wanted) return { file: '', name: '', fromIndex: false };
    const dir = generatedDir();
    const listed = await generatedList().catch(() => ({ items: [] }));
    const hit = (listed.items || []).find((one) => one
      && (one.file === wanted || one.file === `${wanted}${GEN_EXT}` || one.file === `${wanted}.mp3` || one.name === wanted));
    if (hit) return { file: join(dir, String(hit.file)), name: String(hit.file), fromIndex: true };
    const ext = /\.mp3$/i.test(wanted) ? '.mp3' : GEN_EXT;
    const washed = sanitizeGenName(wanted.replace(/\.(wav|mp3)$/i, ''), '语音');
    return { file: join(dir, `${washed}${ext}`), name: `${washed}${ext}`, fromIndex: false };
  }

  async function generatedList() {
    const dir = generatedDir();
    const entries = await readGeneratedIndex(dir).catch(() => []);
    const items = [];
    for (const one of entries) {
      const file = String((one && one.file) || '');
      if (!file) continue;
      const abs = join(dir, file);
      if (!withinDir(dir, abs)) continue;
      let info = null;
      try {
        info = await stat(abs);
      } catch {
        continue;
      }
      items.push({
        ...one,
        bytes: info.size,
        mtime: info.mtimeMs,
        url: `${ROUTE_PREFIX}gen/${encodeURIComponent(file)}`,
      });
    }
    /*
     * G4（1.0.8）：`last` 改成**按 `at` 取最新的那条**，不再是"数组最后一个"。
     *
     * 以前两者等价（追加写总在末尾），但 G4 允许用户拖拽排序 —— 排序一改，"最后一个"就
     * 变成"用户排在最下面的那条"，而 `last` 的语义一直是"最近生成的一条"（面板拿它做
     * 模型生成后的参数回填）。语义绑错了，回填就会填一条几个月前的记录。
     */
    const latest = items.reduce((best, one) => {
      if (!best) return one;
      return String(one.at || '') > String(best.at || '') ? one : best;
    }, null);
    // G5：面板那一行「垃圾桶：N 个 · X MB（上限 …）」直接用这个，不用再发一次请求
    const trash = await trashStats();
    return { ok: true, dir, items, last: latest, trash };
  }

  /**
   * G5（1.0.9）：**垃圾桶**（`<dataDir>/gen-trash/`）的容量管理与清空。
   *
   * 为什么要管：生成页的"删除"是**挪进垃圾桶**而不是抹掉（后悔药），于是它天生只增不减 ——
   * 不管的话跑半年就是几百 MB 到 GB 躺在盘上。
   *
   * 拍板：**自动上限 128 MB 为主 + 手动「清空」为辅**。
   * 淘汰规则只有一条：**超限就从"最先进桶的"开始删，删到不超为止** ——
   * 于是"刚删错想找回"天然被保护（最新的最后才轮到），不需要额外的"宽限期"旋钮。
   *
   * 一个非显然的坑（`06` 坑 54）：进桶走 `rename`，而 **`rename` 保留内容 mtime**，
   * 所以垃圾桶里的 mtime 是"生成时刻"而不是"删除时刻"。这里两条一起用：
   *  · 进桶后 `utimes()` 把 mtime 改写成**现在**（新文件从此语义正确）；
   *  · 老文件靠文件名里的时间戳兜底（`trashEntryTimeMs()`）。
   */
  function trashDirPath() {
    return join(dataDir(), 'gen-trash');
  }

  function trashMaxBytes() {
    const n = Number(cfg.trashMaxBytes);
    return Number.isFinite(n) && n >= 0 ? n : TRASH_DEFAULT_MAX_BYTES;
  }

  /** 垃圾桶现状（面板那一行显示它）：`{dir, count, bytes, maxBytes}`。 */
  async function trashStats() {
    const dir = trashDirPath();
    const names = await readdir(dir).catch(() => []);
    let bytes = 0;
    let count = 0;
    for (const name of names) {
      const info = await stat(join(dir, name)).catch(() => null);
      if (!info || !info.isFile()) continue;
      count += 1;
      bytes += info.size;
    }
    return { dir, count, bytes, maxBytes: trashMaxBytes() };
  }

  /**
   * 按上限淘汰（best-effort：**永远不抛**，淘汰失败不影响这次删除本身）。
   * `maxBytes <= 0` = 不限 → 直接返回。
   */
  async function pruneTrash(reason = 'auto') {
    const maxBytes = trashMaxBytes();
    if (!(maxBytes > 0)) return { ok: true, skipped: 'unlimited' };
    const dir = trashDirPath();
    const names = await readdir(dir).catch(() => []);
    if (!names.length) return { ok: true, dropped: 0, bytes: 0 };
    const items = [];
    for (const name of names) {
      const info = await stat(join(dir, name)).catch(() => null);
      if (!info || !info.isFile()) continue;
      items.push({ name, size: info.size, atMs: trashEntryTimeMs(name, info.mtimeMs) });
    }
    const plan = planTrashPrune(items, { maxBytes });
    if (!plan.drop.length) return { ok: true, dropped: 0, bytes: plan.totalBytes };
    for (const one of plan.drop) {
      await unlink(join(dir, one.name)).catch(() => {});
    }
    note('gen:trash-prune', `reason=${reason} dropped=${plan.drop.length} freed=${plan.dropBytes} left=${plan.keepBytes}/${maxBytes} oldest=${plan.drop[0] ? plan.drop[0].name : '-'}`);
    return { ok: true, dropped: plan.drop.length, bytes: plan.keepBytes, freed: plan.dropBytes };
  }

  /** 手动清空：把垃圾桶里剩下的全删（用户点了两下确认才会走到这里）。 */
  async function emptyTrash() {
    const dir = trashDirPath();
    const names = await readdir(dir).catch(() => []);
    let freed = 0;
    let count = 0;
    for (const name of names) {
      const abs = join(dir, name);
      const info = await stat(abs).catch(() => null);
      if (!info || !info.isFile()) continue;
      const gone = await unlink(abs).then(() => true).catch(() => false);
      if (gone) {
        freed += info.size;
        count += 1;
      }
    }
    note('gen:trash-empty', `count=${count} freed=${freed}`);
    return { ok: true, count, freed };
  }

  /** 把一条记录从 index 里去掉（文件名 → 保留剩下的）。 */
  async function dropGeneratedEntry(dir, file) {
    return updateGeneratedIndex(dir, (entries) => {
      const next = entries.filter((one) => one && one.file !== file);
      return next.length === entries.length ? undefined : next;
    });
  }

  /**
   * G3：把**已经合成好的文件**塞进账目表播一次（不重新合成）。
   *
   * 生成页的"试听/生成后自动播"与工具 `tts_generate` 都走它 —— 客户端那边与普通播报
   * 完全同一条路（`/pending` → `/audio/<id>.wav`），不新增播放逻辑。
   */
  function enqueueFile(file, opts = {}) {
    if (!file) return null;
    const seq = nextSeq();
    const entry = {
      id: `${seq}-${createHash('sha1').update(`${file}|${Date.now()}`).digest('hex').slice(0, 8)}`,
      seq,
      // 1.2.4：**账目要能分清"这是哪一种播放"**。
      // `speech` = 播报（重播只认它）；`gen` = 生成页/试听的播放（`turn` 常常是 0，因为它不在任何回合里）；
      // `pause` = 气口（没有音频）。以前没有这个字段，重播只能"拿最后一条的 turn"，
      // 于是点重播会把**所有面板生成的音频**（turn=0）从头放一遍。
      kind: 'gen',
      turn: Number(opts.turnHint ?? turnState.get(opts.sessionId)?.turn ?? 0),
      file,
      text: String(opts.text || ''),
      chars: Number(opts.chars) || 0,
      ms: 0,
      cached: true,
      session: opts.sessionId || '',
      chunks: [],
      done: true,
      error: '',
      wake: null,
    };
    remember(entry);
    return entry;
  }

  /**
   * G2/G3：生成一段音频。面板（`POST /gen`）与工具 `tts_generate` **共用这一条**，
   * 所以"参数怎么洗 / 什么时候落盘 / index 记什么 / 播哪一份"只有一份实现。
   *
   * 用户拍板的落盘许可（`10` §12）：**能力默认允许，但只有 `save === true` 才写文件** ——
   * 面板生成 = 用户在要文件（`save` 默认 true）；模型只在用户明确要求时才传 `save:true`。
   */
  /** B2：采样参数的键名（snake，与工具 schema / 面板表单一致）。 */
  const SAMPLING_KEYS = ['temperature', 'top_k', 'top_p', 'repetition_penalty', 'max_new_tokens', 'split_chars'];

  /**
   * G4（1.0.8）：把这次**实际请求的采样值**摘成 index 字段。
   *
   * 只搬"给了"的（`undefined` 跳过）——"没给"必须保持缺席，让 `generatedEntry()` 的 `numOrNull()`
   * 落成 `null`（坑 42：`Number(null) === 0`，一个假 `0` 会让下次"再生成"带上真的 `temperature:0`）。
   */
  function samplingMeta(overrides) {
    const out = {};
    for (const key of SAMPLING_KEYS) {
      if (overrides && overrides[key] !== undefined) out[key] = overrides[key];
    }
    return out;
  }

  /**
   * B2（0.99.0）：生成**一粒**（合成 → 要存就落盘 → 要不要排队播）。
   *
   * 从 `runGenerate()` 里抽出来的唯一原因就是抽卡：2~4 个 seed 各跑一遍同一条流程，
   * 外层只负责解析参数与汇总。返回里**不含** `genMode` / `engine` / `voice` / `style`
   * （那些是"这一批"的公共信息，由外层补）。
   */
  async function generateOne(text, overrides, opts = {}) {
    const genMode = opts.genMode;
    let made;
    try {
      made = await withEngineFallback((inst) => inst.enqueue(() => inst.synthesize(text, overrides)));
    } catch (error) {
      note('gen:error', `engine=${getTts().engine.id} ${(error && error.message) || error}`);
      return { ok: false, code: 502, error: String((error && error.message) || error) };
    }
    const raw = await readFile(made.file).catch(() => null);
    if (!raw) return { ok: false, code: 500, error: '合成完了却读不到缓存文件' };
    const durationMs = wavDurationMs(normalizeWav(raw));
    let saved = null;
    if (opts.save === true) {
      try {
        saved = await saveGeneratedWav({
          dir: generatedDir(),
          base: sanitizeGenName(String(opts.name || text.slice(0, 12)), '语音'),
          buffer: raw,
          meta: {
            engineId: getTts().engine.id,
            engineKind: getTts().engine.kind,
            genMode,
            voice: overrides.voice || '',
            instructions: overrides.instructions || '',
            seed: overrides.seed ?? null,
            cfgScale: overrides.cfg_scale ?? null,
            // G4：采样六项入账，否则「按这条参数再生成」会静默丢参数（白名单第三次，坑 40）
            ...samplingMeta(overrides),
            style: { ...(opts.globalStyle || {}), ...(opts.style || {}) },
            text,
            chars: text.length,
            ms: Number(made.ms) || 0,
            durationMs,
            source: opts.source === 'model' ? 'model' : 'user',
          },
        });
      } catch (error) {
        note('gen:save-fail', String((error && error.message) || error));
        return { ok: false, code: 500, error: String((error && error.message) || error) };
      }
      note('gen:save', `${saved.file} chars=${text.length} mode=${genMode} engine=${getTts().engine.id} source=${saved.source} bytes=${saved.bytes}`);
    }
    // 播放：落盘了就播落盘那份（与列表里点「播放」是同一个文件），试听就播缓存那份。
    // `play:false`（抽卡）时**不排队**，面板里点哪条播哪条。
    const entry = opts.play === false ? null : enqueueFile(saved ? saved.path : made.file, {
      text,
      chars: text.length,
      sessionId: opts.sessionId || '',
      turnHint: opts.turnHint,
    });
    if (opts.play !== false) {
      note('gen:play', `${entry ? entry.id : '-'} ${saved ? 'saved' : 'preview'} chars=${text.length} mode=${genMode} duration=${durationMs}ms engine=${getTts().engine.id}`);
    }
    return {
      ok: true,
      // `mode` 是既有契约（preview/saved，能不能落盘看它），`genMode` 才是
      // design/clone/direction/auto —— 两个概念别混，改名会打断 0.97.0 的调用方。
      mode: saved ? 'saved' : 'preview',
      chars: text.length,
      ms: Number(made.ms) || 0,
      durationMs,
      cached: Boolean(made.cached),
      item: saved ? { ...saved, url: `${ROUTE_PREFIX}gen/${encodeURIComponent(saved.file)}` } : null,
      url: entry ? `${ROUTE_PREFIX}audio/${entry.id}.wav` : '',
      id: entry ? entry.id : '',
    };
  }

  /** B3：变声上传的体积上限（一段 5 分钟的 24k 单声道 wav ≈ 14 MB，留一倍余量）。 */
  const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
  /** B3：正在变声的条数（`/state.converting` 用它给面板标"忙"）。 */
  let convertBusy = 0;

  /**
   * B3（1.0.0）：**VOICE CHANGER** 的执行核。三个入口在这里合流 ——
   * 不管源是从生成列表挑的、工具给的本机路径、还是浏览器上传的字节，
   * 到这儿都是「一个 WAV Buffer + 一串参数」。
   *
   * 老规矩一条都不破：默认**只试听**（`save !== true` 不写盘），`save:true` 才落 `generated/`，
   * 落盘记 `genMode:'changer'` + `keepAcoustic`，播放走同一个 `enqueueFile`。
   *
   * `KEEP MELODY`（引擎字段 `keep_acoustic`）：**0 = 说话**（全部声学码本重新生成），
   * **1~2 = 唱歌**（保留低阶码本、把旋律带过来），**>2 不稳**，面板要写清楚。
   */
  async function runConvert(input, opts = {}) {
        const tts = getTts();
    const args = input && typeof input === 'object' ? input : {};
    const capKind = String((tts && getTts().engine && getTts().engine.kind) || '');
    if (capKind !== 'breeze') {
      return { ok: false, code: 400, error: `当前引擎（${capKind || '未知'}）没有变声接口，切回本机 breeze 再试` };
    }
    /*
     * B3 修补：**变声也要走和播报同一条自愈链**。
     *
     * 第一版漏了这一步 —— 引擎崩掉之后变声只会一路 `fetch failed`（连续四次、每次 400/800/1200/1600 ms），
     * 而**谁都不会去把它拉起来**：播报那边有 `kickServer()`，变声这边没有。用户看到的
     * 就是"tts 掉线了"，然后无论怎么点都还在报错。
     */
    const serverReady = await breezeTts().ensureServer(Number(cfg.startWaitMs) || 90000).catch(() => false);
    if (!serverReady) {
      // 后台继续试着拉（与播报共用 `serverStarting` 闸门，不会拉出两个进程）
      kickServer();
      return { ok: false, code: 503, error: 'BreezeTTS 没起来（已尝试拉起，仍在后台重试）—— 看看引擎窗口是不是退出了' };
    }
    // ── 源音频：三入口合流 ──
    let sourceBuf = null;
    let sourceLabel = '';
    if (Buffer.isBuffer(opts.sourceBuffer) && opts.sourceBuffer.length) {
      sourceBuf = opts.sourceBuffer;
      sourceLabel = String(opts.sourceLabel || 'upload.wav');
    } else if (typeof args.sourceName === 'string' && args.sourceName.trim()) {
      /*
       * 2026-11-18：**按"列表里真实存在的文件名"精确匹配**，
       * 不要拿用户给的名字再过一遍 `sanitizeGenName()` 拼路径。
       *
       * 那条路会把文件名里的标点洗掉：磁盘上叫 `这是 G3 的落盘验收，.wav`（带全角逗号，
       * 0.97.0 之前生成的），洗完变成 `这是 G3 的落盘验收.wav` —— **明明在列表里，却 404**。
       * 现在先拿 `generatedList()`（它只列"文件还在"的记录）精确比对，匹配不到才退回洗名字，
       * 这样老文件、怪名字、`name` 与 `file` 混着传都能对。
       */
      const wanted = String(args.sourceName).trim();
      const { file } = await resolveGeneratedName(wanted);
      const dir = generatedDir();
      if (!withinDir(dir, file)) return { ok: false, code: 400, error: '路径越界' };
      // 1.3.17：读盘前先查体积上限，防止大文件 OOM
      const st = await stat(file).catch(() => null);
      if (!st || !st.isFile()) return { ok: false, code: 404, error: `生成列表里没有 ${wanted}（可能已经被删了）` };
      if (st.size > MAX_UPLOAD_BYTES) {
        return { ok: false, code: 413, error: `源音频过大（${Math.round(st.size / 1048576)} MB > 上限 ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB）` };
      }
      sourceBuf = await readFile(file).catch(() => null);
      sourceLabel = basename(file);
      if (!sourceBuf) return { ok: false, code: 404, error: `生成列表里没有 ${wanted}（可能已经被删了）` };
    } else if (typeof args.source === 'string' && args.source.trim()) {
      // 1.3.17：纵深防御——本机绝对路径只开放给宿主内部工具（`allowLocalPath: true`），HTTP 入口不可达
      if (opts.allowLocalPath !== true) {
        return { ok: false, code: 400, error: 'HTTP /convert 仅允许传生成列表 sourceName 或上传音频字节；本机路径 source 仅开放给 tts_convert 工具' };
      }
      const path = String(args.source).trim();
      if (!/\.wav$/i.test(path)) return { ok: false, code: 400, error: '只收 wav（mp3 等以后再说）' };
      // 1.3.17：读盘前先查体积上限，防止大文件 OOM
      const st = await stat(path).catch(() => null);
      if (!st || !st.isFile()) return { ok: false, code: 404, error: `读不到 ${path}` };
      if (st.size > MAX_UPLOAD_BYTES) {
        return { ok: false, code: 413, error: `源音频过大（${Math.round(st.size / 1048576)} MB > 上限 ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB）` };
      }
      sourceBuf = await readFile(path).catch(() => null);
      if (!sourceBuf) return { ok: false, code: 404, error: `读不到 ${path}` };
      sourceLabel = basename(path);
    }
    if (!sourceBuf) {
      return { ok: false, code: 400, error: '没有源音频：`source`（本机路径）/ `sourceName`（生成列表）/ 直接上传，三选一' };
    }

    const keepAcoustic = (() => {
      const raw = args.keep_acoustic ?? args.keepAcoustic;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.min(3, Math.max(0, Math.round(n))) : 0;
    })();
    /*
     * 目标音色：**必须显式给**（或退回当前会话音色）。不给的话引擎会以为要设计模式、直接 400 ——
     * 变声的语义是"换成谁的声音"，没有"随便谁"这一档。
     */
    const voice = String(args.voice || '').trim() || String(cfg.voice || '').trim();
    if (!voice) return { ok: false, code: 400, error: '变声要一个目标音色（库里挑一个）' };

    convertBusy += 1;
    let made;
    try {
      // 1.3.17：遵守 BreezeTTS 全路径单路串行约束，包进 tts.enqueue 避免与播报/生成并发撞 409
      made = await tts.enqueue(() => tts.convert({
        source: sourceBuf,
        filename: sourceLabel,
        voice,
        // 源稿：唱歌时强烈建议给（不给稿，官方实测会把词听成别的）
        text: typeof args.text === 'string' ? args.text.trim() : '',
        keepAcoustic,
        temperature: args.temperature,
        topK: args.top_k,
        cfgScale: args.cfg_scale,
        seed: args.seed,
      }));
    } catch (error) {
      note('convert:error', `engine=${getTts().engine.id} ${(error && error.message) || error}`);
      // 失败也踢一次：引擎若是刚崩的，下一次点就自动拉起来了
      kickServer();
      return { ok: false, code: 502, error: String((error && error.message) || error) };
    } finally {
      convertBusy = Math.max(0, convertBusy - 1);
    }

    const raw = await readFile(made.file).catch(() => null);
    if (!raw) return { ok: false, code: 500, error: '转换完了却读不到缓存文件' };
    const durationMs = wavDurationMs(normalizeWav(raw));
    let saved = null;
    if (opts.save === true) {
      try {
        saved = await saveGeneratedWav({
          dir: generatedDir(),
          base: sanitizeGenName(String(args.name || `${sourceLabel.replace(/\.wav$/i, '')}-变声`), '变声'),
          buffer: raw,
          meta: {
            engineId: getTts().engine.id,
            engineKind: getTts().engine.kind,
            genMode: 'changer',
            voice,
            instructions: '',
            seed: numOrNull(made.params && made.params.seed),
            cfgScale: numOrNull(made.params && made.params.cfgScale),
            // G4：变声这次用的**转换参数**也是"这条记录的参数"——「再生成」要能原样复现，
            // 包括"源是哪一段"（`fromFile`）与 KEEP MELODY。没有 `fromFile`，回填后源那一格是空的，
            // 用户只能自己去列表里猜刚才用的是哪条。
            fromFile: sourceLabel,
            keepAcoustic,
            temperature: numOrNull(made.params && made.params.temperature),
            top_k: numOrNull(made.params && made.params.topK),
            style: {},
            text: typeof args.text === 'string' ? args.text.trim() : '',
            chars: String(args.text || '').length,
            ms: Number(made.ms) || 0,
            durationMs,
            source: opts.source === 'model' ? 'model' : 'user',
          },
        });
      } catch (error) {
        note('convert:save-fail', String((error && error.message) || error));
        return { ok: false, code: 500, error: String((error && error.message) || error) };
      }
      note('convert:save', `${saved.file} keep=${keepAcoustic} voice=${voice} bytes=${saved.bytes} duration=${durationMs}ms engine=${getTts().engine.id}`);
    }
    const entry = enqueueFile(saved ? saved.path : made.file, {
      text: `${sourceLabel} → ${voice}`,
      chars: 0,
      sessionId: opts.sessionId || '',
      turnHint: opts.turnHint,
    });
    note('convert:play', `${entry ? entry.id : '-'} ${saved ? 'saved' : 'preview'} keep=${keepAcoustic} duration=${durationMs}ms cached=${Boolean(made.cached)}`);
    return {
      ok: true,
      mode: saved ? 'saved' : 'preview',
      genMode: 'changer',
      engine: getTts().engine.id,
      engineKind: getTts().engine.kind,
      voice,
      keepAcoustic,
      source: sourceLabel,
      sourceBytes: sourceBuf.length,
      chars: String(args.text || '').length,
      ms: Number(made.ms) || 0,
      durationMs,
      cached: Boolean(made.cached),
      item: saved ? { ...saved, url: `${ROUTE_PREFIX}gen/${encodeURIComponent(saved.file)}` } : null,
      url: entry ? `${ROUTE_PREFIX}audio/${entry.id}.wav` : '',
      id: entry ? entry.id : '',
      dir: generatedDir(),
    };
  }

  /**
   * A5-1（1.3.0）：**音色设计**（描述 → 一把新嗓子），MiniMax 的 `/v1/voice_design`。
   *
   * 与其它生成档的三处不一样，写在代码里免得下次又混：
   *  1. **主产物是 `voice_id`**（可复用），音频只是它的试听；
   *  2. 试听音频实测是 **mp3**，所以落盘走 `saveGeneratedAudio`（按魔数定扩展名），
   *     `/gen/<name>.mp3` 与 `/audio/<id>` 都已按魔数发 content-type；
   *  3. **不进缓存**：每调一次就是一把新嗓子，命中旧缓存等于骗人（坑 31 的反面）。
   *
   * 落盘许可照旧：`save !== true` 时**只试听**——试听音频写进 `cache/`（会被 LRU 收走），
   * 不写用户的生成目录、不进列表。
   */
  async function runDesignVoice(input, opts = {}) {
    const cap = (getTts() && getTts().caps) || {};
    const prompt = String(input.prompt || '').trim();
    const previewText = String(input.text || '').trim();
    const maxPreview = Number(cap.previewMaxChars) || 500;
    if (!prompt) return { ok: false, code: 400, error: '设计音色需要一段描述（instructions：想让这把嗓子是什么样）' };
    if (!previewText) return { ok: false, code: 400, error: '设计音色要一段试听文本（text：让它念这句给你听）' };
    if (previewText.length > maxPreview) {
      return { ok: false, code: 413, error: `试听文本太长（${previewText.length} 字，这家上限 ${maxPreview}）` };
    }
    const started = Date.now();
    let made;
    try {
      made = await getTts().designVoice({ prompt, previewText });
    } catch (error) {
      note('design:error', `engine=${getTts().engine.id} ${(error && error.message) || error}`);
      return { ok: false, code: 502, error: String((error && error.message) || error) };
    }
    const ms = Date.now() - started;
    // 造出来就进清单（不然用户在下拉里找不到它）
    await rememberDesignedVoice(getTts().engine.id, made.voiceId);
    /*
     * 1.3.5：**造完要「激活」**。
     *
     * 官方对 `voice_generation` / `voice_cloning` 都有一句：「仅在成功用于语音合成后才可查询到」。
     * 我们 design 拿到的只是它自带的 `trial_audio`，**从没通过 `t2a_v2` 合成过** ——
     * 于是 `get_voice` 的 `voice_generation` 永远是空数组，「我的设计」组里也就什么都没有。
     * 这里用新 id 合成一句短话（几十字，几乎不计费），把它**真正落到官方库里**。
     * 失败只记 warn，不影响「音色已经造好」这件事。
     */
    let activated = false;
    try {
      await getTts().synthesize(cleanForSpeech(previewText).slice(0, 40) || '你好', { voice: made.voiceId });
      activated = true;
      note('design:activate', `voice=${made.voiceId} ok`);
    } catch (error) {
      note('design:activate-fail', `voice=${made.voiceId} ${(error && error.message) || error}`);
    }
    let saved = null;
    if (opts.save === true) {
      try {
        saved = await saveGeneratedAudio({
          dir: generatedDir(),
          base: sanitizeGenName(String(input.name || `音色-${String(made.voiceId).slice(-6)}`), '音色'),
          buffer: made.audio,
          ext: made.ext || '.mp3',
          normalize: false,
          meta: {
            engineId: getTts().engine.id,
            engineKind: getTts().engine.kind,
            genMode: 'design',
            voice: '',
            voiceId: made.voiceId,
            instructions: prompt,
            text: previewText,
            chars: previewText.length,
            ms,
            style: {},
            source: opts.source === 'model' ? 'model' : 'user',
          },
        });
      } catch (error) {
        note('design:save-fail', String((error && error.message) || error));
        return { ok: false, code: 500, error: String((error && error.message) || error) };
      }
      note('design:save', `${saved.file} voiceId=${made.voiceId} bytes=${saved.bytes} ms=${ms}`);
    }
    let playFile = '';
    if (saved) playFile = saved.path;
    else if (made.audio && made.audio.length) {
      // 只试听：落在 cache/ 里，不碰用户的生成目录（LRU 会收走）
      const key = createHash('sha1').update(`design|${made.voiceId}|${previewText}`).digest('hex').slice(0, 10);
      playFile = join(cacheDir, `design-${key}${made.ext || '.mp3'}`);
      await writeFile(playFile, made.audio).catch(() => { playFile = ''; });
    }
    const entry = opts.play === false || !playFile ? null : enqueueFile(playFile, {
      text: `音色 ${made.voiceId}`,
      chars: 0,
      sessionId: opts.sessionId || '',
      turnHint: opts.turnHint,
    });
    note('design:done', `voiceId=${made.voiceId} ext=${made.ext || '-'} bytes=${made.audio ? made.audio.length : 0} ms=${ms} saved=${Boolean(saved)} play=${entry ? entry.id : '-'}`);
    return {
      ok: true,
      mode: saved ? 'saved' : 'preview',
      genMode: 'design',
      engine: getTts().engine.id,
      engineKind: getTts().engine.kind,
      voice: '',
      voiceId: made.voiceId,
      activated,
      instructions: prompt,
      chars: previewText.length,
      ms,
      durationMs: 0,
      cached: false,
      item: saved ? { ...saved, url: `${ROUTE_PREFIX}gen/${encodeURIComponent(saved.file)}` } : null,
      url: entry ? `${ROUTE_PREFIX}audio/${entry.id}.wav` : '',
      id: entry ? entry.id : '',
      dir: generatedDir(),
    };
  }

  async function runGenerate(input, opts = {}) {
    const args = input && typeof input === 'object' ? input : {};
    const text = String(args.text || '').trim();
    if (!text) return { ok: false, code: 400, error: 'text 必填' };
    const cap = (getTts() && getTts().caps) || {};
    const limit = Number(cap.maxChars) || 2000;
    if (text.length > limit) return { ok: false, code: 413, error: `太长（${text.length} 字，这家上限 ${limit}）` };
    /*
     * 风格参数的两种形状都收（面板发嵌套 `style`，工具/speak 习惯平铺）：
     *   嵌套：`{ text, style: { emotion, speed, timbreWeights } }`
     *   平铺：`{ text, emotion, speed }`
     * 平铺的显式值盖住嵌套（`...args` 放后面）。**不在这里判"这家支不支持"** —— 那是 `sanitizeForEngine()` 的活。
     */
    const flat = { ...(args.style && typeof args.style === 'object' ? args.style : {}), ...args };
    const style = coerceStyle(flat);
    const base = activeRecord();
    const globalStyle = (base && base.style && typeof base.style === 'object') ? base.style : {};
    const overrides = { ...style };
    /*
     * B1（0.98.0）：模式解析交给 `lib/tts.mjs` 的纯函数（`spike/g0-g1-check.mjs` 直接测）。
     * 不传 `mode` → `auto` → 与 0.97.0 逐字一致；`design` 不兜会话音色（老 bug 的修法）。
     */
    const picked = resolveGenMode({
      mode: args.mode,
      voice: args.voice,
      fallbackVoice: voiceForSession(opts.sessionId || ''),
      instructions: typeof args.instructions === 'string' ? args.instructions : '',
      cfgScale: args.cfg_scale,
    });
    const genMode = picked.mode;
    if (genMode === 'direction' && !picked.voice) {
      return { ok: false, code: 400, error: '指挥模式需要一个音色：库里挑一个，或改成设计模式' };
    }
    /*
     * A5-1（1.3.0）：这家的「设计」是**独立端点**（描述 → 新 voice_id + 一段试听），
     * 不是"用描述合成一段音频"。判据只看能力表 `caps.designEndpoint`，不猜 kind
     * （引擎页当年按域名猜，域名一改就瞎 —— `06` 坑 23）。
     */
    if (genMode === 'design' && cap.designEndpoint === true) {
      return runDesignVoice(
        { prompt: picked.instructions, text, name: args.name },
        { save: opts.save === true, source: opts.source, sessionId: opts.sessionId, turnHint: opts.turnHint, play: opts.play },
      );
    }
    overrides.voice = picked.voice;
    if (picked.instructions) overrides.instructions = picked.instructions;
    else delete overrides.instructions;
    const genSeed = numOrNull(args.seed);
    if (genSeed !== null) overrides.seed = genSeed;
    const genScale = numOrNull(picked.cfgScale);
    if (genScale !== null) overrides.cfg_scale = genScale;
    // 云端不认本机音色名 → 合成前换一次（与播报同一条规则）
    overrides.voice = voiceForEngine(overrides.voice);
    /*
     * B2（0.99.0）：采样参数**只搬 snake 键**，转换与夹值统一由 `lib/tts.mjs` 的 `pickSampling()` 做
     * （`resolveParams()` 里调、`cacheKey()` 也从同一个地方取）—— 宿主不另立一套规则。
     */
    for (const key of SAMPLING_KEYS) {
      if (args[key] !== undefined && args[key] !== null && args[key] !== '') overrides[key] = args[key];
    }
    // 抽卡：`seeds` 去重后 1~4 个。**必须落盘** —— 不落盘就没有"挑"的对象。
    const seeds = Array.isArray(args.seeds)
      ? [...new Set(args.seeds.map((one) => numOrNull(one)).filter((one) => one !== null).map((one) => Math.round(one)))].slice(0, 4)
      : [];
    const ctx = {
      name: args.name,
      save: opts.save === true,
      source: opts.source,
      sessionId: opts.sessionId,
      turnHint: opts.turnHint,
      style,
      globalStyle,
      genMode,
      // G4a：批量生成要"全部落盘但一条都别播"——`undefined` 保持原来"落盘就播"的行为
      play: opts.play === false ? false : undefined,
    };
    if (seeds.length > 1) {
      if (ctx.save !== true) return { ok: false, code: 400, error: '抽卡要落盘：传 `save: true` 或换成单个 seed' };
      const made = [];
      for (const seed of seeds) {
        const one = await generateOne(text, { ...overrides, seed }, {
          ...ctx,
          // 每粒一个文件：`名字-s7` / `名字-s8`…（洗名字由 `saveGeneratedWav` 内部做）
          name: `${String(args.name || text.slice(0, 12))}-s${seed}`,
          // 抽卡**不自动播**：四粒一起进队列会吵成一团，面板里点哪条播哪条
          play: false,
        });
        if (!one.ok) return one;
        made.push({ ...one, seed });
      }
      note('gen:pick', `take=${made.length} seeds=${seeds.join(',')} chars=${text.length} mode=${genMode} engine=${getTts().engine.id}`);
      return {
        ok: true,
        genMode,
        take: made.length,
        items: made,
        play: null,
        chars: text.length,
        engine: getTts().engine.id,
        engineKind: getTts().engine.kind,
        voice: overrides.voice || '',
        style,
        dir: generatedDir(),
      };
    }
    const one = await generateOne(text, overrides, ctx);
    if (!one.ok) return one;
    return {
      ...one,
      genMode,
      engine: getTts().engine.id,
      engineKind: getTts().engine.kind,
      voice: overrides.voice || '',
      style,
      dir: generatedDir(),
    };
  }

  async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    // 兼容两种形态：完整路径 /voice-breeze/state，或 prefix 路由剥离前缀后的 /state
    let path = url.pathname;
    if (path === '/voice-breeze') path = '/';
    else if (path.startsWith('/voice-breeze/')) path = path.slice('/voice-breeze'.length);

    try {
      // 1.3.17：同源 / CSRF 拦截——存在 Origin 时必须与当前宿主同源；sec-fetch-site: cross-site 直接拒 403；
      // 本地测试夹具不带这两个头时放行。
      const secFetchSite = String((req.headers && req.headers['sec-fetch-site']) || '').trim().toLowerCase();
      if (secFetchSite === 'cross-site') {
        return sendJson(res, 403, { ok: false, error: 'forbidden: cross-site request' });
      }
      const reqOrigin = String((req.headers && req.headers.origin) || '').trim();
      if (reqOrigin) {
        const allowedOrigins = new Set();
        try {
          const configured = typeof ctx.webServer?.getOrigin === 'function' ? String(ctx.webServer.getOrigin() || '').trim() : '';
          if (configured) allowedOrigins.add(new URL(configured).origin.toLowerCase());
        } catch { /* ignore */ }
        const hostHdr = String((req.headers && req.headers.host) || '').trim();
        if (hostHdr) {
          try { allowedOrigins.add(new URL(`http://${hostHdr}`).origin.toLowerCase()); } catch { /* ignore */ }
          try { allowedOrigins.add(new URL(`https://${hostHdr}`).origin.toLowerCase()); } catch { /* ignore */ }
        }
        let parsedOrigin = '';
        try { parsedOrigin = new URL(reqOrigin).origin.toLowerCase(); } catch { parsedOrigin = ''; }
        if (!parsedOrigin || !allowedOrigins.has(parsedOrigin)) {
          return sendJson(res, 403, { ok: false, error: 'forbidden: origin mismatch' });
        }
      }

      /* ───────── （A4b）：列出某个 provider 的音色（MiniMax 有真接口，其余给预置清单） ───────── */
      if (path === '/engine/voices') {
        const wanted = String(url.searchParams.get('id') || '').trim();
        const provider = engineConfig().providers.find((one) => one && String(one.id) === wanted) || null;
        if (!provider) return sendJson(res, 404, { error: '没有这个 provider' });
        const kindName = coerceKind(provider.kind, provider.baseUrl);
        if (kindName === 'minimax') {
          const key = await readEngineKey(wanted);
          if (!key) return sendJson(res, 400, { error: '这条引擎还没有 key' });
          try {
            const base = String(provider.baseUrl || '').trim().replace(/\/+$/, '');
            // P1：MiniMax 的 `/v1/get_voice` **只认 POST**。
            // 以前这里写的是 GET → 真机回 `404 page not found`，于是：
            //   ① 清单永远拉不到（下拉里只剩手填过的那几个音色）；
            //   ② 探活把 404 当成"地址活着"，key 填错也不报警。
            // 现在 POST 为主，404/405 时退一次 GET（兼容只认 GET 的自建网关）。
            const url = `${base}/get_voice`;
            const askPost = () => fetch(url, {
              method: 'POST',
              headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
              body: JSON.stringify({ voice_type: 'all' }),
              signal: AbortSignal.timeout(8000),
            });
            let resp = await askPost();
            if (resp.status === 404 || resp.status === 405) {
              resp = await fetch(`${url}?voice_type=all`, {
                headers: { authorization: `Bearer ${key}` },
                signal: AbortSignal.timeout(8000),
              });
            }
            const data = await resp.json().catch(() => ({}));
            const pick = (arr, group) => (Array.isArray(arr) ? arr : [])
              .map((one) => ({
                id: String(one?.voice_id || '').trim(),
                name: String(one?.voice_name || one?.voice_id || '').trim(),
                /*
                 * A5-2（1.3.4）：把**音色描述**也带上。
                 * 复刻 / 设计出来的音色没有 `voice_name`（官方只给 `description: string[]`），
                 * 界面上只剩一串 `ttv-voice-2026…` —— 用户分不清哪个是哪个，删除也就无从下手。
                 */
                desc: String((Array.isArray(one?.description) ? one.description[0] : '') || '').trim(),
                group,
              }))
              .filter((one) => one.id);
            const items = [
              ...pick(data.system_voice, 'system'),
              ...pick(data.voice_cloning, 'cloning'),
              ...pick(data.voice_generation, 'generation'),
            ];
            note('engine:voice-list', `${wanted} ${items.length} 条 http=${resp.status} code=${data?.base_resp?.status_code ?? '-'}`);
            /*
             * 1.2.1：**拉到的清单要落进 provider**，否则生成页的音色下拉永远是空的。
             * 1.3.9（B2）：直接把**带分组的记录**交给 `rememberVoiceCatalogue()` ——
             * 以前这里先压成 id 数组、再单独塞一份 `voiceGroups`，两个写入口，坑就是这么来的。
             */
            const remembered = await rememberVoiceCatalogue(wanted, items).catch(() => 0);
            return sendJson(res, 200, { items, remembered, status: data?.base_resp || null });
          } catch (error) {
            return sendJson(res, 502, { error: String((error && error.message) || error) });
          }
        }
        // 其余厂商没有清单接口：把预置 + 用过的直接给出去
        const profile = voiceProfile(provider);
        return sendJson(res, 200, { items: profile.items.map((v) => ({ id: v, name: v, desc: '', group: 'preset' })) });
      }

      /* ───────── G1（0.96.0）：生成页。GET 列表 / 目录；POST 生成 · 改目录 · 重命名 · 删除 ───────── */
      /* ───────── 2026-11-18：手动启动引擎 ─────────
       * 用户要一个"自己点一下就能起引擎"的按钮（不必等模型调 speak）。
       * 幂等 + 防多开：`serverStarting` 闸门在 `kickServer()` 里，起过就 return；
       * `startServer()` 自己还有 spawn 节流（成功 3 分钟 / 失败 15 秒）。所以连点不会多开。
       */
      if (path === '/engine/start') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const kindNow = String((getTts() && getTts().engine && getTts().engine.kind) || '');
        if (kindNow !== 'breeze') {
          return sendJson(res, 400, { ok: false, error: '当前引擎不是本机 BreezeTTS，没有可启动的进程' });
        }
        if (isServerStarting()) {
          note('engine:start-manual', 'already-starting');
          return sendJson(res, 200, { ok: true, already: true, starting: true, up: false });
        }
        if (await breezeTts().healthy()) {
          note('engine:start-manual', 'already-up');
          return sendJson(res, 200, { ok: true, already: true, starting: false, up: true });
        }
        kickServer();
        note('engine:start-manual', 'spawn');
        return sendJson(res, 200, { ok: true, starting: true, up: false });
      }

      /* ───────── B3（1.0.0）：VOICE CHANGER ─────────
       * 两种投递方式，**都不用解析 multipart**：
       *  · `application/json`：`{ sourceName? | source?, voice, keep_acoustic, temperature, top_k,
       *    cfg_scale, seed, text?, name?, save? }` —— 面板「选列表里的一条」和工具传路径都走它；
       *  · 其它 content-type：**body 就是 wav 原始字节**，参数全在 query 上
       *    （`?voice=&keep=&temperature=&top_k=&cfg_scale=&seed=&text=&name=&filename=&save=`）
       *    —— 浏览器上传走它。宿主一行解析都不用写，客户端也只要 `fetch(url, { body: file })`。
       */
      if (path === '/convert') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const ctype = String(req.headers['content-type'] || '');
        let payload = {};
        let sourceBuffer = null;
        let sourceLabel = '';
        if (ctype.includes('application/json')) {
          payload = await readBody(req);
          // 1.3.17：封堵经 HTTP /convert 读取任意本机文件（source 仅开放给宿主内部工具 tts_convert）
          if (typeof payload.source === 'string' && payload.source.trim()) {
            if (!(typeof payload.sourceName === 'string' && payload.sourceName.trim())) {
              return sendJson(res, 400, { ok: false, error: 'HTTP /convert 仅允许传生成列表 sourceName 或上传音频字节；本机路径 source 仅开放给 tts_convert 工具' });
            }
          }
          delete payload.source;
        } else {
          try {
            sourceBuffer = await readRawBody(req, MAX_UPLOAD_BYTES);
          } catch (error) {
            return sendJson(res, 413, { ok: false, error: String((error && error.message) || error) });
          }
          const q = url.searchParams;
          const pick = (key) => (q.get(key) === null ? undefined : q.get(key));
          payload = {
            // 上传这条路没有 `sourceName`（源就是 body），也**不接受** `source` 路径 ——
            // 浏览器端不该有能力让宿主去读任意本机文件
            voice: pick('voice'),
            keep_acoustic: pick('keep'),
            temperature: pick('temperature'),
            top_k: pick('top_k'),
            cfg_scale: pick('cfg_scale'),
            seed: pick('seed'),
            text: pick('text'),
            name: pick('name'),
            save: pick('save') !== 'false',
            session: pick('session'),
          };
          sourceLabel = String(pick('filename') || 'upload.wav').slice(0, 120) || 'upload.wav';
          if (!sourceBuffer || !sourceBuffer.length) {
            return sendJson(res, 400, { ok: false, error: '没有收到音频字节' });
          }
        }
        const out = await runConvert(payload, {
          save: payload.save !== false,
          source: 'user',
          sourceBuffer,
          sourceLabel,
          sessionId: String(payload.session || ''),
        });
        if (!out.ok) return sendJson(res, out.code || 500, { ok: false, error: out.error });
        note('convert:done', `${out.mode} keep=${out.keepAcoustic} voice=${out.voice} src=${out.source} durationMs=${out.durationMs} bytes=${out.sourceBytes}`);
        return sendJson(res, 200, {
          ok: true,
          dir: out.dir,
          item: out.item,
          mode: out.mode,
          genMode: out.genMode,
          voice: out.voice,
          keepAcoustic: out.keepAcoustic,
          source: out.source,
          play: { id: out.id, url: out.url },
          chars: out.chars,
          ms: out.ms,
          durationMs: out.durationMs,
          cached: Boolean(out.cached),
          engine: out.engine,
        });
      }

      if (path === '/gen') {
        if (req.method === 'GET') return sendJson(res, 200, await generatedList());
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const body = await readBody(req);
        const action = String((body && body.action) || 'generate');
        const dir = generatedDir();

        if (action === 'dir') {
          const out = await setGeneratedDir(body && body.dir);
          const list = await generatedList();
          // 顺序要紧：`out` 放在后面，否则 `list` 里的 `ok:true` 会把"目录不可写"盖掉（自测抓到的）。
          return sendJson(res, out.ok ? 200 : 400, { ...list, ...out });
        }

        if (action === 'rename') {
          // 先判"有没有给"，再洗 —— `sanitizeGenName('')` 会回兜底名，用它判断"没给"会永远为假。
          const rawFrom = String(body?.from || '').trim();
          const rawTo = String(body?.to || '').trim();
          if (!rawFrom || !rawTo) return sendJson(res, 400, { ok: false, error: 'from / to 必填' });
          // `from` 是**引用已有文件**（不洗，走统一解析）；`to` 是**新建一个名字**（必须洗）
          const { file: src, name: fromName } = await resolveGeneratedName(rawFrom);
          const srcExt = /\.mp3$/i.test(fromName) ? '.mp3' : GEN_EXT;
          const to = sanitizeGenName(rawTo, '语音');
          const dst = join(dir, `${to}${srcExt}`);
          if (!withinDir(dir, src) || !withinDir(dir, dst)) return sendJson(res, 400, { ok: false, error: '路径越界' });
          if (existsSync(dst)) return sendJson(res, 409, { ok: false, error: `已经有 ${to}${srcExt}（不覆盖，换个名字）` });
          try {
            await rename(src, dst);
          } catch (error) {
            return sendJson(res, 404, { ok: false, error: `改不了名 ${fromName}：${(error && error.message) || error}` });
          }
          await updateGeneratedIndex(dir, (entries) => entries.map((one) => (one && one.file === fromName
            ? { ...one, name: to, file: `${to}${srcExt}` }
            : one)));
          note('gen:rename', `${fromName} → ${to}${srcExt}`);
          return sendJson(res, 200, await generatedList());
        }

        if (action === 'delete') {
          const rawName = String(body?.name || '').trim();
          if (!rawName) return sendJson(res, 400, { ok: false, error: 'name 必填' });
          // **不洗名字**：走统一解析，名字里带句读的老文件才删得掉
          const { file, name } = await resolveGeneratedName(rawName);
          if (!withinDir(dir, file)) return sendJson(res, 400, { ok: false, error: '路径越界' });
          // **不直接删干净**：挪到 `<dataDir>/gen-trash/`，用户后悔还找得回来（同场景删除的做法）。
          const trash = join(dataDir(), 'gen-trash');
          await mkdir(trash, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const srcExt = /\.mp3$/i.test(name) ? '.mp3' : GEN_EXT;
          const stamped = `${name.replace(/\.(wav|mp3)$/i, '')}-${stamp}${srcExt}`;
          try {
            await moveFileCrossDevice(file, join(trash, stamped));
          } catch (error) {
            return sendJson(res, 404, { ok: false, error: `删不掉 ${name}：${(error && error.message) || error}` });
          }
          /*
           * G5（1.0.9）：**把 mtime 改写成"现在"**。
           * `rename` 保留内容 mtime，于是垃圾桶里的 mtime 一直是"生成时刻" ——
           * 按它淘汰会先删"生成得早、昨天才删"的那些（`06` 坑 54）。
           * 顺手（异步）跑一次容量淘汰：不用 await —— "删除成功"不该被淘汰的 IO 拖慢或拖挂。
           */
          const now = new Date();
          await utimes(join(trash, stamped), now, now).catch(() => {});
          void pruneTrash('delete').catch(() => {});
          await dropGeneratedEntry(dir, name);
          note('gen:delete', `${name} → gen-trash/${stamped}`);
          return sendJson(res, 200, await generatedList());
        }

        /*
         * G5（1.0.9）：垃圾桶的两个动作。
         *  · `trash-empty`：**手动清空**（面板两下确认之后才发）—— 用户要的"我现在就要它空"；
         *  · `trash-prune`：手动跑一次容量淘汰（一般用不到：每次删除后自动淘汰已经跑过；
         *    留给"我刚把上限改小了，想立刻生效"）。
         */
        if (action === 'trash-empty') {
          const out = await emptyTrash();
          const list = await generatedList();
          // 结论字段放最后展开（`06` 坑 37：`{...list, ...out}` 会把 ok 盖掉）
          return sendJson(res, 200, { ...list, ...out });
        }
        if (action === 'trash-prune') {
          const out = await pruneTrash('manual');
          const list = await generatedList();
          return sendJson(res, 200, { ...list, ...out });
        }

        /*
         * G4a（1.0.8）：**批量生成** —— 一批文本逐条合成、逐条落盘，**一条都不自动播**。
         *
         * 为什么不自动播：N 条一起进队列会吵成一团（与抽卡同一条理由，B2 已定）。
         * 为什么不并发：引擎是单并发的（`10` §8 第 2 条），并发只会撞 409 然后串行，
         * 徒增重试与日志噪音 —— 这里就是老实排队。
         * 一条失败不打断后面（用户填了 10 行，第 3 行太长不该把 7 行一起废掉），
         * 失败明细逐条回给面板。
         */
        if (action === 'batch') {
          const raw = Array.isArray(body?.texts) ? body.texts : [body?.text ?? ''];
          const lines = raw
            .map((one) => String(one ?? '').trim())
            .filter(Boolean)
            .slice(0, 20);
          if (!lines.length) return sendJson(res, 400, { ok: false, error: '批量至少要一行文本' });
          const prefix = String(body?.namePrefix || body?.name || '').trim();
          const made = [];
          const failed = [];
          for (let i = 0; i < lines.length; i += 1) {
            // 每行都以"这条记录自己的 text"为准；`namePrefix` 给了就按序号命名，没给就取各自前 12 字
            const out = await runGenerate({
              ...body,
              text: lines[i],
              seeds: undefined,
              name: prefix ? `${prefix}-${i + 1}` : undefined,
            }, {
              sessionId: String(body?.session || ''),
              save: true,
              source: 'user',
              play: false,
            });
            if (!out.ok) {
              failed.push({ index: i, text: lines[i].slice(0, 40), error: out.error || `HTTP ${out.code || 500}` });
              continue;
            }
            made.push(out.item || null);
          }
          note('gen:batch', `take=${made.length} fail=${failed.length} chars=${lines.reduce((n, one) => n + one.length, 0)} engine=${getTts().engine.id}`);
          if (!made.length) {
            return sendJson(res, 502, { ok: false, error: `批量全部失败：${failed[0]?.error || '未知原因'}`, failed });
          }
          return sendJson(res, 200, {
            ok: true,
            dir: generatedDir(),
            take: made.length,
            items: made.filter(Boolean),
            failed,
            mode: 'saved',
            genMode: 'auto',
            play: null,
          });
        }

        /*
         * G4c（1.0.8）：**结果列表拖拽排序** —— 只改 `index.json` 的顺序，不动任何文件。
         *
         * 排序为什么落在宿主：列表顺序就是 index 的数组顺序（`generatedList()` 原样吐），
         * 客户端若能直接改那张表，就等于绕过 `lib/generated.mjs` 的落盘层（`10` §8 第 14 条）。
         * 这里只接受"文件名数组"，`reorderEntries()` 负责去重/丢弃不存在的/补齐剩下的。
         */
        if (action === 'reorder') {
          const order = Array.isArray(body?.order) ? body.order : null;
          if (!order) return sendJson(res, 400, { ok: false, error: 'order 必填（文件名数组）' });
          const next = await updateGeneratedIndex(dir, (entries) => reorderEntries(entries, order));
          note('gen:reorder', `${next.length} 条 · 前三个=${next.slice(0, 3).map((one) => one && one.file).join(',')}`);
          return sendJson(res, 200, await generatedList());
        }

        /* 生成：走与工具 `tts_generate` 同一条 `runGenerate()`。
         * 面板这一侧 `save` 默认 true（用户点「生成」就是在要文件）；`save:false` 时只试听不写盘。 */
        const out = await runGenerate(body, {
          sessionId: String((body && body.session) || ''),
          save: !(body && body.save === false),
          source: (body && body.source === 'model') ? 'model' : 'user',
        });
        if (!out.ok) return sendJson(res, out.code || 500, { ok: false, error: out.error });
        // B2：抽卡（`seeds` 2~4 个）—— 一批文件、**不自动播**，面板里点哪条播哪条
        if (Array.isArray(out.items)) {
          note('gen:done', `pick=${out.take} mode=${out.genMode || '-'} dir=${out.dir}`);
          return sendJson(res, 200, {
            ok: true,
            dir: out.dir,
            take: out.take,
            items: out.items,
            mode: out.items[0] ? out.items[0].mode : 'preview',
            genMode: out.genMode,
            voice: String(out.voice || ''),
            play: null,
            chars: out.chars,
            engine: out.engine,
          });
        }
        note('gen:done', `mode=${out.genMode || '-'} save=${out.mode} item=${out.item ? out.item.file : '-'} durationMs=${out.durationMs}`);
        return sendJson(res, 200, {
          ok: true,
          dir: out.dir,
          item: out.item,
          // 两个 `mode` 别混：`mode` = preview/saved（落不落盘，老契约）；
          // `genMode` = design/clone/direction/auto（这次用的是哪种生成模式）。
          mode: out.mode,
          genMode: out.genMode,
          voice: String(out.voice || ''),
          // A5-1（1.3.0）：设计档的主产物 —— 新音色的 id（其它档为空串）。
          // 面板用它显示"这把嗓子叫什么"，用户拿它去音色下拉或别处复用。
          voiceId: String(out.voiceId || ''),
          play: { id: out.id, url: out.url },
          chars: out.chars,
          ms: out.ms,
          durationMs: out.durationMs,
          // B2：命中缓存与否（验"同参数两次"与"改采样不该命中"都靠它）
          cached: Boolean(out.cached),
          engine: out.engine,
        });
      }

      /* G1：生成出来的音频（**只服务配置目录内的 wav**）。不进缓存、不受 LRU 淘汰。 */
      if (path.startsWith('/gen/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method' });
        let name = '';
        try {
          name = decodeURIComponent(path.slice('/gen/'.length));
        } catch {
          return sendJson(res, 400, { error: 'bad name' });
        }
        if (!/\.(wav|mp3)$/i.test(name)) return sendJson(res, 400, { error: '只出 wav / mp3' });
        if (/[\\/]/.test(name) || name.includes('..')) return sendJson(res, 400, { error: 'bad name' });
        const dir = generatedDir();
        const resolved = await resolveGeneratedName(name);
        if (!resolved.fromIndex) {
          const base = name.slice(0, -4);
          if (!base || sanitizeGenName(base, '') !== base) return sendJson(res, 400, { error: 'bad name' });
        }
        const file = resolved.file;
        if (!file || !withinDir(dir, file)) return sendJson(res, 400, { error: '路径越界' });
        const raw = await readFile(file).catch(() => null);
        if (!raw) return sendJson(res, 404, { error: '没有这个文件' });
        // 只有 wav 需要捋容器；mp3 原样发（按魔数给 content-type，别一律 audio/wav）
        const sniff = sniffAudioContainer(raw);
        const buf = sniff.ext === '.wav' || !sniff.ext ? normalizeWav(raw) : raw;
        const trimmed = raw.length - buf.length;
        const mime = sniff.mime && sniff.mime !== 'application/octet-stream' ? sniff.mime : 'audio/wav';
        const servedName = resolved.name || name;
        note('gen:serve', `${servedName} bytes=${buf.length}${trimmed > 0 ? ` trimmed=${trimmed}` : ''}`);
        return sendWav(req, res, buf, `gen:${servedName}`, mime);
      }

      /*
       * ───────── A5-2（1.3.3）：删除一把自己造的音色 ─────────
       *
       * `POST /voice-breeze/engine/voice {id, voiceId, voiceType}` → 打该 provider 的 `/v1/delete_voice`。
       * 三条硬约束：① 只删 `voice_cloning` / `voice_generation`（系统音色谁都不能删，官方限制）；
       * ② **删除不可恢复**，所以界面要两下确认（`10` §12）；③ 删成功后**本地 `voiceCatalogue` 也要剔除**，
       * 否则音色下拉里还留着一条已经死掉的 id，用户选它只会 404。
       */
      if (path === '/engine/voice') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const body = await readBody(req);
        const wanted = String(body?.id || '').trim();
        const voiceId = String(body?.voiceId || '').trim();
        const voiceType = String(body?.voiceType || '').trim();
        if (!wanted) return sendJson(res, 400, { ok: false, error: 'id 必填（哪一条引擎）' });
        if (!voiceId) return sendJson(res, 400, { ok: false, error: 'voiceId 必填' });
        const provider = engineConfig().providers.find((one) => one && String(one.id) === wanted);
        if (!provider) return sendJson(res, 404, { ok: false, error: '没有这个 provider' });
        const kindName = coerceKind(provider.kind, provider.baseUrl);
        if (kindName !== 'minimax') return sendJson(res, 400, { ok: false, error: '这家引擎不支持删除音色' });
        const solo = createTts({ cfg, cacheDir, logger: ctx.logger, provider: recordFor(provider) });
        try {
          const out = await solo.deleteVoice({ voiceId, voiceType });
          const conf = engineConfig();
          const target = conf.providers.find((one) => one && String(one.id) === wanted);
          if (target && Array.isArray(target.voiceCatalogue)) {
            // 1.3.9（B2）：记录形状是 `{id, group, desc}`，删的时候按 id 过滤；分组自动跟着走
            target.voiceCatalogue = normalizeCatalogue(target.voiceCatalogue)
              .filter((one) => one.id !== out.voiceId);
            target.voiceGroups = catalogueGroups(target.voiceCatalogue);
            cfg.engine = { ...conf, providers: conf.providers };
            await persist();
          }
          note('engine:voice-delete', `id=${wanted} voice=${out.voiceId} type=${out.voiceType}`);
          return sendJson(res, 200, { ok: true, ...out });
        } catch (error) {
          note('engine:voice-delete-fail', `id=${wanted} voice=${voiceId} ${(error && error.message) || error}`);
          return sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
        }
      }

      /* ───────── （A2）/ （A3）：引擎切换。GET 看快照；POST 改 active / fallbackEngine / providers ───────── */
      if (path === '/engine') {
        if (req.method === 'GET') return sendJson(res, 200, await engineSnapshot());
        if (req.method === 'POST') {
          const body = await readBody(req);
          let changed = false;
          if (Array.isArray(body.providers)) {
            const prev = engineConfig().providers;
            const next = [];
            for (const raw of body.providers) {
              const id = String(raw?.id || '').trim();
                  if (!id || id === 'breeze') continue;
                  const baseUrl = String(raw?.baseUrl || '').trim();
                  const before = prev.find((one) => one && String(one.id) === id);
                  const entry = normalizeProvider(raw, before, { requireHttpUrl: true, fillDefaultVoice: true });
                  if (!entry) continue;
              next.push(entry);
              // key 进凭据库（拿不到才落 keys/<id>.txt）；**绝不进 state.json、也绝不回显**
              // 1.3.17：更新已有 provider 且 baseUrl 的 origin 变化、未提供新 apiKey 时，清掉旧密钥（防改 baseUrl 窃取旧 Key）
              const urlOriginOf = (u) => { try { return new URL(String(u || '')).origin.toLowerCase(); } catch { return ''; } };
              const hasNewKey = typeof raw?.apiKey === 'string' && Boolean(raw.apiKey.trim());
              const prevOrigin = before ? urlOriginOf(before.baseUrl) : '';
              const nextOrigin = urlOriginOf(baseUrl);
              if (hasNewKey) {
                await writeEngineKey(id, raw.apiKey);
              } else if (raw?.removeKey === true) {
                await deleteEngineKey(id);
              } else if (before && prevOrigin !== nextOrigin) {
                await deleteEngineKey(id);
                note('engine:key-cleared-on-url-change', `id=${id} from=${prevOrigin || '-'} to=${nextOrigin || '-'}`);
              }
            }
            // 整组替换时，被删掉的 provider 连 key 一起清掉（避免留下孤儿凭据）
            for (const gone of prev) {
              if (gone && !next.some((one) => one.id === gone.id)) await deleteEngineKey(gone.id);
            }
            cfg.engine = { ...engineConfig(), providers: next };
            changed = true;
          }
          if (typeof body.active === 'string') {
            const wanted = body.active.trim() || 'breeze';
            const known = wanted === 'breeze' || engineConfig().providers.some((one) => one.id === wanted);
            if (known) {
              cfg.engine = { ...engineConfig(), active: wanted };
              changed = true;
            }
          }
          if (typeof body.fallbackEngine === 'string') {
            const fb = body.fallbackEngine.trim();
            const known = !fb || fb === 'breeze' || engineConfig().providers.some((one) => one.id === fb);
            if (known) {
              cfg.engine = { ...engineConfig(), fallbackEngine: fb };
              changed = true;
            }
          }
          if (changed) {
            await persist();
            rebuildTts();
            note('engine:switch', `active=${engineConfig().active} fallback=${engineConfig().fallbackEngine || '-'} keyBackend=${credentialsService() ? 'credentials' : 'file'}`);
          }
          return sendJson(res, 200, await engineSnapshot());
        }
      }

      /* ───────── F8（1.3.13）：唤醒词检测 ─────────
       * 三条很薄的接口，**不碰播报链**：
       *  · `GET  /wake/status`            → 装没装 / 词是什么 / worker 起没起（客户端画小点用它）
       *  · `POST /wake/pcm?session=`      → **body 就是 16 kHz 单声道 PCM16 小端字节**（约 10 KB/320 ms），
       *    命中回 `{ok:true, hit:true, keyword}`，否则 `{ok:true, hit:false}`
       *  · `POST /wake/reset?session=`    → 丢掉这个会话的流（换会话 / 重新开始听 / 长时间没声音）
       * 为什么用裸字节而不是 WAV 或 base64：这一条**每秒要发三次**，多一层包装就是三倍的解析开销；
       * 与 `/convert` 的"裸字节 + query 参数"是同一个先例。
       */
      if (path === '/wake/status') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method' });
        // 与 `/state.wakeStatus` **同一份**快照（1.3.14 起收口，见 `wakeSnapshot()`）
        return sendJson(res, 200, wakeSnapshot());
      }

      if (path === '/wake/pcm') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        if (!cfg.wake.enabled) {
          // 关了就直接丢音频（客户端那边理论上也停了麦克风，这里是第二道闸）
          return sendJson(res, 200, { ok: true, hit: false, disabled: true });
        }
        // 第一次真要听之前，把盘上的唤醒词设置与关键词文件对齐一次
        // （开机后 `cfg.wake.word` 来自 state.json，而关键词文件可能是上一版留下的）
        ensureWakeKeywords();
        const session = String(url.searchParams.get('session') || 'default').slice(0, 80);
        let buffer = null;
        try {
          buffer = await readRawBody(req, 512 * 1024);
        } catch (error) {
          return sendJson(res, 413, { ok: false, hit: false, error: String((error && error.message) || error) });
        }
        if (!buffer || !buffer.length) return sendJson(res, 400, { ok: false, hit: false, error: '没有收到音频字节' });
        const { root, modelDir } = wakePaths();
        wakeSpotter.kwsDir = root;
        wakeSpotter.modelDir = modelDir || '';
        try {
          const hits = await wakeSpotter.push(session, buffer);
          if (!hits.length) return sendJson(res, 200, { ok: true, hit: false });
          // 命中：**这里只回答"听见了"**，收话/转写/提交全在客户端（音频不落盘、不进账目）
          return sendJson(res, 200, { ok: true, hit: true, keyword: hits[0].keyword, hits });
        } catch (error) {
          const message = String((error && error.message) || error);
          // 失败不致命：这一小段没听见而已，下一段照旧（`10` §1 第一条底线）
          if (!wakeSpotter.error) wakeSpotter.error = message;
          return sendJson(res, 200, { ok: false, hit: false, error: message });
        }
      }

      if (path === '/wake/reset') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const session = String(url.searchParams.get('session') || 'default').slice(0, 80);
        wakeSpotter.reset(session);
        return sendJson(res, 200, { ok: true });
      }

      /*
       * F8：**下载唤醒模型**（面板那张卡上的按钮）。
       * 与 `/wake/pcm` 一样是"做一件事就回"，进度由 `/wake/status` 的 `model.job` 反映 ——
       * 下载本身是后台任务，绝不让请求挂着等 4.8 MB。
       */
      if (path === '/wake/model') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        if (install.wakeJob.state === 'running') return sendJson(res, 200, { ok: true, running: true, model: wakeModelStatus() });
        const st = wakeModelStatus();
        if (st.installed) return sendJson(res, 200, { ok: true, installed: true, model: st });
        const body = await readBody(req).catch(() => ({}));
        void runWakeInstall({ baseUrl: body && body.baseUrl });
        return sendJson(res, 200, { ok: true, started: true, model: wakeModelStatus() });
      }

      /*
       * 1.3.20：统一组件体检与一键安装/验收路由（面板「安装」页与工具 `tts_setup_status` 共用同一份真相）。
       */
      if (path === '/setup/status') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method' });
        return sendJson(res, 200, await setupSnapshot());
      }

      if (path === '/install/probe') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const hardware = await probeHardware();
        const recommend = recommendTiers(hardware.vramGb);
        const disks = Array.isArray(hardware.disks) ? hardware.disks : [];
        const nonC = disks.find((d) => d.drive && d.drive.toUpperCase() !== 'C:' && Number(d.freeGb) >= 10);
        const anyOk = nonC || disks.find((d) => d.drive && Number(d.freeGb) >= 10) || disks[0];
        const drive = (anyOk && anyOk.drive) ? anyOk.drive.replace(/[\\/]+$/, '') : 'D:';
        const suggestedDir = `${drive}\\BreezeTTS`;
        return sendJson(res, 200, { ok: true, hardware, recommend, tiers: TTS_TIERS, suggestedDir });
      }

      if (path === '/install/start') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const body = await readBody(req);
        if (body?.nonCommercialConfirmed !== true && body?.acceptNonCommercial !== true) {
          return sendJson(res, 400, { ok: false, error: '请先勾选确认：模型权重仅用于个人 / 研究 / 非商业用途' });
        }
        const dir = String(body?.dir || '').trim();
        const tier = String(body?.tier || 'q8_0').trim();
        if (!TTS_TIERS[tier]) {
          return sendJson(res, 400, { ok: false, error: `未知权重档位：${tier}` });
        }
        const check = validateInstallDir(dir, tier);
        if (!check.ok) {
          return sendJson(res, 400, { ok: false, error: check.problems.join('；'), problems: check.problems, warnings: check.warnings });
        }
        if (body?.localProgram) {
          const pErr = validateInstallPathValue(body.localProgram, '本地程序包路径');
          if (pErr.length) return sendJson(res, 400, { ok: false, error: pErr.join('；'), problems: pErr });
        }
        if (body?.localWeights) {
          const wErr = validateInstallPathValue(body.localWeights, '本地权重路径');
          if (wErr.length) return sendJson(res, 400, { ok: false, error: wErr.join('；'), problems: wErr });
        }
        if (install.isInstalling()) return sendJson(res, 200, { ok: true, running: true, job: { ...install.installJob } });
        // 1.3.22：POST /install/start 显式字段白名单，拒绝远程自定义下载 URL（仅允许本地环回测试夹具）
        const customUrls = [];
        if (body?.programUrl !== undefined && body?.programUrl !== '') customUrls.push(body.programUrl);
        if (body?.weightsUrl !== undefined && body?.weightsUrl !== '') customUrls.push(body.weightsUrl);
        if (Array.isArray(body?.weightsUrls)) {
          for (const u of body.weightsUrls) {
            if (u !== undefined && u !== '') customUrls.push(u);
          }
        }
        for (const u of customUrls) {
          if (!isLoopbackUrl(u)) {
            return sendJson(res, 400, { ok: false, error: 'HTTP /install/start 禁止传入远程自定义下载地址' });
          }
        }
        install.setInstalling(true);
        const voicePreset = PRESET_VOICES[String(body?.voicePreset || '')] ? String(body.voicePreset) : '';
        Object.assign(install.installJob, {
          state: 'running',
          phase: '排队中',
          percent: 0,
          received: 0,
          total: 0,
          error: '',
          message: '',
          dir,
          tier,
          startedAt: Date.now(),
          finishedAt: 0,
          voicePreset,
        });
        const installOpts = {
          dir,
          tier,
          voicePreset,
          source: typeof body?.source === 'string' ? body.source : undefined,
          localProgram: typeof body?.localProgram === 'string' ? body.localProgram : undefined,
          localWeights: typeof body?.localWeights === 'string' ? body.localWeights : undefined,
          nonCommercialConfirmed: Boolean(body?.nonCommercialConfirmed === true || body?.acceptNonCommercial === true),
          autoStart: body?.autoStart,
          startWaitMs: body?.startWaitMs,
          ...(body?.programUrl ? { programUrl: String(body.programUrl) } : {}),
          ...(body?.weightsUrl ? { weightsUrl: String(body.weightsUrl) } : {}),
          ...(Array.isArray(body?.weightsUrls) ? { weightsUrls: body.weightsUrls.map(String) } : {}),
        };
        void runInstall(installOpts);
        note('install:start', `via=http dir=${dir} tier=${tier}`);
        return sendJson(res, 200, { ok: true, started: true, job: { ...install.installJob }, warnings: check.warnings });
      }

      if (path === '/install/cancel') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const had = install.cancelInstall();
        return sendJson(res, 200, { ok: true, cancelled: had });
      }

      if (path === '/install/test') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const body = await readBody(req);
        const sessionId = String((body && body.session) || '');
        const directPlay = Boolean(body && body.directPlay === true);
        const ready = getTts().engine.kind === 'breeze'
          ? await breezeTts().ensureServer(Number(cfg.startWaitMs) || 90000)
          : await getTts().healthy();
        if (!ready) {
          const inst = await installState();
          const reason = getTts().engine.kind !== 'breeze'
            ? `${getTts().engine.label || getTts().engine.id} 不可用，请检查引擎配置与 API Key`
            : (inst.state === 'missing' ? 'BreezeTTS2 尚未安装' : 'BreezeTTS2 启动失败或未响应');
          return sendJson(res, 200, { ok: false, status: 'error', reason });
        }
        const presetLabel = cfg.voicePreset && PRESET_VOICES[cfg.voicePreset] ? PRESET_VOICES[cfg.voicePreset].label : '';
        const text = presetLabel
          ? `声音测试通过。当前使用的是出厂音色：${presetLabel}。`
          : '声音测试通过。听得到我说话，就说明语音播报已经准备好了。';
        if (directPlay) {
          try {
            const lead = cfg.multiVoice ? leadSpeaker() : null;
            const rawVoice = lead ? (lead.voice || '') : voiceForSession(sessionId);
            const chosenVoice = voiceForEngine(rawVoice);
            const synthOpts = {};
            if (chosenVoice) synthOpts.voice = chosenVoice;
            if (lead && lead.tone) synthOpts.instructions = lead.tone;
            const got = await withEngineFallback((inst) => inst.enqueue(() => inst.synthesize(text, synthOpts)));
            if (!got || !got.file) {
              return sendJson(res, 200, { ok: false, status: 'error', chars: 0, reason: '引擎未返回有效音频文件' });
            }
            const seq = nextSeq();
            const id = `${seq}-${createHash('sha1').update(`test|${text}|${Date.now()}`).digest('hex').slice(0, 8)}`;
            const entry = {
              id,
              seq,
              kind: 'test',
              turn: 0,
              file: got.file,
              text,
              chars: text.length,
              ms: Number(got.ms) || 0,
              cached: Boolean(got.cached),
              session: sessionId,
              pieceGroup: '',
              pieceIndex: 0,
              pieceCount: 0,
              chunks: [],
              done: true,
              error: '',
              wake: null,
            };
            remember(entry);
            const audioUrl = `${ROUTE_PREFIX}audio/${entry.id}.wav`;
            note('install:test', `via=http direct=1 id=${entry.id} cached=${entry.cached ? 1 : 0} ms=${entry.ms}`);
            return sendJson(res, 200, {
              ok: true,
              status: 'ok',
              direct: true,
              id: entry.id,
              url: audioUrl,
              chars: entry.chars,
              ms: entry.ms,
              cached: entry.cached,
              text,
            });
          } catch (error) {
            const reason = String((error && error.message) || error || '合成失败');
            note('install:test', `via=http direct=1 error=${reason}`);
            return sendJson(res, 200, { ok: false, status: 'error', direct: true, chars: 0, reason });
          }
        }
        const one = await speakOnce({ text }, sessionId);
        const okTest = one.status === 'queued' || one.status === 'starting';
        note('install:test', `via=http status=${one.status}`);
        return sendJson(res, 200, {
          ok: okTest,
          status: okTest ? 'ok' : 'error',
          direct: false,
          id: one.id || '',
          url: '',
          chars: one.chars || 0,
          reason: one.reason || '',
        });
      }

      if (path === '/wake/verify') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method' });
        const model = wakeModelStatus();
        const sherpaDir = findSherpaDir(wakeSpotter.moduleDir);
        if (!model.installed) {
          return sendJson(res, 200, { ok: false, sherpaFound: Boolean(sherpaDir), modelInstalled: false, workerReady: false, keywords: [], error: '唤醒模型尚未下载完整' });
        }
        if (!sherpaDir) {
          return sendJson(res, 200, { ok: false, sherpaFound: false, modelInstalled: true, workerReady: false, keywords: [], error: '未检测到 sherpa-onnx-node 运行时（请在 DSH 插件管理开启官方语音输入插件）' });
        }
        try {
          // 1.3.21：KWS 进程已就绪且关键词文件存在时直接 ping，避免把正常监听的 worker 误重启。
          if (!wakeSpotter.ready || !existsSync(wakeSpotter.keywordsPath())) {
            setWakeWordSynced(false);
            ensureWakeKeywords();
          }
          const pong = await wakeSpotter.ping(5000);
          return sendJson(res, 200, {
            ok: Boolean(pong && pong.ok),
            sherpaFound: true,
            modelInstalled: true,
            workerReady: Boolean(pong && pong.ready),
            keywords: (pong && pong.keywords) || [],
            error: '',
          });
        } catch (error) {
          return sendJson(res, 200, {
            ok: false,
            sherpaFound: true,
            modelInstalled: true,
            workerReady: false,
            keywords: [],
            error: String((error && error.message) || error),
          });
        }
      }

      /*
       * 1.3.9（A2）：**诊断导出**。
       * `GET /diag?lines=40` → text/plain（直接看/复制）；
       * `GET /diag?save=1` → 写一份 `<dataDir>/diag-<时间戳>.txt`，回 `{ok, file, chars}`。
       * 面板「选项」页那张「诊断」卡就是点这个。
       */
      /*
       * 1.3.24（第 4B 批）：**界面词典**（只读）。`GET /locale?lang=zh|en` → 插件目录 `locale/<lang>.json` 原文。
       * 只认白名单 'zh' / 'en'（所以 `../etc` 之类穿越串根本进不了文件系统）；首次读盘后进内存缓存，
       * 改词典要重启宿主才会换（与 ESM 只加载一次同一口径）。
       */
      if (path === '/locale') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method' });
        const lang = String(url.searchParams.get('lang') || '');
        if (lang !== 'zh' && lang !== 'en') {
          return sendJson(res, 400, { ok: false, error: "lang must be 'zh' or 'en'" });
        }
        let body = localeCache.get(lang);
        if (body === undefined) {
          try {
            const text = await readFile(join(LOCALE_DIR, `${lang}.json`), 'utf8');
            body = JSON.stringify(JSON.parse(text));
            localeCache.set(lang, body);
          } catch (error) {
            return sendJson(res, 500, { ok: false, error: `locale/${lang}.json: ${String((error && error.message) || error)}` });
          }
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
        });
        return res.end(body);
      }

      if (path === '/diag') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method' });
        const lines = Number(url.searchParams.get('lines')) || 40;
        const text = diagReport({ lines });
        if (url.searchParams.get('save') === '1') {
          const file = join(dataDir(), `diag-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
          try {
            await mkdir(dataDir(), { recursive: true });
            await writeFile(file, text, 'utf8');
          } catch (error) {
            return sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
          }
          note('diag:save', `file=${basename(file)} chars=${text.length}`);
          return sendJson(res, 200, { ok: true, file, chars: text.length });
        }
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(text);
      }

      if (path === '/state') {
        let appliedMicMuteMs = 0;
        if (req.method === 'POST') {
          const body = await readBody(req);
          let dirty = false;
          if (typeof body.enabled === 'boolean') {
            cfg.enabled = body.enabled;
            dirty = true;
          }
          // /：旧页面可能还发 firstSentence / summary，统一落到「摘要」(auto)
          const wantedFallback = (body.fallback === 'firstSentence' || body.fallback === 'summary')
            ? 'auto'
            : body.fallback;
          if (FALLBACKS.has(wantedFallback)) {
            cfg.fallback = wantedFallback;
            dirty = true;
          }
          if (typeof body.voice === 'string') {
            cfg.voice = body.voice.trim();
            // 界面手选音色时同步「出厂预设」记账——选了 girl/boy 就记它，选别的就清空。
            // 不同步的后果：重启后启动自举会把用户手选的嗓子顶回旧预设（实测过一次）。
            cfg.voicePreset = Object.prototype.hasOwnProperty.call(PRESET_VOICES, cfg.voice) ? cfg.voice : '';
            // 同时写进「这个会话」的记忆：切到别的会话再切回来，还是这个音色
            if (typeof body.session === 'string' && body.session) {
              cfg.sessions[body.session] = { voice: cfg.voice };
            }
            dirty = true;
          }
          if (body.strength && STRENGTHS[body.strength]) {
            cfg.strength = body.strength;
            dirty = true;
          }
          if (typeof body.toneInstructions === 'string' && body.toneInstructions.trim()) {
            cfg.toneInstructions = body.toneInstructions.trim();
            dirty = true;
          }
          if (typeof body.multiVoice === 'boolean') {
            cfg.multiVoice = body.multiVoice;
            // 多音色只决定「谁来说」，不再顺手改「说什么」（设计准则的两个正交维度）。
            // 首次点「多音色扮演」时由客户端自己带上 narrationMode:'script'，其余情况尊重用户选择。
            if (body.multiVoice) cfg.fallback = 'roleplay';
            dirty = true;
          }
          if (typeof body.scene === 'string') {
            if (setActiveScene(body.scene)) {
              invalidateCardCaches();
              note('scene:switch', body.scene || '_default');
              dirty = true;
            }
          }
          if (body.narrationMode === 'script' || body.narrationMode === 'adapted') {
            cfg.narrationMode = body.narrationMode;
            dirty = true;
          }
          if (Number.isFinite(body.segmentGapMs) && body.segmentGapMs >= 0) {
            cfg.segmentGapMs = Number(body.segmentGapMs);
            dirty = true;
          }
          if (Number.isFinite(body.bufferSeconds) && body.bufferSeconds >= 0) {
            cfg.bufferSeconds = Number(body.bufferSeconds);
            dirty = true;
          }
          // 操作面板——选项放哪 + 浮层位置
          if (typeof body.controlsInPanel === 'boolean') {
            cfg.controlsInPanel = body.controlsInPanel;
            dirty = true;
          }
          // 1.3.24：界面语言（auto / zh / en；非法值回落 auto）
          if (Object.prototype.hasOwnProperty.call(body, 'locale')) {
            const nextLocale = normLocale(body.locale);
            if (cfg.locale !== nextLocale) {
              cfg.locale = nextLocale;
              dirty = true;
            }
          }
          // 播报音量（0~1；面板里的常驻滑块写这一个字段）
          if (Number.isFinite(body.volume)) {
            cfg.volume = clampVolume(body.volume);
            dirty = true;
          }
          // 1.0.9：垃圾桶容量上限（字节；0 = 不限）。改小之后**立刻**淘汰一次，
          // 否则要等下一次删除才生效，用户会觉得"改了没用"。
          // T5：片长（0 或 20~400）。**1.3.15 起停用**——字段照旧收（老客户端/程序化调用不报错），
          // 但 `chunkMaxChars()` 恒定返回 0，所以"写进去也不生效"；`/state` 回的也是 0。
          if (Number.isFinite(body.chunkChars) && body.chunkChars >= 0) {
            cfg.chunkChars = Math.min(400, Math.round(Number(body.chunkChars)));
            dirty = true;
          }
          if (Number.isFinite(body.trashMaxBytes) && body.trashMaxBytes >= 0) {
            cfg.trashMaxBytes = Math.round(Number(body.trashMaxBytes));
            dirty = true;
            void pruneTrash('config').catch(() => {});
          }
          // 出厂音色预设（'girl' / 'boy' / ''）——只管记账，真正的切换走 tts_preset
          if (typeof body.voicePreset === 'string') {
            const want = body.voicePreset.trim();
            cfg.voicePreset = Object.prototype.hasOwnProperty.call(PRESET_VOICES, want) ? want : '';
            dirty = true;
          }
          /*
           * 1.3.8：播报音色池 —— `all` / `mine` / `system`。
           * 只影响"下拉里列什么"，**不改当前嗓子**（所以这里不碰 cfg.voice，也不清缓存）。
           */
          // F8（1.3.13）：唤醒设置（部分更新）。换词要**重启 KWS worker** ——
          // 关键词是 init 时读进模型的，没有热换接口（`lib/kws.mjs` 的 `restart()`）。
          if (body.wake && typeof body.wake === 'object') {
            // 1.3.17：kwsDir 路径边界校验（拒绝 UNC 网络路径与明显 Windows 系统目录）
            if (typeof body.wake.kwsDir === 'string' && body.wake.kwsDir.trim()) {
              const badKwsDir = unsafeUserDirReason(body.wake.kwsDir);
              if (badKwsDir) return sendJson(res, 400, { ok: false, error: `wake.kwsDir 不合法：${badKwsDir}` });
            }
            const before = normWake(cfg.wake);
            const next = normWake({ ...before, ...body.wake }, before);
            const wordChanged = next.word !== before.word;
            // 顺序要紧：**先写词、写不成就不改状态** —— 否则会出现"界面说要听 A、worker 其实在听 B"
            // 这种最难查的错位（状态与行为各说一套）。写不成时保留旧词，只记一条日志。
            if (wordChanged) {
              const out = applyWakeWord(next.word);
              if (!out.ok) {
                note('wake:word-unsupported', `word=${next.word} reason=${out.reason}`);
                next.word = before.word;
              }
            }
            cfg.wake = next;
            wakeSpotter.threshold = next.threshold;
            dirty = true;
            note('wake:set', `enabled=${next.enabled} word=${next.word} mode=${next.mode} submit=${next.submit} threshold=${next.threshold}`);
            if (!next.enabled) wakeSpotter.stop();
          }
          if (typeof body.voicePool === 'string' && VOICE_POOLS.has(body.voicePool.trim())) {
            cfg.voicePool = body.voicePool.trim();
            dirty = true;
            note('voice:pool', cfg.voicePool);
          }
          /*
           * 1.3.9（F2）：**手动静音**（面板那个「静音 10 秒」按钮走这里）。
           * `micMuteMs` 是"从现在起静音多少毫秒"，0 = 立刻解除；**不落盘**（重启自然解除）。
           * 同时支持 `muteOnMic` / `micHoldMs` 两个持久旋钮（那是"自动"那一半）。
           */
          if (Number.isFinite(body.micMuteMs)) {
            const ms = Math.max(0, Math.min(600000, Number(body.micMuteMs)));
            appliedMicMuteMs = ms;
            runtime.micMutedUntil = ms > 0 ? Date.now() + ms : 0;
            note('mic:mute-manual', `${ms}ms`);
          }
          if (typeof body.muteOnMic === 'boolean') {
            cfg.muteOnMic = body.muteOnMic;
            dirty = true;
            note('mic:auto', cfg.muteOnMic ? 'on' : 'off');
          }
          if (Number.isFinite(body.micHoldMs)) {
            cfg.micHoldMs = Math.max(500, Math.min(20000, Math.round(Number(body.micHoldMs))));
            dirty = true;
          }
          if (body.panel && Number.isFinite(body.panel.x) && Number.isFinite(body.panel.y)) {
            cfg.panel = { x: Math.round(Number(body.panel.x)), y: Math.round(Number(body.panel.y)) };
            dirty = true;
          }
          if (dirty) await persist();
        }
        const voiceUp = await getTts().healthy();
        // 1.3.17：云端探活可能耗时数秒，若本次 POST 刚开启了手动静音，按探活返回时刻对齐窗口，避免返回时已过期
        if (appliedMicMuteMs > 0) runtime.micMutedUntil = Date.now() + appliedMicMuteMs;
        return sendJson(res, 200, {
          enabled: cfg.enabled,
          fallback: cfg.fallback,
          voice: voiceForSession(url.searchParams.get('session') || ''),
          strength: cfg.strength,
          multiVoice: Boolean(cfg.multiVoice),
          narrationMode: cfg.narrationMode,
          scene: (() => { const info = listScenes(); return { active: activeSceneId() || '_default', ids: info.ids }; })(),
          castSize: readCast().length,
          // B3（1.0.0）：变声进行中（面板据此标"忙"、把播报按钮按下去）
          converting: convertBusy > 0,
          // 2026-11-18：面板要判断"该不该显示『启动引擎』" ——
          // 只有本机 breeze + 端点没起来时才显示，所以把 kind 也交出去
          engineKind: String((getTts() && getTts().engine && getTts().engine.kind) || 'breeze'),
          engineStarting: Boolean(isServerStarting()),
          segmentGapMs: Number(cfg.segmentGapMs) >= 0 ? Number(cfg.segmentGapMs) : 500,
          // T5：长播报切片片长。**1.3.15 起停用**，这里报的是**实际生效值**（恒 0）——
          // 别报 `cfg.chunkChars`：盘上可能还留着 90，报出去就成了「界面说在切、其实没切」。
          chunkChars: chunkMaxChars(),
          bufferSeconds: Number(cfg.bufferSeconds) >= 0 ? Number(cfg.bufferSeconds) : 2,
          controlsInPanel: Boolean(cfg.controlsInPanel),
          locale: normLocale(cfg.locale),
          volume: clampVolume(cfg.volume),
          voicePreset: String(cfg.voicePreset || ''),
          // F8（1.3.13）：唤醒设置 + KWS 实时状态（客户端据此画 dock 小点、判断能不能开）
          wake: normWake(cfg.wake),
          // 1.3.14：与 `/wake/status` 同一份快照 —— **必须**带 `installed`，客户端的开麦守卫读它
          wakeStatus: wakeSnapshot(),
          // 1.3.9（F2）：录音静音 —— 面板据此画按钮的"静音中"状态
          micMuted: Date.now() < runtime.micMutedUntil,
          micMuteMs: Math.max(0, runtime.micMutedUntil - Date.now()),
          muteOnMic: Boolean(cfg.muteOnMic),
          micHoldMs: Number(cfg.micHoldMs) || 2500,
          panel: {
            x: Number.isFinite(cfg.panel && cfg.panel.x) ? Number(cfg.panel.x) : 0,
            y: Number.isFinite(cfg.panel && cfg.panel.y) ? Number(cfg.panel.y) : 0,
          },
          toneInstructions: cfg.toneInstructions,
          instructions: cfg.instructions,
          cfgScale: cfg.cfgScale,
          voiceUp,
          // （A3）：客户端据 `engine.kind/voiceMode` 决定音色下拉还列不列本机音色（`15` §4.9）
          /*
           * 1.3.7：**云端引擎的音色也交出去**。
           *
           * 以前这里只给 `id/kind/label/voiceMode`，于是 dock 的音色下拉在云端下只能写一句
           * 「音色在面板「引擎」页里选」—— 用户要换嗓子得先开面板、翻页签、找下拉，三步。
           * 而 `/engine` 快照里早就有 `items`（拉清单 + 用过的 + 预置），只是没走这条最短路径。
           *
           * 现在带上 `items`（当前引擎自己的音色 id 列表，最多 400）、`voiceGroups`（我的 / 系统，
           * 让「我的」排在前面 —— 328 条系统音色会把刚造的那把压到最后一位，`logs/192`）
           * 与 `defaultVoice`（标记"引擎默认"那一项）。`voiceMode==='manual'` 时 `items` 为空，
           * 客户端仍然显示原来那句指路，行为不变。
           */
          engine: {
            id: getTts().engine.id,
            kind: getTts().engine.kind,
            label: getTts().engine.label,
            voiceMode: activeVoiceProfile().voiceMode,
            /*
             * 1.3.9（A3 / B2）：这一段改成读 `voicePoolSummary()` —— 与 `tts_state`、诊断共用一份实现。
             * 以前它是内联的，模型看不到池子；而且分组的来源散在三处（记录 / voiceGroups / 现算）。
             * 现在：`items` = **当前池**里能选的那些，`pools` = 三个池的计数，
             * `voiceGroups` = 从记录派生的两组 id（老客户端照旧能读），`poolFallback` = 空池回退标志。
             */
            ...(() => {
              const summary = voicePoolSummary();
              return {
                items: summary.items,
                voiceGroups: summary.groups,
                defaultVoice: summary.defaultVoice,
                voicePool: summary.pool,
                poolFallback: summary.fallback,
                pools: summary.counts,
                currentInPool: summary.currentInPool,
                catalogueSize: summary.catalogueSize,
              };
            })(),
          },
          starting: isServerStarting(),
          pending: pendingLines.length,
          lastError: getTts().lastError,
          // 最近一次"该念却没念成"（`{at, reason, count, sample}`），界面据此提示
          voiceFailure: runtime.lastVoiceFailure,
          baseUrl: cfg.baseUrl,
          maxChars: effectiveMaxChars(),
          install: await installState(),
          installJob: { state: install.installJob.state, phase: install.installJob.phase, percent: install.installJob.percent, error: install.installJob.error },
        });
      }

      if (path === '/voices') {
        const items = await listVoices();
        return sendJson(res, 200, { current: cfg.voice, items });
      }

      // 账目条目的对外形状（/pending 与 /turn 共用）
      function mapLedgerEntry(e) {
        return {
          id: e.id,
          seq: e.seq,
          text: e.text,
          chars: e.chars,
          ms: e.ms,
          turn: e.turn ?? 0,
          kind: e.kind || '',
          pauseMs: e.pauseMs || 0,
          // T5：客户端靠这个判断"下一片是不是同一段的续片"（续片不插气口）
          pieceGroup: e.pieceGroup || '',
          pieceIndex: e.pieceIndex || 0,
          url: e.pauseMs ? '' : `${ROUTE_PREFIX}audio/${e.id}.wav`,
        };
      }

      if (path === '/pending') {
        const session = url.searchParams.get('session') || '';
        const sinceRaw = url.searchParams.get('since');
        // 1.3.9（F2）：静音窗口**两条分支都要带** —— 刷新页面后的第一拍也要知道"现在该不该闭嘴"
        const micState = () => ({
          micMuted: Date.now() < runtime.micMutedUntil,
          micMuteMs: Math.max(0, runtime.micMutedUntil - Date.now()),
        });
        if (sinceRaw === null) return sendJson(res, 200, { seq: getSeq(), items: [], ...micState() });
        const since = Number(sinceRaw) || 0;
        const items = [...ledger.values()]
          // session 为空的条目是"广播"（提问/审批提醒，拿不到会话 id 时），任何会话都该收到；
          // 1.3.21：directPlay 试听条目（kind === 'test'）由点击端直接拉取播放，不进入 /pending 轮询队列
          .filter((e) => e.seq > since && e.kind !== 'test' && (!session || e.session === session || !e.session))
          .sort((a, b) => a.seq - b.seq)
          .map(mapLedgerEntry);
        /*
         * 1.3.9（F2）：**静音窗口**随每次轮询带给客户端（500 ms 一次，正好够快）。
         * 客户端拿到 true 就 `pause()` 当前那段，false 就续播 —— 不丢条目、不重新合成。
         * 老宿主/老客户端都没有这个字段：读不到就当 false（不静音），行为与以前一致。
         */
        return sendJson(res, 200, { seq: getSeq(), items, ...micState() });
      }

      // 消息尾部的重播按钮用 —— 按 messageId 找到那一轮的账目
      /*
       * 1.2.4：**「重播最新一轮」的答案由宿主给**。
       *
       * 以前客户端自己从 `/pending?since=0` 里取"最后一条"，再按它的 `turn` 分组 ——
       * 而面板生成的音频（`kind:'gen'`）也在账目里、`turn` 常常是 0（它不属于任何回合），
       * 于是"重播最新一轮"变成"把 turn=0 的全部音频从头放一遍"（用户听到生成过的十几条依次播）。
       * 现在：只认 `kind:'speech'` 的最后一条；它的 `turn>0` 就把同一 turn 的播报一起给，
       * 否则只给这一条。找不到就回空数组，让客户端说"没有可重播的语音"。
       */
      if (path === '/replay') {
        const session = url.searchParams.get('session') || '';
        const mine = [...ledger.values()]
          .filter((e) => (!session || e.session === session))
          .sort((a, b) => a.seq - b.seq);
        const speeches = mine.filter((e) => (e.kind || 'speech') === 'speech' && !e.pauseMs);
        const last = speeches[speeches.length - 1];
        if (!last) return sendJson(res, 200, { turn: 0, session, seq: getSeq(), items: [], reason: 'no-speech' });
        const turn = Number(last.turn) || 0;
        const items = (turn > 0
          ? mine.filter((e) => Number(e.turn) === turn && ((e.kind || 'speech') !== 'gen') && e.kind !== 'test')
          : [last])
          .map(mapLedgerEntry);
        note('replay', `session=${session.slice(0, 8)} kind=speech turn=${turn} items=${items.length}`);
        return sendJson(res, 200, { turn, session, seq: getSeq(), items });
      }

      if (path === '/turn') {
        const message = url.searchParams.get('message') || '';
        const recorded = messageTurn.get(message);
        if (!recorded) {
          return sendJson(res, 404, { error: 'unknown message', message, items: [] });
        }
        // 以"这条消息自己所属的会话"为准，不信任调用方传的 session（换窗口后两者会不一致）
        const turn = recorded.turn;
        const session = recorded.session;
        const items = [...ledger.values()]
          .filter((e) => Number(e.turn) === turn && (!session || e.session === session))
          .sort((a, b) => a.seq - b.seq)
          .map(mapLedgerEntry);
        return sendJson(res, 200, { turn, session, seq: getSeq(), items });
      }

      /*
       * **客户端时间线回传**。
       *
       * 起因：同一段音频会被"整段拉两遍"，但浏览器那边发生了什么（同一个 `<audio>` 重拉？
       * 还是队列里真有两份、起了两个元素？）在宿主日志里完全看不到 —— 只有 `audio:serve` 两行。
       * 客户端现在把 `play / loadstart / end / error` 四类事件各写一行到这里，落到 `events.log` 的 `client:` 前缀下。
       * 只收一行短文本、限速 40 行/10 秒，防刷。
       */
      if (path === '/client-log' && req.method === 'POST') {
        const body = await readBody(req);
        const now = Date.now();
        if (now - runtime.clientLogWindow.at > 10000) runtime.clientLogWindow = { at: now, count: 0 };
        const incoming = Array.isArray(body?.lines)
          ? body.lines.slice(0, 30)
          : [body?.msg ?? body?.line ?? ''];
        let accepted = 0;
        for (const rawLine of incoming) {
          if (runtime.clientLogWindow.count >= 40) break;
          const msg = String(rawLine || '').replace(/[\r\n]+/g, ' ').slice(0, 200);
          if (!msg) continue;
          runtime.clientLogWindow.count += 1;
          note('client', msg);
          accepted += 1;
        }
        return sendJson(res, 200, { ok: true, accepted });
      }

      if (path === '/say' && req.method === 'POST') {
        const body = await readBody(req);
        const out = await speakOnce(body, body?.session || '');
        return sendJson(res, out.status === 'error' ? 502 : 200, out);
      }

      // ─────  期 2：角色卡 / 场景管理（面板用） ─────
      if (path === '/cards') {
        if (req.method === 'POST') {
          const body = await readBody(req);
          const file = body.file === 'cast' ? 'cast.json' : body.file === 'persona' ? 'persona.md' : '';
          if (!file) return sendJson(res, 400, { ok: false, error: 'invalid-file' });
          const text = String(body.text ?? '');
          const bytes = Buffer.byteLength(text, 'utf8');
          if (text.length > CARD_WRITE_MAX) {
            return sendJson(res, 400, { ok: false, error: 'too-large', limit: CARD_WRITE_MAX });
          }
          if (file === 'cast.json') {
            const reason = castShapeError(text);
            if (reason) return sendJson(res, 400, { ok: false, error: 'invalid-cast', detail: reason });
          }
          const target = String(body.target || 'global');
          let dir;
          if (target === 'global') {
            dir = dataDir();
          } else if (target.startsWith('scene:')) {
            const id = target.slice('scene:'.length);
            if (!isSafeSceneId(id)) return sendJson(res, 400, { ok: false, error: 'invalid-scene' });
            dir = await ensureScene(id);
          } else {
            return sendJson(res, 400, { ok: false, error: 'invalid-target' });
          }
          const out = join(dir, file);
          await backupOnce(out);
          await atomicWriteText(out, text);
          invalidateCardCaches();
          note('cards:save', `${target}/${file} bytes=${bytes}`);
          return sendJson(res, 200, { ok: true, target, file, bytes });
        }

        const target = url.searchParams.get('target') || '';
        if (target) {
          let dir;
          if (target === 'global') {
            dir = dataDir();
          } else if (target.startsWith('scene:')) {
            const id = target.slice('scene:'.length);
            if (!isSafeSceneId(id)) return sendJson(res, 400, { ok: false, error: 'invalid-scene' });
            dir = sceneDirOf(id);
          } else {
            return sendJson(res, 400, { ok: false, error: 'invalid-target' });
          }
          const readOne = async (name) => {
            const file = join(dir, name);
            try {
              const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
              return { path: file, text, bytes: info.size, mtime: info.mtimeMs };
            } catch {
              return { path: file, text: '', bytes: 0, mtime: 0, missing: true };
            }
          };
          return sendJson(res, 200, {
            ok: true,
            target,
            persona: await readOne('persona.md'),
            cast: await readOne('cast.json'),
            limits: { personaMax: CARD_WRITE_MAX, personaInjectMax: PERSONA_MAX_CHARS },
          });
        }

        const { ids } = listScenes();
        const activeId = activeSceneId();
        const scenes = [];
        for (const id of ids) {
          const dir = sceneDirOf(id);
          const sizeOf = async (name) => {
            try { return (await stat(join(dir, name))).size; } catch { return 0; }
          };
          let castCount = 0;
          try {
            const parsed = JSON.parse(String((await readFile(join(dir, 'cast.json'), 'utf8')) || '{}'));
            const raw = Array.isArray(parsed) ? parsed : parsed?.characters;
            castCount = Array.isArray(raw) ? raw.length : 0;
          } catch { /* 没有或坏了都算 0 */ }
          scenes.push({
            id,
            active: id === activeId,
            personaBytes: await sizeOf('persona.md'),
            castBytes: await sizeOf('cast.json'),
            castCount,
          });
        }
        let globalInfo = { path: join(dataDir(), 'persona.md'), bytes: 0, mtime: 0 };
        try {
          const info = await stat(globalInfo.path);
          globalInfo = { ...globalInfo, bytes: info.size, mtime: info.mtimeMs };
        } catch { /* 还没有全局卡 */ }
        return sendJson(res, 200, {
          ok: true,
          active: activeId || '_default',
          global: globalInfo,
          scenes,
          limits: { personaMax: CARD_WRITE_MAX, personaInjectMax: PERSONA_MAX_CHARS },
        });
      }

      if (path === '/scenes' && req.method === 'POST') {
        const body = await readBody(req);
        const action = String(body.action || '');
        const before = listScenes().ids;
        const wasActive = activeSceneId();

        if (action === 'create') {
          const id = String(body.id || '').trim();
          if (!isSafeSceneId(id)) return sendJson(res, 400, { ok: false, error: 'invalid-id' });
          if (before.includes(id)) return sendJson(res, 409, { ok: false, error: 'exists' });
          await ensureScene(id);
          setActiveScene(id); // 新建即设为当前：用户点"新建"就是要用这一局
          invalidateCardCaches();
          note('scene:create', id);
          return sendJson(res, 200, { ok: true, active: activeSceneId(), ids: listScenes().ids });
        }

        if (action === 'rename') {
          const id = String(body.id || '');
          const newId = String(body.newId || '').trim();
          if (!isSafeSceneId(id) || id === '_default') return sendJson(res, 400, { ok: false, error: 'invalid-id' });
          if (!before.includes(id)) return sendJson(res, 404, { ok: false, error: 'not-found' });
          if (!isSafeSceneId(newId)) return sendJson(res, 400, { ok: false, error: 'invalid-new-id' });
          if (before.includes(newId)) return sendJson(res, 409, { ok: false, error: 'exists' });
          await rename(sceneDirOf(id), sceneDirOf(newId));
          if (wasActive === id) setActiveScene(newId);
          else if (wasActive === '_default' || !wasActive) setActiveScene('');
          invalidateCardCaches();
          note('scene:rename', `${id} → ${newId}`);
          return sendJson(res, 200, { ok: true, active: activeSceneId() || '_default', ids: listScenes().ids });
        }

        if (action === 'delete') {
          const id = String(body.id || '');
          if (!isSafeSceneId(id) || id === '_default') return sendJson(res, 400, { ok: false, error: 'invalid-id' });
          if (!before.includes(id)) return sendJson(res, 404, { ok: false, error: 'not-found' });
          await mkdir(trashDir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const moved = join(trashDir, `${id}-${stamp}`);
          await rename(sceneDirOf(id), moved);
          if (wasActive === id) setActiveScene('');
          invalidateCardCaches();
          note('scene:delete', `${id} → _trash/${id}-${stamp}`);
          return sendJson(res, 200, { ok: true, active: activeSceneId() || '_default', ids: listScenes().ids, trash: moved });
        }

        if (action === 'activate') {
          const id = String(body.id || '');
          if (id !== '_default' && !isSafeSceneId(id)) return sendJson(res, 400, { ok: false, error: 'invalid-id' });
          if (!setActiveScene(id === '_default' ? '' : id)) return sendJson(res, 404, { ok: false, error: 'not-found' });
          invalidateCardCaches();
          note('scene:switch', id);
          return sendJson(res, 200, { ok: true, active: activeSceneId() || '_default', ids: listScenes().ids });
        }

        return sendJson(res, 400, { ok: false, error: 'unknown-action' });
      }

      if (path === '/open' && req.method === 'POST') {
        const body = await readBody(req);
        const target = String(body.target || '');
        const root = dataDir();
        let dir;
        if (target === 'data') dir = root;
        else if (target === 'scenes') dir = join(root, 'scenes');
        else if (target === 'cache') dir = join(root, 'cache');
        // G5（1.0.9）：垃圾桶 —— 面板那行「打开垃圾桶」用（它在 dataDir 之内，走的是普通校验）
        else if (target === 'gen-trash') dir = trashDirPath();
        // G1：生成页的「在文件夹中显示」——输出目录可能在 dataDir 之外（用户自己填的），
        // 所以这里**只认 generatedDir() 本身**，不接受任何拼出来的子路径。
        else if (target === 'generated') dir = generatedDir();
        else if (target.startsWith('scene:')) {
          const id = target.slice('scene:'.length);
          if (!isSafeSceneId(id)) return sendJson(res, 400, { ok: false, error: 'invalid-scene' });
          dir = sceneDirOf(id);
        } else {
          return sendJson(res, 400, { ok: false, error: 'invalid-target' });
        }
        // 双保险：拼出来的路径必须还在 dataDir 之内（防 `..` 之类的手滑）。
        // G1 例外：生成页的输出目录**允许在 dataDir 之外**（用户自己填的），但只认 `generatedDir()` 这一个值，
        // 不接受任何拼出来的子路径 —— 也就是说这里放行的仍然是"配置里的那个目录"，不是任意路径。
        if (target !== 'generated' && !withinDir(root, dir)) return sendJson(res, 400, { ok: false, error: 'outside-data-dir' });
        await mkdir(dir, { recursive: true });
        try {
          const opener = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
          const child = spawn(opener, [dir], { detached: true, stdio: 'ignore' });
          child.on('error', (err) => {
            note('open:folder-error', `${dir} ${(err && err.message) || err}`);
          });
          child.unref();
          note('open:folder', dir);
          return sendJson(res, 200, { ok: true, path: dir });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        }
      }

      /*
       * G6：**把一段 wav 发给浏览器**，支持 Range，并留下"这次到底发了什么"。
       *
       * 为什么非改不可：原来一律 `accept-ranges: none` + 200 全量。媒体元素要跳读时
       * （缓冲不足、解码器重置、Chrome 自己决定重开），拿不到 206 就只能**从 0 再来一次** ——
       * 用户听到的就是"播到一半刺啦一下、然后重来 / 变长"。实测证据：同一条音频被整段拉了两次，
       * 两次相隔 8.2 s，而那段播放时长比音频本身长 8 s。
       * 现在：`accept-ranges: bytes` + 正经的 206 / 416，媒体栈要哪段给哪段。
       *
       * 同时留痕：请求进来记 `audio:req <tag> range=…`；正常写完记 `audio:send`；
       * **连接在写完之前就断了**记 `audio:abort`（这行是"浏览器中途放弃"的直接证据，以前完全没有）。
       */
      /**
       * 给浏览器的整段音频（A5-1 起也发 mp3）。
       *
       * `mime` 必须由**数据本身**决定，不能一律 `audio/wav` —— 音色设计的试听音频实测是 MP3，
       * 标成 wav 浏览器就按 PCM 解，出来是杂音（`06` 坑 25 / 56 同一类错）。
       */
      function sendWav(req, res, buf, tag, mime = 'audio/wav') {
        const total = buf.length;
        const rangeRaw = String((req.headers && req.headers.range) || '').trim();
        let status = 200;
        let start = 0;
        let end = total - 1;
        let unsatisfiable = false;
        if (rangeRaw) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(rangeRaw);
          if (m) {
            if (m[1] === '' && m[2] !== '') {
              // `bytes=-N`：最后 N 字节
              const n = Number(m[2]);
              start = Math.max(0, total - n);
              end = total - 1;
            } else if (m[1] !== '') {
              start = Number(m[1]);
              end = m[2] === '' ? total - 1 : Number(m[2]);
            }
            if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) unsatisfiable = true;
            else {
              status = 206;
              end = Math.min(end, total - 1);
            }
          }
          // 语法不认识（多段 range 等）：按 RFC 可以忽略 Range、直接给整段
        }
        note('audio:req', `${tag} range=${rangeRaw || '-'}`);
        if (unsatisfiable) {
          note('audio:req-reject', `${tag} 416 range=${rangeRaw} total=${total}`);
          res.writeHead(416, {
            'content-range': `bytes */${total}`,
            'cache-control': 'no-store',
            'accept-ranges': 'bytes',
          });
          return res.end();
        }
        const body = status === 206 ? buf.subarray(start, end + 1) : buf;
        // `typeof` 兜一层：自测用的假 res 没有 `.on`（没这一层，spike 里直接 TypeError）
        if (typeof res.on === 'function') {
          res.on('close', () => {
            // `writableFinished` 为假 = 没写完就断了 —— "浏览器中途放弃"的硬证据
            if (!res.writableFinished) note('audio:abort', `${tag} total=${total} status=${status}`);
          });
        }
        const headers = {
          'content-type': mime,
          'content-length': body.length,
          'cache-control': 'no-store',
          'accept-ranges': 'bytes',
        };
        if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${total}`;
        res.writeHead(status, headers);
        if (req.method === 'HEAD') return res.end();
        res.end(body);
        note('audio:send', `${tag} status=${status} bytes=${body.length}${status === 206 ? ` of=${total}` : ''}`);
      }

      if (path.startsWith('/audio/')) {
        const id = path.slice('/audio/'.length).replace(/\.wav$/, '');
        const entry = ledger.get(id);
        if (!entry) return sendJson(res, 404, { error: 'unknown audio id' });

        /** 整段给药：带 content-length，浏览器知道自己拿到了多少，不会在任何中间态上瞎猜。 */
        const serveFile = async (why) => {
          const raw = await readFile(entry.file).catch(() => null);
          if (!raw) return sendJson(res, 404, { error: 'audio file missing' });
          /*
           * **无条件**过一遍 normalizeWav。
           *
           * 根因找到了：MiniMax 在每个 WAV 的 `data` 块**后面**又写了一个 `AIGC` 块
           * （1078 字节 JSON 元数据，合规水印）。桌面播放器读到 `data` 长度就停，所以本地听着是干净的；
           * 浏览器会把 `data` 之后那 1086 字节继续当音频解，于是尾部（以及每段收尾）出现刺耳呲拉声。
           *
           * `normalizeWav()` 对"只有 fmt + data"的标准文件**原样返回**（缓存里 374 个文件里 366 个原样不动，
           * 只有 8 个 MiniMax 产出的被裁剪），所以这里可以无条件调，不必看引擎类型。
           */
          /*
           * A5-1（1.3.0）：**账目里现在可能躺着 mp3**（音色设计的试听音频就是 mp3）。
           * 所以这里不再一律 `normalizeWav` + `audio/wav`，而是按魔数决定：
           * 是 wav 才捋容器、按 `sniff.mime` 报 content-type；认不出才退回老行为。
           */
          const sniff = sniffAudioContainer(raw);
          const isWav = sniff.ext === '.wav' || !sniff.ext;
          const buf = isWav ? normalizeWav(raw) : raw;
          const trimmed = isWav ? raw.length - buf.length : 0;
          const mime = sniff.mime && sniff.mime !== 'application/octet-stream' ? sniff.mime : 'audio/wav';
          note('audio:serve', `${id} ${why} bytes=${buf.length}${trimmed > 0 ? ` trimmed=${trimmed}` : ''}${isWav ? '' : ` mime=${mime}`}`);
          return sendWav(req, res, buf, `${id}:${why}`, mime);
        };

        // ① 已完成（含缓存命中）：整段给出去，带 content-length，浏览器可 seek
        if (entry.done && entry.file) return serveFile('file');

        // ② 合成失败：明确告诉客户端，别让它等一个永远不来的流
        if (entry.done) return sendJson(res, 502, { error: entry.error || 'synthesis failed' });

        /*
         * ③ ：**云端引擎不再走 chunked**。
         *
         * 用户实测：MiniMax 那几轮播到一半和收尾处有刺耳呲拉声，但同一份缓存文件在本地播放器里是干净的。
         * 差别就在这里 —— 云端本来就是"整段返回"，我们却把它伪装成流式发给浏览器：
         * 分块响应没有 content-length，浏览器对"还不知道总长的 WAV"处理方式各异
         * （MiniMax 的 WAV 里还带一个 LIST/INFO 附加块），于是尾部被解成杂音。
         * 现在云端一律**等合成完成 → 带 content-length 整段给**，与本机缓存文件完全一致。
         * 真正需要边生成边播的只有本机 BreezeTTS（它的 wav 头本来就是占位长度，适合流式）。
         */
        if (getTts().engine.kind !== 'breeze') {
          const deadline = Date.now() + Math.max(20000, Number(getTts().engine.timeoutMs) || 120000);
          while (!entry.done && Date.now() < deadline) {
            await new Promise((resolve) => {
              entry.wake = resolve;
              setTimeout(resolve, 150);
            });
          }
          if (entry.done && entry.file) return serveFile('waited');
          if (entry.done) return sendJson(res, 502, { error: entry.error || 'synthesis failed' });
          return sendJson(res, 504, { error: 'synthesis timeout' });
        }

        // ④ 本机引擎：正在流式合成，边到边写（chunked），浏览器边下边播
        note('audio:serve', `${id} stream`);
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'cache-control': 'no-store',
          'accept-ranges': 'none',
        });
        entry.readers = (entry.readers || 0) + 1;
        let written = 0;
        try {
          for (;;) {
            while (written < entry.chunks.length) {
              const chunk = entry.chunks[written];
              written += 1;
              try {
                res.write(chunk);
              } catch {
                return res.end();
              }
            }
            if (entry.done) break;
            await new Promise((resolve) => {
              entry.wake = resolve;
              setTimeout(resolve, 250);
            });
          }
          return res.end();
        } finally {
          entry.readers = Math.max(0, (entry.readers || 1) - 1);
          releaseEntryChunks(entry);
        }
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      const msg = String((error && error.message) || error);
      const status = Number.isInteger(error && error.status) && error.status >= 400 && error.status < 600
        ? error.status
        : 500;
      if (status >= 500) {
        getTts().lastError = msg;
        ctx.logger?.warn?.(`${TAG} 路由异常: ${msg}`);
      }
      // 1.3.17：防止响应头已发或流已结束后再 writeHead 触发 ERR_HTTP_HEADERS_SENT
      if (!res.headersSent && !res.writableEnded) {
        return sendJson(res, status, { ok: false, error: msg });
      }
      try { if (typeof res.destroy === 'function') res.destroy(); } catch { /* ignore */ }
    }
  }

  function clearVoicesCache() {
    voicesCache = { at: 0, items: [], loaded: false };
  }

  return {
    handler,
    sendJson,
    readRawBody,
    readBody,
    listVoices,
    clearVoicesCache,
    generatedDir,
    setGeneratedDir,
    wavDurationMs,
    resolveGeneratedName,
    generatedList,
    trashDirPath,
    trashMaxBytes,
    trashStats,
    pruneTrash,
    emptyTrash,
    dropGeneratedEntry,
    enqueueFile,
    samplingMeta,
    generateOne,
    runConvert,
    runDesignVoice,
    runGenerate,
  };
}

/**
 * 1.3.24（第 4B 批）：界面语言归一化。只认 'zh' / 'en' / 'auto'，其余（含大小写不符、undefined）一律回落 'auto'。
 * 同一个函数供 `persist()` / `restore()` / `POST /state` / `GET /state` 使用，保证盘上与出站永远是合法值。
 */
export const LOCALE_CHOICES = Object.freeze(['auto', 'zh', 'en']);
export function normLocale(value) {
  return value === 'zh' || value === 'en' ? value : 'auto';
}
