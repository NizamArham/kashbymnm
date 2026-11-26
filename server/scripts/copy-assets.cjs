// `npm run build` compiles the TypeScript into dist/, but the compiler leaves other files behind. These are the ones the program reads
// while it runs; copy them to the matching place in dist/.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
for (const file of ["db/schema.sql"]) {
  const from = path.join(root, "src", file);
  const to = path.join(root, "dist", file);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  console.log(`copied ${file}`);
}
