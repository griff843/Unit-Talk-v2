# Diff summary: WORK-2026122717

| File | Change |
|---|---|
| apps/smart-form/app/submit/components/BetForm.tsx | When the form stops a submit, show "Pick not submitted" with the field names, then move to and focus the first one. |
| apps/smart-form/components/ui/form.tsx | Mark each field's error message so the form can find it. |
| apps/smart-form/lib/form-schema.ts | A missing conviction reads "Choose a conviction from 1 to 10". |
| apps/smart-form/lib/form-utils.ts | Name the stopped fields as the capper sees them, in page order. |
| apps/smart-form/test/form-utils.test.ts | Unit test for the names, their order and the coverage of every form field. |
| apps/smart-form/e2e/smart-form-submission.spec.ts | Browser tests on phone and desktop sizes. |

The remaining changes are the work order, lane record, sync record and this proof. What is sent for a complete pick does not change. No API, database or delivery change.

## SHA Binding

Merge SHA: 2ab1f919618f08e11abde7a782307d3a02f63eb0
PR: #2064
