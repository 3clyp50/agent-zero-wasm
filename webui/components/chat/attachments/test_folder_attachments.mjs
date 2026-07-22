import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ATTACHMENT_LIMITS,
  buildAttachmentManifest,
  collectDroppedEntryFiles,
  describeAttachmentFile,
  normalizeRelativePath,
  planAttachmentBatch,
} from "./folder-attachments.js";

function nativeFile(name, size, relativePath = "", type = "text/plain") {
  return { name, size, type, webkitRelativePath: relativePath };
}

function fileEntry(name, file, delay = 0) {
  return {
    name,
    isFile: true,
    isDirectory: false,
    file(resolve) {
      setTimeout(() => resolve(file), delay);
    },
  };
}

function directoryEntry(name, batches) {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader() {
      let index = 0;
      return {
        readEntries(resolve) {
          const batch = batches[index++] || [];
          setTimeout(() => resolve(batch), 0);
        },
      };
    },
  };
}

test("relative folder paths are bounded and never accept host or traversal paths", () => {
  assert.equal(normalizeRelativePath("project/sub/empty.txt"), "project/sub/empty.txt");
  assert.equal(normalizeRelativePath("project/Δ data/file 1.txt"), "project/Δ data/file 1.txt");

  for (const unsafe of [
    "/home/user/secret.txt",
    "C:/Users/name/secret.txt",
    "project\\secret.txt",
    "../secret.txt",
    "project/../secret.txt",
    "project/./secret.txt",
    "project//secret.txt",
    "project/\u0000secret.txt",
  ]) {
    assert.equal(normalizeRelativePath(unsafe), null, unsafe);
  }

  assert.equal(
    normalizeRelativePath(`${"a/".repeat(ATTACHMENT_LIMITS.pathSegments)}file.txt`),
    null,
  );
  assert.equal(
    normalizeRelativePath(`${"a".repeat(ATTACHMENT_LIMITS.segmentBytes + 1)}.txt`),
    null,
  );

  const selected = nativeFile("readme.txt", 0, "project/docs/readme.txt");
  assert.deepEqual(describeAttachmentFile(selected), {
    file: selected,
    baseName: "readme.txt",
    relativePath: "project/docs/readme.txt",
    size: 0,
  });
  assert.equal(
    describeAttachmentFile(nativeFile("readme.txt", 1, "project/other.txt")),
    null,
  );
});

test("batch planning keeps order, empty files, and duplicate basenames in different folders", () => {
  const alpha = nativeFile("same.txt", 4, "alpha/same.txt");
  const beta = nativeFile("same.txt", 4, "beta/same.txt");
  const empty = nativeFile("empty.txt", 0, "beta/empty.txt");
  const duplicate = nativeFile("same.txt", 4, "alpha/same.txt");
  const flat = nativeFile("flat.txt", 2);

  const result = planAttachmentBatch([alpha, beta, empty, duplicate, flat]);
  assert.deepEqual(
    result.accepted.map((item) => [item.relativePath, item.size]),
    [
      ["alpha/same.txt", 4],
      ["beta/same.txt", 4],
      ["beta/empty.txt", 0],
      ["flat.txt", 2],
    ],
  );
  assert.deepEqual(result.rejected.map((item) => item.reason), ["duplicate"]);
  assert.deepEqual(buildAttachmentManifest(result.accepted), [
    { name: "same.txt", relative_path: "alpha/same.txt", size: 4 },
    { name: "same.txt", relative_path: "beta/same.txt", size: 4 },
    { name: "empty.txt", relative_path: "beta/empty.txt", size: 0 },
    { name: "flat.txt", relative_path: "flat.txt", size: 2 },
  ]);

  const smallLimits = {
    ...ATTACHMENT_LIMITS,
    files: 2,
    fileBytes: 5,
    totalBytes: 5,
  };
  const bounded = planAttachmentBatch(
    [nativeFile("one.txt", 3), nativeFile("two.txt", 3), nativeFile("huge.txt", 6)],
    [],
    smallLimits,
  );
  assert.deepEqual(bounded.accepted.map((item) => item.baseName), ["one.txt"]);
  assert.deepEqual(
    bounded.rejected.map((item) => item.reason),
    ["total-size", "file-size"],
  );
});

test("dropped directories recurse serially across batches and preserve relative order", async () => {
  const root = directoryEntry("project", [
    [
      fileEntry("same.txt", nativeFile("same.txt", 4), 15),
      directoryEntry("nested", [
        [fileEntry("same.txt", nativeFile("same.txt", 3), 0)],
        [fileEntry("empty.txt", nativeFile("empty.txt", 0), 0)],
        [],
      ]),
    ],
    [fileEntry("last.md", nativeFile("last.md", 1), 0)],
    [],
  ]);

  const result = await collectDroppedEntryFiles([root]);
  assert.deepEqual(
    result.files.map((item) => item.relativePath),
    [
      "project/same.txt",
      "project/nested/same.txt",
      "project/nested/empty.txt",
      "project/last.md",
    ],
  );
  assert.deepEqual(result.files.map((item) => item.size), [4, 3, 0, 1]);
  assert.deepEqual(result.rejected, []);

  const shallow = await collectDroppedEntryFiles(
    [directoryEntry("root", [[directoryEntry("too-deep", [[]])], []])],
    { ...ATTACHMENT_LIMITS, directoryDepth: 1 },
  );
  assert.deepEqual(shallow.files, []);
  assert.equal(shallow.rejected[0]?.reason, "directory-depth");
});

test("composer display and both FormData paths retain the planned attachment order", async () => {
  const [store, preview, queue, index] = await Promise.all([
    readFile(new URL("./attachmentsStore.js", import.meta.url), "utf8"),
    readFile(new URL("./inputPreview.html", import.meta.url), "utf8"),
    readFile(new URL("../message-queue/message-queue-store.js", import.meta.url), "utf8"),
    readFile(new URL("../../../index.js", import.meta.url), "utf8"),
  ]);

  assert.match(store, /collectDroppedEntryFiles/);
  assert.match(store, /planAttachmentBatch\(files, this\.attachments\)/);
  assert.match(store, /name: relativePath/);
  assert.ok(
    store.indexOf("if (!this.addAttachment(attachment))") <
      store.indexOf("const reader = new FileReader();", store.indexOf("handleFiles(files)")),
    "attachment order must be committed before image preview callbacks",
  );
  assert.match(preview, /attachment\.relativePath \|\| attachment\.name/);
  assert.match(preview, /attachment-relative-path/);
  assert.match(
    preview,
    /:aria-label="'Remove attachment ' \+ \(attachment\.relativePath \|\| attachment\.name\)"/,
  );

  assert.match(
    queue,
    /buildAttachmentManifest\(attachments\)[\s\S]*for \(const att of attachments\)[\s\S]*formData\.append\("file", att\.file \|\| att\)/,
  );
  assert.match(
    index,
    /buildAttachmentManifest\(attachmentsWithUrls\)[\s\S]*for \(let i = 0; i < attachmentsWithUrls\.length; i\+\+\)[\s\S]*formData\.append\("attachments", attachmentsWithUrls\[i\]\.file\)/,
  );
});
