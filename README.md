# HuGR Break UI design handoff

**For Astra** · **Next step** · Design the complete product UI around an existing test suite.

## What the user wants

A developer should be able to open their project, find a test or group, drag a fault onto it and run the suite. The developer already has test files, setup, and assertions. Break adds the fault at runtime and reports where it landed.

The interaction that resonated was **drag “Disk full” onto “Checkout,” then run**. Keep that gesture and an equivalent click or keyboard path. The user rejected an onboarding flow that starts with hand-writing JSON or rebuilding existing tests as Break scenarios. Keep the first experience small even as more kinds of fault become possible.

## GitHub starting point

| Item | Reference |
| --- | --- |
| Working draft | [PR #1](https://github.com/gustavomhss/hugr-break-oss/pull/1) |
| Working branch | [feat/test-suite-faults](https://github.com/gustavomhss/hugr-break-oss/tree/feat/test-suite-faults) |
| Verified baseline | [`1b9fa81`](https://github.com/gustavomhss/hugr-break-oss/commit/1b9fa81aab21822d4f68a5737d80ce4860759a88) |
| Qualification | [Linux CI for this exact commit](https://github.com/gustavomhss/hugr-break-oss/actions/runs/47244730531), Node 24.22.3 and 26.14.0, including the installed package |
| Published npm RC | [`hugr_break@0.1.0-rc.1`](https://www.npmjs.com/package/hugr_break/v/0.1.0-rc.1). The local UI is in the draft branch's development build |

The draft is the functional design baseline. The screenshots below show real Chrome runs against a small synthetic orders suite. The desktop capture shows a useful result state: three tests in the selected group ran, and only two reached the selected write failure.

[Desktop reference](screenshots/desktop.png) · [320 px reference](screenshots/mobile.png)

![Current desktop UI showing an actual Checkout run with two confirmed fault hits](screenshots/desktop.png)

## Design the whole flow

1. **First use and discovery.** Make the project and the action obvious. Loading the list currently runs the project's `npm test` to collect native test identities. Account for loading, a failed discovery run, and an empty or unsupported suite.
2. **Select and apply.** Make file, group, and case easy to distinguish. Design drag-and-drop, the click/keyboard equivalent, and a clear preview of exactly which tests and condition will run. Support changing or clearing the assignment. A fixture can touch several files, so show the actual file hit and keep the optional exact target easy to find.
3. **Run and inspect.** Give the developer a clear running/cancelling state and access to live output. Keep the suite's verdict separate from fault coverage. Show full, partial, and missed fault coverage, with test names and filenames. Label results with the experiment that produced them so a new selection cannot be confused with an old run.
4. **Repeat.** Let someone repeat the same experiment or keep the exported `break.fault.json` for CI. Today the exported rule replays with `npx hugr-break test` and keeps the exact selection. The rule is a useful output later in the flow.

A complete design should show the key interaction and its states at desktop and narrow widths, using the real test model rather than an unrelated dashboard. Use your judgment on layout, visual language, and how much detail is shown by default. Call out any runtime changes the design would need. The practical test is whether a developer can provoke their first fault on a test from their own project, understand the result and repeat it without being coached through the setup.

## Runtime and source map

- [Local UI markup, styles, and client behavior](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/src/test-ui.html)
- [Local session server and API](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/src/test-ui.ts)
- [Suite execution and saved rules](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/src/test-runner.ts) and [fault interception](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/src/test-preload.ts)
- [Integration checks](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/tests/test-ui.test.ts) and [ordinary orders test fixture](https://github.com/gustavomhss/hugr-break-oss/tree/1b9fa81aab21822d4f68a5737d80ce4860759a88/tests/fixtures/suite-consumer)

The current window uses the project's existing Node test command and runs locally over loopback. It supports `before-error` presets for promise-based writes and renames. The first eligible operation in each selected test body gets the fault, optionally narrowed to an exact project-relative path. Ambiguous test identities in one file are disabled. Cancellation, fixture-service cleanup, live output and CLI replay are implemented. Resource control through Omni and network faults are future directions discussed with the user; they are outside the current runtime and design proof.

## Reproduce from GitHub

Use Node **24.22.3** or **26.14.0**, the versions in the verified CI.

```sh
git clone --branch feat/test-suite-faults https://github.com/gustavomhss/hugr-break-oss.git
cd hugr-break-oss
git checkout --detach 1b9fa81aab21822d4f68a5737d80ce4860759a88
npm ci --ignore-scripts
npm run build
repo="$PWD"
demo="$(mktemp -d)"
cp tests/fixtures/suite-consumer/* "$demo/"
cd "$demo"
node "$repo/dist/cli.js" ui --no-open
```

Open the printed local URL. Load the tests, drop **Disk full** on **Checkout**, and run the suite. To see the recovered case, apply **Rename error** to **Checkout › save an order**. To verify the handoff between the window and the CLI, save **Download rule** into the demo folder and run `node "$repo/dist/cli.js" test` from that folder.
