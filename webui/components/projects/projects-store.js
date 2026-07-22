import { createStore } from "/js/AlpineStore.js";
import * as modals from "/js/modals.js";
import { store as chatsStore } from "/components/sidebar/chats/chats-store.js";
import {
  PROJECTS_CAPABILITY_REASONS,
  canonicalProjectSlug,
  projectsApi,
} from "/wasm/ports/projects/runtime.js";

const listModal = "projects/project-list.html";
const createModal = "projects/project-create.html";
const editModal = "projects/project-edit.html";

const publicProjectFields = [
  "name",
  "title",
  "description",
  "instructions",
  "color",
  "include_agents_md",
  "selected_preset",
];

const capabilityCards = Object.freeze([
  {
    icon: "cloud_off",
    title: "Repository clone and access token",
    detail: `${PROJECTS_CAPABILITY_REASONS.cloneRepository} ${PROJECTS_CAPABILITY_REASONS.networkToken}`,
  },
  {
    icon: "folder_off",
    title: "Host paths, project files, and subprocesses",
    detail: `${PROJECTS_CAPABILITY_REASONS.hostFilesystem} ${PROJECTS_CAPABILITY_REASONS.subprocess}`,
  },
  {
    icon: "hub",
    title: "Project MCP servers",
    detail: PROJECTS_CAPABILITY_REASONS.mcpServers,
  },
  {
    icon: "key_off",
    title: "Project secrets",
    detail: PROJECTS_CAPABILITY_REASONS.secrets,
  },
]);

function currentContextId() {
  const selected = String(chatsStore.getSelectedChatId?.() || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(selected)
    ? selected
    : "";
}

function projectPayload(project) {
  return Object.fromEntries(publicProjectFields.map((field) => [field, project[field]]));
}

function toast(message, type = "success") {
  globalThis.justToast?.(message, type, 2200, "projects-wasm");
}

const model = {
  projectList: [],
  selectedProject: null,
  activeProject: null,
  contextAvailable: false,
  formError: "",
  loading: false,
  presetOptions: ["Default"],
  capabilityCards,
  colors: [
    "#7b2cbf", "#8338ec", "#9b5de5", "#3a86ff", "#0077b6",
    "#4cc9f0", "#00f5d4", "#06d6a0", "#2a9d8f", "#9ef01a",
    "#e9c46a", "#fee440", "#ff9f43", "#fb5607", "#f95738",
    "#e76f51", "#ff6b6b", "#f15bb5", "#ff006e", "#6c757d",
  ],

  init() {
    this.loadProjectsList();
  },

  async loadPresetOptions() {
    try {
      const modelConfig = globalThis.Alpine?.store?.("modelConfig");
      await modelConfig?.ensureLoaded?.();
      const names = (modelConfig?.globalPresets || [])
        .map((preset) => String(preset?.name || "").trim())
        .filter(Boolean);
      this.presetOptions = [...new Set(["Default", ...names])].sort((a, b) => a.localeCompare(b));
    } catch (_error) {
      this.presetOptions = ["Default"];
    }
  },

  async _request(payload) {
    const response = await projectsApi.call("projects", payload);
    if (!response.ok) throw new Error(response.error || "Project request failed");
    return response.data;
  },

  async loadProjectsList() {
    this.loading = true;
    this.formError = "";
    try {
      this.projectList = await this._request({ action: "list" });
      const contextId = currentContextId();
      this.contextAvailable = Boolean(contextId);
      const active = contextId ? await projectsApi.active(contextId) : { ok: true, data: null };
      this.activeProject = active.ok ? active.data : null;
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "Could not load projects";
      this.projectList = [];
      this.activeProject = null;
      this.contextAvailable = false;
    } finally {
      this.loading = false;
    }
  },

  async openProjectsModal() {
    await this.loadProjectsList();
    await modals.openModal(listModal);
  },

  async openCreateModal() {
    this.formError = "";
    await this.loadPresetOptions();
    const sequence = this.projectList.length + 1;
    this.selectedProject = {
      _meta: { creating: true },
      _originalName: "",
      name: `project-${sequence}`,
      title: `Project #${sequence}`,
      description: "",
      instructions: "",
      color: "",
      include_agents_md: false,
      selected_preset: "Default",
    };
    await modals.openModal(createModal);
    this.selectedProject = null;
    this.formError = "";
  },

  async openEditModal(name) {
    this.formError = "";
    await this.loadPresetOptions();
    try {
      const project = await this._request({ action: "load", name });
      this.selectedProject = {
        ...project,
        _meta: { creating: false },
        _originalName: project.name,
      };
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "Could not load project";
      toast(this.formError, "error");
      return;
    }
    await modals.openModal(editModal);
    this.selectedProject = null;
    this.formError = "";
  },

  suggestNameFromTitle() {
    if (!this.selectedProject?._meta?.creating) return;
    try {
      this.selectedProject.name = canonicalProjectSlug(this.selectedProject.title);
    } catch (_error) {
      // Keep the last valid suggestion while the title is incomplete.
    }
  },

  async confirmCreate() {
    this.formError = "";
    try {
      await this._request({ action: "create", project: projectPayload(this.selectedProject) });
      await this.loadProjectsList();
      await modals.closeModal(createModal);
      toast("Project created in this browser");
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "Could not create project";
    }
  },

  async confirmEdit() {
    this.formError = "";
    try {
      await this._request({
        action: "update",
        name: this.selectedProject._originalName,
        project: projectPayload(this.selectedProject),
      });
      await this.loadProjectsList();
      await modals.closeModal(editModal);
      toast("Project saved in this browser");
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "Could not save project";
    }
  },

  async activateProject(name) {
    this.formError = "";
    try {
      const contextId = currentContextId();
      if (!contextId) throw new Error("Start or select a chat to activate a project");
      this.activeProject = await this._request({
        action: "activate",
        context_id: contextId,
        name,
      });
      await this.loadProjectsList();
      toast(`Activated ${this.activeProject?.title || name}`);
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "Could not activate project";
    }
  },

  async deactivateProject() {
    this.formError = "";
    try {
      const contextId = currentContextId();
      if (!contextId) throw new Error("Start or select a chat to deactivate a project");
      await this._request({ action: "deactivate", context_id: contextId });
      this.activeProject = null;
      await this.loadProjectsList();
      toast("Project deactivated");
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "Could not deactivate project";
    }
  },

  async deleteProject(name) {
    this.formError = "";
    try {
      await this._request({ action: "delete", name });
      await this.loadProjectsList();
      toast("Browser-local project deleted");
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "Could not delete project";
    }
  },

  async deleteProjectAndCloseModal() {
    const name = this.selectedProject?._originalName;
    if (!name) return;
    await this.deleteProject(name);
    if (!this.formError) await modals.closeModal(editModal);
  },

  async cancelCreate() {
    this.formError = "";
    await modals.closeModal(createModal);
  },

  async cancelEdit() {
    this.formError = "";
    await modals.closeModal(editModal);
  },

  async editActiveProject() {
    if (this.activeProject?.name) await this.openEditModal(this.activeProject.name);
  },
};

const store = createStore("projects", model);
export { store };
