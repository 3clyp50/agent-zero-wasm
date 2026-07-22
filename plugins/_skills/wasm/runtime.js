import { WASM_SKILL_CATALOG } from "./catalog.js";

const SKILLS_STATE_VERSION = 1;
const MAX_ACTIVE_SKILLS = 8;
const MAX_SKILL_CATALOG = 8;
const MAX_SKILL_DOCUMENT_CHARS = 12_000;
const MAX_SKILL_DOCUMENT_BYTES = 12_000;
const MAX_IMPORTED_SKILLS = 6;
const MAX_IMPORTED_SKILL_BYTES = 48_000;
const MAX_HIDDEN_SKILLS = MAX_SKILL_CATALOG + MAX_IMPORTED_SKILLS;
const MAX_SKILL_CONTEXTS = 500;
const MAX_SKILLS_STATE_BYTES = 4 * 1024 * 1024;

const encoder = new TextEncoder();

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function validContextId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function normalizeSkill(value, { importedOnly = false } = {}) {
  if (!exactKeys(value, ["id", "name", "description", "path", "origin", "document"])) {
    throw new Error("Skill snapshot is invalid");
  }
  const { id, name, description, path, origin, document } = value;
  const imported = origin === "Imported in browser";
  if (
    typeof id !== "string"
    || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)
    || (importedOnly && !id.startsWith("imported-"))
    || typeof name !== "string"
    || name.trim() !== name
    || name.length < 1
    || name.length > 100
    || /[\x00-\x1f\x7f]/.test(name)
    || typeof description !== "string"
    || description.length > 500
    || /[\x00\x0b\x0c\x0e-\x1f\x7f]/.test(description)
    || !["Agent Zero WASM", "Imported in browser"].includes(origin)
    || path !== (imported ? `wasm/imported/${id}` : `wasm/skills/${id}`)
    || typeof document !== "string"
    || document.length < 1
    || document.length > MAX_SKILL_DOCUMENT_CHARS
    || encoder.encode(document).byteLength > MAX_SKILL_DOCUMENT_BYTES
    || document.includes("\0")
  ) throw new Error("Skill snapshot is invalid");
  return { id, name, description: description.trim(), path, origin, document };
}

function normalizeCatalog(value) {
  if (!Array.isArray(value) || value.length > MAX_SKILL_CATALOG) return [];
  const result = [];
  const ids = new Set();
  const names = new Set();
  try {
    for (const raw of value) {
      const skill = normalizeSkill(raw);
      const nameKey = skill.name.toLowerCase();
      if (skill.origin !== "Agent Zero WASM" || ids.has(skill.id) || names.has(nameKey)) {
        return [];
      }
      ids.add(skill.id);
      names.add(nameKey);
      result.push(skill);
    }
  } catch (_error) {
    return [];
  }
  return result;
}

function normalizeImported(value) {
  if (!Array.isArray(value) || value.length > MAX_IMPORTED_SKILLS) {
    throw new Error("Imported skills state is invalid");
  }
  const result = [];
  const ids = new Set();
  const names = new Set();
  let totalBytes = 0;
  for (const raw of value) {
    const skill = normalizeSkill(raw, { importedOnly: true });
    const nameKey = skill.name.toLowerCase();
    totalBytes += encoder.encode(skill.document).byteLength;
    if (ids.has(skill.id) || names.has(nameKey) || totalBytes > MAX_IMPORTED_SKILL_BYTES) {
      throw new Error("Imported skills state is invalid");
    }
    ids.add(skill.id);
    names.add(nameKey);
    result.push(skill);
  }
  return result;
}

function normalizeContextState(value) {
  if (!exactKeys(value, ["active", "hidden"]) || !Array.isArray(value.active) || !Array.isArray(value.hidden)) {
    throw new Error("Skills context state is invalid");
  }
  if (value.active.length > MAX_ACTIVE_SKILLS || value.hidden.length > MAX_HIDDEN_SKILLS) {
    throw new Error("Skills context state is invalid");
  }
  const active = [];
  const activeIds = new Set();
  for (const raw of value.active) {
    const skill = normalizeSkill(raw);
    if (activeIds.has(skill.id)) throw new Error("Skills context state is invalid");
    activeIds.add(skill.id);
    active.push(skill);
  }
  const hidden = [];
  for (const id of value.hidden) {
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || hidden.includes(id)) {
      throw new Error("Skills context state is invalid");
    }
    hidden.push(id);
  }
  return { active, hidden };
}

function validateBuiltinSnapshots(state, catalog) {
  const trusted = new Map(catalog.map((skill) => [skill.id, skill]));
  for (const skill of state.active) {
    if (skill.origin !== "Agent Zero WASM") continue;
    const fixed = trusted.get(skill.id);
    if (!fixed || JSON.stringify(fixed) !== JSON.stringify(skill)) {
      throw new Error("Built-in Skill snapshot does not match the fixed catalog");
    }
  }
  return state;
}

function validateImportedCatalog(imported, catalog) {
  const ids = new Set(catalog.map((skill) => skill.id));
  const names = new Set(catalog.map((skill) => skill.name.toLowerCase()));
  for (const skill of imported) {
    if (ids.has(skill.id) || names.has(skill.name.toLowerCase())) {
      throw new Error("Imported Skill conflicts with the fixed catalog");
    }
  }
  return imported;
}

function emptyEnvelope() {
  return { version: SKILLS_STATE_VERSION, imported: [], contexts: {} };
}

function normalizeEnvelope(value, catalog = WASM_SKILL_CATALOG) {
  if (!exactKeys(value, ["version", "imported", "contexts"]) || value.version !== SKILLS_STATE_VERSION) {
    return emptyEnvelope();
  }
  if (!value.contexts || typeof value.contexts !== "object" || Array.isArray(value.contexts)) {
    return emptyEnvelope();
  }
  const entries = Object.entries(value.contexts);
  if (entries.length > MAX_SKILL_CONTEXTS || encoder.encode(JSON.stringify(value)).byteLength > MAX_SKILLS_STATE_BYTES) {
    return emptyEnvelope();
  }
  try {
    const fixedCatalog = normalizeCatalog(catalog);
    const imported = validateImportedCatalog(
      normalizeImported(value.imported),
      fixedCatalog,
    );
    const contexts = {};
    for (const [contextId, state] of entries) {
      if (!validContextId(contextId)) throw new Error("Skills context ID is invalid");
      contexts[contextId] = validateBuiltinSnapshots(
        normalizeContextState(state),
        fixedCatalog,
      );
    }
    return { version: SKILLS_STATE_VERSION, imported, contexts };
  } catch (_error) {
    return emptyEnvelope();
  }
}

function publicSkill(skill, stateSource = "", missing = false) {
  const result = Object.fromEntries(
    ["id", "name", "description", "path", "origin"].map((key) => [key, skill[key]]),
  );
  if (stateSource) Object.assign(result, { state_source: stateSource, missing });
  return result;
}

class IndexedDbSkillsStorage {
  constructor({ dbName = "agent-zero-wasm", storeName = "plugin-state", key = "skills" } = {}) {
    this.dbName = dbName;
    this.storeName = storeName;
    this.key = key;
    this.openPromise = null;
  }

  async open() {
    if (this.openPromise) return this.openPromise;
    this.openPromise = new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) {
        reject(new Error("IndexedDB is unavailable"));
        return;
      }
      const request = indexedDB.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(this.storeName)) {
          request.result.createObjectStore(this.storeName);
        }
      };
      request.onerror = () => reject(request.error || new Error("Could not open IndexedDB"));
      request.onsuccess = () => resolve(request.result);
    });
    return this.openPromise;
  }

  async load() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction(this.storeName, "readonly").objectStore(this.storeName).get(this.key);
      request.onerror = () => reject(request.error || new Error("Could not load Skills state"));
      request.onsuccess = () => resolve(request.result ?? null);
    });
  }

  async save(value) {
    const db = await this.open();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(this.storeName, "readwrite");
      transaction.objectStore(this.storeName).put(clone(value), this.key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error("Could not save Skills state"));
      transaction.onabort = () => reject(transaction.error || new Error("Skills save aborted"));
    });
  }
}

class BrowserSkillsRuntime {
  constructor({ catalog = WASM_SKILL_CATALOG, storage = new IndexedDbSkillsStorage() } = {}) {
    this.baseCatalog = normalizeCatalog(catalog);
    this.storage = storage;
    this.imported = [];
    this.contexts = {};
    this.catalog = [];
    this.byId = new Map();
    this.initialized = false;
    this.refreshCatalog();
  }

  async initialize() {
    if (this.initialized) return;
    let envelope = emptyEnvelope();
    try {
      envelope = normalizeEnvelope(await this.storage.load(), this.baseCatalog);
    } catch (_error) {
      envelope = emptyEnvelope();
    }
    this.imported = envelope.imported;
    this.contexts = envelope.contexts;
    this.refreshCatalog();
    this.initialized = true;
  }

  envelope() {
    return { version: SKILLS_STATE_VERSION, imported: clone(this.imported), contexts: clone(this.contexts) };
  }

  async commit({ imported = this.imported, contexts = this.contexts } = {}) {
    const normalized = normalizeEnvelope(
      { version: SKILLS_STATE_VERSION, imported, contexts },
      this.baseCatalog,
    );
    if (
      imported.length !== normalized.imported.length
      || Object.keys(contexts).length !== Object.keys(normalized.contexts).length
    ) throw new Error("Skills state exceeds its browser limits");
    await this.storage.save(normalized);
    this.imported = normalized.imported;
    this.contexts = normalized.contexts;
    this.refreshCatalog();
  }

  refreshCatalog() {
    const catalog = this.baseCatalog.map(clone);
    const ids = new Set(catalog.map(({ id }) => id));
    const names = new Set(catalog.map(({ name }) => name.toLowerCase()));
    for (const skill of this.imported) {
      if (!ids.has(skill.id) && !names.has(skill.name.toLowerCase())) catalog.push(clone(skill));
    }
    this.catalog = catalog;
    this.byId = new Map(catalog.map((skill) => [skill.id, skill]));
  }

  contextState(contextId) {
    return this.contexts[contextId] || { active: [], hidden: [] };
  }

  async ensureContext(contextId) {
    if (!validContextId(contextId)) throw new Error("Skills context ID is invalid");
    if (this.contexts[contextId]) return;
    await this.commit({ contexts: { ...this.contexts, [contextId]: { active: [], hidden: [] } } });
  }

  async resetContext(contextId) {
    if (!validContextId(contextId)) return;
    await this.commit({ contexts: { ...this.contexts, [contextId]: { active: [], hidden: [] } } });
  }

  async removeContext(contextId) {
    if (!validContextId(contextId) || !this.contexts[contextId]) return;
    const contexts = { ...this.contexts };
    delete contexts[contextId];
    await this.commit({ contexts });
  }

  async retainContexts(contextIds) {
    if (!Array.isArray(contextIds) || contextIds.length > MAX_SKILL_CONTEXTS) {
      throw new Error("Skills context list is invalid");
    }
    const contexts = {};
    for (const contextId of contextIds) {
      if (!validContextId(contextId)) throw new Error("Skills context ID is invalid");
      contexts[contextId] = clone(this.contextState(contextId));
    }
    if (JSON.stringify(contexts) !== JSON.stringify(this.contexts)) await this.commit({ contexts });
  }

  promptMessages(contextId) {
    if (!validContextId(contextId)) return [];
    return this.contextState(contextId).active.map((skill) => ({
      role: "system",
      content: `Loaded skill instructions: ${skill.name}\n\n${skill.document}`,
    }));
  }

  resolveSkill(value, loaded = []) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("skill is invalid");
    if (Object.keys(value).some((key) => !["id", "name", "path"].includes(key))) {
      throw new Error("skill is invalid");
    }
    const fields = {};
    for (const key of ["id", "name", "path"]) {
      const raw = value[key];
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string" || !raw.trim() || raw.length > 256) throw new Error("skill is invalid");
      fields[key] = raw.trim().toLowerCase();
    }
    if (!Object.keys(fields).length) throw new Error("skill is required");
    const found = [...this.catalog, ...loaded].find((skill) => (
      Object.entries(fields).every(([key, expected]) => skill[key].toLowerCase() === expected)
    ));
    if (!found) throw new Error("Skill not found in the WebAssembly catalog");
    return found;
  }

  buildImportedSkill(value) {
    if (
      !exactKeys(value, ["filename", "name", "description", "content"])
      || value.filename !== "SKILL.md"
    ) throw new Error("Imported skill must be a parsed SKILL.md");
    const name = value.name;
    const description = value.description;
    const document = value.content;
    if (
      typeof name !== "string"
      || name.trim().length < 1
      || name.trim().length > 100
      || /[\x00-\x1f\x7f]/.test(name)
      || typeof description !== "string"
      || description.trim().length < 1
      || description.trim().length > 500
      || /[\x00-\x1f\x7f]/.test(description)
      || typeof document !== "string"
      || document.length < 1
      || document.length > MAX_SKILL_DOCUMENT_CHARS
      || encoder.encode(document).byteLength > MAX_SKILL_DOCUMENT_BYTES
      || document.includes("\0")
    ) throw new Error("Imported SKILL.md metadata or content is invalid");
    if (this.imported.length >= MAX_IMPORTED_SKILLS) throw new Error("Imported skill count limit reached");
    const totalBytes = this.imported.reduce(
      (total, skill) => total + encoder.encode(skill.document).byteLength,
      encoder.encode(document).byteLength,
    );
    if (totalBytes > MAX_IMPORTED_SKILL_BYTES) throw new Error("Imported skill byte limit exceeded");
    const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const id = `imported-${slug}`.slice(0, 64).replace(/-$/, "");
    if (
      id.length <= "imported-".length
      || this.catalog.some((skill) => skill.id === id || skill.name.toLowerCase() === name.trim().toLowerCase())
    ) throw new Error("Imported skill name already exists or is invalid");
    return normalizeSkill({
      id,
      name: name.trim(),
      description: description.trim(),
      path: `wasm/imported/${id}`,
      origin: "Imported in browser",
      document,
    }, { importedOnly: true });
  }

  state(contextId, contextAvailable) {
    const state = contextAvailable && validContextId(contextId)
      ? this.contextState(contextId)
      : { active: [], hidden: [] };
    return {
      ok: true,
      context_available: Boolean(contextAvailable),
      context_id: contextAvailable ? contextId : "",
      project_name: "",
      skills: this.catalog.map((skill) => publicSkill(skill)),
      max_active_skills: MAX_ACTIVE_SKILLS,
      active_skills: state.active.map((skill) => publicSkill(
        skill,
        "Loaded in chat history",
        !this.byId.has(skill.id),
      )),
      hidden_skills: state.hidden
        .filter((id) => this.byId.has(id))
        .map((id) => publicSkill(this.byId.get(id), "Hidden in chat")),
      scope_skills: [],
      chat_skills: [],
      disabled_skills: [],
      scope_hidden_skills: [],
      visible_skills: [],
    };
  }

  async handleApi(input = {}, { contextAvailable = false, contextRunning = false } = {}) {
    try {
      if (
        !input
        || typeof input !== "object"
        || Array.isArray(input)
        || Object.keys(input).some((key) => !["action", "context_id", "project_name", "skill"].includes(key))
      ) throw new Error("Skills request is invalid");
      const action = input.action ?? "list";
      const contextId = input.context_id ?? "";
      const projectName = input.project_name ?? "";
      if (
        typeof action !== "string"
        || action.length > 20
        || typeof contextId !== "string"
        || contextId.length > 128
        || (contextId && !validContextId(contextId))
        || typeof projectName !== "string"
        || projectName.length > 100
      ) throw new Error("Skills request is invalid");
      const normalizedAction = action.trim().toLowerCase();
      if (normalizedAction === "list") return this.state(contextId, contextAvailable);
      if (normalizedAction === "import") {
        if (!contextAvailable) throw new Error(`Chat ${contextId} not found`);
        if (contextRunning) throw new Error("Skills cannot change during an active agent turn");
        const skill = this.buildImportedSkill(input.skill);
        await this.commit({ imported: [...this.imported, skill] });
        return this.state(contextId, true);
      }
      const state = this.contextState(contextId);
      const skill = this.resolveSkill(input.skill, normalizedAction === "get_doc" ? state.active : []);
      if (normalizedAction === "get_doc") {
        return { ok: true, filename: `${skill.name} / SKILL.md`, content: skill.document };
      }
      if (["deactivate", "clear"].includes(normalizedAction)) {
        return { ok: false, error: "Loaded skills are kept in chat history and cannot be removed." };
      }
      if (!contextAvailable) throw new Error(`Chat ${contextId} not found`);
      if (contextRunning) throw new Error("Skills cannot change during an active agent turn");
      let imported = this.imported;
      const contexts = clone(this.contexts);
      const next = clone(this.contextState(contextId));
      contexts[contextId] = next;
      if (normalizedAction === "activate") {
        if (!next.active.some(({ id }) => id === skill.id)) {
          if (next.active.length >= MAX_ACTIVE_SKILLS) throw new Error("Active skill limit reached");
          next.active.push(clone(skill));
        }
      } else if (normalizedAction === "hide") {
        if (!next.hidden.includes(skill.id)) next.hidden.push(skill.id);
      } else if (normalizedAction === "show") {
        next.hidden = next.hidden.filter((id) => id !== skill.id);
      } else if (normalizedAction === "remove") {
        if (skill.origin !== "Imported in browser") throw new Error("Bundled WebAssembly skills cannot be removed");
        imported = this.imported.filter(({ id }) => id !== skill.id);
        for (const contextState of Object.values(contexts)) {
          contextState.hidden = contextState.hidden.filter((id) => id !== skill.id);
        }
      } else {
        throw new Error("Unknown skills action");
      }
      await this.commit({ imported, contexts });
      return this.state(contextId, true);
    } catch (error) {
      return { ok: false, error: String(error?.message || error).slice(0, 500) };
    }
  }

  exportContext(contextId) {
    if (!validContextId(contextId)) throw new Error("Skills context ID is invalid");
    return { version: SKILLS_STATE_VERSION, ...clone(this.contextState(contextId)) };
  }

  validateContext(value) {
    if (!exactKeys(value, ["version", "active", "hidden"]) || value.version !== SKILLS_STATE_VERSION) {
      throw new Error("Imported Skills context is invalid");
    }
    const state = validateBuiltinSnapshots(
      normalizeContextState({ active: value.active, hidden: value.hidden }),
      this.baseCatalog,
    );
    return { version: SKILLS_STATE_VERSION, ...state };
  }

  async importContext(contextId, value) {
    if (!validContextId(contextId)) {
      throw new Error("Imported Skills context is invalid");
    }
    const { version: _version, ...state } = this.validateContext(value);
    await this.commit({ contexts: { ...this.contexts, [contextId]: state } });
  }

  pluginManifest() {
    return {
      name: "_skills",
      display_name: "Skills",
      title: "Skills",
      has_config_screen: true,
      always_enabled: true,
      per_project_config: false,
      per_agent_config: false,
      settings_sections: ["agent"],
    };
  }

  handlePluginAction(input = {}) {
    const action = String(input.action || "");
    if (action === "list_configs") return { ok: true, data: [] };
    if (action === "get_config" || action === "get_default_config") {
      return {
        ok: true,
        data: { hidden_skills: [] },
        loaded_path: "",
        loaded_project_name: "",
        loaded_agent_profile: "",
      };
    }
    if (action === "get_toggle_status") return { ok: true, status: "enabled" };
    return { ok: false, error: "Unsupported browser Skills plugin action." };
  }
}

export {
  BrowserSkillsRuntime,
  IndexedDbSkillsStorage,
  MAX_ACTIVE_SKILLS,
  MAX_IMPORTED_SKILLS,
  MAX_IMPORTED_SKILL_BYTES,
  MAX_SKILL_DOCUMENT_CHARS,
  MAX_SKILLS_STATE_BYTES,
  SKILLS_STATE_VERSION,
  normalizeEnvelope,
};
