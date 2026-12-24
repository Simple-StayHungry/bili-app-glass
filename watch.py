#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""哔哩哔哩 · 液态玻璃屏蔽词 —— 轻量常驻守护

职责：
  1. B 站大版本覆盖更新 .app 时，自动补回带调试端口的启动包装器并补本地签名
  2. 客户端启动后拉起单实例的 inject.py；稳态下仅用 os.kill(pid, 0) 探测存活，
     不再每 0.5 秒 fork pgrep 或反复连 9333 端口，消除 CPU 与 TIME_WAIT 消耗
  3. 响应启动器图标的 .relaunch / .restart 请求
"""
import fcntl
import os
import socket
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BIN = "/Applications/哔哩哔哩.app/Contents/MacOS/哔哩哔哩"
APP = "/Applications/哔哩哔哩.app"
PORT = os.environ.get("BLG_PORT", "9333")
INJECT_LOG = os.path.join(HERE, "inject.log")
MAX_LOG_BYTES = 512 * 1024

IDLE_POLL = 0.5        # 客户端未打开时的检测间隔（秒）
ACTIVE_POLL = 2.0      # 客户端运行且注入正常时的休眠间隔（秒）
WRAPPER_CHECK_SEC = 300.0  # 每 5 分钟检查一次包装器是否被大版本更新冲掉


def log(*args):
    ts = time.strftime("%H:%M:%S")
    print("[%s] [watch]" % ts, *args, flush=True)


def acquire_single_instance():
    """只允许一个守护实例（文件锁 + 进程检查双保险）。"""
    lock_path = os.path.join(HERE, ".watch.lock")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    fh = os.fdopen(fd, "r+")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("已有守护在运行，本实例退出")
        sys.exit(0)

    try:
        out = subprocess.run(
            ["pgrep", "-f", os.path.join(HERE, "watch.py")],
            capture_output=True, text=True,
        ).stdout
        others = [int(x) for x in out.split() if x.isdigit() and int(x) != os.getpid()]
    except Exception:
        others = []
    if others:
        log("检测到其它守护进程 %s，本实例退出" % others)
        sys.exit(0)

    fh.seek(0)
    fh.truncate()
    fh.write(str(os.getpid()))
    fh.flush()
    return fh


def app_pids():
    try:
        out = subprocess.run(["pgrep", "-f", BIN], capture_output=True, text=True).stdout
        return [int(x) for x in out.split() if x.strip().isdigit()]
    except Exception:
        return []


def pid_alive(pid):
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False


def port_alive():
    s = socket.socket()
    s.settimeout(0.4)
    try:
        s.connect(("127.0.0.1", int(PORT)))
        return True
    except Exception:
        return False
    finally:
        try:
            s.close()
        except Exception:
            pass


WRAPPER = """#!/bin/zsh
# 让 B 站客户端始终带本机调试端口启动，注入才能生效。
# 真正的可执行文件是同目录的 哔哩哔哩-bin。
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/哔哩哔哩-bin" --remote-debugging-port=%s "$@"
"""


def ensure_wrapper():
    """保证客户端主可执行文件是「带端口」的包装器（仅当大版本更新还原为 Mach-O 时补回）。"""
    mac = os.path.join(os.path.dirname(BIN), "")
    real = os.path.join(mac, "哔哩哔哩-bin")
    try:
        with open(BIN, "rb") as f:
            head = f.read(4)
    except Exception:
        return False

    if head[:2] == b"#!":
        return False
    if head not in (b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf",
                    b"\xce\xfa\xed\xfe", b"\xfe\xed\xfa\xce"):
        return False

    try:
        os.replace(BIN, real)
        with open(BIN, "w", encoding="utf-8") as f:
            f.write(WRAPPER % PORT)
        os.chmod(BIN, 0o755)
        log("已为客户端装上「带端口启动」包装器（更新后自动补）")
        resign_app()
        return True
    except Exception as e:
        log("装包装器失败:", str(e)[:120])
        return False


def resign_app():
    """包装脚本会破坏官方签名，用本地临时签名补回来。"""
    try:
        r = subprocess.run(
            ["codesign", "--force", "--deep", "--sign", "-", APP],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60,
        )
        if r.returncode == 0:
            log("已给客户端补上本地签名")
        else:
            log("客户端重新签名失败，退出码 %d" % r.returncode)
    except Exception as e:
        log("客户端重新签名异常:", str(e)[:120])


def signature_ok():
    try:
        return subprocess.run(
            ["codesign", "-v", "--deep", "--strict", APP],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
        ).returncode == 0
    except Exception:
        return False


def launch_app():
    env = dict(os.environ)
    env.pop("ELECTRON_RUN_AS_NODE", None)
    subprocess.Popen(
        [BIN, "--remote-debugging-port=" + PORT],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        env=env,
    )


def kill_app(pids):
    for p in pids:
        try:
            os.kill(p, 15)
        except Exception:
            pass
    for _ in range(30):
        if not app_pids():
            return True
        time.sleep(0.2)
    for p in app_pids():
        try:
            os.kill(p, 9)
        except Exception:
            pass
    time.sleep(0.5)
    return not app_pids()


def wait_port(seconds=12):
    end = time.time() + seconds
    while time.time() < end:
        if port_alive():
            return True
        time.sleep(0.25)
    return False


def trim_log(path):
    try:
        if os.path.exists(path) and os.path.getsize(path) > MAX_LOG_BYTES:
            with open(path, "rb") as f:
                f.seek(-MAX_LOG_BYTES // 2, os.SEEK_END)
                tail = f.read()
            nl = tail.find(b"\n")
            if nl >= 0:
                tail = tail[nl + 1:]
            with open(path, "wb") as f:
                f.write(tail)
    except Exception:
        pass


def spawn_injector():
    trim_log(INJECT_LOG)
    log_fh = open(INJECT_LOG, "a")
    try:
        proc = subprocess.Popen(
            [sys.executable, os.path.join(HERE, "inject.py")],
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    finally:
        log_fh.close()
    log("注入进程已启动 (pid %d)" % proc.pid)
    return proc


def main():
    injector = None
    tracked_pid = None
    injector_tried_for_pid = None
    last_wrapper_check = 0.0
    last_port_probe = 0.0
    flag = os.path.join(HERE, ".relaunch")
    restart_flag = os.path.join(HERE, ".restart")

    log("守护启动，端口 %s" % PORT)
    ensure_wrapper()
    if not app_pids() and not signature_ok():
        resign_app()
    last_wrapper_check = time.monotonic()

    while True:
        now = time.monotonic()

        # 定期检查包装器（每 5 分钟一次，避免频繁跑 codesign）
        if (now - last_wrapper_check) >= WRAPPER_CHECK_SEC:
            last_wrapper_check = now
            ensure_wrapper()
            if not pid_alive(tracked_pid) and not app_pids() and not signature_ok():
                resign_app()

        # 优先用 0 开销的 os.kill(pid, 0) 检查已知客户端进程
        if tracked_pid and not pid_alive(tracked_pid):
            tracked_pid = None
            injector_tried_for_pid = None

        if tracked_pid is None:
            pids = app_pids()
            if pids:
                tracked_pid = pids[0]

        # 启动器图标请求：客户端没开就带通道拉起来
        if os.path.exists(flag):
            try:
                os.remove(flag)
            except Exception:
                pass
            if tracked_pid is None:
                log("收到启动请求，拉起客户端")
                # 先起注入进程，50ms 高频等端口，抢在首屏前连上
                if injector is None or injector.poll() is not None:
                    injector = spawn_injector()
                launch_app()
                wait_port()
                pids = app_pids()
                tracked_pid = pids[0] if pids else None
                injector_tried_for_pid = tracked_pid
                time.sleep(IDLE_POLL)
                continue

        if tracked_pid is None:
            time.sleep(IDLE_POLL)
            continue

        # 用户显式确认重启（客户端在跑但没带调试端口时）
        if os.path.exists(restart_flag):
            try:
                os.remove(restart_flag)
            except Exception:
                pass
            log("收到用户确认，重启一次客户端以启用注入")
            pids = app_pids()
            if kill_app(pids):
                tracked_pid = None
                injector_tried_for_pid = None
                if injector is None or injector.poll() is not None:
                    injector = spawn_injector()
                launch_app()
                if wait_port():
                    pids = app_pids()
                    tracked_pid = pids[0] if pids else None
                    injector_tried_for_pid = tracked_pid
                else:
                    log("端口没起来，稍后重试")
            else:
                log("客户端没退出，跳过")
            time.sleep(IDLE_POLL)
            continue

        # 客户端正在运行：首次发现立刻拉起 inject.py；若后续意外退出，仅在端口存活时重拉
        if injector is None or injector.poll() is not None:
            if injector_tried_for_pid != tracked_pid:
                injector = spawn_injector()
                injector_tried_for_pid = tracked_pid
                last_port_probe = now
            elif (now - last_port_probe) >= 10.0:
                last_port_probe = now
                if port_alive():
                    injector = spawn_injector()

        time.sleep(ACTIVE_POLL)


if __name__ == "__main__":
    _lock = acquire_single_instance()
    try:
        main()
    except KeyboardInterrupt:
        pass
