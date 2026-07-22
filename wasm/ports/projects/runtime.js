const STATE_VERSION = 1;
const DEFAULT_STORAGE_KEY = "agent-zero-wasm:projects:v1";

const MAX_PROJECTS = 64;
const MAX_ACTIVE_CHATS = 128;
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const encoder = new TextEncoder();

const PROJECT_INPUT_FIELDS = Object.freeze([
  "name",
  "title",
  "description",
  "instructions",
  "color",
  "include_agents_md",
  "selected_preset",
]);
const STORED_PROJECT_FIELDS = Object.freeze(["id", ...PROJECT_INPUT_FIELDS]);
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const CREDENTIAL_KEY = /(?:api[_-]?key|access[_-]?token|auth(?:orization)?|cookie|credential|password|private[_-]?key|secret|token)/i;

export const PROJECTS_STORAGE_KEY = DEFAULT_STORAGE_KEY;
export const PROJECTS_STATE_VERSION = STATE_VERSION;
export const PROJECTS_LIMITS = Object.freeze({
  projects: MAX_PROJECTS,
  activeChats: MAX_ACTIVE_CHATS,
  stateBytes: MAX_STATE_BYTES,
});

export const PROJECTS_CAPABILITIES = Object.freeze({
  browserLocalMetadata: true,
  perChatActivation: true,
  cloneRepository: false,
  networkToken: false,
  hostFilesystem: false,
  mcpServers: false,
  subprocess: false,
  secrets: false,
});

export const PROJECTS_CAPABILITY_REASONS = Object.freeze({
  cloneRepository: "Git clone needs a git subprocess plus repository network access; those host services are not provided by this browser runtime.",
  networkToken: "Browser CORS and token-trust boundaries make private clone unsafe here; repository tokens are never accepted or stored.",
  hostFilesystem: "Browser-local Projects store metadata only. Pyodide's temporary /workspace is not a durable host project path.",
  mcpServers: "MCP server processes require a trusted host runtime and are unavailable in WebAssembly.",
  subprocess: "Project subprocesses cannot run inside the browser sandbox.",
  secrets: "Secret-bearing project configuration is intentionally unavailable and is never persisted.",
});

function ownKeys(value) {
  return value && typeof value === "object" ? Object.getOwnPropertyNames(value) : [];
}

function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function auditObject(value, path = "request", budget = { nodes: 0 }, depth = 0) {
  budget.nodes += 1;
  if (depth > 8 || budget.nodes > 2_048) throw new Error(`${path} is too deeply nested or complex`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => auditObject(item, `${path}[${index}]`, budget, depth + 1));
    return;
  }
  if (!value || typeof value !== "object") return;
  if (!isPlainRecord(value)) throw new Error(`${path} must be a plain object`);
  for (const key of ownKeys(value)) {
    if (UNSAFE_KEYS.has(key)) throw new Error(`${path} contains an unsafe object key`);
    if (CREDENTIAL_KEY.test(key)) throw new Error(`${path} contains a credential-like field`);
    auditObject(value[key], `${path}.${key}`, budget, depth + 1);
  }
}

function exactFields(value, expected, label) {
  if (!isPlainRecord(value)) throw new Error(`${label} must be an object`);
  const actual = ownKeys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new Error(`${label} has unsupported or missing fields`);
  }
}

function allowedFields(value, allowed, label) {
  if (!isPlainRecord(value)) throw new Error(`${label} must be an object`);
  const allow = new Set(allowed);
  for (const key of ownKeys(value)) {
    if (!allow.has(key)) throw new Error(`${label} has an unsupported field: ${key}`);
  }
}

function boundedString(value, label, { chars, bytes, required = false, multiline = false } = {}) {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  const normalized = value.normalize("NFC").replace(/\r\n?/g, "\n");
  if (required && !normalized.trim()) throw new Error(`${label} is required`);
  const controls = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (controls.test(normalized)) throw new Error(`${label} contains control characters`);
  if (normalized.length > chars || encoder.encode(normalized).byteLength > bytes) {
    throw new Error(`${label} is too long`);
  }
  return normalized;
}

export function canonicalProjectSlug(value) {
  if (typeof value !== "string") throw new Error("Project name must be a string");
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/_+/g, "-");
  if (
    !slug
    || slug.length > 64
    || encoder.encode(slug).byteLength > 64
    || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)
    || slug.includes("--")
  ) throw new Error("Project name must be a safe canonical slug");
  return slug;
}

function normalizeColor(value) {
  const color = boundedString(value, "Project color", { chars: 9, bytes: 9 });
  if (color && !/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(color)) {
    throw new Error("Project color is invalid");
  }
  return color.toLowerCase();
}

function normalizeProjectInput(value) {
  auditObject(value, "project");
  exactFields(value, PROJECT_INPUT_FIELDS, "Project");
  if (typeof value.include_agents_md !== "boolean") {
    throw new Error("Project include_agents_md must be a boolean");
  }
  if (value.include_agents_md) {
    throw new Error("Project include_agents_md is unavailable without a durable host project path");
  }
  return {
    name: canonicalProjectSlug(value.name),
    title: boundedString(value.title, "Project title", { chars: 120, bytes: 240, required: true }),
    description: boundedString(value.description, "Project description", { chars: 4_000, bytes: 8_000, multiline: true }),
    instructions: boundedString(value.instructions, "Project instructions", { chars: 24_000, bytes: 48_000, multiline: true }),
    color: normalizeColor(value.color),
    include_agents_md: value.include_agents_md,
    selected_preset: boundedString(value.selected_preset, "Project model preset", { chars: 100, bytes: 200, required: true }),
  };
}

function normalizeStoredProject(value) {
  auditObject(value, "stored project");
  exactFields(value, STORED_PROJECT_FIELDS, "Stored project");
  if (typeof value.id !== "string" || !/^project-[0-9a-f]{32}$/.test(value.id)) {
    throw new Error("Stored project ID is invalid");
  }
  const publicFields = Object.fromEntries(
    PROJECT_INPUT_FIELDS.map((field) => [field, value[field]]),
  );
  return { id: value.id, ...normalizeProjectInput(publicFields) };
}

function validContextId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

function emptyState() {
  return { version: STATE_VERSION, projects: [], activeByChat: Object.create(null) };
}

function cloneProject(project) {
  return { ...project };
}

function cloneState(state) {
  return {
    version: STATE_VERSION,
    projects: state.projects.map(cloneProject),
    activeByChat: Object.assign(Object.create(null), state.activeByChat),
  };
}

function persistedState(state) {
  return {
    version: STATE_VERSION,
    projects: state.projects.map(cloneProject),
    activeByChat: { ...state.activeByChat },
  };
}

function sortedProjects(projects) {
  return [...projects].sort((left, right) => (
    left.name.localeCompare(right.name, "en", { sensitivity: "base" })
      || left.id.localeCompare(right.id)
  ));
}

function normalizeState(value) {
  auditObject(value, "Projects storage");
  exactFields(value, ["version", "projects", "activeByChat"], "Projects storage");
  if (value.version !== STATE_VERSION) throw new Error("Projects storage version is unsupported");
  if (!Array.isArray(value.projects) || value.projects.length > MAX_PROJECTS) {
    throw new Error("Projects storage contains too many projects");
  }
  if (!isPlainRecord(value.activeByChat)) throw new Error("Projects activation state is invalid");
  const activeEntries = Object.entries(value.activeByChat);
  if (activeEntries.length > MAX_ACTIVE_CHATS) throw new Error("Projects activation state is too large");

  const projects = value.projects.map(normalizeStoredProject);
  const ids = new Set();
  const names = new Set();
  for (const project of projects) {
    if (ids.has(project.id) || names.has(project.name)) throw new Error("Projects storage contains duplicates");
    ids.add(project.id);
    names.add(project.name);
  }
  const activeByChat = Object.create(null);
  for (const [contextId, projectId] of activeEntries) {
    if (!validContextId(contextId) || typeof projectId !== "string" || !ids.has(projectId)) {
      throw new Error("Projects activation reference is invalid");
    }
    activeByChat[contextId] = projectId;
  }
  return { version: STATE_VERSION, projects: sortedProjects(projects), activeByChat };
}

function defaultIdFactory() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `project-${globalThis.crypto.randomUUID().replaceAll("-", "")}`;
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  if (!bytes.some(Boolean)) throw new Error("Secure project ID generation is unavailable");
  return `project-${[...bytes].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

class ProjectsRuntime {
  constructor({ storage = globalThis.localStorage, storageKey = DEFAULT_STORAGE_KEY, idFactory = defaultIdFactory } = {}) {
    if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function" || typeof storage.removeItem !== "function") {
      throw new Error("Projects storage is unavailable");
    }
    this.storage = storage;
    this.storageKey = String(storageKey || DEFAULT_STORAGE_KEY);
    this.idFactory = idFactory;
    this.state = this.#load();
  }

  #load() {
    const raw = this.storage.getItem(this.storageKey);
    if (raw === null) return emptyState();
    try {
      if (encoder.encode(raw).byteLength > MAX_STATE_BYTES) throw new Error("Projects storage is too large");
      return normalizeState(JSON.parse(raw));
    } catch (_error) {
      this.storage.removeItem(this.storageKey);
      return emptyState();
    }
  }

  #write(next) {
    const normalized = normalizeState(persistedState(next));
    const serialized = JSON.stringify(persistedState(normalized));
    if (encoder.encode(serialized).byteLength > MAX_STATE_BYTES) throw new Error("Projects storage is too large");
    this.storage.setItem(this.storageKey, serialized);
    this.state = normalized;
  }

  #findByName(name) {
    const canonical = canonicalProjectSlug(name);
    const project = this.state.projects.find((candidate) => candidate.name === canonical);
    if (!project) throw new Error("Project was not found");
    return project;
  }

  list() {
    return sortedProjects(this.state.projects).map(cloneProject);
  }

  load(name) {
    return cloneProject(this.#findByName(name));
  }

  create(value) {
    const project = normalizeProjectInput(value);
    if (this.state.projects.length >= MAX_PROJECTS) throw new Error("Project limit reached");
    if (this.state.projects.some((candidate) => candidate.name === project.name)) {
      throw new Error("A project with this canonical name already exists");
    }
    const id = this.idFactory();
    if (typeof id !== "string" || !/^project-[0-9a-f]{32}$/.test(id)) throw new Error("Generated project ID is invalid");
    if (this.state.projects.some((candidate) => candidate.id === id)) throw new Error("Generated project ID is not unique");
    const created = { id, ...project };
    const next = cloneState(this.state);
    next.projects.push(created);
    next.projects = sortedProjects(next.projects);
    this.#write(next);
    return cloneProject(created);
  }

  update(currentName, value) {
    const current = this.#findByName(currentName);
    const replacement = normalizeProjectInput(value);
    if (this.state.projects.some((candidate) => candidate.id !== current.id && candidate.name === replacement.name)) {
      throw new Error("A project with this canonical name already exists");
    }
    const next = cloneState(this.state);
    const index = next.projects.findIndex((candidate) => candidate.id === current.id);
    next.projects[index] = { id: current.id, ...replacement };
    next.projects = sortedProjects(next.projects);
    this.#write(next);
    return cloneProject(next.projects.find((candidate) => candidate.id === current.id));
  }

  delete(name) {
    const project = this.#findByName(name);
    const next = cloneState(this.state);
    next.projects = next.projects.filter((candidate) => candidate.id !== project.id);
    for (const [contextId, projectId] of Object.entries(next.activeByChat)) {
      if (projectId === project.id) delete next.activeByChat[contextId];
    }
    this.#write(next);
    return { deleted: project.name };
  }

  activate(contextId, name) {
    if (!validContextId(contextId)) throw new Error("Chat context ID is invalid");
    const project = this.#findByName(name);
    const next = cloneState(this.state);
    if (!(contextId in next.activeByChat) && Object.keys(next.activeByChat).length >= MAX_ACTIVE_CHATS) {
      throw new Error("Active project chat limit reached");
    }
    next.activeByChat[contextId] = project.id;
    this.#write(next);
    return cloneProject(project);
  }

  deactivate(contextId) {
    if (!validContextId(contextId)) throw new Error("Chat context ID is invalid");
    const next = cloneState(this.state);
    delete next.activeByChat[contextId];
    this.#write(next);
    return null;
  }

  active(contextId) {
    if (!validContextId(contextId)) throw new Error("Chat context ID is invalid");
    const projectId = this.state.activeByChat[contextId];
    const project = this.state.projects.find((candidate) => candidate.id === projectId);
    return project ? cloneProject(project) : null;
  }

  repairPresets({ renames = [], allowedNames = [] } = {}) {
    if (!Array.isArray(renames) || renames.length > 32 || !Array.isArray(allowedNames) || allowedNames.length > 256) {
      throw new Error("Project preset repair input is invalid");
    }
    const allowed = new Map();
    for (const rawName of ["Default", ...allowedNames]) {
      const name = boundedString(String(rawName || ""), "Project model preset", {
        chars: 100,
        bytes: 200,
        required: true,
      });
      allowed.set(name.toLocaleLowerCase("en-US"), name);
    }
    const replacements = new Map();
    for (const item of renames) {
      allowedFields(item, ["from", "to"], "Project preset rename");
      const from = boundedString(item.from, "Project model preset", { chars: 100, bytes: 200, required: true });
      const to = boundedString(item.to, "Project model preset", { chars: 100, bytes: 200, required: true });
      replacements.set(from.toLocaleLowerCase("en-US"), allowed.get(to.toLocaleLowerCase("en-US")) || "Default");
    }
    const next = cloneState(this.state);
    let changed = 0;
    for (const project of next.projects) {
      const key = project.selected_preset.toLocaleLowerCase("en-US");
      const replacement = replacements.get(key) || allowed.get(key) || "Default";
      if (project.selected_preset !== replacement) {
        project.selected_preset = replacement;
        changed += 1;
      }
    }
    if (changed) this.#write(next);
    return { changed, projects: sortedProjects((changed ? this.state : next).projects).map(cloneProject) };
  }
}

const PAYLOAD_FIELDS = Object.freeze({
  list: ["action"],
  load: ["action", "name"],
  create: ["action", "project"],
  update: ["action", "name", "project"],
  delete: ["action", "name"],
  activate: ["action", "context_id", "name"],
  deactivate: ["action", "context_id"],
});

export function createProjectsApi(options = {}) {
  const runtime = new ProjectsRuntime(options);
  return Object.freeze({
    endpoint: "projects",
    capabilities: PROJECTS_CAPABILITIES,
    reasons: PROJECTS_CAPABILITY_REASONS,
    async call(endpoint, payload) {
      try {
        if (endpoint !== "projects") throw new Error("Projects API endpoint is invalid");
        auditObject(payload, "Projects request");
        if (!isPlainRecord(payload) || typeof payload.action !== "string" || !(payload.action in PAYLOAD_FIELDS)) {
          throw new Error("Projects action is invalid");
        }
        exactFields(payload, PAYLOAD_FIELDS[payload.action], "Projects request");
        let data;
        switch (payload.action) {
          case "list": data = runtime.list(); break;
          case "load": data = runtime.load(payload.name); break;
          case "create": data = runtime.create(payload.project); break;
          case "update": data = runtime.update(payload.name, payload.project); break;
          case "delete": data = runtime.delete(payload.name); break;
          case "activate": data = runtime.activate(payload.context_id, payload.name); break;
          case "deactivate": data = runtime.deactivate(payload.context_id); break;
        }
        return { ok: true, data };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "Projects request failed" };
      }
    },
    async active(contextId) {
      try {
        return { ok: true, data: runtime.active(contextId) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "Projects request failed" };
      }
    },
    async repairPresets(input) {
      try {
        return { ok: true, data: runtime.repairPresets(input) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "Projects request failed" };
      }
    },
  });
}

let defaultProjectsApi = null;

// Shared, lazy facade: the Projects UI and a future bridge adapter import this
// exact object, so there is only one in-page owner of browser-local state.
export const projectsApi = Object.freeze({
  endpoint: "projects",
  capabilities: PROJECTS_CAPABILITIES,
  reasons: PROJECTS_CAPABILITY_REASONS,
  async call(endpoint, payload) {
    defaultProjectsApi ||= createProjectsApi();
    return defaultProjectsApi.call(endpoint, payload);
  },
  async active(contextId) {
    defaultProjectsApi ||= createProjectsApi();
    return defaultProjectsApi.active(contextId);
  },
  async repairPresets(input) {
    defaultProjectsApi ||= createProjectsApi();
    return defaultProjectsApi.repairPresets(input);
  },
});
