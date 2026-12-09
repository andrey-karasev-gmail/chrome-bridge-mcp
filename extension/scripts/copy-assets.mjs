import { cp, copyFile, mkdir, rm } from "node:fs/promises";

await rm(new URL("../dist/icons", import.meta.url), { recursive: true, force: true });
await mkdir(new URL("../dist", import.meta.url), { recursive: true });
await cp(new URL("../icons", import.meta.url), new URL("../dist/icons", import.meta.url), {
  recursive: true,
});

for (const file of ["manifest.json", "popup.html", "options.html", "instance.html"]) {
  await copyFile(new URL(`../${file}`, import.meta.url), new URL(`../dist/${file}`, import.meta.url));
}
