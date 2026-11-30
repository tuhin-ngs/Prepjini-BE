import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

// Import `z` from here (not from 'zod') in schema files so `.openapi(...)` is always available.
extendZodWithOpenApi(z);

export { z };
