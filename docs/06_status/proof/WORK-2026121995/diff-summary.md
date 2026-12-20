# WORK-2026121995 | Preflight baseline reuse

The committed work order now supplies the T2 lane type when it passes the required checks. A flag may veto reuse. It cannot grant it. Only governance, hygiene, verification and delivery-ui qualify. T1, T3 and tracker-backed rules are unchanged.

Missing setup (PE1 infrastructure error or PE3/PE4 failure) skips PB1 and PB2 for repo-owned T2 work. The failure still blocks admission and removes any older token outside dry runs. Only a passing verdict can save a cache.

The tests extend the existing baseline harness. No existing assertions were relaxed. The first admission at a new commit still requires a full baseline. The canonical preflight spec must be updated before merge.

## SHA Binding

Merge SHA: b49f8b36f7b44590ee8f3d5245221794bc4ce835
PR: https://github.com/griff843/Unit-Talk-v2/pull/1989
