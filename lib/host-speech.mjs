/**
 * lib/host-speech.mjs — 纯文本 / 角色扮演切段、气口、档位与口语化改编层
 *
 * 从 host.mjs 拆出（1.3.22 / 第 4A 批）：零反向依赖，只依赖 lib/tts.mjs 纯函数。
 */
import { cleanForSpeech, capText, mergeSegmentsDown } from './tts.mjs';

export const STRENGTHS = {
  weak: {
    label: '弱',
    maxChars: 60,
    targetChars: 40,
    maxTokens: 192,
    target: '20~40 字',
    cap: 140,
    hint: '只念一句结论或一句进度，不展开、不补原因。',
  },
  medium: {
    label: '中',
    maxChars: 120,
    targetChars: 80,
    maxTokens: 384,
    target: '40~120 字',
    cap: 320,
    hint: '先给结论或决定，再补一句下一步或原因。',
  },
  strong: {
    label: '强',
    maxChars: 240,
    targetChars: 180,
    maxTokens: 768,
    target: '120~240 字',
    cap: 700,
    hint: '先给结论，再给 2~3 个要点（为什么 / 做了什么 / 还差什么），最后一句下一步；可以两三句，但保持口语，不要念列表符号。',
  },
};

/**
 * 角色扮演模式的固定预算：不看强度档。
 * 角色对话要的是"像人、有情绪、能说完整几句"，所以预算和长度都放宽（实测 768 已饱和，1536 是余量）。
 */
/**
 * 角色扮演 + **AI 即兴**下强度重新生效，但只调"旁白能省多少"，
 * 不碰"角色台词是否完整"这条硬约束（只有弱档允许精简台词）。三档都**不限段数**。
 *  - 强：正文剧情全部演完，台词一字不差，旁白也照念（= 以前的行为）
 *  - 中：台词一字不差，旁白可精简（去重复、去纯动作描写）
 *  - 弱：旁白与台词都可精简，但关键意思 / 情绪 / 态度要留住
 */
export const ROLEPLAY_STRENGTHS = {
  // 强度在这一档**真的管长度**——给出目标段数与目标字数，产出不够就在宿主侧按句补切（确定性，不改写内容）。
  // **这一版只规范、不压缩**——
  //   · 超上限先不干预（多了就多了，先看实际听感），`maxChars` 只作标准表里的数字，`limit` 只回给模型看；
  //   · **弱档不再有扩写门槛**（不给 `expandBelow`），说短了也不改写；
  //   · 段数上限由宿主**确定性合并**执行（`maxSegments`：弱 1 / 中 3 / 强不限），合并只改"谁单独成段"，不丢一个字；
  //   · **中、强不设字数上限**（`maxChars: 0` = 显式声明无上限，不是漏项）。
  strong: { target: '完整演绎，至少两段，篇幅更长', hint: '把正文里的剧情、对话、旁白按顺序全部说完，一句都不省略；再多说一点情绪与下一步，别压成一句', keepLines: true, trimNarration: false, minSegments: 2, maxSegments: 0, minChars: 640, targetChars: 700, maxChars: 0, expandBelow: 420 },
  medium: { target: '完整演绎，一到三段，正常篇幅', hint: '角色台词一句都不能少、不能改写；旁白可以精简', keepLines: true, trimNarration: true, minSegments: 1, maxSegments: 3, minChars: 320, targetChars: 420, maxChars: 0, expandBelow: 252 },
  weak: { target: '一句结论 + 半句补充，明显更短', hint: '旁白和台词都可以精简，但关键意思、情绪、态度要留住', keepLines: false, trimNarration: true, minSegments: 1, maxSegments: 1, minChars: 80, targetChars: 120, maxChars: 160 },
};

export const ROLEPLAY_BUDGET = {
  maxTokens: 2048, // 现在正常路径**不传** maxTokens（交给 provider 默认），这个值只在需要兜底时用
  target: '完整复述正文，每段 40~240 字，段数不限',
  hint: '把这一轮该说的完整说出来：剧情、对话、结论都别省；状态栏、进度、好感度、表格、代码、路径这类只给眼睛看的东西不念。',
  cap: 12000,
  maxChars: 300,
};

/**
 * （P0）：角色卡 / 设定里的酒馆变量（`{{user}}`、`{{char}}`）**不能**原样进入
 * DSH 的系统提示词。宿主把 `{{名字}}` 当提示词变量做**严格插值**：没注册就直接抛
 * `unknown prompt variable "{{user}}" in section "voice-breeze"; registered variables: provider, model`，
 * 而且是在装配阶段抛的——插件自己的 try/catch 拦不到，整轮模型调用 step 一个都没跑就"本轮运行失败"。
 * 网上随手下的 chara_card_v2 几乎都带这两个占位符，所以这里是硬坑。
 *
 * 两道防线：
 *  ① 段声明 `interpolate: false`（见 systemPrompt.section 的注册处）——宿主不再扫这段文本；
 *  ② 这里把占位符换成中文实词，剩下的 `{{…}}` 一律拆开，避免以后有人改回插值又炸。
 * @param {string} text 原始设定文本
 * @param {{userName?: string, charName?: string}} names 替换用的名字
 * @returns {string} 可以安全进系统提示词的文本
 */
export function resolveCardLiterals(text, names = {}) {
  const source = String(text == null ? '' : text);
  if (!source.includes('{{')) return source;
  const userName = String(names.userName || '').trim() || '用户';
  const charName = String(names.charName || '').trim() || '角色';
  return source
    .replace(/\{\{\s*char\s*\}\}/gi, charName)
    .replace(/\{\{\s*user\s*\}\}/gi, userName)
    // 其余变量（{{time}} / {{random}} / 自定义人格名……）没有语义可换，拆成 { {…} } 当普通文字
    .replace(/\{\{/g, '{ {')
    .replace(/\}\}/g, '} }');
}

/**
 *  气口标记：正文里写 `[停顿3秒]` / `[停顿1.5秒]` / `[停顿800ms]`，
 * 宿主把它切成一条**没有音频的账目**（pauseMs），客户端按毫秒静音等待。
 * 只对用户明确要求"旁白改气口"时才需要模型写它；默认念旁白。
 */
const PAUSE_RE = /[\[【]\s*停顿\s*(\d+(?:\.\d+)?)\s*(秒|s|ms|毫秒)?\s*[\]】]/gi;
export const PAUSE_MAX_MS = 30000;

export function splitPause(text) {
  const src = String(text || '');
  const parts = [];
  let last = 0;
  PAUSE_RE.lastIndex = 0;
  let match;
  while ((match = PAUSE_RE.exec(src)) !== null) {
    if (match.index > last) parts.push({ type: 'text', text: src.slice(last, match.index) });
    const value = Number(match[1]);
    const unit = String(match[2] || '秒').toLowerCase();
    const ms = unit === 'ms' || unit === '毫秒' ? value : value * 1000;
    parts.push({ type: 'pause', ms: Math.max(200, Math.min(PAUSE_MAX_MS, Math.round(ms))) });
    last = match.index + match[0].length;
  }
  if (last < src.length) parts.push({ type: 'text', text: src.slice(last) });
  return parts.filter((part) => (part.type === 'text' ? part.text.trim() : true));
}

export function verifyAdaptedLines(body, segments) {
  try {
    const names = readCast().map((item) => item.name).filter((name) => name && name !== '旁白');
    if (!names.length) return; // 没有音色表就认不出"谁在说话"，跳过
    const squash = (text) => String(text || '').replace(/[\s，。！？；：、,.!?;:"'“”‘’「」『』（）()…—\-]/g, '');
    const flat = squash(segments.map((seg) => String(seg?.text || '')).join('\n'));
    const missed = [];
    let total = 0;
    for (const raw of String(body || '').split(/\n+/)) {
      const match = raw.trim().match(/^([^\s：:]{1,20}?)((?:[（(][^）)]*[）)])*)\s*[：:]\s*(.+)$/);
      if (!match) continue;
      const name = match[1].trim().replace(/[（(].*$/, '').trim();
      if (!name || name === '旁白' || !names.includes(name)) continue;
      const line = squash(match[3]);
      if (line.length < 4) continue;
      total += 1;
      if (!flat.includes(line)) missed.push(`${name}:${String(match[3]).trim().slice(0, 20)}`);
    }
    if (missed.length) {
      note('adapted:line-missed', `n=${missed.length}/${total} sample=${JSON.stringify(missed.slice(0, 3))}`);
    }
  } catch { /* 校验失败不影响播报 */ }
}


export /** 从消息里抠出纯文字（content 数组 / blocks / text 三种形态都兼容）。 */
function blockText(message) {
  const content = message?.content ?? message?.blocks;
  if (Array.isArray(content)) {
    return content.filter((block) => block?.type === 'text').map((block) => block.text || '').join('\n');
  }
  return String(message?.text ?? '');
}

/**
 * 照本念（script）：不调模型，纯正则把正文切成"段"。
 *
 * 规则 A：**只有带标记的行才念**——`旁白：…`、`角色名：…`、`角色名（情绪）：…`
 *         标记名必须是 cast 里登记的名字或"旁白"；
 *         状态栏 / 进度 / 好感度 这类不带标记或以未知名字开头的内容，一律不念。
 * 同 speaker 连续行合并；单段超过 240 字只在句末再切；段数不限。
 */
export function splitScript(text, cast) {
  const names = [...new Set(['旁白', ...cast.map((item) => item.name)])]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length); // 最长优先，"高坂爱莉（心声）" 先于 "高坂爱莉"
  const segments = [];
  const skippedSamples = [];
  let skipped = 0;
  let lenientHits = 0;
  // **宽松模式**。全文念只认标记行，模型一旦裸写叙述，旁白就整段消失。
  // 这里把「明显是正文句子、又不像状态栏/表格/选项」的未标记行按旁白念——默认开（`lenientScript`）。
  const lenient = cfg.lenientScript !== false;
  const proseLike = (line) => {
    if (!lenient) return false;
    if (line.length < 6) return false;
    if (/^[|#>`*+\-]/.test(line)) return false;              // 表格 / 标题 / 引用 / 列表
    if (/^[0-9]+\s*[.)、]/.test(line)) return false;           // 编号行（含每回合那 4 个选项）
    if (/^(状态|当前|进度|好感|时间|地点|轮次|HP|MP)[：:]/i.test(line)) return false;
    return /[。！？…」]/.test(line) || line.length >= 12;       // 像句子才收
  };
  const add = (speakerName, tone, body) => {
    const text = String(body || '').trim();
    if (!text) return;
    const last = segments[segments.length - 1];
    if (last && last.speaker === speakerName) {
      // 合并时把每一行的语气都留着（以前只留最后一行，前面写的语气全丢）
      last.text = `${last.text}\n${text}`.trim();
      if (tone && !last.tones.includes(tone)) last.tones.push(tone);
      last.tone = last.tones.join('；');
    } else {
      segments.push({ speaker: speakerName, tone, tones: tone ? [tone] : [], text });
    }
  };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // ① 先按冒号切：冒号前的内容整体取出，**不限长度**（以前限 14 字，带语气括号的行全被丢掉）
    const match = line.match(/^([^：:\n]{1,80}?)\s*[：:]\s*([\s\S]*)$/);
    if (!match) {
      if (proseLike(line)) {
        lenientHits += 1;
        add('旁白', '', line);
        continue;
      }
      skipped += 1;
      if (skippedSamples.length < 3) skippedSamples.push(line.slice(0, 40));
      continue;
    }
    const head = match[1].trim();
    const body = match[2];
    // ② 用"能对上的最长 cast 名字"当 speaker，剩下的括号内容全是这一段/这一行的语气
    const speakerName = names.find((name) => head === name || head.startsWith(name));
    if (!speakerName) {
      // 有冒号但对不上 cast：宽松模式下整行当旁白（"雨还在下：屋檐在滴水" 这种），否则记跳过
      if (proseLike(line)) {
        lenientHits += 1;
        add('旁白', '', line);
        continue;
      }
      skipped += 1;
      if (skippedSamples.length < 3) skippedSamples.push(line.slice(0, 40));
      continue;
    }
    let rest = head.slice(speakerName.length).trim();
    const tones = [];
    for (;;) {
      const paren = rest.match(/^[（(]([^）)]*)[）)]\s*/);
      if (!paren) break;
      if (paren[1].trim()) tones.push(paren[1].trim());
      rest = rest.slice(paren[0].length);
    }
    add(speakerName, tones.join('；'), body);
  }
  if (lenientHits) note('script:lenient', `作为旁白念的未标记行=${lenientHits}`);
  if (skipped) {
    note('script:skipped', `n=${skipped} sample=${JSON.stringify(skippedSamples)}`);
  }
  const out = [];
  for (const segment of segments) {
    if (segment.text.length <= 240) { out.push(segment); continue; }
    let buffer = '';
    for (const piece of segment.text.split(/(?<=[。！？；!?;])/)) {
      if ((buffer + piece).length > 240 && buffer) {
        out.push({ ...segment, text: buffer.trim() });
        buffer = piece;
      } else {
        buffer += piece;
      }
    }
    if (buffer.trim()) out.push({ ...segment, text: buffer.trim() });
  }
  return out.filter((segment) => segment.text.trim()).map((segment) => ({
    speaker: segment.speaker,
    voice: '',
    instructions: segment.tone || '',
    text: segment.text,
  }));
}

/**
 * 全文模式专用的「剥说话人标记」：**只认真名字**（「旁白」或 cast 里的条目），
 * 别像 `cleanForSpeech()` 那样"≤14 字加冒号就当人名"——那样会把
 * 「声音侧有一件事必须先知道：…」这类正常句子连前半截一起吞掉。
 */
export const CODE_CUE = '整段代码在正文中。';
export const TABLE_CUE = '详细表格在正文中。';

export function stripCastMarker(line, castOrFn = []) {
  // 名字段**不能吃掉括号**：`角色乙（心声）：` 要让名字落成「角色乙」、括号落进第二组，
  // 否则名字会变成「角色乙（心声）」而对不上 cast（自检抓到的第一版 bug）
  const m = /^\s*([^\s：:（(]{1,14})([（(][^）)]{1,12}[）)])?\s*[：:]\s*/.exec(line);
  if (!m) return line;
  const name = m[1];
  const full = name + (m[2] || '');
  const rest = line.slice(m[0].length);
  if (name === '旁白' || full === '旁白') return rest;
  const cast = typeof castOrFn === 'function' ? (castOrFn() || []) : (Array.isArray(castOrFn) ? castOrFn : []);
  if (cast.some((item) => item && (item.name === full || item.name === name))) return rest;
  return line;
}

/**
 * 「全文」模式的分段器（修订）：把正文切成能直接念的段，**一字不改、不调模型**。
 *  - 代码块（``` 围栏）→ 换成一句「整段代码在正文中。」，内容不念；
 *  - 表格（连续以 `|` 开头的行）→ 换成一句「详细表格在正文中。」，内容不念；
 *  - 行首「旁白：」「角色乙（心声）：」→ 只剥**真名字**（见 stripCastMarker），不动普通冒号句；
 *  - 每行按 。！？；!?; 断句，再按 cap（默认 240 字）合并成段；单句超长才在逗号/空格处切；
 *  - **段数不限**、绝不因为"太长"丢内容。
 */
/**
 * 强度承诺的**段数下限**（角色扮演 + AI 即兴，强档 = 至少两段）。
 * 产出比要求的少、内容又够切，就按句末标点把这段话拆开念——**不改写、不增删一个字**，
 * 只是把同一段拆成两段（听感上多一个气口、更接近"长语音"）。拆不动就原样返回。
 */
export function enforceMinSegments(segments, want, cap) {
  const list = (Array.isArray(segments) ? segments : []).filter((seg) => seg && String(seg.text || '').trim());
  if (!Number.isFinite(want) || want <= 1 || !list.length || list.length >= want) return segments;
  const limit = Math.max(80, Number(cap) || 300);
  const text = list.map((seg) => String(seg.text || '').trim()).join('');
  if (text.length < want * 60) return segments; // 内容太短，硬拆只会碎成口头禅
  // 先按句末标点切；没有标点就按逗号/空格/硬位置切
  const sentences = text.split(/(?<=[。！？；!?;])/).map((s) => s.trim()).filter(Boolean);
  if (!sentences.length) return segments;
  const pieces = [];
  let buf = '';
  const flush = () => { if (buf.trim()) { pieces.push(buf.trim()); buf = ''; } };
  for (const sentence of sentences) {
    if (buf && buf.length + sentence.length > limit) flush();
    buf += sentence;
    if (buf.length >= limit) flush();
  }
  flush();
  if (pieces.length < want) {
    // 句子太少（比如整段只有一句）：在目标段数上均分硬切，仍然不改字
    const target = Math.min(want, Math.max(1, Math.ceil(text.length / limit)));
    const size = Math.ceil(text.length / target);
    pieces.length = 0;
    for (let i = 0; i < text.length; i += size) pieces.push(text.slice(i, i + size));
  }
  if (pieces.length < want) return segments;
  const head = list[0];
  return pieces.map((piece, index) => ({
    ...head,
    // 除首段外不继承 speaker，避免把后半句硬派给某个角色
    speaker: index === 0 ? (head.speaker || '') : '',
    text: piece,
  }));
}

export function splitPlainText(raw, cap, opts = {}) {
  const limit = Math.max(40, Number(cap) || 240);
  const codeCue = opts.codeCue || CODE_CUE;
  const tableCue = opts.tableCue || TABLE_CUE;
  const castSource = opts.readCast || opts.cast || [];
  const lines = [];
  let inFence = false;
  let inTable = false;
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      if (!inFence) lines.push(codeCue);   // 只有开场那次补一句提示
      inFence = !inFence;
      inTable = false;
      continue;
    }
    if (inFence) continue;
    if (/^\s*\|/.test(line)) {
      if (!inTable) lines.push(tableCue);  // 一张表只提示一次
      inTable = true;
      continue;
    }
    inTable = false;
    if (!line.trim()) continue;
    const cleaned = cleanForSpeech(stripCastMarker(line, castSource), { stripMarkers: false });
    // 小节标题（`## 结论` 被剥成「结论」）这类行没有句末标点，
    // 直接拼下一行会粘成「结论改好了」——补一个句号，保证每行能独立成句
    if (cleaned) lines.push(/[。！？；…!?;，、：:）)】」"”’]$/.test(cleaned) ? cleaned : `${cleaned}。`);
  }
  const sentences = [];
  for (const line of lines) {
    for (const piece of line.split(/(?<=[。！？；!?;])/)) {
      const seg = piece.trim();
      if (!seg) continue;
      if (seg.length <= limit) { sentences.push(seg); continue; }
      let rest = seg;
      while (rest.length > limit) {
        const head = rest.slice(0, limit);
        const cut = Math.max(
          head.lastIndexOf('，'), head.lastIndexOf('、'), head.lastIndexOf('：'), head.lastIndexOf(' '),
        );
        const at = cut > limit * 0.5 ? cut + 1 : limit;      // 找不到好位置就硬切，保证不丢内容
        sentences.push(rest.slice(0, at).trim());
        rest = rest.slice(at).trim();
      }
      if (rest) sentences.push(rest);
    }
  }
  const out = [];
  let buf = '';
  for (const seg of sentences) {
    if (!buf) { buf = seg; continue; }
    if (buf.length + seg.length <= limit) { buf += seg; continue; }
    out.push(buf);
    buf = seg;
  }
  if (buf) out.push(buf);
  return out;
}

/** 工厂：把依赖 cfg / tts / 角色卡 / llm 的档位与口语化改编函数装配出来。 */
export function createSpeechHelpers(deps) {
  const {
    cfg,
    ctx,
    getTts,
    personaBlock,
    readPersona,
    characterCards,
    readCast,
    engineHints,
    enginePlaybookLines,
    note,
  } = deps;

  /** 当前强度档（未知值一律回落到中档）。 */
  function strengthPreset() {
    return STRENGTHS[cfg.strength] || STRENGTHS.medium;
  }

  /** 这一档实际能念多少字：档位目标与配置安全阀取较小值。角色扮演不受强度安全阀约束。 */
  function effectiveMaxChars() {
    if (cfg.fallback === 'roleplay') return ROLEPLAY_BUDGET.maxChars;
    if (cfg.fallback === 'full' || cfg.fallback === 'auto') {
      const guard = Number(cfg.maxChars);
      return Number.isFinite(guard) && guard > 0 ? guard : 240;
    }
    const preset = strengthPreset();
    const guard = Number(cfg.maxChars);
    if (!Number.isFinite(guard) || guard <= 0) return preset.maxChars;
    return Math.min(preset.maxChars, guard);
  }

  /** 1.3.19：当前模式的字数/段数引导表（供 speak 与 tts_state 回传给模型，覆盖 authored 与 roleplay）。 */
  function activeLengthPlan() {
    if (cfg.fallback === 'roleplay') {
      const preset = ROLEPLAY_STRENGTHS[cfg.strength] || ROLEPLAY_STRENGTHS.medium;
      return {
        strength: cfg.strength,
        target: Number(preset.targetChars) || undefined,
        limit: Number(preset.maxChars) || undefined,
        minSegments: Number(preset.minSegments) || 1,
        maxSegments: Number(preset.maxSegments) || 0,
      };
    }
    if (cfg.fallback === 'authored') {
      const preset = strengthPreset();
      return {
        strength: cfg.strength,
        target: Number(preset.targetChars) || undefined,
        limit: Number(preset.maxChars) || undefined,
        minSegments: 1,
        maxSegments: 0,
      };
    }
    return null;
  }

  /** 1.3.19：单段送进 TTS 引擎的安全字数上限（用于拆段不断话，不按强度档腰斩）。 */
  function segmentSafetyMaxChars() {
    const guard = Number(cfg.maxChars);
    const localSafe = Number.isFinite(guard) && guard > 0 ? guard : 240;
    const live = getTts();
    if (live && live.engine && live.engine.kind !== 'breeze') {
      const cap = Number(live.caps?.maxChars);
      return Number.isFinite(cap) && cap > 0 ? cap : Math.max(localSafe, 2000);
    }
    return cfg.fallback === 'roleplay' ? Math.max(localSafe, ROLEPLAY_BUDGET.maxChars) : localSafe;
  }

  function verbalBudget(state) {
    // 角色扮演（AI 即兴）：现在强度重新生效，但只作用于"旁白能省多少 / 台词能否精简"（见 ROLEPLAY_STRENGTHS）
    if (cfg.fallback === 'roleplay') {
      // 预算按正文长度自适应：长正文 2048 会被 reasoning 吃光（实测 reasoningDeltas=842）
      const replyLen = String(state.text || '').length;
      const adaptive = Math.min(8192, Math.max(ROLEPLAY_BUDGET.maxTokens, 1024 + Math.ceil(replyLen / 1.5)));
      const plan = ROLEPLAY_STRENGTHS[cfg.strength] || ROLEPLAY_STRENGTHS.medium;
      return {
        maxTokens: adaptive,
        target: plan.target,
        cap: ROLEPLAY_BUDGET.cap,
        hint: plan.hint,
        strength: cfg.strength,
        keepLines: plan.keepLines,
        trimNarration: plan.trimNarration,
      };
    }
    const preset = strengthPreset();
    return { maxTokens: preset.maxTokens, target: preset.target, cap: preset.cap, hint: preset.hint, strength: cfg.strength };
  }

  /**
   * authored 模式的第 ① 级：让模型把这一轮压成一句口语。
   * 输入是「用户这轮说的 + 我的答复」，不是只有答复（只看答复容易压成提纲）。
   * 失败/超时/空串返回 ''，由上层降级。
   */
  /**
   * authored / roleplay 的第 ① 级：让模型产出「一带情绪的段」（1~3 段）。
   * 短内容 1 段，长内容 2 段（P8 的"两句"），角色扮演最多 3 段（P10.5 的情绪弧线）。
   * 任何解析失败都退回 1 段纯文本，绝不因为格式问题没声音。
   */
  async function verbalize(state, options) {
    const opts = options || {};
    const summary = opts.summary === true; // 角色扮演"兜底总结"模式（按强度，不演剧情）
    const retry = opts.retry === true; // 第一次没产出时再来一次：输入更短、更明确
    const empty = { segments: [], budget: null };
    const llm = ctx.get('llm');
    if (!llm || !state.provider || !state.model) {
      note('verbalize:unavailable', `llm=${Boolean(llm)} provider=${state.provider || '-'} model=${state.model || '-'}`);
      return empty;
    }
    // q4：用户明确要求念全文时，不按强度档压缩，分段念完全部正文
    const fullRead = cfg.fallback !== 'roleplay' && wantsFullRead(state.userText);
    const slice = summary ? (retry ? 900 : 2400) : (cfg.fallback === 'roleplay' ? 6000 : fullRead ? FULL_READ_MAX_INPUT : 3000);
    const reply = String(state.text || '').slice(0, slice);
    if (!reply.trim()) return empty;
    const budget = summary
      ? { ...strengthPreset(), strength: cfg.strength }
      : (fullRead ? FULL_READ_BUDGET : verbalBudget(state));
    const persona = cfg.fallback === 'roleplay' ? personaBlock() : '';
    const cast = cfg.fallback === 'roleplay' ? readCast() : [];
    /*
     * 2026-11-18：**"兜底 / 即兴"这条路上也得执行段数上限**。
     *
     * 原来写的是 `cfg.fallback === 'roleplay' ? (persona ? Number.POSITIVE_INFINITY : 1) : …` ——
     * 那是  时代的老裁决（"角色扮演只要有角色卡就让模型自行分段"），
     * 而 Q21/Q25（/）早已把它改成"**强度决定段数与篇幅**"：弱 1 段 / 中 ≤3 段 / 强不限。
     * 代码没跟上，于是"角色扮演 + 弱强度"能播出整整九段。
     * 现在：**提示词按档位要段数**，事后再在 `decideLines()` 里按同一档位**合并兜底**
     * （合并语义见 `lib/tts.mjs` 的 `mergeSegmentsDown()` —— 两条路共用一个实现）。
     */
    const roleplan = cfg.fallback === 'roleplay' ? (ROLEPLAY_STRENGTHS[cfg.strength] || ROLEPLAY_STRENGTHS.medium) : null;
    const maxSegments = summary
      ? segmentPlan(state).count
      : (cfg.fallback === 'roleplay'
        ? (Number(roleplan?.maxSegments) > 0 ? Number(roleplan.maxSegments) : Number.POSITIVE_INFINITY)
        : (fullRead ? FULL_READ_MAX_SEGMENTS : segmentPlan(state).count));
    // 多音色只看界面开关。关掉时哪怕 cast.json 还有内容，也不许按角色分嗓子
    const multiVoice = Boolean(cfg.multiVoice) && cast.length > 0;
    const jsonRule = maxSegments > 1
      ? [
        '输出形式：**只输出 JSON**，不要代码块、不要解释，形如',
        multiVoice
          ? '{"segments":[{"speaker":"角色甲","voice":"你的音色id","tone":"这一段怎么说（情绪/语速）","text":"这一段要说的话"}]}'
          : '{"segments":[{"text":"第一段要说的话","tone":"这一段怎么说（情绪/语速，可留空）"},{"text":"第二段","tone":""}]}',
        multiVoice
          ? '每段都必须带 `speaker`（谁在说）与 `voice`（用哪个嗓音，只能取下面"角色音色表"里的 voice）；旁白、心声、回忆也各自成段并指定 speaker。'
          : '',
        Number.isFinite(maxSegments)
          ? (fullRead
            ? `最多 ${maxSegments} 段；每段 100~240 字，**按原文顺序把所有内容盖完**，段与段之间要能听出承接关系。`
            : `最多 ${maxSegments} 段；每段 40~120 字，段与段之间要能听出承接关系。`)
          : '段数不限：凡是要换说话人、换情绪、换场景、换节奏就另起一段，每段 40~240 字；不要为凑段而把一句话拆碎。',
      ].filter(Boolean)
      : ['只输出这段话本身，不要引号、不要解释、不要 JSON。'];
    const castLines = multiVoice
      ? ['角色音色表（语音演出必须严格使用这里的 voice）：',
        ...cast.map((item) => `- ${item.name} → voice=\"${item.voice}\"${item.tone ? `（${item.tone}）` : ''}`)].join('\n')
      : '';
    const system = (summary && cfg.fallback === 'roleplay')
      ? [
        '你在为用户做语音汇报，用的是当前角色扮演里的身份与口吻。',
        persona ? `角色设定：\n${persona}` : '还没有角色卡：就用普通口吻说清楚这一轮发生了什么。',
        castLines,
        multiVoice
          ? '音色表里有多个角色时，可以挑 2~3 个轮番把这一轮说清楚（像伙伴抢着汇报），旁白默认不参与；只有一个角色就一个人说完。'
          : '',
        `参考长度：${budget.target}；${budget.hint}`,
        '只讲这一轮：用户说了什么、你做了什么、结论是什么、接下来做什么。**不要重演剧情，也不要逐字复述正文**。',
        '状态栏、进度、好感度、代码、路径、表格一律不念。',
        ...jsonRule,
      ].filter(Boolean).join('\n')
      : cfg.fallback === 'roleplay'
      ? [
        '你在为用户做语音演出：用户只听到声音，看不到文字。',
        '**默认把这一轮的正文完整演出来**：剧情、对话、结论都不许省；状态栏、当前进度、好感度、表格、代码、路径这类只给眼睛看的东西不念。',
        budget.keepLines
          ? '**角色说的话一字不差**：正文里 `角色名：…` 后面的台词必须原样搬过来，不改写、不合并、不跳句；允许调整的只有旁白。'
          : '**角色说的话可以精简**：可以缩短句子、去掉口头重复，但关键意思、情绪、态度和转折必须留住，不许把一段话压成没有情绪的概述。',
        budget.trimNarration
          ? (budget.keepLines
            ? '旁白可以精简：去掉重复，把"她低下头"这类看不见的动作丢掉或换成能听见的声音；顺序不能乱，也不能因为省旁白把台词之间的因果丢掉。'
            : '旁白大幅精简：只留推动情节的那几句，其余压成一句过渡。')
          : '旁白也照念，不要省略（可以轻微口语化）。',
        '**段数不限（三档都一样）**：换说话人、换情绪、换场景就另起一段；不要为凑段把一句话拆碎。',
        persona ? `角色设定：\n${persona}` : '还没有角色卡：先说一句「现在是一个空白场景，开始前我有几个问题想先问你~」，再用一句话问角色信息（名字、性格、说话习惯或口癖、和用户的关系），不要自己编。',
        castLines,
        multiVoice
          ? '剧情里出现几个人就分几段：谁说话就标谁；旁白、环境音、心理活动也单独成段，旁白用音色表里指定的那个嗓音。'
          : '',
        multiVoice
          ? '如果这一轮不是剧情、而是问答或任务汇报，就改用「多角色陪伴」：挑 2~3 个角色轮番或抢着把结论说出来（一个刚说完，另一个像抢话一样补一句），语气按角色卡的性格来；**旁白默认不参与这种汇报**，除非用户要求，或场景里只有旁白 + 一个角色。'
          : '',
        `参考长度：${budget.target}；${budget.hint}`,
        '可以用语气词、省略号（……）表示停顿、破折号（——）表示话被打断。',
        '如果情绪有大转折，就拆成多段、每段在 tone 里写这一刻的情绪（例：平静叙述 / 声音发颤 / 强撑着收住）。',
        '需要时可以用声音标签让语气更真实，例如 [叹气]、(小声)、(哽咽)、(吸鼻子)；一次最多一个，只在情绪真的需要时才用，不要每句都加。',
        '不要写旁白式的动作描写（如"她低下头"），不要引号；代码、路径、表格一律不念。',
        '用户要求静场时，可以单独输出一段 `text` 为 `[停顿3秒]` 的段（会变成纯粹的静音气口）。',
        ...jsonRule,
      ].filter(Boolean).join('\n')
      : [
        fullRead
          ? '你是这台电脑的语音播报员。用户这轮**明确要求把完整正文念出来**：按原文顺序分段念完全部内容，让只听的人也能完整拿到信息。'
          : '你是这台电脑的语音播报员：把一轮对话压成一段能被听懂的播报。',
        `目标长度：${budget.target}；${budget.hint}`,
        fullRead
          ? '不许省略、不许总结、不许挑重点；**连过渡句、连接词（「顺带一提」「另外」「不过」这类）也照原样念出来**，不要跳句。\n唯一要跳过的是代码块、表格、命令、路径、报错堆栈——它们换一句「这段代码在正文里」「这里是一段命令，细节看正文」带过即可。'
          : '若用户这轮要求「念完正文／念全文／全念出来／把正文读完」，就改为分段念完全部正文（代码块换成「这段代码在正文里」），不省略、不总结。',
        '分段建议：结论、要点、下一步各自成段更耐听，段间会留气口；弱档只念一段，中档长汇报可分两段，强档可分三段。',
        '口语化，像跟熟人说话；不念代码、路径、文件名、表格、报错堆栈、链接。',
        // 只念「我的答复」：输入里还有「用户这轮说的是…」，模型以前会把那句也念出来
        '**只念「我的答复」这一段里的内容。** 用户说的话、以及「用户这轮说的是」「目标长度」这类说明行都不要念。',
        fullRead ? '' : '不复述整段，不寒暄，不写「好的」「没问题」这类开场。',
        ...jsonRule,
      ].filter(Boolean).join('\n');
    const userPart = retry ? '' : String(state.userText || '').slice(0, 600);
    const input = [
      userPart ? `用户这轮说的是：\n${userPart}` : '',
      `我的答复：\n${reply}`,
    ].filter(Boolean).join('\n\n');
    try {
      const isRoleplay = cfg.fallback === 'roleplay';
      // （P1）：**所有档位都不再传 maxTokens**。本机 deepseek-flash 的 reasoningEffort=max，
      // 推理块会把 192/384/768 的预算整个吃光（日志 reasoningDeltas=755/768、finish=max-tokens、textDeltas=0），
      // 结果 verbalize 返回空 → 退回首句。省略 maxTokens 交给 provider 默认（远大于推理消耗），
      // 我们只靠 cap 控制"消费多少"，不影响模型说完。
      const caps = await modelCaps(llm, state.provider, state.model);
      const budgetLabel = String(caps.maxTokens);
      const stream = llm.stream({
        provider: state.provider,
        model: state.model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: input }] }],
        temperature: 0.3,
        // 预算给模型允许的最大值，推理档固定 low。
        // 不传 maxTokens 虽然能跑通，但会把口子开太大；off 档会让提炼与语气变差。
        maxTokens: caps.maxTokens,
        ...(caps.effort ? { reasoningEffort: caps.effort } : {}),
        signal: AbortSignal.timeout(isRoleplay ? 120000 : fullRead ? 90000 : 60000),
      });
      let out = '';
      let textDeltas = 0;
      let reasoningDeltas = 0;
      let finish = '';
      let outTokens = 0;
      for await (const chunk of stream) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta') {
          textDeltas += 1;
          out += chunk.text || '';
        } else if (chunk.type === 'reasoning-delta') {
          reasoningDeltas += 1;
        } else if (chunk.type === 'usage') {
          outTokens = chunk.usage?.outputTokens ?? chunk.usage?.totalTokens ?? outTokens;
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !out) {
          out += chunk.block.text || '';
        } else if (chunk.type === 'finish') {
          finish = chunk.reason?.kind || '';
          break;
        }
        // 截断只对"纯文本一段"的档位生效。JSON 多段档一旦在中间 break，
        // 拿到的是半截 JSON，parseSegments 会判成残骸直接丢弃——那才是真正的"没声音"来源。
        if (maxSegments <= 1 && out.length > budget.cap) break;
        if (out.length > 40000) break;
      }
      const segments = parseSegments(out, maxSegments);
      if (!segments.length) {
        note('verbalize:empty', `finish=${finish || '?'} textDeltas=${textDeltas} reasoningDeltas=${reasoningDeltas} budget=${budgetLabel}`);
        return empty;
      }
      note('verbalize:ok', `strength=${budget.strength} budget=${budgetLabel} outTokens=${outTokens} finish=${finish || '?'} segments=${segments.length} ${JSON.stringify(segments.map((s) => s.text)).slice(0, 200)}`);
      return { segments, budget };
    } catch (error) {
      note('verbalize:error', String((error && error.message) || error));
      return empty;
    }
  }

  /**
   * 段数策略（现在按强度分档，裁决）：
   * 弱→只一段；中→长汇报可分两段；强→长汇报可分三段（结论 / 要点 / 下一步）。
   * 段间气口交给客户端，宿主只决定"最多允许几段"。
   */
  function segmentPlan(state) {
    const len = String(state.text || '').length;
    const big = Number(state.steps || 0) >= 4 || len >= 120;
    const strength = cfg.strength;
    if (strength === 'strong') return { count: big ? 3 : 2 };
    if (strength === 'medium') return { count: big ? 2 : 1 };
    return { count: 1 };
  }

  /**
   * 判断用户这一轮是否**明确要求**「把完整正文念出来」（q4 裁决）。
   * 只认显式说法，且先排除否定式（"不用念全文"）；判错也不要紧——最差就是多念一点。
   */
  function wantsFullRead(text) {
    const s = String(text || '');
    if (!s) return false;
    // 否定式先排除："不用念完""别念全文"
    if (/(不要|不用|别|无需|没必要|甭)\s*(去)?\s*(念|读|播报|听)?\s*(完整|全部|全文|整段|整篇|念完)/.test(s)) return false;
    return (
      /(念|读|播报|听)[^。！？\n]{0,10}(完整|全部|全文|整段|整篇|整个正文|到底)/.test(s) ||
      // "念完" / "读完" / "播报完" —— 用户最常这么说， 漏的就是这个
      /(念|读|播报)完/.test(s) ||
      // "把正文念完" / "将全文读一遍"
      /(把|将)[^。！？\n]{0,8}(正文|全文|全部|整段|这篇)[^。！？\n]{0,6}(念|读|播报|听)/.test(s) ||
      /全念|念全文|从头到尾(念|读|播报)|完整的?念/.test(s)
    );
  }

  /**
   * 查这个模型的能力，决定播报用多少预算、多少推理（，裁决）：
   * - `maxTokens` 取模型声明上限（`defaultMaxTokens`），查不到就 8192——"拉高许多"而不是不传；
   * - 推理档**固定 low**：max 会把预算烧在思考上（事故），off 又会让提炼和语气变差；
   *   模型没声明 low 时退到 minimal/medium，绝不主动选 off。
   */
  const capsCache = new Map();
  async function modelCaps(llm, provider, model) {
    const key = `${provider}/${model}`;
    if (capsCache.has(key)) return capsCache.get(key);
    // effort 默认留空：查不到声明就不传，避免退到不支持的档位被 provider 拒绝
    const caps = { maxTokens: 8192, effort: '' };
    try {
      const info = await llm.resolveModelInfo(provider, model);
      const declared = Number(info?.defaultMaxTokens);
      if (Number.isFinite(declared) && declared >= 512) caps.maxTokens = Math.min(declared, 16384);
      const efforts = Array.isArray(info?.reasoning?.efforts)
        ? info.reasoning.efforts.map((item) => String(item?.id || '')).filter(Boolean)
        : [];
      const byName = (want) => efforts.find((id) => id.toLowerCase() === want);
      const picked = byName('low') || byName('minimal') || byName('medium') || '';
      caps.effort = picked && !/^(off|none|disabled?)$/i.test(picked) ? picked : '';
    } catch (error) {
      caps.effort = '';
    }
    capsCache.set(key, caps);
    note('verbalize:caps', `${key} maxTokens=${caps.maxTokens} effort=${caps.effort || '-'}`);
    return caps;
  }

  /** 解析模型输出：优先 JSON 数组，失败则整段当一句。 */
  function parseSegments(raw, maxCount) {
    const text = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const tryJson = (source) => {
      try { return JSON.parse(source); } catch { return null; }
    };
    let parsed = tryJson(text);
    if (!parsed) {
      const start = Math.min(...[text.indexOf('['), text.indexOf('{')].filter((i) => i >= 0));
      const endBracket = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
      if (Number.isFinite(start) && endBracket > start) parsed = tryJson(text.slice(start, endBracket + 1));
    }
    let list = [];
    if (Array.isArray(parsed)) list = parsed;
    else if (parsed && Array.isArray(parsed.segments)) list = parsed.segments;
    const out = [];
    for (const item of list) {
      const line = typeof item === 'string' ? item : (item && (item.text || item.line));
      if (typeof line === 'string' && line.trim()) {
        out.push({
          text: line.trim().replace(/^["'“”「」]+|["'“”「」]+$/g, ''),
          tone: item && typeof item.tone === 'string' ? item.tone.trim() : '',
          voice: item && typeof item.voice === 'string' ? item.voice.trim() : '',
          speaker: item && typeof item.speaker === 'string' ? item.speaker.trim() : '',
        });
      }
      if (out.length >= maxCount) break;
    }
    if (out.length) return out;
    // JSON 残骸（被 max-tokens 截断）绝不能当正文念——那等于插件自己念代码
    if (/"(segments|speaker|voice|tone|text)"\s*:/.test(text) || /\\"/.test(text)) {
      note('verbalize:truncated', `len=${text.length}`);
      return [];
    }
    const plain = text.replace(/^\s*[[{]+|[\s\]}]+$/g, '').trim().replace(/^["'“”「」]+|["'“”「」]+$/g, '');
    return plain ? [{ text: plain, tone: '' }] : [];
  }

  /** 文本指纹：用来判断"这一段是不是已经念过了"。 */

  return {
    strengthPreset,
    effectiveMaxChars,
    activeLengthPlan,
    segmentSafetyMaxChars,
    verbalBudget,
    verbalize,
    segmentPlan,
    wantsFullRead,
    modelCaps,
    parseSegments,
    stripCastMarker: (line) => stripCastMarker(line, readCast),
    splitPlainText: (raw, cap) => splitPlainText(raw, cap, { readCast }),
  };
}
