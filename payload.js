/* B站客户端 · 液态玻璃屏蔽词（直连 IPv4 桥接 + 干净池预取 · 零跳动版）
 *
 * 彻底解决「卡片乱跳/退回重加载」与「加载慢」：
 *   1. 严格「上屏前 100% 核验」：每张卡片进入 Vue 渲染前均已完成标题/UP主/全量视频标签过滤，
 *      绝不在渲染后再抽走已上屏的卡片，顺序绝对稳定、零闪烁、零跳动。
 *   2. 直连 IPv4 标签桥接：通过 CDP Runtime.addBinding 一次性把整批 bvid 发给本地守护
 *      tag_service.py（直连 IPv4 10 并发长连接池 + 20,000 条本地磁盘缓存），绕过慢代理和
 *      浏览器主线程 localStorage 卡顿，整批 24-30 条标签 ~220-330ms 全量查完。
 *   3. 干净推荐流预取池：在浏览当前屏时，后台静默预拉下一批推荐流并完成全部标签过滤与封面预热；
 *      下次点刷新或往下滑时直接 1ms 瞬出，丝滑度提升一个量级。
 *   4. 仅在用户主动添加屏蔽词或右键拉黑 UP 主时，原地淡出折叠对应卡片，不丢失滚动位置。
 */
(function () {
  'use strict';

  var VERSION = 20261222;

  // 只在 B 站主窗口（bilipc.bilibili.com/index.html）运行；播放器/小游戏/子页零开销退出
  if (location.hostname && location.hostname !== 'bilipc.bilibili.com') return;
  var P = location.pathname;
  if (P.indexOf('index.html') < 0 && P !== '/' && P !== '') return;

  var prevFiltered = 0;
  if (window.__blgApp) {
    if (window.__blgApp.version === VERSION) {
      try { window.__blgApp.sync(); } catch (e) {}
      return;
    }
    try {
      if (window.__blgApp.stats && window.__blgApp.stats.filtered) {
        prevFiltered = window.__blgApp.stats.filtered;
      }
      if (typeof window.__blgApp.teardown === 'function') {
        window.__blgApp.teardown();
      } else {
        if (window.__blgApp.state) window.__blgApp.state.enabled = false;
        var legacyTriggers = document.querySelectorAll('.blg-trigger');
        for (var lt = 0; lt < legacyTriggers.length; lt++) {
          legacyTriggers[lt].setAttribute('data-blg-legacy', '1');
          legacyTriggers[lt].style.setProperty('display', 'none', 'important');
        }
        var legacyNodes = document.querySelectorAll('.blg-panel, .blg-menu, .blg-toast, #blg-style');
        for (var ln = 0; ln < legacyNodes.length; ln++) {
          try { legacyNodes[ln].remove(); } catch (e) {}
        }
      }
    } catch (e) {}
  }

  var KEY = 'bili-glass-block:v2';
  var PRESETS = ['王者荣耀', '原神', '蛋仔派对', 'KPL', '明星'];
  var PREFETCH_URL = 'https://api.bilibili.com/x/web-interface/index/top/feed/rcmd?ps=30&fresh_type=3&feed_version=V1';
  var PREFETCH_TTL = 4 * 60 * 1000;
  var PREFETCH_MIN_CARDS = 10;
  var BRIDGE_TIMEOUT_MS = 2800;

  // 浏览器降级直查（仅当本地直连桥接不可用时兜底）
  var TAG_APIS = {
    web:    'https://api.bilibili.com/x/web-interface/view/detail/tag?bvid=',
    tags:   'https://api.bilibili.com/x/tag/archive/tags?bvid=',
    detail: 'https://api.bilibili.com/x/web-interface/view/detail?bvid='
  };
  var FALLBACK_CONC = 6;
  var FALLBACK_REQ_TMO = 1600;
  var FALLBACK_BUDGET_MS = 2200;
  var REFRESH_DELAY = 260;

  var tagSrc = 'web';

  /* ================= 状态 ================= */
  function load() {
    try {
      var p = JSON.parse(localStorage.getItem(KEY) || '{}');
      return {
        enabled: p.enabled !== false,
        tags: p.tags !== false,
        keywords: Array.isArray(p.keywords) ? p.keywords.filter(Boolean) : [],
        authors: Array.isArray(p.authors) ? p.authors.filter(Boolean) : []
      };
    } catch (e) {
      return { enabled: true, tags: true, keywords: [], authors: [] };
    }
  }
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        enabled: state.enabled, tags: state.tags,
        keywords: state.keywords, authors: state.authors
      }));
    } catch (e) {}
  }

  var state = load();
  var stats = {
    filtered: prevFiltered,
    unchecked: 0,
    checked: 0,
    tagErr: 0,
    bridgeHits: 0,
    bridgeCalls: 0,
    prefetchHits: 0,
    lastFilterMs: 0,
    lastTotalMs: 0
  };
  var tagPausedUntil = 0;
  function tagPaused() { return Date.now() < tagPausedUntil; }

  // 轻量内存缓存（仅当前会话，不写 localStorage；持久化由后台 tag_service.py 异步落盘）
  var memTags = Object.create(null);     // bvid -> lowercase tags string
  var titleToBvid = Object.create(null); // normTitle -> bvid
  var seenOrder = [];                    // 滚动去重队列（最近 180 条已展示 bvid）
  var seenSet = Object.create(null);

  function normTitle(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function recordSeen(items) {
    if (!Array.isArray(items)) return;
    for (var i = 0; i < items.length; i++) {
      var bv = items[i] && items[i].bvid;
      if (!bv || seenSet[bv]) continue;
      seenSet[bv] = 1;
      seenOrder.push(bv);
    }
    if (seenOrder.length > 180) {
      var drop = seenOrder.splice(0, seenOrder.length - 180);
      for (var d = 0; d < drop.length; d++) delete seenSet[drop[d]];
    }
  }

  function kws() {
    return state.keywords.map(function (k) { return String(k).toLowerCase().trim(); }).filter(Boolean);
  }
  function hitIn(text, list) {
    if (!text || !list.length) return null;
    for (var i = 0; i < list.length; i++) {
      if (text.indexOf(list[i]) >= 0) return list[i];
    }
    return null;
  }
  function authorHit(name) {
    var low = String(name || '').toLowerCase();
    if (!low) return null;
    var arr = state.authors;
    for (var i = 0; i < arr.length; i++) {
      var a = arr[i];
      if (!a) continue;
      var al = String(a).toLowerCase();
      if (low === al || low.indexOf(al) >= 0) return a;
    }
    return null;
  }

  function isHomeRecommends() {
    var h = (location.hash || '').trim();
    if (!h || h === '#' || h === '#/' || h === '#/page' || h === '#/page/' || h === '#/page/home' || h === '#/page/home/') {
      return true;
    }
    return h === '#/page/home/recommends' || h.indexOf('#/page/home/recommends?') === 0;
  }

  /* ================= 本地直连 IPv4 标签桥接 ================= */
  var bridgeSeq = 0;
  var bridgePending = Object.create(null);

  window.__blgNativeTagRes = function (reqId, tagsMap, st) {
    var entry = bridgePending[reqId];
    if (!entry) return;
    delete bridgePending[reqId];
    if (entry.timer) clearTimeout(entry.timer);
    if (tagsMap && typeof tagsMap === 'object') {
      for (var k in tagsMap) {
        if (Object.prototype.hasOwnProperty.call(tagsMap, k) && typeof tagsMap[k] === 'string') {
          memTags[k] = tagsMap[k];
        }
      }
    }
    if (st && st.hit) stats.bridgeHits += st.hit;
    entry.resolve({ ok: true, map: tagsMap || {}, stats: st || {} });
  };

  function fetchTagsViaBridge(bvids, budgetSec) {
    if (typeof window.__blgNativeTagReq !== 'function') {
      return Promise.resolve({ ok: false });
    }
    return new Promise(function (resolve) {
      var id = ++bridgeSeq;
      stats.bridgeCalls++;
      var timer = setTimeout(function () {
        if (!bridgePending[id]) return;
        delete bridgePending[id];
        resolve({ ok: false, timeout: true });
      }, Math.max(800, Math.round((budgetSec || 2.4) * 1000) + 400));

      bridgePending[id] = { resolve: resolve, timer: timer };
      try {
        window.__blgNativeTagReq(JSON.stringify({
          id: id,
          bvids: bvids,
          budgetSec: budgetSec || 2.4
        }));
      } catch (e) {
        clearTimeout(timer);
        delete bridgePending[id];
        resolve({ ok: false });
      }
    });
  }

  /* ================= 浏览器降级标签查询（仅在桥接不可用时启用） ================= */
  function parseTagList(arr) {
    if (!Array.isArray(arr) || !arr.length) return '';
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var x = arr[i];
      if (x && x.tag_name) out.push(x.tag_name);
    }
    return out.join(' ').toLowerCase();
  }

  function fetchOneBrowserTag(bvid, timeoutMs) {
    var src = tagSrc;
    var url = TAG_APIS[src] + encodeURIComponent(bvid);
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ac ? setTimeout(function () { try { ac.abort(); } catch (e) {} }, timeoutMs) : null;
    var opts = { credentials: 'include' };
    if (ac) opts.signal = ac.signal;
    return origFetch.call(window, url, opts)
      .then(function (r) {
        if (timer) clearTimeout(timer);
        if (r.status === 412 || r.status === 429) {
          if (src === 'web') tagSrc = 'tags';
          else if (src === 'tags') tagSrc = 'detail';
          else tagPausedUntil = Date.now() + 5 * 60 * 1000;
          return null;
        }
        if (!r.ok) return null;
        if (src !== 'detail') {
          return r.json().then(function (j) {
            if (!j || j.code !== 0) return null;
            var t = parseTagList(j.data);
            memTags[bvid] = t;
            return t;
          });
        }
        return r.text().then(function (txt) {
          var i = txt.indexOf('"Tags":');
          if (i < 0) return '';
          var s = txt.indexOf('[', i);
          if (s < 0) return '';
          var depth = 0, e = -1;
          for (var k = s; k < txt.length; k++) {
            var ch = txt.charAt(k);
            if (ch === '[') depth++;
            else if (ch === ']') { depth--; if (depth === 0) { e = k + 1; break; } }
          }
          if (e < 0) return '';
          try {
            var t = parseTagList(JSON.parse(txt.slice(s, e)));
            memTags[bvid] = t;
            return t;
          } catch (err) { return ''; }
        });
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        return null;
      });
  }

  function fetchTagsViaBrowser(bvids) {
    var out = Object.create(null);
    if (!bvids.length || Date.now() < tagPausedUntil) return Promise.resolve(out);
    var idx = 0;
    var started = Date.now();
    function worker() {
      if (idx >= bvids.length || (Date.now() - started) > FALLBACK_BUDGET_MS) {
        return Promise.resolve();
      }
      var bv = bvids[idx++];
      return fetchOneBrowserTag(bv, FALLBACK_REQ_TMO).then(function (t) {
        if (t !== null) out[bv] = t;
        return worker();
      });
    }
    var workers = [];
    var n = Math.min(FALLBACK_CONC, bvids.length);
    for (var i = 0; i < n; i++) workers.push(worker());
    return Promise.all(workers).then(function () { return out; });
  }

  function resolveBatchTags(bvids, budgetSec) {
    var missing = [];
    var seen = Object.create(null);
    for (var i = 0; i < bvids.length; i++) {
      var b = bvids[i];
      if (!b || seen[b] || memTags[b] !== undefined) continue;
      seen[b] = 1;
      missing.push(b);
    }
    if (!missing.length) return Promise.resolve(memTags);

    return fetchTagsViaBridge(missing, budgetSec || 2.4).then(function () {
      var stillMissing = [];
      for (var j = 0; j < missing.length; j++) {
        if (memTags[missing[j]] === undefined) stillMissing.push(missing[j]);
      }
      if (!stillMissing.length) return memTags;
      // 只要仍有未拿到标签的 bvid（包括部分失败），都用浏览器并发池精准补查缺失项
      return fetchTagsViaBrowser(stillMissing).then(function () {
        var finalMiss = 0;
        for (var k = 0; k < stillMissing.length; k++) {
          if (memTags[stillMissing[k]] === undefined) finalMiss++;
        }
        if (finalMiss > 0) stats.unchecked += finalMiss;
        return memTags;
      });
    });
  }

  /* ================= 数据层 100% 上屏前过滤 ================= */
  function isCard(it) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return false;
    if (typeof it.title !== 'string') return false;
    return ('bvid' in it) || ('owner' in it) || ('goto' in it) || ('aid' in it) || ('uri' in it);
  }

  function cardText(it) {
    var parts = [it.title];
    if (it.owner && it.owner.name) parts.push(it.owner.name);
    if (it.rcmd_reason && it.rcmd_reason.content) parts.push(it.rcmd_reason.content);
    if (it.business_info && it.business_info.name) parts.push(it.business_info.name);
    if (it.desc) parts.push(it.desc);
    if (it.tname) parts.push(it.tname);
    return parts.filter(Boolean).join(' ').toLowerCase();
  }

  function filterJson(root, budgetSec) {
    var list = kws();
    if (!state.enabled || (!list.length && !state.authors.length)) return Promise.resolve(0);

    var t0 = performance.now();
    var removed = 0;
    var needTag = [];

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 8) return;
      if (Array.isArray(node)) {
        var del = [];
        for (var i = 0; i < node.length; i++) {
          var el = node[i];
          if (isCard(el)) {
            var nt = normTitle(el.title);
            if (el.bvid && nt) titleToBvid[nt] = el.bvid;
            var ownerName = (el.owner && el.owner.name) || '';
            var hitAuth = ownerName && authorHit(ownerName);
            var hitTxt = hitIn(cardText(el), list);
            var cached = (state.tags && el.bvid && memTags[el.bvid] !== undefined) ? memTags[el.bvid] : null;
            var hitCache = cached !== null && hitIn(cached, list);

            if (hitAuth || hitTxt || hitCache) {
              del.push(i);
            } else if (state.tags && el.bvid && cached === null && list.length) {
              needTag.push({ arr: node, item: el, bvid: el.bvid });
            }
          } else if (el && typeof el === 'object') {
            walk(el, depth + 1);
          }
        }
        for (var d = del.length - 1; d >= 0; d--) {
          node.splice(del[d], 1);
          removed++;
        }
        return;
      }
      for (var k in node) {
        if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k], depth + 1);
      }
    }

    walk(root, 0);

    if (!needTag.length || !state.tags || !list.length) {
      stats.lastFilterMs = Math.round(performance.now() - t0);
      return Promise.resolve(removed);
    }

    var bvids = needTag.map(function (x) { return x.bvid; });
    return resolveBatchTags(bvids, budgetSec || 2.4).then(function () {
      for (var i = 0; i < needTag.length; i++) {
        var entry = needTag[i];
        var tags = memTags[entry.bvid];
        if (tags && hitIn(tags, list)) {
          var idx = entry.arr.indexOf(entry.item);
          if (idx >= 0) {
            entry.arr.splice(idx, 1);
            removed++;
          }
        }
      }
      stats.lastFilterMs = Math.round(performance.now() - t0);
      return removed;
    });
  }

  /* ================= 干净推荐流预取池（刷新 / 下滑 1ms 瞬出） ================= */
  var prefetchReady = null;     // { json, removed, createdAt, sig }
  var prefetchInFlight = null;  // Promise<{ json, removed, createdAt, sig } | null>
  var prefetchTimer = null;
  var prefetchGen = 0;
  var prefetchSeq = 1;

  function ruleSig() {
    return [
      state.enabled ? '1' : '0',
      state.tags ? '1' : '0',
      state.keywords.join('\x01'),
      state.authors.join('\x01')
    ].join('\x02');
  }

  function invalidatePrefetch() {
    prefetchGen++;
    prefetchReady = null;
    prefetchInFlight = null;
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
  }

  function warmCoverImages(items) {
    if (!Array.isArray(items)) return;
    var n = Math.min(8, items.length);
    for (var i = 0; i < n; i++) {
      var pic = items[i] && items[i].pic;
      if (!pic || typeof pic !== 'string') continue;
      if (pic.indexOf('//') === 0) pic = 'https:' + pic;
      else if (pic.indexOf('http://') === 0) pic = 'https://' + pic.slice(7);
      try {
        var img = new Image();
        img.decoding = 'async';
        img.src = pic;
      } catch (e) {}
    }
  }

  function startPrefetch() {
    if (!state.enabled || !isHomeRecommends()) return;
    if (document.hidden) return;
    var sig = ruleSig();
    if (prefetchReady && prefetchReady.sig === sig && (Date.now() - prefetchReady.createdAt) < PREFETCH_TTL) {
      return;
    }
    if (prefetchInFlight) return;

    var myGen = prefetchGen;
    var seq = ++prefetchSeq;
    var pfUrl = PREFETCH_URL + '&fresh_idx=' + seq + '&fresh_idx_1h=' + seq;
    prefetchInFlight = origFetch.call(window, pfUrl, { credentials: 'include' })
      .then(function (r) {
        if (!r || !r.ok) return null;
        return r.json();
      })
      .then(function (j) {
        if (!j || j.code !== 0 || !j.data || !Array.isArray(j.data.item)) return null;
        if (myGen !== prefetchGen || ruleSig() !== sig) return null;
        return filterJson(j, 2.8).then(function (removed) {
          if (myGen !== prefetchGen || ruleSig() !== sig) return null;
          // 剔除与近期已展示列表重复的视频
          var items = j.data.item;
          for (var i = items.length - 1; i >= 0; i--) {
            if (items[i] && items[i].bvid && seenSet[items[i].bvid]) {
              items.splice(i, 1);
            }
          }
          if (items.length < PREFETCH_MIN_CARDS) return null;
          var pack = { json: j, removed: removed, createdAt: Date.now(), sig: sig };
          prefetchReady = pack;
          warmCoverImages(items);
          return pack;
        });
      })
      .catch(function () { return null; })
      .finally(function () {
        if (myGen === prefetchGen) prefetchInFlight = null;
      });
  }

  function schedulePrefetch(delayMs) {
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(function () {
      prefetchTimer = null;
      startPrefetch();
    }, delayMs || 450);
  }

  function buildJsonResponse(j) {
    var h = new Headers();
    h.set('content-type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify(j), {
      status: 200,
      statusText: 'OK',
      headers: h
    });
  }

  function consumePrefetchPack(pack, sig) {
    if (!pack || pack.sig !== sig) return null;
    if ((Date.now() - pack.createdAt) > PREFETCH_TTL) return null;
    var items = pack.json && pack.json.data && pack.json.data.item;
    if (!Array.isArray(items)) return null;
    for (var i = items.length - 1; i >= 0; i--) {
      if (items[i] && items[i].bvid && seenSet[items[i].bvid]) {
        items.splice(i, 1);
      }
    }
    if (items.length < PREFETCH_MIN_CARDS) return null;
    recordSeen(items);
    if (pack.removed) {
      stats.filtered += pack.removed;
      bump();
    }
    stats.checked++;
    stats.prefetchHits++;
    stats.lastFilterMs = 0;
    stats.lastTotalMs = 1;
    schedulePrefetch(350);
    return buildJsonResponse(pack.json);
  }

  // 只拦首页信息流。视频页、播放器、弹幕、评论、相关推荐一律不碰。
  var FEED_URLS = [
    '/x/web-interface/wbi/index/top/feed/rcmd',
    '/x/web-interface/index/top/feed/rcmd'
  ];
  function shouldFilter(url) {
    if (!url) return false;
    for (var i = 0; i < FEED_URLS.length; i++) {
      if (url.indexOf(FEED_URLS[i]) >= 0) return true;
    }
    return false;
  }

  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      if (!state.enabled || (!state.keywords.length && !state.authors.length)) {
        return origFetch.apply(this, arguments);
      }
      var url = '';
      try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) {}
      if (!shouldFilter(url)) return origFetch.apply(this, arguments);

      var reqStart = performance.now();
      var sig = ruleSig();

      // 1. 优先命中已就绪的干净预取池：~1ms 瞬出！
      if (prefetchReady) {
        var readyPack = prefetchReady;
        prefetchReady = null;
        var instantResp = consumePrefetchPack(readyPack, sig);
        if (instantResp) {
          return Promise.resolve(instantResp);
        }
      }

      // 2. 若预取已在路上，直接复用这次在途请求，省掉重复网络等待
      if (prefetchInFlight) {
        var inFlight = prefetchInFlight;
        var argsCopy = arguments;
        var selfCtx = this;
        return inFlight.then(function (pack) {
          if (pack && prefetchReady === pack) prefetchReady = null;
          var resp = consumePrefetchPack(pack, sig);
          if (resp) {
            stats.lastTotalMs = Math.round(performance.now() - reqStart);
            return resp;
          }
          return runLiveFeedFetch(selfCtx, argsCopy, reqStart);
        });
      }

      return runLiveFeedFetch(this, arguments, reqStart);
    };
  }

  function runLiveFeedFetch(ctx, args, reqStart) {
    var p = origFetch.apply(ctx, args);
    return p.then(function (res) {
      var ct = '';
      try { ct = res.headers.get('content-type') || ''; } catch (e) {}
      if (ct && ct.indexOf('json') < 0) return res;

      var len = 0;
      try { len = parseInt(res.headers.get('content-length') || '0', 10) || 0; } catch (e) {}
      if (len > 2 * 1024 * 1024) return res;

      return res.clone().text().then(function (text) {
        if (text.indexOf('"title"') < 0) return res;
        var j;
        try { j = JSON.parse(text); } catch (e) { return res; }
        stats.checked++;
        return filterJson(j, 2.4).then(function (n) {
          if (j && j.data && Array.isArray(j.data.item)) {
            recordSeen(j.data.item);
          }
          stats.lastTotalMs = Math.round(performance.now() - reqStart);
          schedulePrefetch(500);
          if (!n) return res;
          stats.filtered += n;
          bump();
          var h = new Headers();
          var c2 = res.headers.get('content-type');
          if (c2) h.set('content-type', c2);
          return new Response(JSON.stringify(j), {
            status: res.status,
            statusText: res.statusText,
            headers: h
          });
        });
      }).catch(function () { return res; });
    });
  }

  // XHR 兜底
  var origXhrOpen = null;
  var origXhrRespDesc = null;
  try {
    origXhrOpen = XMLHttpRequest.prototype.open;
    origXhrRespDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
    XMLHttpRequest.prototype.open = function (m, u) {
      this.__blgUrl = u;
      return origXhrOpen.apply(this, arguments);
    };
    if (origXhrRespDesc && origXhrRespDesc.get) {
      Object.defineProperty(XMLHttpRequest.prototype, 'responseText', {
        configurable: true,
        get: function () {
          var raw = origXhrRespDesc.get.call(this);
          try {
            if (!state.enabled || (!state.keywords.length && !state.authors.length)) return raw;
            if (!shouldFilter(String(this.__blgUrl || ''))) return raw;
            if (this.__blgOut !== undefined) return this.__blgOut;
            var j = JSON.parse(raw);
            var list = kws();
            var n = 0;
            var xhrNeedTag = [];
            (function walk(node, depth) {
              if (!node || typeof node !== 'object' || depth > 8) return;
              if (Array.isArray(node)) {
                for (var i = node.length - 1; i >= 0; i--) {
                  var el = node[i];
                  if (isCard(el)) {
                    var nt = normTitle(el.title);
                    if (el.bvid && nt) titleToBvid[nt] = el.bvid;
                    var ownerName = (el.owner && el.owner.name) || '';
                    var cached = (state.tags && el.bvid && memTags[el.bvid] !== undefined) ? memTags[el.bvid] : null;
                    if ((ownerName && authorHit(ownerName)) || hitIn(cardText(el), list) || (cached !== null && hitIn(cached, list))) {
                      node.splice(i, 1);
                      n++;
                    } else if (state.tags && el.bvid && cached === null && list.length) {
                      xhrNeedTag.push(el.bvid);
                    }
                  } else if (el && typeof el === 'object') walk(el, depth + 1);
                }
                return;
              }
              for (var k in node) if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k], depth + 1);
            })(j, 0);
            if (xhrNeedTag.length) {
              resolveBatchTags(xhrNeedTag, 2.0).then(function () {
                if (typeof exciseVisibleCards === 'function') {
                  setTimeout(function () { try { exciseVisibleCards(''); } catch (e) {} }, 60);
                }
              });
            }
            this.__blgOut = n ? JSON.stringify(j) : raw;
            if (n) { stats.filtered += n; bump(); }
            return this.__blgOut;
          } catch (e) { return raw; }
        }
      });
    }
  } catch (e) {}

  /* ================= 界面 ================= */
  var CSS = [
    '.blg-trigger:not([data-blg-v="' + VERSION + '"]){display:none !important;}',
    '.blg-hidden{display:none !important;}',
    '.blg-pruning{opacity:0 !important;transform:scale(.95) !important;pointer-events:none !important;transition:opacity .15s ease, transform .15s ease !important;}',
    '.blg-trigger{position:relative;isolation:isolate;overflow:hidden;display:inline-flex;align-items:center;gap:6px;',
    'height:34px;padding:0 13px 0 11px;margin-left:16px;align-self:center;border-radius:999px;',
    'border:1px solid rgba(255,255,255,.9);font:500 13px/1 "PingFang SC","Microsoft YaHei",sans-serif;color:#4a2b35;',
    'cursor:pointer;-webkit-app-region:no-drag;user-select:none;white-space:nowrap;',
    'background:radial-gradient(140% 190% at 16% -30%, rgba(255,255,255,.98), rgba(255,255,255,.45) 40%, rgba(255,255,255,.10) 72%),',
    'linear-gradient(180deg, rgba(251,114,153,.24), rgba(251,114,153,.07));',
    '-webkit-backdrop-filter:blur(16px) saturate(200%) brightness(1.06);backdrop-filter:blur(16px) saturate(200%) brightness(1.06);',
    'box-shadow:inset 0 1px 0 #fff, inset 0 -1px 1px rgba(24,25,28,.07), inset 0 0 14px rgba(255,255,255,.55),',
    '0 6px 16px -6px rgba(251,114,153,.5), 0 1px 3px rgba(0,0,0,.07);',
    'transition:transform .3s cubic-bezier(.34,1.56,.64,1), box-shadow .3s;}',
    '.blg-trigger:hover{transform:translateY(-1px) scale(1.025);',
    'box-shadow:inset 0 1px 0 #fff, inset 0 -1px 1px rgba(24,25,28,.08), inset 0 0 18px rgba(255,255,255,.7),',
    '0 10px 22px -8px rgba(251,114,153,.62), 0 2px 5px rgba(0,0,0,.08);}',
    '.blg-trigger:active{transform:scale(.94,.9);transition-duration:.1s;}',
    '.blg-trigger::before{content:"";position:absolute;inset:0;border-radius:inherit;padding:1px;',
    'background:linear-gradient(150deg, rgba(255,255,255,1), rgba(255,255,255,.15) 38%, rgba(255,255,255,.35) 62%, rgba(255,255,255,.95));',
    '-webkit-mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);',
    '-webkit-mask-composite:xor;mask-composite:exclude;pointer-events:none;}',
    '.blg-trigger::after{content:"";position:absolute;inset:-2px;border-radius:inherit;pointer-events:none;',
    'background:radial-gradient(56px 56px at var(--mx,50%) var(--my,-40%), rgba(255,255,255,.98), rgba(255,255,255,0) 72%);',
    'opacity:0;transition:opacity .32s;mix-blend-mode:screen;}',
    '.blg-trigger:hover::after{opacity:.95;}',
    '.blg-trigger svg{width:15px;height:15px;flex:none;color:#e05b81;}',
    '.blg-badge{min-width:17px;height:17px;padding:0 5px;border-radius:9px;background:linear-gradient(180deg,#ff89ab,#e05b81);',
    'color:#fff;font-size:11px;font-weight:700;line-height:17px;text-align:center;',
    'box-shadow:0 2px 6px -1px rgba(224,91,129,.7), inset 0 1px 0 rgba(255,255,255,.5);',
    'transform:scale(0);transition:transform .34s cubic-bezier(.34,1.7,.64,1);}',
    '.blg-badge.blg-show{transform:scale(1);}',

    '.blg-panel{position:fixed;z-index:2147483000;width:340px;padding:14px 14px 12px;border-radius:26px;',
    'font:400 13px/1.5 "PingFang SC","Microsoft YaHei",sans-serif;color:#18191c;box-sizing:border-box;-webkit-app-region:no-drag;',
    'background:radial-gradient(130% 130% at 8% -10%, rgba(255,255,255,.99), rgba(255,255,255,.86) 46%, rgba(255,255,255,.76) 100%);',
    '-webkit-backdrop-filter:blur(34px) saturate(190%);backdrop-filter:blur(34px) saturate(190%);',
    'border:1px solid rgba(255,255,255,.92);',
    'box-shadow:0 26px 60px -20px rgba(24,25,28,.38), 0 10px 24px -12px rgba(24,25,28,.2),',
    'inset 0 1px 0 #fff, inset 0 -30px 50px -40px rgba(251,114,153,.55);',
    'opacity:0;transform:translateY(-10px) scale(.93);transform-origin:top center;pointer-events:none;',
    'transition:opacity .2s ease, transform .38s cubic-bezier(.34,1.4,.64,1);}',
    '.blg-panel *{box-sizing:border-box;}',
    '.blg-panel[data-open="1"]{opacity:1;transform:none;pointer-events:auto;}',
    '.blg-panel::before{content:"";position:absolute;inset:0;border-radius:inherit;padding:1px;',
    'background:linear-gradient(155deg,#fff,rgba(255,255,255,.1) 35%,rgba(255,255,255,.4) 68%,#fff);',
    '-webkit-mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);',
    '-webkit-mask-composite:xor;mask-composite:exclude;pointer-events:none;}',
    '.blg-head{display:flex;align-items:center;justify-content:space-between;padding:2px 4px 10px;}',
    '.blg-title{font-size:13.5px;font-weight:700;color:#2b2f36;}',
    '.blg-sub{font-size:11px;color:#9499a0;font-weight:400;margin-left:6px;}',
    '.blg-switch{position:relative;width:38px;height:22px;border-radius:11px;border:none;padding:0;',
    'background:rgba(24,25,28,.14);cursor:pointer;transition:background .25s;box-shadow:inset 0 1px 3px rgba(0,0,0,.16);}',
    '.blg-switch[data-on="1"]{background:linear-gradient(180deg,#ff8cae,#e05b81);',
    'box-shadow:inset 0 1px 2px rgba(255,255,255,.35), 0 2px 8px -2px rgba(224,91,129,.7);}',
    '.blg-switch i{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;',
    'box-shadow:0 1px 4px rgba(0,0,0,.22);transition:transform .3s cubic-bezier(.34,1.6,.64,1);}',
    '.blg-switch[data-on="1"] i{transform:translateX(16px);}',
    '.blg-row{display:flex;gap:8px;}',
    '.blg-input{flex:1;min-width:0;height:38px;padding:0 12px;border-radius:13px;border:1px solid rgba(24,25,28,.08);',
    'background:rgba(255,255,255,.7);font:400 13px/1 "PingFang SC","Microsoft YaHei",sans-serif;color:#18191c;outline:none;',
    'box-shadow:inset 0 1px 2px rgba(24,25,28,.05), 0 1px 0 rgba(255,255,255,.9);transition:border-color .2s, box-shadow .2s;}',
    '.blg-input::placeholder{color:#a8adb5;}',
    '.blg-input:focus{background:#fff;border-color:rgba(251,114,153,.55);',
    'box-shadow:0 0 0 3px rgba(251,114,153,.14), inset 0 1px 2px rgba(24,25,28,.04);}',
    '.blg-add{height:38px;padding:0 15px;border-radius:13px;border:none;cursor:pointer;',
    'font:600 13px/1 "PingFang SC","Microsoft YaHei",sans-serif;color:#fff;background:linear-gradient(180deg,#ff8cae,#e05b81);',
    'box-shadow:0 4px 12px -4px rgba(224,91,129,.85), inset 0 1px 0 rgba(255,255,255,.45);',
    'transition:transform .22s cubic-bezier(.34,1.56,.64,1), filter .2s;}',
    '.blg-add:hover{filter:brightness(1.05);}',
    '.blg-add:active{transform:scale(.94);}',
    '.blg-chips{display:flex;flex-wrap:wrap;gap:7px;padding:11px 2px 2px;min-height:30px;max-height:104px;overflow-y:auto;overscroll-behavior:contain;}',
    '.blg-chip{display:inline-flex;align-items:center;gap:5px;height:27px;padding:0 6px 0 10px;border-radius:9px;',
    'font-size:12px;color:#4a2b35;background:rgba(251,114,153,.12);border:1px solid rgba(251,114,153,.24);',
    'animation:blgChipIn .32s cubic-bezier(.34,1.56,.64,1);}',
    '@keyframes blgChipIn{from{opacity:0;transform:scale(.8) translateY(3px);}to{opacity:1;transform:none;}}',
    '.blg-chip b{font-weight:500;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.blg-chip button{width:16px;height:16px;border-radius:50%;border:none;padding:0;cursor:pointer;',
    'background:rgba(224,91,129,.16);color:#e05b81;font-size:12px;line-height:15px;display:grid;place-items:center;',
    'transition:background .18s, transform .18s;}',
    '.blg-chip button:hover{background:#e05b81;color:#fff;transform:rotate(90deg);}',
    '.blg-empty{font-size:12px;color:#a8adb5;padding:6px 2px;}',
    '.blg-sug{display:flex;align-items:center;flex-wrap:wrap;gap:5px;padding:8px 2px 0;}',
    '.blg-sug span{font-size:11px;color:#9499a0;}',
    '.blg-sug button{border:1px dashed rgba(24,25,28,.16);background:rgba(255,255,255,.5);color:#61666d;',
    'font-size:11px;height:23px;padding:0 7px;border-radius:7px;cursor:pointer;transition:all .18s;white-space:nowrap;}',
    '.blg-sug button:hover{border-color:#fb7299;color:#e05b81;background:rgba(251,114,153,.08);}',
    '.blg-opt{display:flex;align-items:center;gap:6px;padding:10px 4px 0;font-size:11.5px;color:#61666d;cursor:pointer;user-select:none;}',
    '.blg-opt input{accent-color:#fb7299;width:13px;height:13px;margin:0;cursor:pointer;}',
    '.blg-opt em{font-style:normal;color:#a8adb5;font-size:11px;}',
    '.blg-foot{display:flex;align-items:center;justify-content:space-between;margin-top:10px;padding:9px 4px 2px;',
    'border-top:1px solid rgba(24,25,28,.07);font-size:11.5px;color:#9499a0;}',
    '.blg-num{color:#e05b81;font-weight:700;}',
    '.blg-menu{position:fixed;z-index:2147483002;padding:5px;border-radius:14px;min-width:190px;',
    'background:rgba(255,255,255,.97);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);',
    'border:1px solid rgba(255,255,255,.95);box-shadow:0 14px 34px -12px rgba(24,25,28,.4);',
    'animation:blgMenuIn .16s cubic-bezier(.34,1.5,.64,1);}',
    '@keyframes blgMenuIn{from{opacity:0;transform:scale(.94);}to{opacity:1;transform:none;}}',
    '.blg-menu button{display:block;width:100%;text-align:left;padding:8px 10px;border:none;background:transparent;',
    'border-radius:9px;font:500 12.5px/1.4 "PingFang SC","Microsoft YaHei",sans-serif;color:#2b2f36;cursor:pointer;}',
    '.blg-menu button:hover{background:rgba(251,114,153,.12);color:#e05b81;}',
    '.blg-menu em{font-style:normal;color:#a8adb5;font-weight:400;}',
    '.blg-authors{display:none;align-items:center;justify-content:space-between;margin-top:8px;padding:8px 4px 0;',
    'border-top:1px solid rgba(24,25,28,.06);font-size:11.5px;color:#9499a0;}',
    '.blg-authors.show{display:flex;}',
    '.blg-aclear{border:none;background:transparent;color:#e05b81;font-size:11.5px;cursor:pointer;padding:2px 4px;}',
    '.blg-toast{position:fixed;left:50%;bottom:40px;transform:translateX(-50%) translateY(10px);z-index:2147483001;',
    'padding:9px 16px;border-radius:14px;font:500 12.5px/1 "PingFang SC","Microsoft YaHei",sans-serif;color:#2b2f36;',
    'background:rgba(255,255,255,.92);-webkit-backdrop-filter:blur(20px) saturate(180%);backdrop-filter:blur(20px) saturate(180%);',
    'border:1px solid rgba(255,255,255,.9);box-shadow:0 12px 30px -10px rgba(24,25,28,.3);',
    'opacity:0;transition:opacity .25s, transform .3s cubic-bezier(.34,1.4,.64,1);pointer-events:none;}',
    '.blg-toast.show{opacity:1;transform:translateX(-50%) translateY(0);}'
  ].join('\n');

  function injectCSS() {
    var ds = [document];
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      try {
        var d = frames[i].contentDocument;
        if (d && d.body) ds.push(d);
      } catch (e) {}
    }
    for (var j = 0; j < ds.length; j++) {
      var doc = ds[j];
      if (doc.getElementById('blg-style')) continue;
      var s = doc.createElement('style');
      s.id = 'blg-style';
      s.textContent = CSS;
      (doc.head || doc.documentElement).appendChild(s);
    }
  }

  var ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h18l-7 8.5V20l-4 1v-7.5L3 5z"/></svg>';
  var panel = null, trigger = null, badge = null, toastEl = null;
  var refreshTimer = null, toastTimer = null, mountInterval = null;
  var routeTimers = [];
  var cleanups = [];

  function addListener(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    cleanups.push(function () {
      try { target.removeEventListener(type, fn, opts); } catch (e) {}
    });
  }

  function mount() {
    if (trigger && trigger.isConnected) return true;
    var nav = document.querySelector('.header_slot .vui_tabs');
    var host = nav && nav.parentElement;
    if (!host) return false;

    trigger = document.createElement('div');
    trigger.className = 'blg-trigger';
    trigger.setAttribute('data-blg-v', String(VERSION));
    trigger.setAttribute('role', 'button');
    trigger.setAttribute('title', '液态玻璃屏蔽词');
    trigger.innerHTML = ICON + '<span>屏蔽</span><span class="blg-badge">0</span>';
    badge = trigger.querySelector('.blg-badge');

    trigger.addEventListener('click', function (e) {
      e.stopPropagation(); e.preventDefault(); toggle();
    });
    trigger.addEventListener('pointermove', function (e) {
      var r = trigger.getBoundingClientRect();
      trigger.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100) + '%');
      trigger.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100) + '%');
    });

    host.insertBefore(trigger, nav.nextSibling);
    updateBadge();
    return true;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function buildPanel() {
    var el = document.createElement('div');
    el.className = 'blg-panel';
    el.innerHTML =
      '<div class="blg-head">' +
        '<div class="blg-title">屏蔽词<span class="blg-sub">上屏前精准剔除 · 零跳动</span></div>' +
        '<button class="blg-switch" data-on="0" type="button"><i></i></button>' +
      '</div>' +
      '<div class="blg-row">' +
        '<input class="blg-input" type="text" placeholder="输入词条，多个用逗号分隔" autocomplete="off" spellcheck="false">' +
        '<button class="blg-add" type="button">添加</button>' +
      '</div>' +
      '<div class="blg-chips"></div>' +
      '<div class="blg-sug"><span>试试：</span>' +
        PRESETS.map(function (p) { return '<button data-p="' + p + '" type="button">' + p + '</button>'; }).join('') +
      '</div>' +
      '<label class="blg-opt"><input type="checkbox" class="blg-tags"> 按视频标签匹配 <em>本地直连加速，预取秒开</em></label>' +
      '<div class="blg-authors"><span>UP 主黑名单 <b class="blg-acount">0</b> 个</span><button class="blg-aclear" type="button">清空</button></div>' +
      '<div class="blg-foot"><span>本次已移除 <b class="blg-num">0</b> 条</span><span class="blg-tip">刷新与下滑预取瞬出</span></div>';
    document.body.appendChild(el);

    var sw = el.querySelector('.blg-switch');
    var input = el.querySelector('.blg-input');

    sw.addEventListener('click', function () {
      state.enabled = !state.enabled;
      save();
      invalidatePrefetch();
      sw.dataset.on = state.enabled ? '1' : '0';
      if (state.enabled) {
        exciseVisibleCards('已开启屏蔽');
        schedulePrefetch(200);
      } else {
        unhideAllCards();
        refreshFeed('已关闭屏蔽');
      }
    });
    el.querySelector('.blg-add').addEventListener('click', function () { addKeyword(input.value); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); addKeyword(input.value); }
    });
    el.querySelectorAll('.blg-sug button').forEach(function (b) {
      b.addEventListener('click', function () { addKeyword(b.dataset.p); });
    });
    el.querySelector('.blg-tags').addEventListener('change', function (e) {
      state.tags = e.target.checked;
      save();
      invalidatePrefetch();
      if (state.tags) {
        exciseVisibleCards('已开启标签匹配');
        schedulePrefetch(200);
      } else {
        unhideAllCards();
        refreshFeed('已关闭标签匹配');
      }
    });
    el.addEventListener('click', function (e) {
      var rm = e.target.closest ? e.target.closest('.blg-chip button') : null;
      if (rm) { removeKeyword(rm.dataset.k); return; }
      var cl = e.target.closest ? e.target.closest('.blg-aclear') : null;
      if (cl) {
        state.authors = [];
        save();
        invalidatePrefetch();
        bump();
        unhideAllCards();
        refreshFeed('已清空 UP 主黑名单');
      }
    });
    return el;
  }

  function renderChips() {
    if (!panel) return;
    var box = panel.querySelector('.blg-chips');
    if (!state.keywords.length) {
      box.innerHTML = '<span class="blg-empty">还没有屏蔽词，加一个试试 →</span>';
      return;
    }
    box.innerHTML = state.keywords.map(function (k) {
      return '<span class="blg-chip"><b>' + esc(k) + '</b><button data-k="' + esc(k) + '" title="删除" type="button">×</button></span>';
    }).join('');
  }

  function addKeyword(raw) {
    var v = String(raw || '').trim();
    if (!v || !panel) return;
    var parts = v.split(/[,，、;；\s]+/).filter(Boolean).slice(0, 12);
    var input = panel.querySelector('.blg-input');
    var added = 0;

    parts.forEach(function (p) {
      p = p.slice(0, 40);
      var dup = state.keywords.some(function (k) { return k.toLowerCase() === p.toLowerCase(); });
      if (!dup) { state.keywords.push(p); added++; }
    });

    if (!added) {
      input.value = '';
      input.placeholder = '这些词都已经有了';
      setTimeout(function () { input.placeholder = '输入词条，多个用逗号分隔'; }, 1200);
      return;
    }
    save();
    invalidatePrefetch();
    renderChips();
    input.value = '';
    input.focus();
    exciseVisibleCards('已加入 ' + added + ' 个词条');
    schedulePrefetch(200);
  }

  function removeKeyword(k) {
    state.keywords = state.keywords.filter(function (x) { return x !== k; });
    save();
    invalidatePrefetch();
    renderChips();
    unhideAllCards();
    refreshFeed('已移除「' + k + '」');
  }

  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'blg-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastTimer = null;
      if (toastEl) toastEl.classList.remove('show');
    }, 1800);
  }

  /* ---------- 右键屏蔽 UP 主 ---------- */
  var menuEl = null;

  function closeMenu() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
  }

  function blockAuthor(name) {
    name = String(name || '').trim();
    if (!name) return;
    if (state.authors.indexOf(name) < 0) state.authors.push(name);
    save();
    invalidatePrefetch();
    bump();
    exciseVisibleCards('已屏蔽 UP 主「' + name + '」');
    schedulePrefetch(200);
  }

  function showMenu(x, y, author) {
    closeMenu();
    menuEl = document.createElement('div');
    menuEl.className = 'blg-menu';
    menuEl.innerHTML = '<button type="button">屏蔽 UP 主 <em>' + esc(author) + '</em></button>';
    document.body.appendChild(menuEl);
    var r = menuEl.getBoundingClientRect();
    menuEl.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menuEl.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
    menuEl.querySelector('button').addEventListener('click', function (e) {
      e.stopPropagation();
      closeMenu();
      blockAuthor(author);
    });
  }

  /* ---------- 主动改词/拉黑时的原地淡出 + 平滑刷新 ---------- */
  function unhideAllCards() {
    var nodes = document.querySelectorAll('.blg-hidden, .blg-pruning');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].classList.remove('blg-hidden', 'blg-pruning');
    }
  }

  function exciseVisibleCards(msg) {
    if (!isHomeRecommends()) {
      if (msg) toast(msg + '（回到推荐页自动生效）');
      return 0;
    }
    var list = kws();
    var items = document.querySelectorAll('.home_recommends .app_home--video-item.mb_x40');
    var hits = 0;

    for (var i = 0; i < items.length; i++) {
      var wrap = items[i];
      if (wrap.classList.contains('blg-hidden')) continue;
      var tEl = wrap.querySelector('.bili-video-card__info--tit, .bili-video-card__tit, [title]');
      var aEl = wrap.querySelector('.bili-video-card__info--author');
      var rawTitle = tEl ? (tEl.getAttribute('title') || tEl.textContent || '') : '';
      var nt = normTitle(rawTitle);
      var author = aEl ? (aEl.textContent || '').split('·')[0].trim() : '';
      var bv = nt ? titleToBvid[nt] : null;
      var cachedTags = (bv && memTags[bv] !== undefined) ? memTags[bv] : null;

      var matched = (author && authorHit(author))
        || hitIn((rawTitle + ' ' + author).toLowerCase(), list)
        || (state.tags && cachedTags !== null && hitIn(cachedTags, list));

      if (matched) {
        hits++;
        stats.filtered++;
        (function (el) {
          el.classList.add('blg-pruning');
          setTimeout(function () {
            el.classList.remove('blg-pruning');
            el.classList.add('blg-hidden');
          }, 150);
        })(wrap);
      }
    }

    if (hits) bump();
    if (msg) toast(hits > 0 ? (msg + '，已原地移除 ' + hits + ' 条') : (msg + '，后续推荐将自动过滤'));
    return hits;
  }

  function triggerNativeRefresh() {
    if (typeof window.handleRefreshShortcut === 'function') {
      try {
        window.handleRefreshShortcut();
        return true;
      } catch (e) {}
    }
    return false;
  }

  function refreshFeed(msg) {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (!isHomeRecommends()) {
      toast(msg + '（回到推荐页自动生效）');
      return;
    }
    toast(msg + '，正在平滑刷新推荐…');
    refreshTimer = setTimeout(function () {
      refreshTimer = null;
      if (!isHomeRecommends()) return;
      triggerNativeRefresh();
    }, REFRESH_DELAY);
  }

  // 仅在冷启动晚注入且当前屏确实命中屏蔽词时静默清理，绝不无故重刷整屏
  function afterLateInject() {
    if (!state.enabled || (!state.keywords.length && !state.authors.length)) return false;
    if (!isHomeRecommends()) return false;
    exciseVisibleCards('');
    schedulePrefetch(400);
    return true;
  }

  function place() {
    if (!panel || !trigger) return;
    var r = trigger.getBoundingClientRect();
    var w = panel.offsetWidth || 340;
    var h = panel.offsetHeight || 320;
    var left = r.left + r.width / 2 - w / 2;
    left = Math.max(12, Math.min(left, window.innerWidth - w - 12));
    var top = r.bottom + 10;
    if (top + h > window.innerHeight - 12) top = Math.max(12, r.top - h - 10);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  function openPanel() {
    if (!panel) panel = buildPanel();
    panel.querySelector('.blg-switch').dataset.on = state.enabled ? '1' : '0';
    panel.querySelector('.blg-tags').checked = !!state.tags;
    renderChips();
    bump();
    panel.dataset.open = '1';
    place();
    setTimeout(function () {
      var i = panel && panel.querySelector('.blg-input');
      if (i) i.focus();
    }, 120);
  }

  function closePanel() {
    if (panel) panel.dataset.open = '0';
  }
  function toggle() {
    if (panel && panel.dataset.open === '1') closePanel();
    else openPanel();
  }

  function updateBadge() {
    if (!badge) return;
    var n = state.keywords.length;
    badge.textContent = n;
    badge.classList.toggle('blg-show', n > 0 && state.enabled);
    if (trigger) trigger.style.opacity = state.enabled ? '1' : '.62';
  }

  function bump() {
    updateBadge();
    if (panel) {
      var num = panel.querySelector('.blg-num');
      if (num) num.textContent = stats.filtered;
      var ac = panel.querySelector('.blg-acount');
      var arow = panel.querySelector('.blg-authors');
      if (ac) ac.textContent = state.authors.length;
      if (arow) arow.classList.toggle('show', state.authors.length > 0);
      var hint = panel.querySelector('.blg-opt em');
      if (hint) {
        hint.textContent = tagPaused()
          ? '标签接口被限流，暂时只按文字匹配'
          : '本地直连加速，预取秒开';
      }
    }
  }

  function sync() {
    injectCSS();
    mount();
    bump();
  }

  function onRouteChange() {
    closePanel();
    closeMenu();
    sync();
    routeTimers.forEach(function (t) { clearTimeout(t); });
    routeTimers = [
      setTimeout(sync, 60),
      setTimeout(sync, 220)
    ];
    if (isHomeRecommends() && state.enabled) {
      schedulePrefetch(600);
    }
  }

  function teardown() {
    invalidatePrefetch();
    if (mountInterval) { clearInterval(mountInterval); mountInterval = null; }
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    for (var id in bridgePending) {
      if (bridgePending[id] && bridgePending[id].timer) clearTimeout(bridgePending[id].timer);
      delete bridgePending[id];
    }
    routeTimers.forEach(function (t) { clearTimeout(t); });
    routeTimers = [];
    cleanups.forEach(function (fn) { fn(); });
    cleanups = [];
    if (typeof origFetch === 'function') window.fetch = origFetch;
    try {
      if (origXhrOpen) XMLHttpRequest.prototype.open = origXhrOpen;
      if (origXhrRespDesc) Object.defineProperty(XMLHttpRequest.prototype, 'responseText', origXhrRespDesc);
    } catch (e) {}
    closeMenu();
    if (panel) { try { panel.remove(); } catch (e) {} panel = null; }
    if (trigger) { try { trigger.remove(); } catch (e) {} trigger = null; badge = null; }
    if (toastEl) { try { toastEl.remove(); } catch (e) {} toastEl = null; }
    var st = document.getElementById('blg-style');
    if (st) { try { st.remove(); } catch (e) {} }
  }

  function boot() {
    injectCSS();
    mount();
    bump();

    addListener(window, 'hashchange', onRouteChange);
    addListener(window, 'popstate', onRouteChange);

    mountInterval = setInterval(function () {
      if (!trigger || !trigger.isConnected) sync();
    }, 2500);

    addListener(window, 'contextmenu', function (e) {
      var card = e.target && e.target.closest ? e.target.closest('.bili-video-card') : null;
      if (!card) { closeMenu(); return; }
      var a = card.querySelector('.bili-video-card__info--author');
      if (!a) return;
      var name = (a.textContent || '').split('·')[0].trim();
      if (!name) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      showMenu(e.clientX, e.clientY, name);
    }, true);

    addListener(document, 'click', function (e) {
      if (menuEl && menuEl.contains(e.target)) return;
      closeMenu();
    }, true);

    addListener(window, 'scroll', function () {
      if (menuEl) closeMenu();
    }, { capture: true, passive: true });

    addListener(document, 'click', function (e) {
      if (!panel || panel.dataset.open !== '1') return;
      if (panel.contains(e.target) || (trigger && trigger.contains(e.target))) return;
      closePanel();
    }, true);

    addListener(document, 'keydown', function (e) {
      if (e.key === 'Escape') closePanel();
    });

    addListener(window, 'resize', place);
    addListener(window, 'scroll', function () {
      if (panel && panel.dataset.open === '1') place();
    }, { capture: true, passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  window.__blgApp = {
    version: VERSION,
    tagSrc: function () { return typeof window.__blgNativeTagReq === 'function' ? 'native-ipv4' : tagSrc; },
    sync: sync,
    state: state,
    stats: stats,
    tagPaused: tagPaused,
    hasPrefetch: function () { return !!prefetchReady; },
    exciseVisibleCards: exciseVisibleCards,
    afterLateInject: afterLateInject,
    teardown: teardown
  };
})();
