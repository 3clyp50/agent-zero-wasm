import base64
from datetime import datetime
import io
import json
import os
import tempfile
import unittest
from unittest import mock
import zipfile

from wasm.agent import STATE_FILE, WasmAgent, WasmRuntime


class WasmAgentTest(unittest.IsolatedAsyncioTestCase):
    async def test_mock_model_runs_python_tool_and_persists_history(self):
        with tempfile.TemporaryDirectory() as workspace:
            agent = WasmAgent({"workspace": workspace})

            result = await agent.chat("Prove the runtime works")

            self.assertEqual(result["trace"][0]["name"], "run_python")
            self.assertEqual(result["trace"][0]["output"], "5050")
            self.assertIn("5050", result["text"])
            self.assertEqual(len(WasmAgent({"workspace": workspace}).visible_history()), 2)
            agent._write_file(".notes", "kept")
            self.assertEqual(agent._list_files("."), ".notes")
            with self.assertRaises(ValueError):
                agent._workspace_path("../outside.txt")


class WasmRuntimeTest(unittest.IsolatedAsyncioTestCase):
    async def test_multichat_snapshot_persistence_and_rejects_api_key(self):
        with tempfile.TemporaryDirectory() as workspace:
            runtime = WasmRuntime({"workspace": workspace})
            runtime.configure(
                {
                    "endpoint": "mock://agent-zero",
                    "model": "private-demo",
                }
            )
            with self.assertRaisesRegex(ValueError, "Worker memory"):
                runtime.configure({"apiKey": "never-write-this-secret"})
            self.assertFalse(hasattr(runtime, "api_key"))
            first = runtime.create_chat()
            started = runtime.begin_message("First task", first, "message-1")

            with self.assertRaises(RuntimeError):
                runtime.begin_message("Overlapping task", first)

            working = runtime.snapshot(
                {"context": first, "log_from": 0, "notifications_from": 0}
            )
            self.assertEqual(
                set(working),
                {
                    "deselect_chat",
                    "context",
                    "contexts",
                    "tasks",
                    "logs",
                    "log_guid",
                    "log_version",
                    "log_progress",
                    "log_progress_active",
                    "paused",
                    "notifications",
                    "notifications_guid",
                    "notifications_version",
                },
            )
            self.assertTrue(working["log_progress_active"])
            self.assertEqual(working["logs"][0]["type"], "user")
            self.assertEqual(working["logs"][0]["id"], "message-1")

            result = await runtime.complete_message(
                started["context"], started["message"], started["message_id"]
            )
            self.assertIn("5050", result["text"])
            finished = runtime.snapshot(
                {"context": first, "log_from": 1, "notifications_from": 0}
            )
            self.assertEqual([item["type"] for item in finished["logs"]], ["tool", "response"])
            self.assertFalse(finished["log_progress_active"])
            self.assertEqual(
                set(finished["contexts"][0]),
                {
                    "id",
                    "name",
                    "created_at",
                    "no",
                    "log_guid",
                    "log_version",
                    "log_length",
                    "paused",
                    "last_message",
                    "type",
                    "running",
                    "agent_profile",
                    "agent_profile_label",
                },
            )
            datetime.fromisoformat(finished["contexts"][0]["created_at"])
            datetime.fromisoformat(finished["contexts"][0]["last_message"])

            second = runtime.create_chat()
            state_path = os.path.join(workspace, STATE_FILE)
            with open(state_path, encoding="utf-8") as file:
                persisted = file.read()
            self.assertNotIn("never-write-this-secret", persisted)
            self.assertFalse(os.path.exists(state_path + ".tmp"))
            for endpoint in (
                "https://embedded-secret@example.test/v1/chat/completions",
                "https://example.test/v1/chat/completions?api_key=embedded-secret",
                "https://example.test/v1/chat/completions?access_token=embedded-secret",
                "https://example.test/v1/chat/completions?x_api_key=embedded-secret",
                "https://example.test/v1/chat/completions?auth=embedded-secret",
            ):
                with self.assertRaisesRegex(ValueError, "credentials"):
                    runtime.configure({"endpoint": endpoint, "apiKey": ""})
            with open(state_path, encoding="utf-8") as file:
                self.assertNotIn("embedded-secret", file.read())

            restored = WasmRuntime({"workspace": workspace})
            self.assertEqual(set(restored.contexts), {first, second})
            self.assertFalse(restored.public_config()["hasApiKey"])
            self.assertEqual(len(restored.visible_history(first)), 2)

            old_guid = restored.contexts[first]["log_guid"]
            restored.reset_chat(first)
            self.assertNotEqual(restored.contexts[first]["log_guid"], old_guid)
            self.assertEqual(restored.contexts[first]["logs"], [])
            restored.remove_chat(second)
            self.assertNotIn(second, restored.contexts)

    async def test_api_extensions_banner_config_and_message(self):
        with tempfile.TemporaryDirectory() as workspace:
            runtime = WasmRuntime({"workspace": workspace})

            extensions = await runtime.handle_api(
                "/api/load_webui_extensions",
                body={
                    "extension_point": "right_canvas_register_surfaces",
                    "filters": ["*.js"],
                },
            )
            self.assertEqual(
                extensions["body"]["extensions"],
                ["extensions/webui/right_canvas_register_surfaces/register-files.js"],
            )
            file_resolver = await runtime.handle_api(
                "/api/load_webui_extensions",
                body={"extension_point": "set_messages_after_loop", "filters": ["*.js"]},
            )
            self.assertEqual(
                file_resolver["body"]["extensions"],
                ["wasm/extensions/resolve-files.js"],
            )
            banners = await runtime.handle_api("/api/banners", body={})
            banner = banners["body"]["banners"][0]
            self.assertFalse(banner["dismissible"])
            self.assertEqual(
                banner["cta_action"],
                "open-modal:/wasm/components/runtime-settings.html",
            )
            settings = await runtime.handle_api(
                "/api/settings_get", method="GET", body="null"
            )
            self.assertTrue(
                settings["body"]["settings"]["file_browser_remember_last_directory"]
            )
            projects = await runtime.handle_api(
                "/api/projects", body={"action": "list_options"}
            )
            self.assertEqual(projects["body"], {"ok": True, "data": []})
            model_config = await runtime.handle_api(
                "/api/plugins/_model_config/model_config_get", body={}
            )
            self.assertTrue(model_config["body"]["model_configured"])
            self.assertEqual(
                model_config["body"]["config"]["chat_model"]["provider"],
                "wasm",
            )
            self.assertNotIn(
                "api_key",
                model_config["body"]["config"]["chat_model"],
            )

            configured = await runtime.handle_api(
                "/api/wasm/config",
                body={"model": "wasm-model", "apiKey": "ephemeral-key"},
            )
            self.assertEqual(configured["status"], 405)
            self.assertEqual(runtime.model, "agent-zero-wasm-demo")
            public_config = await runtime.handle_api(
                "/api/wasm/config", method="GET"
            )
            self.assertFalse(public_config["body"]["hasApiKey"])
            message = await runtime.handle_api(
                "/api/message_async",
                body={"text": "Run the demo", "message_id": "api-message"},
            )
            self.assertEqual(message["status"], 200)
            context = message["body"]["context"]
            self.assertEqual(
                runtime.snapshot({"context": context})["logs"][-1]["type"],
                "response",
            )
            files_path = await runtime.handle_api(
                "/api/chat_files_path_get", body={"ctxid": context}
            )
            self.assertEqual(files_path["body"], {"ok": True, "path": "/workspace"})
            await runtime.handle_api(
                "/api/notification_create", body={"message": "Temporary"}
            )
            cleared = await runtime.handle_api("/api/notifications_clear", body=None)
            self.assertTrue(cleared["body"]["success"])
            self.assertEqual(runtime.notifications, [])

    async def test_message_form_data_persists_bounded_collision_safe_attachments(self):
        with tempfile.TemporaryDirectory() as workspace:
            async def provider(payload):
                last = payload["messages"][-1]
                if last["role"] == "user":
                    return {
                        "choices": [
                            {
                                "message": {
                                    "role": "assistant",
                                    "content": None,
                                    "tool_calls": [
                                        {
                                            "id": "read-attachment",
                                            "type": "function",
                                            "function": {
                                                "name": "read_file",
                                                "arguments": json.dumps(
                                                    {
                                                        "path": "/workspace/usr/uploads/report-2.txt"
                                                    }
                                                ),
                                            },
                                        }
                                    ],
                                }
                            }
                        ]
                    }
                self.assertEqual(last["role"], "tool")
                self.assertEqual(last["content"], "first")
                return {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "Attachment read: first",
                            }
                        }
                    ]
                }

            runtime = WasmRuntime({"workspace": workspace}, provider=provider)
            runtime.write_text_file("/workspace/usr/uploads/report.txt", "original")
            body = [
                {"kind": "text", "name": "text", "value": ""},
                {"kind": "text", "name": "message_id", "value": "attachment-message"},
                {
                    "kind": "file",
                    "name": "attachments",
                    "filename": "report.txt",
                    "mimeType": "text/plain",
                    "data": {"__base64__": base64.b64encode(b"first").decode("ascii")},
                },
                {
                    "kind": "file",
                    "name": "attachments",
                    "filename": "report.txt",
                    "mimeType": "text/plain",
                    "data": {"__base64__": base64.b64encode(b"second").decode("ascii")},
                },
                {
                    "kind": "file",
                    "name": "files[]",
                    "filename": "not-a-message-attachment.txt",
                    "data": {"__base64__": base64.b64encode(b"ignored").decode("ascii")},
                },
            ]

            started = runtime.begin_message_from_api(body)
            self.assertIn('"/workspace/usr/uploads/report-2.txt"', started["message"])
            self.assertIn('"/workspace/usr/uploads/report-3.txt"', started["message"])
            context = started["context"]
            user_log = runtime.snapshot({"context": context})["logs"][0]
            self.assertEqual(user_log["content"], "")
            self.assertEqual(
                user_log["kvps"]["attachments"],
                ["report-2.txt", "report-3.txt"],
            )
            self.assertEqual(
                runtime.read_text_file("/workspace/usr/uploads/report.txt")["content"],
                "original",
            )
            image = await runtime.handle_api(
                "/api/image_get?path=%2Fa0%2Fusr%2Fuploads%2Freport-2.txt",
                method="GET",
            )
            self.assertEqual(base64.b64decode(image["body"]), b"first")
            completed = await runtime.complete_message_api(started)
            self.assertEqual(completed["result"]["text"], "Attachment read: first")

            restored = WasmRuntime({"workspace": workspace})
            self.assertEqual(
                restored.contexts[context]["logs"][0]["kvps"]["attachments"],
                ["report-2.txt", "report-3.txt"],
            )
            self.assertFalse(
                os.path.exists(os.path.join(workspace, "usr/uploads/not-a-message-attachment.txt"))
            )

            invalid = await restored.handle_api(
                "/api/message_async",
                body=[
                    {"kind": "text", "name": "text", "value": "bad file"},
                    {
                        "kind": "file",
                        "name": "attachments",
                        "filename": "../escape.txt",
                        "data": {"__base64__": base64.b64encode(b"no").decode("ascii")},
                    },
                ],
            )
            self.assertEqual(invalid["status"], 400)
            self.assertFalse(os.path.exists(os.path.join(workspace, "escape.txt")))

            with mock.patch("wasm.agent.MAX_UPLOAD_BYTES", 3):
                oversized = await restored.handle_api(
                    "/api/message_async",
                    body=[
                        {"kind": "text", "name": "text", "value": "too large"},
                        {
                            "kind": "file",
                            "name": "attachments",
                            "filename": "large.bin",
                            "data": {"__base64__": base64.b64encode(b"1234").decode("ascii")},
                        },
                    ],
                )
            self.assertEqual(oversized["status"], 400)

            rejected = await restored.handle_api(
                "/api/message_async",
                body=[
                    {"kind": "text", "name": "text", "value": "orphan check"},
                    {"kind": "text", "name": "context", "value": "missing-context"},
                    {
                        "kind": "file",
                        "name": "attachments",
                        "filename": "orphan.txt",
                        "data": {"__base64__": base64.b64encode(b"remove me").decode("ascii")},
                    },
                ],
            )
            self.assertEqual(rejected["status"], 404)
            self.assertFalse(
                os.path.exists(os.path.join(workspace, "usr/uploads/orphan.txt"))
            )

    async def test_contained_file_browser_api(self):
        with tempfile.TemporaryDirectory() as workspace:
            runtime = WasmRuntime({"workspace": workspace})
            runtime.create_chat()  # creates the hidden atomic runtime state file
            runtime.write_text_file("/workspace/note.txt", "hello")

            listing = await runtime.handle_api(
                "/api/get_work_dir_files?path=%24WORK_DIR", method="GET"
            )
            self.assertEqual(
                [item["name"] for item in listing["body"]["data"]["entries"]],
                ["note.txt"],
            )
            loaded = await runtime.handle_api(
                "/api/edit_work_dir_file?path=%2Fworkspace%2Fnote.txt", method="GET"
            )
            self.assertEqual(loaded["body"]["data"]["content"], "hello")

            runtime.write_text_file("/workspace/note.txt.a0-write-tmp", "sentinel")
            runtime.write_text_file("/workspace/note.txt", "updated")
            self.assertEqual(
                runtime.read_text_file("/workspace/note.txt.a0-write-tmp")["content"],
                "sentinel",
            )
            runtime.write_text_file(
                "/workspace/note.txt.a0-write-fixed.tmp",
                "reserved",
            )
            with mock.patch(
                "wasm.agent.uuid.uuid4",
                return_value=mock.Mock(hex="fixed"),
            ):
                with self.assertRaises(FileExistsError):
                    runtime.write_text_file("/workspace/note.txt", "must not replace")
            self.assertEqual(
                runtime.read_text_file("/workspace/note.txt.a0-write-fixed.tmp")[
                    "content"
                ],
                "reserved",
            )

            renamed = await runtime.handle_api(
                "/api/rename_work_dir_file",
                body={
                    "action": "rename",
                    "path": "/workspace/note.txt",
                    "currentPath": "/workspace",
                    "newName": "renamed.txt",
                },
            )
            self.assertEqual(renamed["status"], 200)

            upload = await runtime.handle_api(
                "/api/upload_work_dir_files",
                body=[
                    {"kind": "field", "name": "path", "value": "/workspace"},
                    {
                        "kind": "file",
                        "name": "files[]",
                        "filename": "upload.bin",
                        "type": "application/octet-stream",
                        "data": {"__base64__": base64.b64encode(b"binary").decode("ascii")},
                    },
                ],
            )
            self.assertEqual(upload["body"]["successful"], ["upload.bin"])

            image = await runtime.handle_api(
                "/api/image_get?path=%2Fworkspace%2Fupload.bin", method="GET"
            )
            self.assertEqual(image["bodyType"], "base64")
            self.assertEqual(base64.b64decode(image["body"]), b"binary")

            runtime.write_text_file("/workspace/😀.txt", "unicode")
            unicode_download = runtime.download_path("/workspace/😀.txt")
            disposition = unicode_download["headers"]["Content-Disposition"]
            disposition.encode("latin-1")
            self.assertIn("filename*=UTF-8''%F0%9F%98%80.txt", disposition)

            runtime.write_text_file("/workspace/bundle/safe.txt", "inside")
            with tempfile.TemporaryDirectory() as outside:
                outside_file = os.path.join(outside, "secret.txt")
                with open(outside_file, "w", encoding="utf-8") as file:
                    file.write("OUTSIDE_SENTINEL")
                os.symlink(
                    outside_file,
                    os.path.join(workspace, "bundle", "linked.txt"),
                )
                archive_response = runtime.download_path("/workspace/bundle")
                archive_bytes = base64.b64decode(archive_response["body"])
                with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
                    self.assertEqual(archive.read("bundle/safe.txt"), b"inside")
                    self.assertNotIn("bundle/linked.txt", archive.namelist())
                    self.assertNotIn(b"OUTSIDE_SENTINEL", archive_bytes)

            deleted = await runtime.handle_api(
                "/api/delete_work_dir_files",
                body={
                    "paths": ["/workspace/renamed.txt", "/workspace/upload.bin"],
                    "currentPath": "/workspace",
                },
            )
            self.assertEqual(len(deleted["body"]["deleted"]), 2)
            with self.assertRaises(ValueError):
                runtime.write_text_file("/workspace/../escape.txt", "no")
            with self.assertRaises(ValueError):
                runtime.read_text_file(f"/workspace/{STATE_FILE}")


if __name__ == "__main__":
    unittest.main()
