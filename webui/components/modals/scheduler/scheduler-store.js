import { createStore } from "/js/AlpineStore.js";
import {
  TASK_BROWSER_LIMITATION,
  TASK_ENDPOINT,
  tasksApi,
} from "/wasm/ports/tasks/runtime.js";

const defaultSchedule = () => ({
  minute: "*",
  hour: "*",
  day: "*",
  month: "*",
  weekday: "*",
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
});

const emptyPlan = () => ({ todo: [], in_progress: "", done: [] });

const emptyTask = () => ({
  uuid: "",
  name: "",
  type: "scheduled",
  state: "idle",
  prompt: "",
  schedule: defaultSchedule(),
  plan: emptyPlan(),
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function publicDraft(task) {
  return {
    uuid: task.uuid || "",
    name: task.name || "",
    type: task.type || "scheduled",
    state: task.state === "disabled" ? "disabled" : "idle",
    prompt: task.prompt || "",
    schedule: task.schedule ? { ...task.schedule } : defaultSchedule(),
    plan: task.plan ? {
      todo: [...task.plan.todo],
      in_progress: task.plan.in_progress || "",
      done: [...task.plan.done],
    } : emptyPlan(),
  };
}

function errorMessage(result, fallback) {
  return result?.body?.error || result?.error || fallback;
}

const model = {
  browserLocal: true,
  limitation: TASK_BROWSER_LIMITATION,
  tasks: [],
  loading: false,
  statusMessage: "",
  statusTone: "info",
  isCreating: false,
  isEditing: false,
  editingTask: emptyTask(),
  selectedTaskForDetail: null,
  plannedTimeDraft: "",
  visibilityHandler: null,
  tasksChangedHandler: null,
  pollingInterval: null,

  get hasNoTasks() {
    return this.tasks.length === 0;
  },

  get filteredTasks() {
    return this.tasks;
  },

  get paginatedTasks() {
    return this.tasks;
  },

  get totalPages() {
    return 1;
  },

  init() {
    if (!this.visibilityHandler) {
      this.visibilityHandler = () => {
        if (document.visibilityState === "visible") void this.reconcile("Page returned; overdue tasks checked.");
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);
    }
    if (!this.tasksChangedHandler) {
      this.tasksChangedHandler = () => void this.refresh(false);
      window.addEventListener("tasks:changed", this.tasksChangedHandler, { passive: true });
    }
    void this.refresh(false);
  },

  onTabActivated() {
    this.startPolling();
    void this.refresh(false);
  },

  onModalClosed() {
    this.stopPolling();
    this.cancelEdit();
  },

  startPolling() {
    if (this.pollingInterval) return;
    this.pollingInterval = window.setInterval(() => void this.refresh(false), 3000);
  },

  stopPolling() {
    if (this.pollingInterval) window.clearInterval(this.pollingInterval);
    this.pollingInterval = null;
  },

  async api(input) {
    return tasksApi.dispatch(TASK_ENDPOINT, input);
  },

  async refresh(showBusy = true) {
    if (showBusy) this.loading = true;
    try {
      const result = await this.api({ action: "list" });
      if (result.status !== 200) throw new Error(errorMessage(result, "Failed to list tasks."));
      this.tasks = result.body.tasks;
      if (this.selectedTaskForDetail) {
        this.selectedTaskForDetail = this.tasks.find(
          (task) => task.uuid === this.selectedTaskForDetail.uuid,
        ) || null;
      }
      globalThis.dispatchEvent(new CustomEvent("browser-tasks-updated", {
        detail: { tasks: clone(this.tasks) },
      }));
    } catch (error) {
      this.setStatus(error.message || "Failed to list tasks.", "error");
    } finally {
      this.loading = false;
    }
  },

  async fetchTasks() {
    return this.refresh(false);
  },

  async reconcile(message = "") {
    try {
      const result = await this.api({ action: "reconcile" });
      if (result.status !== 200) throw new Error(errorMessage(result, "Failed to reconcile tasks."));
      const repaired = result.body.repaired?.length || 0;
      if (message || repaired) {
        this.setStatus(repaired ? `${repaired} interrupted task repaired. ${this.limitation}` : message, repaired ? "warning" : "info");
      }
      await this.refresh(false);
    } catch (error) {
      this.setStatus(error.message || "Failed to reconcile tasks.", "error");
    }
  },

  startCreateTask() {
    this.isCreating = true;
    this.isEditing = false;
    this.editingTask = emptyTask();
    this.plannedTimeDraft = "";
    this.focusTaskName();
  },

  startEditTask(uuid) {
    const task = this.tasks.find((item) => item.uuid === uuid);
    if (!task) return this.setStatus("Task not found.", "error");
    if (task.state === "running") return this.setStatus("Running tasks cannot be edited.", "warning");
    this.isCreating = false;
    this.isEditing = true;
    this.editingTask = publicDraft(task);
    this.plannedTimeDraft = "";
    this.focusTaskName();
  },

  focusTaskName() {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => document.getElementById("scheduler-task-name")?.focus());
    });
  },

  cancelEdit() {
    this.isCreating = false;
    this.isEditing = false;
    this.editingTask = emptyTask();
    this.plannedTimeDraft = "";
  },

  addPlannedTime() {
    if (!this.plannedTimeDraft) return;
    const milliseconds = Date.parse(this.plannedTimeDraft);
    if (!Number.isFinite(milliseconds)) return this.setStatus("Choose a valid planned time.", "error");
    this.editingTask.plan.todo = [
      ...new Set([...this.editingTask.plan.todo, new Date(milliseconds).toISOString()]),
    ].sort();
    this.plannedTimeDraft = "";
  },

  removePlannedTime(time) {
    this.editingTask.plan.todo = this.editingTask.plan.todo.filter((value) => value !== time);
  },

  async saveTask() {
    const task = this.editingTask;
    if (!task.name.trim() || !task.prompt.trim()) {
      return this.setStatus("Task name and message are required.", "error");
    }
    const payload = {
      name: task.name,
      type: task.type,
      state: task.state,
      prompt: task.prompt,
      ...(task.type === "scheduled" ? { schedule: task.schedule } : { plan: task.plan }),
    };
    const request = this.isCreating
      ? { action: "create", task: payload }
      : { action: "update", task_id: task.uuid, patch: {
        name: payload.name,
        prompt: payload.prompt,
        state: payload.state,
        ...(task.type === "scheduled" ? { schedule: payload.schedule } : { plan: payload.plan }),
      } };
    this.loading = true;
    try {
      const result = await this.api(request);
      if (result.status !== 200) throw new Error(errorMessage(result, "Failed to save task."));
      this.setStatus(this.isCreating ? "Task created in this browser." : "Task updated.", "success");
      this.cancelEdit();
      await this.refresh(false);
    } catch (error) {
      this.setStatus(error.message || "Failed to save task.", "error");
    } finally {
      this.loading = false;
    }
  },

  async toggleTask(task) {
    const action = task.state === "disabled" ? "enable" : "disable";
    const result = await this.api({ action, task_id: task.uuid });
    if (result.status !== 200) return this.setStatus(errorMessage(result, `Failed to ${action} task.`), "error");
    this.setStatus(action === "enable" ? "Task enabled." : "Task disabled.", "success");
    await this.refresh(false);
  },

  async runTask(uuid) {
    const result = await this.api({ action: "run", task_id: uuid });
    if (result.status !== 200) {
      const message = errorMessage(result, "Task runner unavailable.");
      this.setStatus(message.includes(this.limitation) ? message : `${message} ${this.limitation}`, "warning");
      return;
    }
    if (result.body.execution?.ok !== true) {
      this.setStatus(result.body.execution?.error || "Task runner failed in this browser page.", "warning");
      await this.refresh(false);
      return;
    }
    this.setStatus("Task run completed while this page was available.", "success");
    await this.refresh(false);
  },

  async deleteTask(uuid) {
    const result = await this.api({ action: "delete", task_id: uuid });
    if (result.status !== 200) return this.setStatus(errorMessage(result, "Failed to delete task."), "error");
    if (this.selectedTaskForDetail?.uuid === uuid) this.selectedTaskForDetail = null;
    this.setStatus("Task deleted.", "success");
    await this.refresh(false);
  },

  deleteTaskFromSidebar(uuid) {
    return this.deleteTask(uuid);
  },

  resetTaskState(uuid) {
    return this.api({ action: "update", task_id: uuid, patch: { state: "idle" } })
      .then(() => this.refresh(false));
  },

  showTaskDetail(uuid) {
    const task = this.tasks.find((item) => item.uuid === uuid);
    if (!task) return this.setStatus("Task not found.", "error");
    this.selectedTaskForDetail = clone(task);
    globalThis.openModal?.("modals/scheduler/scheduler-task-detail.html");
  },

  closeTaskDetail() {
    this.selectedTaskForDetail = null;
    globalThis.closeModal?.();
  },

  editFromDetail() {
    const uuid = this.selectedTaskForDetail?.uuid;
    this.closeTaskDetail();
    if (uuid) this.startEditTask(uuid);
  },

  deleteFromDetail() {
    const uuid = this.selectedTaskForDetail?.uuid;
    if (uuid) return this.deleteTask(uuid).then(() => this.closeTaskDetail());
  },

  syncTasksFromSidebar() {},

  setStatus(message, tone = "info") {
    this.statusMessage = message;
    this.statusTone = tone;
  },

  isOverdue(task) {
    return Boolean(task.next_run && task.state !== "disabled" && Date.parse(task.next_run) <= Date.now());
  },

  formatDate(value) {
    if (!value) return "Never";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Invalid date" : date.toLocaleString();
  },

  formatSchedule(task) {
    if (task.type === "planned") return `${task.plan?.todo?.length || 0} planned time(s)`;
    const schedule = task.schedule;
    return schedule ? `${schedule.minute} ${schedule.hour} ${schedule.day} ${schedule.month} ${schedule.weekday} · ${schedule.timezone}` : "None";
  },

  getStateBadgeClass(state) {
    return `scheduler-status-${state || "idle"}`;
  },

  formatTaskType(type) {
    return type === "planned" ? "Planned" : "Scheduled";
  },

  formatTaskProject() {
    return "Browser local";
  },

  extractTaskProject() {
    return null;
  },
};

export const store = createStore("schedulerStore", model);
