#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""哔哩哔哩客户端 · 液态玻璃屏蔽词 —— 浏览器级事件驱动注入 + 直连标签桥接

核心能力：
  1. 浏览器级 CDP 单连接（Target.setAutoAttach waitForDebuggerOnStart=False），
     绝不暂停播放器或空白预热窗，冷启动零卡顿、重连免刷新零白屏。
  2. 通过 Runtime.addBinding("__blgNativeTagReq") 把页面标签查询桥接到本地
     tag_service.py（直连 IPv4 10 并发长连接池 + 20,000 条本地磁盘缓存），
     绕过慢代理和浏览器主线程卡顿，整批 24-30 条标签 ~220-330ms 全部核验完毕。
  3. 基于 self-pipe + select() 单线程拥有 CDP socket，工作线程查完毫秒级唤醒回写，
     稳态 0% CPU、0 轮询、0 TIME_WAIT 风暴。
"""
import fcntl
import json
import os
import queue
import re
import sys
import threading
import time
from urllib.parse import urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cdp          # noqa: E402
import tag_service  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("BLG_PORT", "9333"))
ONCE = "--once" in sys.argv
PAYLOAD_PATH = os.path.join(HERE, "payload.js")
LOCK_PATH = os.path.join(HERE, ".inject.lock")
CACHE_PATH = os.path.join(HERE, "tag_cache.json")

BINDING_NAME = "__blgNativeTagReq"
HEARTBEAT_INTERVAL = 30.0
EXIT_GRACE = 25.0


def log(*args):
    ts = time.strftime("%H:%M:%S")
    print("[%s] [glass]" % ts, *args, flush=True)


def acquire_lock():
    """保证同一时间只运行一个常驻 inject.py 实例。"""
    if ONCE:
        return None
    fd = os.open(LOCK_PATH, os.O_CREAT | os.O_RDWR, 0o644)
    fh = os.fdopen(fd, "r+")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        return False
    fh.seek(0)
    fh.truncate()
    fh.write(str(os.getpid()))
    fh.flush()
    return fh


def load_payload():
    with open(PAYLOAD_PATH, encoding="utf-8") as f:
        code = f.read()
    m = re.search(r"\bvar\s+VERSION\s*=\s*(\d+)\s*;", code)
    ver = int(m.group(1)) if m else 1
    return code, ver


def is_blank_url(url):
    return (url or "").strip() in ("", "about:blank")


def is_main_page_url(url):
    """只匹配 B 站桌面客户端主窗口（bilipc.bilibili.com/index.html）。"""
    if not url:
        return False
    try:
        p = urlparse(url)
    except Exception:
        return False
    host = (p.hostname or "").lower()
    if host != "bilipc.bilibili.com":
        return False
    path = p.path or ""
    return path in ("", "/", "/index.html") or path.endswith("/index.html")


def is_home_recommends_hash(h):
    h = (h or "").strip()
    if h in ("", "#", "#/", "#/page", "#/page/", "#/page/home", "#/page/home/"):
        return True
    return h == "#/page/home/recommends" or h.startswith("#/page/home/recommends?")


def setup_tag_binding(bws, sid):
    """为主窗口注册直连标签桥接绑定（免疫 CSP / 代理 / 跨域）。"""
    try:
        bws.call("Runtime.enable", session_id=sid, timeout=5)
        bws.call("Runtime.addBinding", {"name": BINDING_NAME}, session_id=sid, timeout=5)
    except Exception as e:
        log("注册标签桥接失败:", str(e)[:120])


def inject_existing_session(bws, sid, url, payload, payload_ver):
    """向已经打开的主窗口会话注入或无感热更新（绝不触发 Page.reload 白屏）。"""
    setup_tag_binding(bws, sid)

    # 注册新文档预注入，确保之后用户主动刷新时 0ms 生效
    try:
        bws.call(
            "Page.addScriptToEvaluateOnNewDocument",
            {"source": payload},
            session_id=sid,
            timeout=6,
        )
    except Exception as e:
        log("addScript 失败:", str(e)[:120])

    probe_js = (
        "(function(){"
        "  var b = window.__blgApp;"
        "  var hasFeed = false;"
        "  try {"
        "    var es = performance.getEntriesByType('resource');"
        "    for (var i = 0; i < es.length; i++) {"
        "      if (es[i].name && es[i].name.indexOf('feed/rcmd') >= 0) { hasFeed = true; break; }"
        "    }"
        "  } catch (e) {}"
        "  return {"
        "    hasBlg: !!b,"
        "    ver: b ? (b.version || 1) : 0,"
        "    hash: location.hash || '',"
        "    hasFeed: hasFeed,"
        "    cards: document.querySelectorAll('.bili-video-card').length"
        "  };"
        "})()"
    )
    info = bws.evaluate(probe_js, session_id=sid, timeout=6) or {}
    has_blg = bool(info.get("hasBlg"))
    cur_ver = int(info.get("ver") or 0)
    cur_hash = info.get("hash") or ""

    if has_blg and cur_ver == payload_ver:
        bws.evaluate("window.__blgApp && window.__blgApp.sync()", session_id=sid, timeout=5)
        log("已静默重连（插件已在运行 v%d，免刷新）: %s" % (cur_ver, url[:80]))
        return

    bws.evaluate(payload, session_id=sid, timeout=8)

    if has_blg:
        log("已无感热更新插件 v%d -> v%d（免刷新）: %s" % (cur_ver, payload_ver, url[:80]))
        return

    if is_home_recommends_hash(cur_hash) and (info.get("hasFeed") or (info.get("cards") or 0) > 0):
        try:
            bws.evaluate(
                "window.__blgApp && window.__blgApp.afterLateInject && window.__blgApp.afterLateInject()",
                session_id=sid,
                timeout=5,
            )
            log("首次补注入完成（已按需清理当前屏，无白屏）: %s" % url[:80])
        except Exception as e:
            log("补注入后检查异常:", str(e)[:120])
    else:
        log("已注入（首屏未请求或非推荐页，免刷新）: %s" % url[:80])


def run_browser_session(bws, payload, payload_ver, tag_svc=None):
    """在一个浏览器级 CDP 连接内持续处理目标事件与直连标签桥接请求。"""
    sessions = {}          # session_id -> {"target_id": tid, "url": url}
    target_to_session = {} # target_id -> session_id
    reply_q = queue.Queue()
    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)

    def wake_loop():
        try:
            os.write(wake_w, b"x")
        except OSError:
            pass

    def drain_wake():
        try:
            while os.read(wake_r, 1024):
                pass
        except OSError:
            pass

    def flush_replies():
        drain_wake()
        while True:
            try:
                sid, req_id, tags_map, st = reply_q.get_nowait()
            except queue.Empty:
                break
            if sid not in sessions:
                continue
            expr = "window.__blgNativeTagRes && window.__blgNativeTagRes(%s,%s,%s)" % (
                json.dumps(req_id),
                json.dumps(tags_map, ensure_ascii=False, separators=(",", ":")),
                json.dumps(st, ensure_ascii=False, separators=(",", ":")),
            )
            try:
                bws.send_only(
                    "Runtime.evaluate",
                    {"expression": expr, "returnByValue": False},
                    session_id=sid,
                )
            except Exception as e:
                log("回写标签结果失败:", str(e)[:120])

    def handle_binding(sid, params):
        if params.get("name") != BINDING_NAME or tag_svc is None:
            return
        try:
            req = json.loads(params.get("payload") or "{}")
        except Exception:
            return
        req_id = req.get("id")
        bvids = req.get("bvids") or []
        budget = float(req.get("budgetSec") or 2.4)
        budget = max(0.3, min(budget, 4.0))

        def _worker():
            try:
                tags_map, st = tag_svc.fetch_batch(bvids, budget_sec=budget)
            except Exception:
                tags_map, st = {}, {"ms": 0, "hit": 0, "fetched": 0, "miss": len(bvids)}
            reply_q.put((sid, req_id, tags_map, st))
            wake_loop()

        threading.Thread(target=_worker, daemon=True).start()

    def detach(sid):
        info = sessions.pop(sid, None)
        if info:
            if target_to_session.get(info["target_id"]) == sid:
                target_to_session.pop(info["target_id"], None)
        try:
            bws.send_only("Target.detachFromTarget", {"sessionId": sid})
        except Exception:
            pass

    def handle_attached(params):
        sid = params.get("sessionId")
        tinfo = params.get("targetInfo") or {}
        tid = tinfo.get("targetId", "")
        ttype = tinfo.get("type", "")
        url = tinfo.get("url", "")
        waiting = bool(params.get("waitingForDebugger"))
        resumed = False

        def resume_now():
            nonlocal resumed
            if waiting and not resumed and sid:
                resumed = True
                bws.send_only("Runtime.runIfWaitingForDebugger", session_id=sid)

        if not sid:
            return

        try:
            # 仅处理已明确进入主页面的窗口；播放器、空白预热窗等立刻放行并断开，绝不阻塞
            if ttype != "page" or not is_main_page_url(url):
                resume_now()
                bws.send_only("Target.detachFromTarget", {"sessionId": sid})
                return

            existing_sid = target_to_session.get(tid)
            if existing_sid and existing_sid in sessions:
                if existing_sid != sid:
                    resume_now()
                    bws.send_only("Target.detachFromTarget", {"sessionId": sid})
                return

            sessions[sid] = {"target_id": tid, "url": url}
            target_to_session[tid] = sid
            resume_now()

            inject_existing_session(bws, sid, url, payload, payload_ver)
        except Exception as e:
            log("会话处理异常:", url[:60], "|", str(e)[:120])
            detach(sid)
        finally:
            try:
                resume_now()
            except Exception:
                pass

    def handle_event(ev):
        method = ev.get("method")
        params = ev.get("params") or {}

        if method == "Runtime.bindingCalled":
            handle_binding(ev.get("sessionId"), params)
            return

        if method == "Target.attachedToTarget":
            handle_attached(params)
            return

        if method == "Target.detachedFromTarget":
            sid = params.get("sessionId")
            info = sessions.pop(sid, None)
            if info and target_to_session.get(info["target_id"]) == sid:
                target_to_session.pop(info["target_id"], None)
            return

        if method == "Target.targetInfoChanged":
            tinfo = params.get("targetInfo") or {}
            tid = tinfo.get("targetId", "")
            ttype = tinfo.get("type", "")
            url = tinfo.get("url", "")
            sid = target_to_session.get(tid)
            if sid and sid in sessions:
                sessions[sid]["url"] = url
                if url and not is_main_page_url(url):
                    detach(sid)
            elif ttype == "page" and is_main_page_url(url) and tid not in target_to_session:
                try:
                    bws.call(
                        "Target.attachToTarget",
                        {"targetId": tid, "flatten": True},
                        timeout=5,
                    )
                except Exception as e:
                    log("补挂载主窗口失败:", str(e)[:120])

    try:
        # 1. 开启非暂停自动挂载 + 目标发现（绝不阻塞任何窗口）
        try:
            bws.call(
                "Target.setAutoAttach",
                {
                    "autoAttach": True,
                    "waitForDebuggerOnStart": False,
                    "flatten": True,
                    "filter": [{"type": "page", "exclude": False}],
                },
                timeout=5,
            )
        except Exception:
            bws.call(
                "Target.setAutoAttach",
                {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True},
                timeout=5,
            )
        bws.call("Target.setDiscoverTargets", {"discover": True}, timeout=5)

        # 2. 排空已有事件
        while bws.events:
            handle_event(bws.events.popleft())

        # 3. 兜底挂载当前已存在的主窗口
        res = bws.call("Target.getTargets", timeout=5)
        for tinfo in res.get("targetInfos") or []:
            tid = tinfo.get("targetId", "")
            if tinfo.get("type") == "page" and is_main_page_url(tinfo.get("url", "")) and tid not in target_to_session:
                att = bws.call("Target.attachToTarget", {"targetId": tid, "flatten": True}, timeout=5)
                while bws.events:
                    handle_event(bws.events.popleft())
                new_sid = att.get("sessionId")
                if new_sid and new_sid not in sessions and tid not in target_to_session:
                    handle_attached({
                        "sessionId": new_sid,
                        "targetInfo": tinfo,
                        "waitingForDebugger": False,
                    })

        if ONCE:
            return "once"

        # 4. 事件驱动主循环：同时监听 CDP socket 与标签结果自管道
        last_hb = time.monotonic()
        last_wall = time.time()
        payload_mtime = os.path.getmtime(PAYLOAD_PATH)

        while True:
            flush_replies()
            ev = bws.recv_event(timeout=15.0, extra_fds=[wake_r])
            if ev is not None:
                handle_event(ev)
                flush_replies()
                continue

            flush_replies()
            now_mono = time.monotonic()
            now_wall = time.time()
            slept_gap = (now_wall - last_wall) > 25.0
            last_wall = now_wall

            try:
                cur_mtime = os.path.getmtime(PAYLOAD_PATH)
            except OSError:
                cur_mtime = payload_mtime
            if cur_mtime != payload_mtime:
                payload_mtime = cur_mtime
                payload, payload_ver = load_payload()
                for sid, rec in list(sessions.items()):
                    if is_main_page_url(rec.get("url", "")):
                        try:
                            inject_existing_session(bws, sid, rec["url"], payload, payload_ver)
                        except Exception:
                            detach(sid)

            if slept_gap or (now_mono - last_hb) >= HEARTBEAT_INTERVAL:
                last_hb = now_mono
                bws.call("Browser.getVersion", timeout=5)
                while bws.events:
                    handle_event(bws.events.popleft())
                if tag_svc is not None:
                    tag_svc.save_cache(force=False)
    finally:
        for fd in (wake_r, wake_w):
            try:
                os.close(fd)
            except OSError:
                pass


def main():
    lock_fh = acquire_lock()
    if lock_fh is False:
        return 0

    payload, payload_ver = load_payload()
    tag_svc = None if ONCE else tag_service.TagService(CACHE_PATH, pool_size=10)
    if tag_svc is not None:
        tag_svc.warm_up(6)

    boot_at = time.monotonic()
    dead_since = None

    try:
        while True:
            try:
                ws_url = cdp.get_browser_ws(PORT, timeout=2)
            except Exception:
                if ONCE:
                    log("未检测到调试端口 %d" % PORT)
                    return 1
                now = time.monotonic()
                if dead_since is None:
                    dead_since = now
                elif (now - dead_since) > EXIT_GRACE:
                    log("客户端已退出，注入进程结束")
                    return 0
                time.sleep(0.05 if (now - boot_at) < 5.0 else 0.5)
                continue

            dead_since = None
            bws = None
            try:
                bws = cdp.WS(ws_url, timeout=8)
                payload, payload_ver = load_payload()
                if tag_svc is not None:
                    tag_svc.warm_up(4)
                status = run_browser_session(bws, payload, payload_ver, tag_svc=tag_svc)
                if status == "once":
                    return 0
            except KeyboardInterrupt:
                return 0
            except Exception as e:
                log("浏览器通道断开，准备静默重连:", str(e)[:120])
                time.sleep(0.4)
            finally:
                if bws is not None:
                    bws.close()
    finally:
        if tag_svc is not None:
            tag_svc.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
