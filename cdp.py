"""极简但健壮的 CDP 客户端（仅用标准库），支持浏览器级多会话与事件驱动。"""
from collections import deque
import base64
import json
import os
import select
import socket
import struct
import time
import urllib.request

# 本机调试端口不能走系统代理
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_json(url, timeout=5):
    with _OPENER.open(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "ignore"))


def get_browser_ws(port=9333, timeout=3):
    info = http_json("http://127.0.0.1:%d/json/version" % int(port), timeout=timeout)
    ws_url = info.get("webSocketDebuggerUrl")
    if not ws_url:
        raise IOError("missing webSocketDebuggerUrl")
    return ws_url


def list_targets(port=9333, timeout=3):
    return http_json("http://127.0.0.1:%d/json" % int(port), timeout=timeout)


def pick_main_target(targets):
    """选出承载 B 站内容的主页面。"""
    pages = [t for t in targets if t.get("type") == "page"]
    for t in pages:
        u = t.get("url", "")
        if "bilipc.bilibili.com/index.html" in u:
            return t
    for t in pages:
        u = t.get("url", "")
        if "index.html" in u or "#/page" in u:
            return t
    for t in pages:
        if "bilibili.com" in t.get("url", ""):
            return t
    return pages[0] if pages else None


class WS:
    def __init__(self, url, timeout=10):
        assert url.startswith("ws://"), url
        rest = url[5:]
        hostport, _, path = rest.partition("/")
        host, _, port = hostport.partition(":")
        port = int(port or 80)
        self.default_timeout = timeout
        self.sock = socket.create_connection((host, port), timeout=timeout)
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            "GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\n"
            "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (path, hostport, key)
        )
        self.sock.sendall(req.encode())
        buf = b""
        deadline = time.monotonic() + timeout
        while b"\r\n\r\n" not in buf:
            rem = deadline - time.monotonic()
            if rem <= 0:
                self.sock.close()
                raise TimeoutError("handshake timeout")
            self.sock.settimeout(rem)
            chunk = self.sock.recv(4096)
            if not chunk:
                self.sock.close()
                raise ConnectionError("handshake closed")
            buf += chunk
        head, _, tail = buf.partition(b"\r\n\r\n")
        if b"101" not in head.split(b"\r\n")[0]:
            self.sock.close()
            raise IOError("handshake failed: " + head[:200].decode("latin1"))
        self.buf = tail
        self.next_id = 0
        self.events = deque(maxlen=256)
        self._ignored_ids = deque(maxlen=256)
        self._pong_count = 0
        self._closed = False

    def _read_exact(self, n, deadline):
        while len(self.buf) < n:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError("websocket read timeout")
            r, _, _ = select.select([self.sock], [], [], rem)
            if not r:
                raise TimeoutError("websocket read timeout")
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _frame(self, opcode, payload):
        header = bytearray([0x80 | (opcode & 0x0F)])
        ln = len(payload)
        if ln < 126:
            header.append(0x80 | ln)
        elif ln < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", ln)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", ln)
        mask = os.urandom(4)
        header += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def _recv_one_message(self, deadline, return_on_control=False):
        """读取一条完整文本消息（自动拼装分片帧并处理 Ping/Pong/Close）。"""
        fragments = None
        while True:
            b1, b2 = self._read_exact(2, deadline)
            fin = (b1 & 0x80) != 0
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", self._read_exact(2, deadline))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", self._read_exact(8, deadline))[0]
            mask_key = self._read_exact(4, deadline) if masked else None
            payload = self._read_exact(ln, deadline) if ln else b""
            if mask_key is not None and payload:
                payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

            if opcode == 0x9:  # Ping -> 立刻回复 Pong
                try:
                    self._frame(0xA, payload)
                except Exception:
                    pass
                if return_on_control and fragments is None:
                    return None
                continue
            if opcode == 0xA:  # Pong
                self._pong_count += 1
                if return_on_control and fragments is None:
                    return None
                continue
            if opcode == 0x8:  # Close
                try:
                    self._frame(0x8, b"")
                except Exception:
                    pass
                raise ConnectionError("closed by peer")

            if opcode == 0x0:  # Continuation frame
                if fragments is None:
                    continue
                fragments.append(payload)
                if fin:
                    full = b"".join(fragments)
                    fragments = None
                    return full.decode("utf-8", "ignore")
                continue

            if opcode in (0x1, 0x2):
                if fin:
                    return payload.decode("utf-8", "ignore")
                fragments = [payload]
                continue

    def _next_payload(self, method, params=None, session_id=None):
        self.next_id += 1
        mid = self.next_id
        body = {"id": mid, "method": method, "params": params or {}}
        if session_id:
            body["sessionId"] = session_id
        return mid, json.dumps(body).encode("utf-8")

    def send_only(self, method, params=None, session_id=None):
        """发送 CDP 指令但不等待回包，用于极速放行非目标窗口。"""
        mid, data = self._next_payload(method, params=params, session_id=session_id)
        self._ignored_ids.append(mid)
        self._frame(0x1, data)
        return mid

    def call(self, method, params=None, timeout=None, session_id=None):
        tmo = self.default_timeout if timeout is None else timeout
        mid, data = self._next_payload(method, params=params, session_id=session_id)
        self._frame(0x1, data)
        deadline = time.monotonic() + tmo
        while True:
            raw = self._recv_one_message(deadline)
            if raw is None:
                continue
            msg = json.loads(raw)
            msg_id = msg.get("id")
            if msg_id == mid:
                if "error" in msg:
                    raise IOError("%s -> %s" % (method, msg["error"]))
                return msg.get("result", {})
            if msg_id is not None and msg_id in self._ignored_ids:
                continue
            if "method" in msg:
                self.events.append(msg)

    def evaluate(self, expr, await_promise=False, timeout=None, session_id=None):
        r = self.call(
            "Runtime.evaluate",
            {"expression": expr, "returnByValue": True, "awaitPromise": await_promise},
            timeout=timeout,
            session_id=session_id,
        )
        if r.get("exceptionDetails"):
            raise IOError(str(r["exceptionDetails"])[:400])
        return r.get("result", {}).get("value")

    def recv_event(self, timeout=1.0, extra_fds=None):
        """取出一条事件（优先读内存队列，否则阻塞等待至 timeout；extra_fds 就绪或超时返回 None）。"""
        if self.events:
            return self.events.popleft()
        deadline = time.monotonic() + timeout
        watch = [self.sock] + list(extra_fds or [])
        while True:
            if not self.buf:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return None
                r, _, _ = select.select(watch, [], [], rem)
                if not r:
                    return None
                if self.sock not in r:
                    return None
            frame_deadline = time.monotonic() + max(self.default_timeout, 5.0)
            raw = self._recv_one_message(frame_deadline, return_on_control=True)
            if raw is None:
                continue
            msg = json.loads(raw)
            msg_id = msg.get("id")
            if msg_id is not None and msg_id in self._ignored_ids:
                continue
            if "method" in msg:
                return msg

    def ping(self, timeout=5):
        """主动发 WebSocket Ping 检测连接活性，同时保留期间到达的事件。"""
        before = self._pong_count
        self._frame(0x9, b"blg")
        deadline = time.monotonic() + timeout
        while self._pong_count == before:
            raw = self._recv_one_message(deadline, return_on_control=True)
            if raw is None:
                continue
            msg = json.loads(raw)
            msg_id = msg.get("id")
            if msg_id is not None and msg_id in self._ignored_ids:
                continue
            if "method" in msg:
                self.events.append(msg)
        return True

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            self._frame(0x8, b"")
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass
