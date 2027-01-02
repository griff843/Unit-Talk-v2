/**
 * Every word of the first-weeks messages, in one place. Change words here and nowhere else.
 * Real numbers, losses
 * shown, no promised profit, no price, nothing that invites someone to bet more or win it back.
 *
 * Status, January 2, 2027: the winning day 5 words were chosen by the owner. The rest are drafts.
 */
import type { GoldBannerText } from '@unit-talk/presentation-cards';

/** Official picks settled since the member joined, counted the way recaps count them. */
export interface MemberRun {
  wins: number;
  losses: number;
  pushes: number;
  units: number;
}
export interface Words {
  banner: GoldBannerText;
  /** Discord Markdown. */
  text: string;
}

export const SLOGAN = 'We let the units talk.';
const GOLD_LINE = 'WE LET THE UNITS TALK';
export const BUTTONS = {
  cappers: 'Meet the cappers',
  results: 'See every pick',
  picks: 'See the picks',
  note: 'Message Adavius',
  stop: 'Stop these',
  done: 'Done',
  later: 'Tomorrow',
};
const READS_IT = '-# Reply here or tap the button. Either way, Adavius reads it.';

const amount = (value: number): string => {
  const shown = Math.abs(Math.round(value * 10) / 10);
  return `${shown} ${shown === 1 ? 'unit' : 'units'}`;
};
const isFlat = (value: number): boolean => Math.round(value * 10) === 0;
export const unitsText = (value: number): string => (isFlat(value) ? 'even' : `${value > 0 ? 'up' : 'down'} ${amount(value)}`);
const count = (run: MemberRun): number => run.wins + run.losses + run.pushes;
export const recordText = (run: MemberRun): string =>
  `${run.wins} won, ${run.losses} lost${run.pushes ? `, ${run.pushes} pushed` : ''}`;

/** Under three settled picks is too few to call either way. */
export function runKind(run: MemberRun): 'winning' | 'losing' | 'even' {
  if (count(run) < 3) return 'even';
  return run.units >= 1 ? 'winning' : run.units <= -1 ? 'losing' : 'even';
}

const QA = 'where you can get into the science behind the pick.';

export function dayFiveWords(name: string, run: MemberRun, trialEnds: string | null): Words {
  const record = recordText(run), units = unitsText(run.units);
  const label = 'DAY FIVE', detail = `${record}, ${units}`.toUpperCase();
  const end = trialEnds ? [`Your trial ends on ${trialEnds}, and it won't charge you again.`] : [];
  const say = (title: string, ...lines: string[]): string => [`### ${title}`, ...lines, ...end, READS_IT].join('\n\n');
  const kind = runKind(run);
  if (kind === 'winning') {
    return {
      banner: { label, detail, top: 'THIS IS JUST', big: 'THE BEGINNING', bottom: GOLD_LINE },
      text: say(
        `This is just the beginning, ${name}.`,
        `Your first five days with us: ${record}, ${units}.`,
        `Now meet the people behind those picks. Ask them what they saw, how they think, and what they're watching next. Every capper has their own Q&A, ${QA}`,
        `**${SLOGAN}**`,
      ),
    };
  }
  if (kind === 'losing') {
    return {
      banner: { label, detail: 'SINCE YOU JOINED', top: "WE'RE DOWN", big: amount(run.units).toUpperCase(), bottom: GOLD_LINE },
      text: say(
        `Down ${amount(run.units)}. We're not hiding it.`,
        `${name}, your first five days: ${count(run)} picks, ${record}. Losses happen, and every one of ours stays up where you can see it.`,
        'Want to know what a capper saw? Every capper has their own Q&A, on good days and bad ones. Go ask.',
        "Keep your bets the same size, and stay with us so you can see what's next.",
        `**Good week or bad, we let the units talk.**`,
      ),
    };
  }
  const picks = count(run);
  const soFar = picks === 0
    ? `${name}, no picks have settled since you joined. The first results are still to come.`
    : `${name}, ${picks} ${picks === 1 ? 'pick has' : 'picks have'} settled since you joined: ${record}, ${units}. That's the opening act.`;
  return {
    banner: { label, detail: picks === 0 ? 'FIRST RESULTS TO COME' : detail, top: "WE'RE JUST", big: 'WARMING UP', bottom: GOLD_LINE },
    text: say(
      "We're just getting warmed up.",
      soFar,
      `While the next ones play out, get to know the cappers. Each one has their own Q&A, ${QA}`,
      '**This is just the beginning.**',
      `**${SLOGAN}**`,
    ),
  };
}

export function welcomeWords(name: string, rooms: { cappers: string; recaps: string; help: string }): Words {
  return {
    banner: { label: 'WELCOME TO UNIT TALK', detail: 'NEW MEMBER', top: 'THIS IS WHERE', big: 'IT STARTS', bottom: GOLD_LINE },
    text: [
      `### You're in, ${name}.`,
      'Every official pick and every result, out in the open.',
      `**See the picks:** <#${rooms.cappers}>\n**See how we're doing:** <#${rooms.recaps}>\n**New to units?** <#${rooms.help}>`,
      "On day 5, I'll show you exactly how we did while you were here. Win or lose.",
      `**${SLOGAN}**`,
      READS_IT,
    ].join('\n\n'),
  };
}

/** The owner sends these by hand. They vary, because Discord can treat identical messages as spam. */
const DAY_TWO_OPENERS = [
  (name: string) => `Hey ${name}, it's Adavius from Unit Talk. Did you find the picks room okay? Anything confusing so far?`,
  (name: string) => `Hi ${name}, Adavius here from Unit Talk. How are the first couple of days going? Anything you couldn't find?`,
  (name: string) => `${name}, it's Adavius at Unit Talk. Glad you're here. Is the picks room making sense so far?`,
  (name: string) => `Hey ${name}, Adavius from Unit Talk. Just checking in. What sports do you follow most?`,
];
const DAY_TWENTY_OPENERS = [
  (name: string) => `Hey ${name}, you've been with us 20 days. Here's every official pick since you joined, losses included. What would you change?`,
  (name: string) => `${name}, 20 days in. This is the whole record since you joined, good and bad. What's been most useful to you?`,
  (name: string) => `Hi ${name}, it's Adavius. Here's how every official pick did since you joined, losses too. What should we do better?`,
];
const pickOne = <T>(list: readonly T[], seed: number): T => list[seed % list.length]!;
export const dayTwoOpener = (name: string, seed: number): string => pickOne(DAY_TWO_OPENERS, seed)(name);
export const dayTwentyOpener = (name: string, seed: number): string => pickOne(DAY_TWENTY_OPENERS, seed)(name);

export function dayTwentyBanner(run: MemberRun): GoldBannerText {
  return count(run) === 0
    ? { label: 'YOUR FIRST 20 DAYS', detail: 'EVERY OFFICIAL PICK', top: 'NO PICKS', big: 'SETTLED YET', bottom: GOLD_LINE }
    : {
        label: 'YOUR FIRST 20 DAYS', detail: 'EVERY OFFICIAL PICK, LOSSES INCLUDED',
        top: recordText(run).toUpperCase(), big: unitsText(run.units).toUpperCase(), bottom: GOLD_LINE,
      };
}
