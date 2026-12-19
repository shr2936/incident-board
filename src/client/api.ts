import type { BoardEvent, User } from '../shared/types';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  return data as T;
}

export const api = {
  config: () => request<{ demoAccounts: boolean }>('/api/config'),
  me: () => request<{ user: User }>('/api/me'),
  login: (username: string, password: string) => request<{ user: User }>('/api/login', { username, password }),
  logout: () => request<null>('/api/logout', {}),
  timeline: (id: string) => request<{ events: BoardEvent[] }>(`/api/incidents/${id}/timeline`),
};
