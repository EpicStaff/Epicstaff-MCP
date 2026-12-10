/**
 * Python tool connections of a surface (catalog or inline). Since EpicStaff 1.7 (EST-4908) each connection has
 * its own `name` / `description` (what the agent sees; empty = the tool's own) and `settings` (values of the tool's
 * user-input variables), and the backend syncs the list by connection `id`: an item without an id creates a new
 * connection and every connection left out is deleted — with its name, description and settings.
 */
export interface PythonToolConnection {
  python_tool: number;
  /** Present for a connection the surface already has. */
  id?: number;
  name?: string;
  description?: string;
  settings?: Record<string, unknown>;
}

/**
 * Re-sending a list built without ids would recreate every connection and lose what was set on it in the editor.
 * Pair each desired entry that has no id with an unused current connection of the same tool (in order) and keep
 * that connection's id, name, description and settings; what the entry states itself wins.
 */
export function keepToolConnections<T extends PythonToolConnection>(
  desired: readonly T[],
  current: readonly PythonToolConnection[],
): T[] {
  const unused = current.filter((connection) => connection.id != null);
  return desired.map((entry) => {
    if (entry.id != null) return entry;
    const index = unused.findIndex((connection) => connection.python_tool === entry.python_tool);
    if (index < 0) return entry;
    const [match] = unused.splice(index, 1);
    const kept: PythonToolConnection = { python_tool: entry.python_tool, id: match!.id };
    if (match!.name !== undefined) kept.name = match!.name;
    if (match!.description !== undefined) kept.description = match!.description;
    if (match!.settings !== undefined) kept.settings = match!.settings;
    return { ...kept, ...entry, id: match!.id };
  });
}
