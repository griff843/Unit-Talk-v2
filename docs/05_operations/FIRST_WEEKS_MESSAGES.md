# A member's first weeks: reminders and messages

| Day | Who sends it | What happens |
|---|---|---|
| Joining | The bot | A welcome, sent privately after the member taps the yes button |
| 2 | A person | The bot reminds the owner at 1 PM Eastern, in the channel only they see |
| 5 | The bot | A message that follows the member's real results, winning, losing or even |
| 20 | A person | A reminder again, with a picture of the record to send |

Every word is in `apps/api/src/first-weeks-words.ts`. Changing the wording changes nothing else.

## Rules

- The bot messages nobody who has not tapped the yes button, and nobody after they tap stop.
- No bot message mentions a price or an upgrade.
- The record is every settled official pick since the member joined, losses included.
- A message to a member is sent at most once. If the sender dies mid-send it is marked
  `unresolved` and never repeated. A reminder to the owner repeats once, the next day.
- People who were paid members before reading started get nothing. The same is true after more than
  a day without a reading, because nobody can tell when they joined.
- Cappers and staff get nothing. A day 5 message that is more than a day late is dropped.

## Switches

Two rows in `delivery_kill_switch`. A missing row is closed, and the migration adds neither.

| Target | Opens |
|---|---|
| `member-reminders` | The owner's reminders. Needs `owner_channel_id` in `member_weeks_settings` |
| `member-day-five` | The welcome and day 5. Needs all four channels in `member_weeks_settings` |

Closing a switch stops the next message. It needs no release. Opening one is an owner decision.

## Before either is opened

1. The migration is applied and the release that carries this code is live.
2. The channel ids are saved, and the bot can post in the owner's channel.
3. For `member-day-five`, a post with the yes button exists (`weeks:yes`). Nothing creates it yet.
4. Every room a message links to is open to the members who get it.

## Undo

Close both switches, then release without this code if needed. The down migration is
`db/migrations-rollback/20270103120000_member_first_weeks.down.sql`. It deletes the record of who said yes.
