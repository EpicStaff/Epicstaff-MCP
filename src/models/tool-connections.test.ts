import { describe, expect, it } from 'vitest';
import { keepToolConnections } from './tool-connections.js';

describe('keepToolConnections', () => {
  it('pairs entries with unused connections of the same tool in order, keeps what was set on them, adds new ones', () => {
    const current = [
      { id: 1, python_tool: 7, name: 'search A', description: 'd', settings: { region: 'eu' } },
      { id: 2, python_tool: 7, name: 'search B', description: '', settings: {} },
      { id: 3, python_tool: 8, name: '', description: '', settings: {} },
    ];
    const desired = [
      { python_tool: 7, mode: 'allow' },
      { python_tool: 7, mode: 'deny', name: 'renamed' },
      { python_tool: 9, mode: 'allow' },
    ];
    expect(keepToolConnections(desired, current)).toEqual([
      { id: 1, python_tool: 7, mode: 'allow', name: 'search A', description: 'd', settings: { region: 'eu' } },
      { id: 2, python_tool: 7, mode: 'deny', name: 'renamed', description: '', settings: {} },
      { python_tool: 9, mode: 'allow' },
    ]);
  });
});
