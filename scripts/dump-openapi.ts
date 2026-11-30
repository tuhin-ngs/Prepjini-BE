/** Writes openapi.json (for the FE: `pnpm gen:api`) without starting the server. */
import fs from 'fs';
import '../src/routes'; // registers every route's docs
import { buildOpenApiDocument } from '../src/config/openapi';

fs.writeFileSync('openapi.json', JSON.stringify(buildOpenApiDocument(), null, 2));
console.error('openapi.json written');
process.exit(0);
