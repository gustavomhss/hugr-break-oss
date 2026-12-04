# HuGR Break — design verification

Design review checkpoint, 3 December 2026 (São Paulo).

## Runtime baseline

Reference: `gustavomhss/hugr-break-oss` at `1b9fa81aab21822d4f68a5737d80ce4860759a88`, the head of draft PR #1 when this proposal was prepared. The implementation was not modified by the design work.

The handoff's `suite-consumer` fixture was installed, built and executed on Linux x64 with Node **24.22.3** before the interface was designed. The baseline GitHub Actions run **47244730531** was reconciled as successful on Node 24.22.3 and 26.14.0. The two existing focused integration files `tests/test-ui.test.ts` and `tests/test-suite.test.ts` also passed locally: **2/2**, exit 0.

The seven normal experiment captures, discovery, controlled cancellation, rules and original CLI replays are preserved in `site/evidence.json` (or `evidence.json` beside the hosted page). The larger suite is explicitly synthetic.

## Browser checks of the proposal

Verified in Chrome against the actual static implementation:

- First use → discovery → original file/group/case identities.
- Pointer drag: **Disco cheio → Checkout** selects the group and applies the condition without starting execution.
- Equivalent clicks; keyboard search, selection and application with Enter; retained focus after applying a condition; Ctrl+Enter starts the run.
- Group result: suite failed, 9 passed / 2 failed, 2/3 selected test bodies received the condition, both in `other.json`.
- Case result: rename without an exact target, suite passed, 1/1 hit in `order.tmp`.
- Save → named rule → JSON disclosure → downloaded `break.fault.json` → CI instructions.
- Desktop cancellation: requested → stopping → interrupted; coverage is not evaluated.
- Mobile interaction at 320 px: test selection, condition application, execution, cancellation and terminal state. Cancellation was moved to the run header so it remains immediately reachable.
- 390 px result: suite verdict, injection coverage, hit path, raw output disclosure, repeat and save actions remain accessible.
- No horizontal overflow in the checked 320 px frame: the document scroll width matched its client width (305 px after the desktop browser's scrollbar).
- Large-suite file pagination followed by discovery correctly returns to the original file. Page indices and pending condition are reset.

The interactive proposal plays captured output more slowly for review. It does not run a visitor's project or dispatch GitHub Actions.

## The downloaded proposal rule was replayed by the real CLI

The file actually downloaded through the browser is preserved at `site/verification/browser-downloaded-rule.json`. Its identity is:

```json
{
  "selection": {
    "file": "orders.test.mjs",
    "names": ["Checkout", "save an order"],
    "kinds": ["suite", "test"]
  },
  "fault": {
    "kind": "before-error",
    "id": "rename",
    "operation": "rename",
    "code": "EIO"
  }
}
```

Using the built reference CLI from the handoff fixture directory:

```sh
node "$break_reference/dist/cli.js" test --fault "$downloaded_rule"
```

Observed result: **exit 0; 11 passed, 0 failed; one confirmed rename/EIO hit on `order.tmp` in `Checkout > save an order`; output contains `EIO: previous order preserved`.** This verifies compatibility of the proposal's actual browser export with the existing runtime, independently of the preview animation.

## Independent review and corrections

The independent semantic and interaction review found and drove corrections for:

1. Viewing historical runs during an active execution could replace the active result object. Navigation and conflicting actions are now guarded until the execution ends.
2. Undo after dropping onto another target could lose the previous exact file filter. A single pre-mutation snapshot now restores the whole draft.
3. Rerendering a chosen condition could lose keyboard focus. Persistent focus keys and dialog opener/fallback handling were added.
4. Distinct captured scenarios could resolve to the same deep link. Every captured run now maps to its corresponding state, and capture lookup uses file + name segments + kinds.
5. Returning from a later large-suite page could leave the original tree empty. Discovery resets pagination, search and pending assignment.

## Limits of this checkpoint

- This is a **design proposal**, with a functional static interaction model. It has not replaced `src/test-ui.html` or changed the runtime API.
- Per-case outcomes and the identity of non-hit cases are not invented. Aggregate test totals are read from the captured reporter output.
- Cancellation evidence was obtained with a controlled slow process. The UI explicitly distinguishes that state example from a receipt for the currently displayed selection.
- Discovery failures, missing script, no recognized identities, stale revision and disconnected session are illustrated recovery states, not claimed live failures of the handoff fixture.
- The supplied GitHub Actions YAML is a reproducible configuration for review. This delivery did not dispatch that new workflow. It uses sibling checkouts for the consumer and the pinned Break runtime.
- No new accessibility conformance certification or full production-browser matrix is claimed. The stated keyboard and viewport paths were directly exercised.

## References

- [Issue #2](https://github.com/gustavomhss/hugr-break-oss/issues/2)
- [Functional draft PR #1](https://github.com/gustavomhss/hugr-break-oss/pull/1)
- [Exact baseline CI](https://github.com/gustavomhss/hugr-break-oss/actions/runs/47244730531)
- [Handoff](https://github.com/gustavomhss/hugr-break-oss/blob/e155d60e3f3432bf34e5fc09c1c1abf514707acb/README.md)
