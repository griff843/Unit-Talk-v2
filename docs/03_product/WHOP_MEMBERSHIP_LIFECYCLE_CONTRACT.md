# Whop Membership Lifecycle Contract

| Field | Value |
| --- | --- |
| Owner | Griff for prices, terms and refunds; the Commerce and cappers workstream for proof |
| Status | Takes effect when Griff approves the merge. Founder decisions of 2026-12-16, GitHub issue #1747 |
| Scope | Purchase, trial, renewal, upgrade, cancellation, refund, role removal, referrals and reconciliation |
| Tiers and promises | [`MEMBERSHIP_PRODUCT_CONTRACT.md`](MEMBERSHIP_PRODUCT_CONTRACT.md), whose section 9 item 4 requires this contract |
| What is proved today | [`COMMERCIAL_FEATURE_LEDGER.md`](COMMERCIAL_FEATURE_LEDGER.md) section 2.4 |

This contract changes nothing in Whop, Discord or production. Whop settings, prices, secrets, refunds and
live purchases stay with Griff.

## 1. Who decides what

| System | Decides |
| --- | --- |
| **Whop** | Payment, trial end, renewal, cancellation, failed payment, refund, paid Discord role and referral tracking |
| **Discord** | What a role can see and do |
| **Unit Talk** | Copies the result for records, checks it, and reports a mismatch |

Use Whop's own feature wherever it is enough. Build something only after a check shows that Whop can't do
it. Unit Talk must not run a competing trial timer or grant paid roles on its own.

One workstream owns this whole lifecycle: Commerce and cappers, in
[`docs/mission/plan.md`](../mission/plan.md) section 3.

## 2. Products

| Product | Terms |
| --- | --- |
| Trial | $1 for seven consecutive days of full VIP. **It never renews or charges again automatically** |
| VIP | $49.99 a month |
| VIP+ | Not on sale. Griff sets the price after its value is proved |
| Black Label | Not on sale. Scope and price are deferred |

Set the trial up as non-renewing. Don't create a renewing trial and rely on the member, or on us, to cancel
it. If Whop can't sell a non-renewing $1 trial, stop and take the options to Griff.

## 3. What must happen

| Event | Required result |
| --- | --- |
| Trial bought | Trial role and full VIP access. No VIP+ access |
| Trial ends | Paid access ends, whether or not the member is online. No charge. History is kept |
| VIP bought, including during a trial | VIP access without a gap. The trial's end doesn't remove it |
| Upgrade to VIP+, once it is sold | VIP+ access without losing VIP. Any price difference is shown first |
| Renewal | Access continues |
| Cancelled | Access lasts to the end of the paid period, then ends |
| Payment fails | Whop's retry rules apply. If it still fails, access ends |
| Refunded or payment reversed | Access ends as the refund terms say |
| Member leaves and rejoins Discord | Access matches what they have paid for |
| Holds an old role as well | The old role gives no paid access |

An expired or unclear membership gets no paid access. Support must stay reachable for someone who has lost
access by mistake.

Commitments already made to existing members are kept. Changing one needs Griff.

## 4. Records and reconciliation

- Compare Whop's active memberships with Discord roles and our `member_tiers` records. A change made while
  the bot was offline must be found, not lost.
- A mismatch goes to an operator with the reason. Don't quietly grant access to fix it.
- Keep payment amounts and statuses in Whop. Copy only what access and support need. No card data, ever.
- Customer data never goes into this repository, logs or proof files.

**Known defect:** our hourly trial job doesn't end access today. It can't change a record that already has an
end date, and it doesn't remove the Discord role. Issue #1752 covers early removal only. **Whether Whop
removes the role itself is unverified.** Check that first, then fix what is left.

## 5. Referrals and capper attribution

- Use Whop's referral and affiliate tracking. Don't build another.
- Record which capper or member brought in a purchase, from Whop's own record.
- That record may be used as evidence for capper compensation. It doesn't calculate or pay anything. See the
  [capper onboarding contract](../05_operations/T1_CAPPER_ONBOARDING_CONTRACT.md) section 8.

## 6. Customer terms

Before payment, the buyer must see the price, length, renewal, cancellation, refund terms and support
contact in plain words. The website, Whop and Discord must say the same thing.

**Open, for Griff:** the refund rule, whether someone can buy a second trial, and what happens to the rest
of a trial when someone buys VIP early. The trial doesn't go on sale until
these are answered, and nothing is promised about them before then.

## 7. Acceptance

Prove each of these with a real account and Whop's own record. Griff approves any real purchase first.

- [ ] Existing Whop products, prices, roles and referral settings are listed and compared with section 2.
- [ ] A $1 trial opens every VIP area and no VIP+ area.
- [ ] After seven days, access is gone in channels, commands and direct messages, and there is no second
      charge.
- [ ] A trial member who buys VIP keeps access without a gap.
- [ ] Cancelling, a failed payment and a refund each end access when the terms say.
- [ ] Someone who leaves and rejoins gets only what they paid for.
- [ ] An old or extra role gives no paid access.
- [ ] A mismatch between Whop, Discord and our records is found within a day (proposed) and shown to an
      operator.
- [ ] One referral is followed from link to payment.
- [ ] A support request from someone without access is answered.
