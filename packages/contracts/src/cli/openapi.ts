import { readFile, writeFile } from 'node:fs/promises';
import { renderOpenApiDocument } from '../openapi.js';

const target = new URL('../../../../docs/api/openapi.json', import.meta.url);
const generated = renderOpenApiDocument();

if (process.argv.includes('--check')) {
  const committed = await readFile(target, 'utf8').catch(() => '');
  if (committed.replaceAll('\r\n', '\n') !== generated) {
    console.error(
      'docs/api/openapi.json is out of date with packages/contracts. Run `pnpm openapi:generate` and commit the result.',
    );
    process.exit(1);
  }
  console.log('docs/api/openapi.json matches the route contracts.');
} else {
  await writeFile(target, generated, 'utf8');
  console.log('Wrote docs/api/openapi.json.');
}
