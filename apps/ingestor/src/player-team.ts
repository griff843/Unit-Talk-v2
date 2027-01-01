/**
 * Which team a player is stored on, given one game of the feed.
 *
 * The feed names a team for everyone it lists in a game, and now and then lists a player with a
 * team they left long ago. Taking every listing at its word moved those players back and forth.
 * So only a game the player really played in can return them to a team they have left:
 *
 *  - Played in the game: they are stored on that game's team, unless something newer is known.
 *  - Only listed: they move to a team that is new for them, which is how a trade arrives before
 *    their first game. A team they already left is ignored.
 *
 * What is known is kept in the player's `metadata.game_team`. It counts only while it names the
 * stored team, so a team set by another writer, such as the roster import, is never judged by
 * older notes.
 */
export interface PlayerTeamSighting {
  teamId: string;
  /** When the game starts. */
  gameAt: string;
  /** When the feed was read. */
  seenAt: string;
  /** The finished game has a stat for this player, and `teamId` is one of its two teams. */
  played: boolean;
}

interface TeamKnowledge {
  team: string;
  /** The start of the newest game played for `team`, or when a listing or a roster moved them there. */
  since: string | null;
  /** Teams this player was moved away from. */
  left: string[];
}

/** The metadata to save. Empty when the game changes nothing. */
export function playerTeamAfter(
  stored: Record<string, unknown> | null,
  sighting: PlayerTeamSighting,
): Record<string, unknown> {
  const { teamId, gameAt, seenAt, played } = sighting;
  const team = text(stored?.['team_external_id']);
  if (!team) {
    return {
      team_external_id: teamId,
      ...(played ? { game_team: { team: teamId, since: gameAt, left: [] } } : {}),
    };
  }

  const known = readKnowledge(stored ?? {}, team);
  const isNewer = known.since === null || Date.parse(gameAt) > Date.parse(known.since);
  if (!isNewer) return {};
  if (teamId === team) {
    return played ? { game_team: { ...known, since: gameAt } } : {};
  }
  if (!played && known.left.includes(teamId)) return {};
  return {
    team_external_id: teamId,
    game_team: {
      team: teamId,
      // A listing can be for a game days ahead. A game played before then must still count.
      since: played ? gameAt : seenAt,
      left: [...known.left.filter((entry) => entry !== teamId), team],
    },
  };
}

/** What is known from games and from the roster import together. The newer of the two dates counts. */
function readKnowledge(stored: Record<string, unknown>, team: string): TeamKnowledge {
  const saved = record(stored['game_team']);
  const game = saved?.['team'] === team ? saved : null;
  const gameLeft = Array.isArray(game?.['left']) ? game['left'].filter((entry): entry is string => typeof entry === 'string') : [];
  // The roster import notes the teams it moved a player from. If the newest of them is the
  // stored team, the feed has moved the player back since, and the note says nothing.
  const history = record(stored['reference_catalog'])?.['previous_teams'];
  const moves = (Array.isArray(history) ? history : []).flatMap((entry) => {
    const move = record(entry);
    const from = text(move?.['team_external_id']);
    return from ? [{ from, at: time(move?.['replaced_at']) }] : [];
  });
  const latest = moves.at(-1);
  const roster = latest && latest.from !== team ? { since: latest.at, left: moves.map((move) => move.from) } : { since: null, left: [] };
  const gameSince = time(game?.['since']);
  const rosterIsNewer = roster.since !== null && (gameSince === null || Date.parse(roster.since) > Date.parse(gameSince));
  return {
    team,
    since: rosterIsNewer ? roster.since : gameSince,
    left: [...new Set([...gameLeft, ...roster.left])].filter((from) => from !== team),
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function time(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}
