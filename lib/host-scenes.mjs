/**
 * lib/host-scenes.mjs — 场景、角色卡与音色表文件层
 *
 * 从 host.mjs 拆出（1.3.22 / 第 4A 批）：管理 scenes/、persona.md、characters/*.md、cast.json 与 tone.txt。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, stat, rename, unlink, copyFile } from 'node:fs/promises';
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, extname, resolve } from 'node:path';
import { withinDir, runSerialByPath, atomicWriteFile } from './generated.mjs';
import { resolveCardLiterals } from './host-speech.mjs';

export function createSceneManager(deps) {
  const { cfg, dataDir, numOrNull, note, hashText } = deps;

  /**
   * 场景（一局剧本）。`~/.dsh/voice-breeze/scenes/<场景>/{persona.md,cast.json,config.json}`
   * `index.json` 只记"当前是哪一局"。**scenes/ 不存在时，继续读根目录**，行为与旧版完全一致。
   */
  const scenesDir = join(dataDir(), 'scenes');
  function readJsonFile(path) {
    try { return JSON.parse(String(readFileSync(path, 'utf8') || '')); } catch { return null; }
  }
  function listScenes() {
    const indexPath = join(scenesDir, 'index.json');
    const index = readJsonFile(indexPath);
    const fromDisk = [];
    try {
      for (const entry of readdirSync(scenesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) fromDisk.push(entry.name);
      }
    } catch { /* 没有 scenes 目录 */ }
    const listed = Array.isArray(index?.scenes) ? index.scenes.map((item) => String(item.id || item)).filter(Boolean) : [];
    // 修：**只认磁盘上真的存在的目录**。
    // 以前是 `[...listed, ...fromDisk]` 取并集，于是 index.json 里的旧条目会被并回来：
    // 删掉的场景一直留在列表里（点删除像没反应），而它的目录已经没了，
    // 读卡一律拿到空文本，面板还会误报「不是 {"characters": [...]} 的形状」。
    const onDisk = new Set(fromDisk);
    const ids = fromDisk.length
      ? [...new Set([...listed.filter((id) => onDisk.has(id)), ...fromDisk])]
      : [];
    return { active: index?.active || '_default', ids };
  }
  function activeSceneId() {
    const { active, ids } = listScenes();
    if (ids.length && ids.includes(active)) return active;
    return ids.length ? ids[0] : '';
  }
  /**
   * 场景里的某个文件；场景目录缺这个文件就退回根目录那份（向后兼容）。
   *
   * **单音色完全不看 `scenes/`**——单音色用的是「全局角色卡」
   * `~/.dsh/voice-breeze/persona.md`，场景（场景卡 + 音色表）只属于多音色扮演。
   * 这样切回单音色时不会莫名其妙被上一个场景的角色卡接管。
   */
  function sceneFile(name) {
    if (!cfg.multiVoice) return join(dataDir(), name);
    const scene = activeSceneId();
    if (scene) {
      const path = join(scenesDir, scene, name);
      try { readFileSync(path); return path; } catch { /* 没有就用根目录 */ }
    }
    return join(dataDir(), name);
  }
  function setActiveScene(id) {
    const { ids } = listScenes();
    if (id && !ids.includes(id)) return false;
    const indexPath = join(scenesDir, 'index.json');
    const index = readJsonFile(indexPath) || {};
    const scenes = ids.map((entry) => ({ id: entry, label: entry }));
    index.active = id || '_default';
    index.scenes = scenes;
    try {
      atomicWriteTextSync(indexPath, JSON.stringify(index, null, 2));
      return true;
    } catch {
      return false;
    }
  }

  /** 启动时清一次 `scenes/index.json`：指向不存在目录的条目一条都不留。
   *  （修：以前删场景只搬目录、index 里的旧条目会被 `listScenes()` 并回来，
   *   于是删掉的场景永远留在界面上、读卡全是空。） */
  function pruneSceneIndex() {
    try {
      const indexPath = join(scenesDir, 'index.json');
      const index = readJsonFile(indexPath);
      if (!index) return;
      const { ids } = listScenes();
      const listed = Array.isArray(index.scenes)
        ? index.scenes.map((item) => String(item.id || item)).filter(Boolean)
        : [];
      const stale = listed.filter((id) => !ids.includes(id));
      if (!stale.length) return;
      setActiveScene(ids.includes(index.active) ? index.active : '');
      note('scene:prune', stale.join(','));
    } catch { /* 启动清理失败不影响主流程 */ }
  }

  // ─────────────────────────  期 2：角色卡 / 场景管理 ─────────────────────────
  // 面板里的读写全走这里。安全口径：场景 id 白名单、写盘只落在 dataDir 之内、
  // 原子写（tmp → rename）、覆盖前把旧内容留一份 .bak、删除只搬到 _trash/。
  const trashDir = join(dataDir(), '_trash');
  const SCENE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
  /** 面板写入的上限（注入时仍然按 PERSONA_MAX_CHARS=6000 截断，这里只是防手滑贴进巨型文件） */
  const CARD_WRITE_MAX = 200000;

  function isSafeSceneId(id) {
    const value = String(id || '');
    return SCENE_ID_RE.test(value) && value !== '_trash' && value !== '.' && value !== '..';
  }
  function sceneDirOf(id) {
    return join(scenesDir, String(id));
  }
  /** 先写临时文件再 rename：中途断电/崩也不会留下半份角色卡；1.3.17 起按路径串行、唯一临时名、Windows EPERM/EBUSY 短退避重试、失败清 .tmp */
  async function atomicWriteText(target, text) {
    await mkdir(dirname(target), { recursive: true });
    await runSerialByPath(target, () => atomicWriteFile(target, text));
  }
  /** 同步版（`setActiveScene` 这类同步调用方用）：唯一临时名 + rename + EPERM/EBUSY 短退避 + 失败清 .tmp。单线程同步天然串行。 */
  let atomicSyncSeq = 0;
  function atomicWriteTextSync(target, text) {
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${++atomicSyncSeq}-${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, text, 'utf8');
      for (let attempt = 0; ; attempt += 1) {
        try {
          renameSync(tmp, target);
          return;
        } catch (error) {
          if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error && error.code)) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
        }
      }
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* 临时文件已不在 */ }
      throw error;
    }
  }
  /** 覆盖前留一份 .bak（只留最近一次，够手工回滚） */
  async function backupOnce(target) {
    try {
      const old = await readFile(target, 'utf8');
      await writeFile(`${target}.bak`, old, 'utf8');
    } catch { /* 之前没有这个文件，不用备份 */ }
  }
  /**
   * 1.3.17：角色名必须是"纯文件名"：角色卡路径是 `characters/<角色名>.md`，含 `/`、`\`、`..`、冒号、控制字符
   * 的名字能读到目录外的任意 `.md` 并注入系统提示词。cast.json 写入（面板）与读取（`characterCards`）两头都要校。
   */
  function isSafeCastName(name) {
    const value = String(name ?? '');
    if (!value.trim()) return false;
    if (/[\\/:\x00-\x1f]/.test(value)) return false;
    if (value.includes('..')) return false;
    return true;
  }
  /** cast.json 的形状校验：不合格就不写，把原因回给面板 */
  function castShapeError(text) {
    let parsed;
    try {
      parsed = JSON.parse(String(text || '').trim() || '{}');
    } catch (error) {
      return `不是合法 JSON：${(error && error.message) || ''}`;
    }
    const raw = Array.isArray(parsed) ? parsed : parsed?.characters;
    if (!Array.isArray(raw)) return '要写成 {"characters": [...]}（或直接给一个数组）';
    for (let index = 0; index < raw.length; index += 1) {
      const item = raw[index];
      if (!item || typeof item !== 'object') return `第 ${index + 1} 条不是对象`;
      const name = String(item.name || '').trim();
      if (!name) return `第 ${index + 1} 条没有 name`;
      if (!isSafeCastName(name)) return `第 ${index + 1} 条的角色名「${name.replace(/[\x00-\x1f]/g, '?')}」不合法（不能含 / \\ .. 冒号或控制字符）`;
      const hasVoice = typeof item.voice === 'string' && item.voice.trim();
      const hasTone = typeof item.tone === 'string' && item.tone.trim();
      if (!hasVoice && !hasTone) return `「${name}」既没有 voice 也没有 tone（两个都没有会被忽略）`;
      if (item.seed !== undefined && item.seed !== null && !Number.isFinite(Number(item.seed))) {
        return `「${name}」的 seed 不是数字`;
      }
    }
    return '';
  }
  /** 建一个场景骨架：persona.md（空）+ cast.json（空表）+ characters/ */
  async function ensureScene(id) {
    const dir = sceneDirOf(id);
    await mkdir(join(dir, 'characters'), { recursive: true });
    try {
      await stat(join(dir, 'persona.md'));
    } catch {
      await writeFile(join(dir, 'persona.md'), '', 'utf8');
    }
    try {
      await stat(join(dir, 'cast.json'));
    } catch {
      await writeFile(join(dir, 'cast.json'), '{\n  "characters": []\n}\n', 'utf8');
    }
    return dir;
  }
  /** 写完立刻让两个缓存失效，下一轮播报就用新卡 */
  function invalidateCardCaches() {
    personaCache = { at: 0, text: '', scene: '' };
    castCache = { at: 0, list: [], scene: '' };
  }
  // ──────────────────────────────────────────────────────────────────────────────

  /** 角色卡：`~/.dsh/voice-breeze/persona.md`。宿主每次用之前读一遍（2 秒缓存），
   *  所以 AI 直接写文件就能生效，不需要额外路由或重启。 */    const personaPath = () => sceneFile('persona.md');
  let personaCache = { at: 0, text: '', scene: '' };
  /** 角色卡上限：单份 6000 字符（从 1200/1500 放宽，长设定不再被腰斩）。 */
  const PERSONA_MAX_CHARS = 6000;

  /**
   * 多张角色卡：按 cast.json 里的角色名，先找场景内
   * `scenes/<场景>/characters/<角色名>.md`，找不到再找根目录外置的
   * `~/.dsh/voice-breeze/characters/<角色名>.md`。
   * 旁白不参与（它没有"人设"）。只有角色扮演模式会用到。
   */
  // 角色卡同样缓存 2 秒：系统提示词的 text() 一轮里会被读多次，别每次都去敲硬盘
  const cardsCache = { at: 0, key: '', list: [] };
  function characterCards() {
    const cast = readCast();
    const names = cast.map((item) => String(item?.name || '').trim()).filter((name) => name && name !== '旁白');
    if (!names.length) return [];
    const dirs = [];
    // 单音色不看场景目录，角色卡只从根目录 characters/ 读
    const scene = cfg.multiVoice ? activeSceneId() : '';
    if (scene) dirs.push(join(scenesDir, scene, 'characters'));
    dirs.push(join(dataDir(), 'characters'));
    const key = `${activeSceneId()}|${names.join(',')}|${dirs.join(';')}`;
    if (Date.now() - cardsCache.at < 2000 && cardsCache.key === key) return cardsCache.list;
    const out = [];
    for (const name of names) {
      let text = '';
      for (const dir of dirs) {
        // 1.3.17：名字合法 + 最终路径确在角色卡目录之内，才读（cast.json 可能是 AI/用户直接写的，不一定经过面板校验）
        if (!isSafeCastName(name)) break;
        const candidate = join(dir, `${name}.md`);
        if (!withinDir(dir, candidate) || dirname(resolve(candidate)) !== resolve(dir)) continue;
        try {
          text = String(readFileSync(candidate, 'utf8') || '').trim();
        } catch { text = ''; }
        if (text) break;
      }
      if (text) out.push({ name, text });
    }
    cardsCache.at = Date.now();
    cardsCache.key = key;
    cardsCache.list = out;
    return out;
  }

  /**
   * 拼成注入给模型的整块"角色设定"：
   * 共同设定（persona.md）+ 每个角色一张卡（characters/<名字>.md）。
   * 单音色时通常只有共同设定；多音色时两者都有。
   * 拼之前先过 resolveCardLiterals——网上下载的角色卡带 {{user}} / {{char}}，
   * 原样进系统提示词会让宿主插值抛错，整轮直接失败。
   */
  function personaBlock() {
    const shared = readPersona();
    const cards = characterCards();
    const castNames = readCast().map((item) => String(item?.name || '').trim()).filter((name) => name && name !== '旁白');
    const names = {
      userName: cfg.userName,
      charName: String(cfg.charName || '').trim() || castNames[0] || '角色',
    };
    const parts = [];
    if (shared) parts.push(`场景与共同设定：\n${resolveCardLiterals(shared, names)}`);
    if (cards.length) parts.push(`角色卡（每人一份）：\n${cards.map((c) => `【${c.name}】\n${resolveCardLiterals(c.text, { ...names, charName: c.name || names.charName })}`).join('\n\n')}`);
    const text = parts.join('\n\n').trim();
    return text ? text.slice(0, PERSONA_MAX_CHARS) : '';
  }

  function readPersona() {
    const now = Date.now();
    // 缓存 key 用**实际路径**，而不是场景 id —— 切单/多音色时路径会变，否则会读到旧缓存
    const scene = `${cfg.multiVoice ? 'mv' : 'sv'}|${personaPath()}`;
    if (now - personaCache.at < 2000 && personaCache.scene === scene) return personaCache.text;
    let text = '';
    try {
      text = String(readFileSync(personaPath(), 'utf8') || '').trim();
    } catch { /* 还没有角色卡 */ }
    personaCache = { at: now, text, scene };
    return text;
  }

  /** 说话语气：`~/.dsh/voice-breeze/tone.txt`。用户直接告诉 AI 想要什么性格，AI 写这个文件即可，
   *  宿主每 2 秒最多读一次，改完下一句生效，不用重启、不用界面按钮。 */
  const tonePath = join(dataDir(), 'tone.txt');
  let toneCache = { at: 0, text: '' };
  function syncTone() {
    const now = Date.now();
    if (now - toneCache.at < 2000) {
      if (toneCache.text) cfg.toneInstructions = toneCache.text;
      return;
    }
    let text = '';
    try {
      text = String(readFileSync(tonePath, 'utf8') || '').trim();
    } catch { /* 没有 tone.txt 就用配置里的 */ }
    toneCache = { at: now, text };
    if (text) cfg.toneInstructions = text;
  }

  /**
   * 角色音色表：`~/.dsh/voice-breeze/cast.json`
   * 形如 {"characters":[{"name":"角色甲","voice":"你的音色id","tone":"语气内敛…"},{"name":"旁白","voice":"你的音色id","tone":"平静叙述"}]}
   * 有了它，角色扮演的每一段可以带各自的 voice/speaker，多角色 + 旁白 + 心声才可能只靠听就懂。
   */
  const castPath = () => sceneFile('cast.json');
  let castCache = { at: 0, list: [], scene: '' };
  function readCast() {
    const now = Date.now();
    const scene = `${cfg.multiVoice ? 'mv' : 'sv'}|${castPath()}`;
    if (now - castCache.at < 2000 && castCache.scene === scene) return castCache.list;
    let list = [];
    try {
      const parsed = JSON.parse(String(readFileSync(castPath(), 'utf8') || ''));
      const raw = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.characters) ? parsed.characters : []);
      list = raw
        .filter((item) => item && (typeof item.voice === 'string' || typeof item.tone === 'string' || typeof item.description === 'string'))
        .map((item) => ({
          name: String(item.name || item.voice || item.description || '').trim(),
          // voice 为空 = 设计模式：用 tone/description 现造一个嗓子（seed 保证可复现）
          voice: typeof item.voice === 'string' ? item.voice.trim() : '',
          tone: String(item.tone || item.description || '').trim(),
          seed: numOrNull(item.seed),
        }))
        .filter((item) => item.name);
    } catch { /* 没有 cast.json 就单音色播 */ }
    castCache = { at: now, list, scene };
    return list;
  }

  /**
   * 角色卡 / 音色表的**版本签名**。
   * 提示词在会话内不刷新（`06` 坑 18），所以用户用面板改了角色卡之后，模型手里的那份是旧的。
   * 这里在每轮开始 / 每次工具调用时比一次签名；变了就置 `cardDirty`，
   * 由 `tts_state` / `speak` / `tts_card` 的返回体把「卡改过了，先读一遍」举到模型面前。
   * 一直举到模型真的调了 `tts_card`（读过才清），避免"提示了但没人读"。
   */
  let cardSig = '';
  let cardDirty = false;
  function cardSignature() {
    try {
      const cards = characterCards().map((item) => `${item.name}\u0000${item.text}`).join('\u0001');
      return hashText([String(readPersona() || ''), JSON.stringify(readCast() || []), cards].join('\u0000'));
    } catch { return ''; }
  }
  function refreshCardDirty() {
    const sig = cardSignature();
    if (!sig) return cardDirty;
    if (!cardSig) { cardSig = sig; return cardDirty; }
    if (sig !== cardSig) {
      cardSig = sig;
      cardDirty = true;
      note('card:changed', '角色卡/音色表变了（下一次工具返回会提示模型重读）');
    }
    return cardDirty;
  }


  /**
   * 主角色：cast 里第一个「不是旁白」且至少配了 voice / tone 的条目。
   * 多音色下没指定 speaker 时用它，避免技术汇报由旁白或会话音色念出来。
   */
  function leadSpeaker() {
    const cast = readCast();
    return cast.find((item) => item && item.name && item.name !== '旁白' && (item.voice || item.tone)) || null;
  }


  function setCardDirty(val) { cardDirty = Boolean(val); }
  function isCardDirty() { return cardDirty; }
  function markCardRead() { cardSig = cardSignature(); cardDirty = false; }

  return {
    CARD_WRITE_MAX,
    PERSONA_MAX_CHARS,
    scenesDir,
    trashDir,
    readJsonFile,
    listScenes,
    activeSceneId,
    sceneFile,
    setActiveScene,
    pruneSceneIndex,
    isSafeSceneId,
    sceneDirOf,
    atomicWriteText,
    atomicWriteTextSync,
    backupOnce,
    isSafeCastName,
    castShapeError,
    ensureScene,
    invalidateCardCaches,
    characterCards,
    personaBlock,
    readPersona,
    syncTone,
    readCast,
    cardSignature,
    refreshCardDirty,
    setCardDirty,
    isCardDirty,
    markCardRead,
    leadSpeaker,
  };
}
