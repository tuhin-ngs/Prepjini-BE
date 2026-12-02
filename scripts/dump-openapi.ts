/**
 * Writes openapi.json without starting the server. The FE repo turns it into TypeScript types
 * with its own `pnpm gen:api` (FE-plan); the FE can also read /api/v1/docs.json from a running API.
 */
import fs from 'fs';
import '../src/routes'; // registers every route's docs
import { buildOpenApiDocument } from '../src/config/openapi';

fs.writeFileSync('openapi.json', JSON.stringify(buildOpenApiDocument(), null, 2));
console.error('openapi.json written');
process.exit(0);
