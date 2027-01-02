import {
  FIRST_WEEKS_NOTE_FIELD, FIRST_WEEKS_NOTE_FORM, FIRST_WEEKS_NOTE_MAX, readFirstWeeksButton, type FirstWeeksAnswer,
} from '@unit-talk/contracts';
import type { ButtonInteraction, Message, ModalSubmitInteraction } from 'discord.js';
import type { ApiClient } from '../api-client.js';

/** What the bot says back. Only the person who tapped sees it. */
const SAY: Record<FirstWeeksAnswer, string> = {
  on: "You're set. I just sent you a private message.",
  blocked: "I can't message you privately. Open this server's Privacy Settings, allow direct messages, then tap the button again.",
  off: 'This is not open yet.',
  failed: 'That did not work. Please try again in a minute.',
  stopped: "Done. I won't message you again unless you ask me to.",
  'passed-on': 'Sent. Adavius will read it and answer from their own account.',
  saved: 'Done.',
  gone: 'This reminder was already finished.',
};
/** One person can't flood the owner's channel. */
const NOTES_PER_HOUR = 10;

type Logger = { error(message: string, error?: unknown): void };
type Person = { id: string; username: string; globalName?: string | null };

export function createFirstWeeksHandlers(api: Pick<ApiClient, 'post'>, logger: Logger = console, now: () => number = Date.now) {
  const notes = new Map<string, number[]>();
  const nameOf = (user: Person) => user.globalName ?? user.username;
  const ask = async (body: object): Promise<FirstWeeksAnswer> =>
    (await api.post<{ state: FirstWeeksAnswer }>('/api/member/first-weeks', body)).state;

  function mayWrite(id: string): boolean {
    const recent = (notes.get(id) ?? []).filter((at) => at > now() - 3_600_000);
    if (recent.length >= NOTES_PER_HOUR) return false;
    if (notes.size > 1_000) notes.clear();
    notes.set(id, [...recent, now()]);
    return true;
  }

  /** Returns false when the button is not one of these, so the router can go on. */
  async function button(interaction: ButtonInteraction): Promise<boolean> {
    const tapped = readFirstWeeksButton(interaction.customId);
    if (!tapped) return false;
    try {
      if (tapped.action === 'note') {
        await interaction.showModal({
          custom_id: FIRST_WEEKS_NOTE_FORM,
          title: 'Message Adavius',
          components: [{
            type: 1,
            components: [{
              type: 4, custom_id: FIRST_WEEKS_NOTE_FIELD, style: 2, label: 'What would you like to say?',
              required: true, max_length: FIRST_WEEKS_NOTE_MAX,
            }],
          }],
        });
        return true;
      }
      // Discord allows three seconds to answer, so answer before any other work.
      await interaction.deferReply({ ephemeral: true });
    } catch (error) {
      logger.error('[first-weeks] could not answer the button', error);
      return true;
    }
    let state: FirstWeeksAnswer = 'failed';
    try {
      if ('messageId' in tapped) {
        state = await ask({ action: tapped.action, message_id: tapped.messageId });
        if (state === 'saved' || state === 'gone') {
          const mark = state === 'gone' ? 'Already finished' : tapped.action === 'done' ? 'Done' : 'Back tomorrow at 1 PM ET';
          await interaction.message.edit({ content: `**${mark}**`, components: [] });
        }
      } else {
        state = await ask({ action: tapped.action, discord_id: interaction.user.id, name: nameOf(interaction.user) });
      }
    } catch (error) {
      logger.error('[first-weeks] button failed', error);
    }
    await interaction.editReply({ content: SAY[state] }).catch((error: unknown) => logger.error('[first-weeks] reply failed', error));
    return true;
  }

  async function form(interaction: ModalSubmitInteraction): Promise<boolean> {
    if (interaction.customId !== FIRST_WEEKS_NOTE_FORM) return false;
    let state: FirstWeeksAnswer = 'failed';
    try {
      await interaction.deferReply({ ephemeral: true });
      if (mayWrite(interaction.user.id)) {
        state = await ask({
          action: 'note', discord_id: interaction.user.id, name: nameOf(interaction.user),
          text: interaction.fields.getTextInputValue(FIRST_WEEKS_NOTE_FIELD),
        });
      }
    } catch (error) {
      logger.error('[first-weeks] note failed', error);
    }
    await interaction.editReply({ content: SAY[state] }).catch((error: unknown) => logger.error('[first-weeks] reply failed', error));
    return true;
  }

  /** A typed reply in the private chat with the bot. Someone who never said yes gets no answer. */
  async function privateMessage(message: Message): Promise<void> {
    if (message.inGuild() || message.author.bot) return;
    const text = message.content.trim();
    if (!text || !mayWrite(message.author.id)) return;
    try {
      const state = await ask({
        action: 'note', discord_id: message.author.id, name: nameOf(message.author), text: text.slice(0, FIRST_WEEKS_NOTE_MAX),
      });
      if (state === 'passed-on') await message.react('✅');
      else if (state === 'failed') await message.reply(SAY.failed);
    } catch (error) {
      logger.error('[first-weeks] private message failed', error);
    }
  }

  return { button, form, privateMessage };
}
