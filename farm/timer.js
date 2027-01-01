// 澆水／餵食計時核心：只做計算，不碰畫面。瀏覽器用 window.FarmTimer，node 測試用 require。
// 規則取自原作者的公開試算表（以收穫週期 C 計）：
//   水分最多維持 H = C/3；水壺每 H/5 出一次水；每次澆水把水分補滿，並讓成熟時間提前「已消耗水分 ÷ 4」。
//   種下並澆第一次水後剩 11/12 C；之後只要不乾枯、最後一澆剛好成熟，最快就是 11/15 C 收成。
(function (root) {
  const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;

  // 20 分鐘以下的作物不照比例，用原表數字（秒）：水分維持, 滿壺加速, 水壺刷新, 極限週期, 滿壺上限週期
  const SHORT = { 1: [22, 18, 14, 20, 24], 2: [57, 30, 24, 54, 60], 5: [100, 70, 56, 146, 160], 10: [200, 75, 60, 435, 450] };

  function spec(cycMin) {
    const c = cycMin * MIN, s = SHORT[cycMin];
    if (s) return { cyc: c, hold: s[0] * SEC, full: s[1] * SEC, refresh: s[2] * SEC, limit: s[3] * SEC, fullCycle: s[4] * SEC, k: 0 };
    return { cyc: c, hold: c / 3, full: c / 12, refresh: c / 15, limit: c * 11 / 15, fullCycle: c * 3 / 4, k: 1 / 4 };
  }

  // 計時狀態 t：{ at 基準時刻, r 當時還要多久成熟, w 當時水分還能維持多久, cyc 週期(分), plain 魚塘等純倒數 }
  function fresh(cycMin, at) {
    const s = spec(cycMin);
    return { at, cyc: cycMin, r: s.k ? s.cyc - s.full : s.fullCycle, w: s.hold };
  }

  // 走到 now 時的剩餘量；乾枯後假設停止生長（實際以遊戲畫面為準，可用「校正」修正）
  function live(t, now) {
    const el = Math.max(0, now - t.at);
    if (t.plain) return { r: Math.max(0, t.r - el), w: null, dry: false };
    const run = Math.min(el, t.w);
    return { r: Math.max(0, t.r - run), w: t.w - run, dry: el >= t.w && t.r > t.w };
  }

  // 從 t.at 起的完整計畫。buffer：每次澆水想比乾枯提前多久。
  // waters[].at 建議時刻、.latest 乾枯時刻；final 最後一澆（澆完立刻收成）；natural 不澆最後一次的自然成熟時刻
  function plan(t, buffer = 0) {
    if (t.plain) return { waters: [], final: null, fast: t.at + t.r, natural: t.at + t.r };
    const { hold: H, refresh: F, k } = spec(t.cyc);
    const X = Math.max(0, (t.r - k * (H - t.w)) / (1 + k));
    const ready = Math.max(0, F - (H - t.w));
    const n = X > t.w + 1 ? Math.ceil((X - t.w) / H - 1e-9) : 0;
    const b = Math.min(buffer, H * 0.2), waters = [];
    let prev = 0, r = t.r, w = t.w;
    for (let i = 1; i <= n; i++) {
      const hi = prev + w;
      const lo = Math.max(X - (n - i + 1) * H, i === 1 ? ready : prev + F);
      let at = Math.max(lo, hi - b);
      if (i === n && k) at = Math.max(lo, Math.min(at, X - F));
      at = Math.min(at, hi);
      waters.push({ at: t.at + at, latest: t.at + hi });
      r -= at - prev; r -= k * (H - (w - (at - prev))); w = H; prev = at;
    }
    const natural = r <= w ? t.at + prev + r : null;
    if (!k) return { waters, final: null, fast: natural, natural };
    const f = t.at + Math.max(X, n ? prev + F : ready);
    if (natural != null && f >= natural) return { waters, final: null, fast: natural, natural };
    return { waters, final: { at: f, latest: t.at + prev + w, optional: natural != null }, fast: f, natural };
  }

  // 現在澆水：回傳新的狀態；水壺還沒出水時回傳 null
  function water(t, now) {
    const s = spec(t.cyc), v = live(t, now), used = s.hold - v.w;
    if (used < s.refresh - 500) return null;
    return Object.assign({}, t, { at: now, r: Math.max(0, v.r - s.k * used), w: s.hold });
  }
  const readyAt = t => t.at + Math.max(0, spec(t.cyc).refresh - (spec(t.cyc).hold - t.w));

  // wait 還沒到種植時間｜ok｜water 該澆水｜final 現在澆水就能收成｜dry 已乾枯｜ripe 可收成
  function phase(t, p, now) {
    if (t.at > now) return 'wait';
    const v = live(t, now);
    if (v.r <= 0) return 'ripe';
    if (v.dry) return 'dry';
    if (!p.waters.length) return p.final && now >= p.final.at ? 'final' : 'ok';
    return now >= p.waters[0].at ? 'water' : 'ok';
  }

  function duration(ms) {
    let s = Math.max(0, Math.round(ms / SEC));
    if (s >= 3600) s = Math.round(s / 60) * 60;
    const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60, q = s % 60;
    return [d && `${d} 天`, h && `${h} 小時`, m && `${m} 分`, q && `${q} 秒`].filter(Boolean).join(' ') || '0 分';
  }
  function countdown(ms) {
    const s = Math.max(0, Math.ceil(ms / SEC)), p = n => String(n).padStart(2, '0');
    return `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  }

  const api = { SEC, MIN, HOUR, DAY, spec, fresh, live, plan, water, readyAt, phase, duration, countdown };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.FarmTimer = api;
})(typeof self !== 'undefined' ? self : this);
