const STORAGE_KEY = "agent-zero-wasm:commands";
const STORAGE_VERSION = 1;
const MAX_STORAGE_BYTES = 128 * 1024;
const MAX_REQUEST_BYTES = 96 * 1024;
const MAX_COMMANDS = 64;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 512;
const MAX_HINT = 256;
const MAX_BODY = 64 * 1024;
const MAX_SLASH_TEXT = 16 * 1024;
const MAX_TOKENS = 128;
const MAX_TOKEN = 2048;

const CUSTOM_PATH = /^browser:\/\/commands\/global\/([a-z0-9][a-z0-9_-]{0,63})$/;
const BUILTIN_PATH = /^builtin:\/\/commands\/([a-z0-9][a-z0-9_-]{0,63})$/;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const BUILTINS = Object.freeze([
  { name: "attach", description: "Attach local file(s) to the next message.", argument_hint: "Choose files from the browser picker." },
  { name: "clear", description: "Clear the visible chat transcript." },
  { name: "copy", description: "Copy the visible transcript to the clipboard." },
  { name: "models", description: "Open the browser model configuration." },
  { name: "new", description: "Create a new empty chat." },
  { name: "nudge", description: "Nudge the current agent run." },
  { name: "pause", description: "Pause the active agent run." },
  { name: "plugins", description: "Open the installed plugin view." },
  { name: "presets", description: "Open the model preset editor." },
  { name: "resume", description: "Resume a paused agent run." },
  { name: "status", description: "Show browser-runtime command status." },
]);

class CommandApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function utf8Bytes(value) {
  return new TextEncoder().encode(value).byteLength;
}

function cleanString(value, maximum, label, { required = false } = {}) {
  if (typeof value !== "string") throw new CommandApiError(400, `${label} must be text.`);
  const cleaned = value.trim();
  if (required && !cleaned) throw new CommandApiError(400, `${label} is required.`);
  if (cleaned.length > maximum || utf8Bytes(cleaned) > maximum * 4 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(cleaned)) {
    throw new CommandApiError(413, `${label} is too large or invalid.`);
  }
  return cleaned;
}

function commandName(value) {
  const name = cleanString(value, MAX_NAME, "Command name", { required: true }).toLowerCase();
  if (!NAME.test(name)) {
    throw new CommandApiError(400, "Command name must use lowercase letters, numbers, dashes, or underscores.");
  }
  return name;
}

function assertExactKeys(value, keys) {
  if (!plainObject(value)) throw new CommandApiError(400, "Request body must be an object.");
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) throw new CommandApiError(400, "Request contains unsupported fields.");
  }
}

function assertBoundedRequest(value) {
  if (!plainObject(value)) throw new CommandApiError(400, "Request body must be an object.");
  let encoded;
  try { encoded = JSON.stringify(value); } catch (_error) {
    throw new CommandApiError(400, "Request body is invalid.");
  }
  if (utf8Bytes(encoded) > MAX_REQUEST_BYTES) throw new CommandApiError(413, "Request body is too large.");
  const seen = new WeakSet();
  let nodes = 0;
  const visit = (item, depth = 0) => {
    if (depth > 10 || ++nodes > 2048) throw new CommandApiError(413, "Request body is too large.");
    if (!item || typeof item !== "object") return;
    if (seen.has(item) || (!plainObject(item) && !Array.isArray(item))) throw new CommandApiError(400, "Request body is invalid.");
    seen.add(item);
    for (const [key, child] of Object.entries(item)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (["apikey", "authorization", "credential", "credentials", "password", "secret", "token", "script", "scriptpath"].includes(normalized)) {
        throw new CommandApiError(400, "Executable or credential fields are not supported.");
      }
      visit(child, depth + 1);
    }
    seen.delete(item);
  };
  visit(value);
}

function assertGlobal(input) {
  if (String(input.project_name || "").trim()) {
    throw new CommandApiError(400, "Project command scope is unavailable in the browser runtime.");
  }
}

function customPath(name) {
  return `browser://commands/global/${name}`;
}

function builtinPath(name) {
  return `builtin://commands/${name}`;
}

function scopePayload() {
  return {
    project_name: "",
    scope_key: "global",
    scope_label: "Global",
    directory_path: "browser://commands/global",
    exists: true,
    browser_local: true,
    project_scope_available: false,
  };
}

function publicCustom(command, includeBody = true) {
  return {
    name: command.name,
    description: command.description,
    argument_hint: command.argument_hint,
    command_type: "text",
    include_history: false,
    ...(includeBody ? { body: command.body } : {}),
    path: customPath(command.name),
    config_path: customPath(command.name),
    content_path: `browser://commands/global/${command.name}.txt`,
    directory_path: "browser://commands/global",
    project_name: "",
    scope_key: "global",
    scope_label: "Global",
    source_scope_key: "global",
    source_scope_label: "Global",
    frontmatter_extra: {},
    browser_local: true,
  };
}

function publicBuiltin(command, includeBody = true) {
  return {
    name: command.name,
    description: command.description,
    argument_hint: command.argument_hint || "",
    command_type: "text",
    include_history: false,
    ...(includeBody ? { body: "" } : {}),
    path: builtinPath(command.name),
    config_path: builtinPath(command.name),
    content_path: builtinPath(command.name),
    directory_path: "builtin://commands",
    project_name: "",
    scope_key: "builtin",
    scope_label: "Built-in",
    source_scope_key: "builtin",
    source_scope_label: "Built-in",
    source_plugin: "_commands",
    frontmatter_extra: {},
    browser_local: true,
  };
}

function validateStoredCommand(value) {
  assertExactKeys(value, new Set(["name", "description", "argument_hint", "body"]));
  return {
    name: commandName(value.name),
    description: cleanString(value.description, MAX_DESCRIPTION, "Description", { required: true }),
    argument_hint: cleanString(value.argument_hint, MAX_HINT, "Argument hint"),
    body: cleanString(value.body, MAX_BODY, "Text template"),
  };
}

function decodeEnvelope(raw) {
  const parsed = JSON.parse(raw);
  assertExactKeys(parsed, new Set(["version", "commands"]));
  if (parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.commands) || parsed.commands.length > MAX_COMMANDS) {
    throw new Error("Unsupported command storage envelope");
  }
  const commands = parsed.commands.map(validateStoredCommand);
  if (new Set(commands.map((item) => item.name)).size !== commands.length) throw new Error("Duplicate command name");
  return commands;
}

function encodeEnvelope(commands) {
  const encoded = JSON.stringify({ version: STORAGE_VERSION, commands });
  if (utf8Bytes(encoded) > MAX_STORAGE_BYTES) throw new CommandApiError(413, "Browser command storage limit reached.");
  return encoded;
}

function tokenize(raw) {
  if (raw.length > MAX_SLASH_TEXT || utf8Bytes(raw) > MAX_SLASH_TEXT * 4) {
    throw new CommandApiError(413, "Command arguments are too large.");
  }
  const tokens = [];
  let token = "";
  let active = false;
  let quote = "";
  let escaping = false;
  const push = () => {
    if (!active) return;
    if (token.length > MAX_TOKEN) throw new CommandApiError(413, "A command argument is too large.");
    tokens.push(token);
    if (tokens.length > MAX_TOKENS) throw new CommandApiError(413, "Too many command arguments.");
    token = "";
    active = false;
  };
  for (const character of raw) {
    if (escaping) {
      token += character;
      active = true;
      escaping = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaping = true;
      active = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = "";
      else token += character;
      active = true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      active = true;
      continue;
    }
    if (/\s/.test(character)) {
      push();
      continue;
    }
    token += character;
    active = true;
  }
  if (escaping || quote) throw new CommandApiError(400, "Command arguments contain an unfinished quote or escape.");
  push();
  return tokens;
}

function setFlag(flags, keyValue, value) {
  const key = keyValue.toLowerCase().replace(/-/g, "_");
  if (!/^[a-z0-9][a-z0-9_]{0,63}$/.test(key)) throw new CommandApiError(400, "Command flag is invalid.");
  if (!(key in flags)) flags[key] = value;
  else if (Array.isArray(flags[key])) {
    if (flags[key].length >= 16) throw new CommandApiError(413, "A command flag is repeated too many times.");
    flags[key].push(value);
  } else flags[key] = [flags[key], value];
}

export function parseArguments(rawValue) {
  const raw = String(rawValue || "").trim();
  const tokens = tokenize(raw);
  const positional = [];
  const flags = {};
  let flagsEnabled = true;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (flagsEnabled && token === "--") {
      flagsEnabled = false;
      continue;
    }
    if (flagsEnabled && /^--[^-]/.test(token)) {
      const equals = token.indexOf("=");
      const key = token.slice(2, equals < 0 ? undefined : equals);
      let value = equals < 0 ? true : token.slice(equals + 1);
      if (equals < 0 && tokens[index + 1] && !tokens[index + 1].startsWith("-")) value = tokens[++index];
      setFlag(flags, key, value);
      continue;
    }
    if (flagsEnabled && /^-[^-]/.test(token)) {
      const body = token.slice(1);
      if (body.length === 1) {
        let value = true;
        if (tokens[index + 1] && !tokens[index + 1].startsWith("-")) value = tokens[++index];
        setFlag(flags, body, value);
      } else {
        for (const key of body) setFlag(flags, key, true);
      }
      continue;
    }
    positional.push(token);
  }
  return { raw, tokens, positional, flags };
}

export function parseInvocation(rawValue, fallbackCommand = "") {
  const rawText = cleanString(String(rawValue || ""), MAX_SLASH_TEXT, "Slash command", { required: true });
  const prefix = rawText.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  const postfix = prefix ? null : rawText.match(/^([\s\S]*\S)\s+\/([^\s]+)$/);
  let name = "";
  let rawArguments = "";
  if (prefix) {
    name = commandName(prefix[1]);
    rawArguments = String(prefix[2] || "").trim();
  } else if (postfix) {
    name = commandName(postfix[2]);
    rawArguments = postfix[1].trim();
  } else if (fallbackCommand) {
    name = commandName(fallbackCommand);
    rawArguments = rawText;
  } else {
    throw new CommandApiError(400, "Slash command must use exact prefix or postfix syntax.");
  }
  return { raw_text: rawText, command_name: name, raw_arguments: rawArguments, arguments: parseArguments(rawArguments) };
}

function placeholderValue(path, context) {
  let value = context;
  for (const part of path.split(".")) {
    if (!plainObject(value) && !Array.isArray(value)) return "";
    if (!Object.prototype.hasOwnProperty.call(value, part)) return "";
    value = value[part];
  }
  if (Array.isArray(value)) return value.map((item) => String(item)).join(" ");
  if (["string", "number", "boolean"].includes(typeof value)) return String(value);
  return "";
}

export function renderTextTemplate(bodyValue, invocation) {
  const body = String(bodyValue || "");
  const open = "\ue000";
  const close = "\ue001";
  const protectedBody = body.replaceAll("{{", open).replaceAll("}}", close);
  const context = {
    raw: invocation.raw_arguments,
    raw_message: invocation.raw_text,
    command: invocation.command_name,
    command_name: invocation.command_name,
    args: invocation.arguments,
  };
  const referencesArguments = /\{(?:raw|args(?:\.|\}))/i.test(protectedBody);
  let rendered = protectedBody.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_match, path) => placeholderValue(path, context));
  rendered = rendered.replaceAll(open, "{").replaceAll(close, "}").trim();
  if (invocation.raw_arguments && !referencesArguments) {
    const suffix = `Arguments:\n${invocation.raw_arguments}`;
    rendered = rendered ? `${rendered}\n\n${suffix}` : suffix;
  }
  return rendered;
}

function builtinResult(name) {
  const toast = (message) => ({ type: "toast", message, level: "success" });
  const effects = {
    attach: [{ type: "attach_files" }],
    clear: [toast("Visible transcript cleared."), { type: "clear_transcript" }],
    copy: [{ type: "copy_transcript" }],
    models: [{ type: "open_modal", path: "/plugins/_model_config/webui/main.html" }],
    new: [toast("Created a new chat."), { type: "new_chat" }],
    nudge: [toast("Nudge sent."), { type: "nudge_agent" }],
    pause: [toast("Pause requested."), { type: "pause_agent", paused: true }],
    plugins: [{ type: "open_modal", path: "/components/plugins/list/plugin-list.html" }],
    presets: [{ type: "open_modal", path: "/plugins/_model_config/webui/main.html" }],
    resume: [toast("Resume requested."), { type: "pause_agent", paused: false }],
    status: [{ type: "show_markdown", title: "Status", content: "Runtime: WebAssembly\n\nCommands: browser-local Global scope" }],
  };
  return { text: "", effects: structuredClone(effects[name] || []) };
}

function endpointName(path) {
  const value = String(path || "").replace(/^\/+/, "").replace(/^api\//, "");
  return value === "plugins/_commands/commands" ? "commands" : value;
}

function publicFailure(error) {
  const status = error instanceof CommandApiError ? error.status : 500;
  const message = error instanceof CommandApiError ? error.message : "Browser command request failed.";
  return { status, body: { ok: false, error: message } };
}

export function createCommandsApi({ storage = null, extraBuiltins = [], resolveBuiltin = null } = {}) {
  if (!Array.isArray(extraBuiltins) || extraBuiltins.length > 16) {
    throw new CommandApiError(400, "Extra browser commands are invalid.");
  }
  if (resolveBuiltin !== null && typeof resolveBuiltin !== "function") {
    throw new CommandApiError(400, "Built-in command resolver is invalid.");
  }
  const allBuiltins = [...BUILTINS];
  for (const value of extraBuiltins) {
    const command = {
      name: commandName(value?.name),
      description: cleanString(value?.description, MAX_DESCRIPTION, "Description", { required: true }),
      argument_hint: cleanString(value?.argument_hint || "", MAX_HINT, "Argument hint"),
    };
    if (allBuiltins.some((item) => item.name === command.name)) {
      throw new CommandApiError(409, `/${command.name} already exists.`);
    }
    allBuiltins.push(command);
  }
  let commands = [];
  try {
    const raw = storage?.getItem?.(STORAGE_KEY);
    if (raw) commands = decodeEnvelope(raw);
  } catch (_error) {
    commands = [];
    try { storage?.removeItem?.(STORAGE_KEY); } catch (_storageError) {}
  }

  const persist = () => storage?.setItem?.(STORAGE_KEY, encodeEnvelope(commands));
  const mutate = (operation) => {
    const before = structuredClone(commands);
    try {
      const result = operation();
      persist();
      return result;
    } catch (error) {
      commands = before;
      throw error;
    }
  };
  const findCustom = (name) => commands.find((item) => item.name === name) || null;
  const findBuiltin = (name) => allBuiltins.find((item) => item.name === name) || null;

  async function dispatch(_path, input) {
    try {
      if (endpointName(_path) !== "commands") throw new CommandApiError(404, "Command endpoint was not found.");
      assertBoundedRequest(input);
      const action = cleanString(input.action || "", 32, "Action", { required: true });
      if (action === "list_effective") {
        assertExactKeys(input, new Set(["action", "context_id"]));
        const merged = new Map(allBuiltins.map((item) => [item.name, publicBuiltin(item, false)]));
        for (const command of commands) merged.set(command.name, publicCustom(command, false));
        return { status: 200, body: { ok: true, commands: [...merged.values()].sort((a, b) => a.name.localeCompare(b.name)), scope: scopePayload() } };
      }
      if (action === "list_scope") {
        assertExactKeys(input, new Set(["action", "project_name"]));
        assertGlobal(input);
        return { status: 200, body: { ok: true, commands: commands.map((item) => publicCustom(item, false)), builtin_commands: allBuiltins.map((item) => publicBuiltin(item, false)), scope: scopePayload() } };
      }
      if (action === "scope_info") {
        assertExactKeys(input, new Set(["action", "context_id", "project_name"]));
        assertGlobal(input);
        return { status: 200, body: { ok: true, scope: scopePayload(), context_scope: { project_name: "", scope_key: "global", scope_label: "Global", browser_local: true } } };
      }
      if (action === "get") {
        assertExactKeys(input, new Set(["action", "path", "project_name"]));
        assertGlobal(input);
        const path = cleanString(input.path || "", 160, "Command path", { required: true });
        const customMatch = path.match(CUSTOM_PATH);
        const builtinMatch = path.match(BUILTIN_PATH);
        const command = customMatch ? findCustom(customMatch[1]) : builtinMatch ? findBuiltin(builtinMatch[1]) : null;
        if (!command) throw new CommandApiError(404, "Command was not found.");
        return { status: 200, body: { ok: true, command: customMatch ? publicCustom(command) : publicBuiltin(command) } };
      }
      if (action === "save") {
        assertExactKeys(input, new Set(["action", "project_name", "existing_path", "name", "description", "argument_hint", "command_type", "body"]));
        assertGlobal(input);
        if (String(input.command_type || "text") !== "text") throw new CommandApiError(400, "Only text-template commands are supported in the browser runtime.");
        const candidate = validateStoredCommand({
          name: input.name,
          description: input.description,
          argument_hint: input.argument_hint || "",
          body: input.body || "",
        });
        const existingPath = String(input.existing_path || "");
        return { status: 200, body: mutate(() => {
          let existingIndex = -1;
          if (existingPath) {
            const match = existingPath.match(CUSTOM_PATH);
            if (!match) throw new CommandApiError(400, "Command path is invalid.");
            existingIndex = commands.findIndex((item) => item.name === match[1]);
            if (existingIndex < 0) throw new CommandApiError(404, "Command was not found.");
          }
          const conflict = commands.findIndex((item) => item.name === candidate.name);
          if (conflict >= 0 && conflict !== existingIndex) throw new CommandApiError(409, `/${candidate.name} already exists.`);
          if (existingIndex >= 0) commands.splice(existingIndex, 1, candidate);
          else {
            if (commands.length >= MAX_COMMANDS) throw new CommandApiError(413, "Browser command count limit reached.");
            commands.push(candidate);
          }
          commands.sort((a, b) => a.name.localeCompare(b.name));
          return { ok: true, command: publicCustom(candidate) };
        }) };
      }
      if (action === "delete") {
        assertExactKeys(input, new Set(["action", "path", "project_name"]));
        assertGlobal(input);
        const match = String(input.path || "").match(CUSTOM_PATH);
        if (!match) throw new CommandApiError(400, "Only browser-local commands can be deleted.");
        return { status: 200, body: mutate(() => {
          const index = commands.findIndex((item) => item.name === match[1]);
          if (index < 0) throw new CommandApiError(404, "Command was not found.");
          commands.splice(index, 1);
          return { ok: true };
        }) };
      }
      if (action === "duplicate") {
        assertExactKeys(input, new Set(["action", "path", "project_name"]));
        assertGlobal(input);
        const path = String(input.path || "");
        const customMatch = path.match(CUSTOM_PATH);
        const builtinMatch = path.match(BUILTIN_PATH);
        const source = customMatch ? findCustom(customMatch[1]) : builtinMatch ? findBuiltin(builtinMatch[1]) : null;
        if (!source) throw new CommandApiError(404, "Command was not found.");
        return { status: 200, body: mutate(() => {
          if (commands.length >= MAX_COMMANDS) throw new CommandApiError(413, "Browser command count limit reached.");
          let name = builtinMatch && !findCustom(source.name) ? source.name : `${source.name}-copy`;
          let suffix = 2;
          while (findCustom(name) || !NAME.test(name)) name = `${source.name}-copy-${suffix++}`;
          const duplicate = validateStoredCommand({
            name,
            description: source.description,
            argument_hint: source.argument_hint || "",
            body: customMatch ? source.body : `Customize the browser-local /${source.name} override here.\n\n{raw}`,
          });
          commands.push(duplicate);
          commands.sort((a, b) => a.name.localeCompare(b.name));
          return { ok: true, command: publicCustom(duplicate) };
        }) };
      }
      if (action === "resolve") {
        assertExactKeys(input, new Set(["action", "path", "slash_text", "project_name", "context_id"]));
        assertGlobal(input);
        const path = cleanString(input.path || "", 160, "Command path", { required: true });
        const customMatch = path.match(CUSTOM_PATH);
        const builtinMatch = path.match(BUILTIN_PATH);
        const command = customMatch ? findCustom(customMatch[1]) : builtinMatch ? findBuiltin(builtinMatch[1]) : null;
        if (!command) throw new CommandApiError(404, "Command was not found.");
        const invocation = parseInvocation(input.slash_text, command.name);
        if (invocation.command_name !== command.name) throw new CommandApiError(400, "Slash command does not match the selected command.");
        const result = customMatch
          ? { text: renderTextTemplate(command.body, invocation), effects: [] }
          : resolveBuiltin?.(command.name, {
              invocation,
              context: { context_id: String(input.context_id || "") },
            }) || builtinResult(command.name);
        return { status: 200, body: { ok: true, resolution: { command: customMatch ? publicCustom(command, false) : publicBuiltin(command, false), invocation, result } } };
      }
      throw new CommandApiError(400, "Unknown command action.");
    } catch (error) {
      return publicFailure(error);
    }
  }

  return Object.freeze({ dispatch });
}

export const COMMAND_STORAGE_KEY = STORAGE_KEY;
