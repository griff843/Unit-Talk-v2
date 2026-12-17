// Removes one protection at a time. The named tests must then fail.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const step = 'apps/worker/src/pick-card.ts',
  run = 'apps/worker/src/runner.ts',
  prev = 'apps/worker/src/pick-card-preview.ts',
  dist = 'apps/api/src/distribution-service.ts',
  card = 'packages/presentation-cards/src/official-pick.ts',
  cards = 'packages/presentation-cards/src/official-pick.test.ts',
  cases = 'apps/worker/src/pick-card-cases.ts',
  sub = 'docs/06_status/proof/WORK-2026121553/submission-to-worker.proof.ts';
const ITEM = '        ? workItem.payload\n        : { ...workItem.payload, ...payloadExtension },';
const item = (change) =>
  `        ? workItem.payload\n        : { ...workItem.payload, ...payloadExtension, metadata: { ...(workItem.payload as any).metadata, participantResolution: ${change} } },`;
const breaks = [
  ['switch ignored', run, "env['UNIT_TALK_PICK_CARDS_ENABLED'] === 'true'", 'env !== undefined', cases],
  ['the card step loads with cards off', 'apps/worker/src/index.ts', "import { pickCardsEnabled, runWorkerCycles } from './runner.js';", "import { pickCardsEnabled, runWorkerCycles } from './runner.js';\nimport './pick-card.js';", cases],
  ['recovered posts edited', step, "    sent['recoveredFromDispatchLedger'] !== true &&\n", '', cases],
  ['a step error reaches the cycle', run, "        } catch {\n          console.log(JSON.stringify({ event: 'worker.after-sent-failed'", "        } catch (e) {\n          if (e) throw e;\n          console.log(JSON.stringify({ event: 'worker.after-sent-failed'", cases],
  ['late image failures not caught', step, '          () => undefined,\n          () => undefined,\n        )\n        .then(() => {', '          () => undefined,\n        )\n        .then(() => {', cases],
  ['stop ignored', step, 'if (killed.value !== false)', 'if (killed.value === null)', cases],
  ['no wait for a running drawing', step, 'while (images.size > 0)', 'while (images.size > 99)', cases],
  ['drawing limit missing', step, 'Math.min(limits.drawMs, left()), track', 'left(), track', cases],
  ['drawing beside a running photo', step, '        await Promise.all(images);\n', '', cases],
  ['work starts after the time is up', step, "if (stopped || left() <= 0) throw new NoCard('too-slow');", '', cases],
  ['the edit changes the text', step, 'attachments: [{ id: 0,', "content: '', attachments: [{ id: 0,", cases],
  ['contradicting selection accepted', step, 'if (!selectionAgrees(selection, facts))', 'if (!selectionAgrees(selection, facts) && !facts)', cases],
  ['part-of-game props accepted', step, '!text.split(/[._-]/u).some((part) => PART_OF_GAME.test(part))', 'text.length > 0', cases],
  ['saved market id not compared', step, 'if (typeId !== null && !marketKeyAgrees', 'if (typeId === false && !marketKeyAgrees', cases],
  ['unknown game market accepted', step, 'Object.hasOwn(GAME_KEYS, name) && GAME_KEYS[name] === type.market', 'text.includes(type.market.replace("game-", ""))', cases],
  ['any team shown as picked', step, '.find((side) => side.participantId === picked?.participantId)', '.find(() => true)', cases],
  ['unchecked source trusted', step, "payload['source'] === 'smart-form' && resolution", 'resolution', cases],
  ['photo of another player', step, 'playerId && savedId === playerId', 'playerId && savedId', cases],
  ['unverified photo used', step, "metadata['thumbnailVerified'] === true", "metadata['thumbnailUrl'] !== null", cases],
  ['NBA stand-in accepted', step, '            refusedSha256: STAND_IN_PHOTOS,\n', '', cases],
  ['a refused edit is tried again', step, '    if (status.value < 200', "    if (status.value > 299)\n      await fetchImpl(`${apiBaseUrl}/channels/${to.channel}/messages/${to.message}`, { method: 'PATCH' });\n    if (status.value < 200", cases],
  ['earlier preview ignored', prev, 'if (author.id === me.id &&', "if (author.id === 'nobody' &&", cases],
  ['preview images not compared', prev, 'images.some((image, i) => image.sha256 !== approval.images[i])', 'images.length === 0', cases],
  ['text too long is cut, not refused', card, '  if (d.cut) return null;\n', '', cards],
  ['the image library keeps a cache', card, '  sharp.cache(false);\n', '', cards],
  ['the card package keeps drawn cards', step, 'new cards.RenderCache(0)', 'new cards.RenderCache()', cases],
  ["the player row's own address is fetched", step, 'source.participantId, source.url, {', "source.participantId, String(((await options.repositories.participants.findById(source.participantId))?.metadata as any)?.headshot_url ?? source.url), {", cases],
  ['cards load before the receipt is saved', step, '  const limits = { ...PICK_CARD_LIMITS, ...options.limits };\n', '  const limits = { ...PICK_CARD_LIMITS, ...options.limits };\n  void options.loadCards?.().catch(() => undefined);\n', cases],
  ['participantResolution dropped on the way', dist, ITEM, item('undefined'), sub],
  ['participantResolution changed on the way', dist, ITEM, item('{ ...(workItem.payload as any).metadata.participantResolution, team: undefined }'), sub],
];
let bad = 0;
const only = process.argv[2];
for (const [name, file, from, to, test] of breaks.filter((b) => !only || b[0].match(only))) {
  const was = fs.readFileSync(file, 'utf8');
  if (was.split(from).length !== 2) {
    console.log('FAIL cannot place:', name);
    bad++;
    continue;
  }
  fs.writeFileSync(file, was.replace(from, () => to));
  const r = spawnSync('npx', ['tsx', '--test', '--test-reporter=spec', '--test-timeout=60000', test], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 240000,
    maxBuffer: 1 << 28,
  });
  fs.writeFileSync(file, was);
  const names = [...new Set([...r.stdout.matchAll(/^✖ (.*?) \([\d.]+ms\)/gm)].map((m) => m[1]))];
  const ok = r.status !== 0 && names.length > 0;
  if (!ok) {
    bad++;
    console.log((r.stdout + r.stderr).slice(-800));
  }
  console.log(ok ? 'PASS' : 'FAIL', `${name}: ${names.length} test(s) fail: ${names.slice(0, 3).join(' | ')}`);
}
process.exit(bad ? 1 : 0);
