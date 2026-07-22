import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("the shared modal shell owns dialog semantics and keyboard focus", async () => {
  const source = await readFile(new URL("../webui/js/modals.js", import.meta.url), "utf8");

  assert.match(source, /role="dialog" aria-modal="true" aria-labelledby=/);
  assert.match(source, /aria-label="Close dialog"/);
  assert.match(source, /e\.key === "Tab"/);
  assert.match(source, /previouslyFocused/);
  assert.match(source, /toggleAttribute\("inert", !isTop\)/);
  assert.match(source, /function updateBackgroundAccessibility\(active\)/);
  assert.match(source, /element\.setAttribute\("inert", ""\)/);
  assert.match(source, /element\.setAttribute\("aria-hidden", "true"\)/);
  assert.match(source, /function canRestoreFocus\(element\)/);
  assert.match(source, /function watchModalFooter\(modal\)/);
  assert.match(source, /new MutationObserver/);
  assert.match(source, /modal\.footerObserver\?\.disconnect\(\)/);
});

test("Skills exposes contextual controls, touch targets, and opener focus restoration", async () => {
  const [config, configStore, injector, settings] = await Promise.all([
    read("../plugins/_skills/webui/config.html"),
    read("../plugins/_skills/webui/config-store.js"),
    read("../plugins/_skills/extensions/webui/initFw_end/skills-menu-injector.js"),
    read("../webui/components/plugins/plugin-settings.html"),
  ]);

  assert.match(config, /aria-label="Search skills"/);
  assert.match(config, /:aria-label="isSelected\(skill\) \? 'Loaded skill '/);
  assert.match(config, /:aria-label="'Open skill ' \+ \(skill\.name/);
  assert.match(config, /aria-hidden="true" x-text="visibilityButtonIcon\(skill\)"/);
  assert.match(config, /\.skills-checkbox \{[\s\S]*width: 2\.75rem;[\s\S]*min-width: 44px;[\s\S]*min-height: 44px;/);
  assert.match(configStore, /`Show \$\{name\} in this chat`/);
  assert.match(injector, /const returnFocus = document\.querySelector\("\.chat-more-trigger"\)/);
  assert.match(injector, /finally \{[\s\S]*requestAnimationFrame\(\(\) => returnFocus\.focus\(\)\)/);
  assert.match(settings, /x-effect="\(\(\) => \{[\s\S]*context\.modalTitle[\s\S]*modal-title/);
});

test("active-turn controls settle with progress and mobile More meets the touch minimum", async () => {
  const [actions, header] = await Promise.all([
    read("../webui/components/chat/input/bottom-actions-bar.html"),
    read("../webui/components/sidebar/top-section/header-icons.html"),
  ]);

  assert.equal((actions.match(/&& \$store\.chatInput\.progressActive/g) || []).length, 2);
  assert.match(header, /@media \(max-width: 768px\) \{[\s\S]*#header-more \{[\s\S]*min-width: 44px;[\s\S]*min-height: 44px;/);
});

test("WASM restart is hidden when the advertised capability is unavailable", async () => {
  const source = await read("../webui/components/sidebar/top-section/header-icons.html");
  assert.match(
    source,
    /runtimeInfo\?\.capabilities\?\.restart !== false/,
  );
});

test("WASM runtime settings resolves the Skills module from the page origin", async () => {
  const source = await read("./components/runtime-settings.html");
  assert.match(
    source,
    /new URL\([\s\S]*"\/components\/plugins\/plugin-settings-store\.js",[\s\S]*globalThis\.location\.href/,
  );
  assert.match(source, /await import\(pluginSettingsUrl\.href\)/);
  assert.doesNotMatch(
    source,
    /await import\("\/components\/plugins\/plugin-settings-store\.js"\)/,
  );
});

test("model search reports state and owns a comfortable accessible popup control", async () => {
  const source = await read("../plugins/_model_config/webui/model-field.html");
  assert.match(source, /:aria-controls="modelType \+ '-model-search-results'"/);
  assert.match(source, /:aria-expanded="open\.toString\(\)"/);
  assert.match(source, /:aria-busy="searching\.toString\(\)"/);
  assert.match(source, /class="model-search-status" role="status" aria-live="polite"/);
  assert.match(source, /:id="modelType \+ '-model-search-results'"/);
  assert.match(source, /role="listbox"/);
  assert.match(source, /\.model-search-btn \{[\s\S]*width: 2rem;[\s\S]*height: 2rem;[\s\S]*min-width: 24px;[\s\S]*min-height: 24px;/);
});

test("each API-key password field belongs to a single-purpose native form", async () => {
  const [source, modelField] = await Promise.all([
    read("../plugins/_model_config/webui/api-keys.html"),
    read("../plugins/_model_config/webui/model-field.html"),
  ]);
  const formStart = source.indexOf('<form class="field api-key-provider-form"');
  const passwordInput = source.indexOf(':type="showKey ? \'text\' : \'password\'"');
  const formEnd = source.indexOf("</form>", passwordInput);
  assert.ok(formStart >= 0 && passwordInput > formStart && formEnd > passwordInput);
  assert.match(modelField, /<form class="field model-api-key-form" @submit\.prevent>[\s\S]*:type="showKey \? 'text' : 'password'"[\s\S]*<\/form>/);
});

test("mobile composer actions respect touch size and the device safe area", async () => {
  const [input, bar, actions] = await Promise.all([
    read("../webui/components/chat/input/chat-bar-input.html"),
    read("../webui/components/chat/input/chat-bar.html"),
    read("../webui/components/chat/input/bottom-actions.html"),
  ]);
  assert.match(input, /\.chat-more-trigger \{[\s\S]*width: 2\.75rem;[\s\S]*height: 2\.75rem;[\s\S]*min-width: 44px;[\s\S]*min-height: 44px;/);
  assert.match(input, /x-ref="chatMoreTrigger"/);
  assert.match(input, /@keydown\.escape\.window="if \(\$store\.chatInput\.chatMoreMenuOpen\)[\s\S]*\$refs\.chatMoreTrigger\?\.focus\(\)/);
  assert.match(bar, /padding-bottom: max\(var\(--spacing-sm\), env\(safe-area-inset-bottom\)\)/);
  assert.equal(
    (actions.match(/<input[\s\S]*?type="file"[\s\S]*?\shidden(?:\s|>)/g) || []).length,
    2,
  );
  assert.match(actions, /<span>Attach files<\/span>/);
  assert.match(actions, /<span>Attach folder<\/span>/);
});

test("Goal actions meet the minimum target and cancel restores edit focus", async () => {
  const [strip, store] = await Promise.all([
    read("../plugins/_goal/extensions/webui/chat-input-progress-start/goal-strip.html"),
    read("../plugins/_goal/webui/goal-store.js"),
  ]);
  assert.match(strip, /id="goal-strip-edit-button"/);
  assert.match(strip, /\.goal-strip-action \{[\s\S]*min-width: 24px;[\s\S]*min-height: 24px;/);
  assert.match(store, /cancelEdit\(\)[\s\S]*requestAnimationFrame[\s\S]*getElementById\("goal-strip-edit-button"\)\?\.focus/);
});
