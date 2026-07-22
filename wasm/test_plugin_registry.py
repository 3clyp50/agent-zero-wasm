from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from wasm.serve import (
    PLUGIN_PORT_IDS,
    PLUGIN_REGISTRY_PATH,
    UnsafePath,
    resolve_asset,
)


FIXED_IDS = (
    "_model_config",
    "_onboarding",
    "_oauth",
    "_skills",
    "_commands",
    "_memory",
    "_goal",
    "_chat_compaction",
    "_whisper_stt",
)
PLUGIN_KEYS = {
    "id",
    "title",
    "description",
    "version",
    "capability",
    "gate",
    "available",
    "availability_reason",
    "always_enabled",
    "settings_sections",
    "per_project_config",
    "per_agent_config",
    "entrypoints",
    "extensions",
    "actions",
    "default_config",
    "readme",
}


class PluginRegistryTest(unittest.TestCase):
    def test_manifest_is_public_fixed_and_points_only_to_browser_assets(self) -> None:
        manifest = json.loads(PLUGIN_REGISTRY_PATH.read_text(encoding="utf-8"))
        self.assertEqual(set(manifest), {"schema_version", "runtime", "plugins"})
        self.assertEqual(manifest["schema_version"], 1)
        self.assertEqual(manifest["runtime"], "browser-wasm")
        self.assertEqual(tuple(item["id"] for item in manifest["plugins"]), FIXED_IDS)
        self.assertEqual(PLUGIN_PORT_IDS, frozenset(FIXED_IDS))

        plugin_root = PLUGIN_REGISTRY_PATH.parent.parent / "plugins"
        for plugin in manifest["plugins"]:
            with self.subTest(plugin=plugin["id"]):
                self.assertEqual(set(plugin), PLUGIN_KEYS)
                self.assertFalse(plugin["per_project_config"])
                self.assertFalse(plugin["per_agent_config"])
                self.assertIsInstance(plugin["available"], bool)
                self.assertIsInstance(plugin["always_enabled"], bool)
                self.assertNotIn("execute", plugin["actions"])
                expected_default = {
                    "_skills": {"hidden_skills": []},
                    "_whisper_stt": {
                        "language": "en-US",
                        "continuous": False,
                        "interim_results": True,
                        "message_mode": "draft",
                    },
                }.get(plugin["id"], {})
                self.assertEqual(plugin["default_config"], expected_default)

                entries = [
                    entry for entry in plugin["entrypoints"].values() if entry
                ] + plugin["extensions"]
                for entry in entries:
                    self.assertIn(
                        entry.split("/", 1)[0],
                        {"webui", "wasm", "extensions"},
                    )
                    self.assertNotIn("..", Path(entry).parts)
                    self.assertTrue((plugin_root / plugin["id"] / entry).is_file())

    def test_oauth_is_an_explicit_unavailable_browser_port(self) -> None:
        manifest = json.loads(PLUGIN_REGISTRY_PATH.read_text(encoding="utf-8"))
        oauth = next(item for item in manifest["plugins"] if item["id"] == "_oauth")
        self.assertFalse(oauth["available"])
        self.assertFalse(oauth["always_enabled"])
        self.assertNotIn("toggle_plugin", oauth["actions"])
        self.assertNotIn("save_config", oauth["actions"])
        self.assertIn("not implemented", oauth["availability_reason"])
        self.assertIn("no fake login", oauth["readme"])

    def test_model_switcher_assets_are_exact_upstream_copies(self) -> None:
        source_root = Path("/home/eclypso/a0/agent-zero/plugins/_model_config")
        target_root = PLUGIN_REGISTRY_PATH.parent.parent / "plugins" / "_model_config"
        entries = (
            "extensions/webui/chat-input-progress-start/model-switcher.html",
            "extensions/webui/apply_snapshot_before/refresh-switcher.js",
        )
        for entry in entries:
            with self.subTest(entry=entry):
                self.assertEqual(
                    (target_root / entry).read_bytes(),
                    (source_root / entry).read_bytes(),
                )

    def test_plugin_symlink_cannot_escape_its_browser_subtree(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            plugins = Path(directory)
            webui = plugins / "_model_config" / "webui"
            outside = plugins / "outside.js"
            webui.mkdir(parents=True)
            outside.write_text("private", encoding="utf-8")
            (webui / "escape.js").symlink_to(outside)
            (webui / "backend.py").write_text("private", encoding="utf-8")
            with patch("wasm.serve.PLUGINS_ROOT", plugins):
                with self.assertRaises(UnsafePath):
                    resolve_asset("/plugins/_model_config/webui/escape.js")
                with self.assertRaises(FileNotFoundError):
                    resolve_asset("/plugins/_model_config/webui/backend.py")


if __name__ == "__main__":
    unittest.main()
