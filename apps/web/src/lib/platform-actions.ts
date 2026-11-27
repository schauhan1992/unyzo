'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { apiRequest, apiSend, errorCodeOf } from './api';

const PAGE = '/platform/feature-flags';

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

// Every action goes through the API, which checks the permission again and validates the values.
function finish(result: { kind: string }): never {
  revalidatePath(PAGE);
  redirect(result.kind === 'ok' ? PAGE : `${PAGE}?error=${result.kind}`);
}

export async function setFlagDefault(formData: FormData): Promise<void> {
  const key = encodeURIComponent(text(formData, 'key'));
  finish(
    await apiRequest(`/v1/platform/feature-flags/${key}`, {
      method: 'PUT',
      body: { enabled: text(formData, 'enabled') === 'true' },
    }),
  );
}

export async function setFlagOverride(formData: FormData): Promise<void> {
  const key = encodeURIComponent(text(formData, 'key'));
  finish(
    await apiRequest(`/v1/platform/feature-flags/${key}/overrides`, {
      method: 'PUT',
      body: {
        targetType: text(formData, 'targetType'),
        targetValue: text(formData, 'targetValue').trim(),
        enabled: text(formData, 'enabled') === 'true',
      },
    }),
  );
}

export async function removeFlagOverride(formData: FormData): Promise<void> {
  const key = encodeURIComponent(text(formData, 'key'));
  const id = encodeURIComponent(text(formData, 'id'));
  finish(
    await apiRequest(`/v1/platform/feature-flags/${key}/overrides/${id}`, { method: 'DELETE' }),
  );
}

/** Changes OPT-009's platform default window (ADR-022), from the version shown. Audited. */
export async function setMailOnlyDefault(formData: FormData): Promise<void> {
  const page = '/platform/optimization';
  const days = text(formData, 'mailOnlyDays');
  const result = await apiSend('/v1/platform/optimization-settings', {
    method: 'PUT',
    body: {
      mailOnlyDays: /^\d{1,3}$/.test(days) ? Number(days) : 0,
      version: Number.parseInt(text(formData, 'version'), 10),
    },
  });
  revalidatePath(page);
  redirect(
    result.status === 200
      ? `${page}?result=saved`
      : `${page}?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}
