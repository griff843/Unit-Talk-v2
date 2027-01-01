import { readPersonalAlertButton, stopButtonRow } from '@unit-talk/contracts';
import { buildPresentationEmbed } from '@unit-talk/domain';
import type { ButtonInteraction, MessageCreateOptions } from 'discord.js';
import type { ApiClient } from '../api-client.js';
import { checkRoles } from '../role-guard.js';

interface FollowResponse {
  state: 'on' | 'already' | 'closed' | 'unavailable';
  selection: string | null;
  odds: number | null;
}

/** The member's settings refuse private messages, or there is no shared server. */
const CANNOT_MESSAGE: unknown[] = [50007, 50278];

const SAY = {
  noAccess: 'Alerts on a pick are for members who can see it. Your membership may have ended.',
  closed: 'This pick is already settled, so there is nothing left to watch.',
  unavailable: 'Alerts are not available for this pick.',
  already: "You're already on this one. Alerts come to your private messages.",
  on: "You're on it. I just sent you a private message. Alerts about this pick will come there.",
  blocked:
    "I can't message you privately, so this alert is not on. Open this server's Privacy Settings, allow direct messages, then tap the button again.",
  failed: 'That did not work. Nothing was changed. Please try again in a minute.',
};

/**
 * "I'm on this" under a pick, and the stop buttons under each private message.
 * Returns false when the button is not one of these, so the router can go on.
 */
export function createPickAlertButtons(
  api: Pick<ApiClient, 'post'>,
  activePickRoles: string[],
  logger: { error(message: string, error?: unknown): void } = console,
) {
  const stop = (discordId: string, pickId: string | null, reason: 'member' | 'blocked') =>
    api.post<{ stopped: number }>('/api/member/pick-follows/stop', { discord_id: discordId, pick_id: pickId, reason });

  async function follow(interaction: ButtonInteraction, pickId: string): Promise<string> {
    if (!checkRoles(interaction, activePickRoles)) return SAY.noAccess;
    const member = interaction.user;
    // Opening the channel sends nothing. Whether the member accepts messages shows on the first send.
    const channel = await member.createDM();
    const follow = await api.post<FollowResponse>('/api/member/pick-follows', {
      discord_id: member.id, pick_id: pickId, channel_id: channel.id,
    });
    if (follow.state !== 'on') return SAY[follow.state];
    try {
      await channel.send(welcome(pickId, follow));
    } catch (error) {
      await stop(member.id, pickId, 'blocked');
      throw error;
    }
    return SAY.on;
  }

  return async (interaction: ButtonInteraction): Promise<boolean> => {
    const button = readPersonalAlertButton(interaction.customId);
    if (!button) return false;
    try {
      // Discord allows three seconds to answer, so answer before any other work.
      await interaction.deferReply({ ephemeral: true });
    } catch (error) {
      logger.error('[pick-alerts] could not answer the button', error);
      return true;
    }
    let reply = SAY.failed;
    try {
      if (button.action === 'on') {
        reply = await follow(interaction, button.pickId);
      } else {
        const { stopped } = await stop(interaction.user.id, button.action === 'off' ? button.pickId : null, 'member');
        reply = stopped === 0
          ? 'That was already stopped.'
          : button.action === 'off' ? 'Stopped. No more messages about this pick.' : 'Stopped. No more messages about any pick you were on.';
      }
    } catch (error) {
      if (CANNOT_MESSAGE.includes((error as { code?: unknown } | null)?.code)) reply = SAY.blocked;
      else logger.error('[pick-alerts] button failed', error);
    }
    await interaction.editReply({ content: reply }).catch((error: unknown) => logger.error('[pick-alerts] reply failed', error));
    return true;
  };
}

function welcome(pickId: string, pick: FollowResponse): MessageCreateOptions {
  const odds = pick.odds === null ? '' : ` (${pick.odds > 0 ? '+' : ''}${pick.odds})`;
  return {
    embeds: [buildPresentationEmbed('service-alert', {
      title: `You're on ${pick.selection ?? 'this pick'}`,
      description:
        `I'll message you here about this pick only: every update we post on it, and the result.\n\nAlerts use our posted number and price${odds}. Yours may be different.`,
    })],
    components: [stopButtonRow(pickId)],
    allowedMentions: { parse: [] },
  };
}
