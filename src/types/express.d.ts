import type { Role } from '../shared/enums';

// Adds req.user (set by the auth middleware) and req.requestId to Express's Request type.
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
