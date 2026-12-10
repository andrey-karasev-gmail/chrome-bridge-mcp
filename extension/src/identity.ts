type InstanceConfig = {
  url: string;
  label: string;
  shortSessionId: string;
  headed: boolean;
  color: string;
};

export const instanceConfig = fetch(chrome.runtime.getURL("bridge-instance.json"))
  .then((response) => response.ok ? response.json() as Promise<InstanceConfig> : undefined)
  .catch(() => undefined);

export const instanceTitle = ({ label, shortSessionId }: InstanceConfig) =>
  `Bridge - ${label} - ${shortSessionId}`;

function drawDot(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, dot: string): void {
  ctx.beginPath();
  ctx.arc(12.5, 3.5, 2, 0, 2 * Math.PI);
  ctx.fillStyle = dot;
  ctx.fill();
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.25;
  ctx.stroke();
}

export function drawIcon(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  size: number, color: string, dot?: string): void {
  ctx.scale(size / 16, size / 16);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, 15, 15, 4);
  ctx.fill();

  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.moveTo(3, 10.5);
  ctx.lineTo(13, 10.5);
  ctx.moveTo(5, 12);
  ctx.lineTo(5, 5);
  ctx.quadraticCurveTo(8, 9, 11, 5);
  ctx.lineTo(11, 12);
  ctx.stroke();

  if (dot) {
    drawDot(ctx, dot);
  }
}

// Toolbar icon: Andrey's icon with a small status dot in the corner.
// The label colour is not used here; the dot is the only state signal.
export function drawIconImage(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  size: number, image: ImageBitmap, dot?: string): void {
  ctx.scale(size / 16, size / 16);
  ctx.drawImage(image, 0, 0, 16, 16);

  if (dot) {
    drawDot(ctx, dot);
  }
}
