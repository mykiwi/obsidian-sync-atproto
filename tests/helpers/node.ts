/**
 * Get a module of Node, whose types are not a part of the project.
 *
 * @template T What the test uses of the module.
 *
 * @param name The name of the module, with its `node:` prefix.
 * @returns What the module exports.
 */
export function nodeModule<T>(name: string): T {
  const { process } = globalThis as unknown as {
    process: { getBuiltinModule(name: string): unknown };
  };
  return process.getBuiltinModule(name) as T;
}
