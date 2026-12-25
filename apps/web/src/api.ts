export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code = message) {
    super(message);
  }
}

export async function api<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body != null ? { "Content-Type": "application/json" } : {}),
      "X-JEV-Browser-Session": "1",
      ...(options.headers ?? {})
    }
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: "REQUEST_FAILED" }));
    throw new ApiError(response.status, body.message ??
      (typeof body.error === "object" ? body.error?.message : body.error) ?? `HTTP ${response.status}`,
      typeof body.error === "string" ? body.error : undefined);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}
