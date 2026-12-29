/**
 * WORK-2026121553: shows the five picks of December 16 once, as images, in a
 * channel Griff approved. Display only: it never reads or writes the database.
 *
 *   draw <folder>            draws the five images and prints their checksums
 *   send <approval.json> <channel id>
 *                            posts them once, if they match the approval
 *
 * Run it in its own one-time container, never inside the running worker.
 * It is never retried: after an unclear send, look at the channel first.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { drawPickCard, loadCardPackage, MAX_PNG_BYTES } from './pick-card.js';

export const PREVIEW_TEXT =
  "Preview: our December 16 picks with the new card design. These aren't new picks.";
const MAX_PAGES = 500;

export interface PreviewImage {
  name: string;
  altText: string;
  png: Buffer;
  sha256: string;
}
/** What Griff approved, written down before the command runs. */
export interface PreviewApproval {
  channel: string;
  text: string;
  /** When it was approved. Earlier previews are searched from here on. */
  approvedAt: string;
  /** Checksums of the images, in order. */
  images: string[];
}

export async function drawPreview(): Promise<PreviewImage[]> {
  const cards = await loadCardPackage();
  const images: PreviewImage[] = [];
  for (const pick of cards.DECEMBER_16) {
    const { id, view } = await cards.buildSample(pick);
    const card = await drawPickCard(cards, view, null, null, 30_000);
    if (!card || card.png.length > MAX_PNG_BYTES) throw new Error(`Could not draw ${id}.`);
    images.push({
      name: `${id}.png`,
      altText: card.altText,
      png: card.png,
      sha256: createHash('sha256').update(card.png).digest('hex'),
    });
  }
  return images;
}

export interface SendPreviewOptions {
  approval: PreviewApproval;
  channel: string;
  botToken: string;
  images: PreviewImage[];
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export async function sendPreview(options: SendPreviewOptions): Promise<string> {
  const { approval, channel, images } = options;
  const approvedAt = Date.parse(approval.approvedAt);
  if (!/^\d{15,22}$/u.test(channel) || approval.channel !== channel)
    throw new Error('Refused: this is not the approved channel.');
  if (approval.text !== PREVIEW_TEXT) throw new Error('Refused: this is not the approved text.');
  if (!Number.isFinite(approvedAt) || approvedAt > Date.now())
    throw new Error('Refused: the approval has no valid time.');
  if (
    !Array.isArray(approval.images) ||
    images.length !== 5 ||
    approval.images.length !== 5 ||
    images.some((image, i) => image.sha256 !== approval.images[i])
  )
    throw new Error('Refused: these are not the approved images.');
  if (!options.botToken) throw new Error('Refused: no bot token.');

  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.apiBaseUrl ?? 'https://discord.com/api/v10';
  const headers = { Authorization: `Bot ${options.botToken}` };
  const read = async (path: string): Promise<unknown> => {
    let body: unknown = null;
    try {
      const response = await fetchImpl(base + path, {
        headers,
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      if (response.ok) body = await response.json();
    } catch {
      /* Handled below. The cause is not shown: it could carry request details. */
    }
    if (body === null) throw new Error('Stopped: the channel could not be read. Nothing was sent.');
    return body;
  };

  const me = (await read('/users/@me')) as { id?: unknown };
  if (typeof me.id !== 'string') throw new Error('Stopped: the bot could not be identified. Nothing was sent.');
  let before = '';
  for (let page = 0; ; page++) {
    if (page === MAX_PAGES) throw new Error('Stopped: too many messages to search. Nothing was sent.');
    const messages = await read(`/channels/${channel}/messages?limit=100${before && `&before=${before}`}`);
    if (!Array.isArray(messages)) throw new Error('Stopped: a page could not be read. Nothing was sent.');
    if (messages.length === 0) break;
    let oldest = Infinity;
    for (const message of messages as Record<string, unknown>[]) {
      const at = Date.parse(String(message?.['timestamp']));
      const author = message?.['author'] as { id?: unknown } | undefined;
      if (typeof message?.['id'] !== 'string' || typeof author?.id !== 'string' || !Number.isFinite(at))
        throw new Error('Stopped: a message could not be read. Nothing was sent.');
      if (author.id === me.id && message['content'] === PREVIEW_TEXT && at >= approvedAt)
        throw new Error('Stopped: the preview is already in this channel. Nothing was sent.');
      if (at < oldest) {
        oldest = at;
        before = message['id'];
      }
    }
    if (oldest < approvedAt) break;
  }

  const form = new FormData();
  form.append(
    'payload_json',
    JSON.stringify({
      content: PREVIEW_TEXT,
      attachments: images.map((image, id) => ({ id, filename: image.name, description: image.altText })),
      allowed_mentions: { parse: [] },
    }),
  );
  images.forEach((image, i) =>
    form.append(`files[${i}]`, new Blob([new Uint8Array(image.png)], { type: 'image/png' }), image.name),
  );
  let status = 0,
    id: unknown;
  try {
    const response = await fetchImpl(`${base}/channels/${channel}/messages`, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    status = response.status;
    if (response.ok) id = ((await response.json()) as { id?: unknown }).id;
  } catch {
    /* Handled below. */
  }
  if (status >= 400 && status < 500) throw new Error(`Discord refused the preview (${status}). Nothing was posted.`);
  if (typeof id !== 'string')
    throw new Error('Unclear: the preview may have been posted. Do not run this again. Look at the channel.');
  return id;
}

async function main([command, target, channel]: string[]): Promise<void> {
  if (command === 'draw' && target) {
    const images = await drawPreview();
    await mkdir(target, { recursive: true });
    for (const image of images) {
      await writeFile(join(target, image.name), image.png);
      console.log(`${image.sha256}  ${image.name}`);
    }
  } else if (command === 'send' && target && channel) {
    const id = await sendPreview({
      approval: JSON.parse(await readFile(target, 'utf8')) as PreviewApproval,
      channel,
      botToken: process.env['DISCORD_BOT_TOKEN'] ?? '',
      images: await drawPreview(),
    });
    console.log(`Posted once, message ${id}.`);
  } else {
    throw new Error('Use: draw <folder> | send <approval.json> <channel id>');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'The preview failed.');
    process.exitCode = 1;
  });
}
