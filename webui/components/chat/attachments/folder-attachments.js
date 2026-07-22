export const ATTACHMENT_LIMITS = Object.freeze({
  files: 32,
  fileBytes: 100 * 1024 * 1024,
  totalBytes: 100 * 1024 * 1024,
  pathBytes: 1024,
  pathSegments: 32,
  segmentBytes: 240,
  directoryDepth: 16,
  directoryEntries: 512,
});

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/;

function byteLength(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

function rejection(input, reason) {
  return { input, reason };
}

/**
 * Accept only browser-relative paths. Native folder pickers use `/` and never
 * expose a host root; rejecting other shapes keeps that property explicit.
 */
export function normalizeRelativePath(value, limits = ATTACHMENT_LIMITS) {
  const path = String(value ?? "");
  if (
    !path ||
    path.startsWith("/") ||
    path.startsWith("\\") ||
    WINDOWS_ABSOLUTE_PATH.test(path) ||
    path.includes("\\") ||
    CONTROL_CHARACTERS.test(path) ||
    byteLength(path) > limits.pathBytes
  ) {
    return null;
  }

  const segments = path.split("/");
  if (!segments.length || segments.length > limits.pathSegments) return null;
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        CONTROL_CHARACTERS.test(segment) ||
        byteLength(segment) > limits.segmentBytes,
    )
  ) {
    return null;
  }

  return segments.join("/");
}

export function describeAttachmentFile(input, limits = ATTACHMENT_LIMITS) {
  const file = input?.file || input;
  const baseName = normalizeRelativePath(file?.name, limits);
  if (!file || !baseName || baseName.includes("/")) return null;

  const suppliedPath = input?.relativePath ?? file.webkitRelativePath ?? baseName;
  const relativePath = normalizeRelativePath(suppliedPath || baseName, limits);
  if (!relativePath) return null;
  if (relativePath.split("/").at(-1) !== baseName) return null;

  const size = Number(file.size);
  if (!Number.isFinite(size) || size < 0) return null;

  return { file, baseName, relativePath, size };
}

function descriptorKey(descriptor) {
  return `${descriptor.relativePath}\u0000${descriptor.size}`;
}

/**
 * Applies the same count and byte ceilings as the WASM message endpoint while
 * retaining source order. Zero-byte files are intentional and remain valid.
 */
export function planAttachmentBatch(
  inputs,
  existing = [],
  limits = ATTACHMENT_LIMITS,
) {
  const accepted = [];
  const rejected = [];
  const existingDescriptors = Array.from(existing || [])
    .map((item) => describeAttachmentFile(item, limits))
    .filter(Boolean);
  const keys = new Set(existingDescriptors.map(descriptorKey));
  let count = existingDescriptors.length;
  let totalBytes = existingDescriptors.reduce((total, item) => total + item.size, 0);

  for (const input of Array.from(inputs || [])) {
    const descriptor = describeAttachmentFile(input, limits);
    if (!descriptor) {
      rejected.push(rejection(input, "invalid-path"));
      continue;
    }
    if (descriptor.size > limits.fileBytes) {
      rejected.push(rejection(input, "file-size"));
      continue;
    }
    const key = descriptorKey(descriptor);
    if (keys.has(key)) {
      rejected.push(rejection(input, "duplicate"));
      continue;
    }
    if (count >= limits.files) {
      rejected.push(rejection(input, "file-count"));
      continue;
    }
    if (totalBytes + descriptor.size > limits.totalBytes) {
      rejected.push(rejection(input, "total-size"));
      continue;
    }

    accepted.push(descriptor);
    keys.add(key);
    count += 1;
    totalBytes += descriptor.size;
  }

  return { accepted, rejected };
}

export function buildAttachmentManifest(inputs, limits = ATTACHMENT_LIMITS) {
  const manifest = Array.from(inputs || []).map((input) => {
    const descriptor = describeAttachmentFile(input, limits);
    if (!descriptor || descriptor.size > limits.fileBytes) {
      throw new Error("Attachment manifest contains an invalid file");
    }
    return {
      name: descriptor.baseName,
      relative_path: descriptor.relativePath,
      size: descriptor.size,
    };
  });
  if (manifest.length > limits.files) throw new Error("Attachment manifest contains too many files");
  const total = manifest.reduce((sum, item) => sum + item.size, 0);
  if (total > limits.totalBytes) throw new Error("Attachment manifest is too large");
  return manifest;
}

function fileFromEntry(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function readEntryBatch(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function readDirectoryEntries(reader, state, limits) {
  const entries = [];
  while (true) {
    const batch = await readEntryBatch(reader);
    if (!batch?.length) return entries;
    state.entries += batch.length;
    if (state.entries > limits.directoryEntries) {
      state.rejected.push(rejection(null, "directory-entries"));
      return entries;
    }
    entries.push(...batch);
  }
}

/**
 * Recursively enumerates Chromium FileSystemEntry drops. Items and directory
 * batches are visited serially so the user's drag order is deterministic even
 * when individual File callbacks resolve at different speeds.
 */
export async function collectDroppedEntryFiles(
  entries,
  limits = ATTACHMENT_LIMITS,
) {
  const state = { files: [], rejected: [], entries: 0, totalBytes: 0 };

  const visit = async (entry, parents, depth) => {
    if (!entry || state.files.length >= limits.files) return;
    const segment = normalizeRelativePath(entry.name, limits);
    if (!segment || segment.includes("/")) {
      state.rejected.push(rejection(entry, "invalid-path"));
      return;
    }
    const path = [...parents, segment].join("/");
    if (!normalizeRelativePath(path, limits)) {
      state.rejected.push(rejection(entry, "invalid-path"));
      return;
    }

    if (entry.isFile) {
      const file = await fileFromEntry(entry);
      const planned = planAttachmentBatch(
        [{ file, relativePath: path }],
        state.files,
        limits,
      );
      if (planned.accepted.length) {
        const descriptor = planned.accepted[0];
        state.files.push(descriptor);
        state.totalBytes += descriptor.size;
      } else {
        state.rejected.push(...planned.rejected);
      }
      return;
    }

    if (!entry.isDirectory) return;
    if (depth >= limits.directoryDepth) {
      state.rejected.push(rejection(entry, "directory-depth"));
      return;
    }

    const children = await readDirectoryEntries(entry.createReader(), state, limits);
    for (const child of children) {
      if (state.files.length >= limits.files) {
        state.rejected.push(rejection(child, "file-count"));
        break;
      }
      await visit(child, [...parents, segment], depth + 1);
    }
  };

  for (const entry of Array.from(entries || [])) {
    if (state.files.length >= limits.files) {
      state.rejected.push(rejection(entry, "file-count"));
      break;
    }
    await visit(entry, [], 0);
  }

  return { files: state.files, rejected: state.rejected };
}
