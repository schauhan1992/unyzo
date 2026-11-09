'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { apiRequest } from './api';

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
