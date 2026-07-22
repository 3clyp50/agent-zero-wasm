/** Import allowlisted extension modules independently while retaining registry order. */
export async function importExtensionModules(paths, {
  importer = (path) => import(path),
  report = (path, error) => console.error(`Error loading JS extension: ${path}`, error),
} = {}) {
  const imports = await Promise.all(paths.map(async (path) => {
    try {
      return { path, module: await importer(path) };
    } catch (error) {
      report(path, error);
      return null;
    }
  }));
  return imports.filter(Boolean);
}
