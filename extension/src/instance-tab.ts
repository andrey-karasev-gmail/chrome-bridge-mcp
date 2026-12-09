import { drawIcon, instanceConfig, instanceTitle } from "./identity.js";

const config = await instanceConfig;
if (config) {
  document.title = instanceTitle(config);
  document.querySelector("h1")!.textContent = document.title;

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  drawIcon(canvas.getContext("2d")!, canvas.width, config.color);
  document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href = canvas.toDataURL();
}
