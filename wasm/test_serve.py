from __future__ import annotations

import threading
import unittest
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

from wasm.serve import PLUGIN_PORT_IDS, create_server


class WasmWebUIServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = create_server()
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        host, port = cls.server.server_address[:2]
        cls.base_url = f"http://{host}:{port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def get(self, path: str) -> tuple[int, str, bytes]:
        with urlopen(f"{self.base_url}{path}", timeout=2) as response:
            return response.status, response.headers.get_content_type(), response.read()

    def test_root_renders_webui_for_wasm_before_index_module(self) -> None:
        status, content_type, content = self.get("/")
        page = content.decode()

        self.assertEqual(status, 200)
        self.assertEqual(content_type, "text/html")
        self.assertIn('target: "wasm"', page)
        self.assertIn('transport: "worker"', page)
        self.assertIn('settingsPath: "/wasm/components/runtime-settings.html"', page)
        self.assertIn('"projects":true', page)
        self.assertIn('"tasks":true', page)
        self.assertIn('"chat_compaction":true', page)
        self.assertIn('"browser":false', page)
        self.assertIn('"desktop":false', page)
        self.assertIn('"editor":false', page)
        self.assertIn('"plugins":true', page)
        for capability in (
            "chatTransfer",
            "contextInspector",
            "historyInspector",
            "memory",
            "nudge",
            "pause",
        ):
            self.assertIn(f'"{capability}":true', page)
        self.assertIn('id: "agent-zero-wasm"', page)
        self.assertIn('id="wasm-runtime-boundaries"', page)
        self.assertIn("#plugins-plugin-hub-tab { display: none !important; }", page)
        self.assertIn(
            "#plugin-list-tabs ~ div .plugins-toolbar + .loading { display: none !important; }",
            page,
        )
        self.assertNotIn("{{", page)
        self.assertLess(
            page.index('src="/wasm/bridge.js"'),
            page.index('src="index.js"'),
        )

    def test_static_mounts_resolve_browser_assets(self) -> None:
        paths = (
            "/index.css",
            "/wasm/bridge.js",
            "/wasm/provider-worker.js",
            "/wasm/runtime-config.js",
            "/wasm/worker.js",
            "/wasm/worker-output.js",
            "/wasm/plugin-api.js",
            "/wasm/agent.py",
            "/plugins/_model_config/webui/model-config-store.js",
            "/plugins/_model_config/wasm/api.js",
            "/plugins/_onboarding/wasm/capabilities.js",
            "/plugins/_onboarding/webui/main.html",
            "/plugins/_oauth/wasm/browser-boundary.js",
            "/plugins/_oauth/webui/main.html",
            "/plugins/_skills/webui/config.html",
            "/plugins/_commands/webui/main.html",
            "/plugins/_memory/webui/main.html",
            "/plugins/_goal/wasm/runtime.js",
            "/plugins/_goal/extensions/webui/chat-input-progress-start/goal-strip.html",
            "/plugins/_chat_compaction/extensions/webui/chat-input-bottom-actions-start/compact-button.html",
            "/plugins/_whisper_stt/extensions/webui/page-head/runtime.html",
            "/wasm/plugin-registry.json",
            "/plugins/_model_config/extensions/webui/chat-input-progress-start/model-switcher.html",
            "/plugins/_model_config/extensions/webui/apply_snapshot_before/refresh-switcher.js",
            "/extensions/webui/right_canvas_register_surfaces/register-files.js",
        )
        for path in paths:
            with self.subTest(path=path):
                status, _content_type, content = self.get(path)
                self.assertEqual(status, 200)
                self.assertTrue(content)

    def test_worker_bootstrap_cleans_injected_globals_once_and_bounds_provider_calls(self) -> None:
        _status, _content_type, content = self.get("/wasm/worker.js")
        worker = content.decode()

        self.assertIn("del _a0_json\n", worker)
        self.assertNotIn("del _a0_json, _a0_request_provider", worker)
        self.assertIn("await providerPortReady;", worker)
        self.assertIn("await Promise.all([controlPortReady, providerPortReady]);", worker)
        self.assertIn('data?.type === "connect_runtime"', worker)
        self.assertIn("let activeProviderBudget = null;", worker)
        self.assertIn("budget.remaining -= 1;", worker)

        _status, _content_type, content = self.get("/wasm/bridge.js")
        bridge = content.decode()
        self.assertIn('sendToWorker({ type: "connect_runtime" }', bridge)
        self.assertIn("sanitizeSnapshot(pushData.snapshot)", bridge)
        self.assertIn("trustedApiResponse(endpoint", bridge)

    def test_legacy_standalone_url_redirects_to_the_shared_webui(self) -> None:
        class NoRedirect(HTTPRedirectHandler):
            def redirect_request(
                self, request, file_pointer, code, message, headers, new_url
            ):
                return None

        opener = build_opener(NoRedirect)
        with self.assertRaises(HTTPError) as raised:
            opener.open(f"{self.base_url}/wasm/index.html", timeout=2)
        self.assertEqual(raised.exception.code, 307)
        self.assertEqual(raised.exception.headers["Location"], "/")

    def test_mounts_reject_traversal_and_backend_source(self) -> None:
        paths = (
            "/wasm/%2e%2e/agent.py",
            "/wasm/serve.py",
            "/wasm/test_bridge.mjs",
            "/plugins/_model_config/api/model_config_get.py",
            "/plugins/_model_config/wasm/test_api.mjs",
            "/plugins/_model_config/webui/%2e%2e/wasm/api.js",
            "/plugins/_model_config/webui%5c..%5capi%5cmodel_config_get.py",
            "/plugins/_browser/webui/main.html",
            "/plugins/_model_config/plugin.yaml",
            "/extensions/python/agent_init/_10_initial_message.py",
        )
        for path in paths:
            with self.subTest(path=path):
                with self.assertRaises(HTTPError) as raised:
                    self.get(path)
                self.assertIn(raised.exception.code, {403, 404})

    def test_plugin_allowlist_is_fixed(self) -> None:
        self.assertEqual(
            PLUGIN_PORT_IDS,
            {
                "_model_config", "_onboarding", "_oauth", "_skills",
                "_commands", "_memory",
                "_goal", "_chat_compaction", "_whisper_stt",
            },
        )

    def test_head_reports_body_length_without_sending_a_body(self) -> None:
        request = Request(f"{self.base_url}/", method="HEAD")
        with urlopen(request, timeout=2) as response:
            self.assertEqual(response.status, 200)
            self.assertGreater(int(response.headers["Content-Length"]), 0)
            self.assertEqual(response.read(), b"")


if __name__ == "__main__":
    unittest.main()
