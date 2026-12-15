"""Serve the handwriting viewer with a replaceable text-to-ink adapter."""

import argparse
from functools import partial
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib
import json
from pathlib import Path
from threading import Lock
import traceback
from urllib.parse import urlsplit


STATIC = Path(__file__).resolve().parent
STREAM_TYPE = "application/x-ndjson"
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/paper.js": ("paper.js", "text/javascript; charset=utf-8"),
    "/settings.js": ("settings.js", "text/javascript; charset=utf-8"),
    "/scene.js": ("scene.js", "text/javascript; charset=utf-8"),
    "/sound.js": ("sound.js", "text/javascript; charset=utf-8"),
    "/fields.js": ("fields.js", "text/javascript; charset=utf-8"),
    "/import.js": ("import.js", "text/javascript; charset=utf-8"),
    "/template.js": ("template.js", "text/javascript; charset=utf-8"),
    "/docx.js": ("docx.js", "text/javascript; charset=utf-8"),
}


def sampling_options(value):
    if not isinstance(value, dict) or value.keys() != {"temperature", "top_k", "seed"}:
        raise ValueError("采样需要温度、Top K 和种子。")
    temperature, top_k, seed = value["temperature"], value["top_k"], value["seed"]
    if type(temperature) not in (int, float) or not 0 <= temperature <= 2:
        raise ValueError("温度必须在 0 到 2 之间。")
    if type(top_k) is not int or not 1 <= top_k <= 64:
        raise ValueError("Top K 必须是 1 到 64 的整数。")
    if type(seed) is not int or not 0 <= seed <= 2**31 - 1:
        raise ValueError("种子必须是 0 到 2147483647 的整数。")
    return value


class ViewerHandler(BaseHTTPRequestHandler):
    # Keep connections alive properly: with the HTTP/1.0 default, Chrome's
    # parallel module loads occasionally reuse a closing socket and the
    # last scripts fail with ERR_CONNECTION_RESET, leaving dead buttons.
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, generate, writers, capabilities, lock, **kwargs):
        self.generate = generate
        self.writers = writers
        self.capabilities = capabilities
        self.inference_lock = lock
        super().__init__(*args, **kwargs)

    def send_payload(self, status, content_type, payload):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_payload(status, "application/json; charset=utf-8", body)

    def send_generation_stream(self, stream, text, options):
        started = False

        def emit(event):
            nonlocal started
            line = json.dumps(event, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
            if not started:
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", STREAM_TYPE + "; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.close_connection = True
                self.end_headers()
                started = True
            self.wfile.write(line.encode("utf-8"))
            self.wfile.flush()

        try:
            with self.inference_lock:
                stream(text, emit, **options)
            emit({"type": "done"})
            return
        except (BrokenPipeError, ConnectionResetError):
            return
        except ValueError as error:
            status, message = HTTPStatus.BAD_REQUEST, str(error)
        except Exception:
            traceback.print_exc()
            status, message = HTTPStatus.INTERNAL_SERVER_ERROR, "推理失败，请查看服务日志。"

        try:
            if started:
                emit({"type": "error", "error": message})
            else:
                self.send_json(status, {"error": message})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/options":
            self.send_json(HTTPStatus.OK, self.capabilities)
            return
        asset = ASSETS.get(path)
        if asset is None:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        name, content_type = asset
        self.send_payload(HTTPStatus.OK, content_type, (STATIC / name).read_bytes())

    def do_POST(self):
        if urlsplit(self.path).path != "/api/generate":
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "请求需要使用 JSON。"})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0:
                raise ValueError("empty request")
            data = json.loads(self.rfile.read(size))
            text = data.get("text") if isinstance(data, dict) else None
            if not isinstance(text, str) or not text.strip():
                raise ValueError("missing text")
        except (UnicodeError, ValueError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "请输入要生成的文字。"})
            return
        writer = data.get("writer")
        if writer is not None and (not isinstance(writer, str) or writer not in self.writers):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "这位书写者在当前模型中不可用。"})
            return
        options = {"writer": writer} if writer is not None else {}
        try:
            if data.get("sampling") is not None:
                if not self.capabilities["sampling"]:
                    raise ValueError("当前模型不提供采样控制。")
                options["sampling"] = sampling_options(data["sampling"])
            stream = getattr(self.generate, "stream", None)
            if stream is not None and self.headers.get("Accept") == STREAM_TYPE:
                self.send_generation_stream(stream, text, options)
                return
            with self.inference_lock:
                items = self.generate(text, **options)
        except ValueError as error:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            return
        except Exception:
            traceback.print_exc()
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "推理失败，请查看服务日志。"})
            return
        try:
            self.send_json(HTTPStatus.OK, {"items": items})
        except (TypeError, ValueError):
            traceback.print_exc()
            self.send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "推理服务返回了无效笔迹。"})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765, help="Local HTTP port")
    parser.add_argument("--adapter", default="model_adapter:load", help="Adapter factory as module:function")
    parser.add_argument("--option", action="append", default=[], metavar="NAME=VALUE",
                        help="Pass a string keyword argument to the adapter factory")
    args = parser.parse_args()
    module, sep, function = args.adapter.partition(":")
    if not module or not sep or not function:
        parser.error("--adapter expects module:function")
    options = {}
    for option in args.option:
        name, sep, value = option.partition("=")
        if not sep or not name.isidentifier():
            parser.error("--option expects NAME=VALUE")
        options[name] = value
    factory = getattr(importlib.import_module(module), function)
    generate = factory(**options)
    if not callable(generate):
        raise TypeError("The adapter factory must return a callable that takes input text.")
    writers = {choice["id"]: choice for choice in getattr(generate, "writers", ())}
    capabilities = {"writers": list(writers.values()), "sampling": bool(getattr(generate, "sampling", False))}
    for field in ("text_characters", "writer_scope"):
        value = getattr(generate, field, None)
        if value is not None:
            capabilities[field] = value
    handler = partial(ViewerHandler, generate=generate, writers=writers, capabilities=capabilities, lock=Lock())
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler) as server:
        print(f"Inkzi http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
