// Small solid-color PNGs distinguish the visible layers in packaged map checks.
export const tileGray = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg4uICAABAAB9egfgSAAAAAElFTkSuQmCC';
export const tileMagenta = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4wPUBAAPYAeuUWexcAAAAAElFTkSuQmCC';

export async function mapPixels({ cdp, dom }, selector) {
  const clip = await dom((selector) => {
    const bounds = document.querySelector(selector)?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return null;
    const x = Math.max(0, Math.ceil(bounds.left));
    const y = Math.max(0, Math.ceil(bounds.top));
    return { x, y, width: Math.floor(Math.min(innerWidth, bounds.right) - x),
      height: Math.floor(Math.min(innerHeight, bounds.bottom) - y), scale: 1 };
  }, selector);
  if (!clip || clip.width < 24 || clip.height < 16) return [];
  const { data } = await cdp('Page.captureScreenshot', { format: 'png', clip, captureBeyondViewport: false });
  return dom(async (data) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = new OffscreenCanvas(24, 16);
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const sampled = [];
    for (let offset = 0; offset < rgba.length; offset += 4) sampled.push([...rgba.slice(offset, offset + 3)]);
    return sampled;
  }, data);
}
