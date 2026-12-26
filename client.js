/**
 * dsh-voice-lilt — Client half
 *
 * 一个常驻在输入框下方的小控件：
 *  - 显示/切换语音播报开关（Host 侧持久化）；
 *  - 每 500 ms 向 Host 增量拉取「新的要念的句子」，用 <audio> 依次播放；
 *  - ：另外在助手消息的动作行末尾挂一个声音图标，点一下重播**那一轮**（与 dock 的重播按钮共用播放器）；
 *  - 刷新页面不会重播历史（首轮只同步游标）；
 *  - 自动播放被拦时降级为「▶ 点击播放」；
 *  - 任何 HTTP 失败都把状态码显示在控件行里（不再静默失败）。
 */

window.__ModuleLoader__.load({
  id: 'dsh-voice-lilt',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    /**
     * 两个播放入口（dock 的「↻ 重播」与消息动作行的 🔊）共用同一套播放器。
     * dock 挂载时把 { stop, playItems } 注册进来；没有 dock 时按钮会提示不可用。
     */
    const bus = {
      handlers: null,
      playing: false,
      activeMessageId: '',
      subs: new Set(),
      attach(handlers) { this.handlers = handlers; },
      setState(next) {
        Object.assign(this, next);
        for (const fn of [...this.subs]) {
          try { fn(); } catch { /* 订阅者自己炸了不该影响播放 */ }
        }
      },
      sub(fn) { this.subs.add(fn); return () => this.subs.delete(fn); },
    };

    /**
     * **轮询去重**。`tick` 由「500 ms 定时」和「立即执行一次」两路触发，且没有并发闸门——
     * 一旦某次 `/pending` 响应慢过 500 ms，两个 tick 会拿着**同一个 `since`** 各拿回同一批条目，
     * 于是同一段音频被排进队列两遍、播两遍。
     * 这里按账目 `id` 记住已经排过队的，只作用于 `/pending` 这条路；
     * 消息尾部 🔊 的手动重播走 `playItems`，不受影响（仍然可以想听几次听几次）。
     */
    const pollSeen = { session: '', ids: new Set() };

    /**
     * **共享状态仓**。原先 `/state` 的结果只活在 dock 组件的 useState 里，
     * 操作面板也要读同一份状态、改同一批选项，否则两处会各说各话（面板改了、dock 还显示旧的）。
     * 这里把「宿主状态 + 声音库 + 诊断行 + 会话 id + 面板开关」提到模块级，dock 与面板都订阅它。
     * 播放器（audio / 队列 / 轮询）仍然只在 dock 里，面板不碰音频。
     */
    let pluginCtx = null;             // `apply(ctx)` 捕获；**只在真要用的时候读**（挂载期可能是 null，S1 探针见过）

    /**
     * 1.3.24（第 4B 批）：零闪烁国际化（i18n）引擎。
     * 语言优先级：用户显式选择（'zh' / 'en'）> document.documentElement.lang > DSH pluginCtx locale > navigator.language。
     * 未命中当前词典时回退 zh 词典或调用处的中文 fallback，保证首帧无闪烁、绝不裸露 ui.xxx 键名。
     */
    const detectSystemLang = () => {
      const pick = (raw) => {
        const str = String(raw || '').trim();
        if (!str) return '';
        return /^zh/i.test(str) ? 'zh' : 'en';
      };
      try {
        if (typeof document !== 'undefined' && document.documentElement) {
          const hit = pick(document.documentElement.lang);
          if (hit) return hit;
        }
      } catch { /* ignore */ }
      try {
        const c = pluginCtx;
        if (c) {
          const fromCtx = pick(
            c.locale
            || (c.config && c.config.locale)
            || (c.i18n && c.i18n.locale)
            || (typeof c.get === 'function' && c.get('i18n') && c.get('i18n').locale),
          );
          if (fromCtx) return fromCtx;
        }
      } catch { /* ignore */ }
      try {
        if (typeof navigator !== 'undefined') {
          const hit = pick(navigator.language || (Array.isArray(navigator.languages) && navigator.languages[0]));
          if (hit) return hit;
        }
      } catch { /* ignore */ }
      return 'zh';
    };

    const resolveLocale = (pref) => (pref === 'zh' || pref === 'en' ? pref : detectSystemLang());

    const i18n = {
      lang: detectSystemLang(),
      dicts: { zh: null, en: null },
      pending: new Set(),
      subs: new Set(),
      sub(fn) {
        this.subs.add(fn);
        return () => this.subs.delete(fn);
      },
      emit() {
        for (const fn of [...this.subs]) {
          try { fn(); } catch { /* ignore */ }
        }
        store.notify();
      },
    };

    const loadLocaleDict = async (lang) => {
      const code = lang === 'en' ? 'en' : 'zh';
      if (i18n.dicts[code] || i18n.pending.has(code) || typeof fetch !== 'function') return;
      i18n.pending.add(code);
      try {
        const res = await fetch(`/voice-breeze/locale?lang=${code}`, { credentials: 'same-origin' });
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        if (data && data.ui && typeof data.ui === 'object') {
          i18n.dicts[code] = data.ui;
          if (i18n.lang === code || code === 'zh') i18n.emit();
        }
      } catch { /* 离线/启动中不阻断，保留内联回退 */ } finally {
        i18n.pending.delete(code);
      }
    };

    const syncLocale = (pref) => {
      const next = resolveLocale(pref !== undefined ? pref : (store.state && store.state.locale));
      const changed = i18n.lang !== next;
      i18n.lang = next;
      if (!i18n.dicts[next]) void loadLocaleDict(next);
      if (changed) i18n.emit();
    };

    const t = (key, vars, fallback) => {
      const dict = i18n.dicts[i18n.lang];
      const zhDict = i18n.dicts.zh;
      let text = (dict && typeof dict[key] === 'string')
        ? dict[key]
        : ((zhDict && typeof zhDict[key] === 'string')
          ? zhDict[key]
          : (typeof fallback === 'string' ? fallback : key));
      if (vars && typeof vars === 'object') {
        text = text.replace(/\{(\w+)\}/g, (match, name) => (
          Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
            ? String(vars[name])
            : match
        ));
      }
      return text;
    };

    const store = {
      state: { enabled: true, fallback: 'auto', voice: '', voiceUp: null, lastError: '', volume: 1, locale: 'auto' },
      voices: [],
      diag: '',
      sessionId: '',
      panelOpen: false, // 浮层面板是否打开（不落盘：刷新后默认收起）
      chipMounted: false, // tab 行里那个 chip 有没有挂上（挂上了就不再显示标题行的兜底按钮）
      wakePhase: 'off',
      wakeErr: '',
      subs: new Set(),
      sub(fn) {
        this.subs.add(fn);
        return () => this.subs.delete(fn);
      },
      notify() {
        for (const fn of [...this.subs]) {
          try { fn(); } catch { /* 订阅者自己炸了不影响别人 */ }
        }
      },
      setState(next) {
        const value = typeof next === 'function' ? next(this.state) : next;
        if (!value) return;
        // 1.3.22（P3）：序列化相等性去重，内容无变化时跳过 notify()，避免每 4 秒轮询引发无意义整树重渲染
        try {
          if (JSON.stringify(this.state) === JSON.stringify(value)) return;
        } catch { /* 序列化异常则正常通知 */ }
        this.state = value;
        syncLocale(value.locale);
        this.notify();
      },
      setVoices(list) {
        this.voices = Array.isArray(list) ? list : [];
        this.notify();
      },
      setDiag(text) {
        const next = String(text || '');
        if (this.diag === next) return;
        this.diag = next;
        this.notify();
      },
      setPanelOpen(open) {
        const next = !!open;
        if (this.panelOpen === next) return;
        this.panelOpen = next;
        this.notify();
      },
      togglePanel() {
        this.setPanelOpen(!this.panelOpen);
      },
      setChipMounted(mounted) {
        const next = !!mounted;
        if (this.chipMounted === next) return;
        this.chipMounted = next;
        this.notify();
      },
      setWakeState(phase, err) {
        const nextPhase = String(phase || 'off');
        const nextErr = String(err || '');
        if (this.wakePhase === nextPhase && this.wakeErr === nextErr) return;
        this.wakePhase = nextPhase;
        this.wakeErr = nextErr;
        this.notify();
      },
    };

    /** 订阅共享状态仓：任何一处改动都会让 dock 与面板同时重渲染。 */
    function useStore() {
      const [, bump] = useState(0);
      useEffect(() => store.sub(() => bump((n) => n + 1)), []);
      return store;
    }

    /**
     * 写一次 `/state`：先乐观更新（按钮立刻有反应），再用宿主回传的整份状态覆盖。
     * 1.3.18：引入单调 `stateRev` 守卫 —— `patchState` 开始时递增，`api.refresh()` 返回时若捕获的 `rev` 已过期则丢弃，
     * 避免慢 GET `/state` 把用户刚点的开关/音量回滚 4 秒。
     */
    let stateRev = 0;
    const patchState = async (body, tag, optimistic) => {
      const myRev = ++stateRev;
      if (optimistic) store.setState((prev) => ({ ...prev, ...optimistic }));
      const result = await getJson('/voice-breeze/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (result.ok) {
        if (myRev === stateRev) {
          store.setState(result.data);
          store.setDiag('');
        }
      } else {
        store.setDiag(`${tag} ${result.status || 'ERR'}`);
        void api.refresh();
      }
    };

    /**
     * 播报音量。宿主存 0~1，界面用 0~100 的百分比。
     * 非法/缺失一律当 1（满音量）——旧宿主没有这个字段时不能把声音弄没。
     * 它只改 `<audio>.volume`：合成、缓存、账目都不受影响。
     */
    const volumeRatio = (value) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
    };

    /** 面板与 dock 共用的动作。全部走 store，因此两边永远看到同一份状态。 */
    // 上一次报过的"没念成"时间戳，避免每 4 秒刷新都重弹同一句提示
    let voiceFailureSeenAt = '';
    const api = {
      async refresh() {
        const rev = stateRev;
        const query = store.sessionId ? `?session=${encodeURIComponent(store.sessionId)}` : '';
        const result = await getJson(`/voice-breeze/state${query}`);
        if (rev !== stateRev) return;
        if (result.ok) {
          store.setState(result.data);
          // 宿主记下了"哪几句没念成"（超时丢弃 / 合成失败），这里把它摆到界面上。
          // 以前这条信息只躺在 events.log 里，用户看到的是"已念"，然后以为模型没说话。
          const failure = result.data && result.data.voiceFailure;
          if (failure && failure.at) {
            // 每 4 秒刷新都重设一次，别让提示一闪就没（`setDiag` 原来在成功分支里被无条件清空）
            voiceFailureSeenAt = failure.at;
            const why = String(failure.reason || '').replace(/^engine-timeout:\s*/, '').slice(0, 60);
            store.setDiag(t('dock.failure', { count: failure.count || 1, why }, '⚠ {count} 句没念成：{why}'));
          } else if (voiceFailureSeenAt && String(store.diag || '').startsWith('⚠ ')) {
            // 念成过了 → 撤掉这条提示（只撤我们自己写的，别踩别人的诊断行）
            voiceFailureSeenAt = '';
            store.setDiag('');
          }
        } else {
          store.setDiag(`state ${result.status || 'ERR'}`);
        }
      },
      async loadVoices() {
        const result = await getJson('/voice-breeze/voices');
        if (result.ok && Array.isArray(result.data && result.data.items)) store.setVoices(result.data.items);
      },
      async toggle() {
        const next = !store.state.enabled;
        await patchState({ enabled: next }, 'toggle', { enabled: next });
      },
      /** ：下拉选中某个模式（非法值落回默认的 AI 说） */
      async pickFallback(fallback) {
        const next = FALLBACK_ORDER.includes(fallback) ? fallback : 'authored';
        if (next === store.state.fallback) return;
        await patchState({ fallback: next }, 'fallback', { fallback: next });
      },
      async cycleFallback() {
        const current = FALLBACK_ORDER.includes(store.state.fallback) ? store.state.fallback : 'auto';
        const next = FALLBACK_ORDER[(FALLBACK_ORDER.indexOf(current) + 1) % FALLBACK_ORDER.length];
        await patchState({ fallback: next }, 'fallback', { fallback: next });
      },
      async cycleStrength() {
        const current = STRENGTH_ORDER.includes(store.state.strength) ? store.state.strength : 'medium';
        const next = STRENGTH_ORDER[(STRENGTH_ORDER.indexOf(current) + 1) % STRENGTH_ORDER.length];
        await patchState({ strength: next }, 'strength', { strength: next });
      },
      async cycleNarration() {
        const current = NARRATION_ORDER.includes(store.state.narrationMode) ? store.state.narrationMode : 'script';
        const next = NARRATION_ORDER[(NARRATION_ORDER.indexOf(current) + 1) % NARRATION_ORDER.length];
        await patchState({ narrationMode: next }, 'narration', { narrationMode: next });
      },
      /** ：选项放输入框下方（false）还是浮层面板里（true） */
      async setControlsInPanel(on) {
        const next = !!on;
        await patchState({ controlsInPanel: next }, 'panel', { controlsInPanel: next });
      },
      /** 1.3.24：界面语言（auto / zh / en） */
      async setLocale(locale) {
        const next = locale === 'zh' || locale === 'en' ? locale : 'auto';
        syncLocale(next);
        await patchState({ locale: next }, 'locale', { locale: next });
      },
      /** ：播报音量（0~1）。滑块拖完再落盘，拖动过程中只改本地值。 */
      async setVolume(value) {
        const next = volumeRatio(value);
        await patchState({ volume: next }, 'volume', { volume: next });
      },
      async savePanelPos(x, y) {
        await patchState({ panel: { x: Math.round(x), y: Math.round(y) } }, 'panel-pos');
      },
      async pickVoice(voice) {
        // 三种特殊选项：进入多音色 / 切换场景 / 退出多音色
        const special = voice === 'enter-multivoice' || voice === 'exit-multivoice' || voice.startsWith('scene:');
        if (special) {
          const body = voice === 'enter-multivoice'
            ? { multiVoice: true, narrationMode: 'script' }
            : voice === 'exit-multivoice'
              ? { multiVoice: false }
              : { multiVoice: true, scene: voice.slice('scene:'.length) };
          await patchState(body, 'scene');
          return;
        }
        await patchState({ voice, session: store.sessionId }, 'voice', { voice });
      },
      /**
       * 1.3.8：播报音色池（`all` / `mine` / `system`）。
       * 只改"下拉里列哪些音色"，**不动当前嗓子**——所以这里不传 `voice`，也不清任何缓存。
       */
      async setVoicePool(pool) {
        const next = ['all', 'mine', 'system'].includes(pool) ? pool : 'all';
        await patchState({ voicePool: next }, 'pool');
      },
      /**
       * F8（1.3.13）：唤醒设置。**部分更新**（`{enabled}` / `{word}` / `{threshold}`…），
       * 宿主归一化后落盘；换词会让宿主重启 KWS worker（关键词是 init 时读进模型的）。
       */
      /** F8（1.3.15）：下载唤醒模型（后台任务）。 */
      async wakeModel() {
        const res = await getJson('/voice-breeze/wake/model', { method: 'POST' });
        if (!res.ok) { store.setDiag(t('wake.modelDiag', { status: res.status || 'ERR' }, '唤醒模型 {status}')); return; }
        void pollWakeModel();
      },

      async setWake(patch) {
        const body = (patch && typeof patch === 'object') ? patch : {};
        await patchState({ wake: body }, 'wake', store.state && store.state.wake
          ? { wake: { ...store.state.wake, ...body } }
          : undefined);
      },

      /** 1.3.20：统一组件体检与一键安装/验收接口（面板「安装」页调用）。 */
      async setupStatus() {
        return await getJson('/voice-breeze/setup/status');
      },
      async installProbe() {
        return await getJson('/voice-breeze/install/probe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      },
      async installStart(payload) {
        return await getJson('/voice-breeze/install/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload || {}),
        });
      },
      async installCancel() {
        return await getJson('/voice-breeze/install/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      },
      async installTest() {
        return await getJson('/voice-breeze/install/test', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: store.sessionId || '', directPlay: true }),
        });
      },
      async wakeVerify() {
        return await getJson('/voice-breeze/wake/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      },
    };

    /**
     * F8（1.3.15）：下载唤醒模型期间，每 800 ms 刷一次 `/state`（**只在这一件事上**开轮询）。
     *
     * 为什么不复用 `/pending` 那 500 ms 的轮：那个只管播放队列，不带 `wakeStatus`；
     * 而下载是后台任务，不刷就拿不到进度。收尾条件只看 `job.state`，最多 ~4 分钟（300 次）后自停，
     * 不会变成常驻定时器（坑 60 那类"没人管的后台循环"）。
     */
    let wakeModelPolling = false;
    const pollWakeModel = async () => {
      if (wakeModelPolling) return 'running';
      wakeModelPolling = true;
      try {
        for (let i = 0; i < 300; i += 1) {
          await new Promise((done) => setTimeout(done, 800));
          await api.refresh();
          const job = (((store.state || {}).wakeStatus || {}).model || {}).job || {};
          if (job.state !== 'running') return job.state || 'idle';
        }
        return 'timeout';
      } finally {
        wakeModelPolling = false;
      }
    };

    /** 1.3.20 / 1.3.21：检测 DSH 官方语音识别服务（remote.speech）是否可用。 */
    const hasRemoteSpeechService = () => {
      try {
        const c = pluginCtx;
        const svc = c && typeof c.get === 'function' ? c.get('remote.speech') : null;
        return Boolean(svc && typeof svc.transcribe === 'function');
      } catch {
        return false;
      }
    };

    /** 1.3.21：试听验收直播 —— 用同源 fetch 拉 WAV Blob 原地播放，绕开 <audio src> Range 阻塞且任意页面均可出声。 */
    let activeTestAudio = null;
    const stopActiveTestAudio = () => {
      if (!activeTestAudio) return;
      const prev = activeTestAudio;
      activeTestAudio = null;
      try { prev.el.pause(); } catch { /* ignore */ }
      try { prev.el.removeAttribute('src'); prev.el.load(); } catch { /* ignore */ }
      try { URL.revokeObjectURL(prev.objUrl); } catch { /* ignore */ }
    };
    const playDirectTestAudio = async (url) => {
      if (!url) return { ok: false, reason: t('play.noUrl', null, '缺少音频地址') };
      stopActiveTestAudio();
      let objUrl = '';
      try {
        const res = await fetch(url, { credentials: 'same-origin' });
        if (!res.ok) return { ok: false, reason: t('play.fetchFail', { status: res.status }, '拉取音频失败（HTTP {status}）') };
        const blob = await res.blob();
        if (!blob || blob.size < 64) return { ok: false, reason: t('play.empty', null, '返回的音频内容为空') };
        objUrl = URL.createObjectURL(blob);
        const el = new Audio(objUrl);
        el.volume = volumeRatio(store.state.volume);
        const handle = { el, objUrl };
        activeTestAudio = handle;
        const cleanup = () => {
          if (activeTestAudio === handle) activeTestAudio = null;
          try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ }
        };
        el.addEventListener('ended', cleanup, { once: true });
        el.addEventListener('error', cleanup, { once: true });
        await el.play();
        return { ok: true, reason: '' };
      } catch (err) {
        if (objUrl) {
          try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ }
        }
        if (activeTestAudio && activeTestAudio.objUrl === objUrl) activeTestAudio = null;
        const ename = String((err && err.name) || '');
        if (ename === 'NotAllowedError') {
          return { ok: false, reason: t('play.autoplayBlocked', null, '浏览器阻止了自动播放，请再次点击试听按钮') };
        }
        return { ok: false, reason: String((err && err.message) || err || t('play.failed', null, '音频播放失败')) };
      }
    };

    /** 1.3.20：请求浏览器麦克风权限并验证设备可用，验完立刻释放音轨不占麦。 */
    const testBrowserMic = async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return { ok: false, reason: t('mic.unsupported', null, '当前环境不支持麦克风采集') };
      }
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const tracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
        const label = (tracks[0] && tracks[0].label) ? String(tracks[0].label) : t('mic.default', null, '默认麦克风');
        return { ok: tracks.length > 0, label, reason: tracks.length > 0 ? '' : t('mic.noTrack', null, '未检测到可用音频输入轨') };
      } catch (err) {
        const ename = String((err && err.name) || '');
        if (ename === 'NotAllowedError' || ename === 'PermissionDeniedError') {
          return { ok: false, reason: t('mic.denied', null, '麦克风权限被拒绝，请在系统/应用权限中允许访问麦克风') };
        }
        if (ename === 'NotFoundError' || ename === 'DevicesNotFoundError') {
          return { ok: false, reason: t('mic.notFound', null, '未检测到麦克风设备，请检查插孔或蓝牙连接') };
        }
        return { ok: false, reason: String((err && err.message) || err || t('mic.cantOpen', null, '无法访问麦克风')) };
      } finally {
        if (stream && typeof stream.getTracks === 'function') {
          for (const tr of stream.getTracks()) {
            try { tr.stop(); } catch { /* ignore */ }
          }
        }
      }
    };

    const POLL_MS = 500; // 多段播报时，越快发现下一段，气口才不会被"还没生成"拖长
    /* ───────────────── F8（1.3.13）：桌面语音唤醒（客户端这一半） ─────────────────
     *
     * 分工（契约见 `03` §2.9.22）：
     *   ① **听唤醒词**在自己的宿主里做（KWS 子进程），客户端只负责"把 16 kHz 的声音切小段送过去"；
     *   ② **认话**用 DSH 自己的 `remote.speech`（`ctx.get('remote.speech').transcribe`），音频不出本机；
     *   ③ **提交**走会话句柄的旁路（`sessions.binding(id).session.prompt(…, 'queue')`），**不碰输入框草稿**。
     *
     * 三条必须守住的规矩：
     *   · 常开麦克风 = 隐私，`wake.enabled` 关掉时**轨道要真的 stop**，不是"只是不处理"；
     *   · 播报期间**不听**（拍板第 4 条）：`gate` 为真时直接把这一帧丢掉，连 KWS 都不喂；
     *   · 任何一步失败都只让"这次没唤醒"：写 `client-log`，**绝不进播报链**。
     */
    const WAKE_RATE = 16000;
    const WAKE_CHUNK = 5120;          // 320 ms @16 kHz，与 KWS 模型的 chunk 对齐
    const WAKE_SPEECH_RMS = 0.012;    // 粗 VAD：够区分说话与底噪就够，别指望它精准
    /*
     * 收话窗口的四个数字。
     *
     * 关键：**"说完到发出去"= 静音判定 + 尾巴 ≈ 1.6 秒**；下面那两个 6s/42s 管的是"还在说"，不是等待。
     *  · `WAKE_TAIL_MS`      静音多久算"说完了" —— **这才是你等的时间**（1.2 s）
     *  · `WAKE_TAIL_PAD_MS`  判定之后再补收一小段，避免最后一个字被切（0.4 s）
     *  · `WAKE_RENEW_MS`     说话期间每检测到声音就把截止时间续这么久，所以"中途停 3 秒想词"不会被切
     *  · `WAKE_CAP_MS`       整段最多收多久（抛锚兜底，用户定 42 s）
     */
    const WAKE_TAIL_MS = 1200;
    const WAKE_TAIL_PAD_MS = 400;
    const WAKE_RENEW_MS = 6000;
    const WAKE_CAP_MS = 42000;
    const WAKE_NO_SPEECH_MS = 5000;   // 唤醒后**一直没人开口**就放弃

    const wake = {
      active: false,
      phase: 'off',        // off | idle | listen | tail | busy | error
      err: '',
      actx: null,
      proc: null,
      src: null,
      stream: null,
      acc: new Float32Array(0),
      cap: [],
      gate: false,         // 播报中 = 不听
      speechMs: 0,
      silenceMs: 0,
      capStart: 0,
      deadline: 0,
      capLimit: 0,      // capStart + 42 s（整段硬上限）
      tailUntil: 0,     // 补最后 400 ms 的截止时刻
      onPhase: null,
      busy: false,
      sending: false,   // 上一片 /wake/pcm 还在路上就不再堆
      // 1.3.17（任务 10）：`wakeStart()` 的异步取消令牌。
      seq: 0,           // 单调：`wakeStop()` 每次 +1；`wakeStart()` 开场取一个，await 回来对不上 = 期间被关了，自己释放手里的麦
      starting: false,  // `wakeStart()` 正在 await 里（防重入，避免同时开出两路麦）
      restart: false,   // 启动中又来了一次 `wakeStart()`：先记下，这一轮收尾时（若仍该开）补一次；`wakeStop()` 会清掉
      nextProbeAt: 0,   // 1.3.18：`/wake/pcm` 报错后的退避探测时刻（避免永久锁死在 error）
      beepMuteUntil: 0, // 1.3.18：`wakeBeep()` 后 200 ms 回声屏蔽窗，防提示音自触发 VAD
      sessionId: '',    // 1.3.18：`wakeOnHit()` 时锁定会话，提交阶段不因切换会话错投
    };

    const wakeSetPhase = (next, err) => {
      wake.phase = next;
      wake.err = err === undefined ? wake.err : err;
      store.setWakeState(wake.phase, wake.err);
      try { wake.onPhase && wake.onPhase(next); } catch { /* 渲染层的事不管 */ }
    };

    /** 一声短 beep：合成、不落盘、不走 TTS；用唤醒时那条 `AudioContext`，不额外开设备。 */
    const wakeBeep = () => {
      const ctx = wake.actx;
      if (!ctx) return;
      try {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 880;
        gain.gain.setValueAtTime(0.0001, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.08);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.09);
        wake.beepMuteUntil = Date.now() + 200;
      } catch { /* beep 失败不影响主流程 */ }
    };

    /**
     * canonical WAV（**转写那一步只认这一种容器**，`16` §3 事实 ⑫）：
     * 16 kHz / 单声道 / PCM16 / 标准 44 字节头，两处长度字段都按真实字节数写。
     */
    const wakeBuildWav = (samples) => {
      const n = samples.length;
      const bytes = new Uint8Array(44 + n * 2);
      const view = new DataView(bytes.buffer);
      const ascii = (at, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(at + i, text.charCodeAt(i)); };
      ascii(0, 'RIFF');
      view.setUint32(4, bytes.length - 8, true);
      ascii(8, 'WAVE');
      ascii(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, WAKE_RATE, true);
      view.setUint32(28, WAKE_RATE * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      ascii(36, 'data');
      view.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i += 1) {
        const v = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      }
      return bytes;
    };

    /** 唤醒词本身不该进正文：去掉开头/结尾的唤醒词与标点。 */
    const wakeStripWord = (text, word) => {
      let out = String(text || '').trim();
      const w = String(word || '').trim();
      if (w && out.startsWith(w)) out = out.slice(w.length);
      if (w && out.endsWith(w)) out = out.slice(0, out.length - w.length);
      return out.replace(/^[\s，,。.、！!？?：:；;]+/, '').replace(/[\s，,。.、]+$/, '').trim();
    };

    /**
     * 把一句话**旁路**投给当前会话（`16` §3 事实 ⑪）。
     *
     * 为什么不用 `inputActions.setDraft + submit`：那是整体替换，会把用户正打的草稿冲掉。
     * 这里直接拿会话句柄 `prompt(…, 'queue')`，与按回车走同一条 RPC，草稿一个字都不动。
     */
    const wakeSubmit = async (text, targetSessionId) => {
      const message = String(text || '').trim();
      if (!message) return { ok: false, error: 'empty' };
      const ctx = pluginCtx;
      if (!ctx || typeof ctx.get !== 'function') return { ok: false, error: 'no-ctx' };
      const sessionId = String(targetSessionId || wake.sessionId || store.sessionId || '');
      if (!sessionId) return { ok: false, error: 'no-session' };
      const sessions = ctx.get('sessions');
      const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : null;
      const session = binding && binding.session;
      if (!session || typeof session.prompt !== 'function') return { ok: false, error: 'no-session-api' };
      const sub = typeof session.beginSubmission === 'function'
        ? session.beginSubmission({ mode: 'queue', text: message, attachments: [] })
        : null;
      try {
        const out = await session.prompt([{ type: 'text', text: message }], 'queue', undefined, sub && sub.requestId);
        if (!(out && out.ok)) {
          // 失败也要说清（`sub.abandon()` 会把那条本地回声撤掉，免得界面留一条假消息）
          try { sub && sub.abandon && sub.abandon(); } catch { /* 已撤回 */ }
          return { ok: false, error: String(out && out.error && out.error.message || 'prompt-failed') };
        }
        return { ok: true };
      } catch (error) {
        try { sub && sub.abandon && sub.abandon(); } catch { /* 已撤回 */ }
        return { ok: false, error: String((error && error.message) || error || 'prompt-failed') };
      }
    };

    /** 收话结束：WAV → 转写 → 提交。全程 try/catch，失败只记一条日志。 */
    const wakeFinish = async (reason) => {
      if (!(wake.phase === 'listen' || wake.phase === 'tail') || wake.busy) return;
      wake.busy = true;
      wakeSetPhase('busy');
      const chunks = wake.cap;
      wake.cap = [];
      // `wake.cap` 是"一帧一帧"的 Float32Array 数组，先拼成一整段再写容器
      let total = 0;
      for (const one of chunks) total += one.length;
      const samples = new Float32Array(total);
      let at = 0;
      for (const one of chunks) { samples.set(one, at); at += one.length; }
      const seconds = samples.length / WAKE_RATE;
      try {
        if (seconds < 0.3) { clog(`wake:empty reason=${reason} sec=${seconds.toFixed(2)}`); wakeSetPhase('idle'); return; }
        const wav = wakeBuildWav(samples);
        const ctx = pluginCtx;
        const svc = ctx && typeof ctx.get === 'function' ? ctx.get('remote.speech') : null;
        if (!svc || typeof svc.transcribe !== 'function') {
          clog('wake:error 没有 remote.speech（语音输入插件没装/没起来）');
          wakeSetPhase('error', t('wake.needSpeech', null, '需要语音输入插件'));
          return;
        }
        // 转写只认 canonical 16 kHz 单声道 PCM16 WAV（`16` §3 事实 ⑫）—— 送 WAV 字节，不送裸 PCM
        // 1.3.24：英文界面下切 'auto'（SenseVoice 官方支持 auto/zh/en/yue/ja/ko，兼容英文及中英混说）；中文界面保持 'zh'
        const asrLang = i18n.lang === 'en' ? 'auto' : 'zh';
        const out = await svc.transcribe({ audioBase64: bytesToBase64(wav), language: asrLang });
        const text = out && out.ok && out.value ? String(out.value.text || '') : '';
        clog(`wake:asr ok=${Boolean(out && out.ok)} sec=${seconds.toFixed(2)} chars=${text.length}`);
        if (!out || !out.ok) { wakeSetPhase('idle'); return; }
        const body = wakeStripWord(text, (store.state && store.state.wake && store.state.wake.word) || '轻语在吗');
        if (!body) { clog('wake:skip 只听到唤醒词'); wakeSetPhase('idle'); return; }
        const sent = await wakeSubmit(body, wake.sessionId);
        clog(`wake:submit ok=${sent.ok} chars=${body.length}${sent.ok ? '' : ' err=' + sent.error}`);
        if (!sent.ok) store.setDiag(t('wake.submitFail', { error: sent.error }, '唤醒提交失败：{error}'));
        wakeSetPhase('idle');
      } catch (error) {
        clog('wake:error finish ' + String((error && error.message) || error));
        wakeSetPhase('idle');
      } finally {
        wake.busy = false;
        // 这一轮收完了，把宿主那边的 KWS 流也丢掉（否则下一句会被上一句的尾巴带偏）
        try { void fetch('/voice-breeze/wake/reset' + (store.sessionId ? `?session=${encodeURIComponent(store.sessionId)}` : ''), { method: 'POST' }).catch(() => {}); } catch { /* 忽略 */ }
      }
    };

    /** 收话窗口作废（没说话 / 太短）：丢掉音频、回待机，**不调 ASR**。 */
    const wakeAbort = (reason) => {
      wake.cap = [];
      wake.speechMs = 0;
      wake.silenceMs = 0;
      clog(`wake:empty reason=${reason}`);
      wakeSetPhase('idle');
      try { void fetch('/voice-breeze/wake/reset' + (store.sessionId ? `?session=${encodeURIComponent(store.sessionId)}` : ''), { method: 'POST' }).catch(() => {}); } catch { /* 忽略 */ }
    };

    /** 命中唤醒词：短 beep + 开一个收话窗口。 */
    const wakeOnHit = (keyword) => {
      if (wake.phase === 'listen' || wake.busy) return;
      clog(`wake:hit keyword=${keyword}`);
      wake.sessionId = store.sessionId || '';
      wakeBeep();
      wake.cap = [];
      wake.speechMs = 0;
      wake.silenceMs = 0;
      wake.capStart = Date.now();
      // 初始截止时间 = 现在 + windowMs（面板里那个 8000，语义是"响完 beep 后等你开口"的耐心）；
      // 之后只要还在说话就由 WAKE_RENEW_MS 续期，硬顶是 WAKE_CAP_MS。
      const windowMs = Number((store.state && store.state.wake && store.state.wake.windowMs) || 8000);
      wake.capLimit = wake.capStart + WAKE_CAP_MS;
      wake.deadline = Math.min(wake.capStart + windowMs, wake.capLimit);
      wakeSetPhase('listen');
    };

    /** 送一段 320 ms 给宿主做唤醒判断；命中就在下一拍开收话。 */
    const wakeFeed = (int16Samples) => {
      if (!int16Samples.length) return;
      // **一次只挂一片**：宿主的 worker 是串行的，堆三片只会让"哪片对应哪次命中"变模糊；
      // 320 ms 一片、本机往返十几毫秒，丢一两片不影响唤醒（模型自己也带左右上下文）。
      if (wake.sending) return;
      wake.sending = true;
      const url = '/voice-breeze/wake/pcm' + (store.sessionId ? `?session=${encodeURIComponent(store.sessionId)}` : '');
      const body = new Uint8Array(int16Samples.buffer, int16Samples.byteOffset, int16Samples.byteLength);
      void fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body })
        .then(async (res) => ({ ok: res.ok, status: res.status, data: await res.json().catch(() => null) }))
        .then(({ ok, status, data }) => {
          if (data && data.hit) {
            wake.nextProbeAt = 0;
            if (wake.phase === 'error') wakeSetPhase('idle', '');
            wakeOnHit(data.keyword);
          } else if (!ok || (data && data.ok === false)) {
            const errMsg = String((data && data.error) || `HTTP ${status || 'ERR'}`);
            if (!wake.err) clog(`wake:feed-fail ${errMsg.slice(0, 80)}`);
            wake.nextProbeAt = Date.now() + 4000;
            wakeSetPhase(wake.active ? 'error' : 'off', errMsg);
          } else {
            wake.nextProbeAt = 0;
            if (wake.active && wake.phase === 'error') wakeSetPhase('idle', '');
          }
        })
        .catch(() => { /* 网络抖一下不算故障：下一拍继续 */ })
        .finally(() => { wake.sending = false; });
    };

    /** 每 4096 帧回调一次：重采样到 16 kHz → 分段 → （收话窗口里就攒起来） */
    const wakeOnAudio = (input, rate) => {
      if (!wake.active || wake.gate) return;
      // 简单线性重采样：设备给 48k/44.1k 时也能落到 16k（16k 直接跳过）
      let data = input;
      if (rate !== WAKE_RATE) {
        const ratio = rate / WAKE_RATE;
        const outLen = Math.floor(input.length / ratio);
        const out = new Float32Array(outLen);
        for (let i = 0; i < outLen; i += 1) {
          const at = i * ratio;
          const i0 = Math.floor(at);
          const i1 = Math.min(input.length - 1, i0 + 1);
          out[i] = input[i0] * (1 - (at - i0)) + input[i1] * (at - i0);
        }
        data = out;
      }
      // 收话窗口：攒音频 + 粗 VAD 断句（`tail` = 已判定说完，只是在补最后 400 ms）
      if (wake.phase === 'listen' || wake.phase === 'tail') {
        // beep 回声屏蔽窗内丢弃帧，避免提示音自触发 VAD
        if (wake.phase === 'listen' && Date.now() < wake.beepMuteUntil) return;
        wake.cap.push(data.slice(0));
        if (wake.phase === 'tail') {
          if (Date.now() >= wake.tailUntil) void wakeFinish('tail');
          return;
        }
        let sum = 0;
        for (let i = 0; i < data.length; i += 1) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / Math.max(1, data.length));
        const ms = (data.length / WAKE_RATE) * 1000;
        if (rms >= WAKE_SPEECH_RMS) {
          wake.speechMs += ms;
          wake.silenceMs = 0;
          // **续期**：还在说话就把截止时间往后推（上限是 capStart + 42 s）——
          // 这样"说多久都行（42 秒内）"，而不是"从 beep 起算 8 秒就砍"（那是 1.3.13 第一版的病）。
          wake.deadline = Math.min(Math.max(wake.deadline, Date.now() + WAKE_RENEW_MS), wake.capLimit);
        } else if (wake.speechMs > 0) {
          wake.silenceMs += ms;
        }
        // 唤醒之后**一直没人开口**就别硬等
        if (wake.speechMs === 0 && Date.now() - wake.capStart >= WAKE_NO_SPEECH_MS) { wakeAbort('no-speech'); return; }
        const saidDone = wake.speechMs > 300 && wake.silenceMs >= WAKE_TAIL_MS;
        const timedOut = Date.now() > wake.deadline || Date.now() > wake.capLimit;
        if (saidDone || timedOut) {
          wake.tailUntil = Date.now() + WAKE_TAIL_PAD_MS;
          wakeSetPhase('tail');
          clog(`wake:tail why=${saidDone ? 'silence' : 'window'} speech=${Math.round(wake.speechMs)} silence=${Math.round(wake.silenceMs)}`);
        }
      }
      // 唤醒判断：只在不忙的时候喂；error 相位按 4 秒退避探活，恢复后自动回到 idle
      const allowFeed = wake.phase === 'idle' || (wake.phase === 'error' && Date.now() >= wake.nextProbeAt);
      if (allowFeed) {
        const merged = new Float32Array(wake.acc.length + data.length);
        merged.set(wake.acc, 0);
        merged.set(data, wake.acc.length);
        let offset = 0;
        while (merged.length - offset >= WAKE_CHUNK) {
          const chunk = merged.subarray(offset, offset + WAKE_CHUNK);
          const int16 = new Int16Array(WAKE_CHUNK);
          for (let i = 0; i < WAKE_CHUNK; i += 1) {
            const v = Math.max(-1, Math.min(1, chunk[i]));
            int16[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
          }
          if (wake.phase === 'error') wake.nextProbeAt = Date.now() + 4000;
          wakeFeed(int16);
          offset += WAKE_CHUNK;
          if (wake.phase === 'error') break;
        }
        wake.acc = wake.phase === 'error' ? new Float32Array(0) : merged.slice(offset);
      } else if (wake.phase === 'error' && wake.acc.length) {
        wake.acc = new Float32Array(0);
      }
    };

    /** 开麦克风（只做一次；已开就什么都不做） */
    const wakeStart = async () => {
      if (wake.active) return;
      if (wake.starting) { wake.restart = true; return; }
      const st = store.state || {};
      const cfgWake = st.wake || {};
      if (!cfgWake.enabled) return;
      if (st.wakeStatus && st.wakeStatus.installed === false) { wakeSetPhase('error', t('wake.modelMissing', null, '唤醒模型没装')); return; }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { wakeSetPhase('error', t('wake.noMicApi', null, '浏览器不支持麦克风')); return; }
      const seq = ++wake.seq;
      wake.starting = true;
      wake.restart = false;
      // 本次调用自己手里的资源：没交给 `wake.*` 之前，任何出口（被取消 / 抛错）都由这里负责放掉（隐私底线：绝不泄漏常开麦克风）
      let stream = null;
      let actx = null;
      let adopted = false;
      const release = () => {
        try { if (stream) stream.getTracks().forEach((track) => track.stop()); } catch { /* 忽略 */ }
        try { const closing = actx && actx.close(); if (closing && closing.catch) closing.catch(() => {}); } catch { /* 忽略 */ }
        stream = null;
        actx = null;
      };
      const cancelled = () => seq !== wake.seq || !(store.state && store.state.wake && store.state.wake.enabled);
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (cancelled()) { release(); clog('wake:start cancelled after getUserMedia'); return; }
        const Ctx = window.AudioContext || window.webkitAudioContext;
        actx = new Ctx({ sampleRate: WAKE_RATE });
        await actx.resume?.();
        if (cancelled()) { release(); clog('wake:start cancelled after resume'); return; }
        const src = actx.createMediaStreamSource(stream);
        const proc = actx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (event) => wakeOnAudio(event.inputBuffer.getChannelData(0), actx.sampleRate);
        src.connect(proc);
        // 不接到 destination 的话，Chromium 不会回调 onaudioprocess；接上但输出的是静音，听不见
        proc.connect(actx.destination);
        wake.actx = actx;
        wake.src = src;
        wake.proc = proc;
        wake.stream = stream;
        wake.acc = new Float32Array(0);
        wake.active = true;
        wake.nextProbeAt = 0;
        adopted = true;
        try {
          const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks();
          for (const track of tracks || []) {
            track.addEventListener?.('ended', () => {
              if (wake.stream !== stream) return;
              clog('wake:track-ended');
              wakeStop();
              wakeSetPhase('error', t('wake.micGone', null, '麦克风设备已断开'));
            });
          }
        } catch { /* 忽略 */ }
        wakeSetPhase('idle', '');
        clog(`wake:start rate=${actx.sampleRate} word=${cfgWake.word || ''}`);
      } catch (error) {
        if (!adopted) release();
        const errName = String((error && error.name) || '');
        const msg = (errName === 'NotAllowedError' || errName === 'PermissionDeniedError')
          ? t('wake.micDenied', null, '麦克风权限被拒绝')
          : (errName === 'NotFoundError' || errName === 'DevicesNotFoundError')
            ? t('wake.micNotFound', null, '未找到麦克风设备')
            : t('wake.micCantOpen', null, '麦克风打不开');
        wakeSetPhase('error', msg);
        clog('wake:error getUserMedia ' + String((error && error.message) || error));
      } finally {
        wake.starting = false;
        const again = wake.restart;
        wake.restart = false;
        // 启动期间又被要求开（例如 关→开 连点）：旧的这一轮已自行释放，这里补一次
        if (again && !wake.active && store.state && store.state.wake && store.state.wake.enabled) void wakeStart();
      }
    };

    /** 关麦克风：**轨道要真的 stop**（隐私） */
    const wakeStop = () => {
      wake.seq += 1;       // 令牌作废：还在 await 里的旧 `wakeStart()` 回来后会自己放掉手里的麦
      wake.restart = false;
      const was = wake.active;
      wake.active = false;
      wake.phase = 'off';
      wake.acc = new Float32Array(0);
      wake.cap = [];
      try { wake.proc && (wake.proc.onaudioprocess = null); } catch { /* 忽略 */ }
      try { wake.proc && wake.proc.disconnect(); } catch { /* 忽略 */ }
      try { wake.src && wake.src.disconnect(); } catch { /* 忽略 */ }
      try { wake.stream && wake.stream.getTracks().forEach((track) => track.stop()); } catch { /* 忽略 */ }
      try { wake.actx && wake.actx.close(); } catch { /* 忽略 */ }
      wake.proc = null; wake.src = null; wake.stream = null; wake.actx = null;
      wake.sending = false;
      wake.nextProbeAt = 0;
      store.setWakeState('off', '');
      try { wake.onPhase && wake.onPhase('off'); } catch { /* 忽略 */ }
      try { void fetch('/voice-breeze/wake/reset' + (store.sessionId ? `?session=${encodeURIComponent(store.sessionId)}` : ''), { method: 'POST' }).catch(() => {}); } catch { /* 忽略 */ }
      if (was) clog('wake:stop');
    };

    /**
     * dock 上的旧「↻ 重播 / ⏹ 停止」按钮**先隐藏，但代码保留**（：
     * "先不用了，但不必删掉，用一段时间再决定删不删"）。想恢复就把这里改回 true。
     * 消息动作行末尾的 🔊 不受影响——那才是现在常用的重播入口。
     */
    const bytesToBase64 = (bytes) => {
      let bin = '';
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
      return btoa(bin);
    };

    const SHOW_DOCK_REPLAY = true;

    /**
     * 「声音」图标：来自素材（`素材/声音.svg`，1024 视窗，两条 path）。
     * 用 CSS mask 画而不是内联 <svg>：颜色跟 currentColor 走，深浅主题、hover 变灰都不用换图，
     * 也不必担心 hyperscript 是否按 SVG 命名空间创建元素。
     */
    const SPEAKER_MASK = 'url(data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%201024%201024%22%20fill%3D%22currentColor%22%3E%3Cpath%20d%3D%22M758.3321402026667%20421.0124523899259c-6.657625050074073-11.096042154666666-13.315251313777777-22.19208430933333-22.19208552296296-31.06891851851852l-6.657625050074073-6.657625050074073c-8.876834209185184-8.876834209185184-22.19208430933333-8.876834209185184-31.06891851851852%200s-8.876834209185184%2022.19208430933333%200%2031.06891851851852l6.657625050074073%206.657625050074073c6.657625050074073%206.657625050074073%2011.096042154666666%2013.315251313777777%2015.53445925925926%2022.19208552296296l2.219209159111111%202.2192079454814815c42.164960673185185%2064.35704498251852%2033.288126464%20122.05646612859258-26.630501413925924%20186.4135111111111-8.876834209185184%208.876834209185184-8.876834209185184%2022.19208430933333%200%2031.06891851851852%204.438417104592592%204.438417104592592%208.876834209185184%206.657625050074073%2015.53445925925926%206.657625050074073%206.657625050074073%200%2011.096042154666666-2.2192079454814815%2015.53445925925926-6.657625050074073%2073.2338791917037-79.89150424177778%2084.32992134637037-162.00221764266664%2031.06891851851852-241.89372309807408z%22%2F%3E%3Cpath%20d%3D%22M836.0044364989628%20292.2983624248889c-6.657625050074073-8.876834209185184-13.315251313777777-15.53445925925926-19.97287636385185-19.97287636385185-8.876834209185184-8.876834209185184-22.19208430933333-8.876834209185184-31.06891851851852%200-8.876834209185184%208.876834209185184-8.876834209185184%2022.19208430933333%200%2031.06891851851852l4.438417104592592%204.438417104592592%2011.096042154666666%2011.096042154666666c11.096042154666666%2015.53445925925926%2024.411293468444445%2028.849710573037036%2035.50733562311111%2046.60337777777777%2084.32992134637037%20126.49488201955555%2066.57625414162963%20248.55134814814815-51.041794882370375%20370.60781306311105-8.876834209185184%208.876834209185184-8.876834209185184%2022.19208430933333%200%2031.06891851851852%204.438417104592592%204.438417104592592%208.876834209185184%206.657625050074073%2015.53445925925926%206.657626263703703%206.657625050074073%200%2011.096042154666666-2.2192079454814815%2015.53445925925926-6.657626263703703%20130.9332991241481-135.37171622874072%20150.90617548799997-281.83947461214814%2057.69941993244444-423.86881710459255-13.315251313777777-19.97287636385185-26.630501413925924-35.50733562311111-37.72654356859259-51.04179366874074zM538.6305014139259%20143.61139488237035c-24.411293468444445-11.096042154666666-55.48021198696296-4.438417104592592-79.89150424177778%2017.75366720474074L290.0791532657778%20305.61361252503707h-79.89150424177778c-59.91862909155555%200-108.74121481481481%2051.041794882370375-108.74121481481481%20108.74121481481481v217.48242962962962c0%2062.13783703703704%2048.822585723259266%20108.74121481481481%20108.74121481481481%20108.74121481481481h68.7954620871111l179.75588606103702%20142.02934249244444c17.75366720474074%2013.315251313777777%2037.72654356859259%2019.97287636385185%2055.480210773333326%2019.972875150222222%208.876834209185184%200%2019.97287636385185-2.2192079454814815%2026.630502627555554-6.657625050074073%2024.411293468444445-11.096042154666666%2037.72654356859259-37.72654356859259%2037.72654356859259-73.2338791917037V219.0644820195556c0-35.50733562311111-13.315251313777777-64.35704498251852-39.9457527277037-75.45308713718518zM534.1920843093333%20824.9083931306667c0%2017.75366720474074-4.438417104592592%2028.849710573037036-13.315250100148146%2033.288127677629625-8.876834209185184%204.438417104592592-22.19208430933333%200-35.50733562311111-8.876834209185184l-190.8519282157037-150.90617548799997h-84.32992134637037c-35.50733562311111%200-64.35704498251852-28.849710573037036-64.35704619614813-64.35704498251852v-217.48242962962962c0-35.50733562311111%2028.849710573037036-64.35704498251852%2064.35704619614813-64.35704619614813h95.42596350103702l179.75588606103702-153.1253834334815c13.315251313777777-11.096042154666666%2024.411293468444445-15.53445925925926%2033.288126464-11.096043368296296%208.876834209185184%204.438417104592592%2015.53445925925926%2017.75366720474074%2015.53445925925926%2035.50733562311111v601.4054940065184z%22%2F%3E%3C%2Fsvg%3E)';
    /**
     * @param glyph 字形本身多大（px）
     * @param box   占位盒子多大（px）——**要跟按钮的 line-height 一致**，否则 flex 子项会把按钮压矮
     */
    const speakerIcon = (glyph, box) => {
      const size = box || glyph;
      return h('span', {
        style: {
          display: 'inline-block',
          flex: '0 0 auto',
          width: size,
          height: size,
          backgroundColor: 'currentColor',
          WebkitMaskImage: SPEAKER_MASK,
          maskImage: SPEAKER_MASK,
          WebkitMaskSize: `${glyph}px ${glyph}px`,
          maskSize: `${glyph}px ${glyph}px`,
          WebkitMaskRepeat: 'no-repeat',
          maskRepeat: 'no-repeat',
          WebkitMaskPosition: 'center',
          maskPosition: 'center',
        },
      });
    };

    /**
     * 提示条（与官方同款）：深色药丸、白字、12px、圆角 8，鼠标一进就出。
     * 做法：监听 document 的 mouseover，只在**我们自己的容器**（`[data-vb-tip-scope]`）里认
     * `title` / `data-vb-tip`；认出来先把 `title` 摘进 `data-vb-tip` 再显示——
     * 摘掉 title 是为了不让系统原生提示条随后再弹一次。
     * 位置：默认在控件上方居中，贴边自动夹住；上方空间不够就翻到下方。
     */
    const TIP_ID = 'voice-breeze-tip';
    function installTip() {
      if (typeof document === 'undefined' || document.getElementById(TIP_ID)) return;
      const tip = document.createElement('div');
      tip.id = TIP_ID;
      tip.setAttribute('role', 'tooltip');
      Object.assign(tip.style, {
        position: 'fixed',
        zIndex: '2147483000',
        padding: '6px 10px',
        borderRadius: '8px',
        background: '#2c2c2e',
        color: '#fff',
        fontSize: '12px',
        lineHeight: '16px',
        fontFamily: 'inherit',
        whiteSpace: 'normal',
        maxWidth: '320px',
        pointerEvents: 'none',
        boxShadow: '0 6px 18px rgba(0, 0, 0, 0.18)',
        opacity: '0',
        transition: 'opacity 80ms ease',
        left: '0',
        top: '0',
      });
      document.body.appendChild(tip);
      let current = null;
      const hide = () => { current = null; tip.style.opacity = '0'; };
      const show = (el, text) => {
        tip.textContent = text;
        // 1.3.24：测量宽高前复位坐标，修复上次停在视口右边缘后下次换行挤压错位的问题
        tip.style.left = '0px';
        tip.style.top = '0px';
        tip.style.opacity = '1';
        const rect = el.getBoundingClientRect();
        const w = tip.offsetWidth;
        const h = tip.offsetHeight;
        let left = rect.left + rect.width / 2 - w / 2;
        left = Math.max(8, Math.min(left, (window.innerWidth || 1024) - w - 8));
        let top = rect.top - h - 6;
        if (top < 8) top = rect.bottom + 6;
        tip.style.left = `${Math.round(left)}px`;
        tip.style.top = `${Math.round(top)}px`;
        current = el;
      };
      const pick = (node) => {
        if (!node || typeof node.closest !== 'function') return null;
        const el = node.closest('[data-vb-tip], [title]');
        if (!el) return null;
        return el.closest('[data-vb-tip-scope]') ? el : null;
      };
      const activate = (target) => {
        const el = pick(target);
        if (!el) { hide(); return; }
        if (el.hasAttribute('title')) {
          el.setAttribute('data-vb-tip', el.getAttribute('title') || '');
          el.removeAttribute('title');
        }
        const text = el.getAttribute('data-vb-tip');
        if (text) show(el, text); else hide();
      };
      document.addEventListener('mouseover', (event) => { activate(event.target); }, true);
      document.addEventListener('mouseout', (event) => {
        if (!current) return;
        const to = event.relatedTarget;
        if (to && current.contains && current.contains(to)) return;
        hide();
      }, true);
      // 1.3.24（A11y）：键盘 Tab 聚焦带提示控件时同样显示深色提示条，失焦或按 Escape 隐藏
      document.addEventListener('focusin', (event) => { activate(event.target); }, true);
      document.addEventListener('focusout', (event) => {
        if (!current) return;
        const to = event.relatedTarget;
        if (to && current.contains && current.contains(to)) return;
        hide();
      }, true);
      document.addEventListener('mousedown', hide, true);
      document.addEventListener('keydown', (event) => {
        if (event && event.key === 'Escape') { hide(); return; }
        hide();
      }, true);
      window.addEventListener('scroll', hide, true);
      window.addEventListener('blur', hide);
    }
    /** 播报模式：模型这轮自己说了就永远优先用它；模式只决定“模型没说时说什么”。 */
    // 四档 = 摘要(原「自动」，短→首句、长→本轮 N 步) / AI 说 /
    // 全文(新增：正文逐字念完，代码块与表格跳过) / 角色扮演。旧的「摘要」档（永远 N 步）已删除。
    // 模式改成**下拉**（与音色同一形态），顺序由用户指定 = AI 说 / 摘要 / 全文 / 角色扮演；
    // 新装插件的默认模式是「AI 说」（宿主 DEFAULTS.fallback = authored）
    const FALLBACK_ORDER = ['authored', 'auto', 'full', 'roleplay'];
    const fallbackLabel = (id) => ({
      auto: t('mode.auto', null, '摘要'),
      authored: t('mode.authored', null, 'AI 说'),
      full: t('mode.full', null, '全文'),
      roleplay: t('mode.roleplay', null, '角色扮演'),
    }[id] || id);
    const fallbackTip = () => t('mode.tip', null, '决定模型的说话模式：摘要只说重点、AI 说会自己总结说什么、全文逐字念完、角色扮演按角色设定说。');
    /** 角色扮演时的朗读方式：脚本照本念 / AI 即兴复述。 */
    const NARRATION_ORDER = ['script', 'adapted'];
    const narrationLabel = (id) => ({
      script: t('narr.script', null, '全文念'),
      adapted: t('narr.adapted', null, 'AI 即兴'),
    }[id] || t('narr.script', null, '全文念'));
    const narrationTip = () => t('narr.tip', null, '全文念：按「旁白：/角色：」切段念全文，不额外花 token；AI 即兴：让 AI 写语气演一遍，可精简、额外花 token。');

    /** 播报强度：一个旋钮同时决定“念多长”和“想多细”。 */
    const STRENGTH_ORDER = ['weak', 'medium', 'strong'];
    const strengthLabel = (id) => ({
      weak: t('strength.weak', null, '弱'),
      medium: t('strength.medium', null, '中'),
      strong: t('strength.strong', null, '强'),
    }[id] || t('strength.medium', null, '中'));
    const strengthTip = () => t('strength.tip', null, '强度越高，AI 提炼语音的质量越高，播放的时长也越久。');

    const S = {
      row: {
        display: 'flex',
        alignItems: 'center',
        // 这一排原来没有 wrap——窗口窄一点时 flex 会把控件横向压扁，
        // 下拉里的中文就被裁掉半个字（「角色扮演」的「演」）。现在窄了换行，不压字。
        flexWrap: 'wrap',
        gap: 8,
        padding: '2px 2px 0',
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        minHeight: 22,
      },
      btn: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        borderRadius: 999,
        padding: '1px 8px',
        fontSize: 11,
        lineHeight: '18px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        flexShrink: 0,   // 与 row 的 flexWrap 配合——宁可换行，也不要压出半个字
      },
      dotOn: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-state-success-primary)' },
      dotIdle: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-state-idle-primary)' },
      dotErr: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-state-error-primary)' },
      label: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '42ch' },
      err: { color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'nowrap' },
      sel: {
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        borderRadius: 999,
        padding: '1px 6px',
        fontSize: 11,
        lineHeight: '18px',
        cursor: 'pointer',
        maxWidth: '18ch',
        fontFamily: 'inherit',
        flexShrink: 0,   // 同上
      },
    };

    /**
     *  UI：操作面板的设计令牌。
     * 面板要"一眼看出层次"，所以字号/边框/间距全部从这里取，不再各写一套：
     *   间距刻度 4 / 8 / 12 / 16；边框 l1（卡片）/ l2（输入框、主分隔）；文字 primary（主要内容）/ secondary（说明）。
     * 只用宿主暴露的主题变量（见 `Theme.listTokens`），不引第三方 UI 库、不引宿主 class。
     */
    const U = {
      gap1: 4,
      gap2: 8,
      gap3: 12,
      gap4: 16,
      radiusCard: 10,
      radiusCtl: 8,
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 12,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        //  UI：卡片要比面板底面深一档，否则"卡片内外的白"完全一样、看不出分区
        background: 'var(--dsw-alias-bg-layer-2)',
        boxSizing: 'border-box',
      },
      cardHead: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 18 },
      cardTitle: {
        fontSize: 12.5,
        fontWeight: 700,
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-primary)',
        flex: '1 1 auto',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      hint: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      hintStrong: { fontSize: 11.5, lineHeight: '17px', color: 'var(--dsw-alias-label-secondary)' },
      divider: { height: 1, background: 'var(--dsw-alias-border-l1)', margin: '2px 0' },
      btn: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        // **简写 + 长写不能混用——`border` 与 `background` 都一样**：
        // 值里带 var() 的简写会被 CSSOM 存成"待替换值"，之后只要再设同组的长写，这条简写就被丢掉；
        // React 在状态切换时又会把"上一次有、这一次没有"的长写清成 ''，于是那只按钮**一条背景声明都不剩**，
        // 回落到浏览器默认的 `background-color: ButtonFace`（浅灰 #efefef）——1px 半透明描边压在这层灰上，
        // 就看成了"没选中的那个边框变深了"。
        // 所以这里一律长写，且两个状态都要把 background-color / background-image 显式给出来。
        borderWidth: 1,
        borderStyle: 'solid',
        borderColor: 'var(--dsw-alias-border-l2)',
        backgroundColor: 'var(--dsw-alias-bg-layer-1)',
        backgroundImage: 'none',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: 8,
        padding: '3px 10px',
        fontSize: 12,
        lineHeight: '18px',
        fontWeight: 500,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        fontFamily: 'inherit',
        // 焦点环默认贴着边框画，圆角看起来会"不贴合"；往外挪 2px 让两者分开（键盘可达性保留）
        outlineOffset: 2,
      },
      btnActive: {
        borderColor: 'var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 700,
      },
      btnPrimary: {
        // 主按钮只在"字重"上区分，形状与 `＋ 加一个角色` 完全一致
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: 8,
        padding: '3px 10px',
        fontSize: 12,
        lineHeight: '18px',
        fontWeight: 700,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        fontFamily: 'inherit',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        outlineOffset: 2,
      },
      btnDanger: {
        borderColor: 'var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-state-error-primary)',
        fontWeight: 600,
      },
      btnTiny: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        borderRadius: 7,
        padding: '1px 7px',
        fontSize: 11,
        lineHeight: '16px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        fontFamily: 'inherit',
        outlineOffset: 2,
      },
      badge: {
        display: 'inline-flex',
        alignItems: 'baseline',
        gap: 5,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 999,
        padding: '2px 9px',
        fontSize: 11,
        lineHeight: '16px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      badgeValue: { color: 'var(--dsw-alias-label-primary)', fontWeight: 700 },
      fieldLabel: { fontSize: 11.5, fontWeight: 700, color: 'var(--dsw-alias-label-primary)' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
    };

    /** 面板里的小组件（不导出，只在本文件的 VoicePanel 里用） */
    // 选中态：**两态都是"卡片同色底 + 1px 浅灰描边"**，
    // 选中只多一层 4% 黑的渐变 + 字重加粗。
    // 关键：两个分支都把 backgroundColor / backgroundImage 显式写全，绝不让 React 去删这两个键——
    // 删了就回落到浏览器默认的 ButtonFace 灰，那才是 X1「未选中按钮边框变深」的真因。
    // backgroundClip: padding-box 让底色止于描边内侧，描边压在卡片白底上，两态边框颜色完全相同。
    const SEG_FILL = 'linear-gradient(var(--dsw-alias-border-l1), var(--dsw-alias-border-l1))';
    const segStyle = (active, extra) => ({
      ...U.btn,
      ...(extra || null),
      backgroundClip: 'padding-box',
      backgroundColor: 'var(--dsw-alias-bg-layer-1)',
      backgroundImage: active ? SEG_FILL : 'none',
      borderColor: 'var(--dsw-alias-border-l2)',
      fontWeight: active ? 700 : 500,
    });
    const panelCtl = (active) => segStyle(active);
    const panelSeg = (active) => segStyle(active, { padding: '3px 12px' });

    /**  期 2：面板里的输入控件（内联样式，客户端零 npm 依赖、不引用宿主 class） */
    const TEXTAREA_STYLE = {
      width: '100%',
      minHeight: 150,
      boxSizing: 'border-box',
      resize: 'vertical',
      padding: 8,
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 12,
      lineHeight: '19px',
    };
    const INPUT_STYLE = {
      flex: 1,
      minWidth: 0,
      boxSizing: 'border-box',
      padding: '4px 8px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 12,
      lineHeight: '18px',
    };

    /**
     * （G2）：生成页的表单初值。
     * 数值一律用字符串存（输入框的中间态就是字符串），提交前再由 `genStyleFromForm()` 洗成数字 ——
     * 这样用户清空某项时不会被 `Number('')===0` 偷偷改成"0"。
     */
    /**
     * 1.2.2：**音色清单的两种形状 → 一种**。
     *
     * 生成页的音色下拉需要 `{id, name}`，而它有两个来源、形状不同：
     *  · `GET /engine` 的 `items` —— **`string[]`**（`voiceProfile().items`，只有 id）；
     *  · `GET /voices`（本机引擎兜底）—— `{id, description}`。
     * 以前只把后者映射了一遍，前者**原样塞进 `genVoices`** —— 于是 `one.id` 是 `undefined`，
     * 三百多个 `<option>` 全是空白，用户看到的就是"一条都没有"（MiniMax 那次 327 条全隐形）。
     * 现在统一走这一个函数：字符串 → `{id:n, name:n}`；对象 → 保 id、name 兜到 id。
     */
    const normVoiceList = (list) => (Array.isArray(list) ? list : [])
      .map((one) => {
        if (typeof one === 'string') return one.trim() ? { id: one.trim(), name: one.trim() } : null;
        if (!one || typeof one !== 'object') return null;
        const id = String(one.id || one.voice_id || '').trim();
        if (!id) return null;
        return { id, name: String(one.name || one.description || id).trim() || id };
      })
      .filter(Boolean);

    const EMPTY_GEN_FORM = {
      text: '',
      name: '',
      // B1（0.98.0）：生成模式。默认 `direction` —— 这正是 0.97.0 生成页的实际行为
      // （音色兜会话音色、`instructions` 有就发），所以默认观感不变，只是现在说清楚了。
      // `auto` 只留给工具不传 mode 的老调用方，不上界面。
      mode: 'direction',
      // B2（0.99.0）：采样参数。**空 = 引擎默认**（引擎的约定是 0 = 用模型默认，所以空不是 0）。
      // `take` 是面板专属：≥2 就按 seed 递增生一串 → 一次抽 N 粒候选。
      // B3（1.0.0）：变声档专用的三个字段 —— `srcName` = 生成列表里的文件名，
      // `srcFile` = 浏览器选中的 File（上传走裸字节，不拼 FormData），`keep` = KEEP MELODY
      srcName: '',
      srcFile: null,
      keep: '0',
      seed: '',
      take: '1',
      // 引导强度（breeze 的 `cfg_scale`）：留空 = 按模式默认（设计 4 / 克隆 1 / 指挥 2.5）
      cfg_scale: '',
      temperature: '',
      top_k: '',
      top_p: '',
      repetition_penalty: '',
      max_new_tokens: '',
      split_chars: '',
      voice: '',
      instructions: '',
      emotion: '',
      soundEffects: '',
      speed: '',
      vol: '',
      pitch: '',
      vmPitch: '',
      vmIntensity: '',
      vmTimbre: '',
      // 多音色混音（`timbreWeights`）。至少两条才写进 style（少于两条在官方那里等于没混）。
      mixes: [],
    };

    /** 1.3.18：引擎页新建表单的完整初始值（避免字段从 undefined 切到 string 触发 React 受控→非受控警告）。 */
    const EMPTY_ENG_FORM = {
      id: '',
      kind: '',
      label: '',
      baseUrl: '',
      model: 'tts-1',
      apiKey: '',
      defaultVoice: '',
      style: {},
      isNew: true,
    };

    /**
     * （G2）：把表单里填过的项拼成 `style` 对象（只带填了的字段）。
     *
     * 规则与宿主 `pickCallStyle()` 一致：空串 = 不传（用厂商/全局默认）；数字必须有限；
     * 调音台三项在 0 时不写（0 在 MiniMax 里等于"不动"，写进去只会让请求多一个字段）。
     * **这里是"少写"而不是"校验"**：越界由宿主 `coerceStyle()` 夹值，不在这边重复一套规则。
     */
    /**
     * B2（0.99.0）：把「高级」区那几个格子转成请求字段。
     * **空字符串一律不发** —— 引擎的约定是 `0` = 用模型默认，而空不是 0：
     * 发了 `0` 与不发等价，但不发更诚实（日志里不会留下"看起来改了什么"的假象）。
     */
    /**
     * B3：表单里的 `mode` 落到"这家真正支持的那几档"上。
     * 渲染和提交必须用**同一个判断**，否则会出现"界面显示变声、实际提交 design"这类错位。
     */
    const genModeOf = (form, caps) => {
      const list = Array.isArray(caps && caps.modes) && caps.modes.length ? caps.modes : ['clone'];
      const want = String((form && form.mode) || 'direction');
      return list.includes(want) ? want : list[list.length - 1];
    };

    const genSamplingFromForm = (form) => {
      const out = {};
      if (String(form.seed ?? '').trim() !== '') out.seed = Number(form.seed);
      // `cfg_scale` 与那六项不归同一个函数（宿主用 `resolveGenMode()` 管它），但"表单 → 请求字段"
      // 这一步只有这里，放一起最不容易漏。
      if (String(form.cfg_scale ?? '').trim() !== '') out.cfg_scale = Number(form.cfg_scale);
      for (const key of ['temperature', 'top_k', 'top_p', 'repetition_penalty', 'max_new_tokens', 'split_chars']) {
        const raw = String(form[key] ?? '').trim();
        if (raw !== '' && Number.isFinite(Number(raw))) out[key] = Number(raw);
      }
      return out;
    };

    const genStyleFromForm = (form) => {
      const src = form && typeof form === 'object' ? form : {};
      const style = {};
      if (String(src.emotion || '').trim()) style.emotion = String(src.emotion).trim();
      for (const key of ['speed', 'vol', 'pitch']) {
        const raw = String(src[key] ?? '').trim();
        if (raw !== '' && Number.isFinite(Number(raw))) style[key] = Number(raw);
      }
      const vm = {};
      for (const [from, to] of [['vmPitch', 'pitch'], ['vmIntensity', 'intensity'], ['vmTimbre', 'timbre']]) {
        const raw = String(src[from] ?? '').trim();
        if (raw !== '' && Number.isFinite(Number(raw)) && Number(raw) !== 0) vm[to] = Number(raw);
      }
      if (String(src.soundEffects || '').trim()) vm.soundEffects = String(src.soundEffects).trim();
      if (Object.keys(vm).length) style.voiceModify = vm;
      // 混音：最多 4 条、权重 1~100；少于两条不写（官方规则，见 `03` §2.9.4 ③）
      const mixes = Array.isArray(src.mixes) ? src.mixes : [];
      const weights = mixes
        .map((one) => ({
          voice_id: String((one && one.voice_id) || '').trim(),
          weight: Math.round(Number(one && one.weight) || 0),
        }))
        .filter((one) => one.voice_id && one.weight > 0)
        .slice(0, 4);
      if (weights.length >= 2) style.timbreWeights = weights;
      return style;
    };

    /**
     * G4b（1.0.8）：**一条 index 记录 → 一份表单**。
     *
     * 以前这段逻辑只长在"模型刚生成过就自动回填"的 `useEffect` 里（G3），
     * 于是「按这条参数再生成」这个按钮要重写一遍同样的映射 —— 两份必然漂。
     * 现在收成这一个纯函数（`function` 声明，提升，不存在 TDZ 问题）：
     * 自动回填、列表里每条上的「拿来再生成」，都调它。
     *
     * 两条容易漏的：
     *  ① 采样六项必须一起回填 —— 它们 1.0.8 才进 index（`generatedEntry` 白名单），
     *     老记录里是 `null`，`num()` 会落成空串（= 引擎默认），比填 0 正确（坑 42）。
     *  ② 变声记录（`genMode:'changer'`）要回填**源与 KEEP MELODY**，否则用户点进来
     *     看到的是一个空的"源音频"格，还得自己去列表里猜刚才用的是哪条。
     */
    function formFromEntry(entry) {
      const one = entry && typeof entry === 'object' ? entry : {};
      const st = one.style && typeof one.style === 'object' ? one.style : {};
      const vm = st.voiceModify && typeof st.voiceModify === 'object' ? st.voiceModify : {};
      const num = (value) => (value === undefined || value === null ? '' : String(value));
      const isChanger = String(one.genMode || '') === 'changer';
      return {
        ...EMPTY_GEN_FORM,
        text: String(one.text || ''),
        name: '',
        mode: String(one.genMode || one.mode || 'direction'),
        seed: num(one.seed),
        cfg_scale: num(one.cfgScale),
        temperature: num(one.temperature),
        top_k: num(one.top_k),
        top_p: num(one.top_p),
        repetition_penalty: num(one.repetition_penalty),
        max_new_tokens: num(one.max_new_tokens),
        split_chars: num(one.split_chars),
        voice: String(one.voice || ''),
        instructions: String(one.instructions || ''),
        emotion: String(st.emotion || ''),
        soundEffects: String(vm.soundEffects || ''),
        speed: num(st.speed),
        vol: num(st.vol),
        pitch: num(st.pitch),
        vmPitch: num(vm.pitch),
        vmIntensity: num(vm.intensity),
        vmTimbre: num(vm.timbre),
        mixes: Array.isArray(st.timbreWeights)
          ? st.timbreWeights.map((m) => ({ voice_id: String(m.voice_id || ''), weight: m.weight }))
          : [],
        // 变声档专用：源文件（`fromFile` 是 1.0.8 才记的，老记录没有 → 空，让用户重选）
        srcName: isChanger ? String(one.fromFile || '') : '',
        srcFile: null,
        keep: isChanger ? num(one.keepAcoustic) || '0' : '0',
      };
    }

    /** 文件大小 → 好读的字符串（列表里显示用） */
    const prettyBytes = (n) => {
      const v = Number(n) || 0;
      if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
      if (v >= 1024) return `${Math.round(v / 1024)} KB`;
      return `${v} B`;
    };

    /** 时长 → `m:ss` / `ss.s 秒` */
    const prettyDuration = (ms) => {
      const total = Math.max(0, Math.round(Number(ms) || 0));
      if (!total) return '';
      if (total < 60000) return t('fmt.seconds', { n: (total / 1000).toFixed(1) }, '{n} 秒');
      const m = Math.floor(total / 60000);
      const s = Math.round((total % 60000) / 1000);
      return t('fmt.minSec', { m, s }, '{m} 分 {s} 秒');
    };

    /**
     *  F7d：音色表的「表格式」视图。
     * 面板里不让人手写 JSON：把 cast.json 解析成行，改完再序列化回去。
     * 两种输入都认（`{characters:[…]}` 与裸数组），跟宿主的 readCast() 一致。
     */
    const parseCastRows = (text) => {
      const source = String(text || '');
      // 空文件＝还没有音色表，是合法状态（宿主的 readCast() 也容忍它），别报"形状不对"
      if (!source.trim()) return { rows: [], error: '' };
      try {
        const parsed = JSON.parse(source.trim());
        const raw = Array.isArray(parsed) ? parsed : parsed?.characters;
        if (!Array.isArray(raw)) {
          return { rows: [], error: t('cast.badShape', null, '这份 cast.json 不是 {"characters": [...]} 的形状，先用「原始 JSON」改一下') };
        }
        return {
          error: '',
          rows: raw.map((item) => ({
            name: String((item && item.name) || ''),
            voice: typeof (item && item.voice) === 'string' ? item.voice : '',
            tone: String((item && item.tone) || ''),
            seed: Number.isFinite(Number(item && item.seed)) ? String(Number(item.seed)) : '',
          })),
        };
      } catch (error) {
        return { rows: [], error: t('cast.badJson', { msg: (error && error.message) || '' }, '不是合法 JSON（{msg}），先用「原始 JSON」改一下') };
      }
    };

    /** 行 → cast.json 文本（只写有值的字段，空行丢弃） */
    const serializeCastRows = (rows) => {
      const characters = (Array.isArray(rows) ? rows : [])
        .filter((row) => String(row && row.name || '').trim())
        .map((row) => {
          const out = { name: String(row.name).trim() };
          const voice = String(row.voice || '').trim();
          const tone = String(row.tone || '').trim();
          if (voice) out.voice = voice;
          if (tone) out.tone = tone;
          const seedText = String(row.seed || '').trim();
          if (seedText && Number.isFinite(Number(seedText))) out.seed = Number(seedText);
          return out;
        });
      return `${JSON.stringify({ characters }, null, 2)}\n`;
    };

    const SELECT_STYLE = {
      flex: 1,
      minWidth: 0,
      boxSizing: 'border-box',
      padding: '4px 8px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 12,
      lineHeight: '18px',
      fontFamily: 'inherit',
    };

    /**
     * **客户端时间线**。只为查"同一段音频被拉了两遍"那类问题——
     * 浏览器侧的 `loadstart` 次数是唯一能分辨"两个元素"还是"同一个元素被重拉"的证据，
     * 而它只活在浏览器里，不回传就永远看不见。一行一条、每播放一段最多 4 行。
     */
    let clientTraceSeq = 0;
    // 1.3.22（P3）：400 ms 合并批报缓冲 + 网络失败静默退避，减少频繁小 POST
    let clogBuf = [];
    let clogTimer = 0;
    let clogBackoffUntil = 0;
    const flushClog = () => {
      clogTimer = 0;
      if (!clogBuf.length) return;
      if (Date.now() < clogBackoffUntil) {
        clogBuf.length = 0;
        return;
      }
      const batch = clogBuf.splice(0, 30);
      try {
        void fetch('/voice-breeze/client-log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ lines: batch }),
        }).then((res) => {
          if (!res || !res.ok) clogBackoffUntil = Date.now() + 5000;
        }).catch(() => {
          clogBackoffUntil = Date.now() + 5000;
        });
      } catch { /* 诊断不该影响播放 */ }
    };
    const clog = (msg) => {
      try {
        const line = String(msg || '').slice(0, 200);
        if (!line || Date.now() < clogBackoffUntil) return;
        if (clogBuf.length >= 30) clogBuf.shift();
        clogBuf.push(line);
        if (clogBuf.length >= 10) {
          if (clogTimer) { clearTimeout(clogTimer); clogTimer = 0; }
          flushClog();
        } else if (!clogTimer) {
          clogTimer = setTimeout(flushClog, 400);
        }
      } catch { /* 诊断不该影响播放 */ }
    };

    const getJson = async (url, init) => {
      try {
        const opts = { credentials: 'same-origin', ...(init || {}) };
        // 1.3.23：字符串 body 未显式声明 content-type 时自动补 application/json，防浏览器默认 text/plain 触发宿主 415
        if (typeof opts.body === 'string' && opts.body.length) {
          const hObj = opts.headers && typeof opts.headers === 'object' ? { ...opts.headers } : {};
          const hasCt = Object.keys(hObj).some((k) => k.toLowerCase() === 'content-type');
          if (!hasCt) {
            hObj['content-type'] = 'application/json';
            opts.headers = hObj;
          }
        }
        const res = await fetch(url, opts);
        if (!res.ok) {
          // 把错误体也带回来（面板要用 `detail` 显示"cast.json 第 3 条没有 name"这类原因）
          let detail = null;
          try { detail = await res.json(); } catch { /* 不是 JSON 就算了 */ }
          return { ok: false, status: res.status, data: detail };
        }
        return { ok: true, status: res.status, data: await res.json() };
      } catch (error) {
        return { ok: false, status: 0, error: String((error && error.message) || error) };
      }
    };


    function VoiceBreeze(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : '';
      // 宿主状态提到共享仓（store），dock 与操作面板共用同一份；下面保留同名别名，原有逻辑不用改。
      const shared = useStore();
      const state = shared.state;
      const voices = shared.voices;
      const setState = (next) => store.setState(next);
      const dockRef = useRef(null);
      const setVoices = (next) => store.setVoices(next);
      if (sessionId && store.sessionId !== sessionId) store.sessionId = sessionId;
      const [now, setNow] = useState('');
      const [blocked, setBlocked] = useState(false);
      const [isPlaying, setIsPlaying] = useState(false);
      /** 播放状态同时推给总线：消息尾部的 🔊 靠它切换成 ⏹。 */
      const markPlaying = useCallback((value, messageId) => {
        setIsPlaying(value);
        bus.setState({ playing: !!value, activeMessageId: value ? String(messageId || '') : '' });
      }, []);
      const diag = shared.diag;
      const setDiag = (text) => store.setDiag(text);

      const since = useRef(null);
      const queue = useRef([]);
      const playing = useRef(false);
      const audio = useRef(null);
      const alive = useRef(true);
      const pumpRef = useRef(null);
      const lastItem = useRef(null);
      const stopFlag = useRef(false);
      /*
       * 1.3.17（任务 9）：播放代际令牌。`stop()` / `runGroup()` 开场各 +1，播放链路里每个 await 之后都拿开场时的值对一下，
       * 对不上 = 已被新一轮取代，旧链路立刻收手（不推进队列、不碰按钮状态、不出声）。
       * `abortCurrentRef` 存"当前这一段等待/播放的取消函数"：调用即移除监听、清空 `<audio>`、并把挂着的 Promise 全部 resolve，
       * 这样即使录音静音（`el.paused === true`）时点停止，`playOne()` 也会立刻返回 'stopped'，生成页的 `submitLock` 不会死锁。
       */
      const playTokenRef = useRef(0);
      const abortCurrentRef = useRef(null);
      /** 最新的 `stop`（`stop` 定义在后面；sessionId effect 的 cleanup 要拿到最新的那份） */
      const stopRef = useRef(null);

      /*
       * F8（1.3.13）：唤醒的三条 effect —— 开关、闸门、状态点。
       *
       * 都在组件顶层（早退之前），并且**只调模块级函数**，不在这里取 ctx（S1 探针见过挂载期 ctx 为 null）。
       */
      const isPlayingRef = useRef(false);
      const micPaused = useRef(false);   // 最终是否静音（两个来源的并集）
      const pausedByMic = useRef(false); // 1.3.18：显式记录"因录音暂停的音频"，修复 currentTime===0 时不续播
      const recActive = useRef(false);   // 这一侧观察到的"输入条在录音"
      const hostMuted = useRef(false);   // 宿主下发的（`POST /state {micMuteMs}`；没有信号源时恒 false）
      const updateWakeGate = () => {
        const nextGate = Boolean(isPlayingRef.current) || Boolean(hostMuted.current) || Boolean(recActive.current);
        wake.gate = nextGate;
        if (nextGate && (wake.phase === 'listen' || wake.phase === 'tail')) {
          wakeAbort('gated');
        }
      };

      const [wakePhase, setWakePhase] = useState(wake.phase || 'off');
      // **每次渲染都重挂**：dock 会随会话切换重挂，旧闭包的 setter 指向已卸载组件（再也不会亮）
      wake.onPhase = (next) => setWakePhase(next);
      const wakeEnabled = Boolean(state.wake && state.wake.enabled);
      useEffect(() => {
        if (wakeEnabled) void wakeStart();
        else wakeStop();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [wakeEnabled]);
      useEffect(() => {
        isPlayingRef.current = Boolean(isPlaying);
        hostMuted.current = Boolean(state.micMuted);
        // 拍板第 4 条：**播报期间与录音期间不听**，gate 变真时若正在收话立即作废。
        updateWakeGate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [isPlaying, state.micMuted]);
      /*
       * 1.3.14：**模型没装就不许开麦**。
       * `wakeStart()` 里那道守卫只在"开关变化"那一刻求值，而刷新页面是**先挂载、后拿到 `/state`** ——
       * 那会儿 `wakeStatus` 还没到，守卫等于没判 → 麦开了、绿点亮着，而宿主每片都回"没听成"。
       * 这里再兜一次：一旦确认 `installed === false`，把已开的麦收回、点变红。
       */
      const wakeMissing = Boolean(state.wakeStatus && state.wakeStatus.installed === false);
      const wakeHostReady = Boolean(state.wakeStatus && state.wakeStatus.ready);
      useEffect(() => {
        if (wakeMissing) {
          if (wake.active) wakeStop();
          wakeSetPhase('error', t('wake.modelMissing', null, '唤醒模型没装'));
          return;
        }
        /*
         * 反过来也要管：模型**装回来了**（`installed` 由 false 变 true）或宿主 KWS 恢复就绪时自己恢复。
         */
        if (wakeEnabled && !wake.active && wake.phase === 'error') {
          void wakeStart();
        } else if (wakeEnabled && wake.active && wakeHostReady && wake.phase === 'error') {
          wake.nextProbeAt = 0;
          wakeSetPhase('idle', '');
        }
      }, [wakeMissing, wakeHostReady, wakeEnabled]);
      useEffect(() => () => { wakeStop(); }, []);


      // 播报音量变了就地生效——正在播的那一段也立刻跟着变，不用等下一段。
      useEffect(() => {
        const el = audio.current;
        if (!el) return;
        try { el.volume = volumeRatio(state.volume); } catch { /* 已卸载 */ }
      }, [state.volume]);

      // 1.3.9（F2）：手动静音（面板按钮）走 `POST /state`，返回就把 store 刷新 —— 这里立刻停/续，
      // 不用等下一次 `/pending` 轮询（按钮要"点了就停"，等半秒会被当成没反应）。
      useEffect(() => {
        if (typeof state.micMuted === 'boolean') applyMicMute(state.micMuted);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [state.micMuted]);

      /** 等 <audio> 攒够 N 秒音频再开播：避免流式播放中途垫底/重载。N 由 playOne 按“底数 + 时长加码”算出来。 */
      async function waitBuffered(el, seconds, hook) {
        if (!(seconds > 0)) return;
        const enough = () => {
          try {
            const ranges = el.buffered;
            if (ranges && ranges.length) {
              const end = ranges.end(ranges.length - 1);
              if (end >= seconds) return true;
              // 整条音频本来就比目标短（例如缓存命中、短句），攒到头就算够
              if (Number.isFinite(el.duration) && el.duration > 0 && end >= el.duration - 0.15) return true;
            }
          } catch { /* 忽略 */ }
          return false;
        };
        if (enough()) return;
        await new Promise((resolve) => {
          let timer = null;
          const cleanup = () => {
            el.removeEventListener('progress', check);
            el.removeEventListener('loadeddata', check);
            el.removeEventListener('canplay', check);
            if (timer) clearTimeout(timer);
          };
          const finish = () => { cleanup(); resolve(); };
          const check = () => { if (enough()) finish(); };
          el.addEventListener('progress', check);
          el.addEventListener('loadeddata', check);
          el.addEventListener('canplay', check);
          timer = setTimeout(finish, Math.max(2500, seconds * 2000));
          // 任务 9：把取消函数交给调用方（abort 时立即解除等待）
          if (typeof hook === 'function') hook(finish);
        });
      }

      /**
       * 1.3.11（F2 重做）：**录音时静音**（客户端这一半）—— **常驻生效，没有开关、没有按钮**。
       *
       * 为什么重做：1.3.9 让宿主去"猜"录音（订阅会话事件、`type` 命中 voice-input/recording/asr 就静音）。
       * 实机上 DSH 的语音输入是**纯客户端插件**（`dsh-experimental-client-ui-voice-input` —— MediaRecorder 在渲染进程里录，
       * 录完才走 `remote.speech.transcribe`），**一条宿主可见的事件都不发**：`events.log` 里 `mic:mute` 零条，
       * 那条路从来没触发过。所以改成在**这一侧**看：DSH 输入条在录音活动时，把活动区从 `<hash>_activity`
       * 换成 `<hash>_activityExpanded`，父层同时挂 `<hash>_trailingActive`。
       * **我们只读 class、不改它、也不碰录音插件的任何节点**；认不出（没装插件 / DSH 改了类名）→ 什么都不做，绝不报错。
       *
       * 静音只 `pause()` 正在播的那一段：**不丢条目、不重新合成**，恢复后从原位置接着念；
       * 还在队列里没开播的，等解除再播（`playOne` 里那道闸门）。
       */
      function syncMicMute() {
        const next = recActive.current || hostMuted.current;
        updateWakeGate();
        if (micPaused.current === next) return;
        micPaused.current = next;
        try { clog(`mic:${next ? 'pause' : 'resume'} rec=${recActive.current ? 1 : 0} host=${hostMuted.current ? 1 : 0}`); } catch { /* 时间线不该影响播报 */ }
        const el = audio.current;
        if (!el) {
          if (!next) pausedByMic.current = false;
          return;
        }
        try {
          if (next && !el.paused && !el.ended) {
            el.pause();
            pausedByMic.current = true;
            setDiag(t('dock.micPause', null, '🎤 你在录音，先闭一下嘴（说完自动接着念）'));
          } else if (!next && pausedByMic.current) {
            pausedByMic.current = false;
            if (el.paused && !el.ended) {
              void el.play().then(() => {
                setDiag('');
              }).catch((err) => {
                if (err && err.name === 'NotAllowedError') {
                  setBlocked(true);
                  setDiag(t('dock.resumeBlocked', null, '🔇 浏览器拦下了续播 · 点一下播放按钮'));
                }
              });
            } else {
              setDiag('');
            }
          }
        } catch { /* 静音失败不影响播报 */ }
      }
      function applyMicMute(muted) {
        hostMuted.current = Boolean(muted);
        syncMicMute();
      }
      /**
       * 观察输入条的活动区：出现 `<hash>_activityExpanded`（或父层 `_trailingActive`）= 正在录音。
       * 用 MutationObserver + 150 ms 合并，只扫 class 属性；600 ms 宽限避免切段/转写瞬间抖动当成"说完了"。
       */
      useEffect(() => {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
        let disposed = false;
        let timer = 0;
        let offTimer = 0;
        // 1.3.22（P3）：优先挂载在离 Dock 最近的输入框/composer 根容器上，找不到再退回 document.body
        const findComposerRoot = () => {
          try {
            let cur = dockRef.current && dockRef.current.parentElement;
            for (let depth = 0; cur && depth < 6; depth += 1, cur = cur.parentElement) {
              if (cur === document.body || cur === document.documentElement) break;
              if (cur.querySelector('textarea, [contenteditable="true"], [class*="_activityExpanded"], [class*="_trailingActive"]')) {
                return cur;
              }
            }
          } catch { /* ignore */ }
          return document.body;
        };
        const root = findComposerRoot();
        const hit = () => {
          try {
            const scope = (root && root.isConnected) ? root : document;
            return Boolean(scope.querySelector('[class*="_activityExpanded"], [class*="_trailingActive"]'));
          } catch { return false; }
        };
        const settle = () => {
          if (disposed) return;
          if (hit()) {
            if (offTimer) { clearTimeout(offTimer); offTimer = 0; }
            if (!recActive.current) { recActive.current = true; syncMicMute(); }
            return;
          }
          if (!recActive.current || offTimer) return;
          offTimer = setTimeout(() => {
            offTimer = 0;
            if (disposed || hit()) return;
            recActive.current = false;
            syncMicMute();
          }, 600);
        };
        const observer = new MutationObserver(() => {
          if (timer) return;
          timer = setTimeout(() => { timer = 0; settle(); }, 150);
        });
        try {
          observer.observe(root || document.body, { attributes: true, attributeFilter: ['class'], subtree: true });
        } catch { return undefined; }
        settle();
        return () => {
          disposed = true;
          if (timer) clearTimeout(timer);
          if (offTimer) clearTimeout(offTimer);
          try { observer.disconnect(); } catch { /* 已卸载 */ }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      /** 气口段：静默等待 ms，可被「停止」打断。 */
      function quietWait(ms, hook) {
        const total = Math.max(200, Math.min(30000, Number(ms) || 0));
        return new Promise((resolve) => {
          const started = Date.now();
          const done = () => { clearInterval(timer); resolve(); };
          const timer = setInterval(() => {
            if (!alive.current || stopFlag.current || Date.now() - started >= total) done();
          }, 100);
          // 任务 9：可取消。没传 hook 就直接挂到 `abortCurrentRef`（pump 的气口段）
          if (typeof hook === 'function') hook(done);
          else abortCurrentRef.current = done;
        });
      }

      /** 任务 9：可被 `stop()` / `runGroup()` 立即打断的定时等待（段间气口）。 */
      function sleepAbortable(ms) {
        return new Promise((resolve) => {
          let timer = 0;
          const done = () => {
            clearTimeout(timer);
            if (abortCurrentRef.current === done) abortCurrentRef.current = null;
            resolve();
          };
          timer = setTimeout(done, ms);
          abortCurrentRef.current = done;
        });
      }

      /** 播一条：等缓冲、播放、等结束。失败会把条目塞回队列并返回 false。 */
      async function playOne(item, ownerToken) {
        // 任务 9：代际。调用方（pump / runGroup）传自己开场的令牌；没传就取当前值。
        const token = ownerToken === undefined ? playTokenRef.current : ownerToken;
        if (token !== playTokenRef.current) return 'stopped';
        setNow(item.text || '');
        const el = new Audio(item.url);
        el.preload = 'auto';
        const listeners = [];
        const on = (evt, fn) => { el.addEventListener(evt, fn); listeners.push([evt, fn]); };
        let aborted = false;
        let cancelWait = null;   // 当前挂着的那一段等待的取消函数（waitBuffered / micPaused 等待 / 等播完）
        const isStale = () => aborted || token !== playTokenRef.current;
        const abortPlay = () => {
          if (aborted) return;
          aborted = true;
          // 先摘监听再清 src：否则 load() 触发的 abort/emptied/error 会被误报成"播失败"
          for (const [evt, fn] of listeners) { try { el.removeEventListener(evt, fn); } catch { /* 忽略 */ } }
          listeners.length = 0;
          el.onended = null; el.onerror = null; el.onpause = null;
          try { el.pause(); } catch { /* 忽略 */ }
          // removeAttribute 而不是 `src = ''`：后者会产生一条 MEDIA_ELEMENT_ERROR
          try { el.removeAttribute('src'); el.load(); } catch { /* 忽略 */ }
          const cancel = cancelWait;
          cancelWait = null;
          try { if (cancel) cancel(); } catch { /* 忽略 */ }
        };
        abortCurrentRef.current = abortPlay;
        /** 所有出口统一走这里：释放槽位；被取代了（令牌对不上）就不碰 now，免得误清新一轮的字幕。 */
        const leave = (status) => {
          if (abortCurrentRef.current === abortPlay) abortCurrentRef.current = null;
          if (audio.current === el) {
            audio.current = null;
            pausedByMic.current = false;
          }
          if (token === playTokenRef.current) setNow('');
          return status;
        };
        // 时间线。`loadstart` 是浏览器"真的去拉这个 URL"的那一刻——
        // 同一个元素上出现两次 = 浏览器自己重拉；出现两个元素序号 = 队列里有两份。
        const traceNo = (clientTraceSeq += 1);
        const shortId = String(item.id || el.src.split('/').pop() || '').slice(0, 16);
        let how = 'ended';
        clog(`play#${traceNo} id=${shortId} chars=${item.chars || 0}`);
        on('loadstart', () => clog(`loadstart#${traceNo} id=${shortId}`));
        /*
         * 2026-11-18：**播放器这一侧到底发生了什么**。
         *
         * 只记 `play/loadstart/end` 是不够的 —— 用户报"读到一半刺啦"，而日志里只有一条 `end`。
         * 现在把媒体元素的每个状态转折都记下来（带 `currentTime` 与已缓冲到的秒数）：
         *  · `loadedmetadata` / `duration` → 浏览器认为这条音频多长（和盘上字节对不上就是容器问题）；
         *  · `waiting` / `stalled` → 断供（这就是"刺啦 + 变长"的那一段）；
         *  · `suspend` / `abort` / `emptied` → 媒体栈自己重置了资源（与宿主 `audio:abort` 对照看）；
         *  · `error` → 解码失败的 code（MEDIA_ERR_DECODE = 3 就是"读不懂这段数据"）；
         *  · `seeked` → 有人跳读了。
         * 这些行只在播放期出现，量很小；排查时是唯一能说明"用户当时听到了什么"的证据。
         */
        const at = () => {
          try {
            const b = el.buffered;
            const bufferedTo = b && b.length ? b.end(b.length - 1) : 0;
            return `t=${Number(el.currentTime || 0).toFixed(2)} dur=${Number.isFinite(el.duration) ? Number(el.duration).toFixed(2) : '?'} buf=${Number(bufferedTo || 0).toFixed(2)}`;
          } catch { return 't=?'; }
        };
        for (const [evt, label] of [
          ['loadedmetadata', 'meta'],
          ['canplay', 'canplay'],
          ['playing', 'playing'],
          ['waiting', 'waiting'],
          ['stalled', 'stalled'],
          ['suspend', 'suspend'],
          ['abort', 'abort'],
          ['emptied', 'emptied'],
          ['seeked', 'seeked'],
        ]) {
          on(evt, () => clog(`${label}#${traceNo} id=${shortId} ${at()}`));
        }
        on('error', () => {
          const code = el.error ? el.error.code : '?';
          const msg = el.error && el.error.message ? String(el.error.message).slice(0, 60) : '';
          clog(`mediaerror#${traceNo} id=${shortId} code=${code} ${msg} ${at()}`);
        });
        // 音量取**模块级 store 的当前值**，不取这次渲染的快照。
        // 轮询那条路每次都调最新的 pump（`pumpRef.current = pump`），所以一直是对的；
        // 重播走的是 `bus.attach` 时注册的那一份 `runGroup → playOne` 闭包（依赖没变就不会重建），
        // 里面的 `state` 停在注册那一刻——报"拖到 30% 后重播还是旧音量"就是它。
        el.volume = volumeRatio(store.state.volume);
        audio.current = el;
        const wantBuffer = Number(state.bufferSeconds);
        const baseSec = Number.isFinite(wantBuffer) && wantBuffer >= 0 ? wantBuffer : 2;
        // 预缓冲 = 底数 + 按本条**预计音频时长**加码（中文 TTS ≈4.2 字/秒，取保守值）。
        // 为什么不能定死：流式播放一旦"生成慢于播放"（GPU 被游戏抢占时 <1×），
        // 垫底时刻 ≈ B/(1−r)。固定 2 s 在 r=0.8 时只够撑 10 s 音频，长句必然句中卡顿；
        // 按长度加码能把长句的余量拉长，但**治本要靠把长句切成小片让生成和播放并行**。
        const estSec = (Number(item && item.chars) || 0) / 4.2;
        const wantSec = Math.min(Math.max(baseSec, 0.5 + estSec * 0.15), 4);
        await waitBuffered(el, wantSec, (fn) => { cancelWait = fn; });
        cancelWait = null;
        if (isStale()) { abortPlay(); return leave('stopped'); }
        if (!alive.current) {
          if (audio.current === el) audio.current = null;
          setNow('');
          abortPlay();
          return leave('stopped');
        }
        // 1.3.11：**静音期间不要把下一段开起来** —— 以前只 pause 当前段，队列里的下一段照播，
        // 于是"录音时静音"在最常见的场景（上一句刚念完、下一句刚入账）等于没做。
        // 1.3.17：等待挂了取消函数 + 令牌校验，`stop()` 不再需要等这 150 ms 轮询才能醒。
        while (micPaused.current && alive.current && !stopFlag.current) {
          await quietWait(150, (fn) => { cancelWait = fn; });
          cancelWait = null;
          if (isStale()) break;   // runGroup 会把 stopFlag 复位，所以代际必须在循环里自己校验
          if (el.ended && !el.paused) break;
        }
        if (!alive.current || stopFlag.current || isStale()) {
          abortPlay();
          return leave('stopped');
        }
        try {
          await el.play();
          if (isStale()) { abortPlay(); return leave('stopped'); }
          setBlocked(false);
        } catch (error) {
          // 1.3.17：abort 触发的 load() 会让挂起中的 play() 以 AbortError 拒绝 —— 那不是播放失败
          if (isStale()) { abortPlay(); return leave('stopped'); }
          if (audio.current === el) audio.current = null;
          setNow('');
          if (stopFlag.current || !alive.current) return leave('stopped');
          /*
           * 1.3.1：**别把浏览器原话糊到用户脸上**。
           * 1.3.16：只有确实是自动播放拦截（无 media error 且 NotAllowedError）才设 blocked 并返回 'blocked'，
           * 404/解码错误返回 'error'（不进 blocked，也不重入队避免毒丸死循环）。
           */
          const mediaCode = el.error ? el.error.code : 0;
          if (!el.error && error && error.name === 'NotAllowedError') {
            setBlocked(true);
            setDiag(t('dock.autoplayBlocked', null, '🔇 浏览器拦下了这次自动播放 · 点一下播放按钮'));
            return leave('blocked');
          }
          setDiag(mediaCode === 4
            ? t('dock.audioGone', null, '🔇 这段语音已经不在了（账目过期或服务重启过）· 去「生成」页或历史里再听一次')
            : mediaCode
              ? t('dock.playFailMedia', { code: mediaCode }, '🔇 这段播不了（media {code}）· 点重播再试一次')
              : t('dock.playFailErr', { name: (error && error.name) || 'play error' }, '🔇 这段播不了（{name}）· 点重播再试一次'));
          return leave('error');
        }
        await new Promise((resolve) => {
          // 任务 9：abort 时直接 resolve（静音 pause 状态下不会再有 pause 事件，以前就卡死在这）
          cancelWait = () => { how = 'aborted'; resolve(); };
          el.onended = resolve;
          el.onerror = () => {
            // **合成失败不再是静音的黑洞**。以前这一段被 'error' 直接当"播完了"，
            // 界面上只留一句"已念"。现在至少留一句话 + 日志。
            how = 'error';
            const raw = el.error ? el.error.code : 0;
            const code = el.error ? `media ${el.error.code}` : 'unknown';
            clog(`error#${traceNo} id=${shortId} ${code}`);
            /*
             * 1.2.4：**别把所有播放失败都说成"没合成成功"**。
             * `code 4`（DEMUXER_ERROR_COULD_NOT_OPEN）几乎总是"这个 id 服务器上已经没有"
             * （账目过期 / 服务重启过）—— 那时"点重播再试一次"还是同一个 id，照样失败，
             * 等于让用户白点。`code 3`（DECODE）才是数据本身坏。
             */
            setDiag(raw === 4
              ? t('dock.audioGone', null, '🔇 这段语音已经不在了（账目过期或服务重启过）· 去「生成」页或历史里再听一次')
              : t('dock.synthFail', { code }, '🔇 这段没合成成功（{code}）· 点重播再试一次'));
            resolve();
          };
          el.onpause = () => { if (stopFlag.current) { how = 'paused'; resolve(); } };
        });
        cancelWait = null;
        clog(`end#${traceNo} id=${shortId} ${how}`);
        if (isStale() || how === 'aborted') { abortPlay(); return leave('stopped'); }
        leave('ended');
        if (how === 'error') return 'error';
        if (how === 'paused' || stopFlag.current || !alive.current) return 'stopped';
        return 'ended';
      }

      async function pump() {
        if (playing.current || !alive.current) return;
        const item = queue.current.shift();
        if (!item) {
          setNow('');
          return;
        }
        const token = playTokenRef.current;
        stopFlag.current = false;
        playing.current = true;
        markPlaying(true);
        // 气口段——没有音频，只是静音等待（[停顿N秒] 由宿主切成这种条目）
        if (item.pauseMs) {
          setNow(t('dock.pause', { sec: (Number(item.pauseMs) / 1000).toFixed(1) }, '（气口 {sec} 秒）'));
          await quietWait(item.pauseMs);
          // 任务 9：被 stop()/runGroup() 取代了就别碰按钮状态（新一轮自己管）
          if (token !== playTokenRef.current) return;
          playing.current = false;
          markPlaying(false);
          setNow('');
          if (!alive.current || stopFlag.current) return;
          void pump();
          return;
        }
        lastItem.current = { url: item.url, text: item.text || '', turn: item.turn };
        const status = await playOne(item, token);
        if (token !== playTokenRef.current) return;
        playing.current = false;
        markPlaying(false);
        if (status === 'blocked') {
          // play() 被自动播放策略拒了：塞回队首，等用户点一下页面（unlock 会重新 pump），
          // 否则这一段会永久丢失，听感就是"跳段"。
          if (alive.current) queue.current.unshift(item);
          return;
        }
        if (status === 'stopped' || !alive.current) return;
        /*
         * 多段播报之间留气口：队列里还有下一段时，先静默 gapMs 再念。
         *
         * T5：**同一段的续片不插气口**。宿主把一段长文本切成几片
         * （`pieceGroup` 相同），那几片本来就是一句话的不同部分 —— 每片之间插 500 ms
         * 会把"抗卡顿"变成"一句一顿"，比原来的卡顿更难听。所以只在"换段"时留气口。
         */
        if (status === 'ended' && queue.current.length) {
          const next = queue.current[0];
          const sameGroup = Boolean(item.pieceGroup) && next && next.pieceGroup === item.pieceGroup;
          const gap = sameGroup ? 0 : Number(state.segmentGapMs);
          if (gap > 0) {
            await sleepAbortable(Number.isFinite(gap) && gap >= 0 ? gap : 1200);
            if (!alive.current || token !== playTokenRef.current) return;
          }
        }
        void pump();
      }
      pumpRef.current = pump;

      // 这三个动作都提到模块级 `api` 了（操作面板要用同一套），组件里只留稳定引用，
      // 避免 dock 与面板各写一份、各自刷新各自的缓存。
      const refresh = useCallback(async () => { await api.refresh(); }, []);
      const loadVoices = useCallback(async () => {
        // 1.3.22（P3）：云端引擎音色来自 /state.engine.items，跳过无意义的本机 /voice-breeze/voices 轮询
        const eng = store.state && store.state.engine;
        if (eng && eng.kind && eng.kind !== 'breeze') return;
        await api.loadVoices();
      }, []);
      const pickVoice = useCallback(async (voice) => { await api.pickVoice(voice); }, []);

      useEffect(() => {
        alive.current = true;
        void refresh();
        void loadVoices();
        return () => {
          alive.current = false;
          if (audio.current) {
            try { audio.current.pause(); } catch { /* 已卸载 */ }
            audio.current = null;
          }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [refresh]);

      useEffect(() => {
        if (!sessionId) return undefined;
        since.current = null;
        queue.current = [];
        playing.current = false;
        let stop = false;
        // 1.3.17（任务 9）：`/pending` 轮询挂 AbortController；切会话时 cleanup 里 abort + stop()，
        // 旧会话的响应再晚到也不能污染新会话的游标与队列（`getJson` 的 init 原样透传给 fetch，所以 `signal` 直接支持）。
        let aborted = false;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let ticking = false; // 并发闸门，避免两个 tick 用同一个 since 拿回同一批
        if (pollSeen.session !== sessionId) {
          pollSeen.session = sessionId;
          pollSeen.ids.clear();
        }

        const tick = async () => {
          if (stop || ticking) return;
          ticking = true;
          try {
            const result = await getJson(
              `/voice-breeze/pending?session=${encodeURIComponent(sessionId)}${since.current === null ? '' : `&since=${since.current}`}`,
              controller ? { signal: controller.signal } : undefined,
            );
            if (aborted || !alive.current) return;
            if (!result.ok) {
              if (alive.current) setDiag(`pending ${result.status || 'ERR'}`);
              return;
            }
            const data = result.data;
            // 1.3.9（F2）：静音窗口随每次轮询下发 —— **必须在"没有新条目就 return"之前处理**
            // （安静的时候恰恰是用户正在说话的时候，那会儿队列是空的）
            if (data && typeof data.micMuted === 'boolean') applyMicMute(data.micMuted);
            if (since.current === null) {
              // 首次只同步游标：刷新页面不重播历史
              since.current = typeof data.seq === 'number' ? data.seq : 0;
              return;
            }
            if (typeof data.seq === 'number' && data.seq > since.current) since.current = data.seq;
            if (String(store.diag || '').startsWith('pending')) setDiag('');
            const items = Array.isArray(data.items) ? data.items : [];
            if (!items.length) return;
            // 按 id 去重——同一个账目只会进队列一次（并发 tick / 重复响应都挡在这里）
            const fresh = [];
            for (const item of items) {
              const id = item && item.id ? String(item.id) : '';
              if (id && pollSeen.ids.has(id)) continue;
              if (id) pollSeen.ids.add(id);
              fresh.push(item);
            }
            // 容量保护：超长会话也不让这个集合无限长（清掉只影响很久以前的 id，早已播过）
            if (pollSeen.ids.size > 2000) pollSeen.ids.clear();
            if (!fresh.length) return;
            // 队列**不再丢段**。角色扮演 / 念全文可能一轮几十段，
            // 丢最早的一段听感就是"跳段"，比慢一点严重得多。队列里只是元数据，攒着不占什么。
            for (const item of fresh) queue.current.push(item);
            void pumpRef.current?.();
          } finally {
            ticking = false;
          }
        };

        const timer = setInterval(() => { void tick(); }, POLL_MS);
        void tick();
        return () => {
          stop = true;
          aborted = true;
          try { if (controller) controller.abort(); } catch { /* 忽略 */ }
          clearInterval(timer);
          // 切会话 / 卸载：旧会话的声音和队列一律收掉（stop 定义在后面，经 `stopRef` 拿最新的那份）
          try { if (stopRef.current) stopRef.current(); } catch { /* 忽略 */ }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId]);

      useEffect(() => {
        // 状态与声音库都要周期性刷新：端点可能是「插件后台拉起来的」，
        // 页面在端点还没起来时加载过一次就再也不会自动重试，会一直显示「未启动」「音色名(缺失)」。
        const timer = setInterval(() => {
          void refresh();
          void loadVoices();
        }, 4000);
        return () => clearInterval(timer);
      }, [refresh, loadVoices]);

      useEffect(() => {
        if (!state.starting) return undefined;
        const timer = setInterval(() => {
          void refresh();
          void loadVoices();
        }, 2000);
        return () => clearInterval(timer);
      }, [state.starting, refresh, loadVoices]);

      useEffect(() => {
        if (!blocked) return undefined;
        const unlock = () => {
          setBlocked(false);
          setDiag('');
          void pumpRef.current?.();
        };
        window.addEventListener('pointerdown', unlock, true);
        return () => window.removeEventListener('pointerdown', unlock, true);
      }, [blocked]);

      /**
       * 重播最新一轮：不是最后一条，而是**同一 turn 的全部段**（两段播报、角色扮演三段都会一起放）。
       * 优先问 Host 要本会话的全部账目（带 turn 分组），拿不到再退回本地记住的那条。
       */
      /** 把一组账目按顺序放完（dock 的重播与消息尾部的 🔊 共用）。 */
      const runGroup = useCallback(async (group, messageId) => {
        const list = Array.isArray(group) ? group : [];
        if (!list.length) return;
        // 任务 9：开场换代际并打断前一条链路（静音等待 / 气口 / 正在播的那一段），永远不会新旧两条同时发声
        playTokenRef.current += 1;
        const token = playTokenRef.current;
        { const abort = abortCurrentRef.current; abortCurrentRef.current = null; try { if (abort) abort(); } catch { /* 忽略 */ } }
        try { if (audio.current) audio.current.pause(); } catch { /* 忽略 */ }
        stopFlag.current = false;
        playing.current = true;
        markPlaying(true, messageId);
        setBlocked(false);
        setDiag('');
        let played = 0;
        let failed = 0;
        for (let index = 0; index < list.length; index += 1) {
          if (!alive.current || stopFlag.current) break;
          if (token !== playTokenRef.current) return { played, failed, stopped: true };
          if (list[index].pauseMs) {
            setNow(t('dock.pause', { sec: (Number(list[index].pauseMs) / 1000).toFixed(1) }, '（气口 {sec} 秒）'));
            await quietWait(list[index].pauseMs);
            if (token !== playTokenRef.current) return { played, failed, stopped: true };
            setNow('');
            continue;
          }
          const status = await playOne(list[index], token);
          if (token !== playTokenRef.current) return { played, failed, stopped: true };
          if (status !== 'ended' || stopFlag.current) {
            if (status !== 'stopped' && !stopFlag.current) failed += 1;
            break;
          }
          played += 1;
          if (index < list.length - 1) {
            const gap = Number(state.segmentGapMs);
            await sleepAbortable(Number.isFinite(gap) && gap >= 0 ? gap : 300);
            if (token !== playTokenRef.current) return { played, failed, stopped: true };
          }
        }
        playing.current = false;
        markPlaying(false);
        /*
         * 1.3.2：**把结果回给调用方**。
         *
         * 以前这里什么都不返回，于是"面板生成完那一行"没法知道播没播完（只能写死"正在播…"）。
         * `stopped` 与 `failed` 要分开：用户亲手停的不算失败，失败也不该被说成"播放完毕"。
         */
        return { played, failed, stopped: stopFlag.current === true };
      }, [markPlaying, state.segmentGapMs]);

      /**
       * 重播最新一轮：不是最后一条，而是**同一 turn 的全部段**（两段播报、角色扮演三段都会一起放）。
       * 优先问 Host 要本会话的全部账目（带 turn 分组），拿不到再退回本地记住的那条。
       */
      const replay = useCallback(async () => {
        /*
         * 1.2.4：**问宿主要"最新一轮播报"，不再自己从账目里猜**。
         *
         * 老写法取 `/pending?since=0` 的**最后一条**，再按它的 `turn` 分组。
         * 可账目里还混着面板生成的音频（`kind:'gen'`，`turn` 常常是 0 —— 它不属于任何回合），
         * 于是"重播最新一轮"变成"把 turn=0 的全部音频从头放一遍"：
         * 用户听到的是自己生成过的十几条依次播，最后还因为某条已被淘汰而 404 报红。
         */
        let group = [];
        if (sessionId) {
          const result = await getJson(`/voice-breeze/replay?session=${encodeURIComponent(sessionId)}`);
          if (result.ok && Array.isArray(result.data && result.data.items)) group = result.data.items;
        }
        if (!group.length && lastItem.current && lastItem.current.url) group = [lastItem.current];
        if (!group.length) {
          setDiag(t('dock.noReplay', null, '没有可重播的语音'));
          return;
        }
        await runGroup(group, '');
      }, [sessionId, runGroup]);

      /** 立刻停止：清队列、暂停当前音频、复位按钮。 */
      const stop = useCallback(() => {
        // 任务 9：换代际 + 打断当前等待/播放（静音暂停中也能立即醒来、把 playOne 以 'stopped' 结束，生成页 submitLock 才会释放）
        playTokenRef.current += 1;
        stopFlag.current = true;
        { const abort = abortCurrentRef.current; abortCurrentRef.current = null; try { if (abort) abort(); } catch { /* 忽略 */ } }
        queue.current = [];
        try { if (audio.current) audio.current.pause(); } catch { /* 忽略 */ }
        audio.current = null;
        pausedByMic.current = false;
        playing.current = false;
        markPlaying(false);
        setBlocked(false);
        setNow('');
      }, [markPlaying]);
      stopRef.current = stop;

      // 把播放能力交给总线：消息尾部的 🔊 按钮就用这两个句柄
      useEffect(() => {
        bus.attach({
          stop: () => stop(),
          playItems: (items, messageId) => runGroup(items, messageId),
        });
        return () => bus.attach(null);
      }, [stop, runGroup]);

      // 四个动作都走模块级 `api`（操作面板与 dock 共用同一套），组件里只留薄封装。
      const toggle = useCallback(() => { void api.toggle(); }, []);
      const pickFallback = useCallback((value) => { void api.pickFallback(value); }, []);
      const cycleStrength = useCallback(() => { void api.cycleStrength(); }, []);
      const cycleNarration = useCallback(() => { void api.cycleNarration(); }, []);

      const starting = !!state.starting;

      const dot = !state.enabled ? S.dotIdle : (starting ? S.dotIdle : (state.voiceUp === false ? S.dotErr : S.dotOn));
      const children = [
        h(
          'button',
          {
            key: 'toggle',
            type: 'button',
            style: S.btn,
            onClick: toggle,
            title: state.enabled ? t('dock.toggleTipOn', null, '语音播报已开启，点击关闭') : t('dock.toggleTipOff', null, '语音播报已关闭，点击开启'),
            'aria-pressed': !!state.enabled,
          },
          h('span', { style: dot }),
          h('span', null, state.enabled ? t('dock.toggleOn', null, '语音播报 开') : t('dock.toggleOff', null, '语音播报 关')),
        ),
      ];

      // `controlsInPanel=true` 时这一排选项整体搬进浮层面板，dock 只留「语音播报 开/关」+ 重播。
      if (state.enabled && !state.controlsInPanel) {
        children.push(h(Controls, { key: 'controls' }));
      }

      // 重播按钮**常驻**：跟「语音播报 开/关」一样，选项搬进面板时它也留在这里
      // 。图标盒子取 18px，
      // 与 S.btn 的 line-height 一致，所以两个药丸边框高度完全相同。
      // 客户端轮：**排到整排最后**——选项在输入框下方时，顺序是
      // 「开关 → 模式 → 强度 → 朗读 → 音色 → 重播」，以前它挤在模式左边。
      if (SHOW_DOCK_REPLAY) {
        /*
         * F8（1.3.13 / 拍板第 6 条）：唤醒状态**只借这个小图标表达**，不新增任何控件。
         * 小点的颜色：灰=关；绿=在听（待唤醒）；蓝=正在收话；橙=正在转写/提交；红=出错。
         * 点本身不接交互（点了也不会开/关，免得误触把麦克风关掉）—— 开关在面板那张卡上。
         */
        const WAKE_DOT = {
          off: '#9aa0a6', idle: '#34c759', listen: '#0a84ff', tail: '#0a84ff', busy: '#ff9f0a', error: '#ff3b30',
        };
        const wakeDotLabel = (wakePhase === 'error' || shared.wakeErr)
          ? t('dock.wakeErrShort', { err: shared.wakeErr || t('wake.notReady', null, '未就绪') }, '异常：{err}')
          : (wakePhase === 'idle' ? t('wake.stIdle', null, '在听')
            : ((wakePhase === 'listen' || wakePhase === 'tail') ? t('wake.stListening', null, '收话中')
              : (wakePhase === 'busy' ? t('wake.stBusy', null, '识别中')
                : (wakePhase === 'off' ? t('wake.stOff', null, '已关闭') : t('wake.stPending', null, '待启动')))));
        const wakeDotAria = t('dock.wakeDotAria', { status: wakeDotLabel }, '语音唤醒：{status}');
        const dot = wakeEnabled
          ? h('span', {
            key: 'wake-dot',
            role: 'status',
            'aria-label': wakeDotAria,
            style: {
              position: 'absolute',
              top: 1,
              right: 1,
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: WAKE_DOT[wakePhase] || WAKE_DOT.off,
              boxShadow: '0 0 0 1px var(--dsw-alias-bg-base)',
              pointerEvents: 'none',
            },
          })
          : null;
        const wakeStatusTip = wakeEnabled
          ? ((wakePhase === 'error' || shared.wakeErr)
            ? t('dock.wakeErrTip', { err: shared.wakeErr || t('wake.notReady', null, '未就绪') }, '（唤醒异常：{err}）')
            : t('dock.wakeStatusTip', { status: wakeDotLabel }, '（唤醒：{status}）'))
          : '';
        children.push(h('button', {
          key: 'replay',
          type: 'button',
          style: { ...S.btn, padding: '1px 6px', position: 'relative' },
          onClick: () => { if (isPlaying) stop(); else void replay(); },
          title: `${isPlaying ? t('dock.stopTip', null, '正在播报，点一下立刻停止') : t('dock.replayTip', null, '重播最新一轮（用缓存，不重新合成）')}${wakeStatusTip}`,
          'aria-label': isPlaying ? t('dock.stopAria', null, '停止播报') : t('dock.replayAria', null, '重播最新一轮'),
        }, isPlaying ? '⏹' : speakerIcon(12, 18), dot));
      }

      if (blocked) {
        children.push(h('button', {
          key: 'unblock',
          type: 'button',
          style: S.btn,
          onClick: () => { setBlocked(false); setDiag(''); void pumpRef.current?.(); },
        }, t('dock.clickPlay', null, '▶ 点击播放')));
      } else if (now) {
        children.push(h('span', { key: 'now', style: S.label }, `🔈 ${now}`));
      }

      if (diag) {
        children.push(h('span', { key: 'diag', style: S.err }, `⚠ ${diag}`));
      } else if (state.enabled && state.starting) {
        children.push(h('span', { key: 'starting', style: S.label },
          t('dock.starting', null, '⏳ BreezeTTS 启动中…') + (state.pending ? t('dock.pending', { n: state.pending }, '（待念 {n} 句）') : '')));
      } else if (state.enabled && state.voiceUp === false) {
        const isCloudEng = Boolean(state.engine && state.engine.kind && state.engine.kind !== 'breeze');
        children.push(h('span', { key: 'err', style: S.err },
          isCloudEng ? t('dock.engineDown', { label: (state.engine && state.engine.label) || 'TTS' }, '{label} 不可用') : t('dock.breezeDown', null, 'BreezeTTS 未启动')));
      }

      return h('div', { ref: dockRef, style: S.row, 'data-vb-dock': '', 'data-vb-tip-scope': '' }, children);
    }

    /**
     * 选项行（模式 / 强度 / 朗读 / 音色-场景）。
     * 原先写死在 dock 里，现在抽成组件：选项在输入框下方时由 dock 渲染，
     * 「选项位置=悬浮框中」时由浮层面板渲染。状态一律走 store，两处永远一致。
     */
    function Controls(props) {
      const shared = useStore();
      const state = shared.state;
      const voices = shared.voices;
      //  UI：同一份控件在 dock 里是"轻量药丸"，在面板里要更重、更清楚（面板是设置区，不是状态条）
      const inPanel = Boolean(props && props.variant === 'panel');
      const btnStyle = inPanel ? U.btn : S.btn;
      const selStyle = inPanel ? { ...SELECT_STYLE, flex: '0 1 170px' } : S.sel;
      // 模式下拉**按内容自适应宽度**（原生 select 的 auto 宽 = 最长那个选项的宽度）。
      // 以前复用 S.sel 的 `maxWidth: 18ch`，中文「模式：角色扮演」正好顶到上限，"演"会被裁掉一半。
      // flex 用 `0 0 auto`：viewport 变窄时靠外层换行，而不是把字挤掉。
      const modeSelStyle = inPanel
        ? { ...SELECT_STYLE, flex: '0 0 auto', width: 'auto', minWidth: 0, maxWidth: 'none' }
        : { ...S.sel, flex: '0 0 auto', width: 'auto', maxWidth: 'none' };
      const children = [];

      // 模式与音色同形态（下拉），不再逐次点击循环
      children.push(h('select', {
        key: 'fallback',
        style: modeSelStyle,
        value: FALLBACK_ORDER.includes(state.fallback) ? state.fallback : 'authored',
        title: fallbackTip(),
        'aria-label': t('dock.modeAria', null, '播报模式'),
        onChange: (event) => { void api.pickFallback(event.target.value); },
      }, FALLBACK_ORDER.map((id) => h('option', { key: id, value: id }, t('dock.modeOption', { label: fallbackLabel(id) }, '模式：{label}')))));

      // /：只有「AI 说」与「角色扮演」两档认强度；摘要（首句上限固定 240）与全文（逐字念）
      // 都不显示强度——那两个档里它要么没意义、要么根本不起作用，留着只是增加操作负担。
      // 角色扮演 + **全文念** 也藏起来——那一档按标记照念、一字不改，强度没有作用位；
      // 只有「角色扮演 + AI 即兴」才真的按强度决定段数与篇幅（强 = 至少两段）。
      const strengthMatters = state.fallback === 'authored'
        || (state.fallback === 'roleplay' && state.narrationMode !== 'script');
      if (strengthMatters) {
        children.push(h('button', {
          key: 'strength',
          type: 'button',
          style: btnStyle,
          onClick: () => { void api.cycleStrength(); },
          title: strengthTip(),
        }, t('dock.strength', { label: strengthLabel(state.strength) }, '强度：{label}')));
      }

      if (state.fallback === 'roleplay') {
        children.push(h('button', {
          key: 'narration',
          type: 'button',
          style: btnStyle,
          onClick: () => { void api.cycleNarration(); },
          title: narrationTip(),
        }, t('dock.narration', { label: narrationLabel(state.narrationMode) }, '朗读：{label}')));
      }

      const current = state.voice || '';
      const multiVoice = Boolean(state.multiVoice);
      const sceneInfo = state.scene || { active: '_default', ids: [] };
      // /（A3）：**音色下拉跟当前引擎走**。云端引擎的音色在面板「引擎」页选，
      // 这个下拉列的是本机 BreezeTTS 声音库，对云端毫无意义（发过去只会 400 或被静默换嗓子），
      // 所以云端下不列本机音色，改成一句指路（`15` §4.9）。
      const eng = state.engine || null;
      const notBreeze = Boolean(eng && eng.kind && eng.kind !== 'breeze');
      let options;
      if (multiVoice) {
        // 多音色模式：同一个下拉变形为「场景选择器」
        options = [
          ...sceneInfo.ids.map((id) => ({ id: `scene:${id}`, label: id === sceneInfo.active ? t('dock.sceneCurrent', { id }, '🎭 {id} · 当前') : `🎭 ${id}` })),
          { id: 'exit-multivoice', label: t('dock.exitMulti', null, '↩ 退出多音色（回到单音色）') },
        ];
      } else if (notBreeze) {
        /*
         * 1.3.7：**云端引擎的音色也在 dock 里选**。
         *
         * 以前这一支只写一句指路（「音色在面板「引擎」页里选」），是因为这个下拉一直列的是本机
         * BreezeTTS 声音库 —— 那些 id 发给云端只会被换掉。现在宿主在 `/state.engine` 里带上了
         * **这家自己的** `items`（「我的」排前面 + 拉到的清单 + 预置），于是这里能列出真正发得出去的 id。
         * 拿不到清单（`voiceMode==='manual'`、`items` 为空）时**仍然退回原来那句指路**，行为不变。
         */
        const cloudVoices = (Array.isArray(eng.items) ? eng.items : []).map((one) => String(one || '').trim()).filter(Boolean);
        const mineSet = new Set((eng.voiceGroups && Array.isArray(eng.voiceGroups.mine)) ? eng.voiceGroups.mine : []);
        options = [
          { id: 'enter-multivoice', label: sceneInfo.ids.length ? t('dock.multiScene', { scene: sceneInfo.active, n: state.castSize || 0 }, '🎭 多音色扮演（{scene} · {n} 个音色）') : t('dock.multiNoCast', null, '🎭 多音色扮演（本场景没有音色表）') },
          ...(cloudVoices.length
            ? cloudVoices.map((id) => ({
              id,
              label: `${mineSet.has(id) ? '★ ' : ''}${id}${eng.defaultVoice && eng.defaultVoice === id ? ' · ' + t('dock.engineDefault', null, '引擎默认') : ''}`,
            }))
            : [{ id: '', label: t('dock.voiceInEngineTab', { label: eng.label || eng.id }, '（音色在面板「引擎」页里选：{label}）'), disabled: true }]),
        ];
        // 会话里记着的那把不在**当前这一池**里时照实标出来，别让下拉"看起来选中了"
        if (cloudVoices.length && current && cloudVoices.indexOf(current) < 0) {
          const inMine = mineSet.has(current);
          const sysSet = new Set((eng.voiceGroups && Array.isArray(eng.voiceGroups.system)) ? eng.voiceGroups.system : []);
          const elsewhere = inMine || sysSet.has(current);
          options.push({
            id: current,
            label: elsewhere ? t('dock.notInPool', { id: current }, '{id}（不在当前音色池）') : t('dock.localVoice', { id: current }, '{id}（本机音色，这家可能不认识）'),
          });
        }
      } else {
        // 去掉下拉里的「设计音色」（听感差、出过大妈音；要设计音色直接对话里说）。
        // 只删入口——cast.json 里"只写 tone 不写 voice"的设计模式仍按协议保留（开发记录 方式 B）。
        options = [
          { id: 'enter-multivoice', label: sceneInfo.ids.length ? t('dock.multiScene', { scene: sceneInfo.active, n: state.castSize || 0 }, '🎭 多音色扮演（{scene} · {n} 个音色）') : t('dock.multiNoCast', null, '🎭 多音色扮演（本场景没有音色表）') },
          ...voices.map((v) => ({ id: v.id, label: v.id })),
        ];
        if (!current) {
          options.push({ id: '', label: t('dock.designVoiceHint', null, '（当前是设计音色，建议选一个）'), disabled: true });
        } else if (!options.some((o) => o.id === current)) {
          options.push({ id: current, label: voices.length ? t('dock.missingVoice', { id: current }, '{id}(缺失)') : current });
        }
      }
      // 云端但这家**没给清单**时，除了那句指路没有任何可选项 —— 这时才把数值压成空（避免"看起来选中了"）
      const cloudPickable = notBreeze && options.some((o) => o.id && !o.disabled);
      children.push(h('select', {
        key: 'voice',
        style: selStyle,
        value: multiVoice ? `scene:${sceneInfo.active}` : ((notBreeze && !cloudPickable) ? '' : current),
        'aria-label': multiVoice ? t('dock.sceneAria', null, '选择场景') : t('dock.voiceAria', null, '选择音色'),
        title: multiVoice
          ? t('dock.sceneTip', null, '选场景：连同这一局的角色卡与音色表一起换')
          : (notBreeze
            ? (cloudPickable
              ? t('dock.cloudVoiceTip', { label: eng.label || eng.id }, '选音色（{label} 的清单，改完下一句生效；★ = 我的复刻/设计）')
              : t('dock.noListTip', null, '这家引擎没提供音色清单，音色只能在面板「引擎」页里填'))
            : t('dock.voiceTip', null, '选音色；第一项「多音色扮演」进入分角色演出')),
        onFocus: () => { if (!notBreeze) void api.loadVoices(); },
        onChange: (event) => {
          const next = event.target.value;
          if (!next) return; // 说明项不是可选项
          void api.pickVoice(next);
        },
      }, options.map((o) => h('option', { key: o.id || 'design', value: o.id, disabled: Boolean(o.disabled) }, o.label))));

      /*
       * 1.3.8：**播报音色池那一格不放在这里**。
       * 它要常驻「选项」页（不跟「选项位置」走，跟播报音量那张卡同一个待遇）——
       * 放在 Controls 里的话，`controlsInPanel=false` 时选项页只剩一句"选项在下面"，
       * 用户就找不到这一格了。见 `voicePoolCard()`。
       */


      return h('span', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: inPanel ? U.gap2 : 8,
          flexWrap: 'wrap',
        },
      }, children);
    }

    const PANEL_W = 380;
    /**
     * **顶栏保护线**。
     *
     * 实测：把浮窗拖到左上角（`y=0`）之后，想再拖回来时点不到它——
     * 那一条是 DSH 的窗口顶栏，点下去是"拖整个窗口 / 点顶栏按钮"。
     * 两层修法一起上：
     *  1. 面板层级提到 `Z_PANEL`（夹在 DSH 自己的浮层之间，见那里的注释）；
     *  2. **位置夹住**：`y` 不允许小于这条线，旧坐标（`y=0`）在打开时就被抬回来 ——
     *     这样即使层级判断有误，面板也不会再落到顶栏里变成"够不着"。
     */
    const TITLEBAR_GUARD = 48;
    /** DSH 自己的浮层：菜单/悬停卡 100、子菜单 101、模态 1000、toast 1100（从它的 CSS 里数的）。 */
    const Z_PANEL = 300;

    function panelDefaultPos() {
      const viewW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
      return { x: Math.max(12, viewW - PANEL_W - 48), y: 96 };
    }

    /**
     * 把面板位置夹进视口。
     * 修：最大化时把面板拖到最右，再把窗口恢复成小窗 → `position: fixed` 的坐标没变，
     * 面板就跑到缩小后的窗口外面（看不见）；重新最大化又"回来"了。窗口 resize 时一律夹回。
     * 上边界从 0 提到 `TITLEBAR_GUARD`（顶栏那一条不归我们管）。
     */
    function clampPos(x, y) {
      const viewW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
      const viewH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
      return {
        x: Math.max(0, Math.min(Number(x) || 0, Math.max(0, viewW - PANEL_W - 8))),
        y: Math.max(TITLEBAR_GUARD, Math.min(Number(y) || 0, Math.max(TITLEBAR_GUARD, viewH - 80))),
      };
    }

    /**  / 1.3.22：浮层操作面板轻量关闭壳（面板关闭时只跑 1 个 hook，不白跑内部 45+ 个 hooks）。 */
    function VoicePanel() {
      const shared = useStore();
      if (!shared.panelOpen) return null;
      return h(VoicePanelBody, { shared });
    }

    /** 面板展开态主体（拖动标题移动、右上角关闭、位置写回 state.json）。 */
    function VoicePanelBody({ shared }) {
      const state = shared.state;
      const [pos, setPos] = useState(null);
      const posRef = useRef(null);
      const dragRef = useRef(null);

      const saved = state.panel || { x: 0, y: 0 };
      const base = pos || ((saved.x || saved.y) ? { x: saved.x, y: saved.y } : panelDefaultPos());
      /** 当前生效位置：拖动、resize 夹回、以及"打开时兜一次"都用它 */
      const effRef = useRef(base);
      effRef.current = base;
      /** 渲染时再夹一次，保证任何一帧都不会画到视口外（resize 生效前也不会闪出去） */
      const shown = clampPos(base.x, base.y);

      useEffect(() => {
        if (!shared.panelOpen) return undefined;
        const move = (event) => {
          const drag = dragRef.current;
          if (!drag) return;
          const next = clampPos(drag.ox + event.clientX - drag.sx, drag.oy + event.clientY - drag.sy);
          posRef.current = next;
          setPos(next);
        };
        const up = () => {
          if (!dragRef.current) return;
          dragRef.current = null;
          const next = posRef.current;
          if (next) void api.savePanelPos(next.x, next.y);
        };
        // 窗口尺寸变了（最大化 / 恢复 / 分屏 / 改分辨率）：被挤出视口就拉回来，新位置 300 ms 防抖落盘
        let savePosTimer = 0;
        const reclamp = () => {
          const cur = posRef.current || effRef.current || panelDefaultPos();
          const next = clampPos(cur.x, cur.y);
          if (next.x === cur.x && next.y === cur.y) return;
          posRef.current = next;
          setPos(next);
          if (savePosTimer) clearTimeout(savePosTimer);
          savePosTimer = setTimeout(() => {
            savePosTimer = 0;
            void api.savePanelPos(next.x, next.y);
          }, 300);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        window.addEventListener('resize', reclamp);
        reclamp();
        return () => {
          if (savePosTimer) clearTimeout(savePosTimer);
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          window.removeEventListener('resize', reclamp);
        };
      }, [shared.panelOpen]);

      // 1.3.24（A11y）：面板打开时按 Escape 关闭（IME 组合输入中忽略）
      useEffect(() => {
        if (!shared.panelOpen) return undefined;
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.isComposing) return;
          store.setPanelOpen(false);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [shared.panelOpen]);

      // ──  期 2：角色卡 / 场景（面板里直接读写文件） ──
      const [tab, setTab] = useState('options'); // options | global | scenes | gen | engine | setup
      const tabBtnRefs = useRef({});
      const genFileRef = useRef(null);
      /**
       * 播报音量的滑块。`volDraft` 只在拖动过程中存在（0~100），松手/停顿后落盘，
       * 这样拖一下不会打几十个 POST，也不会因为网络慢把滑块拽回去。
       */
      const [volDraft, setVolDraft] = useState(null);
      const volTimer = useRef(null);
      const volPct = Math.round(volumeRatio(state.volume) * 100);
      const shownVol = volDraft === null ? volPct : volDraft;
      const pushVolume = (pct) => {
        const next = Math.min(100, Math.max(0, Math.round(Number(pct) || 0)));
        setVolDraft(next);
        if (volTimer.current) clearTimeout(volTimer.current);
        volTimer.current = setTimeout(() => {
          volTimer.current = null;
          setVolDraft(null);
          void api.setVolume(next / 100);
        }, 200);
      };
      /** 松手 / 键盘调整 / 失焦：立刻落盘，不等那 200 ms。 */
      const commitVolume = () => {
        if (volTimer.current) { clearTimeout(volTimer.current); volTimer.current = null; }
        if (volDraft === null) return;
        const next = volDraft;
        setVolDraft(null);
        void api.setVolume(next / 100);
      };
      useEffect(() => () => { if (volTimer.current) clearTimeout(volTimer.current); }, []);
      const [cards, setCards] = useState(null);
      const [sel, setSel] = useState(''); // 只记场景：'scene:<id>'
      const [personaText, setPersonaText] = useState('');
      const [castText, setCastText] = useState('');
      const [cardMsg, setCardMsg] = useState('');
      const [newName, setNewName] = useState('');
      const [renameTo, setRenameTo] = useState('');
      const [busy, setBusy] = useState(false);
      const [loadedFor, setLoadedFor] = useState('');
      const [confirmDel, setConfirmDel] = useState(''); // 删除二次确认：点一下变「确认删除?」，4 秒自动取消
      // F7d：音色表的表格式编辑（castRaw=true 时退回原始 JSON 文本框）
      const [castRows, setCastRows] = useState([]);
      const [castRaw, setCastRaw] = useState(false);
      const [castErr, setCastErr] = useState('');
      /**
       * 修：**当前这一页真正在编辑谁**。
       * 之前读/存都用 `sel`，而切到「全局角色卡」页时 `sel` 还停在 `scene:xxx`，
       * 于是全局页显示的是那个场景的正文、保存也写进了 `scene:xxx`（全局 `persona.md` 一直是 0 字节）。
       * 现在：全局页固定 `global`，场景页才看 `sel`，两者不再串味。
       */
      const editTarget = tab === 'global' ? 'global' : (sel.startsWith('scene:') ? sel : '');
      /** 只有"这一份真的读回来了"才允许编辑/保存，避免把上一个目标的正文存到这一个里 */
      const ready = Boolean(editTarget) && loadedFor === editTarget;

      const reloadCards = useCallback(async () => {
        const result = await getJson('/voice-breeze/cards');
        if (result.ok) setCards(result.data);
        else setCardMsg(t('msg.readFail', { status: result.status || '' }, '读取失败 {status}'));
      }, []);

      useEffect(() => {
        if (!shared.panelOpen) return;
        void reloadCards();
        // 表格式编辑器的音色下拉要用声音库；dock 可能没加载过（比如面板先打开）
        void api.loadVoices();
      }, [shared.panelOpen, reloadCards]);

      // 删除的二次确认：4 秒没人点就自己取消，免得一直悬着
      useEffect(() => {
        if (!confirmDel) return undefined;
        const timer = setTimeout(() => setConfirmDel(''), 4000);
        return () => clearTimeout(timer);
      }, [confirmDel]);

      useEffect(() => {
        if (!shared.panelOpen || !editTarget) return undefined;
        let alive = true;
        setLoadedFor('');
        void (async () => {
          const result = await getJson(`/voice-breeze/cards?target=${encodeURIComponent(editTarget)}`);
          if (!alive) return;
          if (result.ok) {
            const personaValue = String((result.data.persona && result.data.persona.text) || '');
            const castValue = String((result.data.cast && result.data.cast.text) || '');
            setPersonaText(personaValue);
            setCastText(castValue);
            const parsedCast = parseCastRows(castValue);
            setCastRows(parsedCast.rows);
            setCastErr(parsedCast.error);
            setLoadedFor(editTarget);
            setCardMsg('');
          } else {
            setCardMsg(t('msg.readFail', { status: result.status || '' }, '读取失败 {status}'));
          }
        })();
        return () => { alive = false; };
      }, [shared.panelOpen, editTarget]);

      // 进「场景」页但还没选过场景时，自动选当前场景（否则右边编辑器是空的）
      useEffect(() => {
        if (!shared.panelOpen || tab !== 'scenes' || sel) return;
        const list = (cards && cards.scenes) || [];
        if (!list.length) return;
        const active = list.find((item) => item.active) || list[0];
        setSel(`scene:${active.id}`);
      }, [shared.panelOpen, tab, sel, cards]);

      const saveCard = useCallback(async (file, textOverride) => {
        if (!editTarget) { setCardMsg(t('scene.pickFirst', null, '先在列表里选一个场景')); return; }
        if (loadedFor !== editTarget) { setCardMsg(t('card.stillLoading', null, '还在读取这一份，稍等一下再存')); return; }
        const text = typeof textOverride === 'string' ? textOverride : (file === 'cast' ? castText : personaText);
        setBusy(true);
        const result = await getJson('/voice-breeze/cards', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: editTarget, file, text }),
        });
        setBusy(false);
        if (result.ok) {
          setCardMsg(editTarget === 'global' ? t('card.savedGlobal', null, '已保存到 全局 persona.md') : t('card.savedScene', { target: editTarget, file: file === 'cast' ? 'cast.json' : 'persona.md' }, '已保存到 {target} 的{file}'));
          void reloadCards();
        } else {
          const detail = result.data && (result.data.detail || result.data.error);
          setCardMsg(t('msg.saveFail', { detail: detail || result.status || '' }, '保存失败：{detail}'));
        }
      }, [editTarget, loadedFor, castText, personaText, reloadCards]);

      // ── F7d：表格式音色表的行操作 ──
      const updateCastRow = (index, patch) => setCastRows((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
      const voiceOptions = (current) => {
        const list = (shared.voices || []).map((v) => v && v.id).filter(Boolean);
        if (current && !list.includes(current)) list.push(current);
        return list.map((id) => h('option', { key: id, value: id }, id));
      };
      const saveCastRows = useCallback(async () => {
        const rows = (castRows || []).map((row) => ({ ...row, name: String(row.name || '').trim() }));
        const named = rows.filter((row) => row.name);
        for (const row of named) {
          if (!String(row.voice || '').trim() && !String(row.tone || '').trim()) {
            setCastErr(t('cast.rowNeedOne', { name: row.name }, '「{name}」至少填一项：音色，或语气（音色留空＝设计模式）'));
            return;
          }
        }
        const text = serializeCastRows(named);
        setCastText(text);
        setCastErr('');
        await saveCard('cast', text);
      }, [castRows, saveCard]);

      const sceneAction = useCallback(async (action, extra) => {
        setBusy(true);
        const result = await getJson('/voice-breeze/scenes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, ...(extra || {}) }),
        });
        setBusy(false);
        if (result.ok) {
          setCardMsg('');
          await reloadCards();
          void api.refresh();
        } else {
          setCardMsg(t('msg.opFail', { detail: (result.data && result.data.error) || result.status || '' }, '操作失败：{detail}'));
        }
        return result;
      }, [reloadCards]);

      const openFolder = useCallback(async (target) => {
        const result = await getJson('/voice-breeze/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target }),
        });
        if (!result.ok) setCardMsg(t('msg.openFail', { status: result.status || '' }, '打不开：{status}'));
      }, []);

      //  UI：**焦点环**要按"键盘才显示"处理。
      // 之前给按钮加 outlineOffset 只是把 Chromium 的默认焦点环推出去——鼠标点完按钮后它还在，
      // 看起来就是"没选中的那个框边框变黑了"。这里给面板内的控件注入一条
      // 自己的样式：鼠标/触摸不给 ring，键盘 :focus-visible 才给品牌色环。只作用于 `[data-vb-panel]` 之内。
      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        const id = 'voice-breeze-panel-style';
        if (document.getElementById(id)) return undefined;
        const el = document.createElement('style');
        el.id = id;
        el.textContent = [
          // 兜底：面板里的按钮背景一律由内联样式给；万一某次状态切换让内联声明掉了，
          // 也不许回落到浏览器默认的 ButtonFace 灰。
          '[data-vb-panel] button{background-color:transparent;background-image:none}',
          // !important：宿主对按钮有全局 `:focus-visible` 规则，不加权重压不住
          '[data-vb-panel] button:focus,[data-vb-panel] input:focus,[data-vb-panel] textarea:focus,[data-vb-panel] select:focus{outline:none !important;box-shadow:none !important}',
          '[data-vb-panel] button:focus-visible,[data-vb-panel] input:focus-visible,[data-vb-panel] textarea:focus-visible,[data-vb-panel] select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary) !important;outline-offset:2px}',
        ].join('');
        document.head.appendChild(el);
        return () => { try { el.remove(); } catch { /* 已移除 */ } };
      }, []);

      installTip();
      // ───────── （A3）：引擎页 ─────────
      // 设计口径（`15` §4.7 / §4.9）：本机引擎永远在列表里且不可删；云端 provider 可新建/编辑/启用/删除；
      // key 只写不读（保存后输入框清空，快照里只有 keyPresent）；**没有音色清单的引擎把音色控件藏起来，并把
      // 「现在用谁 / 为什么藏了 / 想换怎么办」用宿主给的 guidance 原话讲清楚**。
      const [engInfo, setEngInfo] = useState(null);
      const [engForm, setEngForm] = useState(null); // { id, kind, label, baseUrl, model, apiKey, defaultVoice, isNew }
      const [engMsg, setEngMsg] = useState('');
      const [engBusy, setEngBusy] = useState(false);
      const [engDel, setEngDel] = useState(''); // 删除云端 provider 的 4 秒两步确认
      useEffect(() => {
        if (!engDel) return undefined;
        const timer = setTimeout(() => setEngDel(''), 4000);
        return () => clearTimeout(timer);
      }, [engDel]);
      // 音色清单（`{id,name,group,desc}`）。编辑时先用该 provider 快照里的 items+voiceGroups 铺底，
      // 「拉取清单」再去问引擎要真的（MiniMax 有 `/v1/get_voice`）。
      const [voiceList, setVoiceList] = useState([]);

      const loadEngine = useCallback(async () => {
        const result = await getJson('/voice-breeze/engine');
        if (result.ok) setEngInfo(result.data);
        else setEngMsg(t('msg.readFail2', { status: result.status || '' }, '读取失败：{status}'));
      }, []);

      // 面板打开且在引擎页时拉取（重开面板也会同步最新数据）
      useEffect(() => {
        if (shared.panelOpen && tab === 'engine') void loadEngine();
      }, [shared.panelOpen, tab, loadEngine]);

      const enginePost = useCallback(async (payload) => {
        setEngBusy(true);
        const result = await getJson('/voice-breeze/engine', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        setEngBusy(false);
        if (result.ok) {
          setEngInfo(result.data);
          setEngMsg('');
          void api.refresh();
        } else {
          setEngMsg(t('msg.opFail', { detail: (result.data && result.data.error) || result.status || '' }, '操作失败：{detail}'));
        }
        return result;
      }, []);

      /** 保存一条 provider：POST 是**整组替换**，所以要把现有列表整份带上。 */
      const submitEngine = useCallback(async (form) => {
        const id = String(form.id || '').trim();
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || id === 'breeze') {
          setEngMsg(t('engine.idRule', null, 'id 只能用字母 / 数字 / - / _（1~32 位），且不能叫 breeze'));
          return null;
        }
        const baseUrl = String(form.baseUrl || '').trim();
        if (!/^https?:\/\//i.test(baseUrl)) {
          setEngMsg(t('engine.baseUrlRule', null, 'baseUrl 要以 http:// 或 https:// 开头'));
          return null;
        }
        const list = (((engInfo && engInfo.providers) || [])).map((one) => ({ ...one }));
        // 按域名猜厂商专用 kind —— MiniMax 不走 OpenAI 兼容形状，
        // 存成 openai-compat 会把请求打到 /v1/audio/speech 拿 404。
        let guessHost = '';
        try { guessHost = new URL(baseUrl).hostname.toLowerCase(); } catch { guessHost = ''; }
        const guessedKind = (guessHost.includes('minimax') || guessHost.includes('minimaxi')) ? 'minimax' : 'openai-compat';
        const entry = {
          id,
          kind: guessedKind,
          label: String(form.label || id).trim(),
          baseUrl,
          model: String(form.model || 'tts-1').trim(),
          defaultVoice: String(form.defaultVoice || '').trim(),
        };
        // （P2）：风格参数原样交给宿主洗（白名单 + 夹值都在 `coerceStyle()` 里）。
        // 非 MiniMax 的表单没有这一块，就不带 style —— 免得把已有的风格整组洗掉。
        if (form.style && typeof form.style === 'object') entry.style = form.style;
        if (form.apiKey && String(form.apiKey).trim()) entry.apiKey = String(form.apiKey).trim();
        const at = list.findIndex((one) => one.id === id);
        if (at >= 0) list[at] = { ...list[at], ...entry };
        else list.push(entry);
        const result = await enginePost({ providers: list });
        if (result && result.ok) setEngForm(null);
        return result;
      }, [engInfo, enginePost]);

      const removeEngine = useCallback(async (id) => {
        const list = (((engInfo && engInfo.providers) || []).filter((one) => one.id !== id)).map((one) => ({ ...one }));
        const result = await enginePost({ providers: list });
        if (result && result.ok && engForm && engForm.id === id) {
          setEngForm(null);
          setVoiceList([]);
        }
      }, [engInfo, engForm, enginePost]);

      // ───────── （G2）：生成页 ─────────
      // 全部 hooks 必须写在这句 `return null` **之前**（`06` 坑 20：早退之后的 hook 会让组件直接抛错）。
      const [genInfo, setGenInfo] = useState(null);   // {dir, items, last}
      const [genCaps, setGenCaps] = useState(null);   // /engine 的 caps —— 与「引擎」页同源，不按域名猜
      const [genVoices, setGenVoices] = useState([]); // 当前引擎的音色清单（面板里只做候选，可自由填）
      // 1.3.6 / 1.3.18：音色库分档 —— 默认 'system'（breeze 或无「我的」音色时直接显示可用列表）
      const [genGroups, setGenGroups] = useState({ system: [], mine: [] });
      const [genVoiceLib, setGenVoiceLib] = useState('system');
      const [genDir, setGenDir] = useState('');       // 输出目录（输入框里的值）
      const [genForm, setGenForm] = useState(EMPTY_GEN_FORM);
      const [genMsg, setGenMsg] = useState('');
      const [genBusy, setGenBusy] = useState(false);
      // 2026-11-18 用户定：**采样六格默认折叠**（常用的是种子/抽卡，那几项是偶尔才动的旋钮）。
      const [genAdv, setGenAdv] = useState(false);
      /*
       * 2026-11-18：手动「启动引擎」按钮的"刚点过"记忆。
       * 20 秒内不再发请求（宿主那边也有 `serverStarting` 闸门 + spawn 节流，双保险）；
       * 引擎起来后整张卡片会消失，所以不需要额外的"重置"逻辑。
       */
      const [engineStartedAt, setEngineStartedAt] = useState(0);
      /*
       * 提交锁：`disabled` 要等下一次渲染才生效，同一帧里的第二次点击照样会进来；
       * 结果是"第一次成功、第二次失败"，失败提示盖掉成功提示 —— 用户看到"明明播了却说失败"。
       * `useRef` 是同步的，挡得住这一帧。
       */
      const submitLock = useRef(false);
      const [genRename, setGenRename] = useState({ from: '', to: '' });
      const [genDel, setGenDel] = useState('');       // 删除二次确认（点一下变「确认删除?」）
      const [genFilledAt, setGenFilledAt] = useState(''); // 已经回填过哪一条（按 `at` 去重，避免每帧重填）
      /*
       * G4（1.0.8）：批量生成与拖拽排序。
       *
       * `genBatch` 是那行"一行一条"的原文（**与表单的 `text` 分开**：批量的输入不该把单条正文顶掉）；
       * `genBatchOpen` 默认收起 —— 批量是偶发操作，摊开会让表单长一截。
       * `genDrag` 记"正在拖哪一条"，只用于给被拖的那行加虚线框（视觉反馈，不参与数据）。
       */
      const [genBatch, setGenBatch] = useState('');
      const [genBatchOpen, setGenBatchOpen] = useState(false);
      const [genDrag, setGenDrag] = useState('');
      // A5-2（1.3.4）：引擎页「声音管理」的删除二次确认 —— 同一条点第二下才真删，4 秒自己取消。
      // 官方明说**删除后该 voice_id 永久失效**，所以这套手感必须与垃圾桶/音频删除一致。
      const [engVoiceDel, setEngVoiceDel] = useState('');
      useEffect(() => {
        if (!engVoiceDel) return undefined;
        const timer = setTimeout(() => setEngVoiceDel(''), 4000);
        return () => clearTimeout(timer);
      }, [engVoiceDel]);
      // G5（1.0.9）：垃圾桶「清空」的二次确认（与音频删除同一套手感，4 秒自己取消）
      const [genTrashDel, setGenTrashDel] = useState(false);

      const loadGen = useCallback(async () => {
        const [list, eng] = await Promise.all([getJson('/voice-breeze/gen'), getJson('/voice-breeze/engine')]);
        if (list.ok) {
          setGenInfo(list.data);
          setGenDir(String((list.data && list.data.dir) || ''));
        } else {
          setGenMsg(t('gen.listFail', { status: list.status || '' }, '读取生成目录失败：{status}'));
        }
        if (eng.ok) {
          const caps = (eng.data && eng.data.caps) || null;
          setGenCaps(caps);
          // 1.2.2：`/engine.items` 是 `string[]`，**必须归一化**（否则下拉里全是空白项）
          const items = normVoiceList(eng.data && eng.data.items);
          setGenVoices(items);
          const groups = (eng.data && eng.data.voiceGroups) || { system: [], mine: [] };
          setGenGroups(groups);
          if (!caps || caps.kind === 'breeze' || !(Array.isArray(groups.mine) && groups.mine.length)) {
            setGenVoiceLib('system');
          }
          // 本机引擎的音色清单是**异步拉的**（`/v1/voices` 缓存 60 s）：刚启动时 `/engine.items` 可能是空的，
          // 于是生成页会退化成"手填音色 id"。这里补一次 `/voices`，本机用户就能直接选。
          if (!items.length && (!caps || caps.kind === 'breeze')) {
            const list = await getJson('/voice-breeze/voices');
            if (list.ok && Array.isArray(list.data && list.data.items)) {
              setGenVoices(normVoiceList(list.data.items));
            }
          }
        }
      }, []);

      useEffect(() => {
        if (shared.panelOpen && tab === 'gen') void loadGen();
      }, [shared.panelOpen, tab, loadGen]);

      /*
       * G3 的回填（`10` §12）：面板打开「生成」页时，若**最后一条来自模型**，
       * 把它那次用的整套参数填进表单，用户在模型给的基础上微调再生成 —— 这就是要的闭环。
       * 只在 `last.at` 变了时填一次：用户改到一半顺手刷新列表，不该把他的手改冲掉。
       */
      useEffect(() => {
        if (tab !== 'gen' || !genInfo || !genInfo.last) return;
        const last = genInfo.last;
        if (last.source !== 'model') return;
        const key = String(last.at || last.file || '');
        if (!key || key === genFilledAt) return;
        setGenFilledAt(key);
        // G4b：映射收进 `formFromEntry()`（与列表里那个「拿来再生成」按钮共用一份）
        setGenForm(formFromEntry(last));
        setGenMsg(t('gen.prefilled', { file: last.file }, '模型刚生成过一条（{file}），参数已填进表单，改完可以直接再生成'));
      }, [tab, genInfo, genFilledAt]);

      // 删除的二次确认：4 秒没人点就自己取消（与场景删除同一套手感）
      useEffect(() => {
        if (!genDel) return undefined;
        const timer = setTimeout(() => setGenDel(''), 4000);
        return () => clearTimeout(timer);
      }, [genDel]);

      // G5：「清空垃圾桶」的二次确认同样 4 秒过期（避免"确认"按钮一直挂着被误点）
      useEffect(() => {
        if (!genTrashDel) return undefined;
        const timer = setTimeout(() => setGenTrashDel(false), 4000);
        return () => clearTimeout(timer);
      }, [genTrashDel]);

      /**
       * B3（1.0.0）：变声提交。**两条投递方式**（与宿主 `/convert` 的两种 content-type 一一对应）：
       *
       *  · 从生成列表挑一条 → JSON `{sourceName, voice, keep_acoustic, …}`；
       *    源就在宿主的输出目录里，一个字节都不用上传。
       *  · 浏览器选了文件 → **body 直接是 wav 字节**、参数全在 query 上；
       *    宿主那边一行 multipart 解析都不用写（它连 form 都不建）。
       *
       * 变声是**非流式**的：引擎要先编码完整个源才出声，长素材很慢，所以这里只给一句等待提示。
       */
      const submitConvert = useCallback(async (form) => {
        const voice = String(form.voice || '').trim();
        if (!voice) { setGenMsg(t('gen.pickTarget', null, '先选一个目标音色')); return; }
        const hasFile = Boolean(form.srcFile);
        if (!hasFile && !String(form.srcName || '').trim()) {
          setGenMsg(t('gen.pickSource', null, '先选一段源音频：列表里挑一条，或上传一个 wav'));
          return;
        }
        setGenBusy(true);
        setGenMsg(hasFile ? t('gen.convertingUpload', null, '正在上传并换声…（引擎要先编码整段源，长素材会很久）') : t('gen.converting', null, '正在换声…（引擎要先编码整段源，长素材会很久）'));
        const q = new URLSearchParams();
        q.set('voice', voice);
        q.set('keep', String(form.keep || '0'));
        for (const key of ['temperature', 'top_k', 'cfg_scale', 'seed']) {
          const raw = String(form[key] ?? '').trim();
          if (raw !== '') q.set(key, raw);
        }
        const srcText = String(form.text || '').trim();
        if (srcText) q.set('text', srcText);
        const wanted = String(form.name || '').trim();
        if (wanted) q.set('name', wanted);
        if (store.sessionId) q.set('session', store.sessionId);

        /*
         * ⚠ 2026-11-18：`await` 必须包住**整个三元**。
         * 原来写的是 `const result = hasFile ? await (async …)() : getJson(…)` ——
         * `await` 只绑定了 `hasFile` 为真的那一支；**从列表里挑源**（`hasFile === false`）时
         * `result` 拿到的是一个 **Promise**，于是 `!result.ok` 恒为真（`Promise.ok` 是 undefined），
         * 面板就报「换声失败：」（`data`/`status` 都没有，所以后半句还是空的）——
         * 而宿主那边**成功并播了**，日志里只有 `convert:done`。
         * `node --check` 查不出来（语法完全合法）。
         */
        const result = await (hasFile
          ? (async () => {
            q.set('filename', String(form.srcFile.name || 'upload.wav'));
            return getJson(`/voice-breeze/convert?${q.toString()}`, {
              method: 'POST',
              headers: { 'content-type': form.srcFile.type || 'audio/wav' },
              body: form.srcFile,
            });
          })()
          : getJson('/voice-breeze/convert', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sourceName: String(form.srcName || '').trim(),
              voice,
              keep_acoustic: Number(form.keep || 0),
              temperature: String(form.temperature || '').trim() || undefined,
              top_k: String(form.top_k || '').trim() || undefined,
              cfg_scale: String(form.cfg_scale || '').trim() || undefined,
              seed: String(form.seed || '').trim() || undefined,
              text: srcText || undefined,
              name: wanted || undefined,
              save: true,
              session: store.sessionId || undefined,
            }),
          }));
        setGenBusy(false);
        // 形状兜底：将来若又把 `await` 写丢，这里会给出"没拿到回执"而不是一句空话
        if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
          setGenMsg(t('gen.convertNoReply', null, '换声失败：前端没拿到宿主回执（多半是代码 bug，请把这句话发我）'));
          return;
        }
        if (!result.ok) {
          setGenMsg(t('gen.convertFail', { detail: (result.data && result.data.error) || result.error || (result.status ? `HTTP ${result.status}` : t('msg.hostNoReply', null, '宿主没有响应')) }, '换声失败：{detail}'));
          return;
        }
        const item = (result.data && result.data.item) || null;
        const play = (result.data && result.data.play) || null;
        // 1.3.2：和「生成」那条一样 —— 播完之后这行要改口，别一直挂着"正在播…"
        const base = item
          ? t('gen.converted', { file: item.file, dur: prettyDuration(item.durationMs) || t('gen.durUnknown', null, '时长未知'), size: prettyBytes(item.bytes) }, '已换声 {file}（{dur}，{size}）')
          : t('gen.convertedShort', null, '已换声');
        setGenMsg(t('gen.playing', { base: base }, '{base}，正在播…'));
        await loadGen();
        let heard = null;
        if (play && play.url && bus.handlers) {
          heard = await bus.handlers.playItems([{ id: play.id, url: play.url, chars: 0 }], '');
        }
        setGenMsg(!heard
          ? base
          : heard.stopped
            ? t('gen.stopped', { base: base }, '{base} · 已停止')
            : heard.failed
              ? t('gen.noPlay', { base: base }, '{base} · 没播出来（下面那行写了原因）')
              : t('gen.done', { base: base }, '{base} · 播放完毕'));
      }, [loadGen]);
      const submitGen = useCallback(async () => {
        if (submitLock.current) return;
        submitLock.current = true;
        let playPayload = null;
        let playBaseMsg = '';
        try {
          const form = genForm;
          const mode = genModeOf(form, genCaps);
          // B3：变声档是另一条链路（源是音频不是文本、走 /convert、非流式），在这里分出去
          if (mode === 'changer') { await submitConvert(form); return; }
          const text = String(form.text || '').trim();
          if (!text) { setGenMsg(t('gen.needText', null, '先写要合成的文本')); return; }
          /*
           * B2（0.99.0）：抽卡。`take≥2` 且这家认 seed → 把 seed 递增生一串交给宿主，
           * 宿主逐粒合成、逐粒落盘、**都不播**，回来由用户在列表里挑。
           * 1.3.18：空串不走 `Number('') === 0`，默认基准 42 产出 `[42, 43, 44, 45]`。
           */
          const sampling = Array.isArray(genCaps && genCaps.sampling) ? genCaps.sampling : [];
          const take = Math.min(4, Math.max(1, Math.round(Number(form.take) || 1)));
          const rawSeedText = String(form.seed ?? '').trim();
          const baseSeed = rawSeedText === '' ? NaN : Number(rawSeedText);
          const seeds = (sampling.includes('seed') && take > 1)
            ? Array.from({ length: take }, (_x, i) => (Number.isFinite(baseSeed) ? Math.round(baseSeed) : 42) + i)
            : undefined;
          setGenBusy(true);
          setGenMsg(seeds ? t('gen.drawing', { n: seeds.length }, '正在抽 {n} 粒…（每粒都要合成一次，慢一点）') : t('gen.synthesizing', null, '正在合成…（长句要等一会儿）'));
          const result = await getJson('/voice-breeze/gen', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              text,
              name: String(form.name || '').trim() || undefined,
              mode,
              seeds,
              voice: mode === 'design' ? undefined : (String(form.voice || '').trim() || undefined),
              instructions: mode === 'clone' ? undefined : (String(form.instructions || '').trim() || undefined),
              ...genSamplingFromForm(form),
              style: genStyleFromForm(form),
              // VoicePanel 里没有 `sessionId` 变量（那是 dock 的），会话只从共享仓拿（`store.sessionId`）
              session: store.sessionId,
            }),
          });
          setGenBusy(false);
          if (!result.ok) {
            setGenMsg(t('gen.fail', { detail: (result.data && result.data.error) || result.status || '' }, '生成失败：{detail}'));
            return;
          }
          // 抽卡回来是一批：不自动播，让用户自己挑（点了才播）
          const picked = (result.data && result.data.items) || null;
          if (Array.isArray(picked) && picked.length > 1) {
            setGenMsg(t('gen.drawn', { n: picked.length, seeds: picked.map((one) => one.seed).join(' / ') }, '抽了 {n} 粒（seed {seeds}）· 都没播 · 下面点哪条播哪条'));
            await loadGen();
            return;
          }
          const item = (result.data && result.data.item) || null;
          const play = (result.data && result.data.play) || null;
          const newVoiceId = String((result.data && result.data.voiceId) || '').trim();
          if (newVoiceId) {
            setGenVoiceLib('mine');
            setGenForm((prev) => ({ ...(prev || {}), voice: newVoiceId }));
          }
          playBaseMsg = item
            ? t('gen.generated', { file: item.file, dur: prettyDuration(item.durationMs) || t('gen.durUnknown', null, '时长未知'), size: prettyBytes(item.bytes) }, '已生成 {file}（{dur}，{size}）')
            : t('gen.generatedShort', null, '已生成');
          setGenMsg(play && play.url ? t('gen.playing', { base: playBaseMsg }, '{base}，正在播…') : playBaseMsg);
          await loadGen();
          if (play && play.url && bus.handlers) {
            playPayload = { id: play.id, url: play.url, chars: text.length };
          }
        } finally {
          submitLock.current = false;
        }
        if (playPayload && bus.handlers) {
          const heard = await bus.handlers.playItems([playPayload], '');
          setGenMsg(!heard
            ? playBaseMsg
            : heard.stopped
              ? t('gen.stopped', { base: playBaseMsg }, '{base} · 已停止')
              : heard.failed
                ? t('gen.noPlay', { base: playBaseMsg }, '{base} · 没播出来（下面那行写了原因）')
                : t('gen.done', { base: playBaseMsg }, '{base} · 播放完毕'));
        }
      }, [genForm, loadGen, genCaps, submitConvert]);


      const genPost = useCallback(async (payload) => {
        const result = await getJson('/voice-breeze/gen', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (result.ok) {
          setGenInfo(result.data);
          setGenMsg('');
        } else {
          setGenMsg(t('msg.opFail', { detail: (result.data && result.data.error) || result.status || '' }, '操作失败：{detail}'));
        }
        return result;
      }, []);

      const playGen = useCallback(async (item) => {
        if (!item || !item.url || !bus.handlers) return;
        await bus.handlers.playItems([{ id: item.file, url: item.url, chars: item.chars }], '');
      }, []);

      /**
       * G4a（1.0.8）：**批量生成**。一行一条，最多 20 条。
       *
       * 与「生成并播放」的区别（三条都要说清，不然用户会以为是同一个按钮）：
       *  ① 每条**各自落盘**、**一条都不自动播**（N 条一起进队列会吵成一团，同抽卡的理由）；
       *  ② **不抽卡**：抽卡是"同一句 × N 个种子"，批量是"N 句 × 每个 1 次"，两件事不要叠；
       *  ③ **失败的照样往下走**：某行太长/被引擎拒了就记进 `failed`，不让它把后面的行一起废掉。
       * 截断到 20 条在客户端先做一次：顺手把"太长了"这句话在点之前就说清楚，别等宿主回 400。
       */
      const submitBatch = useCallback(async () => {
        const lines = String(genBatch || '')
          .split(/\r?\n/)
          .map((one) => one.trim())
          .filter(Boolean);
        if (!lines.length) { setGenMsg(t('gen.batchNeedLines', null, '批量要先写几行文本（一行一条）')); return; }
        if (lines.length > 20) { setGenMsg(t('gen.batchMax', { n: lines.length }, '一次最多 20 条（现在 {n} 行）—— 分两批来吧')); return; }
        if (submitLock.current) return;
        submitLock.current = true;
        setGenBusy(true);
        setGenMsg(t('gen.batchRunning', { n: lines.length }, '正在批量生成 {n} 条…（引擎串行，一条一条来；都不自动播）'));
        try {
          const mode = genModeOf(genForm, genCaps);
          const result = await getJson('/voice-breeze/gen', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'batch',
              texts: lines,
              namePrefix: String(genForm.name || '').trim() || undefined,
              mode,
              voice: mode === 'design' ? undefined : (String(genForm.voice || '').trim() || undefined),
              instructions: mode === 'clone' ? undefined : (String(genForm.instructions || '').trim() || undefined),
              ...genSamplingFromForm(genForm),
              style: genStyleFromForm(genForm),
              session: store.sessionId,
            }),
          });
          const data = (result.data && typeof result.data === 'object') ? result.data : {};
          if (!result || typeof result.ok !== 'boolean') {
            setGenMsg(t('gen.batchNoReply', null, '批量失败：前端没拿到宿主回执（多半是代码 bug，请把这句发我）'));
            return;
          }
          if (!result.ok) {
            setGenMsg(t('gen.batchFail', { detail: data.error || (result.status ? `HTTP ${result.status}` : t('msg.hostNoReply', null, '宿主没有响应')) }, '批量失败：{detail}'));
            return;
          }
          const took = Number(data.take) || 0;
          const failed = Array.isArray(data.failed) ? data.failed : [];
          setGenMsg(failed.length
            ? t('gen.batchPartial', { took, failed: failed.length, list: failed.map((one) => t('gen.batchFailRow', { n: one.index + 1, text: one.text, err: one.error }, '第 {n} 行「{text}」{err}')).join(t('common.listSep', null, '；')) }, '批量完成 {took} 条，{failed} 条失败：{list}')
            : t('gen.batchDone', { took }, '批量完成 {took} 条（都没自动播，去下面列表里点着听）'));
        } finally {
          submitLock.current = false;
          setGenBusy(false);
        }
        await loadGen();
      }, [genBatch, genForm, genCaps, loadGen]);

      /**
       * G4c（1.0.8）：**拖拽排序**。把 `fromFile` 挪到 `toFile` 的位置，整张顺序写给宿主。
       *
       * 为什么整张传而不是"交换两条"：顺序是 index 的数组顺序，一次给全量才没有中间态
       * （交换两次 = 两次写盘，中间崩一次就乱了）。宿主那边 `reorderEntries()` 还会去重、
       * 丢弃不存在的名字、把没提到的补齐 —— 客户端算错也只是"顺序不对"，不会丢记录。
       */
      const reorderGen = useCallback(async (fromFile, toFile) => {
        if (!fromFile || !toFile || fromFile === toFile) return;
        const files = ((genInfo && genInfo.items) || []).map((one) => one.file);
        const from = files.indexOf(fromFile);
        const to = files.indexOf(toFile);
        if (from < 0 || to < 0) return;
        const order = files.slice();
        const [moved] = order.splice(from, 1);
        order.splice(to, 0, moved);
        const result = await genPost({ action: 'reorder', order });
        if (result.ok) setGenMsg(t('gen.orderSaved', null, '顺序已保存（只影响这个列表，不动文件）'));
      }, [genInfo, genPost]);

      const wakeWordActual = String((state.wake && state.wake.word) || '轻语在吗');
      const [wakeWordDraft, setWakeWordDraft] = useState(wakeWordActual);
      useEffect(() => { setWakeWordDraft(wakeWordActual); }, [wakeWordActual]);

      // ───────── 1.3.20：安装与体检页状态（全部 hook 放在早退点之前）─────────
      const [setupInfo, setSetupInfo] = useState(null);
      const [setupBusy, setSetupBusy] = useState(false);
      const [setupMsg, setSetupMsg] = useState('');
      const [probeInfo, setProbeInfo] = useState(null);
      const [instForm, setInstForm] = useState({
        dir: '',
        tier: 'q8_0',
        voicePreset: 'girl',
        source: 'auto',
        nonCommercial: false,
        localProgram: '',
        localWeights: '',
      });
      const [micTest, setMicTest] = useState({ state: 'idle', detail: '' });
      const [verifyState, setVerifyState] = useState({ running: false, items: [] });
      const [bannerDismissed, setBannerDismissed] = useState(false);

      const loadSetup = useCallback(async () => {
        const reply = await api.setupStatus();
        if (reply && reply.ok && reply.data) {
          setSetupInfo(reply.data);
          return reply.data;
        }
        return null;
      }, []);

      useEffect(() => {
        if (!shared.panelOpen) return undefined;
        void loadSetup();
        return undefined;
      }, [shared.panelOpen, tab, loadSetup]);

      const setupInstallingNow = Boolean(
        (setupInfo && setupInfo.tts && setupInfo.tts.installJob && setupInfo.tts.installJob.state === 'running')
        || (setupInfo && setupInfo.wake && setupInfo.wake.modelJob && setupInfo.wake.modelJob.state === 'running'),
      );
      useEffect(() => {
        if (!shared.panelOpen || !setupInstallingNow) return undefined;
        let activeTimer = true;
        const tid = setInterval(async () => {
          if (!activeTimer) return;
          const fresh = await loadSetup();
          const stillGoing = Boolean(
            (fresh && fresh.tts && fresh.tts.installJob && fresh.tts.installJob.state === 'running')
            || (fresh && fresh.wake && fresh.wake.modelJob && fresh.wake.modelJob.state === 'running'),
          );
          if (!stillGoing) void api.refresh();
        }, 1000);
        return () => { activeTimer = false; clearInterval(tid); };
      }, [shared.panelOpen, setupInstallingNow, loadSetup]);

      const missingSummary = (() => {
        const labels = [];
        const si = setupInfo || null;
        const ttsUsingCloud = si ? Boolean(si.tts && si.tts.usingCloud) : (state.engineKind && state.engineKind !== 'breeze');
        const ttsLocalState = si && si.tts ? si.tts.localState : ((state.install && state.install.state) || '');
        if (!ttsUsingCloud && ttsLocalState === 'missing') labels.push(t('missing.tts', null, '发声引擎未装'));
        else if (!ttsUsingCloud && ttsLocalState === 'stopped') labels.push(t('missing.ttsStopped', null, '发声引擎未启'));
        else if (ttsUsingCloud && si && si.tts && !si.tts.ready) labels.push(t('missing.cloud', null, '云端引擎离线'));
        const wakeOn = Boolean(state.wake && state.wake.enabled);
        if (wakeOn) {
          const wakeModMissing = si && si.wake
            ? !si.wake.modelInstalled
            : Boolean(state.wakeStatus && state.wakeStatus.installed === false);
          if (wakeModMissing) labels.push(t('missing.wakeModel', null, '唤醒模型未装'));
          if (si && si.wake && !si.wake.sherpaFound) labels.push(t('missing.wakeRuntime', null, '缺唤醒运行时'));
          if (!hasRemoteSpeechService()) labels.push(t('missing.asr', null, '缺语音识别插件'));
        }
        return { count: labels.length, labels };
      })();

      const startDrag = (event) => {
        if (event.button !== 0 && event.pointerType === 'mouse') return;
        const cur = effRef.current || shown;
        dragRef.current = { sx: event.clientX, sy: event.clientY, ox: cur.x, oy: cur.y };
        posRef.current = cur;
        event.preventDefault();
      };

      const inPanel = !!state.controlsInPanel;

      // ── 面板里的小积木（卡片 / 卡片头 / 说明 / 徽标 / 分隔线）──
      // 目的：三页里每一块信息都有边框、有标题、有说明，间距统一走 U 的刻度，
      // 不再"所有东西一个样"。
      const card = (key, children) => h('div', { key, style: U.card }, children);
      const cardHead = (key, title, extra) => h('div', { key, style: U.cardHead }, [
        h('span', { key: 't', style: U.cardTitle }, title),
        ...(Array.isArray(extra) ? extra : (extra ? [extra] : [])),
      ]);
      const hint = (key, text, strong) => h('div', { key, style: strong ? U.hintStrong : U.hint }, text);
      /* 1.3.15：语音唤醒卡上那几小块文字（页面上只留状态，所以样式要小一号） */
      const WAKE_TXT_IDLE = { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' };
      const WAKE_TXT_OK = { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-state-success-primary)' };
      const WAKE_TXT_WARN = { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)' };
      const WAKE_LABEL = { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' };
      /** 状态点：绿=正常、灰=关闭/待机、红=异常（与 dock 上那个开关前的点同一套颜色） */
      const dotStyle = (kind) => ({
        width: 7,
        height: 7,
        borderRadius: '50%',
        flex: '0 0 auto',
        background: kind === 'on'
          ? 'var(--dsw-alias-state-success-primary)'
          : (kind === 'err' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-idle-primary)'),
      });
      const statusLine = (key, kind, label, text) => h('span', {
        key,
        style: { display: 'inline-flex', alignItems: 'center', gap: 6 },
      }, [
        h('span', { key: 'l', style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' } }, label),
        text ? h('span', {
          key: 'v',
          style: { fontSize: 11.5, fontWeight: 700, color: 'var(--dsw-alias-label-primary)' },
        }, text) : null,
        // 圆点放在文字**右边**；kind 为空 = 这一项不要圆点
        kind ? h('span', { key: 'd', style: dotStyle(kind) }) : null,
      ]);
      const divider = (key) => h('div', { key, style: U.divider });
      const sceneLabel = sel.startsWith('scene:') ? sel.slice('scene:'.length) : '';

      /**
       * 2026-11-18：**渲染期兜底**。
       *
       * 面板是"一个组件画五页"，任何一页在**渲染期**抛错都会把整棵子树带走 ——
       * 表现就是「点开就消失、之后再点 🎙 也打不开」（`panelOpen` 还是 true，界面上却什么都没有）。
       * 这一段把"把五页都算出来"这件事挪进一个 `try` 里：哪一页炸了，就只有那一页的位置变成
       * 一张错误卡，标题栏与页签行照旧 —— 用户能拖、能关、能切页。
       *
       * **必须是"传函数"而不是直接算**：数组元素在回调里求值，异常才会真的落进 `catch`。
       */
      const safeParts = (build) => {
        try {
          return build();
        } catch (error) {
          const message = String((error && error.message) || error);
          // 现场留痕：界面上的错和日志里的错必须在同一个地方对得上（这个教训）
          clog(`page:render-fail tab=${tab} ${message}`);
          return [h('div', {
            key: 'render-fail',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: 12,
              borderRadius: 8,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-layer-1)',
              color: 'var(--dsw-alias-label-primary)',
              fontSize: 12,
              lineHeight: 1.6,
            },
          }, [
            h('div', { key: 't', style: { fontWeight: 700 } }, t('panel.renderFail', { tab }, '⚠ 「{tab}」这一页渲染出错')),
            h('div', {
              key: 'm',
              style: { color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
            }, message),
            h('div', {
              key: 'x',
              style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
            }, t('panel.renderFailTip', null, '面板还活着：切到别的页签再切回来就是干净的；这条已写进 events.log 的 client 时间线。')),
          ])];
        }
      };

      /**
       * （G2）：生成页。**控件按宿主给的 `caps` 现渲染**（`/engine` 快照里的那一段，
       * 与「引擎」页风格块同源 = `engineCaps()` 唯一真相）：
       * breeze / 普通兼容端点只出「文本 + 音色 + 文件名 + 目录」；MiniMax 才多出情绪 / 音效 / 三个数字 / 调音台。
       * 这里**不做第二份"这家支持什么"的判断**，也不按域名猜（那是引擎页的历史教训）。
       */
      const genPage = () => {
        const info = genInfo;
        const caps = genCaps || {};
        const items = (info && info.items) || [];
        const form = genForm;
        const upd = (patch) => setGenForm((prev) => ({ ...prev, ...patch }));
        const emotions = Array.isArray(caps.emotions) ? caps.emotions : [];
        const maxChars = Number(caps.maxChars) || 2000;
        /*
         * B1（0.98.0）：模式**只认宿主给的 `caps.modes`**（`engineCaps()` 那一份真相）。
         * 表单里留着一个这家不认的模式时，退回它支持的最后一个（breeze → direction、
         * minimax → clone），别把 `direction` 发给一个没有指令概念的引擎。
         */
        const modes = Array.isArray(caps.modes) && caps.modes.length ? caps.modes : ['clone'];
        // 与 `submitGen` 用**同一个**判断，避免"界面显示变声、实际提交 design"这类错位
        const mode = genModeOf(form, caps);
        const MODE_LABEL = { design: t('gen.modeDesign', null, '设计声'), clone: t('gen.modeClone', null, '克隆声'), direction: t('gen.modeDirection', null, '指挥语气'), changer: t('gen.modeChanger', null, '变声') };
        /*
         * 2026-11-18：变声期间把按钮按下去。
         * `/state.converting` 是宿主给的（`convertBusy > 0`）—— 引擎单并发，连续点几次会让
         * 每次请求都排队 409，而用户视觉上只看到"点了没反应"，于是继续点。
         * 这里给一个**看得见的忙态**（文案也换掉），比后台偷偷排队友好。
         */
        const converting = Boolean(shared.state && shared.state.converting);
        const busyNow = genBusy || (mode === 'changer' && converting);
        // 键集必须两个状态完全一致（坑 13），所以只改值不增删键
        const modeBtnStyle = (one) => ({
          ...U.btnTiny,
          fontWeight: mode === one ? 700 : 400,
          color: mode === one ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        });
        const rowStyle = { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' };
        const numInput = (key, placeholder, value, width) => h('input', {
          key,
          value: value === undefined || value === null ? '' : String(value),
          placeholder,
          'aria-label': placeholder,
          spellCheck: false,
          inputMode: 'decimal',
          onChange: (event) => upd({ [key]: event.target.value }),
          style: { ...INPUT_STYLE, flex: `0 0 ${width || 58}px`, minWidth: 0, textAlign: 'center' },
        });
        /*
         * B2（0.99.0）：采样格子按能力现渲染（`seed` 单独一行，因为要配「抽卡」粒数）。
         *
         * **这段必须待在 `numInput` 定义之后**：它是立即执行的 IIFE，写在前面就会在渲染期
         * 撞上 `const numInput` 的暂时性死区（TDZ）—— `node --check` 查不出来，一进「生成」页
         * 就抛 `Cannot access 'numInput' before initialization`，React 随即卸掉整个面板
         * （表现：点开就消失、再点 🎙 也打不开）。见 `logs/162` / `06` 坑 41。
         */
        const sampling = Array.isArray(caps.sampling) ? caps.sampling : [];
        const sampleCells = (() => {
          const cells = [];
          const put = (key, label, width) => {
            if (!sampling.includes(key)) return;
            cells.push(numInput(key, label, form[key], width));
          };
          /*
           * 变声档是**另一套参数与默认值**（`docs/voice-conversion.md`）：
           * `temperature 0.3 / top_k 1 / cfg_scale 1.0 / seed 42`，**近乎贪心** ——
           * 官方明说开采样会让源音色漏回来，所以那四格只给这几项，placeholder 写死转换默认值。
           */
          if (mode === 'changer') {
            cells.push(numInput('temperature', t('gen.ph.temperature03', null, '温度(0.3)'), form.temperature, 78));
            cells.push(numInput('top_k', 'top_k(1)', form.top_k, 70));
            cells.push(numInput('cfg_scale', t('gen.ph.cfg1', null, '引导(1)'), form.cfg_scale, 74));
            cells.push(numInput('seed', t('gen.ph.seed42', null, '种子(42)'), form.seed, 76));
            return cells;
          }
          // 引导强度排第一：它是"设计/指挥/克隆"三档差别最大的那一项
          if (sampling.includes('cfg_scale')) {
            const auto = mode === 'design' ? 4 : (mode === 'clone' ? 1 : 2.5);
            cells.push(numInput('cfg_scale', t('gen.ph.cfgAuto', { auto }, '引导(空={auto})'), form.cfg_scale, 88));
          }
          put('temperature', t('gen.ph.temperature', null, '温度'), 70);
          put('top_k', 'top_k', 62);
          put('top_p', 'top_p', 62);
          put('repetition_penalty', t('gen.ph.repPenalty', null, '重复罚'), 70);
          put('max_new_tokens', t('gen.ph.maxFrames', null, '帧上限'), 70);
          put('split_chars', t('gen.ph.split', null, '切分'), 62);
          return cells;
        })();
        return h('div', { key: 'gen', style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
          card('genform', [
            cardHead('h', t('gen.cardTitle', null, '生成一段音频')),
            modes.length > 1 ? h('div', { key: 'modes', role: 'group', 'aria-label': t('gen.mode', null, '模式'), style: rowStyle }, [
              h('span', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, t('gen.mode', null, '模式')),
              ...modes.map((one) => h('button', {
                key: one,
                type: 'button',
                'aria-pressed': mode === one,
                style: modeBtnStyle(one),
                onClick: () => upd({ mode: one }),
              }, MODE_LABEL[one] || one)),
            ]) : null,
            modes.length > 1 ? hint('mh', mode === 'design'
              /*
               * 1.3.7：设计档有两套完全不同的语义，**照能力位分流、不猜 kind**：
               *  - `caps.designEndpoint`（MiniMax）：描述 → 一把新 voice_id + 一段试听，代价是一次真请求；
               *  - 否则（本机 breeze）：描述直接当"音色"合成一段音频，一步到位。
               * 以前两档共用一句文案，云端用户会以为"描述+文本"只是试听，不知道主产物是新音色 id。
               */
              ? (caps.designEndpoint
                ? t('gen.tip.designMini1', { max: Number(caps.previewMaxChars) || 500 }, '设计声（造音色）：描述 → 一把新嗓子，试听文本 ≤{max} 字；')
                  + t('gen.tip.designMini2', null, '造好的 id 会当场进下面「我的」档并选中，可直接拿去用。')
                : t('gen.tip.design', null, '设计声：不给音色，照下面那段描述现造一把嗓子；同 seed 可复现。引导 4。'))
              : (mode === 'clone'
                ? t('gen.tip.clone', null, '克隆声：只换嗓子、不带指令（要语气请切「指挥语气」）。引导 1。')
                : (mode === 'changer'
                  ? t('gen.tip.changer', null, '变声：拿一段已有录音换成目标音色，保留内容与节奏；KEEP MELODY 0 说话 / 1~2 唱歌。')
                  : t('gen.tip.direction', null, '指挥语气：在给定音色上按指令演。引导 2.5，3 以上易刺耳。')))) : null,
            // 1.3.15：只留"当前引擎 + 单次上限"。
            // 其余三句（只出 wav / 生成完自动播 / 去引擎页改全局）都删了 —— 前两句是行为不是信息，
            // 第三句在「引擎」页的入口本来就在旁边。
            hint('d', t('gen.engineLine', { kind: caps.kind || 'breeze', max: maxChars }, '当前引擎：{kind} · 单次最多 {max} 字')),
            /*
             * B3：变声的**源音频**（三入口里面板能用的两个）。
             * 第三个「工具传本机路径」只对模型开放 —— 浏览器端不该有能力让宿主读任意本机文件。
             */
            mode === 'changer' ? h('div', { key: 'src', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
              h('div', { key: 'row', style: rowStyle }, [
                h('span', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, t('gen.src', null, '源音频')),
                h('select', {
                  key: 'pick',
                  value: form.srcFile ? '' : form.srcName,
                  'aria-label': t('gen.src', null, '源音频'),
                  onChange: (event) => {
                    if (genFileRef.current) genFileRef.current.value = '';
                    upd({ srcName: event.target.value, srcFile: null });
                  },
                  style: { ...INPUT_STYLE, flex: '1 1 200px', minWidth: 0 },
                }, [
                  h('option', { key: '', value: '' }, items.length ? t('gen.srcPick', null, '从下面的生成列表里挑一条') : t('gen.srcEmpty', null, '（生成列表还是空的）')),
                  ...items.map((one) => h('option', { key: one.file, value: one.file },
                    one.file + (one.durationMs ? t('fmt.parenDur', { dur: prettyDuration(one.durationMs) }, '（{dur}）') : ''))),
                ]),
              ]),
              h('div', { key: 'row2', style: rowStyle }, [
                h('input', {
                  key: 'file',
                  ref: genFileRef,
                  type: 'file',
                  accept: '.wav,audio/wav',
                  'aria-label': t('gen.srcUploadAria', null, '上传源音频 WAV 文件'),
                  onChange: (event) => {
                    const picked = (event.target.files && event.target.files[0]) || null;
                    // 上传与"列表里挑"互斥：选了文件就把列表选择清掉，免得用户以为两个都生效
                    upd({ srcFile: picked, srcName: picked ? '' : form.srcName });
                  },
                  style: { ...INPUT_STYLE, flex: '1 1 220px', paddingTop: 3, fontSize: 11 },
                }),
                form.srcFile ? h('span', { key: 'n', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  t('gen.srcSelected', { name: form.srcFile.name, size: prettyBytes(form.srcFile.size) }, '已选：{name}（{size}）')) : null,
              ]),
              h('span', { key: 'tip', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                converting
                  ? t('gen.convertBusy', null, '⚠ 引擎正在处理上一段变声（单并发）—— 等它回来再点，播报这会儿也会排队。')
                  : t('gen.convertNote', null, '只收 wav。变声是非流式的：引擎要先编码完整个源才出声，长素材会比生成慢得多。')),
            ]) : null,
            h('textarea', {
              key: 'text',
              value: form.text,
              'aria-label': mode === 'changer' ? t('gen.aria.transcript', null, '源录音逐字稿') : t('gen.aria.text', null, '要合成的文本'),
              placeholder: mode === 'changer'
                ? t('gen.ph.transcript', null, '源录音的逐字稿（可选；唱歌时强烈建议给，不给稿容易把词听成别的）')
                : t('gen.ph.text', null, '要合成的文本（可以写停顿记号；认不认识看引擎能力）'),
              spellCheck: false,
              onChange: (event) => upd({ text: event.target.value }),
              style: { ...TEXTAREA_STYLE, minHeight: 92 },
            }),
            h('div', { key: 'row1', style: rowStyle }, [
              h('input', {
                key: 'name',
                value: form.name,
                'aria-label': t('gen.aria.filename', null, '文件名'),
                placeholder: t('gen.ph.filename', null, '文件名（可空，默认取文本前 12 字）'),
                spellCheck: false,
                onChange: (event) => upd({ name: event.target.value }),
                style: { ...INPUT_STYLE, flex: '1 1 160px' },
              }),
              /*
               * 2026-11-17 用户定：**该模式没有的控件直接不渲染，不置灰** —— 置灰既占地方又像坏了。
               * 设计声不需要音色（模式那行已经说明"不给音色"），所以这一格整个空出来给文件名。
               */
              /*
               * 1.3.6：**音色库分档**。
               *
               * 用户的原话：MiniMax 自带 300+ 系统音色，把「我的设计」混在同一个下拉里，
               * 想找自己造的那一把等于大海捞针（328 条里它排在最后）。
               * 所以这里加一个「库」切换：**我的**（复刻 + 设计，宿主 `voiceGroups.mine`）/ **系统**（其余）。
               * 造完音色会自动切到「我的」并选中它 —— 造了就能立刻用。
               */
              mode === 'design' ? null : (genVoices.length ? (() => {
                const mineSet = new Set(((genGroups && genGroups.mine) || []).map(String));
                const sysGroup = (genGroups && Array.isArray(genGroups.system)) ? genGroups.system : [];
                const hasGroups = mineSet.size > 0 || sysGroup.length > 0;
                const mineVoices = genVoices.filter((one) => mineSet.has(String(one.id)));
                const sysVoices = genVoices.filter((one) => !mineSet.has(String(one.id)));
                const shown = hasGroups ? (genVoiceLib === 'mine' ? mineVoices : sysVoices) : genVoices;
                return h('div', {
                  key: 'voice',
                  style: { display: 'flex', gap: 6, alignItems: 'center', flex: '1 1 100%', minWidth: 0 },
                }, [
                  hasGroups ? h('div', { key: 'lib', style: { display: 'flex', gap: 2, flex: '0 0 auto' } },
                    [['mine', t('lib.mine', { n: mineVoices.length }, '我的（{n}）')], ['system', t('lib.system', { n: sysVoices.length }, '系统（{n}）')]].map(([lib, label]) => h('button', {
                      key: lib,
                      type: 'button',
                      style: {
                        ...U.btnTiny,
                        backgroundColor: genVoiceLib === lib ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-layer-1)',
                        borderColor: genVoiceLib === lib ? 'currentcolor' : 'var(--dsw-alias-border-l2)',
                      },
                      onClick: () => setGenVoiceLib(lib),
                    }, label))) : null,
                  h('select', {
                    key: 'sel',
                    value: form.voice,
                    'aria-label': t('status.voice', null, '音色'),
                    onChange: (event) => upd({ voice: event.target.value }),
                    style: { ...INPUT_STYLE, flex: '1 1 180px', minWidth: 0 },
                  }, [
                    h('option', { key: '', value: '' }, t('gen.voiceSession', null, '音色：用当前会话音色')),
                    ...shown.map((one) => h('option', { key: one.id, value: one.id },
                      one.name && one.name !== one.id ? `${one.name} · ${one.id}` : one.id)),
                    shown.length ? null : h('option', { key: '__empty', value: '', disabled: true },
                      genVoiceLib === 'mine' ? t('gen.noVoiceMine', null, '（这库里还没有音色，去引擎页造一把）') : t('gen.noVoiceSys', null, '（系统库是空的，去引擎页拉一次清单）')),
                  ]),
                ]);
              })() : h('input', {
                key: 'voice',
                value: form.voice,
                'aria-label': t('status.voice', null, '音色'),
                placeholder: t('gen.ph.voiceId', null, '音色 id（这家不提供清单，可留空）'),
                spellCheck: false,
                onChange: (event) => upd({ voice: event.target.value }),
                style: { ...INPUT_STYLE, flex: '1 1 180px' },
              })),
            ]),
            // 按能力现渲染：情绪（这家有情绪档才出）
            (emotions.length || caps.voiceModify) ? h('div', { key: 'caps1', style: rowStyle }, [
              emotions.length ? h('select', {
                key: 'emotion',
                value: form.emotion,
                'aria-label': t('gen.aria.emotion', null, '情绪'),
                onChange: (event) => upd({ emotion: event.target.value }),
                style: { ...INPUT_STYLE, flex: '1 1 140px' },
              }, [
                h('option', { key: '', value: '' }, t('gen.emotionAuto', null, '情绪：自动（用全局）')),
                ...emotions.map((one) => h('option', { key: one, value: one }, t('style.emotion', { name: one }, '情绪：{name}'))),
              ]) : null,
              caps.voiceModify ? h('select', {
                key: 'fx',
                value: form.soundEffects,
                'aria-label': t('gen.aria.fx', null, '音效'),
                onChange: (event) => upd({ soundEffects: event.target.value }),
                style: { ...INPUT_STYLE, flex: '1 1 140px' },
              }, [
                h('option', { key: '', value: '' }, t('style.fxNone', null, '音效：无')),
                h('option', { key: 'spacious_echo', value: 'spacious_echo' }, t('style.fxEcho', null, '音效：空旷回声')),
                h('option', { key: 'auditorium_echo', value: 'auditorium_echo' }, t('style.fxHall', null, '音效：礼堂')),
                h('option', { key: 'lofi_telephone', value: 'lofi_telephone' }, t('style.fxPhone', null, '音效：电话')),
                h('option', { key: 'robotic', value: 'robotic' }, t('style.fxRobot', null, '音效：机器人')),
              ]) : null,
            ]) : null,
            // 按能力现渲染：三个数字（只有认识 voice_setting 的引擎才出）
            caps.voiceSetting ? h('div', { key: 'caps2', style: rowStyle }, [
              numInput('speed', t('style.speed', null, '语速'), form.speed, 58),
              numInput('vol', t('style.vol', null, '音量'), form.vol, 58),
              numInput('pitch', t('style.pitch', null, '音调'), form.pitch, 58),
              caps.voiceModify ? numInput('vmPitch', t('style.vmPitch', null, '低沉↔明亮'), form.vmPitch, 86) : null,
              caps.voiceModify ? numInput('vmIntensity', t('style.vmIntensity', null, '有力↔柔和'), form.vmIntensity, 86) : null,
              caps.voiceModify ? numInput('vmTimbre', t('style.vmTimbre', null, '厚重↔清脆'), form.vmTimbre, 86) : null,
            ]) : null,
            caps.voiceSetting ? hint('sh', t('gen.styleHint', null, '语速 0.5~2 · 音量 0.01~10 · 音调 ±12 · 调音台三项 ±100（0 或留空 = 不动）')) : null,
            // 混音（只在 `caps.timbreMix` 为真时出现）。规则跟「引擎」页同一套：
            // 最多 4 条、权重 1~100、**少于两条不生效**（`genStyleFromForm()` 里就按这个筛）。
            caps.timbreMix ? (() => {
              const mixes = Array.isArray(form.mixes) ? form.mixes : [];
              const setMixes = (next) => upd({ mixes: next.slice(0, 4) });
              const options = genVoices.length ? genVoices : [{ id: '', name: t('gen.mixNoList', null, '（先切到引擎页拉一次清单）') }];
              return h('div', { key: 'mix', style: { display: 'flex', flexDirection: 'column', gap: 4 } }, [
                h('div', { key: 'h', style: rowStyle }, [
                  h('span', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                    t('mix.title', { n: mixes.length }, '多音色混音（{n}/4，至少两条才生效）')),
                  h('button', {
                    key: 'add',
                    type: 'button',
                    disabled: mixes.length >= 4,
                    style: { ...U.btnTiny, opacity: mixes.length >= 4 ? 0.4 : 1 },
                    onClick: () => setMixes([...mixes, { voice_id: (genVoices[0] && genVoices[0].id) || '', weight: 50 }]),
                  }, t('common.addOne', null, '＋ 加一个')),
                ]),
                ...mixes.map((one, i) => h('div', { key: `m${i}`, style: rowStyle }, [
                  h('select', {
                    key: 'v',
                    value: one.voice_id || '',
                    'aria-label': t('status.voice', null, '音色'),
                    style: { ...INPUT_STYLE, flex: '1 1 auto', minWidth: 0 },
                    onChange: (event) => {
                      const next = mixes.slice();
                      next[i] = { ...one, voice_id: event.target.value };
                      setMixes(next);
                    },
                  }, options.map((v, idx) => {
                    const vid = typeof v === 'string' ? v : String((v && v.id) || '');
                    const vname = typeof v === 'string' ? v : String((v && v.name) || '');
                    return h('option', { key: vid || `__opt_${idx}`, value: vid },
                      vname && vname !== vid ? (vid ? `${vname} · ${vid}` : vname) : vid);
                  })),
                  h('input', {
                    key: 'w',
                    value: one.weight === undefined || one.weight === null ? '' : String(one.weight),
                    'aria-label': t('mix.weight', null, '权重'),
                    placeholder: t('mix.weight', null, '权重'),
                    spellCheck: false,
                    inputMode: 'numeric',
                    style: { ...INPUT_STYLE, flex: '0 0 62px', minWidth: 0, textAlign: 'center' },
                    onChange: (event) => {
                      const next = mixes.slice();
                      next[i] = { ...one, weight: event.target.value };
                      setMixes(next);
                    },
                  }),
                  h('button', {
                    key: 'x',
                    type: 'button',
                    style: U.btnTiny,
                    onClick: () => setMixes(mixes.filter((_x, k) => k !== i)),
                  }, t('common.del', null, '删')),
                ])),
              ]);
            })() : null,
            // B3：KEEP MELODY 只有变声档有意义（0 说话 / 1~2 唱歌）
            mode === 'changer' ? h('div', { key: 'keep', style: rowStyle }, [
              h('span', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, 'KEEP MELODY'),
              h('select', {
                key: 'k',
                value: form.keep,
                'aria-label': 'KEEP MELODY',
                onChange: (event) => upd({ keep: event.target.value }),
                style: { ...INPUT_STYLE, flex: '0 0 200px', minWidth: 0 },
              }, [
                h('option', { key: '0', value: '0' }, t('gen.km0', null, '0 · 说话（默认）')),
                h('option', { key: '1', value: '1' }, t('gen.km1', null, '1 · 唱歌：多留一点旋律')),
                h('option', { key: '2', value: '2' }, t('gen.km2', null, '2 · 唱歌：旋律更明显（可能不稳）')),
              ]),
              h('span', { key: 'tip', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                t('gen.kmHint', null, '说话请留 0；>2 会起哄')),
            ]) : null,
            // 克隆声**没有**指令这个概念（带了就变成指挥声），变声也不吃指令 —— 两档都不渲染这格
            (mode === 'clone' || mode === 'changer') ? null : h('input', {
              key: 'inst',
              value: form.instructions,
              'aria-label': mode === 'design' ? t('gen.aria.designDesc', null, '音色描述') : t('gen.aria.toneInstr', null, '语气指令'),
              placeholder: mode === 'design'
                ? t('gen.ph.designDesc', null, '音色描述：身份底座 + 音质特征 + 表达风格 + 场景口音，四要素写全')
                : t('gen.ph.toneInstr', null, '语气指令：情绪 / 语速 / 气声（只有部分引擎认这一项）'),
              spellCheck: false,
              onChange: (event) => upd({ instructions: event.target.value }),
              style: INPUT_STYLE,
            }),
            /*
             * B2（0.99.0）：**高级区默认展开**—— 采样参数是这台的常用旋钮，
             * 收起来等于没有。只渲染 `caps.sampling` 里有的那几格：breeze 全有，minimax/兼容端点
             * 一个都不认，这一整块直接不出现。
             */
            (sampling.includes('seed') && mode !== 'changer') ? h('div', { key: 'seedrow', style: rowStyle }, [
              h('span', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, t('gen.seed', null, '种子')),
              numInput('seed', t('gen.ph.seed', null, '随机种子'), form.seed, 70),
              h('span', { key: 't2', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, t('gen.draw', null, '抽卡')),
              h('select', {
                key: 'take',
                value: form.take,
                'aria-label': t('gen.draw', null, '抽卡'),
                onChange: (event) => upd({ take: event.target.value }),
                style: { ...INPUT_STYLE, flex: '0 0 84px', minWidth: 0 },
              }, ['1', '2', '3', '4'].map((n) => h('option', { key: n, value: n }, t('gen.seedCount', { n }, '{n} 粒')))),
            ]) : null,
            // 折叠条（默认收起）：常用的是种子/抽卡，采样六项是"偶尔才动"的旋钮
            sampleCells.length ? h('button', {
              key: 'adv',
              type: 'button',
              style: { ...U.btnTiny, alignSelf: 'flex-start' },
              onClick: () => setGenAdv((v) => !v),
            }, genAdv
              ? t('gen.advOpen', { what: mode === 'changer' ? t('gen.convParams', null, '转换参数') : t('gen.sampleParams', null, '采样参数') }, '▾ 高级：{what}（收起）')
              : (mode === 'changer'
                ? t('gen.advConv', null, '▸ 高级：转换参数（4 项，默认 0.3 / 1 / 1 / 42）')
                : t('gen.advSample', { n: sampleCells.length }, '▸ 高级：采样参数（{n} 项，默认留空）'))) : null,
            (sampleCells.length && genAdv) ? h('div', { key: 'sample', style: rowStyle }, sampleCells) : null,
            (sampleCells.length && genAdv) ? hint('sh2', mode === 'changer'
              ? t('gen.advHelpConv1', null, '留空 = 转换默认（温度 0.3 / top_k 1 / 引导 1 / 种子 42）。开大采样会让源音色漏回来 ——')
                + t('gen.advHelpConv2', null, '官方就是为此把转换的默认压到近乎贪心。')
              : t('gen.advHelpSample1', null, '留空 = 引擎默认（种子 42；引导按模式：设计 4 / 克隆 1 / 指挥 2.5）。')
                + t('gen.advHelpSample2', null, '温度抬一点更活、也更容易漏字；帧上限是防模型自己跑飞。')) : null,
            /*
             * G4a（1.0.8）：批量。**默认收起** —— 它是偶发操作，摊开会把表单顶长一大截。
             * 用独立的 `genBatch`（不借用表单的 `text`）：批量输入不该把单条正文顶掉，
             * 反过来也一样 —— 用户常常是"先写好一句试听，满意了再批量跑同款参数"。
             */
            (mode === 'changer' ? null : h('div', { key: 'batch', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
              h('button', {
                key: 't',
                type: 'button',
                style: { ...U.btnTiny, alignSelf: 'flex-start' },
                onClick: () => setGenBatchOpen((v) => !v),
              }, genBatchOpen ? t('gen.batchOpen', null, '▾ 批量：一行一条（收起）') : t('gen.batchClosed', null, '▸ 批量：一行一条，最多 20 条')),
              genBatchOpen ? h('textarea', {
                key: 'ta',
                value: genBatch,
                'aria-label': t('gen.aria.batch', null, '批量合成文本'),
                placeholder: t('gen.ph.batch', null, '一行一条，逐条生成、各自落盘；一条都不自动播；失败的行会单独报出来，不影响后面的'),
                spellCheck: false,
                onChange: (event) => setGenBatch(event.target.value),
                style: { ...TEXTAREA_STYLE, minHeight: 78, ...U.mono, fontSize: 11.5 },
              }) : null,
              genBatchOpen ? h('div', { key: 'row', style: rowStyle }, [
                h('button', {
                  key: 'go',
                  type: 'button',
                  style: { ...U.btnTiny, fontWeight: 700, opacity: busyNow ? 0.6 : 1 },
                  disabled: busyNow,
                  onClick: () => void submitBatch(),
                }, busyNow ? t('gen.batchBusy', null, '批量进行中…') : t('gen.batchBtn', null, '批量生成（不播）')),
                h('span', { key: 'n', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  t('gen.batchSummary', { n: String(genBatch || '').split(/\r?\n/).filter((one) => one.trim()).length }, '{n} 行 · 用上面那套模式/音色/采样参数')),
              ]) : null,
            ])),
            divider('gd1'),
            h('div', { key: 'dir', style: rowStyle }, [
              h('input', {
                key: 'd',
                value: genDir,
                'aria-label': t('gen.aria.outDir', null, '输出目录'),
                placeholder: t('gen.ph.outDir', null, '输出目录（留空 = 插件目录下的 generated）'),
                spellCheck: false,
                onChange: (event) => setGenDir(event.target.value),
                style: { ...INPUT_STYLE, flex: '1 1 240px', ...U.mono, fontSize: 11.5 },
              }),
              h('button', {
                key: 'saveDir',
                type: 'button',
                style: U.btnTiny,
                onClick: async () => {
                  const result = await genPost({ action: 'dir', dir: String(genDir || '').trim() });
                  if (result.ok) setGenMsg(t('gen.outDirSet', { dir: (result.data && result.data.dir) || '' }, '输出目录已设为 {dir}'));
                },
              }, t('gen.saveDir', null, '保存目录')),
              h('button', {
                key: 'open',
                type: 'button',
                style: U.btnTiny,
                onClick: () => void openFolder('generated'),
              }, t('gen.showInFolder', null, '在文件夹中显示')),
            ]),
            h('div', { key: 'act', style: rowStyle }, [
              h('button', {
                key: 'go',
                type: 'button',
                style: { ...U.btn, fontWeight: 700, opacity: busyNow ? 0.6 : 1 },
                disabled: busyNow,
                onClick: () => void submitGen(),
              }, busyNow
                ? (mode === 'changer' ? t('gen.btnConverting', null, '正在换声…') : t('gen.btnGenerating', null, '正在生成…'))
                : (mode === 'changer' ? t('gen.btnConvert', null, '换声并播放') : t('gen.btnGenerate', null, '生成并播放'))),
              h('button', {
                key: 'reset',
                type: 'button',
                style: U.btnTiny,
                onClick: () => {
                  if (genFileRef.current) genFileRef.current.value = '';
                  setGenForm({ ...EMPTY_GEN_FORM });
                  setGenMsg('');
                  setGenFilledAt('');
                },
              }, t('gen.clearForm', null, '清空表单')),
              /*
               * 2026-11-18：错误信息以前是个不换行的 `span`，长中文会直接溢出被面板裁掉 ——
               * 用户看到的是"换声失败："后面空着，等于没有信息。现在允许换行、可断词、占满一行，
               * 并且把全文塞进 `title`（悬停能看完整的）。
               */
              genMsg ? h('span', {
                key: 'msg',
                title: genMsg,
                style: {
                  flex: '1 1 100%',
                  minWidth: 0,
                  fontSize: 11,
                  color: 'var(--dsw-alias-label-secondary)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                },
              }, genMsg) : null,
            ]),
          ]),

          card('genlist', [
            cardHead('h', t('gen.listTitle', { n: items.length }, '已生成的音频（{n}）'), [
              h('button', {
                key: 'refresh',
                type: 'button',
                style: U.btnTiny,
                onClick: () => void loadGen(),
              }, t('common.refresh', null, '刷新')),
            ]),
            // 1.3.15：括号里那三条（重名 -1/-2 / 不覆盖 / 删除进 gen-trash）删掉，只留目录本身。
            hint('d', info ? t('gen.outDirLine', { dir: info.dir }, '输出目录：{dir}') : t('common.loading', null, '读取中…')),
            /*
             * G5（1.0.9）：垃圾桶状态 + 手动清空。
             *
             * 为什么要有这一行：删除是"挪进垃圾桶"，删得越多盘上越占地方，而用户看不到它 ——
             * 上限 128 MB 的自动淘汰是兜底，这一行是"知情权"。
             * 交互照旧：点「清理」变「确认清空?」，4 秒不点自己取消（与删除音频同一套手感）。
             */
            (info && info.trash) ? h('div', { key: 'trash', style: rowStyle }, [
              h('span', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                t('gen.trashLine', { n: info.trash.count, size: prettyBytes(info.trash.bytes) }, '垃圾桶：{n} 个 · {size}')
                + t('gen.trashCap', { cap: info.trash.maxBytes > 0 ? prettyBytes(info.trash.maxBytes) : t('gen.unlimited', null, '不限') }, '（上限 {cap}，超了自动删最旧的）')),
              genTrashDel
                ? h('button', {
                  key: 'del2',
                  type: 'button',
                  style: { ...U.btnTiny, ...U.btnDanger },
                  onClick: async () => {
                    const result = await genPost({ action: 'trash-empty' });
                    setGenTrashDel(false);
                    if (result.ok) {
                      const data = result.data || {};
                      setGenMsg(t('gen.trashEmptied', { n: Number(data.count) || 0, size: prettyBytes(Number(data.freed) || 0) }, '垃圾桶已清空：{n} 个 · 释放 {size}'));
                    }
                  },
                }, t('gen.confirmEmpty', null, '确认清空?'))
                : h('button', {
                  key: 'del',
                  type: 'button',
                  style: U.btnTiny,
                  disabled: !info.trash.count,
                  onClick: () => setGenTrashDel(true),
                }, info.trash.count ? t('gen.trashClean', null, '清理') : t('gen.trashIsEmpty', null, '已空')),
              h('button', {
                key: 'open',
                type: 'button',
                style: U.btnTiny,
                onClick: () => void openFolder('gen-trash'),
              }, t('gen.openTrash', null, '打开垃圾桶')),
            ]) : null,
            items.length
              ? h('div', { key: 'list', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                items.map((item, idx) => h('div', {
                  key: item.file,
                  /*
                   * G4c（1.0.8）：拖一条到另一条上 = 挪到它的位置。
                   * 用原生 HTML5 拖放（零依赖，客户端不许引 npm）。
                   * **`opacity` 两个状态都在**（坑 13：键集必须一致，只改值），别在这里增删键。
                   * 1.3.24：内联重命名状态禁用 draggable，避免在重命名输入框里无法鼠标划选文字。
                   */
                  draggable: genRename.from !== item.name,
                  onDragStart: (event) => {
                    if (genRename.from === item.name) { event.preventDefault(); return; }
                    setGenDrag(item.file);
                    try {
                      event.dataTransfer.setData('text/plain', item.file);
                      event.dataTransfer.effectAllowed = 'move';
                    } catch { /* 某些环境禁 dataTransfer，退化成 genDrag */ }
                  },
                  onDragEnd: () => setGenDrag(''),
                  onDragOver: (event) => {
                    if (!genDrag || genDrag === item.file) return;
                    try { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
                  },
                  onDrop: (event) => {
                    try { event.preventDefault(); } catch { /* ignore */ }
                    let from = genDrag;
                    try { from = event.dataTransfer.getData('text/plain') || from; } catch { /* ignore */ }
                    setGenDrag('');
                    void reorderGen(from, item.file);
                  },
                  style: {
                    border: '1px solid var(--dsw-alias-border-l1)',
                    borderRadius: 8,
                    padding: '6px 8px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    opacity: genDrag === item.file ? 0.45 : 1,
                    cursor: genRename.from === item.name ? 'default' : 'grab',
                  },
                }, [
                  h('div', { key: 'r1', style: { ...rowStyle, justifyContent: 'space-between' } }, [
                    h('span', {
                      key: 'n',
                      style: {
                        fontSize: 12,
                        fontWeight: 600,
                        flex: '1 1 auto',
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                      title: item.file,
                    }, item.file),
                    h('span', {
                      key: 'src',
                      style: { ...U.badge, padding: '0 7px' },
                    }, item.source === 'model' ? t('gen.fromModel', null, '模型生成') : t('gen.fromMe', null, '我生成的')),
                    h('button', {
                      key: 'up',
                      type: 'button',
                      disabled: idx === 0,
                      style: { ...U.btnTiny, padding: '1px 5px', opacity: idx === 0 ? 0.35 : 1 },
                      title: t('gen.moveUp', null, '上移'),
                      'aria-label': t('gen.moveUpAria', { file: item.file }, '上移 {file}'),
                      onClick: () => { if (idx > 0) void reorderGen(item.file, items[idx - 1].file); },
                    }, '↑'),
                    h('button', {
                      key: 'down',
                      type: 'button',
                      disabled: idx >= items.length - 1,
                      style: { ...U.btnTiny, padding: '1px 5px', opacity: idx >= items.length - 1 ? 0.35 : 1 },
                      title: t('gen.moveDown', null, '下移'),
                      'aria-label': t('gen.moveDownAria', { file: item.file }, '下移 {file}'),
                      onClick: () => { if (idx < items.length - 1) void reorderGen(item.file, items[idx + 1].file); },
                    }, '↓'),
                    h('button', {
                      key: 'play',
                      type: 'button',
                      style: U.btnTiny,
                      onClick: () => void playGen(item),
                    }, t('common.play', null, '播放')),
                    /*
                     * G4b（1.0.8）：「拿来再生成」—— 把这条记录的**整套参数**填回上面的表单。
                     *
                     * 它替代的是"只回填模型最后那一条"的旧闭环：现在任意一条都能当模板，
                     * 而且 `genFilledAt` 一起写上，免得自动回填逻辑过一会儿又把它盖掉。
                     */
                    h('button', {
                      key: 'refill',
                      type: 'button',
                      style: U.btnTiny,
                      title: t('gen.regenTip', null, '把这条用的文本/模式/音色/种子/采样参数填回上面'),
                      onClick: () => {
                        setGenForm(formFromEntry(item));
                        setGenFilledAt(String(item.at || item.file || ''));
                        setGenMsg(t('gen.refilled', { file: item.file, btn: String(item.genMode || '') === 'changer' ? t('gen.btnConvert', null, '换声并播放') : t('gen.btnGenerate', null, '生成并播放') }, '已把 {file} 的参数填回上面，改完点「{btn}」'));
                      },
                    }, t('gen.regen', null, '再生成')),
                    h('button', {
                      key: 'ren',
                      type: 'button',
                      style: U.btnTiny,
                      onClick: () => setGenRename({ from: item.name, to: item.name }),
                    }, t('common.rename', null, '重命名')),
                    genDel === item.file
                      ? h('button', {
                        key: 'del2',
                        type: 'button',
                        style: { ...U.btnTiny, ...U.btnDanger },
                        onClick: async () => {
                          await genPost({ action: 'delete', name: item.name });
                          setGenDel('');
                        },
                      }, t('common.confirmDelete', null, '确认删除?'))
                      : h('button', {
                        key: 'del',
                        type: 'button',
                        style: U.btnTiny,
                        onClick: () => setGenDel(item.file),
                      }, t('common.delete', null, '删除')),
                  ]),
                  h('div', { key: 'r2', style: U.hint }, [
                    prettyDuration(item.durationMs),
                    prettyBytes(item.bytes),
                    item.engineKind,
                    item.voice || t('gen.currentVoice', null, '当前嗓子'),
                    item.style && item.style.emotion ? t('gen.emotionEq', { name: item.style.emotion }, '情绪={name}') : '',
                    item.source === 'model' ? t('gen.fromModel', null, '模型生成') : '',
                    String(item.at || '').replace('T', ' ').replace(/\..*$/, ''),
                  ].filter(Boolean).join(' · ')),
                  genRename.from === item.name ? h('div', { key: 'r3', style: rowStyle }, [
                    h('input', {
                      key: 'to',
                      value: genRename.to,
                      'aria-label': t('common.rename', null, '重命名'),
                      spellCheck: false,
                      onChange: (event) => setGenRename({ from: item.name, to: event.target.value }),
                      style: { ...INPUT_STYLE, flex: '1 1 180px' },
                    }),
                    h('button', {
                      key: 'ok',
                      type: 'button',
                      style: U.btnTiny,
                      onClick: async () => {
                        const result = await genPost({ action: 'rename', from: item.name, to: genRename.to });
                        if (result.ok) setGenRename({ from: '', to: '' });
                      },
                    }, t('common.ok', null, '确定')),
                    h('button', {
                      key: 'cancel',
                      type: 'button',
                      style: U.btnTiny,
                      onClick: () => setGenRename({ from: '', to: '' }),
                    }, t('common.cancel', null, '取消')),
                  ]) : null,
                ])))
              : hint('none', t('gen.emptyList', null, '还没有生成过。上面写一句、点「生成并播放」，文件就会落在输出目录里；模型生成的也会出现在这里（标「模型生成」）。')),
          ]),
        ]);
      };

      const enginePage = () => {
        const info = engInfo;
        const providers = (info && info.providers) || [];
        const isBreeze = !info || info.active === 'breeze';
        const items = (info && info.items) || [];
        /*
         * 1.3.7：**"能不能删音色"读能力位，不猜域名**。
         * `03` §2.9.17 一直这么写，但 `/engine` 快照以前没带 `caps.canDeleteVoice`，
         * 于是界面只能"有 group 就摆删除按钮" —— 换一家不支持删除的引擎就会点出一个必然失败的按钮。
         */
        const form = engForm;
        let formHost = '';
        try { formHost = new URL((form && form.baseUrl) || '').hostname.toLowerCase(); } catch { formHost = ''; }
        const editingKind = (form && form.kind)
          || ((formHost.includes('minimax') || formHost.includes('minimaxi')) ? 'minimax' : 'openai-compat');
        const canDeleteVoice = editingKind === 'minimax';
        const rowStyle = { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' };

        return h('div', { key: 'eng', style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
          card('cur', [
            cardHead('h', t('engine.current', null, '当前引擎')),
            hint('d', info
              ? t('engine.using', { label: info.effective.label, kind: info.effective.kind, url: info.effective.baseUrl }, '正在用：{label}（{kind}）· {url}')
              : t('common.loading', null, '读取中…')),
            info ? hint('k', info.keyBackend === 'credentials'
              ? t('engine.keyVault', null, '密钥存放在 DSH 凭据库（不会写进 state.json，也不回显）')
              : t('engine.keyLocal', null, 'DSH 凭据库不可用，密钥暂存在本地 keys/ 目录')) : null,
            // §4.9：没有音色清单 → 说清楚「现在用谁 / 为什么藏了 / 想换怎么办」
            (info && info.voiceMode === 'manual') ? hint('g', info.guidance, true) : null,
            info ? divider('dv1') : null,
            info ? h('div', { key: 'act', style: rowStyle }, [
              h('button', {
                key: 'try',
                type: 'button',
                style: U.btnTiny,
                disabled: engBusy,
                onClick: async () => {
                  const result = await getJson('/voice-breeze/say', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ text: t('engine.previewText', null, '这是当前引擎的试听。听得到就说明它活着。'), session: store.sessionId }),
                  });
                  setEngMsg(result.ok ? t('engine.previewSent', null, '试听已发出') : t('engine.previewFail', { status: result.status || '' }, '试听失败：{status}'));
                },
              }, t('engine.sayOne', null, '用当前引擎念一句')),
            ]) : null,
            // （P4a）：把「当前引擎怎么写」摊开给用户看 —— 模型看的是同一份（`tts_state.enginePlaybook`）。
            // 这是 E20 的缺口：数据一直在，只是没地方显示。
            (info && Array.isArray(info.playbook) && info.playbook.length) ? h('details', {
              key: 'pb',
              style: { marginTop: 2 },
            }, [
              h('summary', {
                key: 's',
                style: { cursor: 'pointer', fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' },
              }, t('engine.playbook', { n: info.playbook.length }, '这个引擎怎么写才好听（{n} 条，点开看）')),
              h('div', { key: 'b', style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 } },
                info.playbook.map((line, i) => h('div', {
                  key: `l${i}`,
                  style: { fontSize: 11, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
                }, `${i + 1}. ${line}`))),
            ]) : null,
          ]),

          card('list', [
            cardHead('h', t('engine.list', null, '引擎列表')),
            hint('d', t('engine.listHint', null, '本机 BreezeTTS2 是内置的，删不掉；云端引擎可以随时加、改、切。')),
            h('div', { key: 'items', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
              // 本机那一行
              h('div', { key: 'breeze', style: { ...rowStyle, justifyContent: 'space-between' } }, [
                h('span', { key: 'n', style: { fontSize: 12 } }, `${isBreeze ? '● ' : '○ '}` + t('engine.localName', null, '本机 BreezeTTS2')),
                h('button', {
                  key: 'use',
                  type: 'button',
                  disabled: engBusy || isBreeze,
                  style: { ...U.btnTiny, opacity: isBreeze ? 0.4 : 1 },
                  onClick: () => { void enginePost({ active: 'breeze' }); },
                }, isBreeze ? t('engine.inUse', null, '在用') : t('engine.enable', null, '启用')),
              ]),
              divider('dv2'),
              providers.length ? providers.map((one) => h('div', {
                key: one.id,
                style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 0' },
              }, [
                h('div', { key: 'top', style: { ...rowStyle, justifyContent: 'space-between' } }, [
                  h('span', { key: 'n', style: { fontSize: 12 } },
                    `${info && info.active === one.id ? '● ' : '○ '}${one.label || one.id}`),
                  h('div', { key: 'btns', style: { display: 'flex', gap: 4 } }, [
                    h('button', {
                      key: 'use',
                      type: 'button',
                      disabled: engBusy || (info && info.active === one.id),
                      style: { ...U.btnTiny, opacity: info && info.active === one.id ? 0.4 : 1 },
                      onClick: () => { void enginePost({ active: one.id }); },
                    }, info && info.active === one.id ? t('engine.inUse', null, '在用') : t('engine.enable', null, '启用')),
                    h('button', {
                      key: 'edit',
                      type: 'button',
                      style: U.btnTiny,
                      onClick: () => {
                        setEngForm({
                          ...EMPTY_ENG_FORM,
                          id: one.id || '',
                          kind: one.kind || '',
                          label: one.label || one.id || '',
                          baseUrl: one.baseUrl || '',
                          model: one.model || 'tts-1',
                          apiKey: '',
                          defaultVoice: one.defaultVoice || '',
                          style: JSON.parse(JSON.stringify(one.style || {})),
                          isNew: false,
                        });
                        const g = (one.voiceGroups && typeof one.voiceGroups === 'object') ? one.voiceGroups : {};
                        const sysSet = new Set((Array.isArray(g.system) ? g.system : []).map(String));
                        const mineSet = new Set((Array.isArray(g.mine) ? g.mine : []).map(String));
                        setVoiceList(((one.items) || []).map((v) => {
                          const vid = typeof v === 'string' ? v : String((v && v.id) || '');
                          const group = mineSet.has(vid) ? 'generation' : (sysSet.has(vid) ? 'system' : '');
                          return { id: vid, name: vid, group, desc: '' };
                        }).filter((row) => row.id));
                      },
                    }, t('common.edit', null, '编辑')),
                    engDel === one.id
                      ? h('button', {
                        key: 'del2',
                        type: 'button',
                        disabled: engBusy,
                        style: { ...U.btnTiny, ...U.btnDanger },
                        onClick: () => { setEngDel(''); void removeEngine(one.id); },
                      }, t('common.confirmDelete', null, '确认删除?'))
                      : h('button', {
                        key: 'del',
                        type: 'button',
                        disabled: engBusy,
                        style: { ...U.btnTiny, color: 'var(--dsw-alias-state-error-primary)' },
                        onClick: () => setEngDel(one.id),
                        title: t('engine.deleteTip', null, '删掉这条引擎（连它的密钥一起清掉）'),
                      }, t('common.delete', null, '删除')),
                  ]),
                ]),
                h('span', { key: 'meta', style: { ...U.hint, fontSize: 10.5 } },
                  t('engine.row', { url: one.baseUrl, model: one.model, key: one.keyPresent ? t('engine.keySaved', null, '已保存') : t('engine.keyEmpty', null, '未填'), voices: one.voiceMode === 'list' ? t('engine.voicesListed', { n: one.items.length }, '可列（{n}）') : t('engine.voicesNone', null, '该引擎不提供') }, '{url} · {model} · 密钥{key} · 音色{voices}')),
              ])) : hint('none', t('engine.noCloud', null, '还没有云端引擎，下面加一个。')),
            ]),
            engMsg ? h('div', { key: 'msg', style: { ...U.hint, color: 'var(--dsw-alias-label-primary)' } }, engMsg) : null,
          ]),

          card('form', [
            cardHead('h', form && !form.isNew ? t('engine.editTitle', { id: form.id }, '编辑：{id}') : t('engine.newTitle', null, '新建云端引擎')),
            hint('d', t('engine.formHint', null, '选「OpenAI 兼容」类服务（OpenAI / 硅基流动 / Groq / MiniMax / 任意中转或自建网关）。baseUrl 写不写 /v1 都行。')),
            h('div', { key: 'f', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
              h('input', {
                key: 'id',
                value: (form && form.id) || '',
                'aria-label': t('engine.aria.id', null, '引擎 id'),
                placeholder: t('engine.ph.id', null, 'id（字母 / 数字 / - / _，如 cloud-a）'),
                spellCheck: false,
                disabled: Boolean(form && !form.isNew),
                onChange: (event) => setEngForm({ ...(form || EMPTY_ENG_FORM), id: event.target.value }),
                style: INPUT_STYLE,
              }),
              h('input', {
                key: 'label',
                value: (form && form.label) || '',
                'aria-label': t('engine.aria.label', null, '引擎显示名'),
                placeholder: t('engine.ph.label', null, '显示名（如「某某云」）'),
                spellCheck: false,
                onChange: (event) => setEngForm({ ...(form || EMPTY_ENG_FORM), label: event.target.value }),
                style: INPUT_STYLE,
              }),
              h('input', {
                key: 'base',
                value: (form && form.baseUrl) || '',
                'aria-label': 'baseUrl',
                placeholder: t('engine.ph.baseUrl', null, 'baseUrl（如 https://api.openai.com/v1）'),
                spellCheck: false,
                onChange: (event) => setEngForm({ ...(form || EMPTY_ENG_FORM), baseUrl: event.target.value }),
                style: INPUT_STYLE,
              }),
              // 告诉用户这条会被识别成哪种接口（MiniMax 是专用形状，别的按 OpenAI 兼容走）
              hint('kind', (() => {
                let host = '';
                try { host = new URL((form && form.baseUrl) || '').hostname.toLowerCase(); } catch { host = ''; }
                return (host.includes('minimax') || host.includes('minimaxi'))
                  ? t('engine.detMinimax', null, '识别为：MiniMax 专用接口（/v1/t2a_v2，音色用 voice_id）')
                  : t('engine.detOpenai', null, '识别为：OpenAI 兼容接口（/v1/audio/speech）');
              })()),
              h('input', {
                key: 'model',
                value: (form && form.model) || '',
                'aria-label': t('engine.aria.model', null, '模型名'),
                placeholder: t('engine.ph.model', null, 'model（如 tts-1 / speech-02 / gpt-4o-mini-tts）'),
                spellCheck: false,
                onChange: (event) => setEngForm({ ...(form || EMPTY_ENG_FORM), model: event.target.value }),
                style: INPUT_STYLE,
              }),
              h('input', {
                key: 'key',
                type: 'password',
                value: (form && form.apiKey) || '',
                'aria-label': 'API Key',
                placeholder: form && !form.isNew ? t('engine.ph.apiKeyKeep', null, 'apiKey（留空 = 不改）') : 'apiKey',
                spellCheck: false,
                autoComplete: 'off',
                onChange: (event) => setEngForm({ ...(form || EMPTY_ENG_FORM), apiKey: event.target.value }),
                style: INPUT_STYLE,
              }),
              // 音色：**输入框永远在**（手填是最后一条路，`15` §4.7 第 2 条）。
              // 不再用 `<datalist>` —— 浏览器会**按输入框当前值过滤选项**，
              // 已经填了音色时点开只剩一条。改成独立的 `<select>`，
              // 并且清单取**正在编辑的这个 provider**（原来错取了当前生效引擎的）。
              h('div', { key: 'voice', style: { display: 'flex', flexDirection: 'column', gap: 4 } }, [
                h('input', {
                  key: 'in',
                  value: (form && form.defaultVoice) || '',
                  'aria-label': t('engine.aria.defVoice', null, '默认音色'),
                  placeholder: voiceList.length
                    ? t('engine.ph.defVoiceList', null, '默认音色（下面下拉里挑，也能自己打）')
                    : t('engine.ph.defVoice', null, '默认音色（可空；点「拉取清单」看看这家有哪些）'),
                  spellCheck: false,
                  onChange: (event) => setEngForm({ ...(form || EMPTY_ENG_FORM), defaultVoice: event.target.value }),
                  style: INPUT_STYLE,
                }),
                h('div', { key: 'pick', style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
                  h('select', {
                    key: 'sel',
                    value: '',
                    disabled: !voiceList.length,
                    'aria-label': t('engine.aria.voiceList', null, '从音色清单中选择默认音色'),
                    style: { ...INPUT_STYLE, flex: '1 1 auto', minWidth: 0 },
                    onChange: (event) => {
                      const picked = event.target.value;
                      if (!picked) return;
                      setEngForm({ ...(form || EMPTY_ENG_FORM), defaultVoice: picked });
                    },
                  }, [
                    h('option', { key: 'ph', value: '' },
                      voiceList.length ? t('engine.pickFrom', { n: voiceList.length }, '（从 {n} 条里选一个）') : t('engine.noList', null, '（还没有清单）')),
                    ...voiceList.map((v) => h('option', {
                      key: v.id,
                      value: v.id,
                    }, v.name && v.name !== v.id ? `${v.name} · ${v.id}` : v.id)),
                  ]),
                  h('button', {
                    key: 'fetch',
                    type: 'button',
                    disabled: engBusy || !form || !form.id,
                    style: { ...U.btnTiny, opacity: form && form.id ? 1 : 0.5 },
                    title: t('engine.fetchTip', null, '向引擎要它的音色清单（MiniMax 有真接口，其余给预置）'),
                    onClick: async () => {
                      if (!form || !form.id) { setEngMsg(t('engine.needIdFirst', null, '先填 id（保存过一次才能拉清单）')); return; }
                      const result = await getJson(`/voice-breeze/engine/voices?id=${encodeURIComponent(form.id)}`);
                      if (result.ok && Array.isArray(result.data && result.data.items)) {
                        setVoiceList(result.data.items);
                        const remembered = Number(result.data && result.data.remembered) || 0;
                        setEngMsg(result.data.items.length
                          // 1.2.1：说清"已经记住了" —— 以前只存在这个页面的局部 state 里，
                          // 生成页的音色下拉永远是空的（用户报的就是这个）。
                          ? t('engine.fetched', { n: result.data.items.length, extra: remembered ? t('engine.fetchedRemembered', { m: remembered }, '，已记住 {m} 条（生成页的音色下拉会跟着更新）') : '' }, '拉到 {n} 条音色{extra}')
                          : t('engine.noListBack', null, '这家没有返回音色清单'));
                        // 让 `/engine` 快照跟着更新：生成页与「当前引擎」卡读的是它
                        void loadEngine();
                      } else {
                        setEngMsg(t('engine.fetchFail', { detail: (result.data && result.data.error) || result.status || '' }, '拉清单失败：{detail}'));
                      }
                    },
                  }, t('engine.fetchList', null, '拉取清单')),
                ]),
              ]),
              /*
               * ───────── A5-2（1.3.4）：声音管理 ─────────
               *
               * 这一块回答三个问题：这家的音色**有哪些**（分三类）、**叫什么**、**哪些能删**。
               * 官方限制写在标题里：系统音色只读；复刻 / 设计两类可删，**删了永久失效**。
               * 数据来源就是上面「拉取清单」拉到的那份 `items`（宿主已按三类映射），没拉过这里就是空的。
               */
              (() => {
                if (!voiceList.length) return null;
                const groups = [
                  ['system', t('voiceMgr.system', null, '系统音色（只读）')],
                  ['cloning', t('voiceMgr.cloning', null, '我的复刻（可删）')],
                  ['generation', t('voiceMgr.generation', null, '我的设计（可删）')],
                ];
                const doDelete = async (one) => {
                  if (!form || !form.id) return;
                  setEngVoiceDel('');
                  setEngBusy(true);
                  try {
                    const result = await getJson('/voice-breeze/engine/voice', {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({
                        id: form.id,
                        voiceId: one.id,
                        voiceType: one.group === 'cloning' ? 'voice_cloning' : 'voice_generation',
                      }),
                    });
                    if (result.ok) {
                      setVoiceList((prev) => prev.filter((row) => row.id !== one.id));
                      setEngMsg(t('voiceMgr.deleted', { id: one.id }, '已删除 {id}（不可恢复）· 生成页的音色下拉也跟着更新'));
                      void loadEngine();
                    } else {
                      setEngMsg(t('voiceMgr.deleteFail', { detail: (result.data && result.data.error) || result.status || '' }, '删除失败：{detail}'));
                    }
                  } finally {
                    setEngBusy(false);
                  }
                };
                return h('div', {
                  key: 'voice-manage',
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    borderTop: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
                    paddingTop: 6,
                  },
                }, [
                  h('div', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                    t('voiceMgr.title', { n: voiceList.length, del: canDeleteVoice ? t('voiceMgr.delOk', null, '可删，删了不可恢复') : t('voiceMgr.delNo', null, '这家不支持删除') }, '声音管理 · {n} 条（系统音色只读；复刻/设计{del}）')),
                  ...groups.map(([group, label]) => {
                    const rows = voiceList.filter((one) => (one.group || '') === group);
                    if (!rows.length) return null;
                    return h('details', { key: group, open: group !== 'system', style: { fontSize: 11 } }, [
                      h('summary', { key: 's', style: { cursor: 'pointer' } }, `${label} · ${rows.length}`),
                      h('div', { key: 'b', style: { display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 } },
                        rows.map((one) => h('div', {
                          key: one.id,
                          style: { display: 'flex', alignItems: 'center', gap: 6 },
                        }, [
                          h('span', {
                            key: 'n',
                            title: one.desc ? `${one.id}\n${one.desc}` : one.id,
                            style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                          }, one.desc || (one.name && one.name !== one.id ? one.name : one.id)),
                          h('span', {
                            key: 'id',
                            style: {
                              flex: '0 0 auto',
                              maxWidth: '42%',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              color: 'var(--dsw-alias-label-secondary)',
                              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                            },
                          }, one.id),
                          (group === 'system' || !canDeleteVoice) ? null : (engVoiceDel === one.id
                            ? h('button', {
                              key: 'd2',
                              type: 'button',
                              style: { ...U.btnTiny, ...U.btnDanger },
                              onClick: () => void doDelete(one),
                            }, t('common.confirmDelete', null, '确认删除?'))
                            : h('button', {
                              key: 'd1',
                              type: 'button',
                              style: U.btnTiny,
                              disabled: engBusy,
                              title: t('voiceMgr.deleteTip', null, '删了就没了（官方：该 voice_id 永久失效）'),
                              onClick: () => setEngVoiceDel(one.id),
                            }, t('common.delete', null, '删除'))),
                        ])),
                      ),
                    ]);
                  }),
                ]);
              })(),
              // ───────── （P2）：这一家的"风格" ─────────
              // 口径：**只显示这家真认识的字段**（能力表在宿主侧，这里按 kind 粗判就够了）。
              // 留空 = 用厂商默认；数值越界由宿主 `coerceStyle()` 夹到位，这里不做二次校验。
              (() => {
                let host = '';
                try { host = new URL((form && form.baseUrl) || '').hostname.toLowerCase(); } catch { host = ''; }
                const isMinimax = host.includes('minimax') || host.includes('minimaxi');
                if (!isMinimax) return null;
                const st = (form && form.style) || {};
                const setStyle = (patch) => setEngForm({ ...(form || EMPTY_ENG_FORM), style: { ...st, ...patch } });
                const setVm = (patch) => setStyle({ voiceModify: { ...(st.voiceModify || {}), ...patch } });
                const numInput = (key, placeholder, value, onChange, width) => h('input', {
                  key,
                  value: value === undefined || value === null ? '' : String(value),
                  placeholder,
                  'aria-label': placeholder,
                  spellCheck: false,
                  inputMode: 'decimal',
                  onChange: (event) => onChange(event.target.value),
                  style: { ...INPUT_STYLE, flex: `0 0 ${width || 62}px`, minWidth: 0, textAlign: 'center' },
                });
                return h('div', { key: 'style', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
                  hint('st', t('engine.styleHint', null, '风格（这家支持；留空 = 厂商默认）。情绪只影响这家的合成，切到别家自动不生效。')),
                  h('div', { key: 'srow1', style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } }, [
                    h('select', {
                      key: 'emotion',
                      value: st.emotion || '',
                      'aria-label': t('gen.aria.emotion', null, '情绪'),
                      onChange: (event) => setStyle({ emotion: event.target.value }),
                      style: { ...INPUT_STYLE, flex: '1 1 120px', minWidth: 0 },
                    }, [
                      h('option', { key: '', value: '' }, t('engine.emotionAuto', null, '情绪：自动（推荐）')),
                      ...['calm', 'happy', 'sad', 'angry', 'surprised', 'fearful', 'disgusted'].map((one) => h('option', { key: one, value: one }, t('style.emotion', { name: one }, '情绪：{name}'))),
                    ]),
                    h('select', {
                      key: 'fx',
                      value: (st.voiceModify && st.voiceModify.soundEffects) || '',
                      'aria-label': t('gen.aria.fx', null, '音效'),
                      onChange: (event) => setVm({ soundEffects: event.target.value }),
                      style: { ...INPUT_STYLE, flex: '1 1 120px', minWidth: 0 },
                    }, [
                      h('option', { key: '', value: '' }, t('style.fxNone', null, '音效：无')),
                      h('option', { key: 'spacious_echo', value: 'spacious_echo' }, t('style.fxEcho', null, '音效：空旷回声')),
                      h('option', { key: 'auditorium_echo', value: 'auditorium_echo' }, t('style.fxHall', null, '音效：礼堂')),
                      h('option', { key: 'lofi_telephone', value: 'lofi_telephone' }, t('style.fxPhone', null, '音效：电话')),
                      h('option', { key: 'robotic', value: 'robotic' }, t('style.fxRobot', null, '音效：机器人')),
                    ]),
                  ]),
                  h('div', { key: 'srow2', style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } }, [
                    numInput('speed', t('style.speed', null, '语速'), st.speed, (v) => setStyle({ speed: v }), 58),
                    numInput('vol', t('style.vol', null, '音量'), st.vol, (v) => setStyle({ vol: v }), 58),
                    numInput('pitch', t('style.pitch', null, '音调'), st.pitch, (v) => setStyle({ pitch: v }), 58),
                    numInput('vmPitch', t('style.vmPitch', null, '低沉↔明亮'), st.voiceModify && st.voiceModify.pitch, (v) => setVm({ pitch: v }), 82),
                    numInput('vmInt', t('style.vmIntensity', null, '有力↔柔和'), st.voiceModify && st.voiceModify.intensity, (v) => setVm({ intensity: v }), 82),
                    numInput('vmTimbre', t('style.vmTimbre', null, '厚重↔清脆'), st.voiceModify && st.voiceModify.timbre, (v) => setVm({ timbre: v }), 82),
                  ]),
                  hint('sh', t('engine.styleNums', null, '语速 0.5~2 · 音量 0.01~10 · 音调 ±12 · 调音台三项 ±100（0 = 不动）')),
                  // （P4a）：两个可选项 —— 返回链接模式、要词级字幕
                  h('div', { key: 'srow3', style: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' } }, [
                    h('label', { key: 'url', style: { display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, [
                      h('input', {
                        key: 'c',
                        type: 'checkbox',
                        checked: st.outputMode === 'url',
                        onChange: (event) => setStyle({ outputMode: event.target.checked ? 'url' : '' }),
                      }),
                      t('engine.urlMode', null, '返回链接模式（省内存，长回复更划算）'),
                    ]),
                    h('label', { key: 'sub', style: { display: 'inline-flex', gap: 4, alignItems: 'center', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, [
                      h('input', {
                        key: 'c',
                        type: 'checkbox',
                        checked: st.subtitles === true,
                        onChange: (event) => setStyle({ subtitles: event.target.checked }),
                      }),
                      t('engine.subtitles', null, '要词级字幕（多下一次 JSON）'),
                    ]),
                  ]),
                  // ───────── （P4a）：多音色混音 ─────────
                  // 官方规则：最多 4 个、权重 1~100，混合时 `voice_id` 留空（lib 里已处理）。
                  // 少于 2 条不生效，所以这里就按"要混就至少两条"来提示。
                  (() => {
                    const mixes = Array.isArray(st.timbreWeights) ? st.timbreWeights : [];
                    const setMixes = (next) => setStyle({ timbreWeights: next.slice(0, 4) });
                    const voiceOptions = voiceList.length
                      ? voiceList
                      : [{ id: (form && form.defaultVoice) || '', name: t('engine.fetchFirst', null, '（先拉一次清单）') }];
                    return h('div', { key: 'mix', style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 2 } }, [
                      h('div', { key: 'h', style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
                        h('span', { key: 't', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                          t('mix.title', { n: mixes.length }, '多音色混音（{n}/4，至少两条才生效）')),
                        h('button', {
                          key: 'add',
                          type: 'button',
                          disabled: mixes.length >= 4,
                          style: { ...U.btnTiny, opacity: mixes.length >= 4 ? 0.4 : 1 },
                          onClick: () => setMixes([...mixes, { voice_id: (voiceList[0] && voiceList[0].id) || '', weight: 50 }]),
                        }, t('common.addOne', null, '＋ 加一个')),
                      ]),
                      ...mixes.map((one, i) => h('div', { key: `m${i}`, style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
                        h('select', {
                          key: 'v',
                          value: one.voice_id || '',
                          'aria-label': t('status.voice', null, '音色'),
                          style: { ...INPUT_STYLE, flex: '1 1 auto', minWidth: 0 },
                          onChange: (event) => {
                            const next = mixes.slice();
                            next[i] = { ...one, voice_id: event.target.value };
                            setMixes(next);
                          },
                        }, voiceOptions.map((v, idx) => {
                          const vid = typeof v === 'string' ? v : String((v && v.id) || '');
                          const vname = typeof v === 'string' ? v : String((v && v.name) || '');
                          return h('option', { key: vid || `__opt_${idx}`, value: vid },
                            vname && vname !== vid ? (vid ? `${vname} · ${vid}` : vname) : vid);
                        })),
                        h('input', {
                          key: 'w',
                          value: one.weight === undefined ? '' : String(one.weight),
                          'aria-label': t('mix.weight', null, '权重'),
                          placeholder: t('mix.weight', null, '权重'),
                          spellCheck: false,
                          inputMode: 'numeric',
                          style: { ...INPUT_STYLE, flex: '0 0 62px', textAlign: 'center' },
                          onChange: (event) => {
                            const next = mixes.slice();
                            next[i] = { ...one, weight: event.target.value };
                            setMixes(next);
                          },
                        }),
                        h('button', {
                          key: 'x',
                          type: 'button',
                          style: U.btnTiny,
                          onClick: () => setMixes(mixes.filter((_x, k) => k !== i)),
                        }, t('common.del', null, '删')),
                      ])),
                    ]);
                  })(),
                ]);
              })(),
              h('div', { key: 'row', style: rowStyle }, [
                h('button', {
                  key: 'save',
                  type: 'button',
                  disabled: engBusy || !form,
                  style: { ...U.btnPrimary, opacity: form ? 1 : 0.5 },
                  onClick: () => { if (form) void submitEngine(form); },
                }, t('common.save', null, '保存')),
                form ? h('button', {
                  key: 'cancel',
                  type: 'button',
                  style: U.btnTiny,
                  onClick: () => { setEngForm(null); setVoiceList([]); setEngMsg(''); },
                }, t('common.cancel', null, '取消')) : null,
                !form ? h('button', {
                  key: 'new',
                  type: 'button',
                  style: U.btnTiny,
                  onClick: () => { setEngForm({ ...EMPTY_ENG_FORM }); setVoiceList([]); },
                }, t('engine.newOne', null, '新建一个')) : null,
              ]),
            ]),
          ]),
        ]);
      };

      // ───────── 1.3.20：安装与体检页（独立轻页签，统一管理发声引擎 + 轻语唤醒 + 一键验收）─────────
      const setupPage = () => {
        const setupData = setupInfo || {};
        const setupTts = setupData.tts || {};
        const setupWake = setupData.wake || {};
        const setupInstJob = setupTts.installJob || {};
        const wakeModJob = setupWake.modelJob || {};
        const setupInstRunning = setupInstJob.state === 'running';
        const wakeModRunning = wakeModJob.state === 'running';
        const wakeOnFlag = Boolean(state.wake && state.wake.enabled);
        const remoteSpeechOk = hasRemoteSpeechService();
        const badgeStyle = (kind) => (kind === 'ok' ? WAKE_TXT_OK : (kind === 'err' ? WAKE_TXT_WARN : WAKE_TXT_IDLE));
        const rowStyle = {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          padding: '6px 0',
          borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.16))',
        };

        const doProbe = async () => {
          setSetupBusy(true);
          setSetupMsg(t('setup.probing', null, '正在检测显卡、显存、Vulkan 与磁盘空间…'));
          try {
            const reply = await api.installProbe();
            if (reply && reply.ok && reply.data) {
              setProbeInfo(reply.data);
              setInstForm((prev) => ({
                ...prev,
                tier: (reply.data.recommend && reply.data.recommend.primary) || prev.tier,
                dir: prev.dir || reply.data.suggestedDir || '',
              }));
              setSetupMsg(t('setup.probed', null, '硬件检测完成，已自动填入推荐档位与安装路径（可手动修改）。'));
            } else {
              setSetupMsg(t('setup.probeFail', { detail: (reply && reply.data && reply.data.error) || (reply && reply.status) || t('common.unknownError', null, '未知错误') }, '硬件检测失败：{detail}'));
            }
          } finally {
            setSetupBusy(false);
          }
        };

        const doStartInstall = async () => {
          if (!instForm.nonCommercial) {
            setSetupMsg(t('setup.needLicense', null, '请先勾选确认：模型权重仅用于个人 / 研究 / 非商业用途。'));
            return;
          }
          if (!String(instForm.dir || '').trim()) {
            setSetupMsg(t('setup.needPath', null, '请先填写纯英文无空格的安装路径（例如 D:\\tts），或先点「检测电脑并推荐档位」。'));
            return;
          }
          setSetupBusy(true);
          setSetupMsg(t('setup.starting', null, '正在启动 BreezeTTS2 安装任务…'));
          try {
            const reply = await api.installStart({
              dir: String(instForm.dir || '').trim(),
              tier: instForm.tier || 'q8_0',
              voicePreset: instForm.voicePreset || 'girl',
              source: instForm.source || 'auto',
              nonCommercialConfirmed: true,
              localProgram: String(instForm.localProgram || '').trim() || undefined,
              localWeights: String(instForm.localWeights || '').trim() || undefined,
            });
            if (reply && reply.ok) {
              setSetupMsg(t('setup.started', null, '已开始后台下载与安装，装完将自动启动并入库出厂音色。'));
              await loadSetup();
            } else {
              setSetupMsg(t('setup.startFail', { detail: (reply && reply.data && reply.data.error) || (reply && reply.status) || t('setup.validateFail', null, '校验未通过') }, '无法开始安装：{detail}'));
            }
          } finally {
            setSetupBusy(false);
          }
        };

        const doCancelInstall = async () => {
          await api.installCancel();
          setSetupMsg(t('setup.cancelling', null, '已请求取消安装，正在清理临时文件…'));
          await loadSetup();
        };

        const doTestAudio = async () => {
          setSetupBusy(true);
          setSetupMsg(t('setup.testing', null, '正在连通发声引擎并播放测试语音…'));
          try {
            const reply = await api.installTest();
            if (reply && reply.ok && reply.data && reply.data.ok) {
              if (reply.data.direct !== false && reply.data.url) {
                const played = await playDirectTestAudio(reply.data.url);
                if (played.ok) {
                  const tag = reply.data.cached ? t('setup.cacheHit', null, '缓存命中，已秒播') : t('setup.synthMs', { ms: reply.data.ms || 0 }, '合成 {ms} ms，已播');
                  setSetupMsg(t('setup.testPlaying', { tag }, '🔊 测试语音正在播放（{tag}），请确认听到了声音。'));
                } else {
                  setSetupMsg(t('setup.playBlocked', { reason: played.reason || t('common.unknownReason', null, '未知原因') }, '发声引擎已合成，但本页播放受阻：{reason}'));
                }
              } else {
                setSetupMsg(t('setup.testSent', null, '🔊 测试语音已发出，请确认听到了声音。'));
              }
              await loadSetup();
              void api.refresh();
            } else {
              setSetupMsg(t('setup.testFail', { reason: (reply && reply.data && reply.data.reason) || t('setup.checkEngine', null, '请检查引擎状态') }, '发声测试未通过：{reason}'));
            }
          } finally {
            setSetupBusy(false);
          }
        };

        const doVerifyWake = async () => {
          setSetupBusy(true);
          setSetupMsg(t('setup.wakeChecking', null, '正在校验轻语唤醒进程…'));
          try {
            const reply = await api.wakeVerify();
            if (reply && reply.ok && reply.data && reply.data.ok) {
              const kw = (reply.data.keywords || []).join(' / ') || wakeWordActual;
              setSetupMsg(t('setup.wakeOk', { kw }, '✅ 轻语唤醒进程正常（当前监听：{kw}）'));
              await loadSetup();
              void api.refresh();
            } else {
              setSetupMsg(t('setup.wakeFail', { detail: (reply && reply.data && reply.data.error) || t('common.unknownError', null, '未知错误') }, '唤醒验证未通过：{detail}'));
            }
          } finally {
            setSetupBusy(false);
          }
        };

        const doTestMic = async () => {
          setMicTest({ state: 'testing', detail: t('setup.micAsking', null, '请求麦克风权限中…') });
          const outcome = await testBrowserMic();
          if (outcome.ok) {
            setMicTest({ state: 'ok', detail: t('setup.micOk', { label: outcome.label }, '可用（{label}）') });
            if (wakeOnFlag && wake.phase === 'error' && !wake.active) void wakeStart();
          } else {
            setMicTest({ state: 'err', detail: outcome.reason || t('setup.micUnavailable', null, '不可用') });
          }
        };

        const runFullVerify = async () => {
          setVerifyState({ running: true, items: [] });
          const checksOut = [];
          try {
            const audioRes = await api.installTest();
            const synthOk = Boolean(audioRes && audioRes.ok && audioRes.data && audioRes.data.ok);
            let audioOk = synthOk;
            let audioDetail = synthOk
              ? t('setup.audioOk', null, '已连通并播放测试语音')
              : String((audioRes && audioRes.data && audioRes.data.reason) || t('setup.speakFail', null, '发声失败'));
            if (synthOk && audioRes.data.direct !== false && audioRes.data.url) {
              const played = await playDirectTestAudio(audioRes.data.url);
              audioOk = Boolean(played.ok);
              audioDetail = played.ok
                ? (audioRes.data.cached ? t('setup.audioOkCached', null, '已连通并立即播放测试语音（缓存命中）') : t('setup.audioOkMs', { ms: audioRes.data.ms || 0 }, '已连通并播放测试语音（合成 {ms} ms）'))
                : t('setup.playFail', { reason: played.reason || t('common.unknownReason', null, '未知原因') }, '引擎已合成，但播放失败：{reason}');
            }
            checksOut.push({
              name: t('setup.checkTts', null, '发声引擎与测试播报'),
              ok: audioOk,
              detail: audioDetail,
            });
            setVerifyState({ running: true, items: checksOut.slice() });

            if (wakeOnFlag) {
              const wakeRes = await api.wakeVerify();
              const wakeOk = Boolean(wakeRes && wakeRes.ok && wakeRes.data && wakeRes.data.ok);
              checksOut.push({
                name: t('setup.checkWake', null, '轻语唤醒模型与 KWS 进程'),
                ok: wakeOk,
                detail: wakeOk ? t('setup.wakeOkDetail', null, '模型完整，唤醒进程 ping 通过') : String((wakeRes && wakeRes.data && wakeRes.data.error) || t('wake.notReady', null, '未就绪')),
              });
              setVerifyState({ running: true, items: checksOut.slice() });

              const asrOk = hasRemoteSpeechService();
              checksOut.push({
                name: t('setup.checkAsr', null, '语音识别服务（remote.speech）'),
                ok: asrOk,
                detail: asrOk ? t('setup.asrOk', null, 'DSH 官方语音输入服务已就绪') : t('setup.asrMissing', null, '未检测到，请在 DSH 插件管理开启官方语音输入插件'),
              });
              setVerifyState({ running: true, items: checksOut.slice() });

              const micRes = await testBrowserMic();
              setMicTest({ state: micRes.ok ? 'ok' : 'err', detail: micRes.ok ? t('setup.micOk', { label: micRes.label }, '可用（{label}）') : micRes.reason });
              checksOut.push({
                name: t('setup.checkMic', null, '麦克风权限与设备'),
                ok: Boolean(micRes.ok),
                detail: micRes.ok ? t('setup.micOk', { label: micRes.label }, '可用（{label}）') : micRes.reason,
              });
            }
            await loadSetup();
            void api.refresh();
          } finally {
            setVerifyState({ running: false, items: checksOut });
          }
        };

        const ttsStatusNode = (() => {
          if (setupTts.usingCloud) {
            return h('span', { key: 'st', style: badgeStyle(setupTts.ready ? 'ok' : 'err') },
              setupTts.ready ? t('setup.cloudReady', { label: setupTts.activeEngineLabel || t('setup.cloudWord', null, '云端') }, '✅ 云端已就绪（{label}）') : t('setup.cloudDown', { label: setupTts.activeEngineLabel || t('setup.cloudWord', null, '云端') }, '⚠ 云端不可用（{label}）'));
          }
          if (setupTts.localState === 'ready') return h('span', { key: 'st', style: badgeStyle('ok') }, t('setup.localReady', null, '✅ 本机 BreezeTTS2 运行中'));
          if (setupTts.localState === 'stopped') return h('span', { key: 'st', style: badgeStyle('idle') }, t('setup.localStopped', null, '⚠ 已安装未启动'));
          return h('span', { key: 'st', style: badgeStyle('err') }, t('setup.localMissing', null, '❌ 尚未安装'));
        })();

        const tierOptions = Object.entries(setupTts.tiers || {
          q8_0: { label: 'Q8_0', sizeGb: 3.3, vramGb: 4 },
          f16: { label: t('setup.tierF16', null, 'F16 原版'), sizeGb: 5.9, vramGb: 7 },
          q6_k: { label: 'Q6_K', sizeGb: 2.9, vramGb: 3.5 },
          q4_k: { label: 'Q4_K', sizeGb: 2.4, vramGb: 3 },
        });

        const probeSummary = (() => {
          if (!probeInfo || !probeInfo.hardware) return null;
          const hw = probeInfo.hardware;
          const gpus = (hw.gpu || []).map((g) => `${g.name}${g.vramGb ? ` (${g.vramGb}GB)` : ''}`).join(' / ') || t('setup.noGpu', null, '未检测到独显');
          const rec = (probeInfo.recommend && probeInfo.recommend.primary) || 'q8_0';
          return t('setup.hwSummary', { gpus, ram: hw.ramGb || '?', vulkan: hw.vulkan ? t('setup.available', null, '可用') : t('setup.missing', null, '缺失'), rec: rec.toUpperCase() }, '检测结果：{gpus} · 内存 {ram} GB · Vulkan {vulkan} · 推荐 {rec}');
        })();

        return h('div', { key: 'setup-page', style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
          // 卡片 1：体检总览与一键全量验收
          card('setup-overview', [
            cardHead('h', t('setup.cardTitle', null, '组件体检与一键验收'), h('span', {
              key: 'sum',
              style: badgeStyle(missingSummary.count === 0 ? 'ok' : 'err'),
            }, missingSummary.count === 0 ? t('setup.allReady', null, '✅ 全部就绪') : t('setup.missingN', { n: missingSummary.count }, '⚠ 缺 {n} 项'))),
            h('div', { key: 'acts', style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } }, [
              h('button', {
                key: 'refresh',
                type: 'button',
                style: U.btn,
                disabled: setupBusy || verifyState.running,
                onClick: () => { void loadSetup(); void api.refresh(); setSetupMsg(t('setup.refreshed', null, '已刷新组件状态')); },
              }, t('setup.recheck', null, '🔄 重新检测')),
              h('button', {
                key: 'verify-all',
                type: 'button',
                style: U.btnPrimary,
                disabled: setupBusy || verifyState.running || setupInstRunning || wakeModRunning,
                onClick: () => { void runFullVerify(); },
              }, verifyState.running ? t('setup.verifying', null, '验收中…') : t('setup.verifyAll', null, '🧪 一键全量验收')),
            ]),
            setupMsg ? hint('smsg', setupMsg) : null,
            verifyState.items.length ? h('div', {
              key: 'vlist',
              style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 },
            }, verifyState.items.map((it, idx) => h('div', {
              key: `v-${idx}`,
              style: { fontSize: 11.5, color: it.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)' },
            }, `${it.ok ? '✅' : '❌'} ${it.name}: ${it.detail}`))) : null,
          ]),

          // 卡片 2：发声引擎（本机 BreezeTTS2 或云端）
          card('setup-tts', [
            cardHead('h', t('setup.sec1', null, '1. 语音播报（发声引擎）'), ttsStatusNode),
            h('div', { key: 'tts-bar', style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } }, [
              (setupTts.ready || setupTts.localState === 'stopped') ? h('button', {
                key: 'test',
                type: 'button',
                style: U.btnPrimary,
                disabled: setupBusy || setupInstRunning,
                onClick: () => { void doTestAudio(); },
              }, setupTts.localState === 'stopped' ? t('setup.startAndTest', null, '▶ 启动并试听验收') : t('setup.testOnly', null, '🔊 试听验收')) : null,
              h('button', {
                key: 'cloud',
                type: 'button',
                style: U.btn,
                onClick: () => setTab('engine'),
              }, setupTts.usingCloud ? t('setup.manageCloud', null, '管理云端引擎') : t('setup.useCloud', null, '☁ 不装本机，改用云端引擎')),
            ]),
            (!setupTts.usingCloud && (setupTts.localState === 'missing' || setupInstRunning || setupInstJob.state === 'error' || setupInstJob.state === 'done'))
              ? h('div', { key: 'wizard', style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 } }, [
                setupTts.localState === 'missing'
                  ? hint('wh', t('setup.firstUseHint', null, '首次使用本机语音需安装 BreezeTTS2（约 2.4~5.9 GB，纯本地运行）；也可直接点上方按钮改用云端引擎。'))
                  : null,
                setupTts.localState === 'missing' ? h('div', { key: 'probe-row', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } }, [
                  h('button', {
                    key: 'probe-btn',
                    type: 'button',
                    style: U.btn,
                    disabled: setupBusy || setupInstRunning,
                    onClick: () => { void doProbe(); },
                  }, t('setup.probeBtn', null, '🔍 检测电脑并推荐档位')),
                  probeSummary ? h('span', { key: 'psum', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, probeSummary) : null,
                ]) : null,
                setupTts.localState === 'missing' ? h('div', { key: 'fields', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, [
                  h('div', { key: 'r1', style: { display: 'flex', gap: 6, flexWrap: 'wrap' } }, [
                    h('select', {
                      key: 'tier',
                      value: instForm.tier,
                      disabled: setupInstRunning,
                      'aria-label': t('setup.aria.tier', null, '选择量化档位'),
                      onChange: (ev) => setInstForm((prev) => ({ ...prev, tier: ev.target.value })),
                      style: { ...INPUT_STYLE, flex: '1 1 150px', minWidth: 0 },
                    }, tierOptions.map(([k, info]) => h('option', { key: k, value: k },
                      t('setup.tierOption', { label: info.label, size: info.sizeGb, vram: info.vramGb }, '{label}（{size}GB / 需{vram}GB显存）')))),
                    h('select', {
                      key: 'preset',
                      value: instForm.voicePreset,
                      disabled: setupInstRunning,
                      'aria-label': t('setup.aria.preset', null, '默认出厂音色'),
                      onChange: (ev) => setInstForm((prev) => ({ ...prev, voicePreset: ev.target.value })),
                      style: { ...INPUT_STYLE, flex: '0 1 120px', minWidth: 96 },
                    }, [
                      h('option', { key: 'girl', value: 'girl' }, t('setup.voiceGirl', null, '默认：女声')),
                      h('option', { key: 'boy', value: 'boy' }, t('setup.voiceBoy', null, '默认：男声')),
                    ]),
                  ]),
                  h('div', { key: 'r2', style: { display: 'flex', gap: 6, flexWrap: 'wrap' } }, [
                    h('input', {
                      key: 'dir',
                      value: instForm.dir,
                      disabled: setupInstRunning,
                      'aria-label': t('setup.aria.dir', null, '安装路径'),
                      placeholder: t('setup.ph.path', null, '安装路径（纯英文无空格，如 D:\\tts）'),
                      spellCheck: false,
                      onChange: (ev) => setInstForm((prev) => ({ ...prev, dir: ev.target.value })),
                      style: { ...INPUT_STYLE, flex: '1 1 180px', minWidth: 0 },
                    }),
                    h('select', {
                      key: 'src',
                      value: instForm.source,
                      disabled: setupInstRunning,
                      'aria-label': t('setup.aria.mirror', null, '下载源'),
                      onChange: (ev) => setInstForm((prev) => ({ ...prev, source: ev.target.value })),
                      style: { ...INPUT_STYLE, flex: '0 1 135px', minWidth: 110 },
                    }, [
                      h('option', { key: 'auto', value: 'auto' }, t('setup.mirrorAuto', null, '国内镜像优先')),
                      h('option', { key: 'official', value: 'official' }, t('setup.mirrorOfficial', null, '官方源直连')),
                    ]),
                  ]),
                  h('label', {
                    key: 'nc',
                    style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, cursor: 'pointer', color: 'var(--dsw-alias-label-primary)' },
                  }, [
                    h('input', {
                      key: 'cb',
                      type: 'checkbox',
                      checked: Boolean(instForm.nonCommercial),
                      disabled: setupInstRunning,
                      onChange: (ev) => setInstForm((prev) => ({ ...prev, nonCommercial: Boolean(ev.target.checked) })),
                    }),
                    h('span', { key: 'tx' }, t('setup.license', null, '我确认模型权重仅用于个人 / 研究 / 非商业用途')),
                  ]),
                  h('details', { key: 'offline', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, [
                    h('summary', { key: 's', style: { cursor: 'pointer' } }, t('setup.localPkg', null, '已有本地安装包？手动填入路径（可选）')),
                    h('div', { key: 'ob', style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 } }, [
                      h('input', {
                        key: 'lp',
                        value: instForm.localProgram,
                        disabled: setupInstRunning,
                        'aria-label': t('setup.ph.zip', null, '本地程序包 .zip 绝对路径（留空则自动下载）'),
                        placeholder: t('setup.ph.zip', null, '本地程序包 .zip 绝对路径（留空则自动下载）'),
                        spellCheck: false,
                        onChange: (ev) => setInstForm((prev) => ({ ...prev, localProgram: ev.target.value })),
                        style: INPUT_STYLE,
                      }),
                      h('input', {
                        key: 'lw',
                        value: instForm.localWeights,
                        disabled: setupInstRunning,
                        'aria-label': t('setup.ph.gguf', null, '本地权重 .gguf 绝对路径（留空则自动下载）'),
                        placeholder: t('setup.ph.gguf', null, '本地权重 .gguf 绝对路径（留空则自动下载）'),
                        spellCheck: false,
                        onChange: (ev) => setInstForm((prev) => ({ ...prev, localWeights: ev.target.value })),
                        style: INPUT_STYLE,
                      }),
                    ]),
                  ]),
                  h('div', { key: 'go-row', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } }, [
                    h('button', {
                      key: 'go',
                      type: 'button',
                      style: { ...U.btnPrimary, opacity: (!instForm.nonCommercial || !String(instForm.dir || '').trim() || setupInstRunning) ? 0.55 : 1 },
                      disabled: !instForm.nonCommercial || !String(instForm.dir || '').trim() || setupInstRunning || setupBusy,
                      onClick: () => { void doStartInstall(); },
                    }, setupInstRunning ? t('setup.installing', { pct: Number(setupInstJob.percent) || 0 }, '安装中 {pct}%') : t('setup.installBtn', null, '⬇ 一键安装 BreezeTTS2')),
                    setupInstRunning ? h('button', {
                      key: 'cancel',
                      type: 'button',
                      style: U.btn,
                      onClick: () => { void doCancelInstall(); },
                    }, t('common.cancel', null, '取消')) : null,
                  ]),
                ]) : null,
                setupInstRunning ? h('div', { key: 'prog', style: { display: 'flex', flexDirection: 'column', gap: 4 } }, [
                  h('div', { key: 'pt', style: { fontSize: 11.5, color: 'var(--dsw-alias-label-primary)' } },
                    t('setup.phaseLine', { phase: setupInstJob.phase || t('common.processing', null, '处理中'), pct: Number(setupInstJob.percent) || 0 }, '{phase} · {pct}%')),
                  h('div', {
                    key: 'bar-bg',
                    style: { height: 6, borderRadius: 3, background: 'var(--dsw-alias-border-l2)', overflow: 'hidden' },
                  }, h('div', {
                    key: 'bar-fg',
                    style: {
                      width: `${Math.min(100, Math.max(2, Number(setupInstJob.percent) || 0))}%`,
                      height: '100%',
                      background: 'var(--dsw-alias-state-success-primary)',
                    },
                  })),
                ]) : null,
                setupInstJob.state === 'error' && setupInstJob.error
                  ? h('div', { key: 'ierr', style: { fontSize: 11.5, color: 'var(--dsw-alias-state-error-primary)' } }, t('setup.installFail', { error: setupInstJob.error }, '⚠ 安装失败：{error}'))
                  : null,
                setupInstJob.state === 'done' && setupInstJob.message
                  ? h('div', { key: 'idone', style: { fontSize: 11.5, color: 'var(--dsw-alias-state-success-primary)' } }, `✅ ${setupInstJob.message}`)
                  : null,
              ]) : null,
          ]),

          // 卡片 3：轻语语音唤醒（4 环全链体检 + 一键下载并验证）
          card('setup-wake', [
            cardHead('h', t('setup.sec2', null, '2. 轻语语音唤醒（可选增强）'), h('button', {
              key: 'wtog',
              type: 'button',
              style: U.btnTiny,
              onClick: async () => { await api.setWake({ enabled: !wakeOnFlag }); await loadSetup(); },
            }, wakeOnFlag ? t('setup.wakeDisable', null, '暂不启用唤醒') : t('setup.wakeEnable', null, '开启唤醒'))),
            !wakeOnFlag
              ? hint('woff', t('setup.wakeOffNote', null, '语音唤醒已关闭，不占用麦克风且不再提示缺件；随时可点右上角重新开启。'))
              : h('div', { key: 'wrows', style: { display: 'flex', flexDirection: 'column', gap: 2 } }, [
                // 环 1：KWS 唤醒模型（4.8 MB）
                h('div', { key: 'w1', style: rowStyle }, [
                  h('div', { key: 'l', style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 180px' } }, [
                    h('span', { key: 't', style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('setup.wake1', null, '① 唤醒模型（4.8 MB · Apache-2.0）')),
                    h('span', { key: 's', style: badgeStyle(setupWake.modelInstalled ? 'ok' : 'err') },
                      wakeModRunning
                        ? t('setup.wakeDl', { pct: Number(wakeModJob.percent) || 0, phase: wakeModJob.phase || t('common.processing', null, '处理中') }, '下载中 {pct}%（{phase}）')
                        : (setupWake.modelInstalled
                          ? (wakeModJob.message || t('setup.wakeModelOk', null, '✅ 4 个核心文件已齐，纯本地运行'))
                          : t('setup.wakeModelNo', null, '❌ 未下载，下载后自动拉起自检，无需重启'))),
                  ]),
                  !setupWake.modelInstalled || wakeModRunning ? h('button', {
                    key: 'dl',
                    type: 'button',
                    style: U.btnPrimary,
                    disabled: wakeModRunning,
                    onClick: async () => { await api.wakeModel(); await loadSetup(); },
                  }, wakeModRunning ? t('setup.wakeDlShort', { pct: Number(wakeModJob.percent) || 0 }, '下载中 {pct}%') : t('setup.wakeDlBtn', null, '⬇ 一键下载并校验')) : null,
                ]),
                // 环 2：sherpa-onnx-node 运行时
                h('div', { key: 'w2', style: rowStyle }, [
                  h('div', { key: 'l', style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 180px' } }, [
                    h('span', { key: 't', style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('setup.wake2', null, '② KWS 唤醒运行时（sherpa-onnx-node）')),
                    h('span', { key: 's', style: badgeStyle(setupWake.sherpaFound ? 'ok' : 'err') },
                      setupWake.sherpaFound
                        ? t('setup.runtimeOk', null, '✅ 已检测到运行时')
                        : t('setup.runtimeMissing', null, '⚠ 未检测到：请在 DSH 插件管理开启官方语音输入插件（voice-input）')),
                  ]),
                ]),
                // 环 3：DSH 官方语音识别服务 remote.speech
                h('div', { key: 'w3', style: rowStyle }, [
                  h('div', { key: 'l', style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 180px' } }, [
                    h('span', { key: 't', style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('setup.wake3', null, '③ 语音识别服务（remote.speech）')),
                    h('span', { key: 's', style: badgeStyle(remoteSpeechOk ? 'ok' : 'err') },
                      remoteSpeechOk
                        ? t('setup.asrReady', null, '✅ 已就绪（唤醒后可自动转写发消息）')
                        : t('setup.asrNotFound', null, '⚠ 未检测到：需开启 DSH 官方语音输入插件（voice-input）')),
                  ]),
                ]),
                // 环 4：麦克风权限与设备
                h('div', { key: 'w4', style: { ...rowStyle, borderBottom: 'none' } }, [
                  h('div', { key: 'l', style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 180px' } }, [
                    h('span', { key: 't', style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('setup.wake4', null, '④ 麦克风权限与设备')),
                    h('span', {
                      key: 's',
                      style: badgeStyle(micTest.state === 'ok' ? 'ok' : (micTest.state === 'err' ? 'err' : 'idle')),
                    }, micTest.detail || (shared.wakePhase === 'idle' ? t('setup.micGranted', null, '✅ 已授权（监听中）') : t('setup.micClick', null, '点击右侧按钮授权并测试'))),
                  ]),
                  h('button', {
                    key: 'mic-btn',
                    type: 'button',
                    style: U.btn,
                    disabled: micTest.state === 'testing',
                    onClick: () => { void doTestMic(); },
                  }, micTest.state === 'testing' ? t('setup.micTesting', null, '检测中…') : t('setup.micBtn', null, '🎙 授权并测试麦克风')),
                ]),
                h('div', { key: 'w-act', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 } }, [
                  h('button', {
                    key: 'v-wake',
                    type: 'button',
                    style: U.btn,
                    disabled: setupBusy || wakeModRunning || !setupWake.modelInstalled,
                    onClick: () => { void doVerifyWake(); },
                  }, t('setup.pingBtn', null, '🧪 验证唤醒进程（Ping）')),
                  setupWake.workerReady
                    ? h('span', { key: 'wok', style: WAKE_TXT_OK }, t('setup.listeningFor', { word: wakeWordActual }, '在听「{word}」'))
                    : null,
                ]),
              ]),
          ]),
        ]);
      };


      const panelTabs = [
        ['options', t('tab.options', null, '选项')],
        ['global', t('tab.global', null, '全局角色卡')],
        ['scenes', t('tab.scenes', null, '场景')],
        ['gen', t('tab.gen', null, '生成')],
        ['engine', t('tab.engine', null, '引擎')],
        ['setup', t('tab.setup', null, '安装')],
      ];
      const activeTabEntry = panelTabs.find(([id]) => id === tab) || panelTabs[0];

      return h('div', {
        'data-vb-panel': '',
        'data-vb-tip-scope': '',
        role: 'dialog',
        'aria-modal': 'false',
        'aria-label': t('panel.title', null, '语音播报 · 设置'),
        style: {
          position: 'fixed',
          left: shown.x,
          top: shown.y,
          width: PANEL_W,
          maxWidth: 'calc(100vw - 16px)',
          // 盖住 DSH 顶栏（原来是 60，被顶栏压住 → 拖到左上角就点不到了）
          zIndex: Z_PANEL,
          // macOS 下顶栏是 `-webkit-app-region: drag`，落在拖拽区里的点击会被系统吃掉；
          // 这里显式声明本面板不是拖拽区（Windows 上无副作用）。
          WebkitAppRegion: 'no-drag',
          display: 'flex',
          flexDirection: 'column',
          maxHeight: '78vh',
          // 浅色主题里 bg-base / bg-layer-* 全是 #fff，卡片"浮不出来"；
          // 这里在 `bg-base` 上叠一层**中性黑 6%**（不用品牌色、不依赖 color-mix）：
          //   light: #fff → #f0f0f0；dark: #151517 → 略深，卡片 #2c2c2e 仍然更亮
          backgroundColor: 'var(--dsw-alias-bg-base)',
          backgroundImage: 'linear-gradient(rgba(0,0,0,0.06), rgba(0,0,0,0.06))',
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: 12,
          boxShadow: '0 16px 40px rgba(0,0,0,0.28), 0 2px 6px rgba(0,0,0,0.12)',
          fontSize: 12,
          color: 'var(--dsw-alias-label-secondary)',
          overflow: 'hidden',
        },
      }, [
        // 标题栏（拖动区）
        h('div', {
          key: 'bar',
          onPointerDown: startDrag,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 8px 8px 14px',
            cursor: 'move',
            userSelect: 'none',
            borderBottom: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-1)',
          },
        }, [
          h('span', {
            key: 'title',
            style: { fontSize: 13, fontWeight: 700, letterSpacing: 0.2, color: 'var(--dsw-alias-label-primary)', flex: 1 },
          }, t('panel.title', null, '语音播报 · 设置')),
          h('button', {
            key: 'close',
            type: 'button',
            title: t('panel.closeTip', null, '关闭面板'),
            'aria-label': t('panel.closeAria', null, '关闭语音播报设置面板'),
            onPointerDown: (e) => e.stopPropagation(),
            onClick: () => store.setPanelOpen(false),
            style: {
              border: '1px solid transparent',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary)',
              borderRadius: 6,
              cursor: 'pointer',
              fontSize: 13,
              lineHeight: '20px',
              padding: '0 6px',
              fontFamily: 'inherit',
            },
          }, '✕'),
        ]),

        // 页签
        h('div', {
          key: 'tabs',
          role: 'tablist',
          'aria-label': t('panel.tabsAria', null, '设置页签'),
          style: {
            display: 'flex',
            gap: 10,
            padding: '8px 12px 0',
            background: 'var(--dsw-alias-bg-layer-1)',
            // 用 inset 底线代替 border-bottom：子元素会盖在它上面，
            // 选中页签的浅灰块才能一直铺到那条线、和下方 2px 黑条接上
            boxShadow: 'inset 0 -1px 0 var(--dsw-alias-border-l2)',
          },
        }, panelTabs.map(([id, label], idx) => h('button', {
          key: id,
          ref: (el) => { tabBtnRefs.current[id] = el; },
          type: 'button',
          role: 'tab',
          'aria-selected': tab === id,
          tabIndex: tab === id ? 0 : -1,
          onClick: () => setTab(id),
          onKeyDown: (event) => {
            let nextIdx = -1;
            if (event.key === 'ArrowRight') nextIdx = (idx + 1) % panelTabs.length;
            else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + panelTabs.length) % panelTabs.length;
            else if (event.key === 'Home') nextIdx = 0;
            else if (event.key === 'End') nextIdx = panelTabs.length - 1;
            if (nextIdx < 0) return;
            event.preventDefault();
            const nextId = panelTabs[nextIdx][0];
            setTab(nextId);
            const targetBtn = tabBtnRefs.current[nextId];
            if (targetBtn && typeof targetBtn.focus === 'function') targetBtn.focus();
          },
          style: {
            border: 'none',
            outline: 'none',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            // 选中：比底面深一档的中性灰（叠 border-l2 = 10% 黑），左右留白靠 padding，上两角圆角，
            // 底边那根 2px 黑条与字块同宽
            backgroundColor: tab === id ? 'var(--dsw-alias-bg-base)' : 'transparent',
            backgroundImage: tab === id
              ? 'linear-gradient(var(--dsw-alias-border-l2), var(--dsw-alias-border-l2))'
              : 'none',
            color: tab === id ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
            borderBottom: tab === id ? '2px solid var(--dsw-alias-label-primary)' : '2px solid transparent',
            borderRadius: '10px 10px 0 0',
            padding: '6px 8px 6px',
            fontSize: 12,
            fontWeight: tab === id ? 700 : 500,
            cursor: 'pointer',
            fontFamily: 'inherit',
          },
        }, [
          h('span', { key: 'l' }, label),
          (id === 'setup' && missingSummary.count > 0)
            ? h('span', {
              key: 'd',
              style: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-state-error-primary)' },
            })
            : null,
        ]))),

        // 内容
        h('div', {
          key: 'body',
          role: 'tabpanel',
          'aria-label': activeTabEntry[1],
          style: { padding: 12, display: 'flex', flexDirection: 'column', gap: 12, maxHeight: '62vh', overflowY: 'auto' },
        }, safeParts(() => [
          // 1.3.20：缺件紧凑横幅（非「安装」页且未收起时显示，全齐后自动消失）
          (tab !== 'setup' && !bannerDismissed && missingSummary.count > 0) ? h('div', {
            key: 'setup-banner',
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '8px 10px',
              borderRadius: 8,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-layer-2)',
            },
          }, [
            h('span', {
              key: 'bt',
              style: { fontSize: 11.5, color: 'var(--dsw-alias-label-primary)', flex: '1 1 auto', minWidth: 0 },
            }, t('banner.missing', { n: missingSummary.count, list: missingSummary.labels.join(' / ') }, '⚙ 还有 {n} 项组件未就绪（{list}）')),
            h('button', {
              key: 'bg',
              type: 'button',
              style: U.btnTiny,
              onClick: () => setTab('setup'),
            }, t('banner.go', null, '去一键安装')),
            h('button', {
              key: 'bx',
              type: 'button',
              title: t('banner.hide', null, '本次隐藏'),
              style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: 12, padding: '0 4px' },
              onClick: () => setBannerDismissed(true),
            }, '✕'),
          ]) : null,
          // ───────── 选项页 ─────────
          tab === 'options' ? h('div', { key: 'opts', style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
            /*
             * 引擎没在跑时才出现（**只有本机 breeze 才有"启动进程"这回事**）。
             * 判据用宿主给的 `engineKind` + `voiceUp`：云端引擎探活失败不该催用户去点启动。
             */
            (state.engineKind === 'breeze' && state.voiceUp === false) ? card('startengine', [
              cardHead('h', (state.install && state.install.state === 'missing') ? t('engineBanner.notInstalled', null, 'BreezeTTS2 尚未安装') : t('engineBanner.notRunning', null, 'BreezeTTS 引擎没在运行')),
              hint('d', (state.install && state.install.state === 'missing')
                ? t('engineBanner.needEngine', null, '播报、生成、变声需要发声引擎：可在「安装」页一键安装本机 BreezeTTS2，或切换为云端引擎。')
                : t('engineBanner.startHint', null, '播报、生成、变声都靠它。点下面的按钮启动，首次大约 10~20 秒；这段时间里排队的句子会在起来后自动补念。')),
              (state.install && state.install.state === 'missing')
                ? h('div', { key: 'go-setup', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, [
                  h('button', { key: 's1', type: 'button', style: U.btnPrimary, onClick: () => setTab('setup') }, t('engineBanner.goSetup', null, '去「安装」页一键安装')),
                  h('button', { key: 's2', type: 'button', style: U.btn, onClick: () => setTab('engine') }, t('engineBanner.useCloud', null, '改用云端引擎')),
                ])
                : h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  (() => {
                    const cooling = Date.now() - engineStartedAt < 20000;
                    return h('button', {
                      key: 'go',
                      type: 'button',
                      style: { ...U.btnPrimary, opacity: cooling ? 0.6 : 1 },
                      disabled: cooling,
                      onClick: async () => {
                        if (cooling) return;
                        setEngineStartedAt(Date.now());
                        const res = await getJson('/voice-breeze/engine/start', { method: 'POST' });
                        // 失败了就把冷却清掉，让用户能立刻再点（宿主那边还有闸门 + spawn 节流）
                        if (!res.ok) setEngineStartedAt(0);
                      },
                    }, cooling ? t('engineBanner.starting', null, '正在启动…') : t('engineBanner.start', null, '启动引擎'));
                  })(),
                  h('span', { key: 'soft', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                    state.engineStarting ? t('engineBanner.bgStarting', null, '后台已经在拉了，起来后自动补念') : t('engineBanner.autoStart', null, '也可以直接跟模型说话，模型念的时候会自动拉起')),
                ]),
            ]) : null,
            card('where', [
              cardHead('h', t('opt.posTitle', null, '选项位置')),
              h('div', { key: 'seg', style: { display: 'flex', gap: 8, flexWrap: 'wrap' } }, [
                h('button', {
                  key: 'dock',
                  type: 'button',
                  style: panelSeg(!inPanel),
                  onClick: () => { void api.setControlsInPanel(false); },
                  title: t('opt.posBelowTip', null, '选项留在输入框下方'),
                }, t('opt.posBelow', null, '输入框下方')),
                h('button', {
                  key: 'panel',
                  type: 'button',
                  style: panelSeg(inPanel),
                  onClick: () => { void api.setControlsInPanel(true); },
                  title: t('opt.posPanelTip', null, '选项搬进这个面板'),
                }, t('opt.posPanel', null, '悬浮框中')),
              ]),
            ]),

            card('lang', [
              cardHead('h', t('lang.title', null, '界面语言 / UI Language')),
              (() => {
                const curLocale = state.locale === 'zh' || state.locale === 'en' ? state.locale : 'auto';
                const choices = [
                  ['auto', t('lang.auto', null, '跟随系统 (Auto)')],
                  ['zh', t('lang.zh', null, '中文')],
                  ['en', t('lang.en', null, 'English')],
                ];
                return h('div', {
                  key: 'seg',
                  role: 'group',
                  'aria-label': t('lang.aria', null, '界面语言'),
                  style: { display: 'flex', gap: 6, flexWrap: 'wrap' },
                }, choices.map(([code, label]) => h('button', {
                  key: code,
                  type: 'button',
                  'aria-pressed': curLocale === code,
                  style: panelSeg(curLocale === code),
                  onClick: () => { void api.setLocale(code); },
                }, label)));
              })(),
            ]),

            inPanel ? card('ctls', [
              cardHead('h', t('opt.title', null, '播报选项')),
              // 1.3.15：说明句与那条分隔线都去掉——标题下面直接是控件
              h(Controls, { key: 'row', variant: 'panel' }),
            ]) : null,

            /*
             * ───────── 1.3.8：播报音色池 ─────────
             *
             * 云端引擎（MiniMax）的音色分两类：「我的」= 自己造/复刻的，「系统」= 官方那 300+ 条。
             * 全混在一个下拉里时，刚造的那把会被 328 条挤到最后；
             * 生成页已经有「我的 / 系统」两档按钮，但那只管**生成**，播报（输入框下面那个下拉）还得翻。
             * 这一格就是播报侧的同一件事，点名要的。
             *
             * **常驻**在这里（跟「播报音量」同一个待遇）：不跟「选项位置」走 —— 否则切成
             * 「输入框下方」时选项页只剩一句提示，这一格就找不到了。
             * breeze 没有分组（`pools` 全 0）→ 整块不渲染，页面上一个字都不出现。
             */
            (() => {
              const eng = state.engine;
              if (!eng || !eng.kind || eng.kind === 'breeze') return null;
              const counts = eng.pools || { all: 0, mine: 0, system: 0 };
              const pool = ['all', 'mine', 'system'].includes(eng.voicePool) ? eng.voicePool : 'all';
              const POOL_LABEL = { all: t('pool.all', null, '全部'), mine: t('pool.mine', null, '我的'), system: t('pool.system', null, '系统') };
              return card('pool', [
                cardHead('h', t('pool.title', null, '播报音色池')),
                hint('d', t('pool.tip1', { label: eng.label || eng.id }, '当前引擎（{label}）的音色分两类：「我的」是自己造/复刻的，')
                  + t('pool.tip2', { n: counts.system }, '「系统」是官方那 {n} 条。这一格只决定输入框下面那个下拉里列哪些，')
                  + t('pool.tip3', null, '不改变现在用的那把嗓子。')),
                h('select', {
                  key: 'sel',
                  value: pool,
                  'aria-label': t('pool.title', null, '播报音色池'),
                  style: { ...INPUT_STYLE, width: '100%' },
                  onChange: (event) => { void api.setVoicePool(event.target.value); },
                }, [
                  h('option', { key: 'all', value: 'all' }, t('pool.optAll', { n: counts.all }, '全部（{n}）· 我的排在前面')),
                  h('option', {
                    key: 'mine', value: 'mine', disabled: !counts.mine,
                  }, t('lib.mine', { n: counts.mine }, '我的（{n}）') + (counts.mine ? '' : t('pool.noneMine', null, ' · 还没造过音色'))),
                  h('option', {
                    key: 'system', value: 'system', disabled: !counts.system,
                  }, t('lib.system', { n: counts.system }, '系统（{n}）') + (counts.system ? '' : t('pool.noneSys', null, ' · 还没拉取清单'))),
                ]),
                eng.poolFallback && pool !== 'all'
                  ? hint('fb', t('pool.emptyFallback', { pool: POOL_LABEL[pool] }, '「{pool}」这一池是空的，先按全部给你列。')
                    + t('pool.emptyHint', null, '去「引擎」页点一次「拉取清单」，或用「生成」页的「设计」档造一把。'))
                  : null,
              ]);
            })(),

            // 播报音量**常驻**面板——不管「选项位置」切到哪边，这一块都留在这里
            // 。
            card('vol', [
              cardHead('h', t('vol.title', null, '播报音量'), h('span', {
                key: 'v',
                style: {
                  fontSize: 11.5,
                  fontWeight: 700,
                  fontVariantNumeric: 'tabular-nums',
                  color: 'var(--dsw-alias-label-primary)',
                },
              }, `${shownVol}%`)),
              // 1.3.15：说明句删掉——滑块旁边就是百分比，0% 停声是常识

              h('input', {
                key: 'slider',
                type: 'range',
                min: 0,
                max: 100,
                step: 5,
                value: shownVol,
                'aria-label': t('vol.title', null, '播报音量'),
                onChange: (event) => pushVolume(event.target.value),
                onPointerUp: commitVolume,
                onKeyUp: commitVolume,
                onBlur: commitVolume,
                style: {
                  width: '100%',
                  margin: '2px 0 0',
                  accentColor: 'var(--dsw-alias-brand-primary)',
                  cursor: 'pointer',
                },
              }),
            ]),

            /*
             * ───────── F8（1.3.13，卡在 1.3.15 重排+瘦身）─────────
             *
             * 「悬浮窗里的文字说明太多太啰嗦」——
             * 于是这张卡**不再有说明段落**：解释一律进悬停提示（`data-vb-tip`，1.3.7 的提示条），
             * 页面上只留**状态**（一行）与**控件**（开关 / 唤醒词 / 没装时的下载按钮）。
             * 位置也按用户要求挪到「播报音量」之后 —— 它管的是"怎么说话"，跟音量同类。
             */
            card('wake', [
              cardHead('h', t('wake.title', null, '语音唤醒'), (() => {
                const ws = state.wakeStatus || {};
                const on = Boolean(state.wake && state.wake.enabled);
                const cPhase = shared.wakePhase || 'off';
                const cErr = String(shared.wakeErr || '').trim();
                if (!on) return h('span', { key: 's', style: WAKE_TXT_IDLE }, t('wake.stOff', null, '已关闭'));
                if (ws.installed === false) return h('span', { key: 's', style: WAKE_TXT_WARN }, t('wake.stNoModel', null, '模型未装'));
                if (cPhase === 'error' || cErr) return h('span', { key: 's', style: WAKE_TXT_WARN, title: cErr || t('wake.stError', null, '唤醒异常') }, cErr || t('wake.stError', null, '唤醒异常'));
                if (ws.error) return h('span', { key: 's', style: WAKE_TXT_WARN, title: String(ws.error) }, t('wake.notReady', null, '未就绪'));
                if (cPhase === 'listen' || cPhase === 'tail') return h('span', { key: 's', style: WAKE_TXT_OK }, t('wake.stListening', null, '收话中'));
                if (cPhase === 'busy') return h('span', { key: 's', style: WAKE_TXT_IDLE }, t('wake.stBusy', null, '识别中'));
                if (ws.ready && cPhase === 'idle') return h('span', { key: 's', style: WAKE_TXT_OK }, t('wake.stIdle', null, '在听'));
                return h('span', { key: 's', style: WAKE_TXT_IDLE }, t('wake.stPending', null, '待启动'));
              })()),
              h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                (() => {
                  const on = Boolean(state.wake && state.wake.enabled);
                  return h('button', {
                    key: 't',
                    type: 'button',
                    style: on ? U.btnPrimary : U.btn,
                    onClick: () => { void api.setWake({ enabled: !on }); },
                    // 说明进悬停提示
                    'data-vb-tip': on
                      ? t('wake.offTip', null, '点一下关闭：麦克风会被真正释放，KWS 进程也退出')
                      : t('wake.onTip', null, '点一下开启：常驻听唤醒词，只在本机判断，声音不落盘'),
                  }, on ? t('wake.btnOn', null, '已开启') : t('wake.stOff', null, '已关闭'));
                })(),
                h('span', { key: 'lbl', style: WAKE_LABEL }, t('wake.wordLabel', null, '唤醒词：')),
                h('input', {
                  key: 'w',
                  value: wakeWordDraft,
                  spellCheck: false,
                  'aria-label': t('wake.wordAria', null, '唤醒词'),
                  placeholder: t('wake.wordPlaceholder', null, '轻语在吗'),
                  'data-vb-tip': t('wake.wordTip', null, '说这句就把我唤醒（命中后一声短 beep）。只支持内置拼音表里的词，换不成会保留旧词。'),
                  style: { ...INPUT_STYLE, flex: '0 1 130px', minWidth: 88 },
                  onChange: (event) => setWakeWordDraft(event.target.value),
                  onBlur: async () => {
                    const next = String(wakeWordDraft || '').trim();
                    if (!next) { setWakeWordDraft(wakeWordActual); return; }
                    if (next !== wakeWordActual) {
                      await api.setWake({ word: next });
                      setWakeWordDraft(String((store.state && store.state.wake && store.state.wake.word) || wakeWordActual));
                    }
                  },
                  onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur(); },
                }),
              ]),
              // 模型没装时才出现：一个按钮 + 一行进度（页面上唯一允许出现的多字文案，因为它是**状态**）
              (() => {
                const ws = state.wakeStatus || {};
                const model = ws.model || {};
                const job = model.job || {};
                if (ws.installed !== false && job.state !== 'running') return null;
                const running = job.state === 'running';
                return h('div', { key: 'model', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                  h('button', {
                    key: 'dl',
                    type: 'button',
                    style: { ...U.btn, opacity: running ? 0.65 : 1 },
                    disabled: running,
                    onClick: () => { void api.wakeModel(); },
                    'data-vb-tip': t('wake.dlTip', null, '下载唤醒模型：约 4.8 MB，Apache-2.0，只下一份、纯本地；不下也不影响播报。'),
                  }, running ? t('setup.wakeDlShort', { pct: Number(job.percent) || 0 }, '下载中 {pct}%') : t('wake.dlBtn', null, '下载模型 4.8 MB')),
                  h('span', { key: 'st', style: WAKE_TXT_WARN },
                    running
                      ? (job.file ? t('wake.dlFile', { file: String(job.file).replace(/-epoch.*/, '') }, '正在下 {file}') : t('wake.dlPrep', null, '准备中…'))
                      : (job.state === 'error' ? t('wake.dlFail', null, '⚠ 下载失败，点按钮重试') : t('wake.noModelNote', null, '没模型时唤醒不会响'))),
                ]);
              })(),
            ]),

            card('status', [
              cardHead('h', t('status.title', null, '当前状态')),
              // 横向排一行；圆点在文字右边；音色只给文字不给圆点
              h('div', {
                key: 'b',
                style: { display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' },
              }, [
                statusLine('en', state.enabled ? 'on' : 'idle', t('status.playback', null, '播报'), ''),
                statusLine(
                  'up',
                  state.starting ? 'idle' : (state.voiceUp === false ? 'err' : 'on'),
                  t('status.endpoint', null, '端点'),
                  state.starting ? t('status.starting', null, '启动中') : (state.voiceUp === false ? t('status.notRunning', null, '未启动') : ''),
                ),
                statusLine('vo', '', t('status.voice', null, '音色'), state.multiVoice
                  ? t('status.scene', { name: (state.scene && state.scene.active) || '_default' }, '场景 {name}')
                  : (state.voice || t('status.designMode', null, '设计模式'))),
              ]),
              shared.diag ? h('div', {
                key: 'diag',
                style: { ...U.hint, color: 'var(--dsw-alias-state-error-primary)' },
              }, `⚠ ${shared.diag}`) : null,
            ]),
          ]) : null,

          // ───────── 全局角色卡页 ─────────
          tab === 'gen' ? genPage() : null,
          tab === 'engine' ? enginePage() : null,
          tab === 'setup' ? setupPage() : null,

          tab === 'global' ? card('glob', [
            cardHead('h', t('tab.global', null, '全局角色卡'), h('button', {
              key: 'open',
              type: 'button',
              style: U.btnTiny,
              onClick: () => { void openFolder('data'); },
            }, t('card.openFolder', null, '📂 打开文件夹'))),
            hint('p', cards && cards.global ? cards.global.path : '~/.dsh/voice-breeze/persona.md'),
            hint('tip', t('card.globalHint', null, '单音色模式只读这一份；注入上限 6000 字符。')),
            h('textarea', {
              key: 'ta',
              value: ready ? personaText : '',
              disabled: !ready,
              spellCheck: false,
              'aria-label': t('tab.global', null, '全局角色卡'),
              placeholder: t('card.ph.persona', null, '例：\n世界观：……\n关系：……\n口吻：说话简短、爱用反问。'),
              onChange: (event) => setPersonaText(event.target.value),
              style: TEXTAREA_STYLE,
            }),
            h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
              h('button', {
                key: 'save',
                type: 'button',
                style: U.btnPrimary,
                disabled: busy || !ready,
                onClick: () => { void saveCard('persona'); },
              }, t('card.save', null, '保存角色卡')),
              h('span', { key: 'c', style: U.hint }, ready ? t('card.chars', { n: personaText.length }, '{n} 字符') : t('common.loading', null, '读取中…')),
              cardMsg ? h('span', { key: 'm', style: { ...U.hint, color: 'var(--dsw-alias-label-primary)' } }, cardMsg) : null,
            ]),
          ]) : null,

          // ───────── 场景页 ─────────
          tab === 'scenes' ? h('div', { key: 'sc', style: { display: 'flex', flexDirection: 'column', gap: 12 } }, [
            card('list', [
              cardHead('h', t('scene.list', null, '场景列表'), h('button', {
                key: 'open',
                type: 'button',
                style: U.btnTiny,
                onClick: () => { void openFolder('scenes'); },
              }, '📂 scenes')),
              hint('cur', t('scene.current', { name: (cards && cards.active) || (state.scene && state.scene.active) || '_default' }, '当前：{name}　（仅多音色生效）')),
              h('div', { key: 'rows', style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                (cards && cards.scenes && cards.scenes.length)
                  ? cards.scenes.map((item) => {
                    const selected = sel === `scene:${item.id}`;
                    return h('div', {
                      key: item.id,
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '4px 6px',
                        borderRadius: 8,
                        border: `1px solid ${selected ? 'var(--dsw-alias-border-l2)' : 'transparent'}`,
                        background: selected
                          ? 'var(--dsw-alias-bg-layer-2)'
                          : 'transparent',
                      },
                    }, [
                      h('button', {
                        key: 'sel',
                        type: 'button',
                        onClick: () => { setSel(`scene:${item.id}`); },
                        title: t('scene.itemTip', { bytes: item.personaBytes, n: item.castCount }, '{bytes} B 角色卡 · {n} 个音色'),
                        style: {
                          flex: 1,
                          minWidth: 0,
                          textAlign: 'left',
                          border: 'none',
                          background: 'transparent',
                          color: 'var(--dsw-alias-label-primary)',
                          fontSize: 12,
                          fontWeight: item.active ? 700 : 500,
                          cursor: 'pointer',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontFamily: 'inherit',
                          padding: 0,
                        },
                      }, `${item.active ? '🎭 ' : '· '}${item.id}`),
                      h('span', { key: 'meta', style: { ...U.hint, fontSize: 10.5 } }, t('scene.castCount', { n: item.castCount }, '{n} 音色')),
                      h('button', {
                        key: 'act',
                        type: 'button',
                        disabled: busy || item.active,
                        onClick: () => { void sceneAction('activate', { id: item.id }); },
                        style: { ...U.btnTiny, opacity: item.active ? 0.4 : 1 },
                        title: t('scene.setCurrentTip', null, '设为当前场景'),
                      }, t('scene.setCurrent', null, '设为当前')),
                      h('button', {
                        key: 'del',
                        type: 'button',
                        disabled: busy || item.id === '_default',
                        onClick: () => {
                          if (item.id === '_default') return;
                          // 二次确认：第一下只把按钮变成「确认删除?」，再点一下才真删（防误触）
                          if (confirmDel !== item.id) { setConfirmDel(item.id); return; }
                          setConfirmDel('');
                          if (sel === `scene:${item.id}`) setSel('');
                          void sceneAction('delete', { id: item.id });
                        },
                        style: {
                          ...U.btnTiny,
                          color: 'var(--dsw-alias-state-error-primary)',
                          opacity: item.id === '_default' ? 0.35 : 1,
                          fontWeight: confirmDel === item.id ? 700 : 500,
                        },
                        title: item.id === '_default'
                          ? t('scene.defaultNoDelete', null, '默认场景不能删')
                          : t('scene.deleteTip', null, '点一下确认，再点一下移到回收目录'),
                      }, confirmDel === item.id ? t('common.confirmDelete', null, '确认删除?') : t('common.delete', null, '删除')),
                    ]);
                  })
                  : hint('none', t('scene.none', null, '还没有场景（下面新建一个）'))),

              cardMsg ? h('div', { key: 'm', style: { ...U.hint, color: 'var(--dsw-alias-label-primary)' } }, cardMsg) : null,
              divider('dv'),
              h('div', { key: 'new', style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
                h('input', {
                  key: 'input',
                  value: newName,
                  'aria-label': t('scene.ph.newId', null, '新场景 id（字母 / 数字 / - / _）'),
                  placeholder: t('scene.ph.newId', null, '新场景 id（字母 / 数字 / - / _）'),
                  spellCheck: false,
                  onChange: (event) => setNewName(event.target.value),
                  style: INPUT_STYLE,
                }),
                h('button', {
                  key: 'create',
                  type: 'button',
                  disabled: busy,
                  style: U.btnPrimary,
                  onClick: async () => {
                    const id = newName.trim();
                    if (!id) { setCardMsg(t('scene.needName', null, '先给个名字')); return; }
                    const result = await sceneAction('create', { id });
                    if (result.ok) { setNewName(''); setSel(`scene:${id}`); }
                  },
                }, t('common.create', null, '新建')),
              ]),
            ]),

            !sceneLabel ? card('pick', [
              hint('e', t('scene.expandHint', null, '点一个场景名，下面展开它的角色卡与音色表。')),
            ]) : null,

            sceneLabel ? card('rename', [
              cardHead('h', t('scene.renameTitle', null, '重命名场景')),
              // 不写说明：标题 + 输入框 + 按钮已经把这件小事说完了
              h('div', { key: 'row', style: { display: 'flex', alignItems: 'center', gap: 6 } }, [
                h('input', {
                  key: 'input',
                  value: renameTo,
                  'aria-label': t('scene.renameTitle', null, '重命名场景'),
                  placeholder: t('scene.ph.newName', null, '新名字（字母 / 数字 / - / _）'),
                  spellCheck: false,
                  onChange: (event) => setRenameTo(event.target.value),
                  style: INPUT_STYLE,
                }),
                h('button', {
                  key: 'go',
                  type: 'button',
                  style: U.btnPrimary,
                  disabled: busy,
                  onClick: async () => {
                    const next = renameTo.trim();
                    if (!next) { setCardMsg(t('scene.renameNeed', null, '重命名：先写新名字')); return; }
                    const result = await sceneAction('rename', { id: sceneLabel, newId: next });
                    if (result.ok) { setRenameTo(''); setSel(`scene:${next}`); }
                  },
                }, t('common.rename', null, '重命名')),
              ]),
            ]) : null,

            sceneLabel ? card('persona', [
              cardHead('h', t('scene.cardTitle', { name: sceneLabel }, '{name} · 角色卡'), h('button', {
                key: 'open',
                type: 'button',
                style: U.btnTiny,
                onClick: () => { void openFolder(sel); },
              }, t('scene.openFolder', null, '📂 打开场景'))),
              hint('d', t('scene.roleplayOnly', null, '只在角色扮演模式生效。')),
              h('textarea', {
                key: 'pta',
                value: ready ? personaText : '',
                disabled: !ready,
                spellCheck: false,
                'aria-label': t('scene.ph.persona', null, '这一局的角色卡'),
                placeholder: t('scene.ph.persona', null, '这一局的角色卡'),
                onChange: (event) => setPersonaText(event.target.value),
                style: TEXTAREA_STYLE,
              }),
              h('div', { key: 'prow', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                h('button', {
                  key: 's',
                  type: 'button',
                  style: U.btnPrimary,
                  disabled: busy || !ready,
                  onClick: () => { void saveCard('persona'); },
                }, t('card.save', null, '保存角色卡')),
                h('span', { key: 'b', style: U.hint }, ready ? t('card.chars', { n: personaText.length }, '{n} 字符') : t('common.loading', null, '读取中…')),
                cardMsg ? h('span', { key: 'm', style: { ...U.hint, color: 'var(--dsw-alias-label-primary)' } }, cardMsg) : null,
              ]),
            ]) : null,

            sceneLabel ? card('cast', [
              cardHead('h', t('scene.castTitle', null, '音色表（cast.json）'), [
                h('button', {
                  key: 'table',
                  type: 'button',
                  style: panelCtl(!castRaw),
                  onClick: () => {
                    if (castRaw) {
                      const parsed = parseCastRows(castText);
                      setCastRows(parsed.rows);
                      setCastErr(parsed.error);
                    }
                    setCastRaw(false);
                  },
                }, t('scene.castTable', null, '表格')),
                h('button', {
                  key: 'raw',
                  type: 'button',
                  style: panelCtl(castRaw),
                  onClick: () => {
                    if (!castRaw && ready && !castErr) {
                      setCastText(serializeCastRows(castRows));
                    }
                    setCastRaw(true);
                    setCastErr('');
                  },
                }, t('scene.castRaw', null, '原始 JSON')),
              ]),
              hint('d', t('scene.castHint', null, '一行一个角色；名字要和正文里的称呼一致，音色留空＝按语气现造。')),

              castRaw ? h('textarea', {
                key: 'cta',
                value: ready ? castText : '',
                disabled: !ready,
                spellCheck: false,
                'aria-label': t('scene.castTitle', null, '音色表（cast.json）'),
                onChange: (event) => setCastText(event.target.value),
                style: { ...TEXTAREA_STYLE, minHeight: 120 },
              }) : h('div', { key: 'table', style: { display: 'flex', flexDirection: 'column', gap: 8 } }, [
                !ready ? hint('loading', t('common.loading', null, '读取中…')) : null,
                ...(castRows || []).map((row, index) => h('div', {
                  key: `row-${index}`,
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    padding: 8,
                    border: '1px solid var(--dsw-alias-border-l1)',
                    borderRadius: 8,
                    background: 'var(--dsw-alias-bg-layer-1)',
                  },
                }, [
                  h('div', { key: 'l1', style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
                    h('input', {
                      key: 'name',
                      value: row.name,
                      disabled: !ready,
                      'aria-label': t('scene.aria.charName', null, '角色名'),
                      placeholder: t('scene.ph.charName', null, '角色名（旁白 / 心声也要登记）'),
                      spellCheck: false,
                      onChange: (event) => updateCastRow(index, { name: event.target.value }),
                      style: { ...INPUT_STYLE, fontWeight: 700 },
                    }),
                    h('button', {
                      key: 'del',
                      type: 'button',
                      title: t('scene.delChar', null, '删掉这个角色'),
                      'aria-label': t('scene.delChar', null, '删掉这个角色'),
                      disabled: !ready,
                      onClick: () => setCastRows((rows) => rows.filter((_, i) => i !== index)),
                      style: { ...U.btnTiny, color: 'var(--dsw-alias-state-error-primary)' },
                    }, '✕'),
                  ]),
                  h('div', { key: 'l2', style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
                    h('select', {
                      key: 'voice',
                      value: row.voice || '',
                      disabled: !ready,
                      'aria-label': t('status.voice', null, '音色'),
                      title: t('scene.voiceTip', null, '选声音库里的音色；留空＝按语气现造一把'),
                      onChange: (event) => updateCastRow(index, { voice: event.target.value }),
                      style: SELECT_STYLE,
                    }, [
                      h('option', { key: '', value: '' }, t('scene.designOpt', null, '— 设计模式（音色留空）—')),
                      ...voiceOptions(row.voice),
                    ]),
                    h('input', {
                      key: 'seed',
                      value: row.seed,
                      disabled: !ready,
                      placeholder: 'seed',
                      'aria-label': t('gen.seed', null, '种子'),
                      title: t('scene.seedTip', null, '同一段语气每次都得到同一把嗓子'),
                      spellCheck: false,
                      onChange: (event) => updateCastRow(index, { seed: event.target.value }),
                      style: { ...INPUT_STYLE, flex: '0 0 62px' },
                    }),
                  ]),
                  h('textarea', {
                    key: 'tone',
                    value: row.tone,
                    disabled: !ready,
                    'aria-label': row.voice ? t('scene.aria.tone', null, '角色语气') : t('gen.aria.designDesc', null, '音色描述'),
                    placeholder: row.voice ? t('scene.ph.tone', null, '语气（情绪 / 语速，别重复音色描述）') : t('scene.ph.voiceDesc', null, '音色描述：年龄 / 性别 + 音质 + 语速 + 口音'),
                    spellCheck: false,
                    onChange: (event) => updateCastRow(index, { tone: event.target.value }),
                    style: { ...TEXTAREA_STYLE, minHeight: 46, fontFamily: 'inherit' },
                  }),
                ])),
              ]),
              h('div', { key: 'srow', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
                !castRaw ? h('button', {
                  key: 'add',
                  type: 'button',
                  style: U.btn,
                  disabled: !ready,
                  onClick: () => setCastRows((rows) => [...(rows || []), { name: '', voice: '', tone: '', seed: '' }]),
                }, t('scene.addChar', null, '＋ 加一个角色')) : null,
                h('button', {
                  key: 'save',
                  type: 'button',
                  style: U.btnPrimary,
                  disabled: busy || !ready,
                  onClick: () => { void (castRaw ? saveCard('cast', castText) : saveCastRows()); },
                }, t('scene.saveCast', null, '保存音色表')),
                !castRaw ? h('span', { key: 'cnt', style: U.hint }, t('scene.charCount', { n: (castRows || []).filter((row) => String(row.name || '').trim()).length }, '{n} 个角色')) : null,
              ]),
              castErr ? h('div', {
                key: 'err',
                style: { ...U.hint, color: 'var(--dsw-alias-state-error-primary)' },
              }, castErr) : null,
              cardMsg ? h('div', {
                key: 'msg',
                style: { ...U.hint, color: 'var(--dsw-alias-label-primary)' },
              }, cardMsg) : null,
            ]) : null,
          ]) : null,
        ])),
      ]);
    }


    /**
     *  入口：往「对话 / 轨迹」那一行末尾追加一枚自己的 chip。
     * 那一行在官方客户端里不是插槽（`conversation.view` 只给整页视图），所以只能以官方给的
     * `data-conversation-tabs` 为锚点，**只追加自己的节点、不读不改宿主任何节点与样式**。
     * 锚点找不到（官方改版）时把 chipMounted 置 false，标题行那个原生按钮会补位。
     */
    function TabChipMount() {
      useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        let dead = false;
        let chip = null;
        let queued = false;

        const findRow = () => document.querySelector('[data-conversation-tabs]')
          || document.querySelector("[role='tablist'][aria-label*='对话'], [role='tablist'][aria-label*='onversation']")
          || document.querySelector("[role='tablist'][aria-label*='Conversation' i]");

        const paint = () => {
          if (!chip) return;
          const on = store.panelOpen;
          // 视觉对齐宿主自己的 tab（13px / 500 / 行高 16px / 下划线 2px）。
          // 修：**只换颜色，绝不改高度**。
          // 之前开面板时把 padding-bottom 从 9px 改成 7px，chip 总高 27→25px，
          // 而这一行是 `display:flex`（默认 align-items:stretch，行高 = 最高那个子项），
          // 于是其余三个 tab 的内容跟着上下挪 1~2px——就是"点开语音其它按钮往上跳"。
          chip.style.color = on
            ? 'var(--dsw-alias-state-business-primary)'
            : 'var(--dsw-alias-label-tertiary)';
          chip.style.borderBottomColor = on
            ? 'var(--dsw-alias-state-business-primary)'
            : 'transparent';
          chip.setAttribute('aria-selected', on ? 'true' : 'false');
          const chipTip = on ? t('chip.close', null, '关闭语音播报设置') : t('chip.open', null, '打开语音播报设置');
          chip.setAttribute('data-vb-tip', chipTip);
          chip.removeAttribute('title');
          chip.setAttribute('aria-label', t('chip.btnAria', null, '语音播报设置面板'));
          chip.textContent = t('chip.label', null, '🎙 语音');
        };

        const ensure = () => {
          if (dead) return;
          const row = findRow();
          if (!row) {
            chip = null;
            store.setChipMounted(false);
            return;
          }
          if (!chip) {
            chip = document.createElement('button');
            chip.type = 'button';
            chip.setAttribute('role', 'tab');
            chip.setAttribute('data-voice-breeze-tab', '');
            chip.setAttribute('data-vb-tip-scope', '');
            Object.assign(chip.style, {
              appearance: 'none',
              border: 'none',
              borderBottom: '2px solid transparent',
              background: 'transparent',
              cursor: 'pointer',
              // 高度必须与宿主 `.tab` 一致且**开合不变**：行高 16 + padding-bottom 9 = 25px。
              // 这里用 `border-bottom: 2px`（透明）来占位，padding-bottom 取 7，合计仍是 25；
              // 打开时只把边框颜色换成主题蓝，绝不动 padding —— 否则行高会变，整行跟着跳（修）。
              padding: '0 0 7px',
              margin: 0,
              font: 'inherit',
              fontSize: '13px',
              fontWeight: '500',
              lineHeight: '16px',
              color: 'var(--dsw-alias-label-tertiary)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              position: 'relative',
              // 行是 `display:flex; gap:36px;`（无 wrap、无 overflow）：别的 tab 多了会先被压缩，
              // 我们这个不参与压缩，所以它永远完整显示、只会被往右挤。
              flex: '0 0 auto',
              whiteSpace: 'nowrap',
            });
            chip.textContent = t('chip.label', null, '🎙 语音');
            chip.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              store.togglePanel();
            });
          }
          if (chip.parentNode !== row) row.appendChild(chip);
          store.setChipMounted(true);
          paint();
        };

        const schedule = () => {
          if (queued) return;
          queued = true;
          setTimeout(() => { queued = false; ensure(); }, 150);
        };

        ensure();
        const unsub = store.sub(paint);
        const obs = typeof MutationObserver !== 'undefined' ? new MutationObserver(schedule) : null;
        if (obs) obs.observe(document.body, { childList: true, subtree: true });
        const timer = setInterval(ensure, 1000);
        return () => {
          dead = true;
          unsub();
          if (obs) obs.disconnect();
          clearInterval(timer);
          try { if (chip && chip.parentNode) chip.parentNode.removeChild(chip); } catch { /* 已卸载 */ }
          chip = null;
          store.setChipMounted(false);
        };
      }, []);
      return null;
    }

    /**  兜底入口：tab 行锚点不可用时，在会话标题行右侧给一个原生按钮（不抢位置、只占一格）。 */
    function HeaderEntry() {
      const shared = useStore();
      if (shared.chipMounted) return null;
      return h('button', {
        type: 'button',
        onClick: () => store.togglePanel(),
        title: shared.panelOpen ? t('chip.close', null, '关闭语音播报设置') : t('chip.open', null, '打开语音播报设置'),
        'aria-label': t('chip.btnAria', null, '语音播报设置面板'),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'transparent',
          color: 'var(--dsw-alias-label-secondary)',
          borderRadius: 999,
          padding: '1px 8px',
          fontSize: 11,
          lineHeight: '18px',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
      }, t('chip.label', null, '🎙 语音'));
    }

    /**
     * 消息动作行（复制 / 赞 / 踩 / 分享 / 用量 / 时间 那一排）末尾的重播按钮。
     * 只拿到 messageId，所以先问宿主把 messageId 换算成那一轮的账目，再交给 dock 的播放器。
     */
    function ReplayAction(props) {
      const messageId = props && props.messageId ? String(props.messageId) : '';
      const sessionId = props && props.sessionId ? String(props.sessionId) : '';
      const [, force] = useState(0);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState('');

      useEffect(() => bus.sub(() => force((n) => n + 1)), []);
      useEffect(() => i18n.sub(() => force((n) => n + 1)), []);
      useEffect(() => {
        if (!note) return undefined;
        const timer = setTimeout(() => setNote(''), 4000);
        return () => clearTimeout(timer);
      }, [note]);

      const playingThis = bus.playing && bus.activeMessageId === messageId;

      const onClick = useCallback(async () => {
        if (playingThis) {
          bus.handlers?.stop();
          return;
        }
        if (!bus.handlers) {
          setNote(t('msgbtn.notReady', null, '播放器还没就绪'));
          return;
        }
        if (!messageId) {
          setNote(t('msgbtn.noId', null, '拿不到这条消息的 id'));
          return;
        }
        setBusy(true);
        try {
          const query = `/voice-breeze/turn?message=${encodeURIComponent(messageId)}${sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''}`;
          const result = await getJson(query);
          if (!result.ok) {
            setNote(result.status === 404 ? t('msgbtn.gone', null, '这一轮已经不可回放') : t('msgbtn.fetchFail', { status: result.status || '' }, '拉取失败 {status}').trim());
            return;
          }
          const items = Array.isArray(result.data && result.data.items) ? result.data.items : [];
          if (!items.length) {
            setNote(t('msgbtn.none', null, '这一轮没有语音'));
            return;
          }
          setNote('');
          await bus.handlers.playItems(items, messageId);
        } finally {
          setBusy(false);
        }
      }, [playingThis, messageId, sessionId]);

      // 静止态用素材里的「声音」图标；播放中仍是 ⏹，请求中 …（两者保持单字符，宽度不跳）。
      // 尺寸与颜色按同排官方图标的实测值对齐（图标簇 ~18-21px、笔画色 ≈ #81858c，
      // 而我们的字形是实心的，所以用 label-secondary + 0.9 透明度才不会显得更黑更小）。
      const label = playingThis ? '⏹' : busy ? '…' : speakerIcon(18, 18);
      const title = note || (playingThis ? t('msgbtn.stopTip', null, '停止播放这一轮') : t('msgbtn.replayTip', null, '重播这一轮的语音（用缓存，不重新合成）'));

      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 }, 'data-vb-msg': '', 'data-vb-tip-scope': '' }, [
        h('button', {
          key: 'btn',
          type: 'button',
          onClick: () => { void onClick(); },
          title,
          'aria-label': playingThis ? t('msgbtn.stopAria', null, '停止语音') : t('msgbtn.replayAria', null, '重播语音'),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            height: 24,
            minWidth: 24,
            padding: '0 4px',
            border: 'none',
            background: 'transparent',
            color: 'var(--dsw-alias-label-secondary)',
            opacity: busy ? 0.5 : 0.9,
            fontSize: 13,
            lineHeight: '24px',
            cursor: 'pointer',
          },
        }, label),
        note ? h('span', { key: 'note', style: { fontSize: 12, opacity: 0.6 } }, note) : null,
      ]);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // F8（1.3.13）：把客户端 ctx 存下来，**只在真要提交/转写时读**
        pluginCtx = ctx;
        // 1.3.24：启动时立即按当前解析语言加载词典（无闪烁）
        syncLocale();
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'voice-breeze',
          order: 25,
        }, VoiceBreeze));
        // 助手消息动作行末尾的重播按钮
        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'voice-breeze-replay',
          order: 90,
        }, ReplayAction));
        // 操作面板（浮层）+ tab 行 chip；chip 挂不上时由标题行的原生按钮补位
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'voice-breeze-panel',
          order: 60,
        }, VoicePanel));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'voice-breeze-tabchip',
          order: 61,
        }, TabChipMount));
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'voice-breeze-entry',
          order: 5,
        }, HeaderEntry));
      },
    };
  },
});
