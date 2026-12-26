/**
 * dsh-voice-lilt — Host half (entry: host.mjs / 1.3.24)
 *
 * 1.3.24（第 4B 批）：全量中英文国际化 + 键盘无障碍。`state.locale`（'auto' | 'zh' | 'en'，非法回落 'auto'，随
 *                     GET/POST /state 与 persist()/restore() 一起走）+ 只读路由 `GET /voice-breeze/locale?lang=zh|en`
 *                     （白名单 zh/en，从插件目录 locale/<lang>.json 读、内存缓存；非法 lang → 400）。
 *                     词典与翻译引擎在客户端（`t(key, vars, zhFallback)`），宿主只负责存语言偏好与发词典。
 *
 * 1.3.23（热修）：补齐第 4A 批拆解后 3 个子模块的漏接依赖（host-routes 补 wakePaths/coerceKind/cacheDir/trashDir/
 *                 createTts/normalizeCatalogue/catalogueGroups 并改调 invalidateCardCaches()；host-scenes 补
 *                 readFile/stat/runSerialByPath/atomicWriteFile；host-speech 补 personaBlock）；修复客户端
 *                 install* POST 漏传 Content-Type: application/json 触发 415 降级导致一键全量验收双播试听的问题。
 *
 * 1.3.22（第 4A 批）：拆出 5 个零循环依赖子模块（lib/host-speech.mjs / host-scenes.mjs / host-install.mjs /
 *                     host-engines.mjs / host-routes.mjs）；统一 normalizeProvider() 终结坑 62；
 *                     清理死代码与废监听；entry.chunks 合成完释放 + events.log 4 MB 轮转；
 *                     kind:'test' 跨重启隔离 + POST /install/start 显式白名单。
 *
 * 1.3.21（体验修补）：修复客户端 `hasRemoteSpeechService()` 误写 `ctx` 导致 `remote.speech` 恒报未检测到；
 *                     `POST /install/test` 支持 `directPlay` 直播（`fetch → Blob → Audio` 秒播，且不污染 `/pending`），
 *                     修复试听验收偶发等待 ~54s 及设置页无声；`POST /wake/verify` 在 KWS 就绪时直接 `ping`，不再误重启。
 *
 * 1.3.20（统一安装与体检中心）：新增 `GET /setup/status`、`POST /install/{probe,start,cancel,test}`、
 *                               `POST /wake/verify` 与工具 `tts_setup_status`；修复 BreezeTTS2 安装 4 处暗坑
 *                               （去掉硬编码 `GGML_VULKAN_DEVICE=1`、国内镜像自动回退、`.part` 临时文件+取消、
 *                               装完先拉起服务再入库出厂音色）；唤醒模型装完自动 `ping` 验收；AI 提示词补全
 *                               「发声 + 轻语唤醒」联合引导。
 *
 * 1.3.19（方案 A）：修复「AI 说 + 弱档」把模型主动传入的 speak() 硬截断在 60 字、且 authored 下 speak()/tts_state()
 *                   漏回 strength/target/limit 的问题：强度档改作模型目标引导（不再腰斩），超引擎安全阀按句拆段
 *                   完整播完，capText() 改为句末标点优先并消除半句悬空逗号。
 *
 * A5-1（1.3.0）：**MiniMax 的音色设计接通**（`POST /v1/voice_design`：一段描述 → 一把新 `voice_id` + 一段试听）。
 *                它与合成路是两个端点：请求只有 `prompt` + `preview_text`（≤500 字，试听按 2 元/万字符计费），
 *                响应里的 `trial_audio` 是 **MP3 的十六进制串**（真机实测 13 秒 / 46 KB）。
 *                所以：走 `runDesignVoice()`；落盘与投递**按魔数定容器**（`sniffAudioContainer`，只放行 wav/mp3）；
 *                新 `voice_id` 当场写进该家 `voiceCatalogue`，否则用户造完就找不到它。契约见 `03` §2.9.16。
 *
 * G0（0.96.0）：`speak` 多了一次性风格参数（`emotion / speed / vol / pitch / voiceModify`）——
 *                只作用于这一次合成，不写盘、不要开关；底层 `resolveParams()` 早就按
 *                `overrides > style > cfg` 支持了，缺的只是 schema 与透传。
 * G1（0.96.0）：生成页的后端——`generated/index.json` + `GET /gen/<name>.wav` + `POST /gen`，
 *                重名 `-1/-2`、路径限制在配置目录内、**只出 wav**（`lib/generated.mjs`）。
 * B3（1.0.0）：**VOICE CHANGER**。`POST /voice-breeze/convert` 三个入口（生成列表里的文件名 /
 * 工具给的本机路径 / 浏览器直接上传 wav 字节）最后都归到「宿主手里有一个 WAV Buffer」→
 * `tts.convert()`（`lib/tts.mjs`，multipart 打 `/v1/audio/convert`，裸 PCM 用 `pcmToWav()` 包成 WAV）
 * → 落盘/试听/入列表，`genMode:'changer'`。**只收 wav**（mp3 等以后再说）。变声期间 `/state.converting`
 * 为真，面板据此标"忙"。抽卡/落盘的全部老规矩照旧（默认只试听，`save:true` 才写盘）。
 *
 * B2（0.99.0）：**采样参数 + seed 抽卡**。`temperature / top_k / top_p / repetition_penalty /
 * max_new_tokens / split_chars` 由 `lib/tts.mjs` 的纯函数 `pickSampling()` 白名单+夹值（0/空 = 没给，
 * 因为引擎的约定就是"0 用模型默认"），进 `cacheKey` 保证改参数不会听到旧缓存（坑 31）；
 * `seeds:[…]`（2~4 个）一次抽 N 粒候选、**逐落盘不自动播**，面板列表里点哪条播哪条 ——
 * 这就是 BreezeTTS 设计模式的"抽卡"玩法。抽卡必须落盘（不落盘就没有可挑的东西）。
 *
 * B1（0.98.0）：**生成模式显式化**。BreezeTTS 的 `/v1/audio/speech` 一个端点就能表达三种模式
 * （design / clone / direction），`runGenerate()` 原来靠"有没有音色"隐式决定，而且空音色会被
 * `voiceForSession()` 兜成会话音色 —— 于是**设计模式在生成页根本不可达**。
 * 现在 `mode` 是一等参数，解析逻辑是 `lib/tts.mjs` 的纯函数 `resolveGenMode()`（可单测）；
 * 不传 `mode` = `auto` = 0.97.0 的老行为，既有调用方不受影响。面板按 `/engine.caps.modes`
 * 渲染切换器，**不按域名猜**。契约在 `03` §2.9.8。
 *
 * G2/G3（0.97.0）：面板第 5 个页签「生成」+ 工具 `tts_generate`。两者共用一条 `runGenerate()`：
 *                合成 → （要落盘才）洗名字写盘 + 记账 → 入账目表播放；`/engine` 快照补 `caps`，
 *                面板按 `engineCaps()` 现渲染可调项（**与引擎页同源，不按域名猜**）。
 *
 * 给模型一个 speak(text) 工具：模型自己决定要念哪一句，
 * Host 侧调用本机 BreezeTTS2（OpenAI 兼容 /v1/audio/speech）合成 WAV，
 * 通过同源路由交给浏览器，由 Client 半自动播放。
 * （0.63.0）：设计音色试听——`speak` 的 `segments[]` 支持 `seed`，且 `voice:""` 即设计模式（按 tone 现造嗓子），
 *                 一次可听多个候选；同一个 tool 调用里还能逐段指定 `voice`（显式给了就盖过 cast）。
 * （0.62.0）：全文模式「念一遍、不多不少」落到实处——这一档的 `speak` 直接被忽略（返回 `skipped`），
 *                 `scheduleSpeech` 的 `spoke` 闸门对全文放行，正文一律由插件从头念一遍。
 * （0.61.0）：新增播报音量 `volume`（0~1，只作用于浏览器 <audio>，不改合成结果），面板里常驻一个滑块。
 * （0.57.0）：模式四档改为 摘要(auto) / AI 说 / 全文(full) / 角色扮演；删掉旧的「摘要」档；照本念改称「全文念」。
 * （0.60.0）：默认模式改成「AI 说」；模式在界面上改成下拉（AI 说 / 摘要 / 全文 / 角色扮演）。
 * （0.59.0）：摘要档隐藏强度、首句上限固定 240 字（裁决）。
 * （0.58.0）：全文模式修订——段首普通冒号句不再被当说话人剥掉；代码块/表格改念一句提示语；行内代码保留文字。
 *
 * 设计约束（见开发记录）：
 *  - 浏览器不能直连 127.0.0.1:8080（对方默认无 CORS），所以音频一律由 Host 中转；
 *  - BreezeTTS 同一时间只处理一个请求（并发 409），所以这里做串行队列 + 重试；
 *  - 音频绝不进 tool result（会撑爆上下文），只回小 JSON；
 *  - 播放端按 seq 增量拉取，刷新页面不会重播历史。
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile, appendFile, stat, rename, unlink, copyFile } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cleanForSpeech, capText, normalizeWav, pickCallStyle, GEN_MODES, mergeSegmentsDown, splitForChunking, planLedgerEviction, firstSpeakableSentence, buildSummaryLine } from './lib/tts.mjs';
import { atomicWriteFile, runSerialByPath, TRASH_DEFAULT_MAX_BYTES } from './lib/generated.mjs';
import {
  STRENGTHS, ROLEPLAY_STRENGTHS, ROLEPLAY_BUDGET, PAUSE_MAX_MS, resolveCardLiterals,
  splitPause, verifyAdaptedLines, blockText, splitScript,
  enforceMinSegments, createSpeechHelpers,
} from './lib/host-speech.mjs';
import { createSceneManager } from './lib/host-scenes.mjs';
import { TTS_LOCK, TTS_TIERS, WAKE_MODEL, createInstallManager } from './lib/host-install.mjs';
import { VOICE_POOLS, createEngineManager } from './lib/host-engines.mjs';
import { createHostRoutes, normLocale } from './lib/host-routes.mjs';

export { resolveCardLiterals };

const TAG = '[voice-breeze]';
const ROUTE_PREFIX = '/voice-breeze/';
/**
 * 1.3.9（A2）：诊断报告里要报"这是哪一版" —— 写一个常量比去读 package.json 稳
 * 。
 */
const PLUGIN_VERSION = '1.3.24';

/** 1.3.18（坑 42）：空值不转 0 —— `null`/`undefined`/`''` 一律返回 `null`，有限数才返回数字。 */
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 跨盘 `rename`（EXDEV）自动降级为 `copyFile + unlink`。 */
async function moveFileCrossDevice(src, dst) {
  try {
    await rename(src, dst);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      await copyFile(src, dst);
      await unlink(src);
      return;
    }
    throw error;
  }
}

/**
 * 1.3.8：**播报音色池的三个合法值**。
 * `all` = 我的在前 + 系统（老行为）；`mine` = 只自己造/复刻的；`system` = 只官方那 300+ 条。
 * 只有"下拉里列什么"受它影响 —— 当前用的嗓子、合成、缓存键都不掺它（换了池不该重合成）。
 */

/**
 * 1.3.9（F2）：**哪些会话事件算"正在录音"**。
 *
 * 只认"明确描述录音/转写"的词，**不认裸 `voice`** —— 我们这个插件自己的事件里就带 voice，
 * 认了就变成"自己把自己静音"。命中就续命 `micHoldMs`；认不出 = 什么都不做（用户可能没装录音插件）。
 */
const MIC_EVENT_HINTS = [
  'voice-input', 'voiceinput', 'voice_input',
  'microphone', 'recording', 'record-start', 'record/start', 'record-stop',
  'transcript', 'transcription', 'speech-to-text', 'speech_to_text',
  'asr', 'stt',
];


const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8080',
  voice: '',
  // 设计模式（voice 为空）用的**音色描述**
  instructions: '一位声音自然的年轻女性，语速适中，像在跟熟人说话。',
  // 指挥模式（有 voice）用的**语气指令**：只写情绪/语速/性格，不重复音色，否则会和克隆音色打架
  toneInstructions: '语气自然、口语化，句尾略收，不夸张。',
  cfgScale: null, // null = 自动：有 voice 用 2.5，设计模式用 4
  seed: 42,
  strength: 'medium',
  maxChars: 240, // 绝对安全阀；实际长度由 strength 决定（取二者较小值）
  multiVoice: false, // 多音色扮演（= 角色扮演 + 照本念 + 当前场景的音色表）
  narrationMode: 'script', // 角色扮演时的朗读方式：script=照本念（不调模型）/ adapted=AI 复述
  segmentGapMs: 500, // 多段播报之间的换气停顿（用户实测 400 ms 太赶）
  sessions: {}, // 每个会话各自记一份音色：{[sessionId]: {voice}}
  bufferSeconds: 2, // 流式播放前先攒够多少秒音频（用户机器上 2 s 最舒服）
  timeoutMs: 120000,
  cacheMaxMb: 512, // 64 MB 一满就淘汰，历史回播几乎存不下；512 MB ≈ 8 小时语音
  // 1.0.9：生成的音频被**删掉**时先进 gen-trash（后悔药），这里管它最多占多大。
  // 超了就从"最先进桶的"开始删；0 = 不设上限（只留手动清空）。拍 128 MB。
  trashMaxBytes: TRASH_DEFAULT_MAX_BYTES,
  /*
   * 1.3.8：**播报用哪一类音色池**。
   *
   * 云端引擎（MiniMax）的音色天然分两类：自己造/复刻的（`voiceGroups.mine`）与官方那 300+ 条
   * （`voiceGroups.system`）。全混在一个下拉里，328 条会把刚造的那把挤到最后一位 ——
   * 生成页已经有「我的 / 系统」两档按钮，但那只影响**生成页**；播报（输入框下面那个下拉）还得翻。
   * 这一位就是播报侧的同一件事：`all`（默认，我的排前面 + 系统）/ `mine` / `system`。
   * 池子只**过滤下拉里能选什么**，不改"当前用的是哪把嗓子"；池里空了会回退到 `all` 并把回执带出来。
   */
  voicePool: 'all',
  /*
   * 1.3.9：**录音时自动静音**。
   *
   * 外放播报会被麦克风录进去（用语音输入时对方听见的是"我们自己在念"），所以要能"一开录先闭嘴"。
   * **难点是信号从哪来**：DSH 的语音输入是**独立插件**，用户可能没装、也可能装的是别的实现 ——
   * 所以这里**不假设任何插件存在**：
   *  · 主路径（可选信号）：订阅会话事件，`type` 命中一组"像录音"的关键字（见 `MIC_EVENT_HINTS`）
   *    就把播报静音 `micHoldMs` 毫秒，每来一次事件续一次；认不出 → **什么都不做**（不是报错）。
   *  · 兜底路径（永远可用）：面板「选项」页的「静音 10 秒」按钮 / `POST /state {micMuteMs}`。
   * 任何一步出异常都只影响"这次没静音"，**绝不影响播报本身**（不做成前置闸门）。
   */
  /*
   * F8：**桌面语音唤醒**。
   *
   * 已拍板的值都在这里：默认唤醒词「轻语在吗」/ 命中后**直接提交** / **一直听** / 播报时暂停监听 / 命中给短 beep。
   * `enabled` **1.3.15 起默认 true**——
   * 以前默认 false 是"常开麦克风必须用户亲手打开"的隐私考虑；用户自己要求改成开箱即听，
   * 所以**面板上那个开关就是唯一且必须显眼的停用入口**（关掉 = 客户端停轨道 + 宿主 stop() worker）。
   * 盘上已有 `state.json` 的老值优先（`restore()` 读盘，不改用户的显式选择）。
   *
   * `word` 只支持内置拼音表里的词（`lib/kws.mjs` 的 `WAKE_WORD_TOKENS`）：通用分词属于 P4。
   * 换不成词时**保留旧词并记一条 `wake:word-unsupported`**，绝不拿错的词去听（那样会静默永远唤不醒）。
   */
  wake: {
    enabled: true,
    word: '轻语在吗',
    mode: 'always',
    submit: true,
    windowMs: 8000,
    kwsDir: '',
    modelBase: '',
    threshold: 0.25,
  },
  muteOnMic: true,
  micHoldMs: 2500,
  // T5：长播报**切片**的片长（字）。0 = 不切（整段合成完再播）。
  // 切 40~70 字一片：B 片合成时 A 片已经在播，引擎串行的"整段等完"就没了（`10` §12 T5）。
  // 代价：跨片韵律会被打断（每片重新起头）。
  //
  // 1.2.5用户改主意：**默认关掉（0）** —— 切片牺牲跨句连贯，不该替用户默认决定。
  // **1.3.15整条停用**：「长播报切片不是特别有必要，隐藏掉停用」——
  // 面板那张卡已删，行为由 `chunkMaxChars()` 恒定返回 0；字段留着只作程序化接口与将来恢复的锚点。
  chunkChars: 0,
  autoStartServer: true,
  startScript: '', // 首次安装由安装引导（tts_install）写入，不在代码里写死路径
  installDir: '', // 用户选定的安装目录（空 = 还没装；安装引导会写这里）
  installWeights: '', // 权重文件名（如 breeze-tts-2-q8_0.gguf）
  speakOnQuestion: true, // DSH 弹选项让你选时，先念一句提醒
  speakOnApproval: true, // 权限审批弹窗时，先念一句提醒
  // 播报音量 0~1。只作用于浏览器这一侧的 <audio>.volume——
  // 合成、缓存、账目都不受影响（0 = 听着静音，不是关掉播报；关播报用 enabled）。
  volume: 1,
  // 出厂音色预设名（'girl' / 'boy'）；空串 = 用户自己选的音色或没定过。
  // 定了之后 `voice` 会指向同名的库内音色，界面下拉里就是它。
  voicePreset: '',
  //  操作面板
  // false = 选项留在输入框下方（默认，行为与  完全一致）
  // true  = 除「语音播报 开/关」以外的选项全部搬进浮层面板
  controlsInPanel: false,
  // 1.3.24（第 4B 批）：界面语言。'auto' = 客户端按 <html lang> / navigator.language 自行判断；'zh' / 'en' = 用户显式选择。
  locale: 'auto',
  panel: { x: 0, y: 0 }, // 浮层面板上次拖到的位置；0,0 = 还没拖过，客户端用默认位置
  startWaitMs: 90000,
  enabled: true,
  // 新装插件的默认模式 = 「AI 说」。
  // 注意：state.json 里已有 fallback 的旧安装不受影响——盘上的值覆盖代码默认值。
  fallback: 'authored',
  maxPending: 80,
  /* 1.3.1：`gen` 这类条目（生成页 / 试听播放）自己的配额。
   * 以前它们只受总数 80 约束 —— 队列被历史播报占满时，新入账的那条会被"先删 gen"的规则
   * 当场踢掉，客户端随后请求 `/audio/<id>` 就是 404（"生成成功却不会自动播"）。 */
  maxGenPending: 24,
  fixedText: '这轮跑完了，细节在正文。',
  // 全文念（script）下，**没有标记的叙述行也当旁白念**。默认开——模型偶尔忘写 `旁白：` 时，
  // 用户听到的是「旁白还在」而不是「旁白凭空消失」；状态栏/表格/代码这类有明显特征的照样跳过。
  lenientScript: true,
  // 角色扮演每回合末尾给 4 个选项（回复数字继续）。只影响提示词，不改变播放行为。
  turnChoices: true,
  // （A2）：引擎（本机 BreezeTTS2 / 任意 OpenAI 兼容云端）。
  // `active='breeze'` 时行为与 0.76.0 完全一致；`providers` 里放用户自己加的云端记录。
  // **key 不写在这里**：先落 `~/.dsh/voice-breeze/keys/<id>.txt`，A3 再迁进 DSH 凭据库。
  engine: { active: 'breeze', fallbackEngine: '', providers: [] },
  // 酒馆角色卡里的 {{user}} / {{char}} 换成什么名字。{{user}} 是「用户」自己，
  // 所以默认写「用户」（写「你」会和系统提示词里的「你 = 模型」打架）；卡里若有固定称呼
  // （例如「主人」），把 userName 改成它就行。charName 留空 = 自动取 cast.json 里第一个角色。
  userName: '用户',
  charName: '',
  // G1（0.96.0）：生成页的输出目录。空串 = 用 `<dataDir>/generated`。
  // 用户填了别处就全部读写都在那个目录里（拒绝 `..` 与绝对路径逃逸，`lib/generated.mjs`）。
  generated: { dir: '' },
};

function dataDir() {
  return join(homedir(), '.dsh', 'voice-breeze');
}

/**
 * 播报模式白名单。语义：模型这轮自己说了就永远优先用它；
 * 模式只决定「模型没说时说什么」，每档都必须能出声。
 * 旧的 'off' 迁移成 'auto'（真正的静音交给总开关 enabled）。
 * 'firstSentence' 并入 'summary'（两档只差一句「本轮 N 步」，不值得占两个入口）。
 */
// 四档改为 摘要(auto) / AI 说(authored) / 全文(full) / 角色扮演(roleplay)。
// 旧的 'summary'（永远「本轮 N 步」那档）删除，存量值迁移到 'auto'；'full' 是新增的逐字通读档。
const FALLBACKS = new Set(['authored', 'auto', 'full', 'roleplay']);

/** q4：用户明确要求「念完整正文」时的一次性预算，不受强度档限制。 */
const FULL_READ_BUDGET = {
  label: '全文',
  maxTokens: 4096,
  target: '分段念完全部正文，每段 100~240 字',
  cap: 12000,
  hint: '按原文顺序念完，不省略、不总结、不挑重点；代码块换成「这段代码在正文里」这类句子。',
  strength: 'full',
};
const FULL_READ_MAX_SEGMENTS = 24;
/** ：全文模式碰到念不出来的块时，用一句提示语代替 */
const CODE_CUE = '整段代码在正文中。';
const TABLE_CUE = '详细表格在正文中。';
const FULL_READ_MAX_INPUT = 12000;

/**
 * 播报强度：一个旋钮同时管「念多长」和「想多细」，避免长/短两个维度的规则互相打架。
 * - maxChars 是这一档的**目标字数**；配置里的 `maxChars` 是绝对安全阀（取二者较小值）。
 * - 240 字 ≈ 40~50 秒音频：BreezeTTS 单段上限 60 秒（750 帧 ÷ 12.5 fps），
 *   手册里的 600 是「自动切分阈值」而不是「该念多长」，超过 240 就会被切成两段播报。
 */

/** Host 侧只碰这三个稳定面；缺任何一个就整个插件不激活，而不是抛错。 */
export const inject = ['tools', 'webServer', 'systemPrompt'];

/**
 * 工具返回值必须是 lossless JSON：对象里带 `undefined` 会被宿主判成
 * `invalid output: value is not lossless JSON`（这个 P0，报错但音频已经播了）。
 * 统一在返回前过一遍，只留有定义、可序列化的键。
 */
function stripUndefined(value) {
  const out = {};
  for (const [key, item] of Object.entries(value || {})) {
    if (item === undefined || item === null) continue;
    if (typeof item === 'number' && !Number.isFinite(item)) continue;
    out[key] = item;
  }
  return out;
}


/** 文档规定的第一种导出形态：具名 apply + 具名 inject。 */
export function apply(ctx, config = {}) {
    const cfg = { ...DEFAULTS, ...(config || {}) };
    const cacheDir = join(dataDir(), 'cache');
    const statePath = join(dataDir(), 'state.json');

    /** @type {Map<string, any>} */
    const ledger = new Map();
    /** 1.3.22：可变宿主状态集中存放，确保 5 个子模块永远读到最新引用。 */
    const runtime = {
      tts: null,
      lastVoiceFailure: null,
      micMutedUntil: 0,
      clientLogWindow: { at: 0, count: 0 },
    };
    const getTts = () => runtime.tts;
    const setTts = (next) => { runtime.tts = next; };
    const hostEntryName = (() => { try { return basename(fileURLToPath(import.meta.url)); } catch { return 'host'; } })();

    // 供模块间延迟引用的占位（均在初始化期赋值，运行时必已就绪）
    const pendingLines = [];
    let wakeWordSynced = false;

    const scenes = createSceneManager({
      cfg,
      dataDir,
      numOrNull,
      note: (...a) => note(...a),
      hashText: (...a) => hashText(...a),
    });
    const {
      readJsonFile, listScenes, activeSceneId, sceneFile, setActiveScene,
      pruneSceneIndex, isSafeSceneId, sceneDirOf, atomicWriteText, atomicWriteTextSync,
      backupOnce, isSafeCastName, castShapeError, ensureScene, invalidateCardCaches,
      characterCards, personaBlock, readPersona, syncTone, readCast,
      cardSignature, refreshCardDirty, leadSpeaker,
    } = scenes;

    const speech = createSpeechHelpers({
      cfg,
      ctx,
      getTts,
      personaBlock,
      readPersona,
      characterCards,
      readCast,
      engineHints: () => engines.engineHints(),
      enginePlaybookLines: () => engines.enginePlaybookLines(),
      note: (...a) => note(...a),
    });
    const {
      strengthPreset, effectiveMaxChars, activeLengthPlan, segmentSafetyMaxChars,
      verbalBudget, verbalize, segmentPlan, wantsFullRead, modelCaps, parseSegments,
      stripCastMarker, splitPlainText,
    } = speech;

    const engines = createEngineManager({
      cfg,
      ctx,
      dataDir,
      cacheDir,
      getTts,
      setTts,
      persist: () => persist(),
      note: (...a) => note(...a),
      activeSceneId,
      effectiveMaxChars,
      getPendingLinesCount: () => pendingLines.length,
      ledger,
      getLastVoiceFailure: () => runtime.lastVoiceFailure,
      PLUGIN_VERSION,
      hostEntryName,
    });
    const {
      keyFileFor, legacyKeyFileFor, credIdFor, credentialKeySelfTest, credentialsService,
      readEngineKey, writeEngineKey, deleteEngineKey, engineKeyPresent,
      coerceKind, coerceStyle, vendorOf, voiceProfile, activeVoiceProfile,
      groupsOfProvider, migrateCatalogue, diagReport, voicePoolSummary,
      rememberVoiceCatalogue, rememberDesignedVoice, rememberVoice, breezeRecord,
      engineConfig, recordFor, activeRecord, recordById, rebuildTts, breezeTts,
      voiceForEngine, engineHints, enginePlaybookLines, engineSupportLine,
      withEngineFallback, engineSnapshot,
    } = engines;

    rebuildTts();
    credentialKeySelfTest();

    let seq = 0;
    // T5：切片分组号（同一个 `pieceGroup` = 同一段的续片）。放闭包级，跨调用也不会撞号。
    let pieceGroupSeq = 0;
    const nextPieceGroup = () => { pieceGroupSeq += 1; return `${Date.now().toString(36)}-${pieceGroupSeq}`; };
    /**
     * 助手消息 id → 回合号。消息动作行上的 🔊 按钮（客户端）只拿得到 messageId，
     * 要重播就得先换算成 turn。内存表，滚动保留最近 500 条；重启后清空（跨重启历史见待办 F0b）。
     */
    const messageTurn = new Map();
    const MESSAGE_TURN_MAX = 500;
    function rememberMessageTurn(messageId, turn, session) {
      const id = String(messageId || '');
      if (!id) return;
      // 连 session 一起记。用户换过窗口/会话后，消息 id 属于旧会话，
      // 只按"当前会话"去过滤账目会一条都查不到（这就是重播按钮报"这一轮没有语音"的真因）。
      messageTurn.set(id, { turn: Number(turn) || 0, session: String(session || '') });
      scheduleHistorySave();
      if (messageTurn.size > MESSAGE_TURN_MAX) {
        const oldest = messageTurn.keys().next().value;
        if (oldest !== undefined) messageTurn.delete(oldest);
      }
    }
    let lastProblems = [];
    /** sessionId -> 本轮状态：模型有没有自己说过、最后一次正文、走了几步、回合是否已结束 */
    const turnState = new Map();

    // 1.3.17：按文件路径串行 + 原子写（唯一临时名 + rename）。快照在**任务真正执行时**才取，所以排队的多次 persist 最后一次写的一定是最新值。
    const persist = () => runSerialByPath(statePath, async () => {
      try {
        await mkdir(dataDir(), { recursive: true });
        await atomicWriteFile(
          statePath,
          JSON.stringify({
            enabled: cfg.enabled,
            fallback: cfg.fallback,
            voice: cfg.voice,
            // 1.3.8：播报侧的音色池（all / mine / system）
            voicePool: VOICE_POOLS.has(cfg.voicePool) ? cfg.voicePool : 'all',
            strength: cfg.strength,
            multiVoice: Boolean(cfg.multiVoice),
            narrationMode: cfg.narrationMode,
            segmentGapMs: Number(cfg.segmentGapMs) >= 0 ? Number(cfg.segmentGapMs) : 500,
            // T5：长播报切片片长。**1.3.15 起停用**，这里报的是**实际生效值**（恒 0）——
            // 别报 `cfg.chunkChars`：盘上可能还留着 90，报出去就成了「界面说在切、其实没切」。
            chunkChars: chunkMaxChars(),
            bufferSeconds: Number(cfg.bufferSeconds) >= 0 ? Number(cfg.bufferSeconds) : 2,
            toneInstructions: cfg.toneInstructions,
            installDir: cfg.installDir || '',
            installWeights: cfg.installWeights || '',
            speakOnQuestion: Boolean(cfg.speakOnQuestion),
            speakOnApproval: Boolean(cfg.speakOnApproval),
            volume: clampVolume(cfg.volume),
            voicePreset: String(cfg.voicePreset || ''),
            // F8（1.3.13）：唤醒设置（整块落盘；归一化走 normWake，脏值不进盘）
            wake: normWake(cfg.wake),
            // 1.3.9（F2）：录音时静音的两个旋钮（开/关 + 静音窗口长度）。
            // **注意**：静音状态本身（`micMutedUntil`）不落盘 —— 重启必须解除，
            // 否则"重启后永远不响"是最难查的一类静音（`10` §1 第一条底线）。
            muteOnMic: Boolean(cfg.muteOnMic),
            micHoldMs: Number(cfg.micHoldMs) || 2500,
            controlsInPanel: Boolean(cfg.controlsInPanel),
            locale: normLocale(cfg.locale),
            panel: {
              x: Number.isFinite(cfg.panel && cfg.panel.x) ? Number(cfg.panel.x) : 0,
              y: Number.isFinite(cfg.panel && cfg.panel.y) ? Number(cfg.panel.y) : 0,
            },
            startScript: cfg.startScript || '',
            trashMaxBytes: (cfg.trashMaxBytes !== null && cfg.trashMaxBytes !== undefined && cfg.trashMaxBytes !== '' && Number.isFinite(Number(cfg.trashMaxBytes)) && Number(cfg.trashMaxBytes) >= 0)
              ? Math.round(Number(cfg.trashMaxBytes))
              : TRASH_DEFAULT_MAX_BYTES,
            generated: {
              dir: String((cfg.generated && cfg.generated.dir) || '').trim(),
            },
            engine: {
              active: String((cfg.engine && cfg.engine.active) || 'breeze'),
              fallbackEngine: String((cfg.engine && cfg.engine.fallbackEngine) || ''),
              providers: Array.isArray(cfg.engine && cfg.engine.providers) ? cfg.engine.providers : [],
            },
            sessions: cfg.sessions,
          }, null, 2),
        );
      } catch (error) {
        ctx.logger?.warn?.(`${TAG} 状态写入失败: ${error && error.message}`);
      }
    });

    /**
     * 1.3.17：**启动期同步恢复** `state.json`（和 `loadHistory()` 一样）。
     * 以前这里是异步读盘、后完成 —— 在它完成之前任何早期 `POST /state` 都会拿代码默认值调 `persist()`，
     * 把盘上的 `state.json` 覆盖掉；`voicePreset` 自举也是按默认值跑的。改成同步读盘后，
     * `apply()` 返回之前 `cfg` 已经是真实值，不存在"门禁"要忘记等的问题（`06` 坑 22 的根治）。
     */
    const restore = () => {
      try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
        if (typeof parsed?.enabled === 'boolean') cfg.enabled = parsed.enabled;
        if (FALLBACKS.has(parsed?.fallback)) cfg.fallback = parsed.fallback;
        else if (parsed?.fallback === 'off') cfg.fallback = 'auto';
        // 「首句」并入「摘要」；：旧的「摘要」(summary) 也并进「自动/摘要」(auto)
        else if (parsed?.fallback === 'firstSentence' || parsed?.fallback === 'summary') cfg.fallback = 'auto';
        // 音色可在界面上换：state.json 里的值覆盖配置默认值（空串 = 回到“声音设计”模式）
        if (typeof parsed?.voice === 'string') cfg.voice = parsed.voice.trim();
        // 播报强度同样可在界面上切
        if (parsed?.strength && STRENGTHS[parsed.strength]) cfg.strength = parsed.strength;
                if (typeof parsed?.toneInstructions === 'string' && parsed.toneInstructions.trim()) {
          cfg.toneInstructions = parsed.toneInstructions;
        }
        if (parsed?.narrationMode === 'script' || parsed?.narrationMode === 'adapted') cfg.narrationMode = parsed.narrationMode;
        if (typeof parsed?.multiVoice === 'boolean') cfg.multiVoice = parsed.multiVoice;
        if (typeof parsed?.installDir === 'string') cfg.installDir = parsed.installDir;
        if (typeof parsed?.speakOnQuestion === 'boolean') cfg.speakOnQuestion = parsed.speakOnQuestion;
        if (typeof parsed?.speakOnApproval === 'boolean') cfg.speakOnApproval = parsed.speakOnApproval;
        // 播报音量
        if (Number.isFinite(parsed?.volume)) cfg.volume = clampVolume(parsed.volume);
        // 出厂音色预设名
        if (typeof parsed?.voicePreset === 'string') cfg.voicePreset = parsed.voicePreset.trim();
        // 盘上如果「预设名」与「当前音色」对不上（旧版本手选音色会留下这种组合），以音色为准自愈：
        // 音色本身是预设名就认它，否则清掉预设记账——避免下次启动把用户手选的嗓子顶回去。
        if (cfg.voicePreset && cfg.voicePreset !== cfg.voice) {
          cfg.voicePreset = Object.prototype.hasOwnProperty.call(PRESET_VOICES, cfg.voice) ? cfg.voice : '';
        }
        if (typeof parsed?.controlsInPanel === 'boolean') cfg.controlsInPanel = parsed.controlsInPanel;
        // 1.3.24：界面语言（非法值回落 'auto'）
        cfg.locale = normLocale(parsed?.locale);
        // 1.3.8：播报音色池（all / mine / system），非法值一律回 all
        if (VOICE_POOLS.has(parsed?.voicePool)) cfg.voicePool = parsed.voicePool;
        // 1.3.9（F2）：录音静音的开关与窗口长度（静音状态本身不落盘）
        // F8（1.3.13）：唤醒设置（同一套归一化；旧盘没这个字段就走代码默认 = 关）
        if (parsed?.wake && typeof parsed.wake === 'object') cfg.wake = normWake(parsed.wake, cfg.wake);
        if (typeof parsed?.muteOnMic === 'boolean') cfg.muteOnMic = parsed.muteOnMic;
        if (Number.isFinite(parsed?.micHoldMs)) cfg.micHoldMs = Math.max(500, Math.min(20000, Number(parsed.micHoldMs)));
        if (parsed?.panel && Number.isFinite(parsed.panel.x) && Number.isFinite(parsed.panel.y)) {
          cfg.panel = { x: Number(parsed.panel.x), y: Number(parsed.panel.y) };
        }
        if (typeof parsed?.installWeights === 'string') cfg.installWeights = parsed.installWeights;
        if (typeof parsed?.startScript === 'string' && parsed.startScript.trim()) cfg.startScript = parsed.startScript.trim();
        if (Number.isFinite(parsed?.segmentGapMs)) cfg.segmentGapMs = Number(parsed.segmentGapMs);
        if (Number.isFinite(parsed?.bufferSeconds)) cfg.bufferSeconds = Number(parsed.bufferSeconds);
        if (parsed?.trashMaxBytes !== null && parsed?.trashMaxBytes !== undefined && parsed?.trashMaxBytes !== '' && Number.isFinite(Number(parsed.trashMaxBytes)) && Number(parsed.trashMaxBytes) >= 0) {
          cfg.trashMaxBytes = Math.round(Number(parsed.trashMaxBytes));
        }
        if (parsed?.generated && typeof parsed.generated === 'object' && typeof parsed.generated.dir === 'string') {
          cfg.generated = { ...(cfg.generated || {}), dir: parsed.generated.dir.trim() };
        }
        if (parsed?.sessions && typeof parsed.sessions === 'object') {
          cfg.sessions = {};
          for (const [key, value] of Object.entries(parsed.sessions)) {
            if (value && typeof value.voice === 'string') cfg.sessions[key] = { voice: value.voice };
          }
        }
        // （A2）：引擎配置。坏的记录直接丢掉（宁可回本机出声，也不能因为一条脏数据整条链不响）。
        if (parsed?.engine && typeof parsed.engine === 'object') {
          const providers = Array.isArray(parsed.engine.providers)
            ? parsed.engine.providers.map((one) => engines.normalizeProvider(one, one)).filter(Boolean)
            : [];
          cfg.engine = {
            active: typeof parsed.engine.active === 'string' && parsed.engine.active.trim() ? parsed.engine.active.trim() : 'breeze',
            fallbackEngine: typeof parsed.engine.fallbackEngine === 'string' ? parsed.engine.fallbackEngine.trim() : '',
            providers,
          };
          if (cfg.engine.active !== 'breeze' && !providers.some((one) => one.id === cfg.engine.active)) {
            cfg.engine.active = 'breeze';
          }
        }
      } catch { /* 首次运行没有状态文件 */ }
    };

    /**
     * （F0b）：账目与 messageId→turn 落到 `history.json`，重启 DSH 后还能重播——
     * 前提是音频缓存文件还在（缓存 LRU 会淘汰，淘汰了就只能提示"不可回放"）。
     */
    const historyPath = join(dataDir(), 'history.json');
    const MAX_HISTORY_ENTRIES = 400;
    let historyTimer = null;
    // 1.3.17：卸载标志。dispose 后在途的 `kickServer()` 循环 / `setTimeout` 回调看到它就立即退出。
    let disposed = false;

    function loadHistory() {
      try {
        const raw = JSON.parse(readFileSync(historyPath, 'utf8'));
        const entries = Array.isArray(raw?.entries) ? raw.entries : [];
        let maxSeq = seq;
        for (const item of entries) {
          if (!item || !item.id) continue;
          const isPause = Number(item.pauseMs) > 0;
          if (!isPause && (!item.file || !existsSync(item.file))) continue; // 缓存已被清掉，丢弃
          const validKinds = new Set(['speech', 'gen', 'pause', 'test']);
          const kind = (typeof item.kind === 'string' && validKinds.has(item.kind))
            ? item.kind
            : (isPause ? 'pause' : 'speech');
          const entry = {
            id: String(item.id),
            seq: Number(item.seq) || 0,
            kind,
            turn: Number(item.turn) || 0,
            session: String(item.session || ''),
            file: String(item.file || ''),
            text: String(item.text || ''),
            chars: Number(item.chars) || 0,
            ms: Number(item.ms) || 0,
            cached: true,
            chunks: [],
            done: true,
            error: '',
            wake: null,
            pauseMs: isPause ? Number(item.pauseMs) : 0,
          };
          if (typeof item.pieceGroup === 'string' && item.pieceGroup) {
            entry.pieceGroup = item.pieceGroup;
            entry.pieceIndex = Number(item.pieceIndex) || 0;
            entry.pieceCount = Number(item.pieceCount) || 0;
          }
          ledger.set(entry.id, entry);
          maxSeq = Math.max(maxSeq, Number(item.seq) || 0);
        }
        seq = maxSeq;
        const messages = raw && typeof raw.messages === 'object' && raw.messages ? raw.messages : {};
        for (const [key, value] of Object.entries(messages)) {
          if (value && Number.isFinite(Number(value.turn))) {
            messageTurn.set(key, { turn: Number(value.turn), session: String(value.session || '') });
          }
        }
        if (ledger.size) note('history:load', `entries=${ledger.size} messages=${messageTurn.size} seq=${seq}`);
        const repaired = repairTurnGaps();
        if (repaired) {
          note('history:repair', `turn0-entries=${repaired}（以前的兜底账目补回正确轮次）`);
          scheduleHistorySave();
        }
      } catch { /* 首次运行没有历史文件 */ }
    }

    /**
     *  一次性迁移：以前，**兜底播报**是在 turn/end 之后异步建账目的，那时 turnState 已删，
     * 于是 entry.turn = 0；`/turn` 按轮次查不到 → 消息上的 🔊 报「这一轮没有语音」。
     *
     * 规则刻意保守，只处理"能确定"的情况：
     *  - 只看同一会话；
     *  - 只看 turn=0 的**连续块**；
     *  - 块前面最近的已知轮次是 T、后面最近的已知轮次正好是 T+2，且该会话的 messageTurn 里确实有 T+1
     *    → 整块补成 T+1；
     *  - 其它一律不动（例如旧会话里最早一轮之前的块，无从推断）。
     * 修完再跑一遍是幂等的。
     */
    function repairTurnGaps() {
      let fixed = 0;
      const bySession = new Map();
      for (const entry of ledger.values()) {
        const key = entry.session || '';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key).push(entry);
      }
      for (const [sessionKey, list] of bySession) {
        list.sort((a, b) => a.seq - b.seq);
        const knownTurns = new Set();
        for (const [id, value] of messageTurn) {
          if (value && value.session === sessionKey && Number(value.turn) > 0) knownTurns.add(Number(value.turn));
        }
        let i = 0;
        while (i < list.length) {
          if (Number(list[i].turn) !== 0) { i += 1; continue; }
          let end = i;
          while (end + 1 < list.length && Number(list[end + 1].turn) === 0) end += 1;
          const before = list.slice(0, i).filter((e) => Number(e.turn) > 0).map((e) => Number(e.turn));
          const after = list.slice(end + 1).filter((e) => Number(e.turn) > 0).map((e) => Number(e.turn));
          const lo = before.length ? before.sort((a, b) => a - b)[before.length - 1] : NaN;
          const hi = after.length ? after.sort((a, b) => a - b)[0] : NaN;
          let guess = NaN;
          if (Number.isFinite(lo) && Number.isFinite(hi) && hi === lo + 2 && knownTurns.has(lo + 1)) {
            guess = lo + 1;
          } else if (Number.isFinite(lo) && !Number.isFinite(hi)) {
            // 收尾块：这一轮之后还没有任何账目（最后一轮漏记）。
            // 用「该会话 messageTurn 里确实出现过、但一条账目都没有」的最小轮次来对，
            // 且必须正好是 lo+1——宁可不动，也不猜远的。
            const used = new Set(list.filter((e) => Number(e.turn) > 0).map((e) => Number(e.turn)));
            const candidates = [...knownTurns].filter((t) => t > lo && !used.has(t)).sort((a, b) => a - b);
            if (candidates.length && candidates[0] === lo + 1) guess = candidates[0];
          }
          if (Number.isFinite(guess)) {
            for (let k = i; k <= end; k += 1) {
              list[k].turn = guess;
              fixed += 1;
            }
          }
          i = end + 1;
        }
      }
      return fixed;
    }

    function scheduleHistorySave() {
      if (historyTimer) return;
      historyTimer = setTimeout(() => {
        historyTimer = null;
        void saveHistory();
      }, 800);
      if (typeof historyTimer?.unref === 'function') historyTimer.unref();
    }

    async function saveHistory() {
      try {
        const entries = [...ledger.values()]
          .filter((e) => e.kind !== 'test' && (Number(e.pauseMs) > 0 || (e.done && e.file && existsSync(e.file))))
          .sort((a, b) => a.seq - b.seq)
          .slice(-MAX_HISTORY_ENTRIES)
          .map((e) => {
            const isPause = Number(e.pauseMs) > 0;
            const kind = typeof e.kind === 'string' && e.kind ? e.kind : (isPause ? 'pause' : 'speech');
            const out = {
              id: e.id,
              seq: e.seq,
              kind,
              turn: e.turn || 0,
              session: e.session || '',
              file: e.file || '',
              text: e.text || '',
              chars: e.chars || 0,
              ms: e.ms || 0,
              pauseMs: e.pauseMs || 0,
            };
            if (e.pieceGroup) {
              out.pieceGroup = String(e.pieceGroup);
              out.pieceIndex = Number(e.pieceIndex) || 0;
              out.pieceCount = Number(e.pieceCount) || 0;
            }
            return out;
          });
        const messages = {};
        for (const [key, value] of messageTurn) messages[key] = value;
        await mkdir(dataDir(), { recursive: true });
        await runSerialByPath(historyPath, () => atomicWriteFile(historyPath, JSON.stringify({ version: 1, entries, messages })));
      } catch (error) {
        note('history:save-error', String((error && error.message) || error));
      }
    }

    function remember(entry) {
      ledger.set(entry.id, entry);
      /*
       * 1.3.1：淘汰策略收进 `lib/tts.mjs` 的纯函数 `planLedgerEviction()`。
       *
       * 老实现（1.2.4）用 `rank(a) - rank(b) || seq 差` 排序取"第一个受害者" —— **队列一满，
       * 它挑中的恰恰是刚入账的那条 `gen`**（当时唯一的 gen、rank 0）。于是：
       * 生成成功 → 返回 `play.id` → 客户端 50 ms 后请求 `/audio/<id>` → **404** →
       * `<audio>` 报 `code=4 DEMUXER_ERROR_COULD_NOT_OPEN`，用户看到的是"生成好了但不会自动播"。
       *
       * 现在三条规则（细节见那个纯函数的注释）：分类配额 / 总量兜底 / **`keepId` 保护本次入账的那条**。
       * 手写的那份 `pickVictim()` 不再保留 —— 同一语义只许有一处实现（`06` 坑 55）。
       */
      for (const id of planLedgerEviction([...ledger.values()], {
        maxPending: cfg.maxPending,
        maxGen: cfg.maxGenPending,
        keepId: entry.id,
      })) {
        ledger.delete(id);
      }
      scheduleHistorySave();
    }


    /** 把一段"气口"塞进账目表：客户端拿到 pauseMs 就静音等待，不会去请求音频。 */
    function pushPause(ms, sessionId, turnHint) {
      seq += 1;
      const entry = {
        id: `${seq}-pause`,
        seq,
        // 气口号也可能在 turn/end 之后才入账（兜底播报），必须由调用方把轮次带下来
        turn: Number(turnHint ?? turnState.get(sessionId)?.turn ?? 0),
        file: '',
        text: '',
        chars: 0,
        ms: 0,
        cached: true,
        session: sessionId || '',
        chunks: [],
        done: true,
        error: '',
        wake: null,
        kind: 'pause',
        pauseMs: Math.max(200, Math.min(PAUSE_MAX_MS, Math.round(Number(ms) || 0))),
      };
      remember(entry);
      note('segment:pause', `ms=${entry.pauseMs}`);
      return entry;
    }

    /**
     * 端点没开时的等待队列：先排进来，后台把 BreezeTTS 拉起来，就绪后补念。
     * 这样 speak 工具不会卡住回合（冷启动要 30~60 秒），也不会丢掉这一句。
     */
    let serverStarting = false;
    /**
     * **最近一次"该念却没念成"的记录**。
     * 以前这些失败只进 `events.log`，界面上永远是"已念"——用户以为模型没说话。
     * 现在由 `/state.voiceFailure` 交给界面（`{at, reason, count, sample}`），念成功一次就清空。
     */
    let lastVoiceFailure = null;
    /** ：客户端时间线的限速窗口（`/client-log` 用）。 */
    runtime.clientLogWindow = { at: 0, count: 0 };
    /*
     * 1.3.9（F2）：**录音静音的到期时间**（毫秒时间戳）。0 = 没在静音。
     * 只有这一个运行时变量，不落盘 —— 重启后自然解除（宁可多念一句，也不要"重启后永远不响"）。
     */
    runtime.micMutedUntil = 0;
    /** 同一类录音事件只记一次日志，别把 events.log 刷满。 */
    let micNoteAt = 0;

    /**
     * 1.3.9（F2）：**录音信号 → 静音窗口**。认不出就安静地什么都不做。
     * 判据：`type` 里命中 `MIC_EVENT_HINTS` 任一词（大小写不敏感）。
     * 命中就把"静音到"往后推到 `now + micHoldMs`（录音通常会连续发多个事件，每来一次续一次）。
     */
    function maybeMicEvent(type) {
      try {
        if (!cfg.muteOnMic) return;
        const raw = String(type || '').toLowerCase();
        if (!raw) return;
        const hit = MIC_EVENT_HINTS.find((one) => raw.includes(one));
        if (!hit) return;
        const hold = Math.max(500, Math.min(20000, Number(cfg.micHoldMs) || 2500));
        runtime.micMutedUntil = Date.now() + hold;
        const now = Date.now();
        if (now - micNoteAt > 3000) {
          micNoteAt = now;
          note('mic:mute', `type=${type} hold=${hold}ms`);
        }
      } catch { /* 录音静音坏了也不能影响播报 */ }
    }


    /** 后台拉起 BreezeTTS 并盯着探活；起来就 flush，超时就丢掉队列（记日志，不静音假象）。 */


    /** P3（1.3.22）：流式合成完成且无活跃读者后清空堆里的 WAV chunks。 */
    function releaseEntryChunks(entry) {
      if (!entry || !entry.done) return;
      if ((entry.readers || 0) > 0) return;
      if (Array.isArray(entry.chunks) && entry.chunks.length) {
        entry.chunks.length = 0;
      }
    }

    /* ───────── ：DSH 要用户做选择时，先念一句提醒 ───────── */

    const remindSeen = new Map(); // hash → 时间戳，防重复投递念两遍
    function shouldRemind(key) {
      const now = Date.now();
      const last = remindSeen.get(key) || 0;
      if (now - last < 5000) return false;
      remindSeen.set(key, now);
      if (remindSeen.size > 50) {
        for (const [k, t] of remindSeen) if (now - t > 60000) remindSeen.delete(k);
      }
      return true;
    }

    /**
     * 从会话事件 `tool/call` 里认出 `ask_user_question`，把第一个问题念出来。
     * 事件形状：`{ turn, step, callId, name, arguments }`（arguments 是 JSON 字符串）。
     * 这是**可靠入口**：waterfall 那条会被排在前面的 answerer 截断。
     */
    function maybeRemindToolCall(sessionId, data) {
      try {
        if (!cfg.enabled || cfg.speakOnQuestion === false) return;
        const name = String(data?.name || '');
        if (name !== 'ask_user_question' && name !== 'request_user_input') return;
        let args = data?.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch { args = null; }
        }
        const list = Array.isArray(args?.questions) ? args.questions : [];
        const first = list[0] || {};
        const title = String(first.question || first.header || '').trim();
        if (!title) {
          note('remind:empty', `tool=${name} args=${String(data?.arguments || '').slice(0, 80)}`);
          return;
        }
        const multi = first.multi_select === true || first.multiSelect === true;
        const prefix = list.length > 1
          ? `要你在 ${list.length} 个问题里先选一个，第一个是：`
          : (multi ? '要你选几个：' : '要你选一下：');
        const text = capText(`${prefix}${title}`, 90);
        if (!shouldRemind(hashText(text))) return;
        note('question:speak', `${text.slice(0, 40)} via=tool/call session=${String(sessionId).slice(0, 8)}`);
        void speakOnce({ text }, sessionId);
      } catch (error) {
        note('remind:error', String((error && error.message) || error));
      }
    }

    /** ：`approval/asked` 会话事件（比 `approval/request` 稳）。`{ id, toolName, callId, reason }` */
    function maybeRemindApprovalEvent(sessionId, data) {
      try {
        if (!cfg.enabled || cfg.speakOnApproval === false) return;
        const reason = String(data?.reason || '').slice(0, 40).trim();
        const tool = String(data?.toolName || '').trim();
        const what = reason || tool;
        const text = capText(what ? `有件事要你确认：${what}` : '有件事要你点一下同意。', 90);
        if (!shouldRemind(hashText(text))) return;
        note('approval:speak', `${text.slice(0, 40)} via=approval/asked session=${String(sessionId).slice(0, 8)}`);
        void speakOnce({ text }, sessionId);
      } catch (error) {
        note('remind:error', String((error && error.message) || error));
      }
    }

    /**
     * **引擎起不来这件事必须有人知道，而且必须能自愈。**
     *
     * 以前的三处毛病：
     *  ① `startServer()` 一律 3 分钟节流、失败也不清 → 第一次没拉起来，后面三分钟全 `spawn=false`；
     *  ② `spawn=false` 之后照样 `while` 空等 90 秒 —— 等一个根本没被启动的服务；
     *  ③ 超时后把整批台词 `shift()` 丢掉，**只写一行日志**，界面还写着"起来后自动补念"。
     *
     * 现在：`spawn=false` 时不再干等，改为**在等待窗口内到点补拉一次**（`force`）；
     * 就绪回报 `markServerReady()`（节流恢复 3 分钟）、超时回报 `markServerFailed()`（退避缩到 15 秒）；
     * 丢掉的每一句都记进 `runtime.lastVoiceFailure`，由 `/state` 交给界面显示。
     */
    function kickServer() {
      if (serverStarting) return;
      serverStarting = true;
      const startedAt = Date.now();
      const waitMs = Number(cfg.startWaitMs || 90000);
      const spawned = breezeTts().startServer();
      note('server:start', `spawn=${spawned} waitMs=${waitMs}`);
      void (async () => {
        const deadline = startedAt + waitMs;
        let forced = false;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1500));
          // 1.3.17：插件已卸载 → 立即退出，不再探活/补拉、不再写日志
          if (disposed) { serverStarting = false; return; }
          if (await breezeTts().healthy()) {
            serverStarting = false;
            breezeTts().markServerReady();
            note('server:ready', `${Date.now() - startedAt}ms`);
            await flushPending();
            return;
          }
          // 节流到点还没起来 → 补拉一次（只补一次，免得刷出一堆控制台窗口）
          if (!forced) {
            const info = breezeTts().spawnInfo();
            if (info.retryInMs <= 0) {
              forced = true;
              const again = breezeTts().startServer(true);
              note('server:retry-spawn', `spawn=${again} after=${Date.now() - startedAt}ms failedWindow=${info.failed}`);
            }
          }
        }
        serverStarting = false;
        breezeTts().markServerFailed();
        const bootFailure = `BreezeTTS 没能在 ${Math.round(waitMs / 1000)} 秒内起来（${cfg.startScript || '未配置 startScript'}）`;
        breezeTts().lastError = bootFailure;
        note('server:timeout', bootFailure);
        dropPending(`engine-timeout: ${bootFailure}`);
      })();
    }

    /**
     * **丢弃要留证**。以前只写一行 `server:drop`，
     * 界面却挂着"起来后自动补念"——用户以为模型没说话。
     * 现在把"什么时候、为什么、丢了几句、第一句是什么"记进 `runtime.lastVoiceFailure`，`/state` 交给界面显示。
     */
    function dropPending(reason) {
      const count = pendingLines.length;
      if (!count) return 0;
      const sample = String(pendingLines[0]?.cleaned || '').slice(0, 40);
      while (pendingLines.length) {
        const dropped = pendingLines.shift();
        note('server:drop', dropped.cleaned.slice(0, 60));
      }
      runtime.lastVoiceFailure = { at: new Date().toISOString(), reason, count, sample };
      note('voice:dropped', `count=${count} reason=${reason}`);
      return count;
    }

    /** 端点就绪后把攒着的话一句句念出来（走同一条串行队列）。 */
    async function flushPending() {
      while (pendingLines.length) {
        const item = pendingLines.shift();
        try {
          startStreaming(item.cleaned, item.overrides, item.sessionId, item.turnHint);
          note('server:flushed', item.cleaned.slice(0, 60));
        } catch (error) {
          note('server:flush-error', String((error && error.message) || error));
        }
      }
    }

    /**
     * 流式播报：先入账（客户端马上能拿到 URL），后台合成时把音频块追加入账条目，
     * `/audio/<id>` 边到边写 → 浏览器边下边播。首音延迟从"整段合成完"降到"第一块音频"。
     */
    /**
     * 一段"文本 + 气口"混合内容 → 逐块入队：文本走 speakOnce，气口走 pushPause。
     * 没有气口标记时就等价于一次 speakOnce（不额外开销）。
     */
    async function enqueueLine(text, sessionId, spec, extra) {
      const parts = splitPause(text);
      /*
       * T5：**长文本切片**，让合成与播放并行。
       *
       * 本机引擎串行，一整段 40 秒的播报要等整段合成完才开口；机器一忙（开着游戏）合成掉到 1× 以下，
       * 句中就垫底。切成 40~70 字一片之后，B 片在合成时 A 片已经在播 —— 只要单片合成快于单片播放，就永不垫底。
       *
       * 片与片之间**不留气口**：同一个 `pieceGroup` 的片由客户端背靠背播（`segmentGapMs` 只在不同段之间用），
       * 否则每片之间插 500 ms 会把"抗卡顿"换成"一句一顿"，更难受。
       *
       * ⚠ 这里**不能**再对"只有一块文本"提前 return —— 第一版就写了那个早退，于是最常见的情况
       * （一句话、没有 `[停顿N秒]`）根本不走切片，自测直接抓到。
       */
      // 1.3.15：切片已停用，这个值恒为 0（`chunkMaxChars()` 里有解释与恢复办法）
      const chunkMax = chunkMaxChars();
      // 1.3.19（方案 A）：不再按弱/中/强档硬砍模型传入的文本；仅超过引擎单段安全阀时按句拆段完整播完
      const safeMax = segmentSafetyMaxChars();
      const results = [];
      for (const part of parts) {
        if (part.type === 'pause') {
          pushPause(part.ms, sessionId, extra?.turn);
          results.push({ status: 'queued', chars: 0, pauseMs: part.ms });
          continue;
        }
        let pieces = [part.text];
        let safetySplit = false;
        if (chunkMax >= 20) {
          const split = splitForChunking(part.text, chunkMax);
          if (split.length) pieces = split;
          if (pieces.length > 1) {
            note('chunk:split', `chars=${String(part.text).length} pieces=${pieces.length} max=${chunkMax} sizes=${pieces.map((one) => one.length).join(',')}`);
          }
        } else {
          const cleanedPart = cleanForSpeech(part.text);
          if (cleanedPart.length > safeMax) {
            const split = splitForChunking(cleanedPart, safeMax, Math.max(40, Math.floor(safeMax * 0.65)));
            if (split.length > 1) {
              pieces = split;
              safetySplit = true;
              note('speak:split', `chars=${cleanedPart.length} pieces=${pieces.length} safeMax=${safeMax} sizes=${pieces.map((one) => one.length).join(',')}`);
            }
          }
        }
        const group = pieces.length > 1 ? nextPieceGroup() : '';
        for (let i = 0; i < pieces.length; i += 1) {
          const meta = group ? { pieceGroup: group, pieceIndex: i + 1, pieceCount: pieces.length } : null;
          // G0（0.96.0）：一次性风格参数跟着这一行往下走（同一句话被切开时，每一块都带同一套）
          const res = await speakOnce({
            text: pieces[i],
            instructions: extra?.instructions,
            cfg_scale: extra?.cfg_scale,
            style: extra?.style,
          }, sessionId, spec, extra?.turn, meta);
          results.push(safetySplit ? { ...res, split: true } : res);
        }
      }
      return results;
    }

    function startStreaming(cleaned, overrides, sessionId, turnHint, pieceMeta) {
      // A2：云端引擎不认本机音色名，进合成前先换成它认得的（或干脆不发）。
      if (overrides) overrides.voice = voiceForEngine(overrides.voice);
      seq += 1;
      const id = `${seq}-${createHash('sha1').update(`${cleaned}|${Date.now()}`).digest('hex').slice(0, 8)}`;
      const entry = {
        id,
        seq,
        kind: 'speech',
        // 兜底播报是在 turn/end 之后异步跑的，那时 turnState 已经删掉，
        // 以前这里会落到 turn=0 —— 于是 /turn 按轮次查不到，按钮就报"这一轮没有语音"。
        turn: Number(turnHint ?? turnState.get(sessionId)?.turn ?? 0),
        file: '',
        text: cleaned,
        chars: cleaned.length,
        ms: 0,
        cached: false,
        session: sessionId || '',
        // T5：这一条是某一段的第几片（多片时才非空）—— 客户端据此"背靠背播、不插气口"
        pieceGroup: pieceMeta?.pieceGroup || '',
        pieceIndex: Number(pieceMeta?.pieceIndex) || 0,
        pieceCount: Number(pieceMeta?.pieceCount) || 0,
        chunks: [],
        readers: 0,
        done: false,
        error: '',
        wake: null,
      };
      remember(entry);
      const push = (buf) => {
        entry.chunks.push(buf);
        const wake = entry.wake;
        entry.wake = null;
        if (wake) wake();
      };
      void (async () => {
        try {
          // **音色先对齐，再开口**。
          // 以前：`state.json` / `cast.json` 里留着一个引擎声音库里没有的 id→
          // 每句都先 404 一次，再走"设计模式"重念；而重念那次会把已经吐出去的 chunk 清空
          // （下面是 `entry.chunks.length = 0`），客户端手里就是一段坏流 → 很可能整体重拉。
          // 现在开口前用 60 秒缓存的音色清单校验一次：不在库里就直接走设计模式，并记一行 `voice:not-live`。
          if (runtime.tts.engine.kind === 'breeze' && overrides && overrides.voice) {
            const items = await listVoices().catch(() => []);
            const ids = (Array.isArray(items) ? items : []).map((v) => v && v.id).filter(Boolean);
            if (ids.length && !ids.includes(overrides.voice)) {
              const preset = String(cfg.voicePreset || '');
              const next = preset && ids.includes(preset) ? preset : '';
              note('voice:not-live', `${overrides.voice} 不在引擎声音库（${ids.length} 个）→ ${next || '(设计模式)'}`);
              overrides.voice = next;
            }
          }
          let result;
          try {
            result = await withEngineFallback((inst) => inst.enqueue(() => inst.synthesizeStream(cleaned, overrides, push)));
          } catch (error) {
            const message = String((error && error.message) || error);
            const effectiveVoice = overrides.voice === undefined ? cfg.voice : overrides.voice;
            // 音色名失效：退回声音设计模式重念一次（已经吐出去的字块作废，客户端会重新拉）
            if (effectiveVoice && /voice|音色/i.test(message)) {
              note('voice:fallback', `${effectiveVoice} → ${message}`);
              overrides.voice = '';
              entry.chunks.length = 0;
              result = await runtime.tts.enqueue(() => runtime.tts.synthesizeStream(cleaned, overrides, push));
            } else {
              throw error;
            }
          }
          entry.file = result.file;
          entry.ms = result.ms;
          entry.cached = Boolean(result.cached);
          // P1：这句话在发出去之前被擦掉了什么（模型在用别家引擎的记号时，这里是唯一线索）
          {
            const droppedList = (result && result.sanitize && result.sanitize.dropped) || [];
            if (droppedList.length) {
              note('speak:sanitize', `engine=${runtime.tts.engine.id} kind=${runtime.tts.engine.kind} dropped=${droppedList.length} [${droppedList.slice(0, 6).join(', ')}]`);
            }
          }
          // A3：云端这次真的用某个音色念出来了 → 记进该 provider 的「用过的音色」，
          // 面板的音色下拉就会带上它（下次不用凭记忆手打）。
          if (runtime.tts.engine.kind !== 'breeze' && overrides.voice) rememberVoice(runtime.tts.engine.id, overrides.voice);
          scheduleHistorySave();
          runtime.tts.lastError = '';
          // 这一句真的念成了 → 清掉"上次没念成"的告警
          if (runtime.lastVoiceFailure) runtime.lastVoiceFailure = null;
        } catch (error) {
          entry.error = String((error && error.message) || error);
          // 失败的这一段**要能被看到**，不能只躺在 events.log 里
          runtime.lastVoiceFailure = { at: new Date().toISOString(), reason: entry.error, count: 1, sample: cleaned.slice(0, 40) };
          runtime.tts.lastError = entry.error;
          note('stream:error', entry.error);
        } finally {
          entry.done = true;
          const wake = entry.wake;
          entry.wake = null;
          if (wake) wake();
          releaseEntryChunks(entry);
          // done 之后再落一次盘。以前的落盘只挂在"入账"和"messageId 登记"上，
          // 最后一段合成完时可能刚好没人再触发保存 → 重启后这段就没了。
          scheduleHistorySave();
        }
      })();
      return {
        status: 'queued',
        chars: cleaned.length,
        ms: 0,
        cached: false,
        streaming: true,
        id,
        url: `${ROUTE_PREFIX}audio/${id}.wav`,
      };
    }


    /** 播报音量：0~1，非法值回落到 1；只保留两位小数，免得 state.json 里一堆浮点尾巴。 */
    function clampVolume(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return 1;
      return Math.min(1, Math.max(0, Math.round(n * 100) / 100));
    }


    /**
     * 1.3.15：**长播报切片停用**。
     *
     * 行为恒为"整段合成"；`splitForChunking()` 与 `g0-g1` 的 T5 组**保留**当回归样本 ——
     * 将来要恢复只改这一个函数，别去翻旧代码。盘上的 `chunkChars` 不清（只记一条 `chunk:disabled`）。
     */
    let chunkDisabledNoted = false;
    function chunkMaxChars() {
      const want = Number(cfg.chunkChars) || 0;
      if (want > 0 && !chunkDisabledNoted) {
        chunkDisabledNoted = true;
        note('chunk:disabled', `was=${want} 1.3.15 起停用，按整段合成`);
      }
      return 0;
    }

    /**
     * 换唤醒词：写关键词文件 + 重启 worker。
     *
     * **为什么必须重启**：sherpa 的 spotter 在 `init` 时把关键词读进模型，没有热换接口。
     * 失败时返回 `{ok:false}`，调用方保留旧词（宁可"没换成功"，也不能拿错的词去听）。
     */
    function applyWakeWord(word) {
      const { root, modelDir } = wakePaths();
      wakeSpotter.kwsDir = root;
      wakeSpotter.modelDir = modelDir || '';
      wakeSpotter.threshold = Number(cfg.wake && cfg.wake.threshold) || 0.25;
      const out = wakeSpotter.writeKeywords(word);
      if (out.ok) wakeSpotter.restart();
      return out;
    }

    /**
     * 开机后第一次真要听之前，把 `cfg.wake.word` 与盘上的关键词文件对齐一次（只跑一次）。
     *
     * 场景：用户上次把词改成 A 并存进 `state.json`，中间我们换过模型目录/删过文件，
     * 这时关键词文件可能是旧的甚至是默认词 —— 不对齐就会"界面说 A、其实在听 B"。
     */
    function ensureWakeKeywords() {
      if (wakeWordSynced) return;
      wakeWordSynced = true;
      const out = applyWakeWord(String((cfg.wake && cfg.wake.word) || '轻语在吗'));
      if (!out.ok) note('wake:word-unsupported', `word=${cfg.wake && cfg.wake.word} reason=${out.reason}`);
      else note('wake:words', `word=${out.word}`);
    }

    /**
     * F8（1.3.13）：唤醒设置的归一化 —— **唯一**一处校验。
     *
     * 盘上读回来的（`restore()`）与 `POST /state` 传进来的都走它：那两处是两份白名单，
     * 历史上漏一处就"重启即丢"（`06` 坑 62 栽过五次）。字段加减只改这一个函数。
     */
    /**
     * 1.3.17：用户可配置目录（`POST /gen {action:'dir'}` / `POST /state {wake:{kwsDir}}`）边界校验：
     * 拒绝控制字符、UNC 网络路径（`\\...` / `//...`）、Windows 系统目录与磁盘根目录。
     */
    function unsafeUserDirReason(raw) {
      const value = String(raw || '').trim();
      if (!value) return '';
      if (/[\x00-\x1f]/.test(value)) return '路径含控制字符，已拒绝';
      if (/^(\\\\|\/\/)/.test(value)) return '不允许使用 UNC 网络路径';
      const abs = resolve(value);
      if (/^(\\\\|\/\/)/.test(abs)) return '不允许使用 UNC 网络路径';
      const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const target = norm(abs);
      const blocked = new Set([
        norm(resolve(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows')),
        'c:/windows',
        'c:/program files',
        'c:/program files (x86)',
        'c:/programdata',
      ]);
      for (const base of blocked) {
        if (base && (target === base || target.startsWith(`${base}/`))) {
          return `不允许指向系统目录（${abs}）`;
        }
      }
      if (/^[a-z]:$/.test(target)) return `不允许直接指向磁盘根目录（${abs}）`;
      return '';
    }

    const WAKE_MODES = new Set(['always', 'focus']);
    function normWake(input, base) {
      const src = input && typeof input === 'object' ? input : {};
      const prev = base && typeof base === 'object' ? base : {};
      const rawWord = typeof src.word === 'string' ? src.word.trim().slice(0, 16) : '';
      const word = rawWord || (typeof prev.word === 'string' && prev.word ? prev.word : '轻语在吗');
      const finiteNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : NaN);
      const windowRaw = Number.isFinite(finiteNum(src.windowMs)) ? finiteNum(src.windowMs) : finiteNum(prev.windowMs);
      const thresholdRaw = Number.isFinite(finiteNum(src.threshold)) ? finiteNum(src.threshold) : finiteNum(prev.threshold);
      const rawKwsDir = typeof src.kwsDir === 'string' ? src.kwsDir.trim() : String(prev.kwsDir || '').trim();
      const safeKwsDir = rawKwsDir && !unsafeUserDirReason(rawKwsDir) ? rawKwsDir : '';
      return {
        enabled: typeof src.enabled === 'boolean' ? src.enabled : Boolean(prev.enabled),
        word,
        mode: WAKE_MODES.has(src.mode) ? src.mode : (WAKE_MODES.has(prev.mode) ? prev.mode : 'always'),
        submit: typeof src.submit === 'boolean' ? src.submit : prev.submit !== false,
        windowMs: Math.max(3000, Math.min(20000, Number.isFinite(windowRaw) ? windowRaw : 8000)),
        kwsDir: safeKwsDir,
        modelBase: typeof src.modelBase === 'string' ? src.modelBase.trim() : String(prev.modelBase || '').trim(),
        threshold: Math.max(0.05, Math.min(0.95, Number.isFinite(thresholdRaw) ? thresholdRaw : 0.25)),
      };
    }


    /**
     * 某一段该用哪个嗓音（现在：**先看界面选的是单音色还是多音色**）：
     *  - 单音色（`multiVoice=false`）→ cast 完全不参与，只用「会话记忆 > 全局默认」那一把嗓子；
     *    `speaker` 只当"谁在说"的标注，段级语气（正文括号 / `segments[].tone`）照旧生效。
     *  - 多音色（`multiVoice=true`）→ 先按 speaker 名字在 cast.json 里找人，再按 voice id 找人；
     *    voice 非空 → 必须是声音库里真实存在的音色；voice 为空但有 tone → 设计模式现造嗓子。
     * 任何一种对不上，都退回会话音色，绝不让一段哑掉。
     */
    async function resolveSegmentVoice(line, sessionId) {
      // 裁决：声音分配以界面选择为准。多音色关掉后，cast.json 里还有内容也不许顶掉单音色。
      const cast = cfg.multiVoice ? readCast() : [];
      const speaker = String(line && line.speaker ? line.speaker : '').trim();
      const voiceId = String(line && line.voice ? line.voice : '').trim();
      const named = speaker ? cast.find((item) => item.name === speaker) : null;
      const byVoice = !named && voiceId ? cast.find((item) => item.voice && item.voice === voiceId) : null;
      const entry = named || byVoice;
      const fallback = { voice: voiceForSession(sessionId), instructions: (line && line.instructions) || '', seed: null };
      if (!entry) {
        // 多音色下没写 speaker 时落**主角色**（cast 里第一个非「旁白」的条目）。
        // 旁白默认不参与日常汇报，所以 speaker 缺失时不往旁白兜。
        const lead = cfg.multiVoice ? leadSpeaker() : null;
        if (!lead) return fallback;
        note('voice:no-speaker', `未指定 speaker，用主角色 ${lead.name} → ${lead.voice || '设计模式'}`);
        return {
          voice: lead.voice || '',
          instructions: (line && line.instructions) || lead.tone || '',
          seed: Number.isFinite(lead.seed) ? lead.seed : null,
        };
      }
      if (entry.voice) {
        const available = await listVoices().catch(() => []);
        if (available.length && !available.some((item) => item.id === entry.voice)) {
          note('voice:not-in-library', `${entry.name} → ${entry.voice} 不在声音库，退回会话音色`);
          return { ...fallback, instructions: fallback.instructions || entry.tone, seed: entry.seed };
        }
      } else if (!entry.tone) {
        note('voice:cast-empty', `${entry.name} 既没有 voice 也没有 tone，退回会话音色`);
        return fallback;
      }
      // 段级 tone（正文括号 / segments[].tone）优先，cast 里的固定 tone 只做兜底
      return { voice: entry.voice, instructions: (line && line.instructions) || entry.tone || '', seed: entry.seed };
    }

    /** 某个会话实际该用的音色：会话自己记的优先，其次全局默认。 */
    function voiceForSession(sessionId) {
      const remembered = sessionId ? cfg.sessions?.[sessionId]?.voice : undefined;
      return typeof remembered === 'string' ? remembered : (cfg.voice || '');
    }

    /** 只用于日志：这次 speak 实际会用哪个音色。 */
    function overridesForLog(args, sessionId) {
      if (args && typeof args.voice === 'string' && args.voice.trim()) return args.voice.trim();
      return voiceForSession(sessionId) || '-';
    }

    /**
     * 上一次"该念却没念成"，要在下一次 `speak` 的回执里带回去。
     * 不这么做的话，模型永远以为每一句都念了。
     * 超过 10 分钟的老账不再提，免得每轮都翻旧账。
     */
    function voiceFailureNote() {
      if (!runtime.lastVoiceFailure) return '';
      const at = Date.parse(runtime.lastVoiceFailure.at || '');
      if (Number.isFinite(at) && Date.now() - at > 10 * 60 * 1000) return '';
      const why = String(runtime.lastVoiceFailure.reason || '').replace(/^engine-timeout:\s*/, '');
      return `⚠ 上次有 ${runtime.lastVoiceFailure.count} 句没念成：${why}`;
    }

    async function speakOnce(input, sessionId, spec, turnHint, pieceMeta) {
      syncTone();
      const rawCleaned = cleanForSpeech(input?.text);
      const capLimit = Number.isFinite(Number(input?.maxChars)) && Number(input.maxChars) > 0
        ? Number(input.maxChars)
        : segmentSafetyMaxChars();
      const cleaned = capText(rawCleaned, capLimit);
      if (!cleaned) return { status: 'error', reason: '没有可念的文字', chars: 0 };
      const wasTruncated = cleaned.length < rawCleaned.length;
      if (wasTruncated) {
        note('speak:truncated', `raw=${rawCleaned.length} kept=${cleaned.length} limit=${capLimit}`);
      }
      const withTrunc = (out) => (wasTruncated ? { ...out, truncated: true, rawChars: rawCleaned.length } : out);

      const overrides = {};
      // 音色优先级：cast.json 逐段指定（多角色演出）> 会话记忆 > 全局默认。
      // 工具参数依旧不能覆盖（那个 bug 的教训）。
      if (spec && typeof spec === 'object') {
        overrides.voice = typeof spec.voice === 'string' ? spec.voice : voiceForSession(sessionId);
        if (spec.instructions) overrides.instructions = spec.instructions;
        if (Number.isFinite(spec.seed)) overrides.seed = Number(spec.seed);
      } else if (typeof spec === 'string' && spec.trim()) {
        overrides.voice = spec.trim();
      } else {
        // 多音色下没有指定说话人 → 主角色（旁白默认不参与日常汇报）
        const lead = cfg.multiVoice ? leadSpeaker() : null;
        overrides.voice = lead ? (lead.voice || '') : voiceForSession(sessionId);
        if (lead && lead.tone) overrides.instructions = lead.tone;
      }
      if (input?.instructions) overrides.instructions = input.instructions;
      if (input?.cfg_scale !== undefined && input?.cfg_scale !== null) overrides.cfg_scale = input.cfg_scale;
      /*
       * G0（0.96.0）：**一次性**风格参数。
       *
       * 只写进这一次的 `overrides`，绝不碰 `cfg` / `provider.style` / `state.json` ——
       * 下一次不传就回到面板上的全局风格（合并顺序 `overrides > style > cfg` 在 lib 的 `resolveParams()` 里）。
       * 所以没有"清理"这回事，也没有开关：传了就是这一次，不传就是默认。
       * 白名单与夹值走 `pickCallStyle()`（与面板的 `coerceStyle()` 同源）；这家认不认识由 `sanitizeForEngine()` 判。
       */
      const style = input?.style && typeof input.style === 'object' ? pickCallStyle(input.style) : null;
      if (style && Object.keys(style).length) {
        for (const [key, value] of Object.entries(style)) overrides[key] = value;
        note('speak:style', `keys=${Object.keys(style).join('+')} engine=${runtime.tts.engine.id} chars=${cleaned.length}`);
      }

      // （A2）：云端引擎不套本机那套探活/自启/安装引导 —— 直接开播，
      // 失败交给 `withEngineFallback` 与兜底链（`10` §6）。
      if (runtime.tts.engine.kind !== 'breeze') {
        return withTrunc(startStreaming(cleaned, overrides, sessionId, turnHint, pieceMeta));
      }

      if (await runtime.tts.healthy()) {
        return withTrunc(startStreaming(cleaned, overrides, sessionId, turnHint, pieceMeta));
      }

      if (!cfg.autoStartServer) {
        runtime.tts.lastError = `连不上 BreezeTTS（${cfg.baseUrl}），先按配置里的 startScript 启动 BreezeTTS（安装引导会写入）`;
        return withTrunc({ status: 'error', reason: runtime.tts.lastError, chars: cleaned.length });
      }

      // 本机根本没装（startScript 不存在）→ 不要傻等 90 秒，直接让模型去走安装引导
      const inst = await installState();
      if (inst.state === 'missing') {
        return withTrunc({
          status: 'error',
          chars: cleaned.length,
          reason: 'engine-missing: 本机没装 BreezeTTS2。先问用户要不要安装，再按 tts_probe → 选档 → 确认用途 → 问路径 → tts_install 的顺序走。',
        });
      }

      // 端点没开：排进队列 + 后台拉起，立刻返回，不卡回合
      if (!pendingLines.some((item) => item.cleaned === cleaned)) {
        pendingLines.push({ cleaned, overrides, sessionId, turnHint });
      }
      kickServer();
      note('speak:waiting', `chars=${cleaned.length} pending=${pendingLines.length}`);
      return withTrunc({
        status: 'starting',
        chars: cleaned.length,
        reason: 'BreezeTTS 正在启动，起来后会自动补念这一句',
      });
    }

    /** 追加一行诊断日志（1.3.22：串行写盘 + 超 4 MB 自动轮转为 events.log.1，失败不影响主流程）。 */
    const EVENTS_LOG_MAX_BYTES = 4 * 1024 * 1024;
    let noteChain = Promise.resolve();
    let noteBytes = -1;
    function note(kind, detail) {
      try {
        const line = `${new Date().toISOString()} ${kind} ${detail ?? ''}\n`;
        const lineBytes = Buffer.byteLength(line, 'utf8');
        const logPath = join(dataDir(), 'events.log');
        const limit = Number.isFinite(Number(cfg.eventsLogMaxBytes)) && Number(cfg.eventsLogMaxBytes) > 0
          ? Number(cfg.eventsLogMaxBytes)
          : EVENTS_LOG_MAX_BYTES;
        noteChain = noteChain.then(async () => {
          if (noteBytes < 0) {
            const st = await stat(logPath).catch(() => null);
            noteBytes = st ? st.size : 0;
          }
          if (noteBytes + lineBytes > limit && noteBytes > 0) {
            await rename(logPath, `${logPath}.1`).catch(() => {});
            noteBytes = 0;
          }
          await appendFile(logPath, line, 'utf8');
          noteBytes += lineBytes;
        }).catch(() => {});
      } catch { /* ignore */ }
    }

    /* ───────── ：出厂音色预设 + 自动入库 ───────── */

    /**
     * 两把出厂音色。描述与种子是**用户逐条听过定稿**的，改动等于换嗓子。
     * 它们会由 `ensurePresetVoice()` 就地生成参考音频并存进引擎音色库，名字就是 girl / boy——
     * 这样新装用户第一句话就不是"现场随机合成"的声音，下拉里也有实打实的选项。
     */
    const PRESET_VOICES = {
      girl: {
        label: 'girl · 少女',
        seed: 349,
        tone: '一位十六七岁的少女，声音清亮偏软，音色干净，带一点点害羞和拘谨，语速自然，不冷淡、不撒娇、不要太小声。',
      },
      boy: {
        label: 'boy · 学长',
        seed: 673,
        tone: '一位二十出头到二十五岁的成年男性，声音清朗偏沉，音色干净，语速平稳不紧不慢，语气冷静克制，说话有分寸，像靠得住的学长，尾音收得干净，不热情、不轻浮。',
      },
    };
    /** 存音色时用的参考台词：5~10 秒、单人、逐字稿就是这个字符串本身。 */
    const PRESET_REF_TEXT = '你好，我是这里的语音助手，平时就这样陪你说话。你想让我说得轻一点，或者快一点，都可以直接告诉我。';

    /**
     * 修 WAV 头。引擎的流式输出把 `data` 长度写成 `0xFFFFFFFF`（chunked，长度未知），
     * 原样当参考音频喂回去会让编码器按这个长度读、越界把进程读崩。
     * 这里按真实字节数重写 RIFF 与 data 两处长度，其余字节原样保留。
     */
    function repairWavHeader(buf) {
      if (!Buffer.isBuffer(buf) || buf.length < 44) return buf;
      if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return buf;
      let pos = 12;
      let dataStart = -1;
      let fmt = null;
      while (pos + 8 <= buf.length) {
        const id = buf.toString('ascii', pos, pos + 4);
        const len = buf.readUInt32LE(pos + 4);
        if (id === 'fmt ') {
          // fmt 块体：format(2) channels(2) rate(4) byteRate(4) blockAlign(2) bits(2)
          fmt = { channels: buf.readUInt16LE(pos + 10) || 1, rate: buf.readUInt32LE(pos + 12) || 24000 };
        }
        if (id === 'data') { dataStart = pos + 8; break; }
        pos += 8 + len + (len % 2);
      }
      if (dataStart < 0 || !fmt) return buf;
      const pcm = buf.subarray(dataStart);
      const head = Buffer.alloc(44);
      head.write('RIFF', 0, 'ascii');
      head.writeUInt32LE(36 + pcm.length, 4);
      head.write('WAVE', 8, 'ascii');
      head.write('fmt ', 12, 'ascii');
      head.writeUInt32LE(16, 16);
      head.writeUInt16LE(1, 20);                 // PCM
      head.writeUInt16LE(fmt.channels, 22);
      head.writeUInt32LE(fmt.rate, 24);
      head.writeUInt32LE(fmt.rate * 2 * fmt.channels, 28);
      head.writeUInt16LE(2 * fmt.channels, 32);
      head.writeUInt16LE(16, 34);
      head.write('data', 36, 'ascii');
      head.writeUInt32LE(pcm.length, 40);
      return Buffer.concat([head, pcm]);
    }

    /** 引擎声音库里现有哪些 id（只看已保存的）。 */
    async function savedVoiceIds() {
      try {
        const items = await listVoices();
        return new Set(items.map((item) => String(item && item.id ? item.id : '')));
      } catch { return new Set(); }
    }

    /**
     * 把一个"设计音色"存进引擎音色库：合成参考音频 → 修 WAV 头 → POST /v1/voices → 校验 saved。
     * 这是"设计音色"流程的最后一步，出厂预设与用户自选音色都走它。
     */
    async function saveVoiceToLibrary({ name, tone, seed, text }) {
      const id = String(name || '').trim();
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error('音色名只能用字母 / 数字 / - / _（1~32 位）');
      const refText = String(text || '').trim() || PRESET_REF_TEXT;
      const seedVal = numOrNull(seed);
      const art = await breezeTts().enqueue(() => breezeTts().synthesize(refText, {
        voice: '',
        instructions: String(tone || '').trim(),
        seed: seedVal,
        cfg_scale: 4,
      }));
      const raw = await readFile(art.file);
      const fixed = repairWavHeader(raw);
      const form = new FormData();
      form.append('name', id);
      form.append('ref_audio', new Blob([fixed], { type: 'audio/wav' }), `${id}.wav`);
      form.append('ref_text', refText);
      form.append('description', `voice-breeze preset (seed=${seedVal !== null ? seedVal : '-'})`);
      const res = await fetch(new URL('/v1/voices', cfg.baseUrl), { method: 'POST', body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body || !body.id) throw new Error(`入库失败 HTTP ${res.status} ${(body && body.error) || ''}`.trim());
      routes.clearVoicesCache();
      note('voice:save', `id=${body.id} seconds=${body.seconds ?? '-'} saved=${body.saved} chars=${refText.length}`);
      return { id: String(body.id), seconds: Number(body.seconds) || 0, saved: body.saved !== false };
    }

    /** 确保某个出厂预设已在库中；已存在就直接用，不重复入库。返回 {preset, voice, imported}。 */
    async function ensurePresetVoice(key) {
      const name = String(key || '').trim().toLowerCase();
      const preset = PRESET_VOICES[name];
      if (!preset) throw new Error(`没有这个出厂预设：${key}（可选 ${Object.keys(PRESET_VOICES).join(' / ')}）`);
      if (!(await breezeTts().healthy())) {
        await breezeTts().ensureServer?.().catch(() => {});
      }
      const have = await savedVoiceIds();
      let imported = false;
      if (!have.has(name)) {
        await saveVoiceToLibrary({ name, tone: preset.tone, seed: preset.seed });
        imported = true;
      }
      return { preset: name, voice: name, imported, label: preset.label };
    }


    /**
     * 按当前「播报强度」给 verbalize 定档（规则驱动，不额外调用模型）。
     * 强度取代了  的"按步数自动分档"：用户一个旋钮决定念多长、想多细，两套规则不再打架。
     */
    /**
     * （方案 A）：AI 即兴下抽查"角色台词有没有被改写"。
     * 提示词已经要求台词一字不差，这里只做**事后校验**：把正文里 `角色名：…` 的台词抽出来，
     * 归一化（去标点空白）后在即兴稿里找；找不到就记一条 `adapted:line-missed`。
     * 只记日志，不改播放、不重试。
     */

    // 唤醒子进程与安装/体检管理器
    const install = createInstallManager({
      cfg,
      dataDir,
      getTts,
      breezeTts,
      persist,
      note,
      ensurePresetVoice,
      ensureWakeKeywords,
      getWakeWordSynced: () => wakeWordSynced,
      setWakeWordSynced: (v) => { wakeWordSynced = Boolean(v); },
      moveFileCrossDevice,
      PRESET_VOICES,
      PLUGIN_VERSION,
    });
    const {
      wakeSpotter, installState, probeHardware, recommendTiers, validateInstallPathValue,
      validateInstallDir, runInstall, resolveSherpaModuleDir, wakePaths,
      wakeSnapshot, setupSnapshot, wakeModelStatus, runWakeInstall,
    } = install;

    const routes = createHostRoutes({
      cfg,
      ctx,
      runtime,
      dataDir,
      cacheDir,
      getTts,
      nextSeq: () => { seq += 1; return seq; },
      getSeq: () => seq,
      isServerStarting: () => serverStarting,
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
      setWakeWordSynced: (v) => { wakeWordSynced = Boolean(v); },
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
    });
    const {
      handler, listVoices, generatedDir, setGeneratedDir, generatedList,
      trashStats, pruneTrash, emptyTrash, runConvert, runDesignVoice, runGenerate,
    } = routes;

    function hashText(text) {
      return createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
    }


    /** 按当前播报模式决定这一轮说什么；永远返回非空数组（最后一道是固定短语）。 */
    async function decideLines(state) {
      const sentence = capText(firstSpeakableSentence(state.text), effectiveMaxChars());
      const summary = capText(buildSummaryLine({ steps: state.steps, sentence }), effectiveMaxChars());
      const fixed = cfg.fixedText || '这轮跑完了，细节在正文。';
      const mode = cfg.fallback;

      // 角色扮演 + 照本念：不调模型，直接按标记切正文
      if (mode === 'roleplay' && cfg.narrationMode === 'script') {
        const body = String(state.text || '');
        if (/[：:]/.test(body)) {
          const spoken = state.spokenIds || new Set();
          const lines = splitScript(body, readCast()).filter((line) => !spoken.has(hashText(line.text)));
          if (lines.length) return lines;
          note('script:empty', `textLen=${body.length} 没有可识别的说话人标记`);
        } else {
          note('script:no-marker', `textLen=${body.length} 整轮没有冒号`);
        }
        // C 优先：这一轮模型自己调过 speak（普通问答）→ 不再补念，避免重复
        if (state.spoke) return [];
        // B 兜底：整轮零标记 → 落到下面的 roleplay 分支走 verbalize（即兴），免得"问个普通问题却一点声音都没有"
        note('script:fallback-narration', '正文没有可念的标记行，改用 AI 即兴播一次');
      }

      if (mode === 'authored' || mode === 'roleplay') {
        const toLines = (segments) => segments.map((seg) => ({
          text: cleanForSpeech(seg.text) || seg.text,
          instructions: seg.tone || '',
          voice: seg.voice || '',
          speaker: seg.speaker || '',
        }));
        const isRoleplay = mode === 'roleplay';
        // 角色扮演 + 照本念、且正文里没有可念的标记 → 直接走"总结"，不要先演一遍
        const firstPass = isRoleplay && cfg.narrationMode === 'script' ? { summary: true } : {};
        const first = await verbalize(state, firstPass);
        if (first.segments.length) {
          // （方案 A）：即兴稿出来后抽查台词完整性；只记日志，不改变播放
          if (isRoleplay && cfg.narrationMode === 'adapted') {
            verifyAdaptedLines(state.text, first.segments);
            // 强度承诺的**段数下限**（强 = 至少两段）。不够就按句末标点确定性补切，
            // 不改写、不增删内容——只把同一段话拆成两段念。
            const want = ROLEPLAY_STRENGTHS[cfg.strength]?.minSegments || 1;
            const boosted = enforceMinSegments(first.segments, want, effectiveMaxChars());
            if (boosted !== first.segments) {
              note('adapted:min-segments', `strength=${cfg.strength} from=${first.segments.length} to=${boosted.length}`);
            }
            /*
             * 2026-11-18：**段数上限的事后兜底**。
             *
             * 提示词已经按档位要了段数（弱 1 / 中 ≤3 / 强不限），但模型不一定听 ——
             * 实测那一轮它给了 9 段。这里按同一档位合并（合并**不丢字**，只改"谁单独成段"），
             * 与 `speak` 工具那条路用同一个 `mergeSegmentsDown()`。
             * 顺序不能反：先补下限（强档拆成 ≥2 段）再压上限，否则强档会被压回一段。
             */
            const cap = Number(ROLEPLAY_STRENGTHS[cfg.strength]?.maxSegments) || 0;
            const capped = mergeSegmentsDown(boosted, cap);
            if (capped !== boosted) {
              note('adapted:merged-segments', `strength=${cfg.strength} from=${boosted.length} to=${capped.length} max=${cap} chars=${capped.reduce((n, one) => n + String(one.text || '').length, 0)}`);
            }
            return toLines(capped);
          }
          return toLines(first.segments);
        }

        // 角色扮演的所有兜底都改成：按当前强度做一次"本轮总结"，绝不直接念固定短语
        if (isRoleplay) {
          const scripted = splitScript(state.text, readCast());
          if (scripted.length) {
            note('speech:fallback-script', `segments=${scripted.length}`);
            return scripted;
          }
          const second = await verbalize(state, { summary: true, retry: true });
          if (second.segments.length) {
            note('speech:fallback-summary', `segments=${second.segments.length} strength=${cfg.strength}`);
            return toLines(second.segments);
          }
          note('speech:fallback-fixed', '总结也失败，才退回固定短语');
          return [{ text: fixed, instructions: '' }];
        }
        note('speech:fallback-sentence', `复述没产出文字（finish/预算），退回首句 ${sentence.length} 字`);
        return [{ text: sentence || fixed, instructions: '' }];
      }
      // 全文：不调模型、不认标记，把正文按句切段逐字念完（代码块/表格/链接由 cleanForSpeech 剥掉）。
      // 该档**无视** state.spoke：模式优先，模型就算调了 speak 也照样通读。
      if (mode === 'full') {
        const pieces = splitPlainText(state.text, effectiveMaxChars());
        if (pieces.length) {
          note('full:read', `segments=${pieces.length} chars=${pieces.reduce((n, x) => n + x.length, 0)}`);
          return pieces.map((text) => ({ text, instructions: '' }));
        }
        note('full:empty', `textLen=${String(state.text || '').length} 正文没有可念的内容`);
        return [{ text: fixed, instructions: '' }];
      }
      // auto（界面显示「摘要」）：长回合走概览、短回合走首句（现在「首句」不再单独占一档）
      const bigTurn = state.steps >= 4 || String(state.text || '').length >= 400;
      if (!state.text) return [{ text: fixed, instructions: '' }];
      return [{ text: bigTurn ? (summary || fixed) : (sentence || fixed), instructions: '' }];
    }

    /**
     * 模型这一轮没自己开口时，按播报模式补一句。
     * 刻意不阻塞回合：合成与播放全部后台进行，turn/end 立即返回。
     */
    function scheduleSpeech(sessionId, state, from) {
      if (state.scheduled) return;
      if (!cfg.enabled) {
        note('skip:disabled', `from=${from}`);
        return;
      }
      if (state.spoke) {
        // （裁决）：**全文模式不看 spoke**——那一档的契约是"插件把正文从头念一遍"，
        // 只有这一档会走到 decideLines 的 full 分支（其它档的兜底仍然是"模型说过就别补"）。
        // 模型正常不该在这档调 speak；万一调了，speak 那边已经拦下不合成（日志 `speak:skip-full`），
        // 这里的例外只是让契约在代码里真的成立，不再依赖调用顺序。
        if (cfg.fallback !== 'full') {
          note('skip:spoke', `from=${from} session=${sessionId}`);
          return;
        }
      }
      if (state.aborted) {
        note('skip:aborted', `from=${from} session=${sessionId}`);
        return;
      }
      state.scheduled = true;
      void (async () => {
        try {
          const lines = await decideLines(state);
          const who = lines.map((l) => `${l.speaker || '-'}:${l.voice || 'session'}`).join(',');
          note('speech', `from=${from} mode=${cfg.fallback} narration=${cfg.narrationMode} strength=${cfg.strength} steps=${state.steps} textLen=${String(state.text || '').length} segments=${lines.length} who=${who.slice(0, 600)}`);
          // 一次性把所有段都发进合成队列（彼此串行），**不在宿主侧等气口**：
          // 气口交给客户端（segmentGapMs）。这样第二段的合成在上一段播放期间就开始，
          // 不会被"上一段播完 + 气口"再串上"整段合成时间"叠成一大段空白。
          for (const line of lines) {
            if (!line || !line.text) continue;
            if (!state.scheduled) return;
            try {
              const spec = await resolveSegmentVoice(line, sessionId);
              // 记下"这一段最终用了谁的嗓子"：script 段本身不带 voice，解析发生在这一步
              note('segment', `who=${line.speaker || '-'} voice=${spec.voice || '设计模式'} seed=${spec.seed ?? '-'} tone=${JSON.stringify((spec.instructions || '').slice(0, 40))} chars=${line.text.length}`);
              // 兜底（照本念 / AI 即兴 / 摘要）都在 turn/end 之后异步跑，必须显式把本轮 turn 带进账目
              await enqueueLine(line.text, sessionId, spec, { instructions: line.instructions || undefined, turn: state.turn });
              markSpoken(sessionId, line.text);
            } catch (error) {
              note('speech:segment-error', String((error && error.message) || error));
            }
          }
        } catch (error) {
          note('speech:error', String((error && error.message) || error));
          ctx.logger?.warn?.(`${TAG} 兜底播报失败: ${(error && error.message) || error}`);
        }
      })();
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    /** 记下"这一段已经念过了"，供照本念通道去重（这样顺手调一次 speak 不会让整轮静音）。 */
    function markSpoken(sessionId, text) {
      const state = sessionId ? turnState.get(sessionId) : undefined;
      if (!state) return;
      if (!(state.spokenIds instanceof Set)) state.spokenIds = new Set();
      state.spokenIds.add(hashText(text));
    }


    /**
     * 同一事件的**重复投递**去重。
     *
     * 病象：`events.log` 里**每一行都写两遍**（同毫秒、同内容），而 `speech` / `turn-stopping` 那几行是单份。
     * 真因不是写日志的函数被调了两次，而是**同一个 handler 被注册在两个作用域上**：
     * `ctx.on('session/event', …)`（root）+ `agent.ctx.on('session/event', …)`（每个 agent 一条，第三路兜底）——
     * 两路都投递，于是 `onSessionEvent()` 里的每个 `note()` 都写两次。`speech` 只写一份纯属侥幸：
     * `scheduleSpeech()` 自带 `scheduled` 去重，第二次直接 return，没走到 `note()`。
     *
     * 修法**不删任何一路**（第三路是"scoped 派发才可达"的保底，删了可能在别的 DSH 版本上整条哑掉），
     * 而是让 handler 幂等，两个互补判据：
     *  ① **按事件对象身份**（`WeakSet`）—— 两路投递的若是同一个对象，第二次直接返回；
     *  ② **按时间**：agent 那一路只在"root 刚刚没处理过"时才干活（50 ms 闸门）。
     *     这一条是为①不成立（两路各自造了新对象）准备的，同时**保住第三路的原意**：
     *     root 整条不投递时 `lastRootEventAt` 一直是 0，agent 那一路照常工作。
     */
    const seenEventObjects = new WeakSet();
    let lastRootEventAt = 0;
    let dupSkipped = 0;
    function alreadyHandled(event, via) {
      const bump = (detail) => {
        dupSkipped += 1;
        if (dupSkipped <= 2 || dupSkipped % 50 === 0) note('session/event:dup', `${detail} skipped=${dupSkipped}`);
      };
      if (event && typeof event === 'object' && seenEventObjects.has(event)) {
        bump(`via=${via}`);
        return true;
      }
      if (via === 'agent' && lastRootEventAt && Date.now() - lastRootEventAt <= 50) {
        bump('via=agent root-won');
        return true;
      }
      if (event && typeof event === 'object') seenEventObjects.add(event);
      if (via === 'root') lastRootEventAt = Date.now();
      return false;
    }

    /** 逐会话跟踪回合状态：谁说过、最后一条正文、走了几步。 */
    function onSessionEvent(session, event, via = 'root') {
      try {
        const sessionId = session?.id ? String(session.id) : '';
        if (!sessionId || !event) return;
        if (alreadyHandled(event, via)) return;
        const type = event.type;
        // 1.3.9（F2）：录音时静音 —— 认不出就什么都不做（用户可能没装语音输入插件）
        maybeMicEvent(type);
        if (type === 'turn/start') {
          const fresh = {
            turn: event.data?.turn ?? 0,
            spoke: false,
            steps: 0,
            text: '',
            userText: '',
            aborted: false,
            scheduled: false,
            provider: '',
            model: '',
            spokenIds: new Set(),
          };
          // 回合一开始就把 provider/model 记下来：verbalize 走 turn-stopping 时要立刻能用，
          // 不能等到 turn/end 才填（那时话已经说完了）。
          pickModel(session, fresh);
          turnState.set(sessionId, fresh);
          note('turn/start', `session=${sessionId} turn=${event.data?.turn ?? '?'} model=${fresh.model || '-'}`);
          refreshCardDirty();
          return;
        }
        // DSH 弹选项 / 审批时念一句提醒——**改走会话事件流**。
        // 为什么不用 `user-questions/request` / `approval/request`：那是 waterfall，
        // answerer（客户端桥）先拿到请求就不会调 next()，排在它后面的监听者永远不执行
        // （cordis 源码注释："a listener that does not call next() vetoes the rest of the chain"）。
        // 实测两条 remind:attach 都在、remind:enter 一条都没有，就是这个原因。
        // `tool/call` 与 `approval/asked` 是普通会话事件，每轮都会送到。
        if (type === 'tool/call') {
          maybeRemindToolCall(sessionId, event.data);
          return;
        }
        if (type === 'approval/asked') {
          maybeRemindApprovalEvent(sessionId, event.data);
          return;
        }
        // 惰性建状态：即使 turn/start 没送到，只要收到正文也不至于整条链路失效
        let state = turnState.get(sessionId);
        if (!state) {
          if (type !== 'assistant/message') {
            note('skip:no-state', `session=${sessionId} type=${type}`);
            return;
          }
          state = { turn: event.data?.turn ?? 0, spoke: false, steps: 0, text: '', userText: '', aborted: false, scheduled: false, provider: '', model: '', spokenIds: new Set() };
          pickModel(session, state);
          turnState.set(sessionId, state);
          note('state:lazy', `session=${sessionId} type=${type}`);
        }
        if (type === 'user/message') {
          // 注意：session/event 里 'user/message' 的 data **本身就是 UserMessage**（不是 {message}），
          // ~ 按 {message} 取，所以一直是 textLen=0，喂给 verbalize 的用户原话始终为空。
          const userText = (blockText(event.data) || String(event.data?.text || '')).trim();
          // （P3）：只认本回合**第一条**真人消息。宿主会在同一回合里再塞进来若干条
          // user 角色的注入文本（文件变更提醒、技能目录更新等），以前是"后到覆盖先到"，
          // 结果用户真正说的那句（含「念完正文」这类指令）会被顶掉。
          const injected = !userText || /system-reminder|Additional instructions from|The available skill catalog changed/.test(userText.slice(0, 300));
          if (userText && injected) {
            note('user/message:skip', `跳过注入文本 textLen=${userText.length}`);
          } else if (userText && !state.userText) {
            state.userText = userText.slice(0, 800);
          }
          note('user/message', `session=${sessionId} textLen=${userText.length}`);
          return;
        }
        if (type === 'assistant/message') {
          const message = event.data?.message;
          const text = blockText(message);
          if (text.trim()) state.text = text;
          const step = event.data?.step;
          if (typeof step === 'number') state.steps = Math.max(state.steps, step);
          // 记下消息 id → 回合号，供消息尾部的重播按钮使用
          rememberMessageTurn(message?.id || event.data?.messageId, state.turn ?? event.data?.turn, sessionId);
          note('assistant/message', `session=${sessionId} step=${step ?? '?'} textLen=${text.length} msg=${message?.id ? 'yes' : 'no'}`);
          return;
        }
        if (type === 'turn/end') {
          state.aborted = event.data?.reason?.kind === 'aborted';
          pickModel(session, state);
          note('turn/end', `session=${sessionId} reason=${event.data?.reason?.kind ?? '?'} spoke=${state.spoke} steps=${state.steps} textLen=${(state.text || '').length} model=${state.model || '-'}`);
          scheduleSpeech(sessionId, state, 'turn/end');
          turnState.delete(sessionId);
        }
      } catch (error) {
        note('session/event:error', String((error && error.message) || error));
        ctx.logger?.warn?.(`${TAG} session/event 处理失败: ${(error && error.message) || error}`);
      }
    }

    /** 记下本会话用的 provider/model：authored 档的 verbalize 要靠它再调一次模型。 */
    function pickModel(session, state) {
      if (!state) return;
      try {
        const rc = typeof session?.requestContext === 'function' ? session.requestContext() : undefined;
        if (rc?.provider) state.provider = rc.provider;
        if (rc?.model) state.model = rc.model;
      } catch { /* ignore */ }
    }


    /** 把「为什么客户端半没加载」写成一份可读报告，避免盲猜重启。 */
    async function dumpDiagnostics() {
      const report = {
        at: new Date().toISOString(),
        cwd: process.cwd(),
        profile: process.env.DSH_PROFILE || null,
        profileDir: process.env.DSH_PROFILE_DIR || null,
      };
      const bases = [import.meta.url];
      try {
        report.profilePackage = join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json');
        bases.push(report.profilePackage);
      } catch { /* ignore */ }
      for (const base of bases) {
        for (const spec of [
          'dsh-voice-lilt',
          'dsh-voice-lilt/client',
          'dsh-voice-lilt/client.js',
          'dsh-voice-lilt/package.json',
        ]) {
          const key = `resolve[${base === import.meta.url ? 'self' : 'profile'}] ${spec}`;
          try {
            report[key] = createRequire(base).resolve(spec);
          } catch (error) {
            report[key] = `ERR ${error && error.code}: ${error && error.message}`;
          }
        }
      }
      try {
        const service = ctx.get('clientModules');
        report.hasClientModules = Boolean(service);
        if (service && typeof service.graph === 'function') {
          const graph = service.graph();
          report.graphKeys = graph && typeof graph === 'object' ? Object.keys(graph) : typeof graph;
          report.graph = graph;
        } else if (service) {
          report.serviceKeys = Object.keys(service);
        }
      } catch (error) {
        report.graphError = String((error && error.message) || error);
      }
      report.problems = lastProblems;
      try {
        report.origin = ctx.webServer.getOrigin();
      } catch (error) {
        report.originError = String((error && error.message) || error);
      }
      if (report.origin) {
        try {
          const res = await fetch(new URL('/voice-breeze/state', report.origin), { signal: AbortSignal.timeout(3000) });
          report.selfTest = {
            status: res.status,
            // 403 也算“路由活着”：准入层会把宿主裸请求当非浏览器请求挡掉
            alive: res.status === 200 || res.status === 403,
            body: (await res.text()).slice(0, 300),
          };
        } catch (error) {
          report.selfTest = { error: String((error && error.message) || error) };
        }
      }
      try {
        await mkdir(dataDir(), { recursive: true });
        await writeFile(join(dataDir(), 'client-graph.json'), JSON.stringify(report, null, 2), 'utf8');
      } catch (error) {
        ctx.logger?.warn?.(`${TAG} 诊断写入失败: ${error && error.message}`);
      }
    }

    ctx.effect(() => {
      const timer = setTimeout(() => { void dumpDiagnostics(); }, 2500);
      return () => clearTimeout(timer);
    });

    ctx.effect(() => {
      let offRoute;
      let offTool;
      let offProbe;
      let offInstall;
      let offInstallStatus;
      let offTest;
      let offPreset;
      let offSaveVoice;
      let offState;
      let offCard;
      let offDiag;
      let offGenerate;
      let offSection;
      let offEvents;
      let offStopping;
      let offCreated;
      let offDisposed;
      const extras = [];
      // 1.3.17：提升卸载句柄与计时器集合，确保插件 dispose 时零残留监听器与孤儿进程
      disposed = false;
      let offWakeSetup;
      let offSetupStatus;
      let offConvert;
      const agentDisposers = new Map();
      const stoppingTimers = new Set();
      loadHistory(); // 把上次运行留下的账目读回内存，重启后重播仍可用
      const problems = [];
      lastProblems = problems;
      try {
      // 1.3.17：`restore()` 改为同步读盘后立即修剪场景索引并重建适配器 ——
      // 在路由、工具注册与 `voicePreset` 自举之前 `cfg` 即已是盘上真实状态，彻底消除启动异步竞态。
      try {
        restore();
        pruneSceneIndex();
        rebuildTts();
      } catch (error) {
        note('restore:error', String((error && error.message) || error));
      }

      const routeHandler = (req, res) => { void handler(req, res); };
      // webServer 的 prefix 匹配规则是 `pathname === prefix || pathname.startsWith(prefix + '/')`，
      // 所以 prefix 必须**不带**尾斜杠。写成 '/voice-breeze/' 会让所有子路径永远匹配不上，
      // 而且 register() 只查重复、不会报错——“注册成功但永不命中”正是之前的 404 根因。
      try {
        offRoute = ctx.webServer.register({ kind: 'prefix', path: '/voice-breeze', handler: routeHandler });
        problems.push('route ok: prefix /voice-breeze');
      } catch (error) {
        problems.push(`route fail prefix /voice-breeze: ${(error && error.code) || ''} ${(error && error.message) || error}`);
      }
      if (!offRoute) {
        for (const exact of ['/voice-breeze/state', '/voice-breeze/pending', '/voice-breeze/say', '/voice-breeze/voices']) {
          try {
            extras.push(ctx.webServer.register({ kind: 'exact', path: exact, handler: routeHandler }));
            problems.push(`route ok: exact ${exact}`);
          } catch (error) {
            problems.push(`route fail exact ${exact}: ${(error && error.message) || error}`);
          }
        }
      }

      // 工具注册整段兜底。 加进来的四个 tts_* 工具里只要有一个被宿主判为非法，
      // 后面的 section 与三条 session/event 监听就全都不会执行——播报和日志一起消失。
      try {
      problems.push('tool: start speak');
      offTool = ctx.tools.register({
        name: 'speak',
        description: [
          '用本机 BreezeTTS 音色把一句短话说出来，音频会在 DSH 窗口里自动播放一次。',
          '只在语音播报开启时用；这句话是给用户“听”的，不是给用户“读”的。',
          '一次只念一段，**长度只由一个依据决定：当前播报强度**（`weak` / `medium` / `strong`）。**当前是哪一档、这一轮的目标与上限，看 `tts_state` 的返回**，其次看每次 `speak` 返回里的 `strength` / `target` / `limit`——系统提示词里印的数字可能陈旧（实测：中途改档后同一会话内不刷新），不要只信它；摘要与全文档另有固定上限（默认 240 字）；',
          '绝不念代码、路径、表格、长段落，也不要复述刚写过的整段回复。',
          '**开启了多音色扮演时，必须用 `segments` 多段提交并给每段写 `speaker`**；单段 `text` 只会用主角色的嗓子念出来。',
          '**没开多音色时**：写不写 `speaker` / `voice` 都一样，只会用当前选中的那一把嗓子（`speaker` 仅作标注，不换声音）。',
          '**每轮收尾前检查一次**：这一轮如果还没调过 `speak`，先补一次再结束（调过多个工具、或中途重来的轮次尤其容易漏）。',
          '文本里可以写 `[停顿3秒]`（或 `[停顿1.5秒]`）表示气口，插件会静默等待，不会把标记念出来。',
          '典型时机：给出结论、需要用户拍板、任务跑完、出错卡住。返回 muted 表示当前已关闭语音，不要重试；返回 skipped 表示当前是「全文」模式（正文由插件从头念一遍），同样不要重试。',
          '**设计音色**：用户要"换一把嗓子/设计一个音色"时，用一次 `segments` 提交 3~6 个候选——每段 `voice:""`、`tone` 写同一句音色描述、`seed` 各不相同、`text` 同一句话；让用户报序号，再按他选的那段把 `tone` + `seed` 记下来（写进 cast.json，或 `voice` 留空 + `instructions` + `seed`）。别自己替用户定嗓子。',
          '**只写这个角色自己要说的话**（第一人称对话）：**不要**写旁白、动作、表情、神态、环境（“她把笔记本推过来”“指尖按住那行”这类一律不写）——那些属于正文，不属于语音；语音里只留“这个人正在对我说的话”。',
          '**长度标准表**（这是标准，不是当前值；当前值见 `tts_state`）：角色扮演 + AI 即兴下 **弱 80~160 字 / 1 段**、**中 320~520 字 / 1~3 段**、**强 640~900 字 / ≥2 段**；非角色扮演档是 **弱 20~40 / 中 40~120 / 强 120~240 字**。方向一致：档越强，说得越长。**中、强两档目前没有字数上限**（显式决定，不是漏项），弱档的上限 160 只作规范、宿主暂不裁剪；段数上限由宿主执行——超了会把多出来的段合进最后一段，一个字都不丢。',
          '**平时不要写 `segments[].voice`**：那一项是给"设计音色试听 / 用户明确要求换嗓子"用的。普通播报一律不写 voice，让插件按界面选的那把嗓子念——写了就会盖掉用户的选择。',
          '**一次性的风格参数**：`emotion` / `speed` / `vol` / `pitch` / `voiceModify` **只作用于这一次合成**——不写盘、不用改面板，下一次不传就回到面板的全局风格。想按情景调这一句（急一点 / 沉一点 / 电话音）就直接传；这家引擎认不认识看 `tts_state` 的 `engineHints`，不认识的会被插件擦掉、不会报错。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要念出来的中文口语短句（长度按当前档位控制，参考 tts_state / speak 返回的 strength/target/limit），不要含 Markdown、代码或文件路径。' },
            instructions: { type: 'string', description: '可选：语气/情绪描述，例如「更慢一点，语气严肃」。' },
            cfg_scale: { type: 'number', description: '可选：指令跟随强度（2~3 常用，越大越贴指令但可能刺耳）。' },
            /*
             * G0（0.96.0）：一次性风格参数。**只作用于这一次合成**——不写 state.json、不改面板的全局风格，
             * 下一次不传就回到全局值（合并顺序 overrides > style > cfg）。所以这里没有开关，也没有"恢复"这一步。
             * 这家引擎认不认识由 `engineCaps()` 判、`sanitizeForEngine()` 在发出去之前擦掉（`03` §2.9.3）。
             */
            emotion: { type: 'string', description: '可选：这一次合成的情绪档。只有当前引擎支持的情绪才生效（清单见 `tts_state.engineHints`）；不传就按面板的全局风格。' },
            speed: { type: 'number', description: '可选：这一次的语速（0.5~2，1=原速）。**想说得"慢"必须动它**——情绪档里没有"更慢"这一项（`calm` 压的是语调，不是时长）。' },
            vol: { type: 'number', description: '可选：这一次的音量（0.01~10，1=原音量）。' },
            pitch: { type: 'number', description: '可选：这一次的音调（-12~12，0=原调；负=更低沉）。' },
            voiceModify: {
              type: 'object',
              description: '可选：这一次的音色微调（低沉稳一点、"电话音效"之类）。不认识的引擎会整块丢掉，不会报错。',
              properties: {
                pitch: { type: 'number', description: '-100~100；正=更亮，负=更低沉' },
                intensity: { type: 'number', description: '-100~100；改动强度' },
                timbre: { type: 'number', description: '-100~100；音色明暗' },
                soundEffects: { type: 'string', description: '音效名，例如 spacious_echo / auditorium_echo / lofi_telephone / robotic' },
              },
              additionalProperties: false,
            },
            segments: {
              type: 'array',
              description: '可选：一次提交整轮多段演出（角色扮演推荐）。每段可指定 speaker（查 cast.json 取音色）与 tone。**设计音色试听**：每段写 `voice: ""` + `tone`（音色描述）+ 各不相同的 `seed`，一次就能听完多个候选嗓子。',
              items: {
                type: 'object',
                properties: {
                  speaker: { type: 'string', description: '谁在说（要能在 cast.json 里对上）' },
                  voice: { type: 'string', description: '可选：直接指定音色 id（必须存在于声音库）；**传空串 ＝ 设计模式**，按 tone 现造一把嗓子' },
                  seed: { type: 'number', description: '可选：设计模式的随机种子。同描述 + 同种子 = 同一把嗓子，换种子 = 换一把' },
                  tone: { type: 'string', description: '这一段怎么说（情绪/语速；设计模式下它就是音色描述）' },
                  text: { type: 'string', description: '这段要说的话' },
                },
                required: [],
                additionalProperties: false,
              },
            },
          },
          required: [],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              chars: { type: 'number' },
              ms: { type: 'number' },
              cached: { type: 'boolean' },
              segments: { type: 'number' },
              reason: { type: 'string' },
              expanded: { type: 'boolean' },
              narrationMode: { type: 'string' },
              fallback: { type: 'string' },
              multiVoice: { type: 'boolean' },
              cardDirty: { type: 'boolean' },
              strength: { type: 'string' },
              target: { type: 'number' },
              limit: { type: 'number' },
              split: { type: 'boolean' },
              truncated: { type: 'boolean' },
              rawChars: { type: 'number' },
              note: { type: 'string' },
            },
          },
          render: (args, value) => {
            const v = value || {};
            // 卡片统一带上**当前档位 / 目标 / 上限**——模型和人都能一眼看到"这句是照哪一档说的"。
            // （提示词在会话内不刷新；所以这一行就是唯一可靠的档位回执。）
            const tag = [
              v.strength ? `强度=${v.strength}` : '',
              v.target ? `目标≈${v.target}字` : '',
              v.limit ? `上限${v.limit}字` : '',
              v.split && v.segments > 1 ? `拆${v.segments}段完整念` : '',
              v.truncated ? `⚠ 已截断(${v.chars}/${v.rawChars}字)` : '',
            ].filter(Boolean).join(' · ');
            const suffix = `${tag ? ` · ${tag}` : ''}${v.cardDirty ? ' · 📖 角色卡已改，先调 tts_card 重读' : ''}`;
            // 1.3.18：starting 与 error 必须在 v.note 与 expanded 之前判定，避免带 note 时把启动中/失败误渲染成「已念」
            if (v.status === 'starting') {
              return [{ type: 'text', text: `⏳ BreezeTTS 正在启动，起来后自动补念（${v.chars || 0} 字${suffix}）${v.note ? ` · ${v.note}` : ''}` }];
            }
            if (v.status === 'error') {
              return [{ type: 'text', text: `语音失败：${v.reason || '未知原因'}${v.note ? ` · ${v.note}` : ''}` }];
            }
            // 扩写的结果同样是 status:'queued'，所以这一条必须判在 queued 之前，
            // 否则"按强度扩写后念"永远显示成普通的"已念（N 字）"，看卡片分不出有没有扩写。
            if (v.expanded) return [{ type: 'text', text: `🔈 按强度扩写后念（${v.chars} 字${suffix}）${v.note ? ` · ${v.note}` : ''}` }];
            if (v.status === 'queued') {
              return [{
                type: 'text',
                // `note` 里可能是"上次有 N 句没念成"——必须显示出来，
                // 否则"已念"这三个字会在引擎没起来的时候变成谎话。
                text: `🔈 已念（${v.chars} 字${v.ms ? `, ${v.ms}ms` : ''}${v.cached ? ', 缓存' : ''}${suffix}）${v.note ? ` · ${v.note}` : ''}`,
              }];
            }
            if (v.status === 'muted') return [{ type: 'text', text: '🔇 语音播报已关闭，这句没有出声' }];
            if (v.status === 'skipped') return [{ type: 'text', text: '📄 全文模式：这句不用单独念，正文会由插件从头念一遍' }];
            if (v.note) return [{ type: 'text', text: `🔈 已念（${v.chars || 0} 字）· ${v.note}` }];
            return [{ type: 'text', text: `语音失败：${v.reason || '未知原因'}` }];
          },
        },
        async execute(args, exec) {
          if (!cfg.enabled) return { status: 'muted', chars: 0 };
          // （裁决）：**全文模式由插件通读正文**，模型在这一档调 speak 一律不合成、也不标 spoke，
          // 直接把正文留给 turn/end 的兜底念一遍。这样"念一遍、不多不少"不依赖模型听话：
          // 提示词已经说过不要调，万一调了，也只会回到同一遍全文，不会多出第二遍。
          if (cfg.fallback === 'full') {
            const raw = Array.isArray(args?.segments)
              ? args.segments.map((seg) => String(seg?.text || '')).join('')
              : String(args?.text || '');
            note('speak:skip-full', `chars=${raw.length} segments=${Array.isArray(args?.segments) ? args.segments.length : 0}`);
            return {
              status: 'skipped',
              chars: 0,
              reason: '全文模式：插件会把正文从头念一遍，这次 speak 已被忽略，不要重试',
            };
          }
          const sessionId = exec?.agent?.id ? String(exec.agent.id) : '';
          // G0（0.96.0）：这一次调用要用的风格（没有就是空对象 = 完全按面板的全局风格）。
          const callStyle = pickCallStyle(args);
          const styleArg = Object.keys(callStyle).length ? callStyle : undefined;
          // **强度必须真的生效**——角色扮演 + 即兴时，模型自己 speak 偏短就当场按正文扩写（Q24）。
          // 扩写用同一条 verbalize 通道（素材是这一轮正文，不是插件编的话）；正文还没写完就只把目标回给模型。
          let strengthNote = '';
          const rplan = cfg.fallback === 'roleplay' ? (ROLEPLAY_STRENGTHS[cfg.strength] || ROLEPLAY_STRENGTHS.medium) : null;
          const lplan = activeLengthPlan();
          if (cfg.fallback === 'roleplay' && cfg.narrationMode === 'adapted') {
            const want = Number(rplan.targetChars) || 0;
            // 扩写门槛改成显式字段 `expandBelow`（强 420 / 中 252）；**弱档不给这个字段 = 不做扩写**。
            const floor = Number(rplan.expandBelow) || 0;
            const got = String(args?.text || '').length + (Array.isArray(args?.segments) ? args.segments.reduce((sum, seg) => sum + String(seg?.text || '').length, 0) : 0);
            if (floor && want && got > 0 && got < floor) {
              const bodyLen = String(turnState.get(sessionId)?.text || '').length;
              if (bodyLen >= want * 0.5) {
                const turn = turnState.get(sessionId);
                const expanded = await verbalize(turn, {});
                if (expanded.segments.length) {
                  let totalChars = 0;
                  let queuedCount = 0;
                  let startingCount = 0;
                  let firstError = '';
                  for (const seg of expanded.segments) {
                    const text = String(seg.text || '').trim();
                    if (!text) continue;
                    const spec = await resolveSegmentVoice({ speaker: seg.speaker, voice: seg.voice, instructions: seg.tone }, sessionId);
                    const ones = await enqueueLine(text, sessionId, spec, { instructions: seg.tone || undefined, style: styleArg, turn: turn?.turn });
                    let accepted = false;
                    for (const one of ones) {
                      if (one.status === 'queued' || one.status === 'starting') {
                        queuedCount += 1;
                        if (one.status === 'starting') startingCount += 1;
                        totalChars += Number(one.chars) || 0;
                        accepted = true;
                      } else if (!firstError && one.status === 'error' && one.reason) {
                        firstError = String(one.reason);
                      }
                    }
                    if (accepted) markSpoken(sessionId, text);
                  }
                  if (queuedCount > 0) {
                    const expStatus = startingCount === queuedCount ? 'starting' : 'queued';
                    note('speak:expanded', `strength=${cfg.strength} from=${got} to=${totalChars} target=${want} status=${expStatus}`);
                    if (turn) turn.spoke = true;
                    return stripUndefined({
                      status: expStatus,
                      chars: totalChars,
                      segments: queuedCount,
                      expanded: true,
                      fallback: cfg.fallback,
                      multiVoice: !!cfg.multiVoice,
                      narrationMode: cfg.narrationMode,
                      cardDirty: refreshCardDirty() || undefined,
                      engine: runtime.tts.engine.id,
                      strength: cfg.strength,
                      target: want,
                      limit: Number(rplan.maxChars) || undefined,
                      note: voiceFailureNote() || undefined,
                    });
                  }
                  if (firstError) {
                    return stripUndefined({
                      status: 'error',
                      chars: 0,
                      segments: 0,
                      reason: firstError,
                      engine: runtime.tts.engine.id,
                      strength: cfg.strength,
                      target: want,
                      note: voiceFailureNote() || undefined,
                    });
                  }
                }
                note('speak:expand-failed', `strength=${cfg.strength} chars=${got} target=${want}`);
              } else {
                note('speak:short', `strength=${cfg.strength} chars=${got} target=${want} body=${bodyLen}`);
                strengthNote = `这一轮 ${got} 字，强度=${cfg.strength} 目标约 ${want} 字、至少 ${rplan.minSegments || 1} 段：正文还没写完时请直接用 segments 提交更长的内容。`;
              }
            }
          }
          if (!Array.isArray(args?.segments) && !String(args?.text || '').trim()) {
            return { status: 'error', chars: 0, reason: 'text 与 segments 至少要有一个' };
          }
          // 一次提交整轮：segments[] → 逐段解析音色、逐段入队
          if (Array.isArray(args?.segments) && args.segments.length) {
            // **段数上限**（弱 1 / 中 3 / 强不限，裁决）。超了就把多出来的段**合进最后一段**——
            // 一个字都不少，只改"谁单独成段"，所以听感是连续的一段而不是两段；日志 `speak:merged-segments`。
            // 2026-11-18：合并实现收进 `lib/tts.mjs` 的 `mergeSegmentsDown()`，与兜底/即兴那条路共用 ——
            // 之前两条路各写一遍（一条有、一条没有），正是"角色扮演+弱强度播出九段"的成因。
            const maxSeg = Number(rplan?.maxSegments) || 0;
            const segs = mergeSegmentsDown(args.segments, maxSeg);
            if (segs !== args.segments) {
              note('speak:merged-segments', `from=${args.segments.length} to=${segs.length} strength=${cfg.strength} max=${maxSeg} chars=${segs.reduce((n, one) => n + String(one?.text || '').length, 0)}`);
            }
            let totalChars = 0;
            let queuedCount = 0;
            let startingCount = 0;
            let anySplit = false;
            let anyTruncated = false;
            let rawTotal = 0;
            const trace = [];
            for (const seg of segs) {
              const text = String(seg?.text || '').trim();
              if (!text) continue;
              const spec = await resolveSegmentVoice(
                { speaker: seg.speaker, voice: seg.voice, instructions: seg.tone },
                sessionId,
              );
              // **设计音色试听**。显式给 `voice: ''` = 这一段走设计模式（按 tone 现造嗓子），
              // 显式给 `seed` = 换一把随机种子（同种子可复现）。两者都只在这一段生效——
              // 段里没写就完全按老规矩（cast → 会话记忆 → 全局默认，见裁决/Q18）。
              if (seg && typeof seg.voice === 'string') spec.voice = seg.voice.trim();
              const segSeed = seg ? numOrNull(seg.seed) : null;
              if (segSeed !== null) spec.seed = segSeed;
              // 工具路径也逐段记账——事后能查"这一段到底用了哪把嗓子"
              trace.push(`${seg?.speaker || '-'}:${spec.voice || '设计模式'}`);
              note('segment', `via=speak who=${seg?.speaker || '-'} voice=${spec.voice || '设计模式'} seed=${spec.seed ?? '-'} tone=${JSON.stringify((spec.instructions || '').slice(0, 40))} chars=${text.length}`);
              const ones = await enqueueLine(text, sessionId, spec, { instructions: seg.tone || undefined, style: styleArg });
              let accepted = false;
              for (const one of ones) {
                if (one.status === 'queued' || one.status === 'starting') {
                  queuedCount += 1;
                  if (one.status === 'starting') startingCount += 1;
                  totalChars += Number(one.chars) || 0;
                  if (one.split) anySplit = true;
                  if (one.truncated) anyTruncated = true;
                  rawTotal += Number(one.rawChars || one.chars) || 0;
                  accepted = true;
                }
              }
              if (accepted) markSpoken(sessionId, text);
            }
            note('speak', `segments=${queuedCount} chars=${totalChars} voices=${trace.join(',') || '-'} strength=${cfg.strength} engine=${runtime.tts.engine.id} style=${Object.keys(callStyle).join('+') || '-'} status=${startingCount === queuedCount ? 'starting' : 'queued'}`);
            const state = turnState.get(sessionId);
            if (state && queuedCount) state.spoke = true;
            if (!queuedCount) return { status: 'error', chars: 0, segments: 0, reason: '没有任何可念的段' };
            // **把当前档位回给模型**。
            return stripUndefined({
              // **引擎没起来时不能再报"已念"**。
              // 以前这一段把 `starting` 一律压成 `queued`，模型和用户都以为发出去了
              // （实测：杀了引擎仍然显示"🔈 已念（35 字）"）。现在原样透出去，卡片才会说"起来后自动补念"。
              status: startingCount === queuedCount ? 'starting' : 'queued',
              chars: totalChars,
              segments: queuedCount,
              narrationMode: cfg.fallback === 'roleplay' ? cfg.narrationMode : undefined,
              // 每次说话都顺手把"当前模式 / 多音色 / 卡有没有改过"带回给模型——
              // 省掉"模型懒得调 tts_state 就一直按旧设置说话"的那条路。
              fallback: cfg.fallback,
              multiVoice: !!cfg.multiVoice,
              cardDirty: refreshCardDirty() || undefined,
              engine: runtime.tts.engine.id,
              strength: lplan ? lplan.strength : undefined,
              target: lplan ? lplan.target : undefined,
              limit: lplan ? lplan.limit : undefined,
              split: anySplit || undefined,
              truncated: anyTruncated || undefined,
              rawChars: anyTruncated ? rawTotal : undefined,
              note: voiceFailureNote() || undefined,
            });
          }

          const rawInputText = String(args?.text || '');
          const ones = await enqueueLine(rawInputText, sessionId, undefined, {
            instructions: args?.instructions,
            cfg_scale: args?.cfg_scale,
            style: styleArg,
          });
          const voices = ones.filter((one) => !one.pauseMs);
          // `starting` 不能再被压成 `queued` —— 引擎没起来时那句其实还没合成。
          const allStarting = voices.length > 0 && voices.every((one) => one.status === 'starting');
          const anySplit = voices.some((one) => one.split);
          const anyTruncated = voices.some((one) => one.truncated);
          const rawTotal = voices.reduce((sum, one) => sum + (Number(one.rawChars || one.chars) || 0), 0);
          const result = stripUndefined({
            status: voices.some((one) => one.status === 'queued')
              ? 'queued'
              : (allStarting ? 'starting' : (voices[0]?.status || 'error')),
            chars: ones.reduce((sum, one) => sum + (Number(one.chars) || 0), 0),
            segments: voices.length,
            reason: voices.find((one) => one.status === 'error')?.reason,
            strength: lplan ? lplan.strength : undefined,
            target: lplan ? lplan.target : undefined,
            limit: lplan ? lplan.limit : undefined,
            split: anySplit || undefined,
            truncated: anyTruncated || undefined,
            rawChars: anyTruncated ? rawTotal : undefined,
            note: [strengthNote, voiceFailureNote()].filter(Boolean).join(' · ') || undefined,
            engine: runtime.tts.engine.id,
          });
          // 日志里 `voice=` 是"请求的嗓子"（界面/模型要的），`sent=` 是**实际发给引擎的**——
          // 云端下这两者会不一样（本机音色名在云端不存在，会被换成 defaultVoice 或干脆不发）。
          const requestedVoice = overridesForLog(args, sessionId) || '-';
          const sentVoice = voiceForEngine(overridesForLog(args, sessionId)) || '(不发)';
          note('speak', `chars=${result.chars || 0}${rawInputText.length !== (result.chars || 0) ? ` raw=${rawInputText.length}` : ''}${voices.length > 1 ? ` pieces=${voices.length}` : ''} voice=${requestedVoice} sent=${sentVoice} strength=${cfg.strength} engine=${runtime.tts.engine.id} style=${Object.keys(callStyle).join('+') || '-'} status=${result.status}`);
          if (result.status === 'queued' || result.status === 'starting') {
            const state = turnState.get(sessionId);
            if (state) state.spoke = true;
            markSpoken(sessionId, args?.text);
          }
          return result;
        },
      });


      /* ───────── 安装引导的三个工具（· M1） ───────── */

      problems.push('tool: start tts_probe');
      offProbe = ctx.tools.register({
        name: 'tts_probe',
        description: [
          '探测本机能不能跑 BreezeTTS2：显卡与显存、内存、Vulkan 运行库、各盘剩余空间，并给出推荐档位。',
          '安装引导的第一步就是它——先探测，再按结果给用户 2~3 个可选档位（附体积与显存要求），让用户自己选。',
        ].join(''),
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              hardware: { type: 'object' },
              recommend: { type: 'object' },
              lock: { type: 'object' },
              hint: { type: 'string' },
            },
          },
          render: (args, value) => {
            const v = value || {};
            const hw = v.hardware || {};
            const rec = v.recommend || {};
            const gpu = (hw.gpu || []).map((g) => g.name).join(' / ') || '未检测到独立显卡';
            return [{ type: 'text', text: `🖥 ${gpu}｜显存 ${hw.vramGb || '?'} GB｜Vulkan ${hw.vulkan ? '可用' : '缺失'}｜推荐 ${rec.primary || '-'}` }];
          },
        },
        async execute() {
          const hardware = await probeHardware();
          const rec = recommendTiers(hardware.vramGb);
          const tiers = Object.entries(TTS_TIERS).map(([key, spec]) => ({
            key,
            label: spec.label,
            sizeGb: spec.sizeGb,
            vramGb: spec.vramGb,
            note: spec.note,
            recommended: key === rec.primary,
          }));
          note('install:probe', `vram=${hardware.vramGb} vulkan=${hardware.vulkan} gpu=${hardware.gpu.map((g) => g.name).join('/')}`);
          return {
            status: 'ok',
            hardware,
            recommend: { primary: rec.primary, alternatives: rec.alternatives, tiers },
            lock: { version: TTS_LOCK.version },
            // 给模型的一句话提示：它要把这些翻成人话讲给用户
            hint: hardware.vulkan
              ? 'Vulkan 可用。把推荐档位和代价说清楚，再问用户装到哪个目录（纯英文、不要空格）。'
              : '没检测到 Vulkan 运行库：先请用户更新显卡驱动；坚持要装的话只能 CPU 跑，会很慢。',
          };
        },
      });

      problems.push('tool: start tts_install');
      offInstall = ctx.tools.register({
        name: 'tts_install',
        description: [
          '把 BreezeTTS2 下载并安装到用户指定的目录（后台任务，立刻返回）。',
          '**调用前必须已经问过用户两件事**：① 用途仅限个人/研究/非商业；② 安装路径。',
          '缺任何一项都不要调用——宿主会直接拒绝，并向用户暴露你跳过询问这件事。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            dir: { type: 'string', description: '用户亲口指定的安装目录，绝对路径，纯英文不带空格，例如 D:\\tts' },
            tier: { type: 'string', enum: Object.keys(TTS_TIERS), description: '权重档位（来自 tts_probe 的推荐）' },
            acceptNonCommercial: { type: 'boolean', description: '用户已确认「仅用于个人/研究/非商业用途」' },
            voicePreset: { type: 'string', enum: Object.keys(PRESET_VOICES), description: '可选：用户想要的出厂音色（girl=少女 / boy=沉稳学长）。装完会自动生成并存进声音库，再设为当前音色' },
            programUrl: { type: 'string', description: '可选：程序包直链（默认用内置锁定版本）' },
            weightsUrl: { type: 'string', description: '可选：权重直链（默认 HuggingFace）' },
            localProgram: { type: 'string', description: '可选：用户自己下好的程序 zip 路径，给了就不下载' },
            localWeights: { type: 'string', description: '可选：用户自己下好的 gguf 路径，给了就不下载' },
          },
          required: ['dir', 'tier', 'acceptNonCommercial'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              dir: { type: 'string' },
              tier: { type: 'string' },
              reason: { type: 'string' },
              problems: { type: 'array' },
              warnings: { type: 'array' },
              hint: { type: 'string' },
            },
          },
          render: (args, value) => {
            const v = value || {};
            if (v.status === 'started') return [{ type: 'text', text: `⬇️ 开始安装到 ${v.dir}（${v.tier}）` }];
            return [{ type: 'text', text: `安装未开始：${v.reason || '未知原因'}` }];
          },
        },
        async execute(args) {
          if (args?.acceptNonCommercial !== true) {
            return {
              status: 'error',
              reason: 'refused: 用户还没确认用途。权重是「研究与非商业」许可，必须先问清楚再装。',
            };
          }
          if (!String(args?.dir || '').trim()) {
            return { status: 'error', reason: 'refused: 没有安装路径。必须先问用户装到哪里，不能自己决定。' };
          }
          if (install.isInstalling()) return { status: 'error', reason: 'busy: 已经有一个安装在进行' };
          const tier = String(args.tier || '');
          if (!TTS_TIERS[tier]) return { status: 'error', reason: `unknown-tier: 可选 ${Object.keys(TTS_TIERS).join(' / ')}` };
          const check = validateInstallDir(args.dir, tier);
          if (!check.ok) return { status: 'error', reason: 'invalid-dir', problems: check.problems, warnings: check.warnings };
          install.setInstalling(true);
          Object.assign(install.installJob, { state: 'running', phase: '排队中', percent: 0, received: 0, total: 0, error: '', message: '', dir: String(args.dir).trim(), tier, startedAt: Date.now(), finishedAt: 0, voicePreset: PRESET_VOICES[String(args.voicePreset || '')] ? String(args.voicePreset) : '' });
          void runInstall({ ...args, dir: String(args.dir).trim(), tier });
          note('install:start', `dir=${args.dir} tier=${tier}`);
          return {
            status: 'started',
            dir: String(args.dir).trim(),
            tier,
            warnings: check.warnings,
            hint: '安装是后台任务，用 tts_install_status 轮询；别在同一轮里反复调用 tts_install。',
          };
        },
      });

      problems.push('tool: start tts_install_status');
      offInstallStatus = ctx.tools.register({
        name: 'tts_install_status',
        description: '查看 tts_install 的进度：阶段、百分比、已下载字节、错误。安装中建议每 20~30 秒查一次，并用人话告诉用户进展。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              job: { type: 'object' },
            },
          },
          render: (args, value) => {
            const job = (value && value.job) || {};
            const pct = Number(job.percent) || 0;
            return [{ type: 'text', text: `📦 ${job.phase || job.state || '空闲'}${pct ? ` ${pct}%` : ''}` }];
          },
        },
        async execute() {
          return { status: 'ok', job: { ...installJob } };
        },
      });

      problems.push('tool: start tts_test');
      offTest = ctx.tools.register({
        name: 'tts_test',
        description: '安装完成后验收：确保服务能起来，合成并播放一句测试语音。返回听到的文本与结果；失败会说明原因（Vulkan/权限/端口）。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              chars: { type: 'number' },
              reason: { type: 'string' },
              text: { type: 'string' },
              installDir: { type: 'string' },
            },
          },
          render: (args, value) => {
            const v = value || {};
            if (v.status === 'ok') return [{ type: 'text', text: `🔊 测试语音已播放（${v.chars || 0} 字）` }];
            return [{ type: 'text', text: `测试失败：${v.reason || '未知原因'}` }];
          },
        },
        async execute(_args, exec) {
          const sessionId = exec?.agent?.id ? String(exec.agent.id) : '';
          // A2：当前引擎是云端时，本机引擎跟这次试听无关 —— 不要傻等它（那是 90 秒的空转）。
          const ready = runtime.tts.engine.kind === 'breeze'
            ? await breezeTts().ensureServer(Number(cfg.startWaitMs) || 90000)
            : true;
          if (!ready) {
            const inst = await installState();
            return {
              status: 'error',
              reason: inst.state === 'missing' ? 'engine-missing: 还没装好' : 'server-down: 服务起不来（看看是不是 Vulkan 缺失或端口被占）',
              installDir: inst.dir,
            };
          }
          const presetLabel = cfg.voicePreset && PRESET_VOICES[cfg.voicePreset] ? PRESET_VOICES[cfg.voicePreset].label : '';
          const text = presetLabel
            ? `安装完成，声音测试。现在用的是出厂音色：${presetLabel}。想换成别的声音，随时跟我说话就行，我可以给你设计。`
            : '安装完成，声音测试。听得到我说话，就说明可以用了。';
          const one = await speakOnce({ text }, sessionId);
          const state = turnState.get(sessionId);
          if (state && (one.status === 'queued' || one.status === 'starting')) state.spoke = true;
          note('install:test', `status=${one.status} preset=${cfg.voicePreset || '-'}`);
          return stripUndefined({ status: one.status === 'queued' || one.status === 'starting' ? 'ok' : 'error', chars: one.chars, reason: one.reason, text });
        },
      });

      /* ───────── ：出厂预设音色 + 设计音色入库 ───────── */

      problems.push('tool: start tts_preset');
      offPreset = ctx.tools.register({
        name: 'tts_preset',
        description: [
          '装配或切换**出厂音色**：`girl`（清亮偏软的少女）或 `boy`（冷静沉稳的学长）。',
          '它会先看引擎的声音库里有没有这把嗓子，没有就**当场生成参考音频并自动入库**（不需要用户手动去 WebUI 存），然后把它设为当前音色。',
          '用户第一次装好插件、或者想换回出厂音色时用它。**不要替用户决定性别**：先问一句「喜欢男声还是女声」，再按回答调用。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            preset: { type: 'string', enum: Object.keys(PRESET_VOICES), description: 'girl=女声 / boy=男声；省略则只返回当前状态与可选值' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              preset: { type: 'string' },
              voice: { type: 'string' },
              label: { type: 'string' },
              imported: { type: 'boolean' },
              current: { type: 'string' },
              options: { type: 'array' },
              reason: { type: 'string' },
            },
          },
          render: (args, value) => {
            const v = value || {};
            if (v.status === 'ok') {
              return [{ type: 'text', text: `🎚 当前音色：${v.label || v.voice || v.current || '-'}${v.imported ? '（已自动存入声音库）' : ''}` }];
            }
            return [{ type: 'text', text: `预设切换失败：${v.reason || '未知原因'}` }];
          },
        },
        async execute(args) {
          if (!args || !args.preset) {
            return {
              status: 'ok',
              current: cfg.voice || '',
              preset: cfg.voicePreset || '',
              options: Object.entries(PRESET_VOICES).map(([key, item]) => ({ key, label: item.label })),
            };
          }
          try {
            const got = await ensurePresetVoice(args.preset);
            cfg.voice = got.voice;
            cfg.voicePreset = got.preset;
            await persist();
            const sessionId = '';
            void sessionId;
            return { status: 'ok', ...got };
          } catch (error) {
            note('preset:error', String((error && error.message) || error));
            return { status: 'error', reason: String((error && error.message) || error) };
          }
        },
      });

      problems.push('tool: start tts_save_voice');
      offSaveVoice = ctx.tools.register({
        name: 'tts_save_voice',
        description: [
          '把一段**设计音色**存进引擎的声音库（自动修 WAV 头、自动入库），并把当前音色切到它。',
          '标准流程：① 用 `speak({segments})` 一次提交 3~6 个候选（每段 `voice:\"\"`、同一句 `tone`、不同 `seed`、同一句台词）；',
          '② 用户报序号；③ 用他那一段的 `tone` + `seed` 调本工具，`name` 用英文/数字/-/_（建议角色名拼音）。',
          '注意事项：参考台词 5~10 秒最稳（不给就用内置那句）；同名音色会被覆盖；没有引擎时先 `tts_probe`/`tts_install`。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '入库的名字：字母 / 数字 / - / _，1~32 位' },
            tone: { type: 'string', description: '音色描述（就用用户选中那一段的 tone，一个字都不要改）' },
            seed: { type: 'number', description: '用户选中那一段的 seed' },
            text: { type: 'string', description: '可选：参考台词（5~10 秒）；不给就用内置那句' },
          },
          required: ['name', 'tone', 'seed'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              id: { type: 'string' },
              seconds: { type: 'number' },
              saved: { type: 'boolean' },
              reason: { type: 'string' },
            },
          },
          render: (args, value) => {
            const v = value || {};
            if (v.status === 'ok') return [{ type: 'text', text: `💾 已入库并切换：${v.id}（${v.seconds ? `${v.seconds.toFixed(1)}s 参考音频` : '已保存'}）` }];
            return [{ type: 'text', text: `入库失败：${v.reason || '未知原因'}` }];
          },
        },
        async execute(args) {
          try {
            const got = await saveVoiceToLibrary({
              name: args?.name,
              tone: args?.tone,
              seed: args?.seed,
              text: args?.text,
            });
            cfg.voice = got.id;
            cfg.voicePreset = '';
            await persist();
            return { status: 'ok', ...got };
          } catch (error) {
            note('voice:save-error', String((error && error.message) || error));
            return { status: 'error', reason: String((error && error.message) || error) };
          }
        },
      });

      /* ───────── ：只读状态自述（把"当前档位"变成事前可知） ───────── */

      problems.push('tool: start tts_state');
      offState = ctx.tools.register({
        name: 'tts_state',
        description: [
          '只读：返回**当前**的语音播报设置——档位（strength）、目标字数、字数上限、段数上下限、模式、朗读方式、当前嗓门、多音色、场景、音量，以及**当前引擎能写哪些记号**（`engineHints`）。',
          '**每轮第一次开口之前先调一次**：系统提示词在会话内不刷新（中途改档不会跟），所以"现在到底是哪一档"只能从这里拿，其次看上一次 `speak` 的返回。',
          '`engineHints` 是**当前**语音引擎支持的记号清单（停顿 `<#0.5#>`、括号语气词、情绪档之类，随引擎切换而变）：**只用它列出来的**；没列出来的记号写到别家引擎上会被照字念成噪音。',
          '它不改任何设置、不出声、不写盘；返回的 `strength` / `target` / `limit` / `maxSegments` 就是这一轮该遵守的长度标准。',
        ].join(''),
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              fallback: { type: 'string' },
              narrationMode: { type: 'string' },
              strength: { type: 'string' },
              target: { type: 'number' },
              limit: { type: 'number' },
              minSegments: { type: 'number' },
              bodyFormat: { type: 'string' },
              cardDirty: { type: 'boolean' },
              note: { type: 'string' },
              maxSegments: { type: 'number' },
              voice: { type: 'string' },
              multiVoice: { type: 'boolean' },
              scene: { type: 'string' },
              volume: { type: 'number' },
              engine: { type: 'string' },
              engineKind: { type: 'string' },
              engineLabel: { type: 'string' },
              engineFallback: { type: 'string' },
              engineVoiceMode: { type: 'string' },
              engineNote: { type: 'string' },
              engineHints: { type: 'array', items: { type: 'string' } },
              enginePlaybook: { type: 'array', items: { type: 'string' } },
              engineSupport: { type: 'string' },
              /*
               * 1.3.9（A3）：把**播报音色池**也交给模型。
               * 以前池子只活在界面上（`/state.engine`），模型想在"用户让你换一把嗓子"时
               * 知道自己正处在哪一池、这一池里有没有东西，只能靠猜。
               */
              voicePool: { type: 'string' },
              voicePools: {
                type: 'object',
                properties: {
                  all: { type: 'number' },
                  mine: { type: 'number' },
                  system: { type: 'number' },
                },
              },
              voicePoolSize: { type: 'number' },
              currentVoiceInPool: { type: 'boolean' },
              voiceCatalogueSize: { type: 'number' },
            },
          },
          render: (args, value) => {
            const v = value || {};
            const parts = [
              v.cardDirty ? '📖 卡已改，先调 tts_card' : '',
              v.bodyFormat === 'markers' ? '正文需标记行' : (v.bodyFormat === 'free' ? '正文不限格式' : ''),
              `档位=${v.strength || '-'}`,
              v.target ? `目标≈${v.target}字` : '',
              v.limit ? `上限${v.limit}字` : '无字数上限',
              v.maxSegments ? `≤${v.maxSegments}段` : '段数不限',
              `模式=${v.fallback || '-'}`,
              `嗓门=${v.voice || '设计模式'}`,
              v.engine && v.engine !== 'breeze' ? `引擎=${v.engineLabel || v.engine}` : '',
              v.engineSupport ? `支持=${v.engineSupport}` : '',
              // A3：池子的三行摘要（只在云端引擎有意义；breeze 下三项都是 0，不显示）
              v.voicePool && (v.voicePools && (v.voicePools.all || 0) > 0)
                ? `音色池=${v.voicePool}（我的${(v.voicePools || {}).mine || 0}/系统${(v.voicePools || {}).system || 0}）`
                : '',
              v.voicePool && v.currentVoiceInPool === false ? '⚠ 当前嗓子不在这一池里' : '',
              v.enginePlaybook && v.enginePlaybook.length ? `手册${v.enginePlaybook.length}条` : '',
              v.engineVoiceMode === 'manual' ? '⚠ 该引擎没有音色清单，音色选项已隐藏' : '',
            ].filter(Boolean);
            return [{ type: 'text', text: `🎛 ${parts.join(' · ')}` }];
          },
        },
        async execute(_args, exec) {
          const sessionId = exec?.agent?.id ? String(exec.agent.id) : '';
          const plan = activeLengthPlan();
          return stripUndefined({
            enabled: !!cfg.enabled,
            fallback: cfg.fallback,
            narrationMode: cfg.narrationMode,
            bodyFormat: cfg.narrationMode === 'script' ? 'markers' : 'free',
            cardDirty: refreshCardDirty() || undefined,
            note: [
              cfg.narrationMode === 'script'
                ? '全文念：正文每一行都要以「旁白：」或「角色名：」开头，裸写的叙述会被整行跳过'
                : 'AI 即兴：正文不限格式',
              refreshCardDirty() ? '角色卡/音色表刚被改过：先调 `tts_card` 重读，再开演' : '',
            ].filter(Boolean).join('；'),
            strength: cfg.strength,
            target: plan ? plan.target : undefined,
            limit: plan ? plan.limit : undefined,
            minSegments: plan ? plan.minSegments : 1,
            maxSegments: plan ? plan.maxSegments : 0,
            voice: voiceForEngine(voiceForSession(sessionId) || cfg.voice || ''),
            multiVoice: !!cfg.multiVoice,
            scene: activeSceneId() || '',
            volume: Number(cfg.volume) || 0,
            engine: runtime.tts.engine.id,
            engineKind: runtime.tts.engine.kind,
            engineLabel: runtime.tts.engine.label,
            engineFallback: engineConfig().fallbackEngine || undefined,
            // A3（`15` §4.9）：云端没有音色清单时，模型要把「谁 / 为什么藏了 / 想换怎么办」讲给用户听
            engineVoiceMode: activeVoiceProfile().voiceMode,
            engineNote: activeVoiceProfile().guidance || undefined,
            // P1：当前引擎认识哪些记号（随引擎变，所以只能靠工具返回，不能写进提示词）
            engineHints: engineHints(),
            enginePlaybook: enginePlaybookLines(),
            engineSupport: engineSupportLine(),
            // A3（1.3.9）：播报音色池 —— 与界面、诊断同一份实现（`voicePoolSummary()`）
            ...(() => {
              const pool = voicePoolSummary();
              return {
                voicePool: pool.pool,
                voicePools: pool.counts,
                voicePoolSize: pool.items.length,
                // 1.3.10：`null` = 这一池不参与（本机引擎没有清单）→ 交给 stripUndefined 省略掉；
                // 模型看到"没有这个字段"比看到 false 更接近事实（false 会被读成"你选错了嗓子"）。
                currentVoiceInPool: pool.currentInPool,
                voiceCatalogueSize: pool.catalogueSize,
              };
            })(),
          });
        },
      });

      /* ───────── ：角色卡 / 音色表 的实时读取（提示词里那份可能已被改过） ───────── */

      /*
       * 1.3.9（A2）：**`tts_diag`** —— 与 `GET /diag` 同一份报告（`diagReport()`）。
       * 给模型用：用户说"怎么不响了 / 帮我看看到底怎么了"时，一次拿到十样东西，
       * 不用一句句问；也给交接和发 issue 用。**只读**，不合成、不出声。
       */
      try {
        problems.push('tool: start tts_diag');
        offDiag = ctx.tools.register({
          name: 'tts_diag',
          description: [
            '只读：导出一份**诊断报告**（纯文本）—— 版本与运行起点、当前播报设置、引擎与能力表、',
            '播报音色池的计数、账目条数、`events.log` 尾部、尾巴里像错误的那几行、`engine.log` 尾部。',
            '**何时用**：用户报"没声音 / 播到一半断了 / 换引擎后不对 / 想让你看看机器上现在到底什么状态"，',
            '或你要给我（下一个人）交接时。它不会改动任何设置、不合成、不出声。',
            '`save:true` 会把报告写进数据目录（`diag-<时间戳>.txt`）并返回路径 —— **只在用户要文件时才传**。',
            '报告里**不含任何密钥**（只报有没有）。',
          ].join(''),
          parameters: {
            type: 'object',
            properties: {
              lines: { type: 'number', description: '`events.log` 取末尾多少行，默认 40，夹在 5~300' },
              save: { type: 'boolean', description: 'true = 写一份文件到数据目录并返回路径；不传 = 只在返回体里给文本' },
            },
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                chars: { type: 'number' },
                lines: { type: 'number' },
                saved: { type: 'boolean' },
                file: { type: 'string' },
                text: { type: 'string' },
              },
            },
            render: (args, value) => {
              const v = value || {};
              if (!v.ok) return [{ type: 'text', text: `诊断失败：${v.note || '未知原因'}` }];
              const head = v.saved && v.file
                ? `🩺 诊断已存成 ${basename(String(v.file))}（${v.chars} 字）`
                : `🩺 诊断生成好了（${v.chars} 字 · ${v.lines} 行日志）`;
              return [{ type: 'text', text: head }, { type: 'text', text: String(v.text || '').slice(0, 4000) }];
            },
          },
          async execute(args) {
            const wantSave = Boolean(args && args.save === true);
            const lines = Number(args && args.lines) || 40;
            const text = diagReport({ lines });
            if (!wantSave) {
              return { ok: true, chars: text.length, lines: Math.round(lines), saved: false, text };
            }
            try {
              await mkdir(dataDir(), { recursive: true });
              const file = join(dataDir(), `diag-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
              await writeFile(file, text, 'utf8');
              note('diag:save', `via=tool chars=${text.length}`);
              return { ok: true, chars: text.length, lines: Math.round(lines), saved: true, file, text };
            } catch (error) {
              return { ok: false, note: String((error && error.message) || error) };
            }
          },
        });
      } catch (error) {
        problems.push(`tool: start tts_diag failed: ${(error && error.message) || error}`);
      }

      /*
       * F8：**唤醒模型的安装**。
       *
       * 与 `tts_install` 的分工：那个装的是"发声引擎"（几 GB，要显存）；这个只装"听唤醒词"的
       * 4.82 MB 小模型，不需要显卡、不影响播报。**装之前必须问用户一句**（要联网），
       * 所以这里只提供能力，许可写在提示词里（`WAKE_MODEL_RULE`）。
       */
      try {
        problems.push('tool: start tts_setup_status');
        offSetupStatus = ctx.tools.register({
          name: 'tts_setup_status',
          description: '只读：一次性体检插件的全部组件状态（发声引擎本机/云端、轻语语音唤醒模型 4.8 MB、sherpa-onnx-node 运行时与缺失项汇总）。首次引导或排查缺件时优先调用它。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                version: { type: 'string' },
                tts: { type: 'object' },
                wake: { type: 'object' },
                missingItems: { type: 'array', items: { type: 'string' } },
                missingCount: { type: 'number' },
                allReady: { type: 'boolean' },
              },
            },
            render: (_args, value) => {
              const v = value || {};
              const t = v.tts || {};
              const w = v.wake || {};
              const lines = [
                `发声引擎：${t.usingCloud ? `云端 ${t.activeEngineLabel}` : `本机 BreezeTTS2（${t.localState || 'unknown'}）`} · ${t.ready ? '✅ 就绪' : '⚠ 未就绪'}`,
                `轻语唤醒：${w.enabled ? (w.hostReady ? '✅ 模型与运行时齐全' : `⚠ 缺件（模型=${w.modelInstalled ? '已装' : '未装'} / 运行时=${w.sherpaFound ? '已就绪' : '需开启官方语音输入插件'}）`) : '已关闭'}`,
              ];
              return [{ type: 'text', text: lines.join('\n') }];
            },
          },
          async execute() {
            return await setupSnapshot();
          },
        });
      } catch (error) {
        problems.push(`tool: start tts_setup_status failed: ${(error && error.message) || error}`);
      }

      try {
        problems.push('tool: start tts_wake_setup');
        offWakeSetup = ctx.tools.register({
          name: 'tts_wake_setup',
          description: [
            '桌面语音唤醒的**模型**（约 4.82 MB，Apache-2.0，来自 ModelScope 的 sherpa-onnx 官方 KWS 模型）：看状态 / 下载。',
            '`action:"status"` 只读，报「装没装 / 缺哪几个文件 / 总字节 / 目录 / 下载进度」，不联网。',
            '`action:"install"` 后台下载那 4 个文件（逐文件 `字节数校验` 后落盘，已存在且大小对的会跳过；重跑安全）。',
            '**调用 `install` 之前必须已经问过用户**并得到同意（这是联网下载）：把「约 4.8 MB、只下一份、纯本地、不下也不影响播报」讲清楚。',
            '装完 `/state.wakeStatus.installed` 会变 true，面板那张「语音唤醒」卡的状态就正常了；**用户需要刷新页面**才会重新判定。',
          ].join(''),
          parameters: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['status', 'install'], description: 'status = 只看状态；install = 开始下载（会先问用户）' },
              baseUrl: { type: 'string', description: '可选：覆盖下载源（默认 ModelScope 那个 repo 的 resolve 前缀）' },
            },
            required: ['action'],
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                installed: { type: 'boolean' },
                missing: { type: 'array' },
                total: { type: 'number' },
                bytes: { type: 'number' },
                license: { type: 'string' },
                dir: { type: 'string' },
                base: { type: 'string' },
                job: { type: 'object' },
                started: { type: 'boolean' },
                running: { type: 'boolean' },
                note: { type: 'string' },
              },
            },
            render: (args, value) => {
              const v = value || {};
              if (!v.ok) return [{ type: 'text', text: `🛰 唤醒模型：${v.note || '失败'}` }];
              const mb = ((v.bytes || 0) / 1048576).toFixed(2);
              const job = v.job || {};
              const tail = job.state === 'running'
                ? ` · 下载中 ${job.percent || 0}%${job.file ? `（${job.file}）` : ''}`
                : (job.state === 'error'
                  ? ` · ⚠ ${String(job.message || '').slice(0, 90)}`
                  : (job.state === 'done' ? ' · 刚装好' : ''));
              const head = v.installed
                ? `🛰 唤醒模型：已装（${mb} MB，${v.license || ''}）`
                : `🛰 唤醒模型：**没装**（缺 ${(v.missing || []).length}/${v.total || 4} 个文件，共 ${mb} MB，${v.license || ''}）`;
              const lines = [`${head}${tail}`, `目录：${v.dir || ''}`];
              if (!v.installed && (v.missing || []).length) lines.push(`缺：${(v.missing || []).join('、')}`);
              if (!v.installed && !v.started && !v.running) lines.push('要装就调 `tts_wake_setup {action:"install"}`（**先问过用户**）。');
              return [{ type: 'text', text: lines.join('\n') }];
            },
          },
          async execute(args) {
            const action = String((args && args.action) || 'status').trim();
            if (action === 'install') {
              const st = wakeModelStatus();
              if (st.installed) return { ok: true, installed: true, ...st };
              if (install.wakeJob.state === 'running') return { ok: true, installed: false, running: true, ...st };
              void runWakeInstall({ baseUrl: args && args.baseUrl });
              // 让回执里带上"已经在跑"的相位，而不是空任务的 idle
              await new Promise((done) => setTimeout(done, 80));
              return { ok: true, installed: false, started: true, ...wakeModelStatus() };
            }
            if (action !== 'status') return { ok: false, note: `不认识的 action：${action}` };
            return { ok: true, ...wakeModelStatus() };
          },
        });
      } catch (error) {
        problems.push(`tool: start tts_wake_setup failed: ${(error && error.message) || error}`);
      }

      try {
        problems.push('tool: start tts_card');
        offCard = ctx.tools.register({
          name: 'tts_card',
          description: [
            '只读：返回**当前**的角色卡与音色表（`persona.md` 正文节选 + `cast.json` 的角色名/音色/语气），以及当前场景 id。',
            '为什么需要它：角色卡与音色表是**文件**，用户可能在会话中途用操作面板改过；系统提示词里的那一份可能已经过期（提示词在会话内不刷新）。',
            '**每轮开演之前、或者你怀疑设定被改过时调一次**：以它的返回为准，别把提示词里的旧卡当成现在的设定。',
            '返回是不出声、不写盘的；`persona` 最多 6000 字（超出会被截断，截断时会带 `truncated:true`）。',
          ].join(''),
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: {
              type: 'object',
              properties: {
                scene: { type: 'string' },
                persona: { type: 'string' },
                personaBytes: { type: 'number' },
                truncated: { type: 'boolean' },
                cast: { type: 'array' },
                castSize: { type: 'number' },
                multiVoice: { type: 'boolean' },
              },
            },
            render: (args, value) => {
              const v = value || {};
              const castText = (v.cast || []).map((item) => `${item.name}→${item.voice || '设计模式'}`).join('、');
              return [{
                type: 'text',
                text: `📖 场景=${v.scene || '-'} · 角色卡 ${v.personaBytes || 0} 字${v.truncated ? '（已截断）' : ''} · 音色表 ${v.castSize || 0} 人${castText ? `：${castText}` : ''}`,
              }];
            },
          },
          async execute() {
            const raw = String(readPersona() || '');
            const cast = (readCast() || []).map((item) => stripUndefined({
              name: item.name,
              voice: item.voice || '',
              tone: item.tone || '',
              seed: numOrNull(item.seed) ?? undefined,
            }));
            const limit = 6000;
            // 模型已经拿到最新的一份了 → 落旗（下次再改会重新举）
            scenes.markCardRead();
            return stripUndefined({
              scene: activeSceneId() || '',
              persona: raw.slice(0, limit),
              personaBytes: raw.length,
              truncated: raw.length > limit ? true : undefined,
              cast,
              castSize: cast.length,
              multiVoice: !!cfg.multiVoice,
            });
          },
        });
      } catch (error) {
        problems.push(`tool: start tts_card failed: ${(error && error.message) || error}`);
        note('tools:card-fail', String((error && error.message) || error));
      }

      /* ───────── G3：生成音频的工具（与面板「生成」页同一条 `runGenerate()`） ───────── */
      try {
      problems.push('tool: start tts_generate');
        problems.push('tool: start tts_convert');
      offGenerate = ctx.tools.register({
        name: 'tts_generate',
        description: [
          '把一段文本合成为**音频成品**（不是"念给用户听"的播报，而是"可以做素材的音频"）。',
          '**默认只试听、不落盘**：合成 + 在窗口里播一遍，返回时长与字节，不写文件、不进列表。',
          '**只有用户明确要求"存下来 / 给我一个音频文件 / 导出一段"时才传 `save: true`** —— 这是用户定的硬规则（`10` §12）：',
          '能力默认允许，但落盘必须由用户那句话触发。别自作主张替用户存文件。',
          '落盘后文件进「生成」页的结果列表（`source:"model"`），用户可以在面板里微调参数再生成。',
          '**音色**：不填 `voice` 就用当前响着的嗓子；云端引擎要填它自己的 `voice_id`（清单在面板「引擎」页）。',
          '**风格**：`emotion` / `speed` / `vol` / `pitch` / `voiceModify` / `timbreWeights` 与 `speak` 的一次性参数同名同义，',
          '但这里是"这一次成品"的参数（会跟着记录写进 `index.json`，方便回填）。当前引擎认识哪些看 `tts_state.engineHints`。',
          '**长度**：上限由这家引擎决定（`tts_state` 不报，超了会返回错误并告诉你上限）；生成是整段合成，不受播报强度影响。',
          '**生成模式**（`mode`）：不传 = `auto`（老行为：给了音色就用，`instructions` 有就发）。',
          '`design` = 不要音色、让引擎按 `instructions` 现造一把嗓子（BreezeTTS 的 VOICE DESIGN，`seed` 决定抽到哪一把）；',
          '`clone` = 用给定音色、**不发指令**（VOICE CLONE）；`direction` = 给定音色 + 指令（VOICE DIRECTION，必须给音色）。',
          '当前引擎有没有这几种模式，看 `/engine` 快照的 `caps.modes`，别假设云端也认。',
          '**云端的设计档不一样**（`caps.designEndpoint: true` 的那几家，如 MiniMax）：这一档是"描述 → 一把新嗓子"，',
          '`instructions` 是音色描述、`text` 变成**试听文本**（上限见 `previewMaxChars`，MiniMax 是 500 字），',
          '返回体带 `voiceId` —— **那才是主产物**，音频只是试听；新音色会当场进这家的音色清单。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要合成的声音文本（整段，不是播报片段）。可以写停顿记号，认不认识看 engineHints。' },
            name: { type: 'string', description: '可选：文件名（不含扩展名）。非法字符会被清掉；撞名自动加 -1/-2，不覆盖已有文件。' },
            save: { type: 'boolean', description: '**只有用户明确要求落盘时才传 true**（"存下来/导出/给我文件"）。不传 = 只试听：合成并播一遍，不写盘。' },
            voice: { type: 'string', description: '可选：音色 id（云端要它自己的 voice_id）。不填用当前会话音色；`mode:"design"` 时一律不用音色。' },
            mode: {
              type: 'string',
              enum: ['auto', 'design', 'clone', 'direction'],
              description: '可选：生成模式。不传 = auto（老行为）。design=无音色、instructions 当音色描述；clone=有音色不带指令；direction=有音色+指令（必须有音色）。',
            },
            instructions: { type: 'string', description: '可选：语气/音色描述（breeze 的 instructions；云端多数没有这个字段，会被丢掉）。' },
            emotion: { type: 'string', description: '可选：情绪档（只有当前引擎支持的才生效，见 tts_state.engineHints）。' },
            speed: { type: 'number', description: '可选：语速 0.5~2（1=原速）。想要"慢"要动它。' },
            vol: { type: 'number', description: '可选：音量 0.01~10。' },
            pitch: { type: 'number', description: '可选：音调 -12~12。' },
            voiceModify: {
              type: 'object',
              description: '可选：音色微调（pitch / intensity / timbre / soundEffects）。',
              properties: {
                pitch: { type: 'number' },
                intensity: { type: 'number' },
                timbre: { type: 'number' },
                soundEffects: { type: 'string' },
              },
              additionalProperties: false,
            },
            timbreWeights: {
              type: 'array',
              description: '可选：多音色混音（至少 2 条，最多 4 条，权重 1~100）。',
              items: {
                type: 'object',
                properties: {
                  voice_id: { type: 'string' },
                  weight: { type: 'number' },
                },
                required: ['voice_id'],
                additionalProperties: false,
              },
            },
            seed: { type: 'number', description: '可选：随机种子（设计音色时同描述+同种子=同一把嗓子）。默认 42。' },
            seeds: {
              type: 'array',
              items: { type: 'number' },
              description: '可选：**抽卡** —— 给 2~4 个不同的 seed，各生成一粒候选（必须同时 `save:true`）。'
                + '每粒落成 `<名字>-s<种子>.wav`、**不自动播**，用户在面板「生成」页里点哪条播哪条。',
            },
            cfg_scale: { type: 'number', description: '可选：指令跟随强度（breeze 专用）。设计 4 / 指挥 2~3 / 克隆 1，>3 易刺耳。' },
            temperature: { type: 'number', description: '可选：采样温度（breeze，0.01~3；0 或留空 = 模型默认）。' },
            top_k: { type: 'number', description: '可选：top-k（breeze，1~300 整数；0 或留空 = 模型默认）。' },
            top_p: { type: 'number', description: '可选：top-p（breeze，0.01~1；0 或留空 = 模型默认）。' },
            repetition_penalty: { type: 'number', description: '可选：重复惩罚（breeze，0.5~2；0 或留空 = 模型默认）。' },
            max_new_tokens: { type: 'number', description: '可选：单段帧上限（breeze，1~4000；12.5 帧≈1 秒，默认 750≈60 秒）。' },
            split_chars: { type: 'number', description: '可选：长文本自动切分的粒度（breeze，1~4000，引擎默认 600；0 或留空 = 用服务器设置）。' },
            session: { type: 'string', description: '可选：会话 id（决定播放归属的那一轮；一般不用填）。' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              mode: { type: 'string' },
              file: { type: 'string' },
              dir: { type: 'string' },
              chars: { type: 'number' },
              ms: { type: 'number' },
              durationMs: { type: 'number' },
              cached: { type: 'boolean' },
              engine: { type: 'string' },
              reason: { type: 'string' },
              // B2：抽卡
              take: { type: 'number' },
              seeds: { type: 'array', items: { type: 'number' } },
              files: { type: 'array', items: { type: 'string' } },
            },
          },
          render: (args, value) => {
            const v = value || {};
            const sec = v.durationMs ? `${(v.durationMs / 1000).toFixed(1)} 秒` : '';
            if (v.status === 'error') return [{ type: 'text', text: `🧩 生成失败：${v.reason || '未知原因'}` }];
            // B2：抽卡 —— 列出种子，告诉用户去面板里挑
            if (Array.isArray(v.seeds) && v.seeds.length > 1) {
              return [{
                type: 'text',
                text: `🎲 抽了 ${v.seeds.length} 粒（seed ${v.seeds.join(' / ')}）· 每粒都落了盘、都没播 ·`
                  + ' 去面板「生成」页点哪条播哪条',
              }];
            }
            // A5-1（1.3.0）：设计档的主产物是 `voice_id`，不是那段试听音频
            if (v.voiceId) {
              return [{
                type: 'text',
                text: `🆕 造了一把新嗓子：${v.voiceId}`
                  + `${v.mode === 'saved' ? ` · 试听已存成 ${v.file}` : ' · 试听只播了一遍（没落盘）'}`
                  + ' · 已经进这家的音色清单，想用它直接把这个 id 填进音色那一格',
              }];
            }
            if (v.mode === 'saved') {
              return [{
                type: 'text',
                text: `💾 已存成 ${v.file}（${v.chars} 字${sec ? ` · ${sec}` : ''}）· 已播一遍 · 在面板「生成」页里能看到`,
              }];
            }
            return [{
              type: 'text',
              text: `🎧 已生成并播了一遍（只试听，没有落盘${sec ? ` · ${sec}` : ''}）${args?.save === false ? '' : ' · 要存下来就说一声'}`,
            }];
          },
        },
        async execute(args, exec) {
          const sessionId = exec?.agent?.id ? String(exec.agent.id) : String(args?.session || '');
          const out = await runGenerate(args, {
            sessionId,
            // 硬规则：只有显式 `save:true` 才写盘（模型只在用户明确要求时传）
            save: args?.save === true,
            source: 'model',
          });
          if (!out.ok) return { status: 'error', reason: out.error, chars: 0 };
          // B2：抽卡是一批，不是一条 —— 别硬塞进单条的字段里
          if (Array.isArray(out.items)) {
            return stripUndefined({
              status: 'queued',
              take: out.items.length,
              seeds: out.items.map((one) => Number(one.seed) || 0),
              files: out.items.map((one) => (one.item ? one.item.file : '')).filter(Boolean),
              dir: out.dir,
              chars: out.chars,
              engine: out.engine,
            });
          }
          return stripUndefined({
            status: 'queued',
            mode: out.mode,
            genMode: out.genMode,
            // A5-1：设计档的主产物（其它档没有）
            voiceId: out.voiceId || undefined,
            file: out.item ? out.item.file : undefined,
            dir: out.item ? out.dir : undefined,
            chars: out.chars,
            ms: out.ms,
            durationMs: out.durationMs,
            cached: out.cached || undefined,
            engine: out.engine,
          });
        },
      });
      } catch (error) {
        problems.push(`tool: start tts_generate failed: ${(error && error.message) || error}`);
        note('tools:generate-fail', String((error && error.message) || error));
      }

      /*
       * ───────── B3（1.0.0）：`tts_convert` —— VOICE CHANGER ─────────
       *
       * 为什么单独一个工具而不是给 `tts_generate` 加个 mode：参数集与返回形态都不一样
       * （源是**音频**不是文本、结果是整段非流式、还要 KEEP MELODY），塞进去只会让两个
       * 都不好用。契约在 `03` §2.9.10。
       */
      try {
        offConvert = ctx.tools.register({
          name: 'tts_convert',
          description: [
            '把**一段已有的录音换成另一个人的声音**（BreezeTTS 的 VOICE CHANGER，本机引擎专有）。',
            '与 `tts_generate` 的区别：那个是"给文本、造新语音"，这个是"给录音、保留内容与节奏、只换嗓子"。',
            '**默认只试听、不落盘**：合成 + 播一遍；**只有用户明确要求"存下来/导出/给我文件"才传 `save:true`**（`10` §12）。',
            '**源音频**：`sourceName` = 生成列表里的文件名（最常用，免上传）；`source` = 本机 `.wav` 绝对路径。',
            '**只收 wav**（mp3 等以后再说）。',
            '**目标音色**：`voice` 必填（声音库里的 id），不给会用当前会话音色。',
            '**KEEP MELODY**（`keep_acoustic`）：`0` = 说话（默认，全部重新生成）；唱歌想留住旋律给 `1` 或 `2`；',
            '**超过 2 会不稳、用在说话上反而起哄**（官方实测）。',
            '**源稿**（`text`）：源录音的逐字稿，可选；**唱歌时强烈建议给** —— 不给稿，官方实测会把词听成别的。',
            '**采样**：`temperature 0.3 / top_k 1 / cfg_scale 1.0` 是转换专用默认（近乎贪心，开采样会让源音色漏回来），',
            '与 `tts_generate` 的"0 = 模型默认"不是一回事。',
            '**耗时**：转换是**非流式**的，引擎要先编码完整个源再开始，长素材很慢（141 秒素材约 137 秒）；',
            '期间引擎被独占，播报会 409，`/state.converting` 为真。',
          ].join(''),
          parameters: {
            type: 'object',
            properties: {
              sourceName: { type: 'string', description: '生成列表里的文件名（如 "开场白.wav"）。与 `source` 二选一，优先用它。' },
              source: { type: 'string', description: '本机 .wav 绝对路径。与 `sourceName` 二选一。' },
              voice: { type: 'string', description: '目标音色 id（声音库里的）。不给就用当前会话音色。' },
              keep_acoustic: {
                type: 'number',
                description: 'KEEP MELODY：0=说话（默认）/ 1~2=唱歌保留旋律 / >2 不稳。',
              },
              text: { type: 'string', description: '源录音的逐字稿（可选，唱歌时强烈建议给）。' },
              temperature: { type: 'number', description: '可选：转换用的深度采样温度，默认 0.3（别开太大，源音色会漏回来）。' },
              top_k: { type: 'number', description: '可选：转换用的 top-k，默认 1。' },
              cfg_scale: { type: 'number', description: '可选：往目标音色靠的引导强度，默认 1.0。' },
              seed: { type: 'number', description: '可选：随机种子，默认 42。' },
              name: { type: 'string', description: '可选：落盘文件名（不含扩展名），默认 `<源名>-变声`。' },
              save: { type: 'boolean', description: '**只有用户明确要求落盘时才传 true**。不传 = 只试听、不写盘。' },
            },
            required: ['voice'],
            additionalProperties: false,
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                status: { type: 'string' },
                mode: { type: 'string' },
                file: { type: 'string' },
                dir: { type: 'string' },
                durationMs: { type: 'number' },
                ms: { type: 'number' },
                cached: { type: 'boolean' },
                engine: { type: 'string' },
                keepAcoustic: { type: 'number' },
                reason: { type: 'string' },
              },
            },
            render: (args, value) => {
              const v = value || {};
              const sec = v.durationMs ? `${(v.durationMs / 1000).toFixed(1)} 秒` : '';
              if (v.status === 'error') return [{ type: 'text', text: `🧩 变声失败：${v.reason || '未知原因'}` }];
              if (v.mode === 'saved') {
                return [{
                  type: 'text',
                  text: `🔁 已存成 ${v.file}（${sec || '时长未知'} · KEEP MELODY=${v.keepAcoustic ?? 0}）· 已播一遍 · 在面板「生成」页里能看到`,
                }];
              }
              return [{
                type: 'text',
                text: `🔁 换声完成并播了一遍（只试听，没有落盘${sec ? ` · ${sec}` : ''}）· 要存下来就说一声`,
              }];
            },
          },
          async execute(args, exec) {
            const sessionId = exec?.agent?.id ? String(exec.agent.id) : String(args?.session || '');
            const out = await runConvert(args, {
              sessionId,
              // 硬规则：只有显式 `save:true` 才写盘
              save: args?.save === true,
              source: 'model',
              allowLocalPath: true,
            });
            if (!out.ok) return { status: 'error', reason: out.error, chars: 0 };
            return stripUndefined({
              status: 'queued',
              mode: out.mode,
              file: out.item ? out.item.file : undefined,
              dir: out.item ? out.dir : undefined,
              durationMs: out.durationMs,
              ms: out.ms,
              cached: out.cached || undefined,
              engine: out.engine,
              keepAcoustic: out.keepAcoustic,
            });
          },
        });
      } catch (error) {
        problems.push(`tool: start tts_convert failed: ${(error && error.message) || error}`);
        note('tools:convert-fail', String((error && error.message) || error));
      }

      } catch (error) {
        problems.push(`tools fail: ${(error && error.message) || error}`);
        note('tools:fail', String((error && error.message) || error));
      }

      // 注册失败不能让整条链路全线阵亡（就栽在这：section 抛错 =
      // 后面三条 session/event 监听一个都没挂上，于是既不播报也不写日志）
      try {
      offSection = ctx.systemPrompt.section({
        name: 'voice-breeze',
        order: 210,
        // （P0）：**必须**关掉插值。这段文本里有用户自己的角色卡、cast.json 的语气，
        // 里面出现 `{{user}}` / `{{char}}` / 任何 `{{…}}` 都会被宿主当成提示词变量，
        // 未注册就抛 "unknown prompt variable … in section voice-breeze"——插件里的 try/catch
        // 拦不到（错是装配阶段抛的），整轮模型调用 step=0 直接失败。关掉插值后原样交给模型。
        interpolate: false,
        text: () => {
          try {
          if (!cfg.enabled) return '本会话的语音播报处于关闭状态：不要调用 `speak` 工具。';
          //  的老教训：只列三档范围时，模型会永远按最短那档写。
          //  的解法变了：不再把"当前强度"的数值写进提示词（它按会话固定，会陈旧），
          // 改成**三档标准表 + 明确指向 `tts_state`/`speak` 返回**（见下面 roleplay 分支）。
          const preset = strengthPreset();
          const persona = cfg.fallback === 'roleplay' ? personaBlock() : '';
          const cast = cfg.fallback === 'roleplay' ? readCast() : [];

          // P1：**引擎能力随引擎变，但这段提示词不分叉。**
          // 这里只写一句永远成立的话：能写哪些记号去问 `tts_state.engineHints`。
          // 反面做法（写死"你可以写 (laughs)"再按引擎换提示词）不成立 —— 提示词在会话内不刷新
          // （`06` 坑 18 三次实测），切引擎后模型拿到的还是旧的那套，会继续写别家的记号。
          const ENGINE_MARKER_RULE = [
            '**引擎记号随引擎变化**：`<#0.5#>` 停顿、`(laughs)` 这类括号语气词、情绪档，只有部分语音引擎认识。',
            '**能写哪些，一律以 `tts_state` 返回的 `engineHints` 为准**——hints 里没提到的记号不要写。',
            '写在别家引擎上会被照字念成"小于号井号零点五井号""括号 laughs 括号"这类噪音；插件虽然会在发出去前擦掉，但你想要的停顿和笑声也就没了。',
            // P3：手册也是数据，不是提示词 —— 每轮读当前引擎那一份。
            '**每个引擎的写法手册**：`tts_state` 返回的 `enginePlaybook` 是**当前引擎**的官方写法要点（怎么断句、怎么用停顿与语气词、哪些记号会被擦、情绪怎么给）。**调 `speak` 前先按它组织语音文本**——同样的内容按手册写，出来的声音质量差很多。',
            '手册里没提到的语法不要用；手册说的"别写"，就别写。切了引擎，手册会自动换一份，**不要沿用上一份的记忆**。',
            // G0（0.96.0）：一次性风格参数 —— 同样是"标准"而不是"当前值"：这里只说**可以传**，
            // 到底这家认不认识，仍然由 `engineHints` / `engineSupport` 现算。
            '**这一次想换个语气，不用去改面板**：`speak` 自带一次性风格参数 `emotion` / `speed` / `vol` / `pitch` / `voiceModify`——只作用于这一次合成，不写盘、下一轮自动回到面板的全局风格，所以放心按情景用。想说得"慢"要传 `speed`（`emotion` 改的是语调形态，不是时长）。',
          ].join('\n');

          /*
           * G3：**"产出一段音频"和"念一句话"是两件事**，这里写死两者的边界。
           *
           * 用户定的落盘许可（`10` §12）：能力默认允许，但**只有用户明确要求时才写文件**。
           * 这条规则不随模式变（四档都要一致），所以三种分支共用同一段文案 —— 与坑 27 的老道理一致：
           * 提示词只放"标准与边界"，具体参数由 `tts_state.engineHints` 现算。
           */
          const GENERATE_RULE = [
            '**要产出一段能保存的音频**（素材、台词样本、给别处用）→ 用 `tts_generate(text, …)`，别用 `speak`。',
            '**落盘许可**：`tts_generate` 不传 `save` 就只试听（合成 + 播一遍，不写文件、不进列表）；',
            '**只有用户明确说了"存下来 / 导出 / 给我一个音频文件"才传 `save: true`**——别自作主张替用户存文件。',
            '生成页（面板里）是用户自己动手的地方：你在那里生成的成品会带 `source:"model"` 进列表，供用户回填参数微调。',
          ].join('\n');

          /*
           * F8：**唤醒模型的下载许可**。
           * 与上面那条同源：能力默认允许，但**联网下载必须用户点头**；提示词只说标准，
           * "现在装没装"一律走 `tts_wake_setup`（`06` 坑 18：当前值不许写进提示词）。
           */
          const WAKE_MODEL_RULE = [
            '**轻语语音唤醒与统一组件引导（1.3.20）**：',
            '- 可随时用 `tts_setup_status` 一次性查看「发声引擎 + 唤醒模型（4.82 MB，Apache-2.0）+ sherpa-onnx-node 运行时」的完整状态。',
            '- **主动联合引导**：当你刚帮用户装完 BreezeTTS2 并完成 `tts_test` 试听，或用户询问安装/配置时，顺手调一次 `tts_setup_status`；若 `wake.enabled` 为真且 `wake.modelInstalled === false`，主动问一句：「播报已经通了，要不要顺手装上 4.8 MB 的『轻语在吗』语音唤醒模型？（纯本地、不下不影响播报，也可以直接点面板【安装】页一键完成）」。',
            '- 不要未经同意自己下载：用户点头后再调 `tts_wake_setup {action:"install"}`，装完后插件会自动校验并原地生效，**无需重启或刷新页面**。',
            '- 若 `wake.sherpaFound === false`，明确提示用户去 DSH 插件管理开启官方语音输入插件（`voice-input`），不要误报模型损坏。',
            '- 提醒用户：所有发声与唤醒组件的体检、一键安装和验收都可以在面板的 **「安装」** 页签里点按钮完成，不必在对话里反复折腾。',
          ].join('\n');

          // 角色扮演：一套统一的优先级链，**不再按 cast 是否为空分叉**（历史提示词残留会导致自相矛盾）
          if (cfg.fallback === 'roleplay') {
            const lines = ['## 语音播报（角色扮演）', '本会话处于角色扮演模式，语音播报开启。'];
            // **凡是会随设置变化的东西，都不能只靠提示词**——提示词在会话内不刷新（`06` 坑 18）。
            // 这里把「以实时值为准」写成两条固定指针，模式/朗读方式/多音色/强度/角色卡都可能被中途改过。
            lines.push([
              '**当前设置一律以实时工具为准**（提示词里写的是**标准与规则**，不是「现在就是某一档」）：',
              '- `tts_state`：模式 / 朗读方式（`narrationMode`）/ 多音色（`multiVoice`）/ 强度与长度 / 嗓门 / 场景；**每轮开口前调一次**。',
              '- `tts_card`：**当前**的角色卡与音色表（它们是文件，用户可能在会话中改过）；设定与说话人名字以它为准，别拿下文那份旧卡当现状。',
              '- **任何工具返回里出现 `cardDirty: true`**（`tts_state` / `speak` / `tts_card`）→ 角色卡或音色表刚被改过：**先调 `tts_card` 重读**，再按新设定演。',
            ].join('\n'));
            lines.push(ENGINE_MARKER_RULE);
            lines.push(GENERATE_RULE);
            lines.push(WAKE_MODEL_RULE);
            if (cfg.narrationMode === 'script') {
              lines.push('**朗读方式：照本念** —— 插件按标记切分正文，**不会调用模型重写**。');
              lines.push([
                '正文必须逐行写清是谁在说：',
                '- `旁白：…`（环境、动作转述、时间推进）',
                '- `角色名：…`（台词）',
                '- `角色名（情绪）：…`（同一句带情绪，例如 `角色甲（声音发颤）：…`，括号里就是这一段的语气指令）',
                '- `角色名（心声）：…`（心里话）',
              ].join('\n'));
              lines.push('**只有带标记的行会被念出来。** 状态栏、当前进度、好感度、表格、代码这些不带标记的内容一律不出声。');
              lines.push('用户如果要求「旁白别念／改成气口」，就把那个位置写成 `[停顿3秒]`（保留换行、不要加冒号），插件会静默等待而不是念出来。');
              lines.push(cast.length
                ? `可识别的说话人（cast.json）：${cast.map((item) => `${item.name}→${item.voice || '设计模式'}`).join('、')}`
                : '注意：`cast.json` 为空，目前只认「旁白：」，其它名字不会被念。');
              lines.push('**普通问答、查资料、写文件这类不是剧情的回复，请直接调用 `speak(text)`**——插件会用它，正文不会被重复念。');
              lines.push('若整轮正文一条标记都没有（例如用户问的是插件一个普通问题），插件会**改用「AI 即兴」把正文播一次**——所以不会"问了却没声音"；这种情况你直接调用 `speak` 也可以，插件不会重复念。');
            } else {
              lines.push('**朗读方式：AI 即兴** —— 插件会额外调用一次模型，把这一轮完整地演出来（默认不压缩、不限 token；状态栏、进度、代码这类只给眼睛看的东西不念）。');
              lines.push('**硬规则**：每一轮给出最终答复时，必须调用一次 `speak(text)`（除非它返回 muted）。');
              // **提示词里不再写死"当前强度"的数值**——它按会话固定，中途改档这一份不会跟
              // 。
              // 所以这里只列**标准表**（三档全给，永不陈旧），当前档位一律指向 `tts_state` 的返回。
              lines.push([
                '**长度标准（角色扮演 + AI 即兴）**：弱 80~160 字、**1 段**（宿主不做扩写）；中 320~520 字、1~3 段；强 640~900 字、**≥2 段**（段间要有气口）。',
                '**当前是哪一档、这一轮该说多长，以 `tts_state` 的返回为准**：每轮开口前先调一次 `tts_state`（只读，返回 strength / target / limit / maxSegments）；`speak` 的返回里也带同名字段。',
                '**别把上面那张标准表当成"现在就是强"**：系统提示词里的文字在会话内不刷新（中途改档不会跟），`tts_state` 与 `speak` 的返回才是当前值。',
                '**这条只决定"念多长"，跟是不是在演剧情无关**：哪怕是查资料、写代码、跑任务、汇报进度这类正经事，也用角色的口吻按这个长度说——像跟用户一起把这件事做完之后再聊两句，而不是交一份报告。',
                '**语音里只有对话**：调 `speak` 时只写这个角色会说的话，**不要**写旁白、动作、表情、神态、环境（"她推过笔记本"这类一律不写）——那些写进正文就行；用户要的是“这个人在跟我说话”。',
              ].join('\n'));
            }
            // **正文格式的规则不能只写在某个朗读方式的分支里**——提示词在会话内不刷新
            // （`06` 坑 18），用户中途把「AI 即兴」切成「全文念」时，模型看到的还是旧分支，
            // 于是继续写没有 `旁白：` 的裸叙述，而宿主在 script 档只认标记行 → 旁白整段被跳过。
            // 所以这一块**两种方式都写**，并且指向 `tts_state` 的实时值（标准 + 实时值分开表述）。
            lines.push([
              '**正文格式取决于当前朗读方式**（以 `tts_state` 返回的 `narrationMode` 为准；提示词里这段是标准，不是当前值）：',
              '- `script`（全文念）：**正文每一行都必须以 `旁白：` 或 `角色名：` 开头**——插件只念带标记的行，裸写的叙述会被整行跳过（听感上就是「旁白凭空消失」）。',
              '- `adapted`（AI 即兴）：正文不限格式，想怎么写就怎么写。',
              '拿不准现在是哪一档，就先调 `tts_state`；**不确定时按 `script` 的要求写**（带标记在两种方式下都不吃亏）。',
              cfg.turnChoices && cfg.fallback === 'roleplay'
                ? '**每回合末尾给 4 个选项**（用户只回一个数字就继续）：正文最后单独列四行，格式固定为 `1) …` `2) …` `3) …` `4) …`，各一句话、彼此不同路；**这些选项行不要加 `旁白：` 标记**（这样全文念不会把选项念出来），即兴模式下也不要念选项；用户只回数字时，直接演那一条，不要复述选项、不要重新列旧选项。'
                : '',
            ].filter(Boolean).join('\n'));

            // 漏调 speak 的主因不是"不知道要调"，而是"写完正文忘了补"。
            // 把顺序写成硬规则，并针对"空角色卡第一轮"给固定句式——这一句最容易被兜底代劳。
            lines.push([
              '**这一轮的动作顺序**：先调 `speak`（该说的话一次说完），再写正文；',
              '或者写完正文后立刻补一次 `speak`——**同一轮里必须发生一次**。',
              '如果这一轮调了多个工具、或者中途被打断重来，收尾时同样要补，不要因为"正文已经写完"就跳过。',
            ].join('\n'));
            // 多音色下的共同规则（照本念 / 即兴都适用）。：以界面开关为准，不看 cast 是否非空
            if (cfg.multiVoice && cast.length) {
              lines.push([
                '**多音色已开启**（以 `tts_state.multiVoice` 为准；若它显示已关闭，按单音色处理）：',
                '- 调用 `speak` 时**必须用 `segments` 多段提交**，每段带 `speaker`（名字与音色表逐字一致）；单段 `text` 只会用一把嗓子。',
                '- 剧情里的旁白、环境、心理活动也各占一段；旁白用音色表里指定的那个声音。',
                '- 这一轮是问答或任务汇报时，用「多角色陪伴」：挑 2~3 个角色轮番或抢着把结论说出来，按角色卡的性格决定语气与抢话方式；**旁白默认不参与汇报**（除非用户要求，或场景里只有旁白 + 一个角色）。',
              ].join('\n'));
            } else if (cast.length) {
              // 单音色 + 角色扮演——设定照用，但嗓子只有一把
              lines.push([
                '**当前是单音色播报**（以 `tts_state.multiVoice` 为准；若它显示已开启，按多音色处理）：',
                '- 只用当前选中的那**一把**嗓子：`speak` 不必写 `speaker`，更不要按角色分嗓子。',
                '- 角色设定（下面的角色卡）照样生效：称呼、口吻、态度按角色来，只是声音只有一个。',
                '- 要分段就按语气/节奏分；`segments[].tone` 仍然有用。',
              ].join('\n'));
            }
            if (persona) {
              lines.push(`角色设定（正文风格与演出都按它来）：\n${persona}`);
              // 角色扮演下的日常任务/问答也要保持这个角色的口吻，不要切回助手腔
              lines.push('**不要跳出角色**：日常问答、查资料、写代码、汇报进度，也用这个角色的口吻、自称和习惯说话。');
              // 用户自己装的设定/记忆/情感插件优先级更高
              lines.push('**优先级**：如果用户自己安装或加载了人设、全局记忆、情感状态（例如情感/记忆类插件），**以它们为准**。上面这份角色设定只决定"怎么念"——称呼、语气、习惯、怎么称呼用户；**不得覆盖、改写或与之冲突**。真撞上时按用户的设定走，并把这处差异说清楚。');
            } else if (cfg.multiVoice) {
              // 多音色：一局剧本 = 角色卡 + 音色表，按顺序问（顺序固定，不用一次问完气氛）
              lines.push([
                '**这个场景还没有角色卡**（先调一次 `tts_card` 核实；如果它已经有内容，就按它演，不要问下面这些问题）：先说一句「现在是一个空白场景，开始前我有几个问题想先问你~」，然后按下面的顺序问用户（一次问一条，用户答完再问下一条）：',
                '**这一句必须由你调 `speak` 说出来**，不能只写在正文里等兜底：',
                '`speak({text:"现在是一个空白场景，开始前我有几个问题想先问你~"})`，正文里再写第一个问题。',
                '1. 用默认场景，还是新建一个场景？（新建就请用户起个名字）',
                '2. 角色卡：有现成的，还是现在一起写？（名字 / 性格 / 说话习惯或口癖 / 和用户的关系 / 世界观）',
                '3. 单角色还是多角色？多角色的话，分别是谁？',
                '4. 音色：用声音库里现成的，还是给每个角色专门设计一个？',
                '5. 旁白用哪个声音？',
                '拿到答案后依次写文件：角色卡 → `persona.md`，音色表 → `cast.json`（都没有就都放在当前场景目录里）。',
                '这一轮的 `speak` 就念你提出的第一个问题。',
              ].join('\n'));
            } else {
              // （Q11）：单音色 = **全局角色卡**，没有"场景"这回事
              lines.push([
                '**当前还没有角色卡**（先调一次 `tts_card` 核实；如果 `persona` 已有内容，就按它演，别再问下面这些）：单音色用的是全局 `~/.dsh/voice-breeze/persona.md`。',
                '**先调一次 `speak`** 说一句「角色卡还是空的，先给我一个角色吧」，不要只写在正文里等兜底。',
                '然后一次问一条，按用户走的路子来：',
                '1. 用户直接给卡（贴 JSON / 贴设定文）→ 你整理成 Markdown，**写到 `~/.dsh/voice-breeze/persona.md`**；不要新建场景，也不要写 `scenes/`。',
                '2. 用户只说想要什么样的角色 → 把「名字 / 性格 / 说话习惯或口癖 / 和用户的关系 / 世界观」补齐，缺什么就问什么，凑齐后同样写进全局 `persona.md`。',
                '3. 用户让你先问 → 按上面五项一条条问，别一次全抛。',
                '写完读回来确认一次；之后正文与语音都用这个角色的口吻。**单音色没有音色表：不要问音色，也不要问旁白。**',
              ].join('\n'));
            }
            lines.push([
              '**语音引擎没装时**：`speak` / `tts_test` 会返回 `engine-missing`。不要反复重试，也不要假装念过——按顺序走：',
                '① 先问用户要不要安装；② `tts_probe` 拿硬件与推荐档位；③ 把 2~3 个档位的体积/显存/代价说清楚让用户自己选；',
                '④ **确认用途仅限个人/研究/非商业**（权重是研究与非商业许可）；⑤ **问安装路径**（纯英文、不带空格，绝不能自己定）；',
                '⑥ `tts_install`；⑦ 每 20~30 秒 `tts_install_status` 汇报进度；⑧ `tts_test` 验收，听不到就按原因分流。',
                '（另外：用户被询问选项、或需要点同意时，插件会**自己念一句提醒**（现在走会话事件，已验证可用）——**这一轮你不要为此再调用 `speak`**，否则会念两遍。除这种“纯询问”的轮次外，其它轮次照常调 `speak`。）',
            ].join('\n'));
            return lines.join('\n');
          }

          // 全文模式——正文由插件逐字念，模型不要调 speak
          if (cfg.fallback === 'full') {
            return [
              '## 语音播报（全文）',
              '本会话的语音播报处于开启状态，播报方式是**全文**：插件会把你这轮写下的正文**逐字念出来**，过长会按句切段，代码块/表格/链接不念。',
              '**这一轮不要调用 `speak`**：正文本身就是播报内容。真调了也不会出声——这一档的 `speak` 会被忽略（返回 `skipped`），照样只念一遍正文。',
              '正文照常写给用户看：句子写完整、分段清楚就行；**不要**写「旁白：」「角色名：」这类标记（那是角色扮演的写法），也不要把路径、堆栈、表格塞进要念的句子里。',
              '代码、命令、表格照旧放在正文里——插件会自动跳过它们。',
              GENERATE_RULE,
              WAKE_MODEL_RULE,
              '**若 `tts_state.fallback` 与这里写的不一致，以它为准**（设置可能在会话中途被改过；不一致时按它的档位行事）。',
            ].join('\n');
          }

          // 非角色扮演：保持原来的硬规则
          return [
            '## 语音播报',
            '本会话的语音播报处于开启状态。',
            '**若 `tts_state.fallback` 与这里写的不一致，以它为准**（设置可能在会话中途被改过）。',
            '**硬规则**：每一轮给出最终答复时，必须调用一次 `speak(text)`，没有例外（除非它返回 muted）。不要用“这轮只是回答问题／只是查资料／不算结论”说服自己跳过。',
            ENGINE_MARKER_RULE,
            GENERATE_RULE,
            WAKE_MODEL_RULE,
            // **AI 说档也不能写死"当前强度"**——和角色扮演档一样，提示词会陈旧（`10` §3.4 / Q24 / Q27 的同一原则）。
            // 这里只给三档标准表，当前档位一律指向 `tts_state` 与 `speak` 的返回。
            cfg.fallback === 'authored'
              ? [
                '**长度标准（AI 说）**：弱 20~40 字（只念一句结论）；中 40~120 字（结论 + 一句下一步或原因）；强 120~240 字（结论 + 2~3 个要点 + 下一步，可两三句）。',
                '**当前是哪一档、这一轮该说多长，以 `tts_state` 的返回为准**（`speak` 的返回里也带 `strength`/`target`/`limit`）；上面这只是标准表，别把它当成「现在就是某一档」。',
              ].join('\n')
              : `**长度上限：** 这一档最多念 ${effectiveMaxChars()} 字左右（不看强度档）。`,
            '说什么，按优先级取第一条：① 这一轮的结论或决定；② 接下来要做什么；③ 一句进度（例如「查完了，细节在正文」）。',
            '怎么说：口语化；不念代码、路径、表格、报错堆栈；不复述正文整段。一轮最多 1~2 次。',
            '正文照常写给用户看。只有这一轮确实没有任何可说的内容时才不调用——插件会用兜底模式补一句。',
            [
              '**语音引擎没装时**：`speak` / `tts_test` 会返回 `engine-missing`。不要反复重试，也不要假装念过——按顺序走：',
                '① 先问用户要不要安装；② `tts_probe` 拿硬件与推荐档位；③ 把 2~3 个档位的体积/显存/代价说清楚让用户自己选；',
                '④ **确认用途仅限个人/研究/非商业**（权重是研究与非商业许可）；⑤ **问安装路径**（纯英文、不带空格，绝不能自己定）；',
                '⑥ `tts_install`；⑦ 每 20~30 秒 `tts_install_status` 汇报进度；⑧ `tts_test` 验收，听不到就按原因分流。',
                '（另外：用户被询问选项、或需要点同意时，插件会**自己念一句提醒**（现在走会话事件，已验证可用）——**这一轮你不要为此再调用 `speak`**，否则会念两遍。除这种“纯询问”的轮次外，其它轮次照常调 `speak`。）',
            ].join('\n'),
          ].join('\n');
        } catch (error) {
          // text() 在装配期抛错会连累整轮模型调用，退回一句安全文案
          note('prompt:text-error', String((error && error.message) || error));
          return '## 语音播报\n本会话语音播报处于开启状态；如果这一轮有值得听的内容，调用一次 `speak`。';
        }
      },
      });
      problems.push('prompt ok');
      } catch (error) {
        problems.push(`prompt fail: ${(error && error.message) || error}`);
        note('prompt:fail', String((error && error.message) || error));
      }
      // `via` 是给"重复投递去重"用的：root 与每个 agent 各挂一份，两路都会投递，
      // 不在 handler 里做幂等就会**每个事件处理两次**（表现：`events.log` 每行写两遍）。
      offEvents = ctx.on('session/event', (session, event) => onSessionEvent(session, event, 'root'));
      problems.push('events ok: session/event');
      // 第二路触发：万一 session/event 不投递，turn-stopping 也能兜住（scheduled 去重）。
      // 必须延迟 350 ms：这一路比 turn/end 早约 2 ms 触发，而 provider/model 要等 turn/end
      // 才能从 session.requestContext() 拿到——抢跑会让 authored 档的 verbalize 永远 unavailable
      // （这个真 bug，见开发记录）。turn/end 先跑过就 scheduled 去重，
      // session/event 整条不来时这里仍是看门狗。
      offStopping = ctx.on('agent/turn-stopping', (payload) => {
        const id = payload?.agent?.id ? String(payload.agent.id) : '';
        const state = id ? turnState.get(id) : undefined;
        if (!state) return;
        note('turn-stopping', `session=${id} spoke=${state.spoke} textLen=${(state.text || '').length} model=${state.model || '-'}`);
        const timer = setTimeout(() => {
          stoppingTimers.delete(timer);
          if (disposed) return;
          try {
            scheduleSpeech(id, state, 'turn-stopping');
          } catch (error) {
            note('turn-stopping:error', String((error && error.message) || error));
          }
        }, 350);
        stoppingTimers.add(timer);
        if (typeof timer?.unref === 'function') timer.unref();
      });
      problems.push('events ok: agent/turn-stopping');
      // 第三路：把同一个 handler 挂到每个 agent 的 scope 上（scoped 派发对本会话必然可达）
      offCreated = ctx.on('agent/created', (payload) => {
        try {
          const agent = payload?.agent;
          const id = agent?.id ? String(agent.id) : '';
          if (!id || !agent?.ctx) return;
          const offSession = agent.ctx.on('session/event', (session, event) => onSessionEvent(session, event, 'agent'));
          const dispose = () => {
            try { offSession(); } catch { /* ignore */ }
          };
          agentDisposers.set(id, dispose);
          note('agent/created', `session=${id}`);
        } catch (error) {
          note('agent/created:error', String((error && error.message) || error));
        }
      });
      offDisposed = ctx.on('agent/disposed', (payload) => {
        const id = payload?.agent?.id ? String(payload.agent.id) : '';
        const dispose = id ? agentDisposers.get(id) : undefined;
        if (dispose) {
          try { dispose(); } catch { /* ignore */ }
          agentDisposers.delete(id);
        }
      });
      problems.push('events ok: agent/created');
      } catch (error) {
        runtime.tts.lastError = `注册失败: ${(error && error.message) || error}`;
        ctx.logger?.warn?.(`${TAG} ${runtime.tts.lastError}`);
      }

      // 出厂音色自举——配置里定过预设（新装默认 girl）就在后台确保它在声音库里，
      // 并把当前音色指过去。失败只记日志，不阻塞插件启动。
      if (cfg.voicePreset && PRESET_VOICES[cfg.voicePreset]) {
        void (async () => {
          try {
            const got = await ensurePresetVoice(cfg.voicePreset);
            // 只有「当前音色还空着」或「已经是这个预设」时才接管；用户手选过别的嗓子就不动它。
            if (!cfg.voice || cfg.voice === got.voice) {
              if (cfg.voice !== got.voice) {
                cfg.voice = got.voice;
                await persist();
              }
            } else {
              note('preset:keep', `voice=${cfg.voice} 优先于预设 ${got.preset}`);
            }
            note('preset:boot', `preset=${got.preset} imported=${got.imported} voice=${cfg.voice}`);
          } catch (error) {
            note('preset:boot-error', String((error && error.message) || error));
          }
        })();
      }

      return () => {
        // 1.3.17：补齐卸载清理——立 disposed 标志、清定时器、释放全部工具/agent 监听并停掉 KWS 子进程
        disposed = true;
        for (const timer of stoppingTimers) clearTimeout(timer);
        stoppingTimers.clear();
        if (historyTimer) {
          clearTimeout(historyTimer);
          historyTimer = null;
          void saveHistory();
        }
        offTool?.();
        offProbe?.();
        offInstall?.();
        offInstallStatus?.();
        offTest?.();
        offPreset?.();
        offSaveVoice?.();
        offState?.();
        offCard?.();
        offDiag?.();
        offGenerate?.();
        offSetupStatus?.();
        offWakeSetup?.();
        offConvert?.();
        offRoute?.();
        offSection?.();
        offEvents?.();
        offStopping?.();
        offCreated?.();
        offDisposed?.();
        for (const dispose of agentDisposers.values()) {
          try { dispose(); } catch { /* ignore */ }
        }
        agentDisposers.clear();
        try { wakeSpotter.stop(); } catch { /* ignore */ }
        for (const dispose of extras) dispose?.();
      };
    });
}
