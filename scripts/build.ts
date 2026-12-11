// Compiles every package to packages/<name>/dist (JS + .d.ts), the same way `scripts/release.ts` does before packing.
// Development, tests and typechecking never need this: package.json exports point at src/ in the repository.
import path from "node:path";
import { buildAll, loadPackages, topologicalOrder } from "./packages";

const root = path.resolve(import.meta.dir, "..");
const order = topologicalOrder(loadPackages(path.join(root, "packages")));
buildAll(order, root);
console.log(`Built ${order.length} packages.`);
