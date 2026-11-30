/**
 * News Vocab SRS — Google Apps Script backend (REST API over Google Sheets)
 *
 * Sheets (created by setup()):
 *   Words    — vocabulary content (written by the importer / AI cache; safe to hand-edit)
 *   Progress — SRS state per word (written only by the app via POST review)
 *   Log      — append-only review history
 *
 * GET  ?action=ping | words | due | stats | saved
 * POST body (Content-Type: text/plain, JSON):
 *   { token, action: "review",      reviews: [{ id, grade(0-3), ts, rid }] }
 *   { token, action: "upsertWords", words:   [{ word, meaning_zh, ... }] }
 *   { token, action: "aiExamples",  id, force }
 *   { token, action: "saveWords",   items:   [{ word, meaning_zh, context_en, category, source, saved, ts }] }
 *        -> star / unstar from the news site; adds unknown words, last write (by ts) wins
 *   { token, action: "auth" }       -> { ok: true } when the token is valid
 *   { token, action: "chat", model, word: { word, meaning_zh, context_en }, messages: [{ role, content }] }
 *        -> { model, reply }  — ask-the-AI chat about one word; a pure relay, nothing is written to the sheet
 *
 * Script Properties:
 *   API_TOKEN            required for every POST (setup() generates one)
 *   READ_TOKEN_REQUIRED  "true" to also require ?token= on GET (default off)
 *   GEMINI_API_KEY       enables aiExamples with Gemini (Google AI Studio key; server-side only)
 *   GEMINI_MODEL         default gemini-3.8-flash
 *   GEMINI_THINKING      default low
 *   ANTHROPIC_API_KEY    enables aiExamples with Claude instead
 *   AI_MODEL             Claude model, default claude-opus-5-5
 *   AI_EFFORT            Claude effort, default low
 *   NVIDIA_API_KEY       enables NVIDIA API catalog models (build.nvidia.com key, starts with nvapi-)
 *   NVIDIA_MODEL         default nvidia/nemotron-3.5-super-vl-120b-a12b
 *   AI_PROVIDER          gemini | claude | nvidia (default: nvidia when NVIDIA_API_KEY is set, then gemini)
 * The app can also pick the model per request (POST aiExamples {model}); GET ?action=aiModels
 * lists the models this key can use (cached 6 h).
 *   SPREADSHEET_ID       only needed if this script is NOT bound to the spreadsheet
 */

const CFG = {
  TZ: 'Asia/Taipei',
  WORDS: 'Words',
  PROGRESS: 'Progress',
  LOG: 'Log',
  WORD_COLS: ['id', 'word', 'meaning_zh', 'category', 'first_seen', 'last_seen', 'freq',
    'context_en', 'source', 'ai_examples', 'ai_model', 'ai_updated_at', 'added_at', 'active',
    'saved', 'saved_at'],
  PROGRESS_COLS: ['id', 'due', 'interval', 'ease', 'reps', 'lapses', 'last_review',
    'last_grade', 'total_reviews', 'created'],
  LOG_COLS: ['ts', 'id', 'grade', 'prev_interval', 'new_interval', 'due', 'client_ts', 'rid'],
  // Columns stored as plain text so Sheets never turns "2026-11-25" into a Date
  TEXT_COLS: {
    Words: ['id', 'word', 'first_seen', 'last_seen', 'ai_updated_at', 'added_at', 'saved_at'],
    Progress: ['id', 'due', 'last_review', 'created'],
    Log: ['ts', 'id', 'due', 'client_ts', 'rid'],
  },
  DEFAULT_EASE: 2.3,
  MIN_EASE: 1.3,
  MAX_INTERVAL: 365,
  NEW_PER_DAY: 20,
  RID_LOOKBACK: 2000,
  ANTHROPIC_URL: 'https://api.anthropic.com/v1/messages',
  GEMINI_URL: 'https://generativelanguage.googleapis.com/v1beta/models/',
  GEMINI_DEFAULT: 'gemini-3.8-flash',
  // Text models offered in the app, cheapest first. Prices: Gemini API paid tier, USD per 1M tokens
  // (input / output incl. thinking), from ai.google.dev/gemini-api/docs/pricing on 2026-11-27.
  // free = usable on the free tier. Gemini 4 Argon/Carbon go to $4 / $20 on 2026-12-01 (listed at that price).
  // Trimmed to two models at the user's request (2026-11-30): applies to example sentences and the chat.
  AI_CATALOG: [
    { id: 'gemini-3.1-flash-lite',  label: 'Gemini 3.1 Flash-Lite',   in: 0.25, out: 1.50,  free: true },
    { id: 'gemini-3.8-flash',       label: 'Gemini 3.8 Flash',        in: 0.75, out: 3.75,  free: true, note: '2027-01-01 起 $1.50 / $7.50' },
  ],
  ANTHROPIC_VERSION: '2026-10-21',
  // NVIDIA API catalog (build.nvidia.com): OpenAI-style chat completions, one nvapi- key for every model.
  // Free trial endpoint, rate limited to 40 requests / minute.
  NVIDIA_URL: 'https://integrate.api.nvidia.com/v1/chat/completions',
  NVIDIA_DEFAULT: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  NVIDIA_CATALOG: [
    { id: 'mistralai/mistral-large-4-1t-a52b',     label: 'Mistral Large 4',      note: 'NVIDIA 免費試用端點（每分鐘 40 次）；一定會先思考，每個字約 1.5–2 分鐘' },
    { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', label: 'Nemotron 3.5 Super VL', note: 'NVIDIA 免費試用端點（每分鐘 40 次）；已關閉思考模式以加快速度' },
  ],
  // ElevenLabs text-to-speech (key: Script Property ELEVENLABS_API_KEY, header xi-api-key).
  // Price (pricing page 2026-11-30): v4 $0.08 / 1K chars, v4 Turbo $0.04 (free plan: 10k / 20k chars a month).
  // The first entry is the default (user's choice 2026-11-30: v4 Turbo).
  ELEVEN_URL: 'https://api.elevenlabs.io/',
  ELEVEN_MODELS: [
    { id: 'eleven_v4_turbo',   label: 'Eleven v4 Turbo' },
    { id: 'eleven_v4',         label: 'Eleven v4' },
  ],
  ELEVEN_FORMAT: 'mp3_44100_64',   // ~8 KB per second: a word ≈ 12 KB, an example sentence ≈ 50 KB
  TTS_MAX_CHARS: 400,
  // Gemini TTS (same GEMINI_API_KEY): Interactions API, free on the free tier (docs 2026-11-30).
  GEMINI_INTERACTIONS_URL: 'https://generativelanguage.googleapis.com/v1beta/interactions',
  // NVIDIA Magpie TTS Multilingual: build.nvidia.com hosted NIM, HTTP API (multipart form → WAV), same NVIDIA_API_KEY
  // as the chat models. Endpoint and fields from the model's "Try API" page (2026-11-30).
  MAGPIE_URL: 'https://877104f7-e885-42b9-8de8-f6e4c6303969.invocation.api.nvcf.nvidia.com/v1/audio/',
  MAGPIE_MODELS: [{ id: 'magpie-tts-multilingual', label: 'Magpie TTS Multilingual' }],
  MAGPIE_DEFAULT_VOICE: 'Magpie-Multilingual.EN-US.Aria',
  MAGPIE_RATE: 22050,   // 16-bit mono WAV ≈ 43 KB per second
  GEMINI_TTS_MODELS: [{ id: 'gemini-3.8-flash-tts', label: 'Gemini 3.8 Flash TTS' }],
  GEMINI_TTS_DEFAULT_VOICE: 'Kore',
  GEMINI_TTS_STYLE: 'clear and natural, at a moderate pace',
  // 30 prebuilt voices with the docs' one-word character, translated for the menu
  GEMINI_TTS_VOICES: [
    ['Zephyr', '明亮'], ['Puck', '輕快'], ['Charon', '知性'], ['Kore', '沉穩'], ['Fenrir', '興奮'],
    ['Leda', '年輕'], ['Orus', '沉穩'], ['Aoede', '輕鬆'], ['Callirrhoe', '隨和'], ['Autonoe', '明亮'],
    ['Enceladus', '氣音'], ['Iapetus', '清晰'], ['Umbriel', '隨和'], ['Algieba', '柔順'], ['Despina', '柔順'],
    ['Erinome', '清晰'], ['Algenib', '沙啞'], ['Rasalgethi', '知性'], ['Laomedeia', '輕快'], ['Achernar', '柔和'],
    ['Alnilam', '沉穩'], ['Schedar', '平穩'], ['Gacrux', '成熟'], ['Pulcherrima', '直率'], ['Achird', '友善'],
    ['Zubenelgenubi', '隨性'], ['Vindemiatrix', '溫和'], ['Sadachbia', '活潑'], ['Sadaltager', '博學'], ['Sulafat', '溫暖'],
  ],
};

/* ============================== HTTP entry points ============================== */

function doGet(e) {
  return respond_(() => {
    const p = (e && e.parameter) || {};
    if (prop_('READ_TOKEN_REQUIRED') === 'true') checkToken_(p.token);
    switch (p.action || 'ping') {
      case 'ping':  return { today: today_() };
      case 'words': return { today: today_(), words: listWords_(p.all === '1') };
      case 'due':   return dueQueue_(int_(p.limit, 50), int_(p.newLimit, CFG.NEW_PER_DAY));
      case 'stats': return stats_();
      case 'saved': return { today: today_(), saved: listSaved_() };
      case 'aiModels': return aiModels_(p.refresh === '1');
      default: throw apiError_(400, 'unknown action: ' + p.action);
    }
  });
}

function doPost(e) {
  return respond_(() => {
    let body;
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (err) {
      throw apiError_(400, 'body must be JSON');
    }
    checkToken_(body.token);
    switch (body.action) {
      case 'auth':        return { auth: true }; // token check only (Settings → 測試連線)
      case 'review':      return withLock_(() => applyReviews_(body.reviews || []));
      case 'rebuildProgress': return withLock_(() => rebuildProgressFromLog_());
      case 'upsertWords': return withLock_(() => upsertWords_(body.words || []));
      case 'aiExamples':  return aiExamples_(String(body.id || ''), !!body.force, body.model);
      case 'nvidiaProbe': return nvidiaProbe_(body);
      case 'chat':        return chat_(body);   // stateless relay: nothing is stored
      case 'tts':         return tts_(body);    // ElevenLabs relay: returns base64 mp3, nothing stored in Sheets
      case 'ttsVoices':   return ttsVoices_(!!body.refresh);
      case 'geminiTtsProbe': return geminiTtsProbe_(body);   // token-protected: try request variants, report status codes
      case 'magpieProbe': return magpieProbe_(body);         // token-protected: raw list_voices / synthesize responses
      case 'saveWords':   return withLock_(() => saveWords_(body.items || []));
      default: throw apiError_(400, 'unknown action: ' + body.action);
    }
  });
}

/* ================================== Reads ================================== */

function listWords_(includeInactive) {
  const W = table_(CFG.WORDS);
  const P = table_(CFG.PROGRESS);
  return W.rows
    .filter(r => String(r[W.col.id] || '') && (includeInactive || isActive_(r[W.col.active])))
    .map(r => {
      const w = wordObj_(W, r);
      const pi = P.byId.get(w.id);
      w.progress = pi == null ? null : progressObj_(P, P.rows[pi]);
      return w;
    });
}

/** Today's study queue: due reviews first (oldest due, hardest first), then capped new words. */
function dueQueue_(limit, newLimit) {
  const today = today_();
  const words = listWords_(false);
  const due = words
    .filter(w => w.progress && w.progress.due && w.progress.due <= today)
    .sort((a, b) => cmp_(a.progress.due, b.progress.due) || a.progress.ease - b.progress.ease);
  const fresh = words
    .filter(w => !w.progress)
    // starred words first, then newest news, then the words that show up most often
    .sort((a, b) => (b.saved - a.saved) || cmp_(b.last_seen, a.last_seen) || b.freq - a.freq);
  const P = table_(CFG.PROGRESS);
  const newToday = P.rows.filter(r => fmtDate_(r[P.col.created]) === today).length;
  const newRemaining = Math.max(0, newLimit - newToday);
  return {
    today,
    due: due.slice(0, limit),
    new: fresh.slice(0, newRemaining),
    counts: { due: due.length, new: fresh.length, newToday, newRemaining },
  };
}

function stats_() {
  const today = today_();
  const words = listWords_(false);
  const learned = words.filter(w => w.progress);
  return {
    today,
    total: words.length,
    learned: learned.length,
    due: learned.filter(w => w.progress.due <= today).length,
    mature: learned.filter(w => w.progress.interval >= 21).length,
    byCategory: words.reduce((acc, w) => {
      const k = w.category || 'general';
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {}),
  };
}

/* ================================== Writes ================================== */

/**
 * Apply a batch of reviews (supports an offline queue: sorted by client ts, de-duplicated by rid).
 * grade: 0 = again (wrong), 1 = hard, 2 = good (right), 3 = easy
 */
function applyReviews_(reviews) {
  if (!Array.isArray(reviews) || !reviews.length) throw apiError_(400, 'reviews must be a non-empty array');
  const W = table_(CFG.WORDS);
  const P = table_(CFG.PROGRESS);
  const logSh = sheet_(CFG.LOG);
  const seenRids = recentRids_(logSh);
  const today = today_();
  const nowIso = nowIso_();
  const logRows = [];
  const results = [];
  let skipped = 0;

  reviews
    .slice()
    .sort((a, b) => cmp_(String(a.ts || ''), String(b.ts || '')))
    .forEach(rv => {
      const id = String(rv.id || '');
      const grade = Number(rv.grade);
      const rid = rv.rid ? String(rv.rid) : '';
      if (!W.byId.has(id)) throw apiError_(404, 'unknown word id: ' + id);
      if (![0, 1, 2, 3].includes(grade)) throw apiError_(400, 'grade must be 0-3: ' + id);
      if (rid && seenRids.has(rid)) { skipped++; return; }
      if (rid) seenRids.add(rid);

      let pi = P.byId.get(id);
      if (pi == null) {
        const blank = P.header.map(() => '');
        blank[P.col.id] = id;
        blank[P.col.created] = today;
        P.rows.push(blank);
        pi = P.rows.length - 1;
        P.byId.set(id, pi);
      }
      const row = P.rows[pi];
      const prev = progressObj_(P, row);
      const next = nextSchedule_(prev, grade, today);

      row[P.col.due] = next.due;
      row[P.col.interval] = next.interval;
      row[P.col.ease] = next.ease;
      row[P.col.reps] = next.reps;
      row[P.col.lapses] = next.lapses;
      row[P.col.last_review] = nowIso;
      row[P.col.last_grade] = grade;
      row[P.col.total_reviews] = (prev.total_reviews || 0) + 1;

      logRows.push([nowIso, id, grade, prev.interval, next.interval, next.due, String(rv.ts || ''), rid]);
      results.push(Object.assign({ id }, progressObj_(P, row)));
    });

  if (P.rows.length) P.sh.getRange(2, 1, P.rows.length, P.header.length).setValues(P.rows);
  if (logRows.length) {
    logSh.getRange(logSh.getLastRow() + 1, 1, logRows.length, CFG.LOG_COLS.length).setValues(logRows);
  }
  return { applied: results.length, skipped, progress: results };
}

/**
 * SM-2 style scheduler (pure function — unit-testable outside Apps Script).
 * prev: {interval, ease, reps, lapses}; returns the new state + due date (yyyy-MM-dd).
 */
function nextSchedule_(prev, grade, todayStr) {
  let interval = Number(prev && prev.interval) || 0;
  let ease = Number(prev && prev.ease) || CFG.DEFAULT_EASE;
  let reps = Number(prev && prev.reps) || 0;
  let lapses = Number(prev && prev.lapses) || 0;

  // Gentle ramp: 1 → 3 → ×ease (≈7 → 16 → 37 days with the default ease 2.3)
  if (grade === 0) {
    reps = 0;
    lapses += 1;
    ease = Math.max(CFG.MIN_EASE, ease - 0.2);
    interval = 1;
  } else {
    reps += 1;
    if (reps === 1) {
      interval = grade === 3 ? 3 : 1;
    } else if (reps === 2) {
      interval = grade === 1 ? 2 : grade === 3 ? 5 : 3;
    } else {
      const factor = grade === 1 ? 1.2 : grade === 3 ? ease * 1.2 : ease;
      interval = Math.max(interval + 1, Math.round(interval * factor));
    }
    ease = Math.max(CFG.MIN_EASE, ease + (grade === 1 ? -0.15 : grade === 3 ? 0.15 : 0));
    interval = Math.min(CFG.MAX_INTERVAL, interval);
  }
  return {
    interval,
    ease: Math.round(ease * 100) / 100,
    reps,
    lapses,
    due: addDays_(todayStr, interval),
  };
}

/**
 * Recompute every word's SRS state by replaying the Log with the current nextSchedule_.
 * Run after changing the scheduling rules so already-scheduled words follow the new ramp.
 * Only interval / ease / reps / lapses / due change; history and other columns are kept.
 */
function rebuildProgressFromLog_() {
  const P = table_(CFG.PROGRESS);
  const L = table_(CFG.LOG);
  const byWord = new Map();
  L.rows.forEach(r => {
    const id = String(r[L.col.id] || '');
    const grade = Number(r[L.col.grade]);
    if (!id || ![0, 1, 2, 3].includes(grade)) return;
    const ts = r[L.col.ts] instanceof Date ? Utilities.formatDate(r[L.col.ts], CFG.TZ, "yyyy-MM-dd'T'HH:mm:ss") : String(r[L.col.ts]);
    if (!byWord.has(id)) byWord.set(id, []);
    byWord.get(id).push({ ts, grade });
  });

  let rebuilt = 0, changed = 0;
  byWord.forEach((events, id) => {
    const pi = P.byId.get(id);
    if (pi == null) return;
    events.sort((a, b) => cmp_(a.ts, b.ts));
    let st = {};
    events.forEach(ev => { st = nextSchedule_(st, ev.grade, ev.ts.slice(0, 10)); });
    const row = P.rows[pi];
    const before = fmtDate_(row[P.col.due]) + '|' + Number(row[P.col.interval]);
    row[P.col.interval] = st.interval;
    row[P.col.ease] = st.ease;
    row[P.col.reps] = st.reps;
    row[P.col.lapses] = st.lapses;
    row[P.col.due] = st.due;
    rebuilt++;
    if (before !== st.due + '|' + st.interval) changed++;
  });
  if (P.rows.length) P.sh.getRange(2, 1, P.rows.length, P.header.length).setValues(P.rows);
  return { rebuilt, changed };
}

/** Editor entry point for rebuildProgressFromLog_ (run once after changing the rules). */
function rebuildProgress() {
  Logger.log(JSON.stringify(rebuildProgressFromLog_()));
}

/**
 * Add new words / refresh existing ones from the news importer.
 * Never touches Progress. Hand-edited meaning_zh / context_en are kept (only filled when empty),
 * unless a word carries context_refresh: true (exporter --refresh-context), which replaces context_en/source.
 */
function upsertWords_(words) {
  if (!Array.isArray(words) || !words.length) throw apiError_(400, 'words must be a non-empty array');
  const W = table_(CFG.WORDS);
  const nowIso = nowIso_();
  let added = 0, updated = 0;

  words.forEach(src => {
    const word = String(src.word || '').trim();
    if (!word) return;
    const id = String(src.id || makeId_(word));
    const first = String(src.first_seen || '');
    const last = String(src.last_seen || first);
    const pi = W.byId.get(id);

    if (pi == null) {
      const row = W.header.map(() => '');
      const set = (k, v) => { if (k in W.col) row[W.col[k]] = v; };
      set('id', id);
      set('word', word);
      set('meaning_zh', src.meaning_zh || '');
      set('category', src.category || '');
      set('first_seen', first);
      set('last_seen', last);
      set('freq', Number(src.freq) || 1);
      set('context_en', src.context_en || '');
      set('source', src.source || '');
      set('added_at', nowIso);
      set('active', true);
      W.rows.push(row);
      W.byId.set(id, W.rows.length - 1);
      added++;
      return;
    }

    const row = W.rows[pi];
    const c = W.col;
    let changed = false;
    const put = (k, v) => { if (row[c[k]] !== v) { row[c[k]] = v; changed = true; } };
    if (!row[c.meaning_zh] && src.meaning_zh) put('meaning_zh', src.meaning_zh);
    if (src.context_en && (!row[c.context_en] || src.context_refresh)) {
      put('context_en', src.context_en);
      if (src.source) put('source', src.source);
    }
    if (src.category === 'fin' && row[c.category] !== 'fin') put('category', 'fin');
    if (first && (!fmtDate_(row[c.first_seen]) || first < fmtDate_(row[c.first_seen]))) put('first_seen', first);
    if (last && last > fmtDate_(row[c.last_seen])) put('last_seen', last);
    if (src.freq != null && Number(src.freq) !== Number(row[c.freq])) put('freq', Number(src.freq));
    if (changed) updated++;
  });

  if (W.rows.length) W.sh.getRange(2, 1, W.rows.length, W.header.length).setValues(W.rows);
  return { added, updated, total: W.rows.length };
}

/** Every word that has ever been starred or unstarred (saved_at set), for merging with the site's local copy. */
function listSaved_() {
  const W = table_(CFG.WORDS);
  if (!('saved_at' in W.col)) return [];
  return W.rows
    .filter(r => String(r[W.col.id] || '') && String(r[W.col.saved_at] || ''))
    .map(r => {
      const w = wordObj_(W, r);
      return { id: w.id, word: w.word, meaning_zh: w.meaning_zh, context_en: w.context_en,
        category: w.category, saved: w.saved, saved_at: String(r[W.col.saved_at]) };
    });
}

/**
 * Star / unstar from the news site (offline queue: last write by client ts wins, older ones are skipped).
 * Unknown words are added (source "saved"); a word that only exists because it was starred is
 * deactivated when unstarred and never studied, so it leaves the deck again.
 */
function saveWords_(items) {
  if (!Array.isArray(items) || !items.length) throw apiError_(400, 'items must be a non-empty array');
  ensureCols_(CFG.WORDS, CFG.WORD_COLS);
  const W = table_(CFG.WORDS);
  const P = table_(CFG.PROGRESS);
  const c = W.col;
  const today = today_();
  const nowIso = nowIso_();
  let applied = 0, added = 0, skipped = 0;

  items
    .slice()
    .sort((a, b) => cmp_(String(a.ts || ''), String(b.ts || '')))
    .forEach(src => {
      const word = String(src.word || '').trim();
      if (!word) return;
      const id = makeId_(word);
      const on = src.saved !== false;
      const ts = String(src.ts || nowIso);
      let pi = W.byId.get(id);
      if (pi == null) {
        if (!on) { skipped++; return; }
        const row = W.header.map(() => '');
        const set = (k, v) => { if (k in c) row[c[k]] = v; };
        set('id', id);
        set('word', word);
        set('meaning_zh', String(src.meaning_zh || ''));
        set('category', src.category === 'fin' ? 'fin' : '');
        set('first_seen', today);
        set('last_seen', today);
        set('freq', 0);
        set('context_en', String(src.context_en || ''));
        set('source', String(src.source || 'saved'));
        set('added_at', nowIso);
        set('active', true);
        W.rows.push(row);
        pi = W.rows.length - 1;
        W.byId.set(id, pi);
        added++;
      }
      const row = W.rows[pi];
      if (String(row[c.saved_at] || '') > ts) { skipped++; return; } // a newer star/unstar already won
      row[c.saved] = on;
      row[c.saved_at] = ts;
      if (!row[c.meaning_zh] && src.meaning_zh) row[c.meaning_zh] = String(src.meaning_zh);
      if (!row[c.context_en] && src.context_en) row[c.context_en] = String(src.context_en);
      const starOnly = String(row[c.source] || '') === 'saved' || String(row[c.source] || '').indexOf('saved:') === 0;
      if (starOnly && !P.byId.has(id)) row[c.active] = on;
      else if (on) row[c.active] = true;
      applied++;
    });

  if (W.rows.length) W.sh.getRange(2, 1, W.rows.length, W.header.length).setValues(W.rows);
  return { applied, added, skipped, saved: listSaved_() };
}

/** Appends any missing header columns (so a new Code.gs works without re-running setup()). */
function ensureCols_(name, cols) {
  const sh = sheet_(name);
  const width = sh.getLastColumn();
  const header = width ? sh.getRange(1, 1, 1, width).getValues()[0].map(String) : [];
  const missing = cols.filter(k => !header.includes(k));
  if (!missing.length) return;
  sh.getRange(1, header.length + 1, 1, missing.length).setValues([missing]);
  (CFG.TEXT_COLS[name] || []).filter(k => missing.includes(k)).forEach(k => {
    sh.getRange(1, header.length + 1 + missing.indexOf(k), sh.getMaxRows(), 1).setNumberFormat('@');
  });
}

/* ============================ AI example sentences ============================ */

/** Tech / engineering example sentences for one word, cached in Words.ai_examples. */
function aiExamples_(id, force, model) {
  if (!id) throw apiError_(400, 'id is required');
  model = cleanModel_(model);
  // Only this word's row is read and written (not the whole 2,000+ row sheet): saves 1–2 s per tap
  const R = wordRow_(id);
  if (!R) throw apiError_(404, 'unknown word id: ' + id);
  const w = wordObj_(R, R.row);
  if (w.ai_examples && w.ai_examples.length && !force) {
    return { id, cached: true, model: w.ai_model, examples: w.ai_examples };
  }

  const out = callAi_(w, model); // slow network call — done outside the lock

  return withLock_(() => {
    // Rows are only appended, but re-check in case someone edited the sheet while the AI was writing
    let r = R.r;
    if (String(R.sh.getRange(r, R.col.id + 1).getValue()) !== id) {
      const again = wordRow_(id);
      if (!again) throw apiError_(404, 'word removed while generating: ' + id);
      r = again.r;
    }
    R.sh.getRange(r, R.col.ai_examples + 1).setValue(JSON.stringify(out.examples));
    R.sh.getRange(r, R.col.ai_model + 1).setValue(out.model);
    R.sh.getRange(r, R.col.ai_updated_at + 1).setValue(nowIso_());
    return { id, cached: false, model: out.model, examples: out.examples };
  });
}

/** One Words row by id via TextFinder: { sh, header, col, r (sheet row), row (values) } or null. */
function wordRow_(id) {
  const sh = sheet_(CFG.WORDS);
  const lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 2) return null;
  const header = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  const col = {};
  header.forEach((h, i) => { if (h) col[h] = i; });
  if (!('id' in col)) return null;
  const hit = sh.getRange(2, col.id + 1, lastRow - 1, 1)
    .createTextFinder(id).matchCase(true).matchEntireCell(true).findNext();
  let r = hit ? hit.getRow() : 0;
  let row = r ? sh.getRange(r, 1, 1, lastCol).getValues()[0] : null;
  if (!row || String(row[col.id]) !== id) {
    // TextFinder matches displayed text; fall back to a full scan if formatting got in the way
    const T = table_(CFG.WORDS);
    const i = T.byId.get(id);
    if (i == null) return null;
    r = i + 2; row = T.rows[i];
  }
  return { sh, header, col, r, row };
}

/** Which AI writes the examples: Script Property AI_PROVIDER = gemini | claude | nvidia.
 *  Without it: NVIDIA (Nemotron 3.5 VL, the user's default since 2026-11-30) when NVIDIA_API_KEY is set,
 *  then Gemini, otherwise Claude. */
function aiProvider_() {
  const p = String(prop_('AI_PROVIDER') || '').trim().toLowerCase();
  if (p === 'gemini' || p === 'claude' || p === 'nvidia') return p;
  return prop_('NVIDIA_API_KEY') ? 'nvidia' : prop_('GEMINI_API_KEY') ? 'gemini' : 'claude';
}

function defaultModel_() {
  const p = aiProvider_();
  if (p === 'gemini') return prop_('GEMINI_MODEL') || CFG.GEMINI_DEFAULT;
  if (p === 'nvidia') return prop_('NVIDIA_MODEL') || CFG.NVIDIA_DEFAULT;
  return prop_('AI_MODEL') || 'claude-opus-5-5';
}

/** '' (use the default) or a model id like gemini-2.5-flash-lite / claude-haiku-5-5 /
 *  mistralai/mistral-large-4-1t-a52b (NVIDIA catalog ids are publisher/model). */
function cleanModel_(m) {
  m = String(m || '').trim().toLowerCase().replace(/^models\//, '');
  if (!m) return '';
  if (!/^(gemini|claude)-[a-z0-9][a-z0-9.\-]{0,60}$/.test(m) &&
      !/^[a-z0-9][a-z0-9_\-]{0,40}\/[a-z0-9][a-z0-9._\-]{0,80}$/.test(m)) throw apiError_(400, 'unknown model: ' + m);
  return m;
}

function callAi_(w, model) {
  if (model) {
    if (model.indexOf('/') > 0) return callNvidia_(w, model);
    return /^claude-/.test(model) ? callClaude_(w, model) : callGemini_(w, model);
  }
  const p = aiProvider_();
  return p === 'gemini' ? callGemini_(w) : p === 'nvidia' ? callNvidia_(w) : callClaude_(w);
}

/** Models the app can offer, cheapest first: the curated Gemini 2.5/3/4 catalog (each marked whether
 *  this key can see it via ListModels), plus Claude when ANTHROPIC_API_KEY is set. Cached 6 h. */
function aiModels_(refresh) {
  const cache = typeof CacheService !== 'undefined' ? CacheService.getScriptCache() : null;
  if (cache && !refresh) {
    const hit = cache.get('aiModels');
    if (hit) return JSON.parse(hit);
  }
  const out = {
    provider: aiProvider_(),
    default: defaultModel_(),
    priced: '2026-11-27',
    models: [],
  };
  const gkey = prop_('GEMINI_API_KEY');
  if (gkey) {
    let seen = null;   // null = could not list; then every catalog model is offered as-is
    try {
      const res = UrlFetchApp.fetch(CFG.GEMINI_URL + '?pageSize=1000', { headers: { 'x-goog-api-key': gkey }, muteHttpExceptions: true });
      if (res.getResponseCode() === 200) {
        seen = {};
        (JSON.parse(res.getContentText()).models || []).forEach(m => { seen[String(m.name || '').replace(/^models\//, '')] = 1; });
      }
    } catch (err) { /* listing is only a hint */ }
    CFG.AI_CATALOG.forEach(m => out.models.push(Object.assign({ provider: 'gemini', listed: seen ? !!seen[m.id] : null }, m)));
  }
  if (prop_('ANTHROPIC_API_KEY')) {
    [['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-opus-5-5', 'Claude Opus 5.5']]
      .forEach(([id, label]) => out.models.push({ id, label, provider: 'claude', listed: null }));
  }
  if (prop_('NVIDIA_API_KEY')) {
    CFG.NVIDIA_CATALOG.forEach(m => out.models.push(Object.assign({ provider: 'nvidia', free: true, listed: null }, m)));
  }
  if (cache) cache.put('aiModels', JSON.stringify(out), 6 * 3600);
  return out;
}

const AI_SYSTEM_ =
  'You write example sentences for a Taiwanese semiconductor-industry analyst who is learning English. ' +
  'Write exactly 2 natural, professional sentences (12-28 words each) that use the target word in the same ' +
  'sense as its Chinese meaning, each set in a different technology or engineering context ' +
  '(e.g. wafer fabrication, advanced packaging, chip design, data centers, equipment, supply chain). ' +
  'Do not copy the news context sentence. "zh" is a fluent Traditional Chinese (Taiwan) translation; ' +
  '"field" is a short Traditional Chinese label for the context, such as 晶圓製造 or 先進封裝.';

function aiUserText_(w) {
  return 'Target word: ' + w.word + '\n' +
    'Chinese meaning: ' + (w.meaning_zh || '(none)') + '\n' +
    'Seen in this news sentence: ' + (w.context_en || '(none)');
}

function parseExamples_(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) {
    // Models without strict JSON mode may wrap the object in ```json fences, prose or <think> blocks
    const t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a < 0 || b < a) throw apiError_(502, 'model did not return JSON');
    try { parsed = JSON.parse(t.slice(a, b + 1)); } catch (err2) { throw apiError_(502, 'model did not return JSON'); }
  }
  const ex = (parsed.examples || []).filter(e => e && e.en);
  if (!ex.length) throw apiError_(502, 'model returned no examples');
  return ex.map(e => ({ en: String(e.en), zh: String(e.zh || ''), field: String(e.field || '') }));
}

/* ---- Gemini (Google AI Studio key) ---- */
function callGemini_(w, pick) {
  const key = prop_('GEMINI_API_KEY');
  if (!key) throw apiError_(501, 'AI not configured: set GEMINI_API_KEY in Script Properties');
  const model = pick || prop_('GEMINI_MODEL') || CFG.GEMINI_DEFAULT;
  const payload = {
    systemInstruction: { parts: [{ text: AI_SYSTEM_ }] },
    contents: [{ role: 'user', parts: [{ text: aiUserText_(w) }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      // OpenAPI-style schema (Gemini does not accept additionalProperties)
      responseSchema: {
        type: 'OBJECT',
        required: ['examples'],
        properties: {
          examples: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              required: ['en', 'zh', 'field'],
              properties: { en: { type: 'STRING' }, zh: { type: 'STRING' }, field: { type: 'STRING' } },
            },
          },
        },
      },
      maxOutputTokens: 4000,
    },
  };
  // Gemini 3+ takes a thinking level; 2.x models (e.g. 2.5 Flash-Lite) run without one
  if (!/^gemini-[12]\./.test(model)) payload.generationConfig.thinkingConfig = { thinkingLevel: prop_('GEMINI_THINKING') || 'low' };
  const url = CFG.GEMINI_URL + encodeURIComponent(model) + ':generateContent';
  const send = p => UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': key },   // key in a header, not in the URL (keeps it out of logs)
    payload: JSON.stringify(p),
    muteHttpExceptions: true,
  });
  let res = send(payload);
  // A model that does not know thinkingLevel: retry once without it
  if (res.getResponseCode() === 400 && payload.generationConfig.thinkingConfig && /thinking/i.test(res.getContentText())) {
    delete payload.generationConfig.thinkingConfig;
    res = send(payload);
  }
  const code = res.getResponseCode();
  let body;
  try { body = JSON.parse(res.getContentText()); } catch (err) { body = {}; }
  if (code !== 200) {
    const msg = (body.error && body.error.message) || res.getContentText().slice(0, 300);
    if (code === 400 && /API key/i.test(msg)) throw apiError_(502, 'Gemini API key 無效：請到 Google AI Studio 重新複製金鑰');
    const cat = CFG.AI_CATALOG.find(m => m.id === model);
    if (cat && !cat.free && (code === 429 || code === 403 || (code === 400 && /free|billing|tier/i.test(msg)))) {
      throw apiError_(402, cat.label + ' 沒有免費額度，要在 Google AI Studio 開啟付費（Billing）才能用；或到「設定」換一個標「免費」的模型');
    }
    if (code === 429) throw apiError_(429, 'Gemini 免費額度暫時用完，稍後再試（或到「設定」換一個模型）');
    if (code === 404) throw apiError_(404, '這把金鑰不能使用 ' + model + '（模型不存在或已不開放給新使用者），請到「設定」換一個模型');
    throw apiError_(502, 'Gemini API ' + code + ': ' + msg);
  }
  if (body.promptFeedback && body.promptFeedback.blockReason) {
    throw apiError_(422, 'model declined to generate examples for this word');
  }
  const cand = (body.candidates || [])[0] || {};
  if (cand.finishReason === 'SAFETY' || cand.finishReason === 'RECITATION') {
    throw apiError_(422, 'model declined to generate examples for this word');
  }
  if (cand.finishReason === 'MAX_TOKENS') throw apiError_(502, 'model output was cut off (max tokens)');
  const text = ((cand.content && cand.content.parts) || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
  return { model: body.modelVersion || model, examples: parseExamples_(text) };
}

/* ---- NVIDIA API catalog (build.nvidia.com, OpenAI-compatible chat completions) ---- */
function callNvidia_(w, pick) {
  const key = prop_('NVIDIA_API_KEY');
  if (!key) throw apiError_(501, 'AI not configured: set NVIDIA_API_KEY in Script Properties');
  const model = pick || prop_('NVIDIA_MODEL') || CFG.NVIDIA_DEFAULT;
  const schema = {
    type: 'object',
    required: ['examples'],
    properties: {
      examples: {
        type: 'array',
        items: {
          type: 'object',
          required: ['en', 'zh', 'field'],
          properties: { en: { type: 'string' }, zh: { type: 'string' }, field: { type: 'string' } },
        },
      },
    },
  };
  const payload = {
    model,
    messages: [
      { role: 'system', content: AI_SYSTEM_ +
        ' Reply with JSON only, in this shape: {"examples":[{"en":"...","zh":"...","field":"..."}]}' },
      { role: 'user', content: aiUserText_(w) },
    ],
    max_tokens: 4000,
    temperature: 0.6,
    top_p: 0.95,
    stream: false,
    response_format: { type: 'json_schema', json_schema: { name: 'examples', schema } },
  };
  // Nemotron reasons by default; switch it off so a card answers in seconds, not a minute
  if (/nemotron/.test(model)) payload.chat_template_kwargs = { enable_thinking: false };
  // Mistral Large 4 always reasons ("none" / "minimal" and enable_thinking=false are rejected or ignored,
  // probed 2026-11-30); "low" is the lightest level. With the full json_schema it once ran 200 s and
  // hit max_tokens, so it gets plain JSON mode instead (about 1.5–2 min per word on the free endpoint).
  if (/mistral/.test(model)) {
    payload.reasoning_effort = prop_('NVIDIA_REASONING') || 'low';
    payload.response_format = { type: 'json_object' };
  }
  const send = p => UrlFetchApp.fetch(CFG.NVIDIA_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
    payload: JSON.stringify(p),
    muteHttpExceptions: true,
  });
  let res = send(payload);
  // The endpoint answers a bare "Invalid request" for an unsupported reasoning_effort value
  // (e.g. a bad NVIDIA_REASONING property): retry once without it
  const bad = r => (r.getResponseCode() === 400 || r.getResponseCode() === 422);
  if (bad(res) && payload.reasoning_effort) {
    delete payload.reasoning_effort;
    res = send(payload);
  }
  // A model or endpoint without structured output: retry once and rely on the prompt + lenient parsing
  if (bad(res) && /response_format|json_schema|guided/i.test(res.getContentText())) {
    delete payload.response_format;
    res = send(payload);
  }
  const code = res.getResponseCode();
  let body;
  try { body = JSON.parse(res.getContentText()); } catch (err) { body = {}; }
  if (code !== 200) {
    const e = body.error;
    const msg = (e && (e.message || e)) || body.detail || body.title || res.getContentText().slice(0, 300);
    if (code === 401 || code === 403) throw apiError_(502, 'NVIDIA API key 無效或沒有權限：請到 build.nvidia.com 重新產生金鑰（nvapi- 開頭）');
    if (code === 429) throw apiError_(429, 'NVIDIA 免費端點每分鐘限 40 次，稍後再試');
    if (code === 404) throw apiError_(404, '這把金鑰不能使用 ' + model + '（模型不存在或已下架），請到「設定」換一個模型');
    throw apiError_(502, 'NVIDIA API ' + code + ': ' + String(typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 300));
  }
  const choice = (body.choices || [])[0] || {};
  if (choice.finish_reason === 'content_filter') throw apiError_(422, 'model declined to generate examples for this word');
  const msg = choice.message || {};
  const text = msg.content || '';
  if (choice.finish_reason === 'length') {
    try { return { model: model, examples: parseExamples_(text) }; } catch (err) { /* really cut off */ }
    const u = body.usage || {};
    throw apiError_(502, 'model output was cut off (max tokens): ' + (u.completion_tokens || '?') + ' tokens, ' +
      'reasoning ' + String(msg.reasoning_content || msg.reasoning || '').length + ' chars, ' +
      'content starts ' + JSON.stringify(text.slice(0, 80)));
  }
  return { model: model, examples: parseExamples_(text) };
}

/* ---- Ask-the-AI chat (stateless: the conversation lives only in the app) ---- */
const CHAT_SYSTEM_ =
  'You are a friendly English tutor for a Taiwanese semiconductor-industry analyst who is learning English vocabulary from industry news. ' +
  'Answer questions about the word below: nuances of meaning, part of speech, pronunciation tips, collocations, synonyms and how they differ, ' +
  'word origin and memory tricks, and how it is used in semiconductor, tech or finance news. ' +
  'Reply in Traditional Chinese (Taiwan usage, e.g. 微影 not 光刻, 晶片 not 芯片) and keep English words and example sentences in English. ' +
  'Be concise: about 80-200 Chinese characters unless the learner asks for more. ' +
  'Formatting: plain text with short lines; you may use **bold** and "- " bullet lines; no tables, no headings.';

function chat_(b) {
  const model = cleanModel_(b.model) || defaultModel_();
  const w = b.word || {};
  const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-20)
    .map(m => ({ role: m && m.role === 'assistant' ? 'assistant' : 'user', content: String((m && m.content) || '').slice(0, 4000).trim() }))
    .filter(m => m.content);
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') throw apiError_(400, 'messages must end with a user message');
  const system = CHAT_SYSTEM_ + '\n\nThe word: ' + String(w.word || '').slice(0, 120) +
    '\nChinese meaning: ' + String(w.meaning_zh || '(none)').slice(0, 300) +
    '\nSeen in this news sentence: ' + String(w.context_en || '(none)').slice(0, 1200);
  let reply;
  if (model.indexOf('/') > 0) reply = chatNvidia_(system, msgs, model);
  else if (/^claude-/.test(model)) reply = chatClaude_(system, msgs, model);
  else reply = chatGemini_(system, msgs, model);
  reply = String(reply || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!reply) throw apiError_(502, 'model returned an empty answer');
  return { model, reply };
}

/* ============================== ElevenLabs TTS ============================== */

function elevenKey_() {
  const key = prop_('ELEVENLABS_API_KEY');
  if (!key) throw apiError_(503, 'ELEVENLABS_API_KEY not set');
  return key;
}

/** ElevenLabs error body → a short message; quota / auth problems get their own codes. */
function elevenError_(code, text) {
  let d = {};
  try { d = JSON.parse(text).detail || {}; } catch (err) { /* not JSON */ }
  if (typeof d === 'string') d = { message: d };
  const status = String(d.status || d.code || '');
  const msg = String(d.message || (Array.isArray(d) && d[0] && d[0].msg) || text || '').slice(0, 300);
  if (/quota|credits?/i.test(status + ' ' + msg)) return apiError_(402, 'ElevenLabs 本月額度用完了：' + msg);
  if (code === 401 || code === 403) return apiError_(502, 'ElevenLabs 金鑰無效或沒有權限（' + (status || code) + '）：' + msg);
  if (code === 429) return apiError_(429, 'ElevenLabs 請求太頻繁，稍後再試');
  return apiError_(502, 'ElevenLabs ' + code + (status ? ' ' + status : '') + '：' + msg);
}

/** ElevenLabs premade + own voices; default = first American premade voice. */
function elevenVoices_() {
  const res = UrlFetchApp.fetch(CFG.ELEVEN_URL + 'v2/voices?page_size=100&sort=name&sort_direction=asc', {
    headers: { 'xi-api-key': elevenKey_() }, muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw elevenError_(res.getResponseCode(), res.getContentText());
  const voices = (JSON.parse(res.getContentText()).voices || []).map(v => ({
    id: v.voice_id, name: v.name, category: v.category || '',
    accent: String((v.labels || {}).accent || ''), gender: String((v.labels || {}).gender || ''),
  })).filter(v => v.id && v.name);
  const us = voices.find(v => v.category === 'premade' && /americ/i.test(v.accent));
  return {
    models: CFG.ELEVEN_MODELS,
    defaultModel: CFG.ELEVEN_MODELS[0].id,
    defaultVoice: prop_('ELEVENLABS_VOICE_ID') || (us || voices[0] || {}).id || '',
    voices,
  };
}

/** POST ttsVoices → ElevenLabs fields (models/defaultModel/defaultVoice/voices, empty when no key)
 *  plus `gemini` (Gemini TTS model + 30 prebuilt voices) when GEMINI_API_KEY is set
 *  and `nvidia` (Magpie TTS + its English voices) when NVIDIA_API_KEY is set. Cached 6 h. */
function ttsVoices_(refresh) {
  const cache = typeof CacheService !== 'undefined' ? CacheService.getScriptCache() : null;
  if (cache && !refresh) {
    const hit = cache.get('ttsVoices');
    if (hit) return JSON.parse(hit);
  }
  const hasEleven = !!prop_('ELEVENLABS_API_KEY');
  const hasGemini = !!prop_('GEMINI_API_KEY');
  const hasMagpie = !!prop_('NVIDIA_API_KEY');
  if (!hasEleven && !hasGemini && !hasMagpie) throw apiError_(503, 'no TTS key set (ELEVENLABS_API_KEY / GEMINI_API_KEY / NVIDIA_API_KEY)');
  let out = { models: CFG.ELEVEN_MODELS, defaultModel: CFG.ELEVEN_MODELS[0].id, defaultVoice: '', voices: [] };
  if (hasEleven) {
    try { out = elevenVoices_(); } catch (err) { if (!hasGemini && !hasMagpie) throw err; out.elevenError = err.message; }
  }
  if (hasMagpie) {
    try { out.nvidia = magpieVoices_(); } catch (err) {
      out.nvidia = { models: CFG.MAGPIE_MODELS, defaultModel: CFG.MAGPIE_MODELS[0].id, defaultVoice: CFG.MAGPIE_DEFAULT_VOICE,
        voices: [], error: err.message };
    }
  } else out.nvidia = null;
  out.gemini = hasGemini ? {
    models: CFG.GEMINI_TTS_MODELS,
    defaultModel: CFG.GEMINI_TTS_MODELS[0].id,
    defaultVoice: CFG.GEMINI_TTS_DEFAULT_VOICE,
    voices: CFG.GEMINI_TTS_VOICES.map(v => ({ id: v[0], name: v[0], trait: v[1] })),
  } : null;
  if (cache) cache.put('ttsVoices', JSON.stringify(out), 6 * 3600);
  return out;
}

/** POST tts {text, model?, voice?} → {model, voice, mime, audio: base64}. model gemini-*-tts → Gemini,
 *  magpie-* → NVIDIA Magpie, anything else → ElevenLabs. Same text+model+voice is served from CacheService for 6 h when small
 *  enough (the app also keeps its own permanent copy), so credits are spent once. */
function tts_(b) {
  const text = String(b.text || '').replace(/\s+/g, ' ').trim();
  if (!text) throw apiError_(400, 'text required');
  if (text.length > CFG.TTS_MAX_CHARS) throw apiError_(400, 'text too long (max ' + CFG.TTS_MAX_CHARS + ' chars)');
  const gemini = /^gemini-/.test(String(b.model || ''));
  const magpie = /^magpie-/.test(String(b.model || ''));
  let model, voice;
  if (magpie) {
    magpieKey_();
    model = CFG.MAGPIE_MODELS.some(m => m.id === b.model) ? b.model : CFG.MAGPIE_MODELS[0].id;
    voice = /^Magpie[\w.-]{1,80}$/.test(String(b.voice || '')) ? String(b.voice) : CFG.MAGPIE_DEFAULT_VOICE;
  } else if (gemini) {
    if (!prop_('GEMINI_API_KEY')) throw apiError_(503, 'GEMINI_API_KEY not set');
    model = CFG.GEMINI_TTS_MODELS.some(m => m.id === b.model) ? b.model : CFG.GEMINI_TTS_MODELS[0].id;
    voice = CFG.GEMINI_TTS_VOICES.some(v => v[0] === b.voice) ? b.voice : CFG.GEMINI_TTS_DEFAULT_VOICE;
  } else {
    elevenKey_();
    model = CFG.ELEVEN_MODELS.some(m => m.id === b.model) ? b.model : CFG.ELEVEN_MODELS[0].id;
    voice = /^[A-Za-z0-9]{8,40}$/.test(String(b.voice || '')) ? String(b.voice) : '';
    if (!voice) voice = ttsVoices_(false).defaultVoice;
    if (!voice) throw apiError_(502, 'no ElevenLabs voice available');
  }

  const cache = typeof CacheService !== 'undefined' ? CacheService.getScriptCache() : null;
  const ck = 'tts:' + Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, model + '|' + voice + '|' + text)
    .map(x => ((x + 256) % 256).toString(16).padStart(2, '0')).join('');
  const mimeOf = model => (/^(gemini|magpie)-/.test(model) ? 'audio/wav' : 'audio/mpeg');
  if (cache) {
    const hit = cache.get(ck);
    if (hit) return { model, voice, mime: mimeOf(model), audio: hit, cached: true };
  }
  const out = magpie ? magpieTts_(text, voice) : gemini ? geminiTts_(text, model, voice) : elevenTts_(text, model, voice);
  if (cache && out.audio.length < 95000) { try { cache.put(ck, out.audio, 6 * 3600); } catch (err) { /* too big for cache */ } }
  return { model, voice, mime: mimeOf(model), audio: out.audio, cached: false, via: out.via, retry: out.retry };
}

/** Gemini TTS through the Interactions API (docs 2026-11-30); falls back to generateContent with
 *  responseModalities AUDIO. Raw PCM (audio/l16) is wrapped into a WAV so browsers can play it. */
function geminiTts_(text, model, voice) {
  const key = prop_('GEMINI_API_KEY');
  const headers = { 'x-goog-api-key': key };
  const full = {
    model,
    input: [{ type: 'user_input', content: [{ type: 'text', text,
      annotations: [{ type: 'speech_metadata', style: CFG.GEMINI_TTS_STYLE }] }] }],
    response_format: { type: 'audio', mime_type: 'audio/wav' },   // sample_rate → 400 (probed 2026-11-30); output is 24 kHz 16-bit WAV
    generation_config: { speech_config: [{ voice }] },
  };
  let via = 'interactions';
  let retry = '';
  let r = postJson_(CFG.GEMINI_INTERACTIONS_URL, headers, full);
  if (r.code === 400) {   // unknown optional field → retry with the bare documented shape
    via = 'interactions-min'; retry = String((r.body.error && r.body.error.message) || r.text).slice(0, 300);
    r = postJson_(CFG.GEMINI_INTERACTIONS_URL, headers, {
      model, input: [{ type: 'user_input', content: [{ type: 'text', text }] }],
      response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice }] },
    });
  }
  if (r.code === 400 || r.code === 404) {
    via = 'generateContent';
    r = postJson_(CFG.GEMINI_URL + model + ':generateContent', headers, {
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
    });
  }
  if (r.code !== 200) {
    const msg = String((r.body.error && r.body.error.message) || r.text || '').slice(0, 300);
    if (r.code === 429) throw apiError_(429, 'Gemini TTS 已達免費額度上限，稍後再試：' + msg);
    if (r.code === 401 || r.code === 403) throw apiError_(502, 'Gemini 金鑰無效或沒有權限：' + msg);
    throw apiError_(502, 'Gemini TTS ' + r.code + '：' + msg);
  }
  const found = findAudio_(r.body);
  if (!found) throw apiError_(502, 'Gemini TTS 沒有回傳音訊：' + String(r.text).slice(0, 200));
  let audio = found.data;
  if (!/^UklGR/.test(audio)) {   // not already a RIFF/WAV → raw 16-bit PCM
    const m = /rate=(\d+)/i.exec(found.mime || '');
    audio = pcmToWav_(audio, m ? +m[1] : 24000);
  }
  return { audio, via, retry };
}

/** Depth-first search for the first base64 audio payload in a Gemini response. */
function findAudio_(o) {
  if (!o || typeof o !== 'object') return null;
  const inl = o.inlineData || o.inline_data;
  if (inl && inl.data) return { data: inl.data, mime: inl.mimeType || inl.mime_type || '' };
  if (typeof o.data === 'string' && o.data.length > 100 && (o.type === 'audio' || /audio/i.test(o.mime_type || o.mimeType || '')))
    return { data: o.data, mime: o.mime_type || o.mimeType || '' };
  const kids = Array.isArray(o) ? o : Object.keys(o).map(k => o[k]);
  for (let i = 0; i < kids.length; i++) {
    const hit = findAudio_(kids[i]);
    if (hit) return hit;
  }
  return null;
}

function pcmToWav_(b64, rate) {
  const pcm = Utilities.base64Decode(b64);
  const n = pcm.length;
  const h = [];
  const str = s => { for (let i = 0; i < s.length; i++) h.push(s.charCodeAt(i)); };
  const u32 = v => h.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255);
  const u16 = v => h.push(v & 255, (v >> 8) & 255);
  str('RIFF'); u32(36 + n); str('WAVEfmt '); u32(16); u16(1); u16(1); u32(rate); u32(rate * 2); u16(2); u16(16);
  str('data'); u32(n);
  return Utilities.base64Encode(h.map(x => (x > 127 ? x - 256 : x)).concat(Array.from(pcm)));
}

/* =========================== NVIDIA Magpie TTS =========================== */

function magpieKey_() {
  const key = prop_('NVIDIA_API_KEY');
  if (!key) throw apiError_(503, 'NVIDIA_API_KEY not set');
  return key;
}

function magpieError_(code, text) {
  const msg = String(text || '').slice(0, 300);
  if (code === 429) return apiError_(429, 'Magpie TTS 請求太頻繁或已達免費額度，稍後再試');
  if (code === 401 || code === 403) return apiError_(502, 'NVIDIA 金鑰無效或沒有權限使用 Magpie TTS（' + code + '）：' + msg);
  return apiError_(502, 'Magpie TTS ' + code + '：' + msg);
}

function magpieFetch_(path, opt) {
  return UrlFetchApp.fetch(CFG.MAGPIE_URL + path, Object.assign({
    headers: { Authorization: 'Bearer ' + magpieKey_() }, muteHttpExceptions: true,
  }, opt || {}));
}

/** English (EN-US) voices from list_voices. IDs look like Magpie-Multilingual.EN-US.Aria[.Emotion];
 *  the response shape is not documented, so the IDs are pulled out of the raw text. */
function magpieVoices_() {
  const res = magpieFetch_('list_voices');
  if (res.getResponseCode() !== 200) throw magpieError_(res.getResponseCode(), res.getContentText());
  const ids = [];
  const re = /Magpie-Multilingual\.EN-US\.[A-Za-z0-9_.-]*[A-Za-z0-9_]/g;
  const text = res.getContentText();
  let m;
  while ((m = re.exec(text))) if (ids.indexOf(m[0]) < 0) ids.push(m[0]);
  const voices = ids.map(id => {
    const parts = id.split('.EN-US.')[1].split('.');
    return { id, name: parts[0], emotion: parts.slice(1).join('.') };
  });
  return {
    models: CFG.MAGPIE_MODELS,
    defaultModel: CFG.MAGPIE_MODELS[0].id,
    defaultVoice: ids.indexOf(CFG.MAGPIE_DEFAULT_VOICE) >= 0 ? CFG.MAGPIE_DEFAULT_VOICE : (ids[0] || CFG.MAGPIE_DEFAULT_VOICE),
    voices,
  };
}

/** synthesize: multipart form (UrlFetchApp sends an object payload as multipart/form-data) → WAV bytes.
 *  Raw PCM (no RIFF header) is wrapped into a WAV. */
function magpieTts_(text, voice) {
  const res = magpieFetch_('synthesize', {
    method: 'post',
    payload: { text, language: 'en-US', voice, encoding: 'LINEAR_PCM', sample_rate_hz: String(CFG.MAGPIE_RATE) },
  });
  if (res.getResponseCode() !== 200) throw magpieError_(res.getResponseCode(), res.getContentText());
  let audio = Utilities.base64Encode(res.getBlob().getBytes());
  if (audio.length < 100) throw apiError_(502, 'Magpie TTS 沒有回傳音訊');
  if (!/^UklGR/.test(audio)) audio = pcmToWav_(audio, CFG.MAGPIE_RATE);
  return { audio, via: 'magpie' };
}

/** POST magpieProbe {text?, voice?} → raw list_voices text and synthesize status / type / size (debugging). */
function magpieProbe_(b) {
  const out = {};
  let res = magpieFetch_('list_voices');
  out.list = { code: res.getResponseCode(), text: res.getContentText().slice(0, 4000) };
  res = magpieFetch_('synthesize', {
    method: 'post',
    payload: { text: String(b.text || 'Fab utilization climbed to ninety percent.'), language: 'en-US',
      voice: String(b.voice || CFG.MAGPIE_DEFAULT_VOICE), encoding: 'LINEAR_PCM', sample_rate_hz: String(CFG.MAGPIE_RATE) },
  });
  const bytes = res.getBlob().getBytes();
  const hdr = res.getHeaders();
  out.synth = { code: res.getResponseCode(), type: hdr['Content-Type'] || hdr['content-type'] || '', bytes: bytes.length,
    head: String.fromCharCode.apply(null, bytes.slice(0, 4).map(x => (x + 256) % 256)),
    text: res.getResponseCode() === 200 ? '' : res.getContentText().slice(0, 500) };
  return out;
}

function elevenTts_(text, model, voice) {
  const key = elevenKey_();
  const q = '?output_format=' + CFG.ELEVEN_FORMAT;
  const send = (path, payload) => UrlFetchApp.fetch(CFG.ELEVEN_URL + path + q, {
    method: 'post', contentType: 'application/json', headers: { 'xi-api-key': key, accept: 'audio/mpeg' },
    payload: JSON.stringify(payload), muteHttpExceptions: true,
  });
  let via = 'tts';
  let res = send('v1/text-to-speech/' + voice, { text, model_id: model, language_code: 'en' });
  // The models page lists v4 under the Text to Dialogue API; fall back to it if plain TTS rejects the model.
  if ((res.getResponseCode() === 400 || res.getResponseCode() === 422) && /model/i.test(res.getContentText())) {
    via = 'dialogue';
    res = send('v1/text-to-dialogue', { inputs: [{ text, voice_id: voice }], model_id: model, language_code: 'en' });
  }
  if (res.getResponseCode() !== 200) throw elevenError_(res.getResponseCode(), res.getContentText());
  return { audio: Utilities.base64Encode(res.getBlob().getBytes()), via };
}

function postJson_(url, headers, payload) {
  const res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', headers,
    payload: JSON.stringify(payload), muteHttpExceptions: true,
  });
  let body;
  try { body = JSON.parse(res.getContentText()); } catch (err) { body = {}; }
  return { code: res.getResponseCode(), body, text: res.getContentText() };
}

function chatGemini_(system, msgs, model) {
  const key = prop_('GEMINI_API_KEY');
  if (!key) throw apiError_(501, 'AI not configured: set GEMINI_API_KEY in Script Properties');
  const payload = {
    systemInstruction: { parts: [{ text: system }] },
    contents: msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: { maxOutputTokens: 3000 },
  };
  if (!/^gemini-[12]\./.test(model)) payload.generationConfig.thinkingConfig = { thinkingLevel: prop_('GEMINI_THINKING') || 'low' };
  const url = CFG.GEMINI_URL + encodeURIComponent(model) + ':generateContent';
  let r = postJson_(url, { 'x-goog-api-key': key }, payload);
  if (r.code === 400 && payload.generationConfig.thinkingConfig && /thinking/i.test(r.text)) {
    delete payload.generationConfig.thinkingConfig;
    r = postJson_(url, { 'x-goog-api-key': key }, payload);
  }
  if (r.code !== 200) {
    const msg = (r.body.error && r.body.error.message) || r.text.slice(0, 300);
    if (r.code === 429) throw apiError_(429, 'Gemini 免費額度暫時用完，稍後再試（或換一個模型）');
    if (r.code === 404) throw apiError_(404, '這把金鑰不能使用 ' + model + '，請換一個模型');
    throw apiError_(502, 'Gemini API ' + r.code + ': ' + msg);
  }
  const cand = (r.body.candidates || [])[0] || {};
  if (cand.finishReason === 'SAFETY') throw apiError_(422, 'model declined to answer');
  return ((cand.content && cand.content.parts) || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
}

function chatNvidia_(system, msgs, model) {
  const key = prop_('NVIDIA_API_KEY');
  if (!key) throw apiError_(501, 'AI not configured: set NVIDIA_API_KEY in Script Properties');
  const payload = { model, messages: [{ role: 'system', content: system }].concat(msgs), max_tokens: 4000, temperature: 0.6, stream: false };
  if (/nemotron/.test(model)) payload.chat_template_kwargs = { enable_thinking: false };
  if (/mistral/.test(model)) payload.reasoning_effort = prop_('NVIDIA_REASONING') || 'low';
  const headers = { Authorization: 'Bearer ' + key, Accept: 'application/json' };
  let r = postJson_(CFG.NVIDIA_URL, headers, payload);
  if ((r.code === 400 || r.code === 422) && payload.reasoning_effort) {
    delete payload.reasoning_effort;
    r = postJson_(CFG.NVIDIA_URL, headers, payload);
  }
  if (r.code !== 200) {
    if (r.code === 401 || r.code === 403) throw apiError_(502, 'NVIDIA API key 無效或沒有權限：請到 build.nvidia.com 重新產生金鑰');
    if (r.code === 429) throw apiError_(429, 'NVIDIA 免費端點每分鐘限 40 次，稍後再試');
    if (r.code === 404) throw apiError_(404, '這把金鑰不能使用 ' + model + '，請換一個模型');
    throw apiError_(502, 'NVIDIA API ' + r.code + ': ' + r.text.slice(0, 300));
  }
  const choice = (r.body.choices || [])[0] || {};
  if (choice.finish_reason === 'length' && !(choice.message && choice.message.content)) {
    throw apiError_(502, 'model ran out of tokens while thinking; try again or pick another model');
  }
  return (choice.message && choice.message.content) || '';
}

function chatClaude_(system, msgs, model) {
  const key = prop_('ANTHROPIC_API_KEY');
  if (!key) throw apiError_(501, 'AI not configured: set ANTHROPIC_API_KEY in Script Properties');
  const r = postJson_(CFG.ANTHROPIC_URL, { 'x-api-key': key, 'anthropic-version': CFG.ANTHROPIC_VERSION },
    { model, max_tokens: 3000, output_config: { effort: prop_('AI_EFFORT') || 'low' }, system, messages: msgs });
  if (r.code !== 200) throw apiError_(502, 'Claude API ' + r.code + ': ' + ((r.body.error && r.body.error.message) || r.text.slice(0, 300)));
  if (r.body.stop_reason === 'refusal') throw apiError_(422, 'model declined to answer');
  return (r.body.content || []).filter(x => x.type === 'text').map(x => x.text).join('');
}

/** Diagnostics (token-protected): sends small request variants to one NVIDIA model and reports
 *  status, time and the start of each reply, to find which parameter a model rejects. */
function nvidiaProbe_(b) {
  const key = prop_('NVIDIA_API_KEY');
  if (!key) throw apiError_(501, 'set NVIDIA_API_KEY first');
  const model = cleanModel_(b.model) || CFG.NVIDIA_DEFAULT;
  const base = () => ({ model, messages: [{ role: 'user', content: 'Reply with the JSON {"ok":true} only.' }], max_tokens: 200, stream: false });
  const variants = {
    minimal: {},
    system: { messages: [{ role: 'system', content: 'You answer in JSON.' }, { role: 'user', content: 'Reply with the JSON {"ok":true} only.' }] },
    sampling: { temperature: 0.6, top_p: 0.95 },
    json_object: { response_format: { type: 'json_object' } },
    json_schema: { response_format: { type: 'json_schema', json_schema: { name: 'r', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } },
    effort_none: { reasoning_effort: 'none' },
    effort_low: { reasoning_effort: 'low' },
    effort_high: { reasoning_effort: 'high' },
  };
  // Ad-hoc combinations: { extra: { name: {params…} } }; "examples" is the real aiExamples payload body
  const real = { messages: [{ role: 'system', content: AI_SYSTEM_ + ' Reply with JSON only, in this shape: {"examples":[{"en":"...","zh":"...","field":"..."}]}' },
    { role: 'user', content: 'Target word: allocated\nChinese meaning: 分配\nSeen in this news sentence: (none)' }], max_tokens: 4000 };
  Object.keys(b.extra || {}).forEach(n => { variants[n] = Object.assign({}, b.extra[n].real ? real : {}, b.extra[n]); delete variants[n].real; });
  const pick = Array.isArray(b.variants) && b.variants.length ? b.variants : Object.keys(variants);
  const out = {};
  pick.forEach(name => {
    if (!variants[name]) return;
    const t0 = Date.now();
    const res = UrlFetchApp.fetch(CFG.NVIDIA_URL, {
      method: 'post', contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      payload: JSON.stringify(Object.assign(base(), variants[name])), muteHttpExceptions: true,
    });
    let txt = res.getContentText(), j = null;
    try { j = JSON.parse(txt); } catch (err) { /* keep raw */ }
    const c = j && j.choices && j.choices[0];
    out[name] = {
      code: res.getResponseCode(), ms: Date.now() - t0,
      finish: c ? c.finish_reason : undefined,
      tokens: j && j.usage ? j.usage.completion_tokens : undefined,
      content: c && c.message ? String(c.message.content || '').slice(0, 120) : undefined,
      reasoning: c && c.message ? String(c.message.reasoning_content || c.message.reasoning || '').length : undefined,
      error: c ? undefined : txt.slice(0, 300),
    };
  });
  return { model, probe: out };
}

/* ---- Claude ---- */
function callClaude_(w, pick) {
  const key = prop_('ANTHROPIC_API_KEY');
  if (!key) throw apiError_(501, 'AI not configured: set GEMINI_API_KEY (or ANTHROPIC_API_KEY) in Script Properties');
  const model = pick || prop_('AI_MODEL') || 'claude-opus-5-5';

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['examples'],
    properties: {
      examples: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['en', 'zh', 'field'],
          properties: {
            en: { type: 'string' },
            zh: { type: 'string' },
            field: { type: 'string' },
          },
        },
      },
    },
  };

  const payload = {
    model,
    max_tokens: 8000,
    output_config: { effort: prop_('AI_EFFORT') || 'low', format: { type: 'json_schema', schema } },
    system: AI_SYSTEM_,
    messages: [{ role: 'user', content: aiUserText_(w) }],
  };
  const headers = { 'x-api-key': key, 'anthropic-version': CFG.ANTHROPIC_VERSION };
  // Server-side refusal fallback (not offered on Haiku)
  if (!/haiku/.test(model)) {
    payload.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }

  const res = UrlFetchApp.fetch(CFG.ANTHROPIC_URL, {
    method: 'post',
    contentType: 'application/json',
    headers,
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  let body;
  try { body = JSON.parse(res.getContentText()); } catch (err) { body = {}; }
  if (code !== 200) {
    throw apiError_(502, 'Claude API ' + code + ': ' + ((body.error && body.error.message) || res.getContentText().slice(0, 300)));
  }
  if (body.stop_reason === 'refusal') throw apiError_(422, 'model declined to generate examples for this word');
  if (body.stop_reason === 'max_tokens') throw apiError_(502, 'model output was cut off (max_tokens)');

  const text = (body.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  return { model: body.model || model, examples: parseExamples_(text) };
}

/* ============================ One-time setup / tests ============================ */

/** Run once from the editor: creates the three sheets, headers, text formats and an API token. */
function setup() {
  const ss = ss_();
  [[CFG.WORDS, CFG.WORD_COLS], [CFG.PROGRESS, CFG.PROGRESS_COLS], [CFG.LOG, CFG.LOG_COLS]].forEach(([name, cols]) => {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    const existing = sh.getLastColumn() ? sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String) : [];
    const missing = cols.filter(c => !existing.includes(c));
    if (!existing.filter(String).length) {
      sh.getRange(1, 1, 1, cols.length).setValues([cols]);
    } else if (missing.length) {
      sh.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
    }
    const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    (CFG.TEXT_COLS[name] || []).forEach(c => {
      const i = header.indexOf(c);
      if (i >= 0) sh.getRange(1, i + 1, sh.getMaxRows(), 1).setNumberFormat('@');
    });
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, header.length).setFontWeight('bold').setBackground('#e8eaf6');
  });
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('API_TOKEN')) props.setProperty('API_TOKEN', Utilities.getUuid().replace(/-/g, ''));
  Logger.log('Setup done. API_TOKEN = ' + props.getProperty('API_TOKEN'));
}

/** Editor smoke test for the scheduler. */
function testSchedule() {
  let s = { interval: 0, ease: CFG.DEFAULT_EASE, reps: 0, lapses: 0 };
  [2, 2, 2, 0, 2, 3].forEach(g => {
    s = nextSchedule_(s, g, '2026-11-27');
    Logger.log('grade ' + g + ' -> ' + JSON.stringify(s));
  });
}

/** Editor smoke test for the AI call (uses the first word in the sheet; does not write). */
function testAi() {
  const W = table_(CFG.WORDS);
  if (!W.rows.length) throw new Error('Words sheet is empty');
  Logger.log('provider: ' + aiProvider_());
  Logger.log(JSON.stringify(callAi_(wordObj_(W, W.rows[0])), null, 2));
}

/* ================================== Helpers ================================== */

function respond_(fn) {
  let out;
  try {
    out = Object.assign({ ok: true }, fn());
  } catch (err) {
    out = { ok: false, code: err.code || 500, error: String((err && err.message) || err) };
    if (!err.code) console.error(err && err.stack);
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function apiError_(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function checkToken_(token) {
  const expected = prop_('API_TOKEN');
  if (!expected) throw apiError_(500, 'API_TOKEN not set — run setup() once');
  if (String(token || '') !== expected) throw apiError_(401, 'invalid token');
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw apiError_(503, 'busy, try again');
  try { return fn(); } finally { lock.releaseLock(); }
}

function ss_() {
  const id = prop_('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw apiError_(500, 'missing sheet "' + name + '" — run setup()');
  return sh;
}

/** Reads a sheet into memory; columns are located by header text, so users may reorder them. */
function table_(name) {
  const sh = sheet_(name);
  const values = sh.getDataRange().getValues();
  const header = (values.shift() || []).map(String);
  const col = {};
  header.forEach((h, i) => { if (h) col[h] = i; });
  // Keep blank rows so array index i always maps to sheet row i + 2 (writes go back in place)
  const rows = values;
  rows.forEach(r => { while (r.length < header.length) r.push(''); }); // writes need a rectangle
  const byId = new Map();
  rows.forEach((r, i) => { const id = String(r[col.id] || ''); if (id) byId.set(id, i); });
  return { sh, header, col, rows, byId };
}

function wordObj_(W, r) {
  const g = k => (k in W.col ? r[W.col[k]] : '');
  let ai = null;
  const raw = g('ai_examples');
  if (raw) { try { ai = JSON.parse(raw); } catch (err) { ai = null; } }
  return {
    id: String(g('id')),
    word: String(g('word')),
    meaning_zh: String(g('meaning_zh')),
    category: String(g('category')),
    first_seen: fmtDate_(g('first_seen')),
    last_seen: fmtDate_(g('last_seen')),
    freq: Number(g('freq')) || 0,
    context_en: String(g('context_en')),
    source: String(g('source')),
    ai_examples: ai,
    ai_model: String(g('ai_model')),
    saved: isTrue_(g('saved')),
  };
}

function progressObj_(P, r) {
  const g = k => (k in P.col ? r[P.col[k]] : '');
  return {
    due: fmtDate_(g('due')),
    interval: Number(g('interval')) || 0,
    ease: Number(g('ease')) || CFG.DEFAULT_EASE,
    reps: Number(g('reps')) || 0,
    lapses: Number(g('lapses')) || 0,
    last_review: String(g('last_review')),
    last_grade: g('last_grade') === '' ? null : Number(g('last_grade')),
    total_reviews: Number(g('total_reviews')) || 0,
  };
}

function recentRids_(logSh) {
  const last = logSh.getLastRow();
  const n = Math.min(CFG.RID_LOOKBACK, last - 1);
  if (n <= 0) return new Set();
  const ridCol = CFG.LOG_COLS.indexOf('rid') + 1;
  return new Set(logSh.getRange(last - n + 1, ridCol, n, 1).getValues().map(r => String(r[0])).filter(String));
}

/** Must match tools/export_vocab.py make_id(). */
function makeId_(word) {
  return String(word).trim().toLowerCase().replace(/\s+/g, ' ');
}

function isTrue_(v) {
  return v === true || /^(true|1|yes)$/i.test(String(v));
}

function isActive_(v) {
  return !(v === false || /^(false|0|no)$/i.test(String(v)));
}

function fmtDate_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, CFG.TZ, 'yyyy-MM-dd');
  return String(v || '');
}

function today_() {
  return Utilities.formatDate(new Date(), CFG.TZ, 'yyyy-MM-dd');
}

function nowIso_() {
  return Utilities.formatDate(new Date(), CFG.TZ, "yyyy-MM-dd'T'HH:mm:ssXXX");
}

/** yyyy-MM-dd + n days, timezone-independent. */
function addDays_(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

function cmp_(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function int_(v, dflt) {
  const n = parseInt(v, 10);
  return isNaN(n) ? dflt : n;
}

function prop_(k) {
  return PropertiesService.getScriptProperties().getProperty(k);
}

/** Diagnostics: POST geminiTtsProbe {variants: [{...partial Interactions body}]} → status + error per variant.
 *  Each variant is merged over a minimal valid body (model, input text "test", voice Kore). */
function geminiTtsProbe_(b) {
  const key = prop_('GEMINI_API_KEY');
  if (!key) throw apiError_(503, 'GEMINI_API_KEY not set');
  const base = () => ({
    model: CFG.GEMINI_TTS_MODELS[0].id,
    input: [{ type: 'user_input', content: [{ type: 'text', text: 'test' }] }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice: 'Kore' }] },
  });
  return {
    results: (Array.isArray(b.variants) ? b.variants : []).slice(0, 8).map(v => {
      const body = Object.assign(base(), v || {});
      const r = postJson_(CFG.GEMINI_INTERACTIONS_URL, { 'x-goog-api-key': key }, body);
      const audio = r.code === 200 ? findAudio_(r.body) : null;
      return { code: r.code, error: r.code === 200 ? '' : String(r.text).slice(0, 600),
        mime: audio ? audio.mime : '', bytes: audio ? Math.round(audio.data.length * 3 / 4) : 0 };
    }),
  };
}
