import { CATALOG_PRESETS } from "./catalog.js";

const CURRENT_VERSION = 1;
const DEFAULT_STORAGE_KEY = "agent-zero-wasm:model-presets";
const DEFAULT_NAME = "Default";

const LIMITS = Object.freeze({
  presets: 32,
  scopes: 512,
  bytes: 128 * 1024,
  name: 64,
  scope: 128,
  string: 8192,
  depth: 8,
  keys: 256,
});

const MODEL_KEYS = new Set([
  "provider",
  "name",
  "api_base",
  "ctx_length",
  "ctx_history",
  "ctx_input",
  "vision",
  "max_embeds",
  "rl_requests",
  "rl_input",
  "rl_output",
  "kwargs",
]);

const STRING_MODEL_KEYS = new Set(["provider", "name", "api_base"]);
const INTEGER_MODEL_KEYS = new Set([
  "ctx_length",
  "max_embeds",
  "rl_requests",
  "rl_input",
  "rl_output",
]);
const RATIO_MODEL_KEYS = new Set(["ctx_history", "ctx_input"]);
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const SECRET_KEYS = new Set([
  "apikey",
  "apitoken",
  "secret",
  "clientsecret",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "password",
  "passwd",
  "credential",
  "credentials",
  "authorization",
  "authentication",
  "auth",
]);

function plainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizedKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function secretKey(key) {
  const normalized = normalizedKey(key);
  return (
    SECRET_KEYS.has(normalized)
    || normalized.endsWith("apikey")
    || normalized.endsWith("secret")
    || normalized.endsWith("token")
    || normalized.endsWith("password")
  );
}

function assertNoSecretFields(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) throw new TypeError("Preset data must not contain cycles");
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (secretKey(key)) throw new TypeError("Credential fields are forbidden in presets");
    assertNoSecretFields(child, seen);
  }
  seen.delete(value);
}

export function redactSecrets(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) throw new TypeError("Preset data must not contain cycles");
  seen.add(value);
  let result;
  if (Array.isArray(value)) {
    result = value.map((item) => redactSecrets(item, seen));
  } else {
    result = {};
    for (const [key, child] of Object.entries(value)) {
      if (!secretKey(key)) result[key] = redactSecrets(child, seen);
    }
  }
  seen.delete(value);
  return result;
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (plainObject(value)) {
    const result = {};
    for (const [key, child] of Object.entries(value)) result[key] = clone(child);
    return result;
  }
  return value;
}

export const SOURCE_FALLBACK_PRESETS = CATALOG_PRESETS;

function validateJson(value, depth = 0, budget = { keys: 0 }, seen = new WeakSet()) {
  if (depth > LIMITS.depth) throw new TypeError("Preset data is nested too deeply");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Preset numbers must be finite");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > LIMITS.string) throw new TypeError("Preset string is too long");
    return value;
  }
  if (typeof value !== "object") throw new TypeError("Preset values must be JSON-compatible");
  if (seen.has(value)) throw new TypeError("Preset data must not contain cycles");
  seen.add(value);

  let result;
  if (Array.isArray(value)) {
    if (value.length > LIMITS.keys) throw new TypeError("Preset array is too large");
    result = value.map((item) => validateJson(item, depth + 1, budget, seen));
  } else {
    if (!plainObject(value)) throw new TypeError("Preset objects must be plain objects");
    result = {};
    for (const [key, child] of Object.entries(value)) {
      budget.keys += 1;
      if (budget.keys > LIMITS.keys) throw new TypeError("Preset contains too many fields");
      if (FORBIDDEN_OBJECT_KEYS.has(key)) throw new TypeError("Unsafe preset field name");
      if (secretKey(key)) throw new TypeError("Credential fields are forbidden in presets");
      result[key] = validateJson(child, depth + 1, budget, seen);
    }
  }
  seen.delete(value);
  return result;
}

function validateApiBase(value) {
  if (!value) return;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_error) {
    throw new TypeError("api_base must be empty or an absolute URL");
  }
  if (!["http:", "https:", "mock:"].includes(parsed.protocol)) {
    throw new TypeError("api_base protocol is not allowed");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new TypeError("api_base must not contain credentials or fragments");
  }
  for (const key of parsed.searchParams.keys()) {
    if (secretKey(key)) throw new TypeError("api_base must not contain credential parameters");
  }
}

function normalizeModel(value) {
  if (!plainObject(value)) throw new TypeError("Model slot must be a plain object");
  assertNoSecretFields(value);
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!MODEL_KEYS.has(key)) throw new TypeError(`Unsupported model field: ${key}`);
    if (STRING_MODEL_KEYS.has(key)) {
      if (typeof raw !== "string" || raw.length > 2048) {
        throw new TypeError(`${key} must be a bounded string`);
      }
      result[key] = raw.trim();
      if (key === "api_base") validateApiBase(result[key]);
    } else if (INTEGER_MODEL_KEYS.has(key)) {
      if (!Number.isSafeInteger(raw) || raw < 0 || raw > 1_000_000_000) {
        throw new TypeError(`${key} must be a non-negative bounded integer`);
      }
      result[key] = raw;
    } else if (RATIO_MODEL_KEYS.has(key)) {
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
        throw new TypeError(`${key} must be between 0 and 1`);
      }
      result[key] = raw;
    } else if (key === "vision") {
      if (typeof raw !== "boolean") throw new TypeError("vision must be boolean");
      result[key] = raw;
    } else if (key === "kwargs") {
      if (!plainObject(raw)) throw new TypeError("kwargs must be a plain object");
      result.kwargs = validateJson(raw);
    }
  }
  return result;
}

function normalizeName(value) {
  if (typeof value !== "string") throw new TypeError("Preset name must be a string");
  const name = value.trim();
  if (!name || name.length > LIMITS.name || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new TypeError("Preset name is empty, too long, or contains control characters");
  }
  return name;
}

function normalizePreset(value, requireComplete = false) {
  if (!plainObject(value)) throw new TypeError("Preset must be a plain object");
  assertNoSecretFields(value);
  for (const key of Object.keys(value)) {
    if (!["name", "chat", "utility", "embedding"].includes(key)) {
      throw new TypeError(`Unsupported preset field: ${key}`);
    }
  }
  const result = { name: normalizeName(value.name) };
  for (const slot of ["chat", "utility", "embedding"]) {
    if (value[slot] !== undefined) result[slot] = normalizeModel(value[slot]);
    else if (requireComplete) throw new TypeError(`Default preset requires ${slot}`);
  }
  return result;
}

function canonicalName(presets, requested) {
  if (typeof requested !== "string") return null;
  const needle = requested.trim().toLocaleLowerCase("en-US");
  return presets.find((preset) => preset.name.toLocaleLowerCase("en-US") === needle)?.name || null;
}

function stateBytes(state) {
  const json = JSON.stringify(state);
  if (new TextEncoder().encode(json).byteLength > LIMITS.bytes) {
    throw new TypeError("Preset collection is too large");
  }
  return json;
}

function fallbackState(sourcePresets) {
  return {
    version: CURRENT_VERSION,
    presets: sourcePresets.map(clone),
    selection: canonicalName(sourcePresets, "WebAssembly Offline") || DEFAULT_NAME,
    overrides: {},
  };
}

function normalizeSource(source) {
  if (!Array.isArray(source) || source.length < 1 || source.length > LIMITS.presets) {
    throw new TypeError("Fallback presets must be a bounded array");
  }
  const presets = source.map((preset, index) => normalizePreset(preset, index === 0));
  if (presets[0].name !== DEFAULT_NAME) throw new TypeError("Default must be the first fallback preset");
  const names = new Set();
  for (const preset of presets) {
    const key = preset.name.toLocaleLowerCase("en-US");
    if (names.has(key)) throw new TypeError("Fallback preset names must be unique");
    names.add(key);
  }
  return presets;
}

function normalizeOverrides(value, presets) {
  if (!plainObject(value)) return {};
  const result = {};
  const entries = Object.entries(value);
  if (entries.length > LIMITS.scopes) throw new TypeError("Too many preset scope overrides");
  for (const [rawScope, rawName] of entries) {
    const scope = String(rawScope).trim();
    if (!scope || scope.length > LIMITS.scope || FORBIDDEN_OBJECT_KEYS.has(scope)) continue;
    const name = canonicalName(presets, rawName);
    result[scope] = name || DEFAULT_NAME;
  }
  return result;
}

function migrateParsed(parsed, sourcePresets) {
  if (Array.isArray(parsed)) parsed = { presets: parsed };
  if (!plainObject(parsed)) throw new TypeError("Preset envelope must be an object");
  if (parsed.version !== undefined && parsed.version !== 0 && parsed.version !== CURRENT_VERSION) {
    throw new TypeError("Unsupported preset envelope version");
  }
  const redacted = redactSecrets(parsed);
  if (!Array.isArray(redacted.presets) || redacted.presets.length > LIMITS.presets) {
    throw new TypeError("Preset collection is malformed");
  }

  const presets = [];
  const names = new Set();
  for (const candidate of redacted.presets) {
    try {
      const preset = normalizePreset(candidate, false);
      const key = preset.name.toLocaleLowerCase("en-US");
      if (names.has(key)) continue;
      names.add(key);
      presets.push(preset);
    } catch (_error) {
      // A malformed non-secret legacy row cannot poison the remaining collection.
    }
  }
  const defaultIndex = presets.findIndex(
    (preset) => preset.name.toLocaleLowerCase("en-US") === DEFAULT_NAME.toLocaleLowerCase("en-US"),
  );
  if (defaultIndex === -1) presets.unshift(clone(sourcePresets[0]));
  else {
    const [defaultPreset] = presets.splice(defaultIndex, 1);
    try {
      presets.unshift(normalizePreset({ ...defaultPreset, name: DEFAULT_NAME }, true));
    } catch (_error) {
      presets.unshift(clone(sourcePresets[0]));
    }
  }
  if (presets.length === 1 && redacted.presets.length === 0) {
    return fallbackState(sourcePresets);
  }

  const storedSelection = redacted.selection ?? redacted.selected;
  const requestedSelection = storedSelection
    ?? canonicalName(presets, "WebAssembly Offline")
    ?? DEFAULT_NAME;
  const selection = canonicalName(presets, requestedSelection)
    || (storedSelection === undefined ? canonicalName(presets, "WebAssembly Offline") : null)
    || DEFAULT_NAME;
  const overrides = normalizeOverrides(redacted.overrides ?? redacted.scopes, presets);
  const state = { version: CURRENT_VERSION, presets, selection, overrides };
  stateBytes(state);
  return state;
}

export class PresetStore {
  constructor({ storage = null, key = DEFAULT_STORAGE_KEY, sourcePresets = SOURCE_FALLBACK_PRESETS } = {}) {
    this.storage = storage;
    this.key = String(key || DEFAULT_STORAGE_KEY);
    this.sourcePresets = normalizeSource(sourcePresets);
    this.lastError = "";
    this.persistent = Boolean(storage);
    this._state = this._load();
  }

  _load() {
    if (!this.storage) return fallbackState(this.sourcePresets);
    let raw;
    try {
      raw = this.storage.getItem(this.key);
    } catch (_error) {
      this.lastError = "storage_read";
      this.persistent = false;
      return fallbackState(this.sourcePresets);
    }
    if (!raw) {
      const state = fallbackState(this.sourcePresets);
      this._persist(state);
      return state;
    }
    if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > LIMITS.bytes) {
      const state = fallbackState(this.sourcePresets);
      this.lastError = "storage_invalid";
      const recovered = this._persist(state);
      if (recovered) this.lastError = "storage_invalid";
      return state;
    }
    try {
      const state = migrateParsed(JSON.parse(raw), this.sourcePresets);
      this._persist(state);
      return state;
    } catch (_error) {
      const state = fallbackState(this.sourcePresets);
      this.lastError = "storage_invalid";
      const recovered = this._persist(state);
      if (recovered) this.lastError = "storage_invalid";
      return state;
    }
  }

  _persist(state = this._state) {
    if (!this.storage) return false;
    try {
      this.storage.setItem(this.key, stateBytes(state));
      this.persistent = true;
      if (this.lastError.startsWith("storage_")) this.lastError = "";
      return true;
    } catch (_error) {
      this.lastError = "storage_write";
      this.persistent = false;
      return false;
    }
  }

  _commit(next) {
    stateBytes(next);
    this._state = next;
    this._persist();
  }

  list() {
    return this._state.presets.map(clone);
  }

  exportEnvelope() {
    return clone(this._state);
  }

  restoreEnvelope(value) {
    assertNoSecretFields(value);
    const next = migrateParsed(clone(value), this.sourcePresets);
    this._commit(next);
    return this.exportEnvelope();
  }

  get(name) {
    const canonical = canonicalName(this._state.presets, name);
    const preset = this._state.presets.find((item) => item.name === canonical);
    return preset ? clone(preset) : null;
  }

  add(value) {
    if (this._state.presets.length >= LIMITS.presets) throw new RangeError("Preset limit reached");
    const preset = normalizePreset(value);
    if (canonicalName(this._state.presets, preset.name)) {
      throw new TypeError("Preset names must be unique, ignoring case");
    }
    const next = clone(this._state);
    next.presets.push(preset);
    this._commit(next);
    return clone(preset);
  }

  update(name, changes) {
    const canonical = canonicalName(this._state.presets, name);
    if (!canonical) throw new RangeError("Preset does not exist");
    if (!plainObject(changes)) throw new TypeError("Preset update must be an object");
    assertNoSecretFields(changes);
    if (changes.name !== undefined && normalizeName(changes.name) !== canonical) {
      throw new TypeError("Use rename() to change a preset name");
    }
    const current = this.get(canonical);
    const candidate = { ...current, ...clone(changes), name: canonical };
    const normalized = normalizePreset(candidate, canonical === DEFAULT_NAME);
    const next = clone(this._state);
    const index = next.presets.findIndex((preset) => preset.name === canonical);
    next.presets[index] = normalized;
    this._commit(next);
    return clone(normalized);
  }

  rename(name, requestedName) {
    const canonical = canonicalName(this._state.presets, name);
    if (!canonical) throw new RangeError("Preset does not exist");
    if (canonical === DEFAULT_NAME) throw new TypeError("Default cannot be renamed");
    const nextName = normalizeName(requestedName);
    const collision = canonicalName(this._state.presets, nextName);
    if (collision && collision !== canonical) {
      throw new TypeError("Preset names must be unique, ignoring case");
    }
    const next = clone(this._state);
    next.presets.find((preset) => preset.name === canonical).name = nextName;
    if (next.selection === canonical) next.selection = nextName;
    for (const scope of Object.keys(next.overrides)) {
      if (next.overrides[scope] === canonical) next.overrides[scope] = nextName;
    }
    this._commit(next);
    return nextName;
  }

  delete(name) {
    const canonical = canonicalName(this._state.presets, name);
    if (!canonical) return false;
    if (canonical === DEFAULT_NAME) throw new TypeError("Default cannot be deleted");
    const next = clone(this._state);
    next.presets = next.presets.filter((preset) => preset.name !== canonical);
    if (next.selection === canonical) next.selection = DEFAULT_NAME;
    for (const scope of Object.keys(next.overrides)) {
      if (next.overrides[scope] === canonical) next.overrides[scope] = DEFAULT_NAME;
    }
    this._commit(next);
    return true;
  }

  reset() {
    const next = fallbackState(this.sourcePresets);
    this._commit(next);
    return this.list();
  }

  select(name, scope = "global") {
    const canonical = canonicalName(this._state.presets, name);
    if (!canonical) throw new RangeError("Preset does not exist");
    const normalizedScope = String(scope || "global").trim();
    if (!normalizedScope || normalizedScope.length > LIMITS.scope || FORBIDDEN_OBJECT_KEYS.has(normalizedScope)) {
      throw new TypeError("Invalid preset scope");
    }
    const next = clone(this._state);
    if (normalizedScope === "global") next.selection = canonical;
    else {
      if (!(normalizedScope in next.overrides) && Object.keys(next.overrides).length >= LIMITS.scopes) {
        throw new RangeError("Preset scope limit reached");
      }
      next.overrides[normalizedScope] = canonical;
    }
    this._commit(next);
    return canonical;
  }

  clearSelection(scope) {
    const normalizedScope = String(scope || "").trim();
    if (!normalizedScope || normalizedScope === "global") return false;
    if (!(normalizedScope in this._state.overrides)) return false;
    const next = clone(this._state);
    delete next.overrides[normalizedScope];
    this._commit(next);
    return true;
  }

  selected(scope = "global") {
    const normalizedScope = String(scope || "global").trim();
    const requested = normalizedScope === "global"
      ? this._state.selection
      : this._state.overrides[normalizedScope] ?? this._state.selection;
    return canonicalName(this._state.presets, requested) || DEFAULT_NAME;
  }

  resolve(name = DEFAULT_NAME) {
    const canonical = canonicalName(this._state.presets, name) || DEFAULT_NAME;
    const defaultPreset = this._state.presets[0];
    const selected = this._state.presets.find((preset) => preset.name === canonical) || defaultPreset;
    const result = { name: selected.name };
    for (const slot of ["chat", "utility", "embedding"]) {
      const baseline = clone(defaultPreset[slot] || {});
      if (selected === defaultPreset || selected[slot] === undefined) {
        result[slot] = baseline;
        continue;
      }
      const override = selected[slot];
      result[slot] = {
        ...baseline,
        ...clone(override),
        kwargs: Object.prototype.hasOwnProperty.call(override, "kwargs")
          ? clone(override.kwargs)
          : {},
      };
    }
    return result;
  }

  resolveSelection(scope = "global") {
    return this.resolve(this.selected(scope));
  }
}

export function createPresetStore(options = {}) {
  return new PresetStore(options);
}

export const PRESET_SCHEMA_VERSION = CURRENT_VERSION;
export const PRESET_LIMITS = LIMITS;
export const PRESET_STORAGE_KEY = DEFAULT_STORAGE_KEY;
export { CATALOG_PRESETS };
