import { describe, expect, it } from 'vitest';
import { backendReason } from '../api/redaction.js';
import { toApiError } from './errors.js';

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('backend error envelopes', () => {
  it('reads EpicStaff 1.7 {type, errors: [{code, detail, attr}]} validation errors', async () => {
    const error = await toApiError(
      reply(400, {
        type: 'client_error',
        errors: [
          { code: 'invalid', detail: "Must not be after 'to'.", attr: 'from', context: null },
          { code: 'invalid', detail: 'Bad request.', attr: null, context: null },
        ],
      }),
      'http://es/api/dashboard/stats/',
    );
    expect(error.message).toBe("Validation failed — from: Must not be after 'to'.; Bad request.");
    expect(error.validationErrors).toEqual([
      { field: 'from', value: undefined, reason: "Must not be after 'to'." },
      { field: '', value: undefined, reason: 'Bad request.' },
    ]);
  });

  it('still reads the older {field, value, reason} items', async () => {
    const error = await toApiError(reply(422, { errors: [{ field: 'name', value: 'x', reason: 'too short' }] }), 'u');
    expect(error.message).toBe('Validation failed — name: too short');
  });

  it('backendReason takes the first error of the 1.7 envelope, the old envelope, or a FastAPI detail', () => {
    expect(backendReason(JSON.stringify({ type: 'client_error', errors: [{ code: 'conflict', detail: 'In use.', attr: null }] }))).toBe(
      ' — conflict: In use.',
    );
    expect(backendReason(JSON.stringify({ status_code: 409, code: 'conflict', message: 'In use.' }))).toBe(' — conflict: In use.');
    expect(backendReason(JSON.stringify({ detail: 'Not found' }))).toBe(' — Not found');
    expect(backendReason('<html>')).toBe('');
  });
});
