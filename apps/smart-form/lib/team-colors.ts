/** Each club's main colour, for decoration only. A team that isn't listed gets the neutral look. */
const COLORS: Readonly<Record<string, string>> = {
  NBA: 'hawks c8102e celtics 007a33 nets 4a4f57 hornets 00788c bulls ce1141 cavaliers 860038 mavericks 00538c nuggets 1d428a pistons c8102e warriors 1d428a rockets ce1141 pacers 002d62 clippers 1d428a lakers 552583 grizzlies 5d76a9 heat 98002e bucks 00471b timberwolves 236192 pelicans 0c2340 knicks 006bb6 thunder 007ac1 magic 0077c0 76ers 006bb6 suns e56020 blazers e03a3e kings 5a2d81 spurs 6b7278 raptors ce1141 jazz 4b2f83 wizards 002b5c',
  NFL: 'cardinals 97233f falcons a71930 ravens 241773 bills 00338d panthers 0085ca bears c83803 bengals fb4f14 browns ff3c00 cowboys 003594 broncos fb4f14 lions 0076b6 packers 203731 texans a71930 colts 002c5f jaguars 006778 chiefs e31837 raiders 6b7278 chargers 0080c6 rams 003594 dolphins 008e97 vikings 4f2683 patriots 002244 saints 9f8958 giants 0b2265 jets 125740 eagles 004c54 steelers a5791a 49ers aa0000 seahawks 002244 buccaneers d50a0a titans 4b92db commanders 5a1414',
  NHL: 'ducks f47a38 bruins b9862a sabres 003087 flames c8102e hurricanes ce1126 blackhawks cf0a2c avalanche 6f263d jackets 002654 stars 006847 wings ce1126 oilers 041e42 panthers 041e42 kings 6b7278 wild 154734 canadiens af1e2d predators b9862a devils ce1126 islanders 00539b rangers 0038a8 senators c52032 flyers f74902 penguins b9862a kraken 355464 sharks 006d75 blues 002f87 lightning 002868 leafs 00205b mammoth 4a7ba6 canucks 00205b capitals c8102e jets 041e42 knights 8f7a46',
  MLB: 'diamondbacks a71930 braves ce1141 orioles df4601 sox bd3039 cubs 0e3386 reds c6011f guardians 00385d rockies 33006f tigers 0c2340 astros eb6e1f royals 004687 angels ba0021 dodgers 005a9c marlins 00a3e0 brewers 12284b twins 002b5c mets 002d72 yankees 0c2340 athletics 003831 phillies e81828 pirates b9862a padres 5a4634 giants fd5a1e mariners 005c5c cardinals c41e3a rays 092c5c rangers 003278 jays 134a8e nationals ab0003',
};

const BY_SPORT = Object.fromEntries(Object.entries(COLORS).map(([sport, list]) => {
  const words = list.split(' ');
  return [sport, new Map(words.flatMap((word, i) => (i % 2 ? [] : [[word, `#${words[i + 1]}`] as const])))];
}));

export function teamColor(sport: string | null | undefined, team: string | null | undefined): string | undefined {
  const nickname = team?.trim().toLowerCase().split(/\s+/).at(-1);
  return nickname ? BY_SPORT[sport?.toUpperCase() ?? '']?.get(nickname) : undefined;
}
