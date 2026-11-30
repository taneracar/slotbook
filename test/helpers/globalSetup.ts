// The infra and bundle tests need the real esbuild output, so build it once.
import { bundle } from "../../scripts/bundle.mjs";

export default async function setup() {
  await bundle("dist");
}
