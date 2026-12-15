from __future__ import annotations

import base64
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import urllib.request
from urllib.parse import parse_qs, urlparse

def resolve_chrome_path() -> Path:
    env_path = os.environ.get("CHROME_PATH")
    if env_path:
        return Path(env_path)

    candidates: list[Path] = []
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        candidates.append(Path(local_app_data) / "Google" / "Chrome" / "Application" / "chrome.exe")

    candidates.extend([
        Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
    ])

    for cmd in ("chrome", "google-chrome", "chromium"):
        found = shutil.which(cmd)
        if found:
            candidates.append(Path(found))

    for candidate in candidates:
        if candidate.exists():
            return candidate

    return candidates[0] if candidates else Path("chrome")


CHROME_PATH = resolve_chrome_path()
EXT_DIR = Path(__file__).resolve().parent.parent


def find_free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class CDPClient:
    """Pure Python stdlib WebSocket CDP client supporting sessions and concurrent events."""

    def __init__(self, ws_url: str) -> None:
        u = urlparse(ws_url)
        self._sock = socket.create_connection((u.hostname, u.port), timeout=15)
        self._sock.settimeout(None)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {u.path} HTTP/1.1\r\n"
            f"Host: {u.netloc}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self._sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket handshake failed")
            buf += chunk
        header_end = buf.index(b"\r\n\r\n") + 4
        self._recv_buf = bytearray(buf[header_end:])

        self._send_lock = threading.Lock()
        self._next_id = 1
        self._pending: dict[int, queue.Queue] = {}
        self._pending_lock = threading.Lock()
        self._event_handlers: list = []
        self._event_queue: queue.Queue = queue.Queue()
        self._closed = False
        self._dispatch_thread = threading.Thread(target=self._dispatch_loop, daemon=True)
        self._dispatch_thread.start()
        self._reader_thread = threading.Thread(target=self._read_loop, daemon=True)
        self._reader_thread.start()

    def add_event_handler(self, fn) -> None:
        self._event_handlers.append(fn)

    def _recv_exact(self, n: int) -> bytes:
        out = bytearray()
        if self._recv_buf:
            take = min(n, len(self._recv_buf))
            out.extend(self._recv_buf[:take])
            del self._recv_buf[:take]
        while len(out) < n:
            chunk = self._sock.recv(n - len(out))
            if not chunk:
                raise EOFError("WebSocket closed")
            out.extend(chunk)
        return bytes(out)

    def _send_frame(self, opcode: int, data: bytes) -> None:
        mask = os.urandom(4)
        header = bytearray([0x80 | opcode])
        length = len(data)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack(">H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack(">Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        with self._send_lock:
            self._sock.sendall(bytes(header) + masked)

    def _read_frame(self) -> tuple[int, bytes]:
        fragments = bytearray()
        final_opcode = None
        while True:
            b1, b2 = self._recv_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._recv_exact(8))[0]
            mask = self._recv_exact(4) if masked else b""
            payload = self._recv_exact(length)
            if masked:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))

            if opcode == 0x9:  # ping
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode == 0x8:  # close
                return 0x8, b""

            if final_opcode is None:
                final_opcode = opcode
            fragments.extend(payload)
            if fin:
                return final_opcode, bytes(fragments)

    def _dispatch_loop(self) -> None:
        while not self._closed:
            try:
                msg = self._event_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            for handler in list(self._event_handlers):
                try:
                    handler(msg)
                except Exception as exc:
                    print("[CDP event handler error]", exc)

    def _read_loop(self) -> None:
        try:
            while not self._closed:
                opcode, payload = self._read_frame()
                if opcode == 0x8:
                    break
                if opcode != 0x1:
                    continue
                msg = json.loads(payload.decode("utf-8"))
                if "id" in msg:
                    with self._pending_lock:
                        q = self._pending.pop(msg["id"], None)
                    if q is not None:
                        q.put(msg)
                else:
                    self._event_queue.put(msg)
        except Exception as exc:
            if not self._closed:
                print("[CDP _read_loop error]", exc)

    def call(self, method: str, params: dict | None = None, session_id: str | None = None, timeout: float = 20.0) -> dict:
        with self._pending_lock:
            req_id = self._next_id
            self._next_id += 1
            q: queue.Queue = queue.Queue()
            self._pending[req_id] = q

        payload: dict = {"id": req_id, "method": method, "params": params or {}}
        if session_id:
            payload["sessionId"] = session_id

        self._send_frame(0x1, json.dumps(payload).encode("utf-8"))
        resp = q.get(timeout=timeout)
        if "error" in resp:
            raise RuntimeError(f"CDP {method} failed: {resp['error']}")
        return resp.get("result", {})

    def close(self) -> None:
        self._closed = True
        try:
            self._sock.close()
        except Exception as exc:
            if not self._closed:
                print("[CDP _read_loop error]", exc)


def eval_js(cdp: CDPClient, session_id: str, expression: str) -> object:
    res = cdp.call(
        "Runtime.evaluate",
        {
            "expression": expression,
            "awaitPromise": True,
            "returnByValue": True,
        },
        session_id=session_id,
    )
    if "exceptionDetails" in res:
        raise AssertionError(f"JS Exception: {json.dumps(res['exceptionDetails'], ensure_ascii=False)}")
    return res.get("result", {}).get("value")


def wait_until(predicate, timeout: float = 12.0, interval: float = 0.15, err_msg: str = "Timed out"):
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            val = predicate()
            if val:
                return val
        except Exception as exc:
            last_err = exc
        time.sleep(interval)
    if last_err:
        raise AssertionError(f"{err_msg}: {last_err}")
    raise AssertionError(err_msg)


class MockMediaServer:
    """Local HTTP server serving fake image/video bytes for real chrome.downloads tests."""

    def __init__(self) -> None:
        self.fail_once_paths: set[str] = set()
        self.fail_always_paths: set[str] = set()
        self.stall_once_paths: set[str] = set()
        self.stall_body_once_paths: set[str] = set()
        self._stall_events: list[threading.Event] = []
        self.requested_paths: list[str] = []
        parent = self

        def find_matched_path(path_set: set[str], path_only: str, query: str) -> str | None:
            if path_only in path_set:
                return path_only
            fmt_vals = parse_qs(query).get("format")
            if fmt_vals and fmt_vals[0]:
                candidate = f"{path_only}.{fmt_vals[0].lower()}"
                if candidate in path_set:
                    return candidate
            return None

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                parsed_req = urlparse(self.path)
                path_only = parsed_req.path
                query = parsed_req.query
                parent.requested_paths.append(self.path)

                stall_key = find_matched_path(parent.stall_once_paths, path_only, query)
                if stall_key:
                    parent.stall_once_paths.discard(stall_key)
                    ev = threading.Event()
                    parent._stall_events.append(ev)
                    ev.wait(timeout=25.0)
                stall_body_key = find_matched_path(parent.stall_body_once_paths, path_only, query)
                if stall_body_key:
                    parent.stall_body_once_paths.discard(stall_body_key)
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", "1000")
                    self.end_headers()
                    try:
                        self.wfile.write(b"PARTIAL123")
                        self.wfile.flush()
                    except Exception:
                        return
                    ev = threading.Event()
                    parent._stall_events.append(ev)
                    ev.wait(timeout=25.0)
                    return
                if find_matched_path(parent.fail_always_paths, path_only, query):
                    self.send_response(500)
                    self.send_header("Content-Type", "text/plain")
                    self.end_headers()
                    self.wfile.write(b"MOCK_PERSISTENT_ERROR")
                    return
                fail_once_key = find_matched_path(parent.fail_once_paths, path_only, query)
                if fail_once_key:
                    parent.fail_once_paths.discard(fail_once_key)
                    self.send_response(500)
                    self.send_header("Content-Type", "text/plain")
                    self.end_headers()
                    self.wfile.write(b"MOCK_TRANSIENT_ERROR")
                    return

                if "tag=forbidden" in self.path:
                    self.send_response(403)
                    self.send_header("Content-Type", "text/plain")
                    self.end_headers()
                    self.wfile.write(b"FORBIDDEN_TAG_PARAM")
                    return

                if path_only == "/video.twimg.com/hls/master.m3u8":
                    ctype = "application/vnd.apple.mpegurl"
                    body = (
                        "#EXTM3U\n"
                        "#EXT-X-STREAM-INF:BANDWIDTH=450000,RESOLUTION=480x270\n"
                        "270p.m3u8\n"
                        "#EXT-X-STREAM-INF:BANDWIDTH=2176000,RESOLUTION=1280x720\n"
                        "720p.m3u8\n"
                    ).encode("utf-8")
                elif path_only == "/video.twimg.com/hls/720p.m3u8":
                    ctype = "application/vnd.apple.mpegurl"
                    body = (
                        "#EXTM3U\n"
                        "#EXT-X-TARGETDURATION:4\n"
                        '#EXT-X-MAP:URI="init.mp4"\n'
                        "#EXTINF:4.0,\n"
                        "seg1.m4s\n"
                        "#EXTINF:4.0,\n"
                        "seg2.m4s\n"
                        "#EXT-X-ENDLIST\n"
                    ).encode("utf-8")
                elif path_only == "/video.twimg.com/hls/init.mp4":
                    ctype = "video/mp4"
                    body = b"INIT_BYTES|"
                elif path_only == "/video.twimg.com/hls/seg1.m4s":
                    ctype = "video/iso.segment"
                    body = b"SEG1_BYTES|"
                elif path_only == "/video.twimg.com/hls/seg2.m4s":
                    ctype = "video/iso.segment"
                    body = b"SEG2_BYTES"
                elif path_only == "/video.twimg.com/vid/tag_blocked.mp4":
                    ctype = "video/mp4"
                    body = b"FAKE_VIDEO_BYTES:CLEAN_TAG_BYPASS"
                elif "/video.twimg.com/" in self.path:
                    ctype = "video/mp4"
                    body = f"FAKE_VIDEO_BYTES:{self.path}".encode("utf-8")
                elif "format=webp" in self.path or self.path.endswith(".webp"):
                    ctype = "image/webp"
                    body = f"FAKE_IMAGE_BYTES:{self.path}".encode("utf-8")
                elif "format=png" in self.path or self.path.endswith(".png"):
                    ctype = "image/png"
                    body = f"FAKE_IMAGE_BYTES:{self.path}".encode("utf-8")
                else:
                    ctype = "image/jpeg"
                    body = f"FAKE_IMAGE_BYTES:{self.path}".encode("utf-8")

                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args) -> None:
                pass

        class QuietThreadingHTTPServer(ThreadingHTTPServer):
            def handle_error(self, request, client_address) -> None:
                pass

        self._server = QuietThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> MockMediaServer:
        self._thread.start()
        return self

    def release_stalls(self) -> None:
        for ev in self._stall_events:
            ev.set()

    def __exit__(self, exc_type, exc, tb) -> None:
        self.release_stalls()
        self._server.shutdown()
        self._server.server_close()


def build_mock_x_profile_html(handle: str, mode: str = "default", media_base_url: str = "") -> str:
    return f"""<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>@{handle} / X</title></head>
<body>
  <div id="app">
    <h1 id="profile-title">@{handle}</h1>
    <div id="timeline"></div>
  </div>
  <script>
    window.__runProfileFetch = async function(targetHandle, variant) {{
      const h = targetHandle || "{handle}";
      const v = variant || "{mode}";
      if (v === "second") {{
        await fetch(`/i/api/graphql/mockHash2/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash2/UserMedia?variables=${{encodeURIComponent(JSON.stringify({{userId: "9002", count: 20}}))}}`);
        return "second_done";
      }}
      if (v === "third") {{
        await fetch(`/i/api/graphql/mockHash3/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash3/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9003", count: 20}}))}}`);
        return "third_done";
      }}
      if (v === "retry") {{
        await fetch(`/i/api/graphql/mockHash4/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash4/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9004", count: 20}}))}}`);
        return "retry_done";
      }}
      if (v === "video_cases") {{
        await fetch(`/i/api/graphql/mockHash5/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash5/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9005", count: 20}}))}}`);
        return "video_cases_done";
      }}
      if (v === "fiber_only") {{
        // Intentionally NO GraphQL calls; render video player with __reactFiber$ and direct <video src>
        const tl = document.getElementById("timeline");
        tl.innerHTML = `
          <article data-testid="tweet" id="art-fiber">
            <a href="/${{h}}/status/1800000000000000961"><time datetime="2026-11-11T02:11:11.000Z"></time></a>
            <div data-testid="tweetText">파이버추출영상</div>
            <div data-testid="videoPlayer" id="vp-fiber"><video src="blob:https://x.com/mock-blob-1"></video></div>
          </article>
          <article data-testid="tweet" id="art-dom-vid">
            <a href="/${{h}}/status/1800000000000000962"><time datetime="2026-11-11T02:11:11.000Z"></time></a>
            <div data-testid="tweetText">직접비디오태그</div>
            <div data-testid="videoComponent"><video src="{media_base_url}/video.twimg.com/tweet_video/dom_direct_gif.mp4"></video></div>
          </article>
        `;
        const vp = document.getElementById("vp-fiber");
        vp["__reactFiber$test123"] = {{
          memoizedProps: {{
            videoInfo: {{
              variants: [
                {{ bitrate: 256000, content_type: "video/mp4", url: "{media_base_url}/video.twimg.com/vid/fiber_256k.mp4" }},
                {{ bitrate: 832000, content_type: "video/mp4", url: "{media_base_url}/video.twimg.com/vid/fiber_832k.mp4" }}
              ]
            }}
          }},
          return: null
        }};
        return "fiber_only_done";
      }}
      if (v === "renamed_op") {{
        await fetch(`/i/api/graphql/mockHash6/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash6/UserMediaV2?variables=${{encodeURIComponent(JSON.stringify({{userId: "9006", count: 20}}))}}`);
        return "renamed_op_done";
      }}
      if (v === "textless") {{
        await fetch(`/i/api/graphql/mockHash7/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash7/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9007", count: 20}}))}}`);
        const tl = document.getElementById("timeline");
        tl.innerHTML = `
          <article data-testid="tweet">
            <a href="/${{h}}/status/1800000000000000974"><time datetime="2026-11-12T03:04:05.000Z"></time></a>
            <div data-testid="tweetPhoto"><img src="{media_base_url}/pbs.twimg.com/media/mock_textless_dom_974?format=webp&name=medium" /></div>
          </article>
        `;
        return "textless_done";
      }}
      if (v === "reply_owner") {{
        await fetch(`/i/api/graphql/mockHash8/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        if (location.pathname.includes("/status/1800000000000000980")) {{
          await fetch(`/i/api/graphql/mockHash8/TweetDetail?variables=${{encodeURIComponent(JSON.stringify({{focalTweetId: "1800000000000000980"}}))}}`);
        }}
        return "reply_owner_done";
      }}
      if (v === "multi_media") {{
        await fetch(`/i/api/graphql/mockHash9/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash9/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9009", count: 20}}))}}`);
        await fetch(`/i/api/graphql/mockHash9/UserMedia?variables=${{encodeURIComponent(JSON.stringify({{userId: "9009", count: 20}}))}}`);
        const tl = document.getElementById("timeline");
        tl.innerHTML = `
          <article data-testid="tweet" id="art-mm-dom">
            <a href="/${{h}}/status/1800000000000000993"><time datetime="2026-11-12T03:04:05.000Z"></time></a>
            <div data-testid="tweetText">DOM3종혼합</div>
            <div data-testid="tweetPhoto"><img src="{media_base_url}/pbs.twimg.com/media/mock_mm_dom1.jpg?format=jpg&name=small" /></div>
            <div data-testid="tweetPhoto" style="background-image: url('{media_base_url}/pbs.twimg.com/media/mock_mm_dom2.png?format=png&name=small');"></div>
            <div data-testid="tweetPhoto"><img id="lazy-dom-img" src="" /></div>
          </article>
          <article data-testid="tweet" id="art-mm-vid">
            <a href="/${{h}}/status/1800000000000000994"><time datetime="2026-11-11T02:11:11.000Z"></time></a>
            <div data-testid="tweetText">다중영상파이버</div>
            <div data-testid="videoPlayer" id="vp-mm-1"><video src="blob:https://x.com/mock-blob-a"></video></div>
            <div data-testid="videoPlayer" id="vp-mm-2"><video src="blob:https://x.com/mock-blob-b"></video></div>
          </article>
        `;
        const vp1 = document.getElementById("vp-mm-1");
        vp1["__reactFiber$multi1"] = {{
          memoizedProps: {{
            videoInfo: {{
              variants: [
                {{ bitrate: 832000, content_type: "video/mp4", url: "{media_base_url}/video.twimg.com/vid/mm_vid_a.mp4" }}
              ]
            }}
          }},
          return: null
        }};
        const vp2 = document.getElementById("vp-mm-2");
        vp2["__reactFiber$multi2"] = {{
          memoizedProps: {{
            videoInfo: {{
              variants: [
                {{ bitrate: 1200000, content_type: "video/mp4", url: "{media_base_url}/video.twimg.com/vid/mm_vid_b.mp4" }}
              ]
            }}
          }},
          return: null
        }};
        setTimeout(() => {{
          const lazy = document.getElementById("lazy-dom-img");
          if (lazy) lazy.src = "{media_base_url}/pbs.twimg.com/media/mock_mm_dom3.jpg?format=jpg&name=small";
        }}, 550);
        return "multi_media_done";
      }}
      if (v === "permtest") {{
        await fetch(`/i/api/graphql/mockHash10/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash10/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9010", count: 20}}))}}`);
        return "permtest_done";
      }}
      if (v === "stalltest") {{
        await fetch(`/i/api/graphql/mockHash11/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
        await fetch(`/i/api/graphql/mockHash11/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9011", count: 20}}))}}`);
        return "stalltest_done";
      }}
      await fetch(`/i/api/graphql/mockHash1/UserByScreenName?variables=${{encodeURIComponent(JSON.stringify({{screen_name: h}}))}}`);
      await fetch(`/i/api/graphql/mockHash1/UserTweets?variables=${{encodeURIComponent(JSON.stringify({{userId: "9001", count: 20}}))}}`);

      // Also inject a DOM-only hydrated tweet with name=small (plus one duplicate already in GraphQL!)
      const tl = document.getElementById("timeline");
      tl.innerHTML = `
        <article data-testid="tweet">
          <a href="/${{h}}/status/1800000000000000001"><time datetime="2026-11-11T02:11:11.000Z"></time></a>
          <div data-testid="tweetText">첫번째 단일 사진 테스트</div>
          <div data-testid="tweetPhoto"><img src="{media_base_url}/pbs.twimg.com/media/mock_single_01.jpg?format=jpg&name=small" /></div>
        </article>
        <article data-testid="tweet">
          <a href="/${{h}}/status/1800000000000000099"><time datetime="2026-11-12T03:04:05.000Z"></time></a>
          <div data-testid="tweetText">DOM 폴백 전용 사진</div>
          <div data-testid="tweetPhoto"><img src="{media_base_url}/pbs.twimg.com/media/mock_dom_only_99?format=webp&name=medium" /></div>
        </article>
      `;
      return "default_done";
    }};
    setTimeout(() => {{
      window.__runProfileFetch("{handle}", "{mode}");
    }}, 250);
  </script>
</body>
</html>"""


def make_local_twitter_ts(year: int, month: int, day: int, hour: int, minute: int, second: int) -> str:
    local_dt = datetime(year, month, day, hour, minute, second).astimezone(timezone.utc)
    return local_dt.strftime("%a %b %d %H:%M:%S +0000 %Y")


def build_graphql_payloads(media_base_url: str) -> dict[str, dict]:
    ts_exact = make_local_twitter_ts(2026, 11, 11, 11, 11, 11)
    ts_multi = make_local_twitter_ts(2026, 11, 11, 12, 30, 45)
    ts_vid = make_local_twitter_ts(2026, 11, 11, 13, 0, 0)
    ts_gif = make_local_twitter_ts(2026, 11, 11, 14, 0, 0)
    ts_rt = make_local_twitter_ts(2026, 11, 11, 15, 0, 0)
    ts_third = make_local_twitter_ts(2026, 11, 11, 11, 11, 11)
    ts_textless_multi = make_local_twitter_ts(2026, 11, 11, 12, 0, 0)
    ts_vid_reply = make_local_twitter_ts(2026, 11, 11, 11, 11, 13)

    return {
        "UserByScreenName:test_artist": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9001",
                        "core": {"screen_name": "test_artist"},
                    }
                }
            }
        },
        "UserTweets:9001": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9001",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000001",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000001",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "test_artist"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": '첫번째 <단일>: "사진" / 테스트 https://t.co/abc123',
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_001",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_single_01.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000002",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000002",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"legacy": {"screen_name": "test_artist"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_multi,
                                                                    "full_text": "여러장세트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_002_a",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_multi_1.jpg",
                                                                            },
                                                                            {
                                                                                "media_key": "3_002_b",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_multi_2.png",
                                                                            },
                                                                            {
                                                                                "media_key": "3_002_c",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_multi_3.jpg",
                                                                            },
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000003",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000003",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "test_artist"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_vid,
                                                                    "full_text": "고화질영상",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "7_003",
                                                                                "type": "video",
                                                                                "video_info": {
                                                                                    "variants": [
                                                                                        {
                                                                                            "bitrate": 432000,
                                                                                            "content_type": "video/mp4",
                                                                                            "url": f"{media_base_url}/video.twimg.com/vid/low.mp4",
                                                                                        },
                                                                                        {
                                                                                            "bitrate": 2176000,
                                                                                            "content_type": "video/mp4",
                                                                                            "url": f"{media_base_url}/video.twimg.com/vid/high.mp4",
                                                                                        },
                                                                                    ]
                                                                                },
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000004",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000004",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "test_artist"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_gif,
                                                                    "full_text": "움짤GIF",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "16_004",
                                                                                "type": "animated_gif",
                                                                                "video_info": {
                                                                                    "variants": [
                                                                                        {
                                                                                            "bitrate": 0,
                                                                                            "content_type": "video/mp4",
                                                                                            "url": f"{media_base_url}/video.twimg.com/tweet_video/anim.mp4",
                                                                                        }
                                                                                    ]
                                                                                },
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000005",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000005",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "test_artist"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_rt,
                                                                    "full_text": "RT @orig_creator: 리트윗원본글",
                                                                    "retweeted_status_result": {
                                                                        "result": {
                                                                            "__typename": "Tweet",
                                                                            "rest_id": "1790000000000000555",
                                                                            "core": {
                                                                                "user_results": {
                                                                                    "result": {"core": {"screen_name": "orig_creator"}}
                                                                                }
                                                                            },
                                                                            "legacy": {
                                                                                "created_at": ts_rt,
                                                                                "full_text": "리트윗원본글 https://t.co/rtlink",
                                                                                "extended_entities": {
                                                                                    "media": [
                                                                                        {
                                                                                            "media_key": "3_555",
                                                                                            "type": "photo",
                                                                                            "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_retweet_555.jpg",
                                                                                        }
                                                                                    ]
                                                                                },
                                                                            },
                                                                        }
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "promoted-tweet-999",
                                                "content": {
                                                    "itemContent": {
                                                        "promotedMetadata": {"impressionId": "ad1"},
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000777",
                                                                "legacy": {
                                                                    "created_at": ts_rt,
                                                                    "full_text": "광고트윗",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_777",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_promoted_777.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        },
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000006",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000006",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "test_artist"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_rt,
                                                                    "full_text": "인용글만있고내미디어없음",
                                                                    "quoted_status_result": {
                                                                        "result": {
                                                                            "__typename": "Tweet",
                                                                            "rest_id": "1790000000000000666",
                                                                            "legacy": {
                                                                                "created_at": ts_rt,
                                                                                "full_text": "인용된타인글",
                                                                                "extended_entities": {
                                                                                    "media": [
                                                                                        {
                                                                                            "media_key": "3_666",
                                                                                            "type": "photo",
                                                                                            "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_quoted_666.jpg",
                                                                                        }
                                                                                    ]
                                                                                },
                                                                            },
                                                                        }
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:second_creator": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9002",
                        "core": {"screen_name": "second_creator"},
                    }
                }
            }
        },
        "UserMedia:9002": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9002",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddToModule",
                                        "moduleItems": [
                                            {
                                                "entryId": "profile-grid-0",
                                                "item": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "TweetWithVisibilityResults",
                                                                "tweet": {
                                                                    "rest_id": "1800000000000000801",
                                                                    "core": {
                                                                        "user_results": {
                                                                            "result": {"core": {"screen_name": "second_creator"}}
                                                                        }
                                                                    },
                                                                    "legacy": {
                                                                        "created_at": ts_exact,
                                                                        "full_text": "두번째계정미디어",
                                                                        "extended_entities": {
                                                                            "media": [
                                                                                {
                                                                                    "media_key": "3_801",
                                                                                    "type": "photo",
                                                                                    "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_second_801.jpg",
                                                                                }
                                                                            ]
                                                                        },
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            }
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:third_user": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9003",
                        "core": {"screen_name": "third_user"},
                    }
                }
            }
        },
        "UserTweets:9003": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9003",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000901",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000901",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "third_user"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_third,
                                                                    "full_text": "커스텀폴더이름테스트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_901",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_third_901.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            }
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserTweets:9001:late": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9001",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000010",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000010",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "test_artist"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "지연응답테스트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_010",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_late_010.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            }
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:retry_user": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9004",
                        "core": {"screen_name": "retry_user"},
                    }
                }
            }
        },
        "UserTweets:9004": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9004",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000950",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000950",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "retry_user"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "재시도성공테스트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_950",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_retry_777.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            }
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:video_cases": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9005",
                        "core": {"screen_name": "video_cases"},
                    }
                }
            }
        },
        "UserTweets:9005": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9005",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000951",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000951",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "video_cases"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "태그403폴백영상",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "7_951",
                                                                                "type": "video",
                                                                                "video_info": {
                                                                                    "variants": [
                                                                                        {
                                                                                            "bitrate": 2176000,
                                                                                            "content_type": "video/mp4",
                                                                                            "url": f"{media_base_url}/video.twimg.com/vid/tag_blocked.mp4?tag=forbidden",
                                                                                        }
                                                                                    ]
                                                                                },
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000952",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000952",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "video_cases"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "HLS전용스트림영상",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "7_952",
                                                                                "type": "video",
                                                                                "video_info": {
                                                                                    "variants": [
                                                                                        {
                                                                                            "content_type": "application/x-mpegURL",
                                                                                            "url": f"{media_base_url}/video.twimg.com/hls/master.m3u8",
                                                                                        }
                                                                                    ]
                                                                                },
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000953",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000953",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "video_cases"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "유니파이드카드영상",
                                                                },
                                                                "card": {
                                                                    "legacy": {
                                                                        "binding_values": [
                                                                            {
                                                                                "key": "unified_card",
                                                                                "value": {
                                                                                    "string_value": json.dumps({
                                                                                        "media_entities": {
                                                                                            "7_953": {
                                                                                                "id_str": "953",
                                                                                                "type": "video",
                                                                                                "video_info": {
                                                                                                    "variants": [
                                                                                                        {
                                                                                                            "bitrate": 1200000,
                                                                                                            "content_type": "video/mp4",
                                                                                                            "url": f"{media_base_url}/video.twimg.com/vid/unified_card_953.mp4",
                                                                                                        }
                                                                                                    ]
                                                                                                },
                                                                                            }
                                                                                        }
                                                                                    })
                                                                                },
                                                                            }
                                                                        ]
                                                                    }
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:renamed_op_user": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9006",
                        "core": {"screen_name": "renamed_op_user"},
                    }
                }
            }
        },
        "UserMediaV2:9006": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9006",
                        "timeline": {
                            "instructions": [
                                {
                                    "type": "TimelineAddEntries",
                                    "entries": [
                                        {
                                            "entryId": "tweet-1800000000000000970",
                                            "content": {
                                                "itemContent": {
                                                    "tweet_results": {
                                                        "result": {
                                                            "__typename": "Tweet",
                                                            "rest_id": "1800000000000000970",
                                                            "core": {"user_results": {"result": {"core": {"screen_name": "renamed_op_user"}}}},
                                                            "legacy": {
                                                                "created_at": ts_exact,
                                                                "full_text": "리네임오퍼레이션영상",
                                                                "extended_entities": {
                                                                    "media": [
                                                                        {
                                                                            "media_key": "7_970",
                                                                            "type": "video",
                                                                            "video_info": {
                                                                                "variants": [
                                                                                    {
                                                                                        "bitrate": 900000,
                                                                                        "content_type": "video/mp4",
                                                                                        "url": f"{media_base_url}/video.twimg.com/vid/renamed_op_970.mp4",
                                                                                    }
                                                                                ]
                                                                            },
                                                                        }
                                                                    ]
                                                                },
                                                            },
                                                        }
                                                    }
                                                }
                                            },
                                        }
                                    ],
                                }
                            ]
                        },
                    }
                }
            }
        },
        "UserByScreenName:textless_user": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9007",
                        "core": {"screen_name": "textless_user"},
                    }
                }
            }
        },
        "UserTweets:9007": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9007",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000971",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000971",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "textless_user"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_third,
                                                                    "full_text": "",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_971",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_textless_single_971.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000000972",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000972",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "textless_user"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_textless_multi,
                                                                    "full_text": "https://t.co/onlymedia99",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_972_1",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_textless_m1_972.jpg",
                                                                            },
                                                                            {
                                                                                "media_key": "3_972_2",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_textless_m2_972.png",
                                                                            },
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:reply_owner": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9008",
                        "core": {"screen_name": "reply_owner"},
                    }
                }
            }
        },
        "TweetDetail:1800000000000000980": {
            "data": {
                "threaded_conversation_with_injections_v2": {
                    "instructions": [
                        {
                            "type": "TimelineAddEntries",
                            "entries": [
                                {
                                    "entryId": "tweet-1800000000000000980",
                                    "content": {
                                        "itemContent": {
                                            "tweet_results": {
                                                "result": {
                                                    "__typename": "Tweet",
                                                    "rest_id": "1800000000000000980",
                                                    "core": {"user_results": {"result": {"rest_id": "9008", "core": {"screen_name": "reply_owner"}}}},
                                                    "legacy": {
                                                        "created_at": ts_third,
                                                        "full_text": "메인포스트",
                                                        "extended_entities": {
                                                            "media": [
                                                                {
                                                                    "media_key": "3_980",
                                                                    "type": "photo",
                                                                    "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_reply_main_980.jpg",
                                                                }
                                                            ]
                                                        },
                                                    },
                                                }
                                            }
                                        }
                                    },
                                },
                                {
                                    "entryId": "conversationthread-1800000000000000980",
                                    "content": {
                                        "items": [
                                            {
                                                "entryId": "conversationthread-item-981",
                                                "item": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000981",
                                                                "core": {"user_results": {"result": {"rest_id": "9008", "core": {"screen_name": "reply_owner"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_third,
                                                                    "full_text": "주인댓글미디어",
                                                                    "in_reply_to_status_id_str": "1800000000000000980",
                                                                    "in_reply_to_user_id_str": "9008",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_981",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_reply_owner_981.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "conversationthread-item-982",
                                                "item": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000982",
                                                                "core": {"user_results": {"result": {"rest_id": "9008", "core": {"screen_name": "reply_owner"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_vid_reply,
                                                                    "full_text": "",
                                                                    "in_reply_to_status_id_str": "1800000000000000981",
                                                                    "in_reply_to_user_id_str": "9008",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "7_982",
                                                                                "type": "video",
                                                                                "video_info": {
                                                                                    "variants": [
                                                                                        {
                                                                                            "bitrate": 832000,
                                                                                            "content_type": "video/mp4",
                                                                                            "url": f"{media_base_url}/video.twimg.com/vid/reply_owner_vid_982.mp4",
                                                                                        }
                                                                                    ]
                                                                                },
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "conversationthread-item-983",
                                                "item": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000983",
                                                                "core": {"user_results": {"result": {"rest_id": "9999", "core": {"screen_name": "other_commenter"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_third,
                                                                    "full_text": "타인댓글제외",
                                                                    "in_reply_to_status_id_str": "1800000000000000980",
                                                                    "in_reply_to_user_id_str": "9008",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_983",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/other_commenter_meme.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                        ]
                                    },
                                },
                            ],
                        }
                    ]
                }
            }
        },
        "TweetDetail:1800000000000000980:late_reply": {
            "data": {
                "threaded_conversation_with_injections_v2": {
                    "instructions": [
                        {
                            "type": "TimelineAddEntries",
                            "entries": [
                                {
                                    "entryId": "tweet-1800000000000000984",
                                    "content": {
                                        "itemContent": {
                                            "tweet_results": {
                                                "result": {
                                                    "__typename": "Tweet",
                                                    "rest_id": "1800000000000000984",
                                                    "core": {"user_results": {"result": {"rest_id": "9008", "core": {"screen_name": "reply_owner"}}}},
                                                    "legacy": {
                                                        "created_at": ts_third,
                                                        "full_text": "추가댓글제외확인",
                                                        "in_reply_to_status_id_str": "1800000000000000980",
                                                        "in_reply_to_user_id_str": "9008",
                                                        "extended_entities": {
                                                            "media": [
                                                                {
                                                                    "media_key": "3_984",
                                                                    "type": "photo",
                                                                    "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_reply_owner_late_984.jpg",
                                                                }
                                                            ]
                                                        },
                                                    },
                                                }
                                            }
                                        }
                                    },
                                }
                            ],
                        }
                    ]
                }
            }
        },
        "UserByScreenName:multimedia_user": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9009",
                        "core": {"screen_name": "multimedia_user"},
                    }
                }
            }
        },
        "UserTweets:9009": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9009",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000991",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000991",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "multimedia_user"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_third,
                                                                    "full_text": "혼합4개",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_991_1",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_mm_mix1.jpg",
                                                                            },
                                                                            {
                                                                                "media_key": "7_991_2",
                                                                                "type": "video",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_mm_vid2_thumb.jpg",
                                                                                "video_info": {
                                                                                    "variants": [
                                                                                        {"bitrate": 900000, "content_type": "video/mp4", "url": f"{media_base_url}/video.twimg.com/vid/mm_mix2.mp4"}
                                                                                    ]
                                                                                },
                                                                            },
                                                                            {
                                                                                "media_key": "3_991_3",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_mm_mix3.png",
                                                                            },
                                                                            {
                                                                                "media_key": "7_991_4",
                                                                                "type": "video",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_mm_vid4_thumb.jpg",
                                                                                "video_info": {
                                                                                    "variants": [
                                                                                        {"bitrate": 1400000, "content_type": "video/mp4", "url": f"{media_base_url}/video.twimg.com/vid/mm_mix4.mp4"}
                                                                                    ]
                                                                                },
                                                                            },
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            }
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserMedia:9009": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9009",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddToModule",
                                        "moduleItems": [
                                            {
                                                "entryId": "profile-grid-0",
                                                "item": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000992",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "multimedia_user"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_third,
                                                                    "full_text": "분할그리드",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_992_1",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_mm_split1.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "profile-grid-1",
                                                "item": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000992",
                                                                "core": {"user_results": {"result": {"core": {"screen_name": "multimedia_user"}}}},
                                                                "legacy": {
                                                                    "created_at": ts_third,
                                                                    "full_text": "분할그리드",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_992_2",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_mm_split2.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:permtest_user": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9010",
                        "core": {"screen_name": "permtest_user"},
                    }
                }
            }
        },
        "UserTweets:9010": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9010",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000000999",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000000999",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "permtest_user"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "권한복구테스트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_999",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_perm_999.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            }
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
        "UserByScreenName:stalltest_user": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9011",
                        "core": {"screen_name": "stalltest_user"},
                    }
                }
            }
        },
        "UserTweets:9011": {
            "data": {
                "user": {
                    "result": {
                        "__typename": "User",
                        "rest_id": "9011",
                        "timeline_v2": {
                            "timeline": {
                                "instructions": [
                                    {
                                        "type": "TimelineAddEntries",
                                        "entries": [
                                            {
                                                "entryId": "tweet-1800000000000001001",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000001001",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "stalltest_user"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "대기멈춤테스트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_1001",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_stall_1.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000001002",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000001002",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "stalltest_user"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "포토폴백테스트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_1002",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_fallback_photo.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                            {
                                                "entryId": "tweet-1800000000000001003",
                                                "content": {
                                                    "itemContent": {
                                                        "tweet_results": {
                                                            "result": {
                                                                "__typename": "Tweet",
                                                                "rest_id": "1800000000000001003",
                                                                "core": {
                                                                    "user_results": {
                                                                        "result": {"core": {"screen_name": "stalltest_user"}}
                                                                    }
                                                                },
                                                                "legacy": {
                                                                    "created_at": ts_exact,
                                                                    "full_text": "본문멈춤테스트",
                                                                    "extended_entities": {
                                                                        "media": [
                                                                            {
                                                                                "media_key": "3_1003",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_base_url}/pbs.twimg.com/media/mock_stall_body.jpg",
                                                                            }
                                                                        ]
                                                                    },
                                                                },
                                                            }
                                                        }
                                                    }
                                                },
                                            },
                                        ],
                                    }
                                ]
                            }
                        },
                    }
                }
            }
        },
    }


class ChromeHarness:
    def __init__(self, prompt_for_download: bool = False) -> None:
        self.tmp_root = Path(tempfile.mkdtemp(prefix="xpms_e2e_"))
        self.profile_dir = self.tmp_root / "profile"
        self.downloads_dir = self.tmp_root / "downloads"
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        self.downloads_dir.mkdir(parents=True, exist_ok=True)

        default_dir = self.profile_dir / "Default"
        default_dir.mkdir(parents=True, exist_ok=True)
        (default_dir / "Preferences").write_text(
            json.dumps(
                {
                    "download": {
                        "default_directory": str(self.downloads_dir),
                        "prompt_for_download": bool(prompt_for_download),
                        "directory_upgrade": True,
                    },
                    "savefile": {"default_directory": str(self.downloads_dir)},
                }
            ),
            encoding="utf-8",
        )

        self.port = find_free_port()
        self.proc: subprocess.Popen | None = None
        self._log_file = None
        self.cdp: CDPClient | None = None
        self.ext_id: str = ""

    def __enter__(self) -> ChromeHarness:
        self._log_file = open(self.tmp_root / "chrome.log", "wb")
        self.proc = subprocess.Popen(
            [
                str(CHROME_PATH),
                f"--user-data-dir={self.profile_dir}",
                f"--remote-debugging-port={self.port}",
                "--enable-unsafe-extension-debugging",
                "--no-first-run",
                "--no-default-browser-check",
                "--headless=new",
                "about:blank",
            ],
            stdout=self._log_file,
            stderr=self._log_file,
        )

        ws_url = None
        for _ in range(50):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/version", timeout=1) as r:
                    ws_url = json.loads(r.read())["webSocketDebuggerUrl"]
                    break
            except Exception:
                time.sleep(0.2)
        if not ws_url:
            raise RuntimeError("Failed to connect to Chrome DevTools endpoint")

        self.cdp = CDPClient(ws_url)
        res = self.cdp.call("Extensions.loadUnpacked", {"path": str(EXT_DIR)})
        self.ext_id = res["id"]
        return self

    def open_tab(self, url: str) -> tuple[str, str]:
        assert self.cdp is not None
        target = self.cdp.call("Target.createTarget", {"url": url})
        target_id = target["targetId"]
        attached = self.cdp.call("Target.attachToTarget", {"targetId": target_id, "flatten": True})
        session_id = attached["sessionId"]
        self.cdp.call("Page.enable", session_id=session_id)
        self.cdp.call("Runtime.enable", session_id=session_id)
        return target_id, session_id

    def close_tab(self, target_id: str) -> None:
        if self.cdp:
            try:
                self.cdp.call("Target.closeTarget", {"targetId": target_id})
            except Exception:
                pass

    def find_service_worker_session(self) -> str | None:
        assert self.cdp is not None
        targets = self.cdp.call("Target.getTargets").get("targetInfos", [])
        for t in targets:
            if t.get("type") == "service_worker" and self.ext_id in (t.get("url") or ""):
                attached = self.cdp.call("Target.attachToTarget", {"targetId": t["targetId"], "flatten": True})
                sid = attached["sessionId"]
                self.cdp.call("Runtime.enable", session_id=sid)
                return sid
        return None

    def __exit__(self, exc_type, exc, tb) -> None:
        if self.cdp:
            self.cdp.close()
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=3)
        if self._log_file:
            try:
                self._log_file.close()
            except Exception:
                pass
        shutil.rmtree(self.tmp_root, ignore_errors=True)


def run_in_chrome_unit_tests(harness: ChromeHarness) -> None:
    print("\n=== [Suite 1] In-Chrome Extension Unit Tests ===")
    assert harness.cdp is not None
    target_id, sid = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/options/options.html")
    time.sleep(0.5)

    unit_js = """
    (async () => {
      const fn = await import('/src/shared/filename.js');
      const urlUtils = await import('/src/shared/urlUtils.js');
      const parser = await import('/src/shared/parser.js');
      const db = await import('/src/shared/db.js');

      const assert = (cond, msg) => { if (!cond) throw new Error('ASSERTION FAILED: ' + msg); };

      // 1. Filename tests
      const dt = new Date(2026, 10, 11, 11, 11, 11);
      const single = fn.buildMediaFilename({
        account: '@artist_one',
        createdAt: dt,
        text: 'hello <world>: "test" https://t.co/xyz123',
        index: 1,
        totalMedia: 1,
        extension: 'jpg',
        timeSeparator: '-',
        maxCaptionLength: 60
      });
      assert(single === 'artist_one_2026.11.11_11-11-11_hello _world_ _test_.jpg' || single.startsWith('artist_one_2026.11.11_11-11-11_'), 'single filename format: ' + single);
      assert(!single.includes('t.co'), 't.co stripped');
      assert(!/[<>:"/\\\\|?*]/.test(single), 'illegal chars stripped: ' + single);
      assert(!single.endsWith('_1.jpg'), 'single media has no _1 suffix');

      const emptyCaption = fn.buildMediaFilename({
        account: 'artist_one',
        createdAt: dt,
        text: 'https://t.co/onlylink',
        index: 2,
        totalMedia: 3,
        extension: 'png',
        timeSeparator: '.'
      });
      assert(emptyCaption === 'artist_one_2026.11.11_11.11.11_2.png', 'empty caption + multi index: ' + emptyCaption);

      const zeroWidthCaption = fn.cleanTweetCaption('\u200B\uFEFF  https://t.co/abc123 \u200D', 60);
      assert(zeroWidthCaption === '', 'zero-width & t.co-only cleans to empty: ' + zeroWidthCaption);
      const singleTextless = fn.buildMediaFilename({
        account: 'artist_one',
        createdAt: '2026-11-11T02:11:11Z',
        text: 'https://t.co/xyz789',
        index: 1,
        totalMedia: 1,
        extension: 'jpg',
        timeSeparator: '-'
      });
      assert(singleTextless === 'artist_one_2026.11.11_11-11-11.jpg', 'single textless filename: ' + singleTextless);

      const emojiCap = fn.cleanTweetCaption('🎨🔥✨'.repeat(30), 10);
      assert(Array.from(emojiCap).length === 10, 'emoji codepoint truncation safe');
      encodeURIComponent(emojiCap); // throws URIError if any lone/broken surrogate exists

      assert(fn.sanitizeSegment('CON') === '_CON', 'Windows reserved device guarded');
      assert(fn.sanitizeSegment('...hidden_name...') === 'hidden_name', 'leading/trailing dots stripped');

      // 2. URL Utils tests
      assert(urlUtils.extractProfileHandle('https://x.com/NASA') === 'nasa', 'profile handle');
      assert(urlUtils.extractProfileHandle('https://x.com/NASA/media') === 'nasa', 'profile media handle');
      assert(urlUtils.extractProfileHandle('https://x.com/home') === null, 'home excluded');
      assert(urlUtils.extractProfileHandle('https://x.com/NASA/status/12345') === 'nasa', 'status thread belongs to handle');
      assert(urlUtils.extractProfileHandle('https://x.com/NASA/status/12345/photo/1') === 'nasa', 'status photo modal belongs to handle');
      assert(urlUtils.extractProfileHandle('https://x.com/NASA/status/12345/quotes') === null, 'status subroute excluded');
      assert(
        urlUtils.normalizeMediaUrlKey('https://pbs.twimg.com/media/ABC123?format=jpg&name=small') ===
        urlUtils.normalizeMediaUrlKey('https://pbs.twimg.com/media/ABC123.jpg:orig'),
        'cross-source URL normalization matches'
      );
      assert(
        urlUtils.upgradePhotoUrlToOrig('https://pbs.twimg.com/media/ABC123.jpg') ===
        'https://pbs.twimg.com/media/ABC123?format=jpg&name=orig',
        'upgradePhotoUrlToOrig canonicalizes /media/<id>.jpg'
      );
      assert(
        urlUtils.upgradePhotoUrlToOrig('https://pbs.twimg.com/media/ABC123.png:large') ===
        'https://pbs.twimg.com/media/ABC123?format=png&name=orig',
        'upgradePhotoUrlToOrig strips :large and extension'
      );
      assert(
        urlUtils.upgradePhotoUrlToOrig('https://pbs.twimg.com/media/ABC123?format=webp&name=small') ===
        'https://pbs.twimg.com/media/ABC123?format=webp&name=orig',
        'upgradePhotoUrlToOrig upgrades format query URL'
      );
      assert(
        urlUtils.upgradePhotoUrlToOrig('https://pbs.twimg.com/profile_images/123/avatar_400x400.jpg') ===
        'https://pbs.twimg.com/profile_images/123/avatar_400x400.jpg',
        'upgradePhotoUrlToOrig does not mutate non-/media/ pbs URLs'
      );
      assert(urlUtils.stripQueryString('https://video.twimg.com/vid/a.mp4?tag=12') === 'https://video.twimg.com/vid/a.mp4', 'stripQueryString');
      assert(urlUtils.inferVideoResolutionScore('https://video.twimg.com/ext_tw_video/1/pu/vid/1280x720/a.mp4') === 1280 * 720, 'inferVideoResolutionScore');

      // 3. Parser tests
      const samplePayload = {
        data: {
          user: {
            result: {
              rest_id: '42',
              core: { screen_name: 'tester' },
              timeline_v2: {
                timeline: {
                  instructions: [{
                    type: 'TimelinePinEntry',
                    entry: {
                      entryId: 'tweet-100',
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              __typename: 'TweetWithVisibilityResults',
                              tweet: {
                                rest_id: '100',
                                core: { user_results: { result: { core: { screen_name: 'tester' } } } },
                                note_tweet: { note_tweet_results: { result: { text: 'Long note text' } } },
                                legacy: {
                                  created_at: '2026-11-11T02:11:11Z',
                                  full_text: 'short',
                                  extended_entities: {
                                    media: [{ media_key: '3_100', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/pinned.jpg' }]
                                  }
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }, {
                    type: 'TimelineAddEntries',
                    entries: [{
                      entryId: 'tweet-101',
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: '101',
                              legacy: {
                                created_at: '2026-11-11T02:11:11Z',
                                full_text: 'RT @other: rt',
                                retweeted_status_result: {
                                  result: {
                                    rest_id: '50',
                                    core: { user_results: { result: { legacy: { screen_name: 'other' } } } },
                                    legacy: {
                                      created_at: '2026-11-10T01:00:00Z',
                                      full_text: 'original rt',
                                      extended_entities: {
                                        media: [{ media_key: '3_50', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/rt.jpg' }]
                                      }
                                    }
                                  }
                                }
                              }
                            }
                          }
                        }
                      }
                    }]
                  }]
                }
              }
            }
          }
        }
      };
      const parsedExcl = parser.parseGraphQLProfilePayload(samplePayload, { excludeRetweets: true });
      assert(parsedExcl.tweets.length === 1 && parsedExcl.skippedRetweetCount === 1, 'RT excluded');
      assert(parsedExcl.tweets[0].text === 'Long note text', 'note_tweet used');

      const parsedIncl = parser.parseGraphQLProfilePayload(samplePayload, { excludeRetweets: false });
      assert(parsedIncl.tweets.length === 2 && parsedIncl.tweets[1].authorHandle === 'other', 'RT unwrapped when enabled');

      const modulePayload = {
        data: {
          user: {
            result: {
              rest_id: '77',
              core: { screen_name: 'grid_user' },
              timeline_v2: {
                timeline: {
                  instructions: [{
                    type: 'TimelineAddToModule',
                    moduleItems: [{
                      entryId: 'profile-grid-0',
                      item: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: '777',
                              core: { user_results: { result: { core: { screen_name: 'grid_user' } } } },
                              legacy: {
                                created_at: '2026-11-11T02:11:11Z',
                                full_text: 'grid item',
                                extended_entities: {
                                  media: [{ media_key: '3_777', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/grid.jpg' }]
                                }
                              }
                            }
                          }
                        }
                      }
                    }]
                  }]
                }
              }
            }
          }
        }
      };
      const parsedMod = parser.parseGraphQLProfilePayload(modulePayload);
      assert(parsedMod.tweets.length === 1 && parsedMod.tweets[0].tweetId === '777', 'TimelineAddToModule parsed');

      // Unified Card video + HLS-only + alternate timeline.instructions + recursive fallback tests
      const videoEdgePayload = {
        data: {
          user: {
            result: {
              rest_id: '88',
              core: { screen_name: 'vid_unit' },
              timeline: {
                instructions: [{
                  type: 'TimelineAddEntries',
                  entries: [{
                    entryId: 'tweet-881',
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            rest_id: '881',
                            core: { user_results: { result: { core: { screen_name: 'vid_unit' } } } },
                            legacy: {
                              created_at: '2026-11-11T02:11:11Z',
                              full_text: 'hls only',
                              extended_entities: {
                                media: [{
                                  media_key: '7_881',
                                  type: 'video',
                                  video_info: {
                                    variants: [{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/hls/master.m3u8' }]
                                  }
                                }]
                              }
                            }
                          }
                        }
                      }
                    }
                  }, {
                    entryId: 'tweet-882',
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            rest_id: '882',
                            core: { user_results: { result: { core: { screen_name: 'vid_unit' } } } },
                            legacy: { created_at: '2026-11-11T02:11:11Z', full_text: 'uc video' },
                            card: {
                              legacy: {
                                binding_values: [{
                                  key: 'unified_card',
                                  value: {
                                    string_value: JSON.stringify({
                                      media_entities: {
                                        uc1: {
                                          type: 'video',
                                          video_info: {
                                            variants: [{ bitrate: 1000, content_type: 'video/mp4', url: 'https://video.twimg.com/vid/uc.mp4?tag=12' }]
                                          }
                                        }
                                      }
                                    })
                                  }
                                }]
                              }
                            }
                          }
                        }
                      }
                    }
                  }]
                }]
              }
            }
          }
        }
      };
      const parsedVidEdge = parser.parseGraphQLProfilePayload(videoEdgePayload);
      assert(parsedVidEdge.tweets.length === 2, 'HLS-only & Unified Card parsed from timeline.instructions');
      assert(parsedVidEdge.tweets[0].media[0].isHls === true, 'HLS flagged isHls=true');
      assert(parsedVidEdge.tweets[1].media[0].fallbackUrls.includes('https://video.twimg.com/vid/uc.mp4'), 'tag=12 stripped fallback populated');

      const unknownNestingPayload = {
        data: {
          customWrapper: {
            deepNode: {
              tweet_results: {
                result: {
                  __typename: 'Tweet',
                  rest_id: '883',
                  core: { user_results: { result: { core: { screen_name: 'vid_unit' } } } },
                  legacy: {
                    created_at: '2026-11-11T02:11:11Z',
                    full_text: 'fallback walker video',
                    extended_entities: {
                      media: [{
                        media_key: '7_883',
                        type: 'video',
                        video_info: {
                          variants: [{ bitrate: 500, content_type: 'video/mp4', url: 'https://video.twimg.com/vid/deep.mp4' }]
                        }
                      }]
                    }
                  }
                }
              }
            }
          }
        }
      };
      const parsedFallback = parser.parseGraphQLProfilePayload(unknownNestingPayload);
      assert(parsedFallback.tweets.length === 1 && parsedFallback.tweets[0].tweetId === '883', 'recursive fallback parsed unknown container');

      const tweetDetailPayload = {
        data: {
          threaded_conversation_with_injections_v2: {
            instructions: [{
              type: 'TimelineAddEntries',
              entries: [
                {
                  entryId: 'tweet-900',
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          rest_id: '900',
                          core: { user_results: { result: { core: { screen_name: 'alice' } } } },
                          legacy: {
                            created_at: '2026-11-11T02:11:11Z',
                            full_text: 'focal post',
                            extended_entities: { media: [{ media_key: '3_900', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/focal.jpg' }] }
                          }
                        }
                      }
                    }
                  }
                },
                {
                  entryId: 'conversationthread-900',
                  content: {
                    items: [
                      {
                        entryId: 'conversationthread-900-item-0',
                        item: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: '901',
                                core: { user_results: { result: { core: { screen_name: 'alice' } } } },
                                legacy: {
                                  created_at: '2026-11-11T02:11:12Z',
                                  full_text: 'owner comment',
                                  in_reply_to_status_id_str: '900',
                                  extended_entities: { media: [{ media_key: '3_901', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/owner_reply.jpg' }] }
                                }
                              }
                            }
                          }
                        }
                      },
                      {
                        entryId: 'conversationthread-900-item-1',
                        item: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: '902',
                                core: { user_results: { result: { core: { screen_name: 'other_fan' } } } },
                                legacy: {
                                  created_at: '2026-11-11T02:11:13Z',
                                  full_text: 'fan comment',
                                  in_reply_to_status_id_str: '900',
                                  extended_entities: { media: [{ media_key: '3_902', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/fan_reply.jpg' }] }
                                }
                              }
                            }
                          }
                        }
                      }
                    ]
                  }
                }
              ]
            }]
          }
        }
      };
      const parsedDetail = parser.parseGraphQLProfilePayload(tweetDetailPayload, { profileHandleHint: 'alice' });
      assert(parsedDetail.tweets.length === 3, 'TweetDetail extracted focal + owner reply + fan reply');
      assert(parsedDetail.tweets[0].isReply === false && parsedDetail.tweets[1].isReply === true, 'isReply flag accurate');
      assert(parsedDetail.tweets[1].outerAuthorHandle === 'alice' && parsedDetail.tweets[2].outerAuthorHandle === 'other_fan', 'outerAuthorHandle preserved for owner filter');

      const splitMergeRaw = [
        {
          rest_id: '950',
          core: { user_results: { result: { core: { screen_name: 'alice' } } } },
          legacy: {
            created_at: '2026-11-11T02:11:11Z',
            full_text: '',
            extended_entities: { media: [{ media_key: '3_950_1', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/split1.jpg' }] }
          }
        },
        {
          rest_id: '950',
          core: { user_results: { result: { core: { screen_name: 'alice' } } } },
          legacy: {
            created_at: '2026-11-11T02:11:11Z',
            full_text: 'later caption',
            extended_entities: {
              media: [
                { media_key: '3_950_2', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/split2.jpg' },
                { media_key: '3_950_3', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/split3.png' }
              ]
            }
          }
        }
      ];
      const mergedRes = parser.normalizeRawTweetList(splitMergeRaw, { profileHandleHint: 'alice' });
      assert(mergedRes.tweets.length === 1 && mergedRes.tweets[0].media.length === 3, 'duplicate tweetId entries merged 3 media items');
      assert(mergedRes.tweets[0].text === 'later caption', 'merged tweet backfilled caption');

      const flatFiberTweet = {
        id_str: '951',
        screen_name: 'alice',
        created_at: '2026-11-11T02:11:11Z',
        full_text: 'flat fiber',
        extended_entities: {
          media: [
            { media_key: '3_951_1', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/ff1.jpg' },
            { media_key: '7_951_2', type: 'video', media_url_https: 'https://pbs.twimg.com/media/ff2_thumb.jpg', video_info: { variants: [{ bitrate: 832000, content_type: 'video/mp4', url: 'https://video.twimg.com/vid/ff2.mp4' }] } },
            { media_key: '3_951_3', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/ff3.png' },
            { media_key: '7_951_4', type: 'video', video_info: { variants: [{ bitrate: 900000, content_type: 'video/mp4', url: 'https://video.twimg.com/vid/ff4.mp4' }] } }
          ]
        }
      };
      const emptyExtFallbackTweet = {
        rest_id: '952',
        legacy: {
          created_at: '2026-11-11T02:11:11Z',
          full_text: 'empty ext fallback',
          extended_entities: { media: [] },
          entities: { media: [{ media_key: '3_952_1', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/ent_only.jpg' }] }
        }
      };
      const mixedUnitRes = parser.normalizeRawTweetList([flatFiberTweet, emptyExtFallbackTweet], { profileHandleHint: 'alice' });
      assert(mixedUnitRes.tweets.length === 2, 'parsed top-level Fiber & empty extended_entities fallback');
      assert(mixedUnitRes.tweets[0].media.length === 4 && mixedUnitRes.tweets[0].media[1].mediaType === 'video' && mixedUnitRes.tweets[0].media[2].mediaType === 'photo', '4-item mixed media extracted accurately');
      assert(mixedUnitRes.tweets[1].media.length === 1 && mixedUnitRes.tweets[1].media[0].urlKey === 'pbs.twimg.com/media/ent_only.jpg', 'empty extended_entities fell back to entities');

      // 4. DB + OPFS custom folder write test
      await db.clearAllHistory();
      await db.markDownloaded({ mediaUid: '100:3_100', urlKey: 'pbs.twimg.com/media/pinned.jpg', tweetId: '100', profileHandle: 'tester', mediaType: 'photo' });
      await db.markDownloaded({ mediaUid: '500:7_500', urlKey: 'video.twimg.com/v/500.mp4', tweetId: '500', profileHandle: 'tester', mediaType: 'video' });
      await db.markDownloaded({ mediaUid: '502:dom_vid_502_1', urlKey: 'video.twimg.com/v/502_1.mp4', tweetId: '502', profileHandle: 'tester', mediaType: 'video' });
      assert(await db.hasDownloadedVideoForTweet('500', 'tester') === true, 'video dedup by tweetId');
      assert(await db.hasDownloadedVideoForTweet('502', 'tester', true) === false, 'fallback video does not block sibling fallback videos');
      assert(await db.hasDownloadedVideoForTweet('502', 'tester', false) === true, 'non-canonical check detects fallback video');
      assert(await db.hasDownloadedVideoForTweet('501', 'tester') === false, 'other tweetId false');
      assert(await db.hasDownloaded('100:3_100', '', 'tester') === true, 'dedup by mediaUid');
      assert(await db.hasDownloaded('100:dom_pinned', 'pbs.twimg.com/media/pinned.jpg', 'tester') === true, 'dedup by urlKey');
      await db.removeDownloaded('100:3_100');
      assert(await db.hasDownloaded('100:3_100', '', 'tester') === false, 'rollback worked');
      await db.clearAllHistory();

      // OPFS directory handle test + collision-safe unique naming check
      const opfsRoot = await navigator.storage.getDirectory();
      const progDir = await opfsRoot.getDirectoryHandle('XProfileMediaSaver', { create: true });
      const accDir = await progDir.getDirectoryHandle('tester', { create: true });
      const fh1 = await accDir.getFileHandle('collision_test.jpg', { create: true });
      const w1 = await fh1.createWritable();
      await w1.write(new Uint8Array([1, 2, 3, 4]));
      await w1.close();

      // Verify collision resolution produces 'collision_test (1).jpg' without overwriting fh1
      let resolvedName = 'collision_test.jpg';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const cand = attempt === 0 ? 'collision_test.jpg' : `collision_test (${attempt}).jpg`;
        try {
          await accDir.getFileHandle(cand, { create: false });
        } catch (err) {
          if (err && err.name === 'NotFoundError') {
            resolvedName = cand;
            break;
          }
        }
      }
      assert(resolvedName === 'collision_test (1).jpg', 'collision resolved to (1): ' + resolvedName);
      const fh2 = await accDir.getFileHandle(resolvedName, { create: true });
      const w2 = await fh2.createWritable();
      await w2.write(new Uint8Array([9, 9]));
      await w2.close();
      assert((await fh1.getFile()).size === 4, 'Original file untouched');
      assert((await fh2.getFile()).size === 2, 'Collision file wrote 2 bytes');
      await opfsRoot.removeEntry('XProfileMediaSaver', { recursive: true });

      return { ok: true };
    })()
    """
    res = eval_js(harness.cdp, sid, unit_js)
    assert res == {"ok": True}, f"Unexpected unit result: {res}"
    harness.close_tab(target_id)
    print("  [PASS] All In-Chrome unit tests & FileSystemWritable test passed!")


def run_virtual_x_e2e_tests(harness: ChromeHarness) -> None:
    print("\n=== [Suite 2] Virtual X Profile E2E Tests (Real Chrome + Real Extension) ===")
    assert harness.cdp is not None

    with MockMediaServer() as media_srv:
        payloads = build_graphql_payloads(media_srv.base_url)

        sw_errors: list[str] = []
        sw_sid = harness.find_service_worker_session()
        if sw_sid:
            def on_sw_event(msg):
                if msg.get("sessionId") == sw_sid and msg.get("method") == "Runtime.exceptionThrown":
                    sw_errors.append(json.dumps(msg.get("params"), ensure_ascii=False))
            harness.cdp.add_event_handler(on_sw_event)

        target_id, page_sid = harness.open_tab("about:blank")
        page_errors: list[str] = []

        def on_fetch_or_console(msg):
            ev_sid = msg.get("sessionId")
            if ev_sid != page_sid:
                return
            method = msg.get("method")
            params = msg.get("params", {})
            if method == "Runtime.exceptionThrown":
                page_errors.append(json.dumps(params, ensure_ascii=False))
            elif method == "Fetch.requestPaused":
                req_id = params["requestId"]
                req_url = params["request"]["url"]
                u = urlparse(req_url)

                def respond(status: int, content_type: str, body_bytes: bytes):
                    harness.cdp.call(
                        "Fetch.fulfillRequest",
                        {
                            "requestId": req_id,
                            "responseCode": status,
                            "responseHeaders": [
                                {"name": "Content-Type", "value": content_type},
                                {"name": "Access-Control-Allow-Origin", "value": "*"},
                            ],
                            "body": base64.b64encode(body_bytes).decode("ascii"),
                        },
                        session_id=page_sid,
                    )

                try:
                    if u.hostname in ("x.com", "www.x.com") and "/i/api/graphql/" in u.path:
                        op = u.path.split("/")[-1]
                        vars_q = dict(
                            pair.split("=", 1) for pair in u.query.split("&") if "=" in pair
                        ).get("variables", "{}")
                        from urllib.parse import unquote
                        vars_obj = json.loads(unquote(vars_q))
                        cursor_tag = f":{vars_obj['cursor']}" if vars_obj.get("cursor") else ""
                        primary_id = (
                            vars_obj.get("screen_name")
                            or vars_obj.get("userId")
                            or vars_obj.get("focalTweetId")
                        )
                        key = f"{op}:{primary_id}{cursor_tag}"
                        body_json = payloads.get(key, {"data": {}})
                        respond(200, "application/json; charset=utf-8", json.dumps(body_json).encode("utf-8"))
                    elif u.hostname in ("x.com", "www.x.com"):
                        segs = [s for s in u.path.split("/") if s]
                        handle = segs[0] if segs else "test_artist"
                        if handle == "third_user":
                            mode = "third"
                        elif handle == "second_creator":
                            mode = "second"
                        elif handle == "retry_user":
                            mode = "retry"
                        elif handle == "video_cases":
                            mode = "video_cases"
                        elif handle == "fiber_only_user":
                            mode = "fiber_only"
                        elif handle == "renamed_op_user":
                            mode = "renamed_op"
                        elif handle == "textless_user":
                            mode = "textless"
                        elif handle == "reply_owner":
                            mode = "reply_owner"
                        elif handle == "multimedia_user":
                            mode = "multi_media"
                        elif handle == "permtest_user":
                            mode = "permtest"
                        elif handle == "stalltest_user":
                            mode = "stalltest"
                        else:
                            mode = "default"
                        html = build_mock_x_profile_html(handle, mode, media_srv.base_url)
                        respond(200, "text/html; charset=utf-8", html.encode("utf-8"))
                    else:
                        harness.cdp.call("Fetch.continueRequest", {"requestId": req_id}, session_id=page_sid)
                except Exception as exc:
                    print("[Fetch mock error]", req_url, exc)

        harness.cdp.add_event_handler(on_fetch_or_console)
        harness.cdp.call(
            "Fetch.enable",
            {"patterns": [{"urlPattern": "https://x.com/*"}]},
            session_id=page_sid,
        )

        try:
            def completed_files(folder: Path) -> list[Path]:
                if not folder.exists():
                    return []
                return [
                    p
                    for p in folder.iterdir()
                    if p.is_file() and not p.name.endswith(".crdownload") and not p.name.endswith(".tmp")
                ]

            def open_popup_and_register(expected_handle: str, expected_unsaved: str | None = None) -> None:
                pop_tid, pop_sid = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/popup/popup.html")
                try:
                    wait_until(
                        lambda: eval_js(
                            harness.cdp,
                            pop_sid,
                            f"document.getElementById('active-profile')?.textContent?.includes('@{expected_handle}')",
                        ),
                        timeout=8.0,
                        err_msg=f"Popup did not detect active handle @{expected_handle}",
                    )
                    # Verify removed counters (중복 건너뜀 / 리트윗 제외) are absent in Popup
                    removed_check = eval_js(
                        harness.cdp,
                        pop_sid,
                        "({dup: document.getElementById('stat-session-dup'), rt: document.getElementById('stat-session-rt'), unsaved: document.getElementById('stat-unsaved')?.textContent, badge: document.getElementById('profile-track-badge')?.textContent})",
                    )
                    assert removed_check["dup"] is None and removed_check["rt"] is None, f"Old popup counters still present: {removed_check}"
                    if expected_unsaved is not None:
                        wait_until(
                            lambda: eval_js(
                                harness.cdp,
                                pop_sid,
                                f"document.getElementById('stat-unsaved')?.textContent === '{expected_unsaved}' && document.querySelectorAll('#unsaved-list li').length === {int(expected_unsaved)}",
                            ),
                            timeout=6.0,
                            err_msg=f"Expected popup stat-unsaved & list length={expected_unsaved}, got {removed_check}",
                        )
                    eval_js(harness.cdp, pop_sid, "document.getElementById('btn-toggle-profile-watch').click()")
                    wait_until(
                        lambda: eval_js(harness.cdp, pop_sid, "document.getElementById('profile-track-badge')?.textContent === '등록됨'"),
                        timeout=6.0,
                        err_msg=f"Popup failed to register @{expected_handle}",
                    )
                finally:
                    harness.close_tab(pop_tid)

            # 1) Navigate to unregistered test_artist -> must NOT auto-save, must show 미저장=7
            harness.cdp.call("Page.navigate", {"url": "https://x.com/test_artist"}, session_id=page_sid)
            artist_dir = harness.downloads_dir / "XProfileMediaSaver" / "test_artist"

            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '7'",
                ),
                timeout=10.0,
                err_msg="Expected HUD to recognize 7 unsaved files on unregistered test_artist",
            )
            time.sleep(1.0)
            assert len(completed_files(artist_dir)) == 0, f"Unregistered profile should NOT auto-save! Found: {completed_files(artist_dir)}"

            hud_unregistered = eval_js(
                harness.cdp,
                page_sid,
                """(() => {
                  const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                  if (!s) return null;
                  s.getElementById('xpms-unsaved-toggle')?.click();
                  const drawerCount = s.querySelectorAll('#xpms-unsaved-panel .unsaved-item').length;
                  const firstReason = s.querySelector('#xpms-unsaved-panel .unsaved-item-reason')?.textContent || null;
                  s.getElementById('xpms-unsaved-toggle')?.click();
                  return {
                    handle: s.getElementById('xpms-handle')?.textContent,
                    status: s.getElementById('xpms-status')?.textContent,
                    saved: s.getElementById('xpms-saved')?.textContent,
                    unsaved: s.getElementById('xpms-unsaved')?.textContent,
                    drawerCount,
                    firstReason,
                    drawerClosedDisplay: s.getElementById('xpms-unsaved-panel')?.style?.display,
                    trackBtn: s.getElementById('xpms-track-btn')?.textContent,
                    dup: s.getElementById('xpms-dup'),
                    rt: s.getElementById('xpms-rt'),
                  };
                })()""",
            )
            print("  HUD state (unregistered):", hud_unregistered)
            assert hud_unregistered["handle"] == "@test_artist"
            assert hud_unregistered["status"] == "미등록"
            assert hud_unregistered["saved"] == "0"
            assert hud_unregistered["unsaved"] == "7"
            assert hud_unregistered["drawerCount"] == 7, f"Expected 7 items in HUD unsaved drawer: {hud_unregistered}"
            assert hud_unregistered["firstReason"] == "프로필 미등록 대기"
            assert hud_unregistered["drawerClosedDisplay"] == "none"
            assert hud_unregistered["trackBtn"] == "프로필 등록"
            assert hud_unregistered["dup"] is None and hud_unregistered["rt"] is None, "Removed HUD counters must not exist"

            # 1b) Click Popup register button -> remembers test_artist & immediately saves all 7 buffered files!
            open_popup_and_register("test_artist", expected_unsaved="7")

            try:
                wait_until(
                    lambda: len(completed_files(artist_dir)) >= 7,
                    timeout=10.0,
                    err_msg=f"Expected 7 downloaded files in {artist_dir}",
                )
            except AssertionError:
                print("  [DIAG] downloads_dir walk:", list(os.walk(harness.downloads_dir)))
                print("  [DIAG] page_errors:", page_errors)
                print("  [DIAG] sw_errors:", sw_errors)
                if sw_sid:
                    print("  [DIAG] sw downloads:", eval_js(harness.cdp, sw_sid, "chrome.downloads.search({})"))
                    print("  [DIAG] sw storage:", eval_js(harness.cdp, sw_sid, "chrome.storage.local.get(null)"))
                raise
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                ),
                timeout=8.0,
                err_msg="Expected HUD unsaved to reach 0 after all 7 files complete",
            )
            time.sleep(0.4)

            files = sorted(p.name for p in completed_files(artist_dir))
            print("  Downloaded files (after popup register):", files)
            assert len(files) == 7, f"Expected exact 7 files (single + 3 multi + vid + gif + dom_only), got {len(files)}: {files}"

            # Verify exact filename formatting
            assert any(f.startswith("test_artist_2026.11.11_11-11-11_") and f.endswith(".jpg") and not f.endswith("_1.jpg") for f in files), f"Single photo format mismatch: {files}"
            assert any("test_artist_2026.11.11_12-30-45_여러장세트_1.jpg" == f for f in files), f"Multi 1 mismatch: {files}"
            assert any("test_artist_2026.11.11_12-30-45_여러장세트_2.png" == f for f in files), f"Multi 2 mismatch: {files}"
            assert any("test_artist_2026.11.11_12-30-45_여러장세트_3.jpg" == f for f in files), f"Multi 3 mismatch: {files}"
            assert any(f.endswith("_고화질영상.mp4") for f in files), f"Video mismatch: {files}"
            assert any(f.endswith("_움짤GIF.mp4") for f in files), f"GIF mismatch: {files}"
            assert any(f.endswith("_DOM 폴백 전용 사진.webp") for f in files), f"DOM fallback mismatch: {files}"

            # Verify high bitrate MP4 selected
            vid_file = next(artist_dir.glob("*고화질영상.mp4"))
            assert b"high.mp4" in vid_file.read_bytes(), "Expected highest bitrate MP4"

            # Verify retweet / promoted / quoted were NOT saved
            all_contents = b"||".join(p.read_bytes() for p in artist_dir.iterdir())
            assert b"mock_retweet_555" not in all_contents, "Retweet media must be excluded when checkbox is ON"
            assert b"mock_promoted_777" not in all_contents, "Promoted media must be excluded"
            assert b"mock_quoted_666" not in all_contents, "Quoted tweet media must not leak"

            hud_registered = eval_js(
                harness.cdp,
                page_sid,
                """(() => {
                  const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                  return {
                    status: s?.getElementById('xpms-status')?.textContent,
                    saved: s?.getElementById('xpms-saved')?.textContent,
                    unsaved: s?.getElementById('xpms-unsaved')?.textContent,
                    trackBtn: s?.getElementById('xpms-track-btn')?.textContent,
                  };
                })()""",
            )
            print("  HUD state (registered):", hud_registered)
            assert hud_registered == {"status": "자동 저장 중", "saved": "7", "unsaved": "0", "trackBtn": "등록 취소"}

            # 2) Open real Popup UI, uncheck "리트윗으로 가져온 미디어 제외"
            pop_tid, pop_sid = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/popup/popup.html")
            wait_until(
                lambda: eval_js(harness.cdp, pop_sid, "document.getElementById('opt-exclude-retweets')?.checked === true"),
                err_msg="Popup checkbox initial state not true",
            )
            eval_js(
                harness.cdp,
                pop_sid,
                """(() => {
                  const cb = document.getElementById('opt-exclude-retweets');
                  cb.click();
                  return cb.checked;
                })()""",
            )
            time.sleep(0.4)
            harness.close_tab(pop_tid)

            # 3) Re-visit remembered test_artist: auto-saves WITHOUT clicking register again, dedups 7, downloads 1 RT!
            harness.cdp.call("Page.reload", {"ignoreCache": True}, session_id=page_sid)
            wait_until(
                lambda: len(completed_files(artist_dir)) >= 8,
                timeout=12.0,
                err_msg="Expected retweet media to auto-download on remembered profile revisit",
            )
            time.sleep(0.6)
            files_after = sorted(p.name for p in completed_files(artist_dir))
            print("  Downloaded files after RT unchecked + revisit:", files_after)
            assert len(files_after) == 8, f"Deduplication failed! Expected 8 files, got {len(files_after)}: {files_after}"
            assert any("orig_creator" in f and "리트윗원본글" in f for f in files_after), f"Retweet file missing: {files_after}"

            # 4) SPA navigation (pushState) to unregistered second_creator -> stays 0 files until registered!
            eval_js(
                harness.cdp,
                page_sid,
                """(async () => {
                  history.pushState({}, '', '/second_creator');
                  await window.__runProfileFetch('second_creator', 'second');
                })()""",
            )
            second_dir = harness.downloads_dir / "XProfileMediaSaver" / "second_creator"
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '1'",
                ),
                timeout=8.0,
                err_msg="Expected HUD unsaved=1 on unregistered second_creator",
            )
            time.sleep(0.6)
            assert len(completed_files(second_dir)) == 0, "Unregistered second_creator should not auto-save"

            open_popup_and_register("second_creator", expected_unsaved="1")
            wait_until(
                lambda: len(completed_files(second_dir)) == 1,
                timeout=12.0,
                err_msg="Registering second_creator did not save its buffered media",
            )
            second_files = [p.name for p in completed_files(second_dir)]
            print("  [PASS] SPA navigation + register created separate folder:", second_files)
            assert second_files == ["second_creator_2026.11.11_11-11-11_두번째계정미디어.jpg"], f"Unexpected second_creator files: {second_files}"

            # 4b) Rapid SPA attribution regression: late UserTweets for remembered test_artist (userId=9001) arriving while on /second_creator
            eval_js(
                harness.cdp,
                page_sid,
                """(async () => {
                  const vars = encodeURIComponent(JSON.stringify({ userId: "9001", count: 20, cursor: "late" }));
                  await fetch(`/i/api/graphql/mockHash1/UserTweets?variables=${vars}`);
                })()""",
            )
            wait_until(
                lambda: len(completed_files(artist_dir)) >= 9,
                timeout=12.0,
                err_msg="Late response for userId 9001 was not attributed back to test_artist folder",
            )
            time.sleep(0.4)
            assert len(completed_files(second_dir)) == 1, "Late response leaked into second_creator folder!"
            assert any("지연응답테스트" in p.name for p in completed_files(artist_dir)), "Late response file missing from test_artist"
            hud_second = eval_js(
                harness.cdp,
                page_sid,
                "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-handle')?.textContent",
            )
            assert hud_second == "@second_creator", f"Late response overwrote second_creator HUD: {hud_second}"
            print("  [PASS] Rapid SPA profile attribution kept @second_creator HUD and filed late response into test_artist!")

            # 4c) Unregister test via Popup button -> verify second_creator removed from trackedProfiles & HUD updates
            pop_tid2, pop_sid2 = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/popup/popup.html")
            wait_until(
                lambda: eval_js(harness.cdp, pop_sid2, "document.getElementById('profile-track-badge')?.textContent === '등록됨'"),
                err_msg="Expected second_creator to show 등록됨 in popup",
            )
            eval_js(harness.cdp, pop_sid2, "document.getElementById('btn-toggle-profile-watch').click()")
            wait_until(
                lambda: eval_js(harness.cdp, pop_sid2, "document.getElementById('profile-track-badge')?.textContent === '미등록'"),
                err_msg="Failed to unregister second_creator via popup",
            )
            harness.close_tab(pop_tid2)
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    """(() => {
                      const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                      return s?.getElementById('xpms-status')?.textContent === '미등록'
                        && s?.getElementById('xpms-track-btn')?.textContent === '프로필 등록';
                    })()""",
                ),
                timeout=6.0,
                err_msg="HUD did not sync back to 미등록 / 프로필 등록 after popup unregister",
            )
            print("  [PASS] Unregister profile button verified (Popup + HUD sync)!")

            # 5) Open real Options UI, change programFolderName & timeSeparator, then register & unregister third_user via HUD button!
            opt_tid, opt_sid = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/options/options.html")
            wait_until(
                lambda: eval_js(harness.cdp, opt_sid, "document.getElementById('input-program-folder')?.value === 'XProfileMediaSaver'"),
                err_msg="Options page did not load settings",
            )
            eval_js(
                harness.cdp,
                opt_sid,
                """(() => {
                  document.getElementById('input-program-folder').value = 'MyXArchive';
                  document.getElementById('select-time-sep').value = '.';
                  document.getElementById('opt-exclude-retweets').checked = true;
                  document.getElementById('btn-save-settings').click();
                  return true;
                })()""",
            )
            time.sleep(0.4)
            harness.close_tab(opt_tid)

            harness.cdp.call("Page.navigate", {"url": "https://x.com/third_user"}, session_id=page_sid)
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    """(() => {
                      const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                      return s?.getElementById('xpms-unsaved')?.textContent === '1'
                        && s?.getElementById('xpms-track-btn')?.textContent === '프로필 등록';
                    })()""",
                ),
                timeout=10.0,
                err_msg="Expected HUD unsaved=1 and 프로필 등록 button on third_user",
            )
            eval_js(
                harness.cdp,
                page_sid,
                "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
            )
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    """(() => {
                      const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                      return s?.getElementById('xpms-track-btn')?.textContent === '등록 취소'
                        && s?.getElementById('xpms-status')?.textContent === '자동 저장 중';
                    })()""",
                ),
                timeout=6.0,
                err_msg="HUD button click did not register third_user",
            )
            third_dir = harness.downloads_dir / "MyXArchive" / "third_user"
            wait_until(
                lambda: len(completed_files(third_dir)) == 1,
                timeout=12.0,
                err_msg="Custom program folder / time separator did not apply on third_user after HUD register",
            )
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                ),
                timeout=8.0,
                err_msg="Expected HUD unsaved=0 after third_user download",
            )
            third_file = completed_files(third_dir)[0].name
            print("  [PASS] Custom Options + HUD register applied:", third_file)
            assert "third_user_2026.11.11_11.11.11_커스텀폴더이름테스트.jpg" == third_file

            # Now test HUD unregister button ("등록 취소") directly
            eval_js(
                harness.cdp,
                page_sid,
                "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
            )
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    """(() => {
                      const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                      return s?.getElementById('xpms-track-btn')?.textContent === '프로필 등록'
                        && s?.getElementById('xpms-status')?.textContent === '미등록';
                    })()""",
                ),
                timeout=6.0,
                err_msg="HUD 등록 취소 button click did not revert HUD to 미등록",
            )
            if sw_sid:
                settings_after_hud_unreg = eval_js(
                    harness.cdp, sw_sid, "chrome.storage.local.get('xpms_settings')"
                )
                tracked_list = (settings_after_hud_unreg or {}).get("xpms_settings", {}).get("trackedProfiles", [])
                assert "third_user" not in tracked_list, f"third_user should be removed from trackedProfiles: {tracked_list}"
            print("  [PASS] HUD 등록 취소 button verified!")

            # 6) Failure rollback + unsaved tracker inspection + Popup retry button test (HTTP 500 -> error row -> clear -> click retry -> HTTP 200 succeeds)
            media_srv.fail_always_paths.add("/pbs.twimg.com/media/mock_retry_777.jpg")
            harness.cdp.call("Page.navigate", {"url": "https://x.com/retry_user"}, session_id=page_sid)
            open_popup_and_register("retry_user", expected_unsaved="1")
            retry_dir = harness.downloads_dir / "MyXArchive" / "retry_user"
            if sw_sid:
                wait_until(
                    lambda: (eval_js(harness.cdp, sw_sid, "chrome.storage.local.get('xpms_runtime')") or {}).get("xpms_runtime", {}).get("totalErrors", 0) >= 1,
                    timeout=12.0,
                    err_msg="Expected download failure to increment totalErrors",
                )
            else:
                time.sleep(1.5)
            assert len(completed_files(retry_dir)) == 0, f"Failed download should not remain on disk: {completed_files(retry_dir)}"
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '1'",
                ),
                timeout=6.0,
                err_msg="Failed file should stay unsaved=1",
            )

            # Inspect error row in Popup #unsaved-list, clear server error, and click Popup #btn-retry-unsaved
            pop_tid3, pop_sid3 = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/popup/popup.html")
            try:
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        pop_sid3,
                        """(() => {
                          const row = document.querySelector('#unsaved-list li.is-error');
                          const txt = row?.textContent || '';
                          return txt.includes('재시도성공테스트.jpg') && txt.includes('다운로드 오류');
                        })()""",
                    ),
                    timeout=8.0,
                    err_msg="Expected Popup unsaved-list to display failed retry_user item with 다운로드 오류",
                )
                media_srv.fail_always_paths.discard("/pbs.twimg.com/media/mock_retry_777.jpg")
                eval_js(harness.cdp, pop_sid3, "document.getElementById('btn-retry-unsaved').click()")
            finally:
                harness.close_tab(pop_tid3)

            wait_until(
                lambda: len(completed_files(retry_dir)) == 1,
                timeout=12.0,
                err_msg="Expected Popup btn-retry-unsaved to download retry_user media",
            )
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                ),
                timeout=8.0,
                err_msg="Expected HUD unsaved=0 after retry succeeded",
            )
            retry_file = completed_files(retry_dir)[0].name
            print("  [PASS] Failure rollback, unsaved tracker & retry succeeded:", retry_file)
            assert "retry_user_2026.11.11_11.11.11_재시도성공테스트.jpg" == retry_file

            # 7) Video delivery cases: ?tag=403 fallback, HLS (.m3u8) Offscreen stitch, Unified Card video
            harness.cdp.call("Page.navigate", {"url": "https://x.com/video_cases"}, session_id=page_sid)
            open_popup_and_register("video_cases", expected_unsaved="3")
            vc_dir = harness.downloads_dir / "MyXArchive" / "video_cases"
            wait_until(
                lambda: len(completed_files(vc_dir)) >= 3,
                timeout=15.0,
                err_msg="Expected 3 video files (?tag fallback, HLS stitch, unified card) in video_cases",
            )
            time.sleep(0.5)
            vc_files = sorted(p.name for p in completed_files(vc_dir))
            print("  [PASS] Video edge cases saved:", vc_files)
            assert len(vc_files) == 3, f"Expected 3 video files, got {vc_files}"
            tag_vid = next(vc_dir.glob("*태그403폴백영상.mp4"))
            assert tag_vid.read_bytes() == b"FAKE_VIDEO_BYTES:CLEAN_TAG_BYPASS", "Expected clean tag-stripped fallback video bytes"
            hls_vid = next(vc_dir.glob("*HLS전용스트림영상.mp4"))
            assert hls_vid.read_bytes() == b"INIT_BYTES|SEG1_BYTES|SEG2_BYTES", f"Unexpected HLS stitched bytes: {hls_vid.read_bytes()}"
            uc_vid = next(vc_dir.glob("*유니파이드카드영상.mp4"))
            assert b"unified_card_953.mp4" in uc_vid.read_bytes()

            # 8) Zero-GraphQL React Fiber + direct <video> tag fallback extraction
            harness.cdp.call("Page.navigate", {"url": "https://x.com/fiber_only_user"}, session_id=page_sid)
            open_popup_and_register("fiber_only_user", expected_unsaved="2")
            fiber_dir = harness.downloads_dir / "MyXArchive" / "fiber_only_user"
            wait_until(
                lambda: len(completed_files(fiber_dir)) >= 2,
                timeout=15.0,
                err_msg="Expected 2 videos extracted via React Fiber + direct <video> tag",
            )
            time.sleep(0.5)
            fiber_files = sorted(p.name for p in completed_files(fiber_dir))
            print("  [PASS] Zero-GraphQL Fiber + <video> fallback saved:", fiber_files)
            assert len(fiber_files) == 2
            assert b"fiber_832k.mp4" in next(fiber_dir.glob("*파이버추출영상.mp4")).read_bytes()
            assert b"dom_direct_gif.mp4" in next(fiber_dir.glob("*직접비디오태그.mp4")).read_bytes()

            # Reload remembered fiber_only_user and verify 0 duplicate files
            harness.cdp.call("Page.reload", {"ignoreCache": True}, session_id=page_sid)
            time.sleep(1.2)
            assert len(completed_files(fiber_dir)) == 2, "Duplicate files created on fiber_only_user reload"

            # 9) Renamed GraphQL operation (UserMediaV2) with timeline.instructions (without timeline_v2)
            harness.cdp.call("Page.navigate", {"url": "https://x.com/renamed_op_user"}, session_id=page_sid)
            open_popup_and_register("renamed_op_user", expected_unsaved="1")
            renamed_dir = harness.downloads_dir / "MyXArchive" / "renamed_op_user"
            wait_until(
                lambda: len(completed_files(renamed_dir)) == 1,
                timeout=12.0,
                err_msg="Expected renamed GraphQL operation UserMediaV2 video to save",
            )
            renamed_files = [p.name for p in completed_files(renamed_dir)]
            print("  [PASS] Renamed GraphQL op + alternate schema saved:", renamed_files)
            assert b"renamed_op_970.mp4" in completed_files(renamed_dir)[0].read_bytes()
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                ),
                timeout=8.0,
                err_msg="Expected HUD unsaved to reach 0 after renamed_op_user download completes",
            )

            # 9b) Textless (captionless) feed media saving E2E check
            harness.cdp.call("Page.navigate", {"url": "https://x.com/textless_user"}, session_id=page_sid)
            textless_dir = harness.downloads_dir / "MyXArchive" / "textless_user"
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '4'",
                ),
                timeout=10.0,
                err_msg="Expected HUD unsaved=4 on textless_user",
            )
            eval_js(
                harness.cdp,
                page_sid,
                "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
            )
            wait_until(
                lambda: len(completed_files(textless_dir)) == 4,
                timeout=12.0,
                err_msg="Expected all 4 textless media files to download",
            )
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                ),
                timeout=8.0,
                err_msg="Expected HUD unsaved=0 after textless_user download completes",
            )
            textless_files = sorted(p.name for p in completed_files(textless_dir))
            print("  [PASS] Textless feed files saved:", textless_files)
            dom_local_ts = (
                datetime(2026, 11, 12, 3, 4, 5, tzinfo=timezone.utc)
                .astimezone()
                .strftime("%Y.%m.%d_%H.%M.%S")
            )
            expected_textless = sorted(
                [
                    "textless_user_2026.11.11_11.11.11.jpg",
                    "textless_user_2026.11.11_12.00.00_1.jpg",
                    "textless_user_2026.11.11_12.00.00_2.png",
                    f"textless_user_{dom_local_ts}.webp",
                ]
            )
            assert textless_files == expected_textless, f"Unexpected textless filenames: {textless_files} vs {expected_textless}"

            # 9c) Profile owner comment/reply media on /<handle>/status/<id> (excluding other commenters)
            harness.cdp.call("Page.navigate", {"url": "https://x.com/reply_owner/status/1800000000000000980"}, session_id=page_sid)
            reply_dir = harness.downloads_dir / "MyXArchive" / "reply_owner"
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    """(() => {
                      const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                      return s?.getElementById('xpms-handle')?.textContent === '@reply_owner'
                        && s?.getElementById('xpms-unsaved')?.textContent === '3';
                    })()""",
                ),
                timeout=10.0,
                err_msg="Expected /status/ HUD to recognize @reply_owner with unsaved=3 (focal + 2 owner replies, excluding other commenter)",
            )
            assert len(completed_files(reply_dir)) == 0, "Unregistered /status/ profile must not auto-save"
            eval_js(
                harness.cdp,
                page_sid,
                "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
            )
            wait_until(
                lambda: len(completed_files(reply_dir)) == 3,
                timeout=12.0,
                err_msg="Expected 3 files (focal + 2 owner replies) in reply_owner",
            )
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                ),
                timeout=8.0,
                err_msg="Expected HUD unsaved=0 after reply_owner download completes",
            )
            reply_files = sorted(p.name for p in completed_files(reply_dir))
            print("  [PASS] Owner comment/reply files saved (others excluded):", reply_files)
            expected_reply_files = sorted(
                [
                    "reply_owner_2026.11.11_11.11.11_메인포스트.jpg",
                    "reply_owner_2026.11.11_11.11.11_주인댓글미디어.jpg",
                    "reply_owner_2026.11.11_11.11.13.mp4",
                ]
            )
            assert reply_files == expected_reply_files, f"Unexpected reply_owner files: {reply_files} vs {expected_reply_files}"
            reply_all_bytes = b"||".join(p.read_bytes() for p in completed_files(reply_dir))
            assert b"other_commenter_meme" not in reply_all_bytes, "Other commenter reply media leaked into reply_owner folder!"

            # Uncheck opt-include-owner-replies in Popup -> verify subsequent owner reply is excluded
            pop_tid4, pop_sid4 = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/popup/popup.html")
            try:
                wait_until(
                    lambda: eval_js(harness.cdp, pop_sid4, "document.getElementById('opt-include-owner-replies')?.checked === true"),
                    timeout=6.0,
                    err_msg="Expected opt-include-owner-replies to default to checked",
                )
                eval_js(harness.cdp, pop_sid4, "document.getElementById('opt-include-owner-replies').click()")
                wait_until(
                    lambda: eval_js(harness.cdp, pop_sid4, "document.getElementById('opt-include-owner-replies')?.checked === false"),
                    timeout=4.0,
                    err_msg="Failed to uncheck opt-include-owner-replies",
                )
            finally:
                harness.close_tab(pop_tid4)
            time.sleep(0.3)

            eval_js(
                harness.cdp,
                page_sid,
                """(async () => {
                  const vars = encodeURIComponent(JSON.stringify({ focalTweetId: "1800000000000000980", cursor: "late_reply" }));
                  await fetch(`/i/api/graphql/mockHash8/TweetDetail?variables=${vars}`);
                })()""",
            )
            time.sleep(1.0)
            assert len(completed_files(reply_dir)) == 3, f"Owner reply downloaded despite opt-include-owner-replies=false: {completed_files(reply_dir)}"
            print("  [PASS] opt-include-owner-replies=false excluded subsequent owner reply!")

            # 9d) Multi-media posts: 4-item mixed, split UserMedia tweetId, DOM <img> + bg-image + lazy src, and multi-video Fiber slots
            harness.cdp.call("Page.navigate", {"url": "https://x.com/multimedia_user"}, session_id=page_sid)
            mm_dir = harness.downloads_dir / "MyXArchive" / "multimedia_user"
            try:
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '11'",
                    ),
                    timeout=10.0,
                    err_msg="Expected HUD unsaved=11 on multimedia_user",
                )
            except AssertionError:
                print(
                    "  [DIAG multi_media]",
                    eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent",
                    ),
                    eval_js(harness.cdp, sw_sid, "chrome.storage.local.get(null)") if sw_sid else None,
                )
                raise
            eval_js(
                harness.cdp,
                page_sid,
                "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
            )
            wait_until(
                lambda: len(completed_files(mm_dir)) == 11,
                timeout=15.0,
                err_msg=f"Expected all 11 multi-media files to download in {mm_dir}",
            )
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                ),
                timeout=10.0,
                err_msg="Expected HUD unsaved=0 after multimedia_user downloads complete",
            )
            mm_files = sorted(p.name for p in completed_files(mm_dir))
            print("  [PASS] Multi-media files saved (11/11):", mm_files)
            fiber_mm_ts = (
                datetime(2026, 11, 11, 2, 11, 11, tzinfo=timezone.utc)
                .astimezone()
                .strftime("%Y.%m.%d_%H.%M.%S")
            )
            expected_mm_files = sorted(
                [
                    "multimedia_user_2026.11.11_11.11.11_혼합4개_1.jpg",
                    "multimedia_user_2026.11.11_11.11.11_혼합4개_2.mp4",
                    "multimedia_user_2026.11.11_11.11.11_혼합4개_3.png",
                    "multimedia_user_2026.11.11_11.11.11_혼합4개_4.mp4",
                    "multimedia_user_2026.11.11_11.11.11_분할그리드_1.jpg",
                    "multimedia_user_2026.11.11_11.11.11_분할그리드_2.jpg",
                    f"multimedia_user_{dom_local_ts}_DOM3종혼합_1.jpg",
                    f"multimedia_user_{dom_local_ts}_DOM3종혼합_2.png",
                    f"multimedia_user_{dom_local_ts}_DOM3종혼합_3.jpg",
                    f"multimedia_user_{fiber_mm_ts}_다중영상파이버_1.mp4",
                    f"multimedia_user_{fiber_mm_ts}_다중영상파이버_2.mp4",
                ]
            )
            assert mm_files == expected_mm_files, f"Unexpected multi-media filenames: {mm_files} vs {expected_mm_files}"
            assert b"mm_vid_a.mp4" in next(mm_dir.glob("*다중영상파이버_1.mp4")).read_bytes()
            assert b"mm_vid_b.mp4" in next(mm_dir.glob("*다중영상파이버_2.mp4")).read_bytes()

            # 10) Verify serialized runtime counters (0 lost updates across concurrent download workers)
            if sw_sid:
                runtime_data = eval_js(harness.cdp, sw_sid, "chrome.storage.local.get('xpms_runtime')")
                rt_obj = runtime_data.get("xpms_runtime", {})
                print("  Runtime counters:", {k: rt_obj.get(k) for k in ("totalSaved", "totalErrors")})
                recent_summary = [
                    (entry.get("profileHandle"), entry.get("filename"), entry.get("status"))
                    for entry in (rt_obj.get("recentLogs") or [])
                ]
                assert rt_obj.get("totalSaved") == 36, (
                    f"Expected exact totalSaved=36 (25+11), got {rt_obj.get('totalSaved')}; "
                    f"recentLogs={recent_summary}"
                )

            # 11) Verify permission alert/banner CSS [hidden] hiding, stale self-heal, custom_folder -> downloads switch, and CUSTOM_DIR_REAUTHORIZED sync
            harness.cdp.call("Page.navigate", {"url": "https://x.com/permtest_user"}, session_id=page_sid)
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '1'",
                ),
                timeout=10.0,
                err_msg="Expected HUD unsaved=1 on permtest_user",
            )

            # 11a) Verify downloads mode visually hides #permission-alert, #reauth-banner (even with ?reauth=1), and #xpms-reauth-btn
            p_tid, p_sid = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/popup/popup.html")
            o_tid, o_sid = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/options/options.html?reauth=1")
            try:
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        p_sid,
                        "document.getElementById('storage-mode-badge')?.textContent === '기본 다운로드 폴더'",
                    ),
                    timeout=6.0,
                    err_msg="Popup did not load in downloads mode",
                )
                pop_alert_display = eval_js(
                    harness.cdp,
                    p_sid,
                    "({hidden: document.getElementById('permission-alert')?.hidden, display: getComputedStyle(document.getElementById('permission-alert')).display})",
                )
                assert pop_alert_display["hidden"] is True and pop_alert_display["display"] == "none", (
                    f"Popup permission-alert must have display:none when hidden: {pop_alert_display}"
                )

                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        o_sid,
                        "document.getElementById('mode-downloads')?.checked === true && location.search === ''",
                    ),
                    timeout=6.0,
                    err_msg="Options did not strip ?reauth=1 in downloads mode",
                )
                opt_banner_display = eval_js(
                    harness.cdp,
                    o_sid,
                    "({hidden: document.getElementById('reauth-banner')?.hidden, display: getComputedStyle(document.getElementById('reauth-banner')).display})",
                )
                assert opt_banner_display["hidden"] is True and opt_banner_display["display"] == "none", (
                    f"Options reauth-banner must have display:none when hidden: {opt_banner_display}"
                )
                hud_reauth_display = eval_js(
                    harness.cdp,
                    page_sid,
                    "getComputedStyle(document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-reauth-btn')).display",
                )
                assert hud_reauth_display == "none", f"Expected HUD reauth-btn hidden in downloads mode, got {hud_reauth_display}"

                # 11b) Stale customDirNeedsPermission=true in downloads mode self-heals on GET_STATUS
                assert sw_sid is not None
                eval_js(
                    harness.cdp,
                    sw_sid,
                    """(async () => {
                      const d = await chrome.storage.local.get('xpms_runtime');
                      await chrome.storage.local.set({ xpms_runtime: { ...(d.xpms_runtime || {}), customDirNeedsPermission: true } });
                      return true;
                    })()""",
                )
                healed_status = eval_js(
                    harness.cdp,
                    p_sid,
                    "chrome.runtime.sendMessage({ type: 'GET_STATUS' })",
                )
                assert healed_status["runtime"]["customDirNeedsPermission"] is False, (
                    f"Expected GET_STATUS to self-heal stale customDirNeedsPermission in downloads mode: {healed_status}"
                )
                badge_healed = eval_js(harness.cdp, sw_sid, "chrome.action.getBadgeText({})")
                assert badge_healed == "", f"Expected empty action badge after self-heal, got {badge_healed!r}"

                # 11c) Switch to custom_folder (no handle -> PERMISSION_REQUIRED / NO_CUSTOM_HANDLE) and register permtest_user
                eval_js(
                    harness.cdp,
                    p_sid,
                    "chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { storageMode: 'custom_folder', customDirName: 'TestMissingDir' } })",
                )
                eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        p_sid,
                        """(() => {
                          const pa = document.getElementById('permission-alert');
                          return Boolean(pa && pa.hidden === false && getComputedStyle(pa).display !== 'none');
                        })()""",
                    ),
                    timeout=8.0,
                    err_msg="Popup permission-alert did not appear in custom_folder error state",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        o_sid,
                        """(() => {
                          const rb = document.getElementById('reauth-banner');
                          return Boolean(rb && rb.hidden === false && getComputedStyle(rb).display !== 'none');
                        })()""",
                    ),
                    timeout=8.0,
                    err_msg="Options reauth-banner did not appear in custom_folder error state",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "getComputedStyle(document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-reauth-btn')).display !== 'none'",
                    ),
                    timeout=8.0,
                    err_msg="HUD reauth-btn did not appear in custom_folder error state",
                )
                badge_warn = eval_js(harness.cdp, sw_sid, "chrome.action.getBadgeText({})")
                assert badge_warn == "!", f"Expected '!' badge in permission warning state, got {badge_warn!r}"

                # Verify OPEN_OPTIONS_REAUTH reuses existing Options tab instead of opening a duplicate tab
                eval_js(harness.cdp, p_sid, "chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS_REAUTH' })")
                time.sleep(0.4)
                opt_tab_count = eval_js(
                    harness.cdp,
                    sw_sid,
                    "(async () => (await chrome.tabs.query({ url: chrome.runtime.getURL('src/options/options.html') + '*' })).length)()",
                )
                assert opt_tab_count == 1, f"Expected OPEN_OPTIONS_REAUTH to reuse single Options tab, got {opt_tab_count}"

                # Click '#btn-alert-use-downloads' in Popup -> clears ALL 3 UI warnings & resumes blocked permtest_user download!
                eval_js(harness.cdp, p_sid, "document.getElementById('btn-alert-use-downloads').click()")
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        p_sid,
                        "document.getElementById('permission-alert')?.hidden === true && getComputedStyle(document.getElementById('permission-alert')).display === 'none'",
                    ),
                    timeout=8.0,
                    err_msg="Popup permission-alert stayed visible after switching to default downloads",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        o_sid,
                        "document.getElementById('reauth-banner')?.hidden === true && getComputedStyle(document.getElementById('reauth-banner')).display === 'none' && location.search === ''",
                    ),
                    timeout=8.0,
                    err_msg="Options reauth-banner stayed visible after switching to default downloads",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "getComputedStyle(document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-reauth-btn')).display === 'none'",
                    ),
                    timeout=8.0,
                    err_msg="HUD reauth-btn stayed visible after switching to default downloads",
                )
                perm_dir = harness.downloads_dir / "MyXArchive" / "permtest_user"
                wait_until(
                    lambda: len(completed_files(perm_dir)) == 1,
                    timeout=12.0,
                    err_msg="Blocked permtest_user photo did not resume download after switching to default downloads",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                    ),
                    timeout=8.0,
                    err_msg="Expected HUD unsaved=0 after permtest_user download resumed",
                )
                badge_cleared = eval_js(harness.cdp, sw_sid, "chrome.action.getBadgeText({})")
                assert badge_cleared == "", f"Expected empty action badge after switch, got {badge_cleared!r}"

                # 11d) Verify CUSTOM_DIR_REAUTHORIZED clears warning even when pendingCustomDirTasks is empty
                eval_js(
                    harness.cdp,
                    p_sid,
                    "chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { storageMode: 'custom_folder' } })",
                )
                eval_js(
                    harness.cdp,
                    sw_sid,
                    """(async () => {
                      const d = await chrome.storage.local.get('xpms_runtime');
                      await chrome.storage.local.set({ xpms_runtime: { ...(d.xpms_runtime || {}), customDirNeedsPermission: true } });
                      return true;
                    })()""",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "getComputedStyle(document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-reauth-btn')).display !== 'none'",
                    ),
                    timeout=6.0,
                    err_msg="HUD reauth-btn did not appear when customDirNeedsPermission=true",
                )
                reauth_res = eval_js(
                    harness.cdp,
                    p_sid,
                    "chrome.runtime.sendMessage({ type: 'CUSTOM_DIR_REAUTHORIZED' })",
                )
                assert reauth_res and reauth_res.get("ok") is True, f"CUSTOM_DIR_REAUTHORIZED failed: {reauth_res}"
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "getComputedStyle(document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-reauth-btn')).display === 'none'",
                    ),
                    timeout=6.0,
                    err_msg="HUD reauth-btn did not hide after CUSTOM_DIR_REAUTHORIZED",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        o_sid,
                        "document.getElementById('reauth-banner')?.hidden === true && getComputedStyle(document.getElementById('reauth-banner')).display === 'none'",
                    ),
                    timeout=6.0,
                    err_msg="Options reauth-banner stayed visible after CUSTOM_DIR_REAUTHORIZED (or missing handle state)",
                )
                eval_js(
                    harness.cdp,
                    p_sid,
                    "chrome.runtime.sendMessage({ type: 'RESET_TO_DEFAULT_STORAGE' })",
                )
                print("  [PASS] Permission banner/alert hiding, self-heal, reauth tab reuse & downloads fallback verified!")
            finally:
                harness.close_tab(p_tid)
                harness.close_tab(o_tid)

            # 12) Verify photo Offscreen Blob fallback + RETRY_UNSAVED unstalling pre-header AND post-header in_progress stalled downloads
            media_srv.stall_once_paths.add("/pbs.twimg.com/media/mock_stall_1.jpg")
            media_srv.stall_body_once_paths.add("/pbs.twimg.com/media/mock_stall_body.jpg")
            media_srv.fail_once_paths.add("/pbs.twimg.com/media/mock_fallback_photo.jpg")
            try:
                harness.cdp.call("Page.navigate", {"url": "https://x.com/stalltest_user"}, session_id=page_sid)
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '3'",
                    ),
                    timeout=10.0,
                    err_msg="Expected HUD unsaved=3 on stalltest_user",
                )
                eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
                )
                stall_dir = harness.downloads_dir / "MyXArchive" / "stalltest_user"
                wait_until(
                    lambda: any("포토폴백테스트" in p.name for p in completed_files(stall_dir)),
                    timeout=12.0,
                    err_msg="Expected photo Offscreen Blob fallback to recover fail_once photo without manual retry",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '2'",
                    ),
                    timeout=8.0,
                    err_msg="Expected HUD unsaved=2 while pre-header & post-header downloads are stalled",
                )
                eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-unsaved-toggle').click()",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        """(() => {
                          const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                          const txt = s?.getElementById('xpms-unsaved-panel')?.textContent || '';
                          return txt.includes('저장 진행 중') && Boolean(s?.getElementById('xpms-retry-btn'));
                        })()""",
                    ),
                    timeout=6.0,
                    err_msg="Expected HUD unsaved drawer to show '저장 진행 중' and retry button while stalled",
                )
                eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-retry-btn').click()",
                )
                try:
                    wait_until(
                        lambda: len(completed_files(stall_dir)) == 3,
                        timeout=12.0,
                        err_msg="Expected RETRY_UNSAVED to abort/cancel stalled downloads and save all 3 stalltest_user files",
                    )
                except AssertionError:
                    print(
                        "  [DIAG stalltest]",
                        [p.name for p in stall_dir.iterdir()] if stall_dir.exists() else [],
                        eval_js(harness.cdp, page_sid, "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved-panel')?.innerText"),
                        eval_js(harness.cdp, sw_sid, "chrome.downloads.search({ orderBy: ['-startTime'], limit: 6 })") if sw_sid else None,
                    )
                    raise
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                    ),
                    timeout=8.0,
                    err_msg="Expected HUD unsaved=0 after stalled downloads retried and finished",
                )
                stall_files = sorted(p.name for p in completed_files(stall_dir))
                assert stall_files == [
                    "stalltest_user_2026.11.11_11.11.11_대기멈춤테스트.jpg",
                    "stalltest_user_2026.11.11_11.11.11_본문멈춤테스트.jpg",
                    "stalltest_user_2026.11.11_11.11.11_포토폴백테스트.jpg",
                ], f"Unexpected stalltest files: {stall_files}"
                if sw_sid:
                    rt_after = (eval_js(harness.cdp, sw_sid, "chrome.storage.local.get('xpms_runtime')") or {}).get("xpms_runtime", {})
                    assert rt_after.get("totalErrors") == 1, (
                        f"Expected RETRY_ABORTED not to increment totalErrors (expected 1, got {rt_after.get('totalErrors')})"
                    )
                print("  [PASS] Photo Offscreen fallback + pre-header & post-header RETRY_UNSAVED recovery verified:", stall_files)
            finally:
                media_srv.release_stalls()

            assert not page_errors, f"Page JS errors detected: {page_errors}"
            assert not sw_errors, f"Service Worker JS errors detected: {sw_errors}"
            print("  [PASS] Virtual X Profile E2E Suite passed with 0 errors!")
        finally:
            try:
                harness.cdp.call("Fetch.disable", session_id=page_sid)
            except Exception:
                pass
            harness.close_tab(target_id)


def run_live_x_integration_test(harness: ChromeHarness) -> None:
    print("\n=== [Suite 3] Live https://x.com Integration Test (No Interception) ===")
    assert harness.cdp is not None
    target_id, sid = harness.open_tab("https://x.com/NASA")

    console_errors: list[str] = []
    csp_errors: list[str] = []

    def on_live_event(msg):
        if msg.get("sessionId") != sid:
            return
        method = msg.get("method")
        params = msg.get("params", {})
        if method == "Runtime.exceptionThrown":
            console_errors.append(json.dumps(params, ensure_ascii=False))
        elif method == "Runtime.consoleAPICalled":
            if params.get("type") == "error":
                txt = " ".join(str(a.get("value") or a.get("description") or "") for a in params.get("args", []))
                if "Content Security Policy" in txt or "XPMS" in txt:
                    csp_errors.append(txt)

    harness.cdp.add_event_handler(on_live_event)

    # Wait for live X page hydration & extension HUD
    hud_found = False
    blocked_or_error = False
    res = {}
    for _ in range(24):
        time.sleep(0.5)
        res = eval_js(
            harness.cdp,
            sid,
            """(() => {
              const host = document.getElementById('xpms-hud-host');
              return {
                url: location.href,
                title: document.title,
                hasHud: Boolean(host && host.shadowRoot),
                hudHandle: host?.shadowRoot?.getElementById('xpms-handle')?.textContent || null,
                status: host?.shadowRoot?.getElementById('xpms-status')?.textContent || null,
                saved: host?.shadowRoot?.getElementById('xpms-saved')?.textContent || null,
                unsaved: host?.shadowRoot?.getElementById('xpms-unsaved')?.textContent || null,
                articleCount: document.querySelectorAll('article[data-testid="tweet"]').length,
                bodySnippet: (document.body?.innerText || '').slice(0, 160),
              };
            })()""",
        )
        if res and str(res.get("url", "")).startswith("chrome-error://"):
            blocked_or_error = True
            break
        if res and res.get("hasHud") and (res.get("articleCount", 0) > 0 or res.get("title")):
            hud_found = True
            if res.get("articleCount", 0) > 0:
                break

    print("  Live x.com/NASA status:", json.dumps(res, ensure_ascii=False))
    assert not csp_errors, f"CSP errors affecting extension on live x.com: {csp_errors}"
    assert not console_errors, f"Uncaught runtime exceptions on live x.com: {console_errors}"

    if blocked_or_error:
        print("  Note: Live x.com returned an HTTP 403 / error page to headless Chrome (anti-bot/access gate respected without bypassing).")
    else:
        assert hud_found, "HUD failed to mount on live x.com/NASA"
        nasa_dir = harness.downloads_dir / "MyXArchive" / "nasa"
        if nasa_dir.exists():
            live_files = list(nasa_dir.glob("*"))
            print(f"  Live NASA downloaded files ({len(live_files)}):", [f.name for f in live_files[:5]])
            for f in live_files:
                assert f.stat().st_size > 0, f"Empty file downloaded: {f}"
        else:
            print("  Note: Logged-out session on live x.com did not render public tweets/media (login gate or empty feed).")

    harness.close_tab(target_id)
    print("  [PASS] Live x.com integration check completed cleanly!")


def _probe_url_ok(url: str, timeout: float = 5.0) -> bool:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def run_real_environment_sandbox_tests() -> None:
    print("\n=== [Suite 4] Real-Environment Chrome Sandbox Verification ===")
    live_cdn_url = "https://pbs.twimg.com/profile_images/188302352/nasalogo_twitter_400x400.jpg"
    live_cdn_reachable = _probe_url_ok(live_cdn_url, timeout=5.0)

    def completed_files(folder: Path) -> list[Path]:
        if not folder.exists():
            return []
        return [
            p
            for p in folder.iterdir()
            if p.is_file() and not p.name.endswith(".crdownload") and not p.name.endswith(".tmp")
        ]

    # 4a-4d: Fresh Chrome sandbox (prompt_for_download=False)
    with MockMediaServer() as media_srv, ChromeHarness(prompt_for_download=False) as harness:
        sw_sid = wait_until(
            harness.find_service_worker_session,
            timeout=6.0,
            err_msg="Expected initial extension Service Worker session",
        )

        sw_errors: list[str] = []
        page_errors: list[str] = []
        target_id, page_sid = harness.open_tab("about:blank")

        def find_sw_target_id() -> str | None:
            targets = harness.cdp.call("Target.getTargets").get("targetInfos", [])
            for t in targets:
                if t.get("type") == "service_worker" and harness.ext_id in (t.get("url") or ""):
                    return t.get("targetId")
            return None

        def on_event(msg):
            sid = msg.get("sessionId")
            method = msg.get("method")
            params = msg.get("params", {})
            if method == "Runtime.exceptionThrown":
                if sid == page_sid:
                    page_errors.append(json.dumps(params, ensure_ascii=False))
                elif sid == sw_sid:
                    sw_errors.append(json.dumps(params, ensure_ascii=False))
                return
            if sid != page_sid or method != "Fetch.requestPaused":
                return

            req_id = params["requestId"]
            req_url = params["request"]["url"]
            u = urlparse(req_url)

            def respond(status: int, content_type: str, body_bytes: bytes):
                harness.cdp.call(
                    "Fetch.fulfillRequest",
                    {
                        "requestId": req_id,
                        "responseCode": status,
                        "responseHeaders": [
                            {"name": "Content-Type", "value": content_type},
                            {"name": "Access-Control-Allow-Origin", "value": "*"},
                        ],
                        "body": base64.b64encode(body_bytes).decode("ascii"),
                    },
                    session_id=page_sid,
                )

            try:
                if u.hostname in ("x.com", "www.x.com") and "/i/api/graphql/" in u.path:
                    from urllib.parse import unquote
                    op = u.path.split("/")[-1]
                    vars_q = dict(
                        pair.split("=", 1) for pair in u.query.split("&") if "=" in pair
                    ).get("variables", "{}")
                    vars_obj = json.loads(unquote(vars_q))
                    primary_id = vars_obj.get("screen_name") or vars_obj.get("userId")
                    key = f"{op}:{primary_id}"
                    respond(200, "application/json; charset=utf-8", json.dumps(sandbox_payloads.get(key, {"data": {}})).encode("utf-8"))
                elif u.hostname in ("x.com", "www.x.com"):
                    segs = [s for s in u.path.split("/") if s]
                    handle = segs[0] if segs else "swkill_artist"
                    if len(segs) >= 2 and segs[1] == "media" and handle == "mediagrid_user":
                        html = f"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>@mediagrid_user / X</title></head><body>
                        <ul role="list">
                          <li role="listitem">
                            <a href="/mediagrid_user/status/1800000000000001050/photo/1">
                              <img src="{media_srv.base_url}/pbs.twimg.com/media/mock_grid_a.jpg?format=jpg&name=small" />
                            </a>
                          </li>
                          <li role="listitem">
                            <a href="/mediagrid_user/status/1800000000000001050/photo/2">
                              <img src="{media_srv.base_url}/pbs.twimg.com/media/mock_grid_b.png?format=png&name=small" />
                            </a>
                          </li>
                        </ul></body></html>"""
                        respond(200, "text/html; charset=utf-8", html.encode("utf-8"))
                    else:
                        uid_map = {
                            "swkill_artist": "9101",
                            "livecdn_artist": "9102",
                            "opfs_artist": "9103",
                        }
                        uid = uid_map.get(handle, "9101")
                        html = f"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>@{handle} / X</title></head><body>
                        <div id="timeline"></div>
                        <script>
                          window.addEventListener('DOMContentLoaded', () => {{
                            fetch('/i/api/graphql/mockSandbox/UserByScreenName?variables=' + encodeURIComponent(JSON.stringify({{screen_name: '{handle}'}})));
                            fetch('/i/api/graphql/mockSandbox/UserTweets?variables=' + encodeURIComponent(JSON.stringify({{userId: '{uid}', count: 40}})));
                          }});
                        </script></body></html>"""
                        respond(200, "text/html; charset=utf-8", html.encode("utf-8"))
                else:
                    harness.cdp.call("Fetch.continueRequest", {"requestId": req_id}, session_id=page_sid)
            except Exception as exc:
                print("[Sandbox Fetch mock error]", req_url, exc)

        ts_utc = "Wed Nov 11 02:11:11 +0000 2026"
        batch_entries = []
        for idx in range(1, 26):
            tid = str(1900000000000000000 + idx)
            batch_entries.append({
                "entryId": f"tweet-{tid}",
                "content": {
                    "itemContent": {
                        "tweet_results": {
                            "result": {
                                "__typename": "Tweet",
                                "rest_id": tid,
                                "core": {"user_results": {"result": {"core": {"screen_name": "swkill_artist"}}}},
                                "legacy": {
                                    "created_at": ts_utc,
                                    "full_text": f"배치항목_{idx:02d}",
                                    "extended_entities": {
                                        "media": [{
                                            "media_key": f"3_9101_{idx}",
                                            "type": "photo",
                                            "media_url_https": f"{media_srv.base_url}/pbs.twimg.com/media/swkill_{idx}.jpg",
                                        }]
                                    },
                                },
                            }
                        }
                    }
                },
            })

        sandbox_payloads = {
            "UserByScreenName:swkill_artist": {
                "data": {"user": {"result": {"__typename": "User", "rest_id": "9101", "core": {"screen_name": "swkill_artist"}}}}
            },
            "UserTweets:9101": {
                "data": {"user": {"result": {"__typename": "User", "rest_id": "9101", "timeline_v2": {"timeline": {"instructions": [{"type": "TimelineAddEntries", "entries": batch_entries}]}}}}}
            },
            "UserByScreenName:livecdn_artist": {
                "data": {"user": {"result": {"__typename": "User", "rest_id": "9102", "core": {"screen_name": "livecdn_artist"}}}}
            },
            "UserTweets:9102": {
                "data": {
                    "user": {
                        "result": {
                            "__typename": "User",
                            "rest_id": "9102",
                            "timeline_v2": {
                                "timeline": {
                                    "instructions": [{
                                        "type": "TimelineAddEntries",
                                        "entries": [{
                                            "entryId": "tweet-1900000000000000201",
                                            "content": {
                                                "itemContent": {
                                                    "tweet_results": {
                                                        "result": {
                                                            "__typename": "Tweet",
                                                            "rest_id": "1900000000000000201",
                                                            "core": {"user_results": {"result": {"core": {"screen_name": "livecdn_artist"}}}},
                                                            "legacy": {
                                                                "created_at": ts_utc,
                                                                "full_text": "라이브CDN테스트",
                                                                "extended_entities": {
                                                                    "media": [{
                                                                        "media_key": "3_9102_1",
                                                                        "type": "photo",
                                                                        "media_url_https": live_cdn_url,
                                                                    }]
                                                                },
                                                            },
                                                        }
                                                    }
                                                }
                                            },
                                        }],
                                    }]
                                }
                            },
                        }
                    }
                }
            },
            "UserByScreenName:opfs_artist": {
                "data": {"user": {"result": {"__typename": "User", "rest_id": "9103", "core": {"screen_name": "opfs_artist"}}}}
            },
            "UserTweets:9103": {
                "data": {
                    "user": {
                        "result": {
                            "__typename": "User",
                            "rest_id": "9103",
                            "timeline_v2": {
                                "timeline": {
                                    "instructions": [{
                                        "type": "TimelineAddEntries",
                                        "entries": [{
                                            "entryId": "tweet-1900000000000000301",
                                            "content": {
                                                "itemContent": {
                                                    "tweet_results": {
                                                        "result": {
                                                            "__typename": "Tweet",
                                                            "rest_id": "1900000000000000301",
                                                            "core": {"user_results": {"result": {"core": {"screen_name": "opfs_artist"}}}},
                                                            "legacy": {
                                                                "created_at": ts_utc,
                                                                "full_text": "OPFS실쓰기테스트",
                                                                "extended_entities": {
                                                                    "media": [{
                                                                        "media_key": "3_9103_1",
                                                                        "type": "photo",
                                                                        "media_url_https": f"{media_srv.base_url}/pbs.twimg.com/media/mock_opfs_1.jpg",
                                                                    }]
                                                                },
                                                            },
                                                        }
                                                    }
                                                }
                                            },
                                        }],
                                    }]
                                }
                            },
                        }
                    }
                }
            },
        }

        harness.cdp.add_event_handler(on_event)
        harness.cdp.call(
            "Fetch.enable",
            {"patterns": [{"urlPattern": "https://x.com/*"}]},
            session_id=page_sid,
        )

        try:
            eval_js(
                harness.cdp,
                sw_sid,
                "chrome.storage.local.set({ xpms_settings: { enabled: true, excludeRetweets: true, includeOwnerReplies: true, includeVideos: true, showHud: true, storageMode: 'downloads', programFolderName: 'MyXArchive', timeSeparator: '.', maxCaptionLength: 60, autoScrollIntervalMs: 1400, trackedProfiles: [] } })",
            )

            # 4a) 25-item batch + hard MV3 Service Worker kill mid-queue
            media_srv.stall_once_paths.add("/pbs.twimg.com/media/swkill_1.jpg")
            media_srv.stall_once_paths.add("/pbs.twimg.com/media/swkill_2.jpg")
            media_srv.stall_body_once_paths.add("/pbs.twimg.com/media/swkill_3.jpg")
            media_srv.stall_body_once_paths.add("/pbs.twimg.com/media/swkill_4.jpg")
            try:
                harness.cdp.call("Page.navigate", {"url": "https://x.com/swkill_artist"}, session_id=page_sid)
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '25'",
                    ),
                    timeout=10.0,
                    err_msg="Expected HUD unsaved=25 on swkill_artist",
                )
                eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
                )
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        sw_sid,
                        """(async () => {
                          const s = await chrome.storage.session.get(['xpms_session_queued_tasks', 'xpms_session_pending_downloads']);
                          const qLen = s.xpms_session_queued_tasks?.unsavedTasks?.length || 0;
                          const pLen = Object.keys(s.xpms_session_pending_downloads || {}).length;
                          const alarm = await chrome.alarms.get('xpms_reconcile_alarm');
                          return qLen === 25 && pLen === 2 && Boolean(alarm);
                        })()""",
                    ),
                    timeout=10.0,
                    err_msg="Expected 25 persisted tasks, 2 in-progress downloads, and reconcile alarm before SW kill",
                )

                sw_tid = find_sw_target_id()
                assert sw_tid, "Could not locate SW targetId before kill"
                eval_js(harness.cdp, sw_sid, "(self.__xpmsKillProbe = 'alive_before_kill', true)")
                try:
                    harness.cdp.call("Target.detachFromTarget", {"sessionId": sw_sid})
                except Exception:
                    pass
                harness.cdp.call("Target.closeTarget", {"targetId": sw_tid})
                time.sleep(0.3)
            finally:
                media_srv.release_stalls()

            swkill_dir = harness.downloads_dir / "MyXArchive" / "swkill_artist"
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    """(() => {
                      const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                      return s?.getElementById('xpms-saved')?.textContent === '25'
                        && s?.getElementById('xpms-unsaved')?.textContent === '0';
                    })()""",
                ),
                timeout=25.0,
                err_msg="Expected HUD saved=25 and unsaved=0 after SW kill recovery",
            )
            wait_until(
                lambda: len(completed_files(swkill_dir)) == 25,
                timeout=10.0,
                err_msg=f"Expected all 25 swkill_artist files on disk after SW kill (got {len(completed_files(swkill_dir))})",
            )
            swkill_names = sorted(p.name for p in completed_files(swkill_dir))
            assert not any(" (1)" in name for name in swkill_names), f"Duplicate (1) files created after SW kill: {swkill_names}"
            assert any("배치항목_03.jpg" in name for name in swkill_names), f"Missing 배치항목_03.jpg: {swkill_names}"
            assert any("배치항목_04.jpg" in name for name in swkill_names), f"Missing 배치항목_04.jpg: {swkill_names}"
            stray_root_files = [
                p.name for p in completed_files(harness.downloads_dir) if p.name.startswith("swkill_")
            ]
            assert stray_root_files == [], f"Stray root downloads dropped outside subfolder: {stray_root_files}"
            fresh_sw_sid = wait_until(
                harness.find_service_worker_session,
                timeout=6.0,
                err_msg="Service Worker failed to wake up after kill",
            )
            marker_after = eval_js(harness.cdp, fresh_sw_sid, "self.__xpmsKillProbe ?? null")
            assert marker_after is None, f"Expected fresh SW VM after kill (heap marker survived: {marker_after!r})"
            sw_sid = fresh_sw_sid
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    sw_sid,
                    "(async () => (await chrome.alarms.get('xpms_reconcile_alarm')) === undefined || (await chrome.alarms.get('xpms_reconcile_alarm')) === null)()",
                ),
                timeout=8.0,
                err_msg="Expected xpms_reconcile_alarm to clear after queue emptied",
            )
            print("  [PASS 4a] MV3 SW killed mid-batch -> woke cleanly, restored 25/25 files without duplicates, cleared alarm!")

            # 4b) Real live HTTPS pbs.twimg.com CDN download
            if live_cdn_reachable:
                harness.cdp.call("Page.navigate", {"url": "https://x.com/livecdn_artist"}, session_id=page_sid)
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '1'",
                    ),
                    timeout=10.0,
                    err_msg="Expected HUD unsaved=1 on livecdn_artist",
                )
                eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
                )
                live_dir = harness.downloads_dir / "MyXArchive" / "livecdn_artist"
                wait_until(
                    lambda: len(completed_files(live_dir)) == 1,
                    timeout=15.0,
                    err_msg="Expected live pbs.twimg.com CDN file to download",
                )
                live_file = completed_files(live_dir)[0]
                assert live_file.stat().st_size > 1000, f"Unexpectedly small live CDN file: {live_file.stat().st_size}"
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '0'",
                    ),
                    timeout=8.0,
                    err_msg="Expected HUD unsaved=0 after live CDN download",
                )
                print(f"  [PASS 4b] Real live HTTPS pbs.twimg.com downloaded cleanly: {live_file.name} ({live_file.stat().st_size} bytes)")
            else:
                print("  [NOTE 4b] Skipped live pbs.twimg.com download check (offline / CDN unreachable in sandbox)")

            # 4c) custom_folder real OPFS FileSystemDirectoryHandle write
            opt_tid, opt_sid = harness.open_tab(f"chrome-extension://{harness.ext_id}/src/options/options.html")
            try:
                setup_res = eval_js(
                    harness.cdp,
                    opt_sid,
                    """(async () => {
                      const db = await import('/src/shared/db.js');
                      const root = await navigator.storage.getDirectory();
                      await db.saveDirectoryHandle(root);
                      await chrome.runtime.sendMessage({
                        type: 'UPDATE_SETTINGS',
                        settings: { storageMode: 'custom_folder', customDirName: 'OPFSSandbox' }
                      });
                      return true;
                    })()""",
                )
                assert setup_res is True
                harness.cdp.call("Page.navigate", {"url": "https://x.com/opfs_artist"}, session_id=page_sid)
                wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        page_sid,
                        "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '1'",
                    ),
                    timeout=10.0,
                    err_msg="Expected HUD unsaved=1 on opfs_artist",
                )
                eval_js(
                    harness.cdp,
                    page_sid,
                    "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
                )
                opfs_written = wait_until(
                    lambda: eval_js(
                        harness.cdp,
                        opt_sid,
                        """(async () => {
                          const root = await navigator.storage.getDirectory();
                          const prog = await root.getDirectoryHandle('MyXArchive').catch(() => null);
                          if (!prog) return null;
                          const prof = await prog.getDirectoryHandle('opfs_artist').catch(() => null);
                          if (!prof) return null;
                          for await (const [name, entry] of prof.entries()) {
                            if (entry.kind === 'file') {
                              const file = await entry.getFile();
                              const txt = await file.text();
                              if (txt.includes('mock_opfs_1')) return { name, size: file.size };
                            }
                          }
                          return null;
                        })()""",
                    ),
                    timeout=12.0,
                    err_msg="Expected custom_folder OPFS FileSystemDirectoryHandle write to complete",
                )
                rt_opfs = (eval_js(harness.cdp, sw_sid, "chrome.storage.local.get('xpms_runtime')") or {}).get("xpms_runtime", {})
                assert rt_opfs.get("customDirNeedsPermission") is False, f"Unexpected permission warning in OPFS custom_folder: {rt_opfs}"
                print(f"  [PASS 4c] custom_folder real OPFS FileSystemDirectoryHandle write verified: {opfs_written}")
                eval_js(harness.cdp, opt_sid, "chrome.runtime.sendMessage({ type: 'RESET_TO_DEFAULT_STORAGE' })")
            finally:
                harness.close_tab(opt_tid)

            # 4d) /media tab grid (li[role="listitem"]) DOM fallback
            harness.cdp.call("Page.navigate", {"url": "https://x.com/mediagrid_user/media"}, session_id=page_sid)
            wait_until(
                lambda: eval_js(
                    harness.cdp,
                    page_sid,
                    """(() => {
                      const s = document.getElementById('xpms-hud-host')?.shadowRoot;
                      return s?.getElementById('xpms-handle')?.textContent === '@mediagrid_user'
                        && s?.getElementById('xpms-unsaved')?.textContent === '2';
                    })()""",
                ),
                timeout=10.0,
                err_msg="Expected /media grid DOM fallback to recognize @mediagrid_user with unsaved=2",
            )
            eval_js(
                harness.cdp,
                page_sid,
                "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
            )
            grid_dir = harness.downloads_dir / "MyXArchive" / "mediagrid_user"
            wait_until(
                lambda: len(completed_files(grid_dir)) == 2,
                timeout=12.0,
                err_msg="Expected both /media grid li[role='listitem'] files to download",
            )
            grid_names = sorted(p.name for p in completed_files(grid_dir))
            assert any(n.endswith("_1.jpg") for n in grid_names) and any(n.endswith("_2.png") for n in grid_names), (
                f"Expected merged _1.jpg & _2.png filenames from /media grid, got {grid_names}"
            )
            print("  [PASS 4d] /media grid (li[role='listitem']) DOM fallback verified:", grid_names)

            assert not page_errors, f"Sandbox page JS errors: {page_errors}"
            assert not sw_errors, f"Sandbox SW JS errors: {sw_errors}"
        finally:
            try:
                harness.cdp.call("Fetch.disable", session_id=page_sid)
            except Exception:
                pass
            harness.close_tab(target_id)

    # 4e: Isolated Chrome sandbox with prompt_for_download=True ("다운로드 전에 각 파일의 저장 위치 확인")
    with MockMediaServer() as media_srv, ChromeHarness(prompt_for_download=True) as p_harness:
        p_sw_sid = wait_until(
            p_harness.find_service_worker_session,
            timeout=6.0,
            err_msg="Expected SW session in prompt_for_download sandbox",
        )
        p_tid, p_page_sid = p_harness.open_tab("about:blank")

        def on_prompt_fetch(msg):
            if msg.get("sessionId") != p_page_sid or msg.get("method") != "Fetch.requestPaused":
                return
            params = msg.get("params", {})
            req_id = params["requestId"]
            req_url = params["request"]["url"]
            u = urlparse(req_url)

            def respond(status: int, ctype: str, body_bytes: bytes):
                p_harness.cdp.call(
                    "Fetch.fulfillRequest",
                    {
                        "requestId": req_id,
                        "responseCode": status,
                        "responseHeaders": [{"name": "Content-Type", "value": ctype}],
                        "body": base64.b64encode(body_bytes).decode("ascii"),
                    },
                    session_id=p_page_sid,
                )

            if u.hostname in ("x.com", "www.x.com") and "/i/api/graphql/" in u.path:
                op = u.path.split("/")[-1]
                if op == "UserByScreenName":
                    body = {"data": {"user": {"result": {"__typename": "User", "rest_id": "9201", "core": {"screen_name": "prompt_artist"}}}}}
                else:
                    body = {
                        "data": {
                            "user": {
                                "result": {
                                    "__typename": "User",
                                    "rest_id": "9201",
                                    "timeline_v2": {
                                        "timeline": {
                                            "instructions": [{
                                                "type": "TimelineAddEntries",
                                                "entries": [{
                                                    "entryId": "tweet-1950000000000000001",
                                                    "content": {
                                                        "itemContent": {
                                                            "tweet_results": {
                                                                "result": {
                                                                    "__typename": "Tweet",
                                                                    "rest_id": "1950000000000000001",
                                                                    "core": {"user_results": {"result": {"core": {"screen_name": "prompt_artist"}}}},
                                                                    "legacy": {
                                                                        "created_at": "Wed Nov 11 02:11:11 +0000 2026",
                                                                        "full_text": "저장위치확인차단테스트",
                                                                        "extended_entities": {
                                                                            "media": [{
                                                                                "media_key": "3_9201_1",
                                                                                "type": "photo",
                                                                                "media_url_https": f"{media_srv.base_url}/pbs.twimg.com/media/mock_prompt_1.jpg",
                                                                            }]
                                                                        },
                                                                    },
                                                                }
                                                            }
                                                        }
                                                    },
                                                }],
                                            }]
                                        }
                                    },
                                }
                            }
                        }
                    }
                respond(200, "application/json; charset=utf-8", json.dumps(body).encode("utf-8"))
            elif u.hostname in ("x.com", "www.x.com"):
                html = """<!DOCTYPE html><html><head><meta charset="utf-8"><title>@prompt_artist / X</title></head><body>
                <script>
                  window.addEventListener('DOMContentLoaded', () => {
                    fetch('/i/api/graphql/mockPrompt/UserByScreenName?variables=' + encodeURIComponent(JSON.stringify({screen_name: 'prompt_artist'})));
                    fetch('/i/api/graphql/mockPrompt/UserTweets?variables=' + encodeURIComponent(JSON.stringify({userId: '9201', count: 20})));
                  });
                </script></body></html>"""
                respond(200, "text/html; charset=utf-8", html.encode("utf-8"))
            else:
                p_harness.cdp.call("Fetch.continueRequest", {"requestId": req_id}, session_id=p_page_sid)

        p_harness.cdp.add_event_handler(on_prompt_fetch)
        p_harness.cdp.call(
            "Fetch.enable",
            {"patterns": [{"urlPattern": "https://x.com/*"}]},
            session_id=p_page_sid,
        )

        pop_tid = ""
        try:
            p_harness.cdp.call("Page.navigate", {"url": "https://x.com/prompt_artist"}, session_id=p_page_sid)
            wait_until(
                lambda: eval_js(
                    p_harness.cdp,
                    p_page_sid,
                    "document.getElementById('xpms-hud-host')?.shadowRoot?.getElementById('xpms-unsaved')?.textContent === '1'",
                ),
                timeout=10.0,
                err_msg="Expected HUD unsaved=1 on prompt_artist",
            )
            eval_js(
                p_harness.cdp,
                p_page_sid,
                "document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-track-btn').click()",
            )
            wait_until(
                lambda: eval_js(
                    p_harness.cdp,
                    p_sw_sid,
                    "(async () => Boolean((await chrome.storage.local.get('xpms_runtime')).xpms_runtime?.downloadPromptWarning))()",
                ),
                timeout=10.0,
                err_msg="Expected downloadPromptWarning=true when Chrome prompt_for_download=true triggers USER_CANCELED",
            )
            badge = eval_js(p_harness.cdp, p_sw_sid, "chrome.action.getBadgeText({})")
            assert badge == "!", f"Expected '!' action badge when downloadPromptWarning=true, got {badge!r}"
            wait_until(
                lambda: eval_js(
                    p_harness.cdp,
                    p_page_sid,
                    "getComputedStyle(document.getElementById('xpms-hud-host').shadowRoot.getElementById('xpms-prompt-warn-btn')).display !== 'none'",
                ),
                timeout=6.0,
                err_msg="Expected HUD #xpms-prompt-warn-btn to become visible",
            )

            pop_tid, pop_sid = p_harness.open_tab(f"chrome-extension://{p_harness.ext_id}/src/popup/popup.html")
            wait_until(
                lambda: eval_js(
                    p_harness.cdp,
                    pop_sid,
                    """(() => {
                      const a = document.getElementById('download-prompt-alert');
                      return Boolean(a && a.hidden === false && getComputedStyle(a).display !== 'none');
                    })()""",
                ),
                timeout=6.0,
                err_msg="Expected Popup #download-prompt-alert to be visible when downloadPromptWarning=true",
            )
            print("  [PASS 4e] Chrome prompt_for_download=true USER_CANCELED detected & warning banners verified in Popup + HUD!")
        finally:
            if pop_tid:
                p_harness.close_tab(pop_tid)
            try:
                p_harness.cdp.call("Fetch.disable", session_id=p_page_sid)
            except Exception:
                pass
            p_harness.close_tab(p_tid)


def main() -> int:
    assert CHROME_PATH.exists(), f"Chrome not found at {CHROME_PATH}"
    with ChromeHarness() as harness:
        print(f"Loaded extension {harness.ext_id} in isolated Chrome (downloads={harness.downloads_dir})")
        run_in_chrome_unit_tests(harness)
        run_virtual_x_e2e_tests(harness)
        run_live_x_integration_test(harness)
    run_real_environment_sandbox_tests()
    print("\nALL TESTS PASSED SUCCESSFULLY!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
