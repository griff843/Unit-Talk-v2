# Whop Membership Lifecycle Contract

| Field | Value |
| --- | --- |
| Owner | Griff for prices, terms and refunds; the Commerce and cappers workstream for proof |
| Status | Takes effect when Griff approves the merge. Founder decisions of 2026-12-16, GitHub issue #1747 |
| Scope | Purchase, trial, renewal, upgrade, cancellation, refund, role removal and referrals |
| Tiers and promises | [`MEMBERSHIP_PRODUCT_CONTRACT.md`](MEMBERSHIP_PRODUCT_CONTRACT.md), whose section 9 item 4 requires this contract |
| What is proved today | [`COMMERCIAL_FEATURE_LEDGER.md`](COMMERCIAL_FEATURE_LEDGER.md) section 2.4 |

This contract changes nothing in Whop, Discord or production. Whop settings, prices, secrets, refunds and
live purchases stay with Griff.

## 1. Who decides what

| System | Decides |
| --- | --- |
| **Whop** | Payment, trial end, renewal, cancellation, failed payment, refund, paid Discord role and referral tracking |
| **Discord** | What a role can see and do |
| **Unit Talk** | Sets the products up in Whop, and reads the Discord role where our own features need it |

Use Whop's own feature wherever it is enough. Build something only after a check shows that Whop can't do
it. **Whop handles ending member access, and we don't repeat what Whop already does** (Griff, 2026-12-16, in the
PM session). So Unit Talk must not run its own trial timer, or add or remove a paid role. Two systems must never
manage the same role.

One workstream owns this whole lifecycle: Commerce and cappers, in
[`docs/mission/plan.md`](../mission/plan.md) section 3.

## 2. Products

| Product | Terms |
| --- | --- |
| Trial | $1 for seven consecutive days of full VIP. **It never renews or charges again automatically** |
| VIP | $49.99 a month |
| VIP+ | $99.99 a month (Griff, 2026-12-16). A price doesn't mean its features are built: see the [ledger](COMMERCIAL_FEATURE_LEDGER.md) |
| Black Label | Not on sale. Scope and price are deferred |

Set the trial up as non-renewing. Don't create a renewing trial and rely on the member, or on us, to cancel
it. If Whop can't sell a non-renewing $1 trial, stop and take the options to Griff.

**Seen in Whop on 2026-12-16** (read only, nothing changed):

- Trial: $1, one-time. Access ends after seven days.
- VIP: $49.99 a month. VIP+: $99.99 a month.
- VIP and VIP+ each have their own Discord app. Each app gives one role and is set to remove it at the end.
- Trial shares VIP's product and role today. It still needs its own, so that a trial ending can't take VIP away.

## 3. What must happen

Whop and its Discord connection do all of this. Our part is to set it up correctly.

| Event | Required result |
| --- | --- |
| Trial bought | Trial role and full VIP access. No VIP+ access |
| Trial ends | Paid access ends, whether or not the member is online. No charge. History is kept |
| VIP bought, including during a trial | VIP access without a gap. The trial's end doesn't remove it |
| Upgrade to VIP+ | VIP+ access without losing VIP. Any price difference is shown first |
| Renewal | Access continues |
| Cancelled | Access lasts to the end of the paid period, then ends |
| Payment fails | Whop's retry rules apply. If it still fails, access ends |
| Refunded or payment reversed | Access ends as the refund terms say |
| Member leaves and rejoins Discord | Access matches what they have paid for |
| Holds an old role as well | The old role gives no paid access |

An expired or unclear membership gets no paid access. Support must stay reachable for someone who has lost
access by mistake.

Changing a published commitment to members needs Griff.

## 4. Our part

- **Set up** the products, prices, roles and referral settings in Whop.
- **Read the Discord role** where our own features need it, such as commands. An unclear role gets no paid
  access.
- **Confirm before launch** that a trial gets its role, then loses it when the trial ends (section 7). Whop
  must keep access and payment in step. We don't build or run our own reconciliation.
- When a member reports wrong access, support looks in Whop. Whop's record decides.
- Keep payment amounts and statuses in Whop. No card data, ever. Customer data never goes into this repository,
  logs or proof files.

**Candidates to retire.** Our trial clock, `computeTrialEffectiveUntil`, and the hourly `trial-expiry` job in
`apps/api/src/trial-expiry-service.ts` repeat Whop's work. Neither adds or removes a Discord role. Remove them in
their own change, **only after the trial end, early VIP and role removal points in section 7 are matched**. Until then, don't extend or repair them. The `member_tiers` table is a copy for records, not a
source of access.

## 5. Referrals and capper attribution

- Use Whop's referral and affiliate tracking. Don't build another.
- Record which capper or member brought in a purchase, from Whop's own record.
- That record may be used as evidence for capper compensation. It doesn't calculate or pay anything. See the
  [capper onboarding contract](../05_operations/T1_CAPPER_ONBOARDING_CONTRACT.md) section 8.

## 6. Customer terms

Before payment, the buyer must see the price, length, renewal, cancellation, refund terms and support
contact in plain words. The website, Whop and Discord must say the same thing.

**Refunds** (decided by Griff, 2026-12-16):

- No refund on the $1 trial.
- No refund for part of a month.
- Billing mistakes and double charges are refunded.

**Trial rules** (decided by Griff, 2026-12-16):

- One $1 trial per person, using whatever limit Whop offers. We add no tracking code of our own. How well Whop
  can enforce this is **unverified**: no limit was found for a one-time purchase (section 7).
- Buying VIP during a trial starts VIP right away. Leftover trial days aren't added.

The sale waits for section 7 and the launch gate.

## 7. Acceptance

**Griff reports that Codex has already tested Whop extensively (2026-12-16; results not located).** Match each point below to those
results first, and don't repeat a test. Only a point with no result gets a test, with a real account and Whop's own
record. Griff approves any real purchase first.

- [x] Whop's products, prices and roles are read and compared with section 2 (2026-12-16). Trial still needs its own
      product and role.
- [ ] Referral settings are compared with section 5.
- [ ] Whop's limit of one trial per person is set, and how well it works is checked and written down.
- [ ] One $1 trial, from start to finish: it gives the trial role and full VIP access, with no VIP+ area. After
      seven days Whop removes the role, channels and commands are closed, and there is no second charge.
- [ ] Buying VIP during a trial starts VIP right away and leaves no gap in access. VIP stays when the trial ends.
- [ ] Someone who leaves Discord and rejoins gets only what they paid for.
- [ ] An old or extra role gives no paid access. This depends on our Discord setup, not on Whop.
- [ ] Whop's settings for upgrades, cancellation, failed payments and refunds match sections 3 and 6.
- [ ] Our trial clock and hourly job are retired, or confirmed not to touch any role.
- [ ] One referral is followed from link to payment.
- [ ] A support request from someone without access is answered.
