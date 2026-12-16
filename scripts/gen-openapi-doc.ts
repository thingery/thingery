// THI-4233: write the OpenAPI bridge's OpenAPI 3.1 document to a file, for
// offline linting (npm run openapi:lint / the CI job), client generation, or
// inspection. The live serving path is GET /openapi/mcp.json — generated per
// request from the live registry; this script uses the exact same
// buildOpenApiDoc(), so lint gates what production serves.
//
//   tsx scripts/gen-openapi-doc.ts [outfile]        # default .openapi-bridge.json
//   OPENAPI_ISSUER=http://localhost:8080 tsx scripts/gen-openapi-doc.ts
//
// The default issuer is the production origin, matching the published doc.

import { writeFileSync } from "node:fs";
import { buildOpenApiDoc } from "../src/openapi-bridge.js";

const issuer = process.env.OPENAPI_ISSUER ?? "https://thingery.dev";
const out = process.argv[2] ?? ".openapi-bridge.json";
writeFileSync(out, JSON.stringify(buildOpenApiDoc(issuer), null, 2) + "\n");
console.log(`wrote ${out} (issuer ${issuer}, ${Object.keys(buildOpenApiDoc(issuer).paths as object).length} operations)`);
