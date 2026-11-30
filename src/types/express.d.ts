import type { Role } from '../shared/enums';

declare global {
  namespace Express {
    interface AuthUser {
      id: string;
      tenantId: string;
      role: Role;
      email: string | null;
      fullName: string;
    }

    interface Request {
      user?: AuthUser;
      requestId: string;
    }
  }
}

export {};
