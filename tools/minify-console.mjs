import { readdir, readFile, writeFile } from 'node:fs/promises';
import { minify } from 'terser';

const output = new URL('../build/console/', import.meta.url);
for (const name of await readdir(output)) {
  if (!name.endsWith('.js')) continue;
  const file = new URL(name, output);
  const source = await readFile(file, 'utf8');
  // Keep tsc's import lines intact for the VM tests that load these modules.
  const imports = source.match(/^(?:import[^\r\n]*\r?\n)*/)[0];
  const result = await minify(source.slice(imports.length), {
    module: true,
    compress: false,
    mangle: false,
    format: { comments: false },
  });
  if (!result.code) throw new Error(`Failed to minify ${name}`);
  // Keep exported declarations at line starts for the VM tests that strip module syntax.
  const code = result.code.replace(/([;}])export\s+(?=(?:const|function|class|default|\{))/g, '$1\nexport ');
  await writeFile(file, imports + code + '\n');
}
