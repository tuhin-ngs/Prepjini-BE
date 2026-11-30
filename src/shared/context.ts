import { AsyncLocalStorage } from 'async_hooks';

/** Per-request values that the logger attaches to every line. */
export interface RequestContextStore {
  requestId: string;
  userId?: string;
  tenantId?: string;
}

export const requestContext = new AsyncLocalStorage<RequestContextStore>();

export const getRequestContext = (): RequestContextStore | undefined => requestContext.getStore();
