import sharp from 'sharp';

/**
 * The monthly poster's triangles, moving (owner, 2027-01-02): an animated WebP, which Discord plays.
 * The first frame is the whole still picture. Each later frame redraws only a narrow strip that holds
 * triangles, which keeps the file, the time and the memory small.
 */
const STEPS = 12;
const STEP_MS = 80;
/** How far a triangle moves each way, as a share of its width. */
const REACH = 0.2;
const ROOT = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="(\d+)" height="(\d+)" viewBox="[^"]*">/u;
const TRIANGLE = /<path class="(up|down)" d="M([\d.]+) ([\d.]+) h([\d.]+) L[\d.]+ ([\d.]+) Z"/gu;

/** A RIFF chunk: its name, its length and its bytes, padded to an even length. */
function chunk(name: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(name, 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
}
/** The picture chunks of a still WebP, which are what an animation frame holds. */
function pictureChunks(webp: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let at = 12; at + 8 <= webp.length; ) {
    const size = webp.readUInt32LE(at + 4),
      end = at + 8 + size + (size % 2);
    if (['ALPH', 'VP8 ', 'VP8L'].includes(webp.toString('latin1', at, at + 4))) parts.push(webp.subarray(at, end));
    at = end;
  }
  if (!parts.length) throw new Error('no picture in the frame');
  return Buffer.concat(parts);
}

/** Null when the picture has no triangle to move. */
export async function movingTriangles(svg: Buffer): Promise<Buffer | null> {
  const still = svg.toString('utf8');
  const size = ROOT.exec(still);
  const triangles = [...still.matchAll(TRIANGLE)].map(([, , x, from, side, tip]) => {
    const reach = Number(side) * REACH + 2;
    return {
      x: Number(x),
      side: Number(side),
      top: Math.min(Number(from), Number(tip)) - reach,
      bottom: Math.max(Number(from), Number(tip)) + reach,
    };
  });
  if (!size || !triangles.length) return null;
  const width = Number(size[1]),
    height = Number(size[2]);
  const even = (value: number): number => Math.floor(value / 2) * 2;
  // Triangles that stand under each other are one narrow strip. A frame's corner must be at even numbers.
  const strips = [...new Set(triangles.map((t) => t.x))].map((x) => {
    const column = triangles.filter((t) => t.x === x);
    const left = even(x - 4),
      top = even(Math.min(...column.map((t) => t.top)));
    return {
      left,
      top,
      width: Math.ceil(x + column[0]!.side + 4) - left,
      height: Math.ceil(Math.max(...column.map((t) => t.bottom))) - top,
    };
  });
  const frameOf = async (part: string, at: { left: number; top: number; width: number; height: number }, ms: number) => {
    const webp = await sharp(Buffer.from(part)).flatten().removeAlpha().webp({ quality: 92, effort: 3 }).toBuffer();
    const head = Buffer.alloc(16);
    head.writeUIntLE(at.left / 2, 0, 3);
    head.writeUIntLE(at.top / 2, 3, 3);
    head.writeUIntLE(at.width - 1, 6, 3);
    head.writeUIntLE(at.height - 1, 9, 3);
    head.writeUIntLE(ms, 12, 3);
    // Drawn over the picture so far, which stays.
    return chunk('ANMF', Buffer.concat([head, pictureChunks(webp)]));
  };
  // No triangle stands on a picture, so the strips leave the pictures out and never decode them again.
  const plain = still.replace(/<image [^>]*\/>/gu, '');
  const body = [await frameOf(still, { left: 0, top: 0, width, height }, STEP_MS)];
  for (let step = 1; step < STEPS; step += 1) {
    const swing = Math.sin((step / STEPS) * 2 * Math.PI);
    const moved = plain.replace(TRIANGLE, (path, way: string, _x, _from, side: string) =>
      path.replace('<path', `<path transform="translate(0 ${((way === 'up' ? -1 : 1) * swing * Number(side) * REACH).toFixed(2)})"`),
    );
    for (const strip of strips)
      body.push(
        await frameOf(
          moved.replace(
            ROOT,
            `<svg xmlns="http://www.w3.org/2000/svg" width="${strip.width}" height="${strip.height}" viewBox="${strip.left} ${strip.top} ${strip.width} ${strip.height}">`,
          ),
          strip,
          Math.round(STEP_MS / strips.length),
        ),
      );
  }
  const canvas = Buffer.alloc(10);
  canvas[0] = 0x02; // animated
  canvas.writeUIntLE(width - 1, 4, 3);
  canvas.writeUIntLE(height - 1, 7, 3);
  // Plays for ever: a loop count of 0.
  return chunk(
    'RIFF',
    Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', canvas), chunk('ANIM', Buffer.alloc(6)), ...body]),
  );
}
