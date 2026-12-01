// Bundles each Lambda into one ESM file with esbuild (tree-shaken, source maps).
// The AWS SDK is bundled rather than taken from the runtime, so the deployed
// code runs exactly the SDK version the tests ran against.
import { build } from "esbuild";
import { rmSync } from "node:fs";

export async function bundle(outdir = "dist") {
  rmSync(outdir, { recursive: true, force: true });
  for (const [name, entry] of [["api", "src/api/lambda.ts"], ["stream", "src/stream/lambda.ts"]]) {
    await build({
      entryPoints: [entry],
      outfile: `${outdir}/${name}/index.mjs`,
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      minify: true,
      sourcemap: true,
      legalComments: "none",
      // Some SDK deps are CommonJS and call require(); give ESM output one.
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      logLevel: "warning",
    });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await bundle();
