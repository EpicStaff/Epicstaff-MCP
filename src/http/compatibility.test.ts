import { describe, expect, it, vi } from 'vitest';
import { CompatibilityCheck } from './compatibility.js';
import type { ApiClient } from './client.js';
import { ApiError } from './errors.js';

function clientReturning(...answers: Array<unknown | Error>): { client: ApiClient; get: ReturnType<typeof vi.fn> } {
  const get = vi.fn();
  for (const answer of answers) {
    if (answer instanceof Error) get.mockRejectedValueOnce(answer);
    else get.mockResolvedValueOnce(answer);
  }
  return { client: { get } as unknown as ApiClient, get };
}

const notFound = new ApiError(404, 'http://es/api/system-info/', 'Request failed with HTTP 404');

describe('CompatibilityCheck', () => {
  it('passes a backend of the same release line, whatever its patch', async () => {
    const { client } = clientReturning({ version: 'v1.6.3' });
    await expect(new CompatibilityCheck(client, false, '1.6.1').ensure()).resolves.toEqual({
      epicstaffVersion: 'v1.6.3',
      status: 'compatible',
    });
  });

  it('refuses another release line on every call, naming the plugin to install and the override', async () => {
    const { client, get } = clientReturning({ version: 'v1.7.0' });
    const check = new CompatibilityCheck(client, false, '1.6.1');
    await expect(check.ensure()).rejects.toThrow(/EpicStaff v1\.7\.0 is not supported by epicstaff-mcp 1\.6\.1.*1\.7\.x.*ES_MCP_SKIP_VERSION_CHECK/);
    await expect(check.ensure()).rejects.toThrow(/not supported/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('reports instead of refusing when the check is skipped', async () => {
    const { client } = clientReturning({ version: 'v2.0.0' });
    const result = await new CompatibilityCheck(client, true, '1.6.1').ensure();
    expect(result.status).toBe('mismatch-ignored');
    expect(result.note).toMatch(/not supported/);
  });

  it('lets through a backend that does not report its release: no endpoint, or a developer build', async () => {
    const old = clientReturning(notFound);
    await expect(new CompatibilityCheck(old.client, false, '1.6.1').ensure()).resolves.toMatchObject({ status: 'unknown', epicstaffVersion: null });
    const dev = clientReturning({ version: null });
    await expect(new CompatibilityCheck(dev.client, false, '1.6.1').ensure()).resolves.toMatchObject({ status: 'unknown' });
  });

  it('asks again after a passing failure, so a mismatch is not missed', async () => {
    const { client, get } = clientReturning(new Error('socket hang up'), { version: 'v1.7.0' });
    const check = new CompatibilityCheck(client, false, '1.6.1');
    await expect(check.ensure()).resolves.toMatchObject({ status: 'unknown' });
    await expect(check.ensure()).rejects.toThrow(/not supported/);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
