import { fetchApi } from "/js/api.js";

const objectUrls = new Set();
let cleanupRegistered = false;

function rememberObjectUrl(url) {
  objectUrls.add(url);
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  globalThis.addEventListener("pagehide", () => {
    for (const objectUrl of objectUrls) URL.revokeObjectURL(objectUrl);
    objectUrls.clear();
  });
}

async function resolveResource(element, attribute) {
  const source = element.getAttribute(attribute);
  if (!source || element.dataset.wasmResourceResolved) return;
  const url = new URL(source, globalThis.location.origin);
  if (
    url.pathname !== "/api/image_get" &&
    url.pathname !== "/api/download_work_dir_file"
  ) {
    return;
  }

  element.dataset.wasmResourceResolved = "pending";
  try {
    const response = await fetchApi(`${url.pathname}${url.search}`);
    if (!response.ok) throw new Error(await response.text());
    const objectUrl = URL.createObjectURL(await response.blob());
    rememberObjectUrl(objectUrl);
    element.setAttribute(attribute, objectUrl);
    if (element instanceof HTMLAnchorElement && !element.download) {
      const path = url.searchParams.get("path") || "download";
      element.download = path.split("/").filter(Boolean).pop() || "download";
    }
    element.dataset.wasmResourceResolved = "true";
  } catch (error) {
    element.dataset.wasmResourceResolved = "error";
    console.warn("Could not resolve WebAssembly workspace resource", error);
  }
}

export default async function resolveWasmMessageResources(context = {}) {
  const root = context.history || document.getElementById("chat-history");
  if (!root) return;
  const pending = [];
  for (const image of root.querySelectorAll('img[src*="/api/image_get"]')) {
    pending.push(resolveResource(image, "src"));
  }
  for (const link of root.querySelectorAll('a[href*="/api/download_work_dir_file"]')) {
    pending.push(resolveResource(link, "href"));
  }
  await Promise.allSettled(pending);
}
