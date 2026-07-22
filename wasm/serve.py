"""Serve the browser runtime through Agent Zero's real WebUI shell."""

from __future__ import annotations

import argparse
import json
import mimetypes
import shutil
from email.utils import formatdate
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit


HOST = "127.0.0.1"
REPO_ROOT = Path(__file__).resolve().parent.parent
WEBUI_ROOT = REPO_ROOT / "webui"
WASM_ROOT = REPO_ROOT / "wasm"
PLUGINS_ROOT = REPO_ROOT / "plugins"
EXTENSIONS_ROOT = REPO_ROOT / "extensions"

_INDEX_MODULE = '<script type="module" src="index.js"></script>'
_BRIDGE_MODULE = '<script type="module" src="/wasm/bridge.js"></script>'
_RUNTIME_ID = 'id: "{{runtime_id}}",'
_RUNTIME_CAPABILITIES = {
    "browser": False,
    "chatTransfer": False,
    "contextInspector": False,
    "desktop": False,
    "editor": False,
    "historyInspector": False,
    "mcp": False,
    "memory": False,
    "nudge": False,
    "pause": False,
    "plugins": False,
    "projects": False,
    "remoteControl": False,
    "restart": False,
    "tasks": False,
}
_UI_CONTROL_VISIBILITY = {
    "projectSelector": {"mobile": True, "desktop": True},
    "time": {"mobile": False, "desktop": True},
    "connectionStatus": {"mobile": True, "desktop": True},
    "rightCanvasRail": {"mobile": True, "desktop": True},
}


class UnsafePath(ValueError):
    """Raised when a request attempts to escape an exposed asset tree."""


def render_index() -> bytes:
    """Render the WebUI template with values for the in-browser worker runtime."""
    source = (WEBUI_ROOT / "index.html").read_text(encoding="utf-8")
    if _INDEX_MODULE not in source:
        raise RuntimeError("webui/index.html is missing the index.js module tag")
    if _RUNTIME_ID not in source:
        raise RuntimeError("webui/index.html is missing the runtime id placeholder")

    runtime_target = (
        f'{_RUNTIME_ID}\n'
        '            target: "wasm",\n'
        '            transport: "worker",\n'
        '            settingsPath: "/wasm/components/runtime-settings.html",\n'
        f"            capabilities: {json.dumps(_RUNTIME_CAPABILITIES, separators=(',', ':'))},"
    )
    source = source.replace(_RUNTIME_ID, runtime_target, 1)
    source = source.replace(_INDEX_MODULE, f"{_BRIDGE_MODULE}\n    {_INDEX_MODULE}", 1)

    replacements = {
        "{{version_no}}": "WASM",
        "{{version_time}}": "WebAssembly",
        "{{runtime_id}}": "agent-zero-wasm",
        "{{runtime_is_development}}": "true",
        "{{logged_in}}": "false",
        "{{user_timezone_setting}}": "auto",
        "{{user_time_format_setting}}": "12h",
        "{{user_ui_control_visibility}}": json.dumps(
            _UI_CONTROL_VISIBILITY, separators=(",", ":")
        ),
    }
    for placeholder, value in replacements.items():
        source = source.replace(placeholder, value)
    return source.encode("utf-8")


def _request_parts(raw_path: str) -> tuple[str, ...]:
    path = unquote(urlsplit(raw_path).path)
    if "\x00" in path or "\\" in path:
        raise UnsafePath(path)
    parts = tuple(part for part in path.split("/") if part)
    if any(part in {".", ".."} or part.startswith(".") for part in parts):
        raise UnsafePath(path)
    return parts


def _contained_path(root: Path, parts: tuple[str, ...]) -> Path:
    root = root.resolve()
    target = root.joinpath(*parts).resolve()
    try:
        target.relative_to(root)
    except ValueError as error:
        raise UnsafePath(str(target)) from error
    return target


def resolve_asset(raw_path: str) -> Path:
    """Resolve a URL path into one of the explicitly exposed repository trees."""
    parts = _request_parts(raw_path)
    if not parts:
        return WEBUI_ROOT / "index.html"

    mount = parts[0]
    if mount == "wasm":
        root = WASM_ROOT
        relative = parts[1:]
    elif mount == "plugins":
        if len(parts) < 4:
            raise FileNotFoundError(raw_path)
        asset_parts = parts[2:]
        browser_asset = asset_parts[0] == "webui"
        extension_asset = asset_parts[:2] == ("extensions", "webui")
        if not browser_asset and not extension_asset:
            raise FileNotFoundError(raw_path)
        root = PLUGINS_ROOT
        relative = parts[1:]
    elif mount == "extensions":
        if len(parts) < 3 or parts[1] != "webui":
            raise FileNotFoundError(raw_path)
        root = EXTENSIONS_ROOT
        relative = parts[1:]
    else:
        root = WEBUI_ROOT
        relative = parts

    target = _contained_path(root, relative)
    if target.is_dir():
        target = _contained_path(root, (*relative, "index.html"))
    if not target.is_file():
        raise FileNotFoundError(raw_path)
    return target


class WasmWebUIHandler(BaseHTTPRequestHandler):
    """HTTP handler for the WebUI shell and its browser-safe asset mounts."""

    server_version = "AgentZeroWasm/1"

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler contract
        self._serve(head_only=False)

    def do_HEAD(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler contract
        self._serve(head_only=True)

    def _serve(self, *, head_only: bool) -> None:
        request_path = urlsplit(self.path).path
        if request_path in {"/wasm", "/wasm/", "/wasm/index.html"}:
            self.send_response(HTTPStatus.TEMPORARY_REDIRECT)
            self.send_header("Location", "/")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        if request_path in {"", "/", "/index.html"}:
            try:
                content = render_index()
            except (OSError, RuntimeError) as error:
                self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, str(error))
                return
            self._send_content(content, "text/html; charset=utf-8", head_only=head_only)
            return

        try:
            asset = resolve_asset(self.path)
        except UnsafePath:
            self.send_error(HTTPStatus.FORBIDDEN, "Access denied")
            return
        except (FileNotFoundError, OSError):
            self.send_error(HTTPStatus.NOT_FOUND, "Asset not found")
            return

        content_type = mimetypes.guess_type(asset.name)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in {
            "application/javascript",
            "application/json",
        }:
            content_type += "; charset=utf-8"
        self._send_file(asset, content_type, head_only=head_only)

    def _send_content(self, content: bytes, content_type: str, *, head_only: bool) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if not head_only:
            self.wfile.write(content)

    def _send_file(self, path: Path, content_type: str, *, head_only: bool) -> None:
        stat = path.stat()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(stat.st_size))
        self.send_header("Last-Modified", formatdate(stat.st_mtime, usegmt=True))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if head_only:
            return
        with path.open("rb") as source:
            shutil.copyfileobj(source, self.wfile)


class WasmWebUIServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_server(port: int = 0) -> WasmWebUIServer:
    """Bind a loopback server; port 0 asks the OS for an available port."""
    if not 0 <= port <= 65535:
        raise ValueError("port must be between 0 and 65535")
    return WasmWebUIServer((HOST, port), WasmWebUIHandler)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--port",
        type=int,
        default=0,
        help="loopback port; defaults to an automatically selected available port",
    )
    args = parser.parse_args(argv)

    server = create_server(args.port)
    host, port = server.server_address[:2]
    print(f"Agent Zero WASM WebUI: http://{host}:{port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
