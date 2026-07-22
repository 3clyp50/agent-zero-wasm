import { createStore } from "/js/AlpineStore.js";
import { store as schedulerStore } from "/components/modals/scheduler/scheduler-store.js";

function sidebarTask(task) {
  return {
    ...task,
    id: task.uuid,
    task_name: task.name,
    running: task.state === "running",
  };
}

const model = {
  tasks: [],
  selected: "",
  updateHandler: null,

  init() {
    if (!this.updateHandler) {
      this.updateHandler = (event) => this.applyTasks(event.detail?.tasks || []);
      globalThis.addEventListener("browser-tasks-updated", this.updateHandler);
    }
    void schedulerStore.refresh(false);
  },

  applyTasks(tasksList) {
    const source = Array.isArray(tasksList) ? tasksList : [];
    this.tasks = source
      .filter((task) => task?.uuid || task?.id)
      .map((task) => sidebarTask({ ...task, uuid: task.uuid || task.id }))
      .sort((left, right) => (left.next_run || "9999").localeCompare(right.next_run || "9999") || left.uuid.localeCompare(right.uuid));
    if (this.selected && !this.contains(this.selected)) this.setSelected("");
  },

  setSelected(taskId) {
    this.selected = taskId || "";
    try { localStorage.setItem("lastSelectedTask", this.selected); } catch (_error) {}
  },

  contains(taskId) {
    return this.tasks.some((task) => task.uuid === taskId);
  },

  firstId() {
    return this.tasks[0]?.uuid || "";
  },

  selectTask(taskId) {
    this.setSelected(taskId);
    schedulerStore.showTaskDetail(taskId);
  },

  openDetail(taskId) {
    schedulerStore.showTaskDetail(taskId);
  },

  reset(taskId) {
    return schedulerStore.resetTaskState(taskId);
  },

  deleteTask(taskId) {
    return schedulerStore.deleteTaskFromSidebar(taskId);
  },
};

export const store = createStore("tasks", model);
