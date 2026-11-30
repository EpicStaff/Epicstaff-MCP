import { logger } from '../util/logger.js';
import { PLUGIN_VERSION } from '../version.js';
import type { ApiClient } from './client.js';
import { ApiError } from './errors.js';

/** What the backend reported about its EpicStaff release, for check_connection. */
export interface BackendCompatibility {
  /** The release the backend reports (`GET system-info/` `version`, e.g. `v1.6.0`); null when it can't be known. */
  epicstaffVersion: string | null;
  status: 'compatible' | 'unknown' | 'mismatch-ignored';
  note?: string;
}

/** MAJOR and MINOR of `v1.6.0` / `1.6.0` / `1.6`. */
const RELEASE_LINE = /^v?(\d+)\.(\d+)(?:\.|$)/;

/**
 * Refuses to work against a backend of another EpicStaff release line: the plugin mirrors one
 * release's API, and calls to another can fail or misbehave. Runs once per server process.
 * `system-info/` arrived after EpicStaff v1.6.0, and developer/local builds report no version,
 * so a backend that can't tell its release is let through.
 */
export class CompatibilityCheck {
  private result: Promise<BackendCompatibility> | null = null;

  constructor(
    private readonly client: ApiClient,
    /** ES_MCP_SKIP_VERSION_CHECK: report a mismatch instead of refusing. */
    private readonly skip: boolean,
    private readonly pluginVersion: string = PLUGIN_VERSION,
  ) {}

  /** Resolves with the result; rejects, on every call, when the release lines differ and the check is not skipped. */
  ensure(): Promise<BackendCompatibility> {
    this.result ??= this.run();
    return this.result;
  }

  private async run(): Promise<BackendCompatibility> {
    let version: string | null;
    try {
      version = (await this.client.get<{ version?: string | null }>('system-info/')).version ?? null;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        this.result = null; // a passing failure: ask again on the next call
        logger.warn(`EpicStaff version check failed, continuing: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { epicstaffVersion: null, status: 'unknown', note: 'The backend does not report its release (EpicStaff v1.6.0 or older).' };
    }
    const backend = version?.match(RELEASE_LINE);
    if (!backend) {
      return { epicstaffVersion: version, status: 'unknown', note: 'The backend is a developer or local build with no release version.' };
    }
    const plugin = this.pluginVersion.match(RELEASE_LINE)!;
    if (backend[1] === plugin[1] && backend[2] === plugin[2]) {
      return { epicstaffVersion: version, status: 'compatible' };
    }
    const message =
      `EpicStaff ${version} is not supported by epicstaff-mcp ${this.pluginVersion}, which targets EpicStaff ` +
      `v${plugin[1]}.${plugin[2]}.x — its API calls could fail or misbehave. Install the epicstaff-mcp ` +
      `${backend[1]}.${backend[2]}.x plugin, or set ES_MCP_SKIP_VERSION_CHECK=1 to proceed anyway.`;
    if (this.skip) {
      return { epicstaffVersion: version, status: 'mismatch-ignored', note: message };
    }
    throw new Error(message);
  }
}
