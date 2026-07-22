const catalog = [
  {
    id: "workspace-files",
    name: "Persistent Workspace Files",
    description: "Create, inspect, and maintain files that persist inside this browser.",
    path: "wasm/skills/workspace-files",
    origin: "Agent Zero WASM",
    document: `# Persistent Workspace Files

Use this skill when the task needs durable files in the browser-hosted workspace.

## Instructions

- Treat \`/workspace\` as the only writable project root.
- Use \`list_files\` before assuming a path exists.
- Use \`read_file\` for UTF-8 text and \`write_file\` for deliberate text changes.
- Keep paths relative to \`/workspace\` when practical.
- Verify important writes by reading the file back or listing its parent directory.
- Explain that files persist in this browser profile; never claim access to the host filesystem, Docker volumes, native binaries, or subprocesses.
- Never place API keys, tokens, passwords, or other credentials in workspace files.
`,
  },
  {
    id: "pyodide-python",
    name: "Pyodide Python",
    description: "Use standard-library Python safely inside the browser WebAssembly sandbox.",
    path: "wasm/skills/pyodide-python",
    origin: "Agent Zero WASM",
    document: `# Pyodide Python

Use this skill for calculations, parsing, transformations, and verification that fit the browser sandbox.

## Instructions

- Use \`run_python\` for bounded Python work and print the result needed for verification.
- Prefer the Python standard library and small deterministic computations.
- Keep generated files inside \`/workspace\`.
- Validate untrusted input before parsing it and keep output concise.
- Do not claim subprocess, raw-socket, Docker, host-filesystem, native-extension, GPU, or unrestricted package-install support.
- Browser network access belongs to \`fetch_url\` and remains subject to CORS; do not try to smuggle credentials through Python or URLs.
`,
  },
];

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

export const WASM_SKILL_CATALOG = deepFreeze(catalog);
