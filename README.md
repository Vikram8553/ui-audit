# ui-audit

A headless walkthrough that grades every screen a signed-in seat can reach, and
fails the ones a human would notice.

`php artisan test` tells you a controller returned 200. It does not tell you the
register page renders grey text at 3.1:1 on a tinted card, that a date field is
22px tall on a phone, or that a sticky bar covers the save button at one width
and not the next. Those faults only exist once CSS, gradients and layout have
resolved in a real browser — so this drives a real browser, follows the
navigation the way a person would, and reports what it found in plain language
with a screenshot of each screen.

```
node bin/ui-audit.mjs --seeds=/dashboard
# -> ui-audit-out/report.md, results.json, shots/, full/
```

## What it catches

Every finding is one of these codes, and the report says which in words a
non-specialist can act on.

| Group | Codes |
|---|---|
| The page is not there | `brokenPage`, `rawDocument`, `pageErrors`, `consoleErrors`, `badResponses`, `missingDocs` |
| You cannot read it | `unreadable`, `lowContrast`, `tinyFont`, `clippedNoTitle`, `zoomBlocked`, `overflowX`, `overflowOffenders` |
| You cannot hit it | `shortField`, `smallTarget`, `focusRing`, `coveredControl`, `stickyCoversControls`, `noPointer` |
| A screen reader gets nothing | `unnamedControl`, `unlabelledField`, `placeholderOnly`, `imgNoAlt`, `headingSkip`, `buttonNoType`, `deadLooksLive`, `bareNumber` |
| It drifts between screens | `radiusSpread`, `shadowSpread`, `emojiIcon` |

The thresholds are published floors, not taste: WCAG 2.2 AA for contrast,
targets and accessible names; Material 3 and Apple HIG for density and touch
size; web.dev Core Web Vitals for layout stability.

## Contrast is measured from pixels

The usual failure of an automated contrast check is that it reads the CSS
cascade and calls a colour pair that nobody ever sees. Here the page is
screenshotted, and the actual surface under each text run is sampled from the
PNG before the ratio is computed. Gradients, images behind text, translucent
overlays and blend modes are graded as the eye receives them.

`--selftest` proves that column: it renders five fixtures with published ratios
— including white on a dark multi-stop gradient, which flattens wrongly under
naive compositing — and the run fails if the checker disagrees with the known
answer.

## Configuration

Environment only, so it drops into CI without a config file.

| Variable | Default | Meaning |
|---|---|---|
| `UI_AUDIT_BASE` | `http://127.0.0.1:8000` | where the running app lives |
| `UI_AUDIT_SEEDS` | `/` | comma-separated routes to start crawling from |
| `UI_AUDIT_MAX` | `120` | page budget for one run |
| `UI_AUDIT_OUT` | `ui-audit-out` | report and screenshot directory |
| `UI_AUDIT_COOKIE` | unset | `name=value` (or JSON) session cookie for the seat |
| `UI_AUDIT_COOKIE_CMD` | unset | command whose last line prints that cookie |
| `UI_AUDIT_SEAT` | `default` | label for the report, also exported to your cookie command |
| `UI_AUDIT_BROWSER` | unset | path to a Chrome/Edge binary; otherwise Playwright's own |
| `UI_AUDIT_PLAYWRIGHT` | `playwright-core` | alternate module specifier to import |
| `UI_AUDIT_LOCALE` | `en-IN` | context locale, which changes number and date formatting |

Flags: `--mobile` (390px pass), `--only=/customers`, `--max=40`,
`--seeds=/a,/b`, `--seat=admin`, `--selftest`, `--flows`, `--clicks=10`.

Nothing is written outside `UI_AUDIT_OUT`, and the session cookie never reaches
a report. The tool does not know how your framework signs a session — you hand
it a cookie, or a command that produces one, which is why it works against
Laravel, Rails, Django or a static build alike.

## Flows mode

`--flows` answers a different question: does the button do anything? It presses
controls that cannot destroy data, checked against a deny pattern list so
destructive submits stay untouched, and reports the ones it skipped as untested
instead of guessing at them. A press is judged by what changed — URL, text, DOM,
overlay count, network — so a click that silently does nothing is named as
`dead` rather than counted as a pass.

## Limits, stated plainly

- The app has to be running. This is not a static analyser.
- It grades the reach of one seat. Run it once per role, because a permission
  change hides screens rather than breaking them.
- It cannot tell you a screen is ugly, wrong for your brand, or asking for data
  nobody should collect. It reports the measurable floor and leaves judgement
  to you.
- Findings are capped per screen per code, so a page with four hundred small
  text nodes yields twelve rows, not four hundred.

## Install

```
npm install
npx playwright install chromium
```

Requires Node 20 or newer. Two runtime dependencies: `playwright-core` and
`pngjs`.

## Where it came from

Extracted from a production Laravel + Inertia + React application I maintain.
The tool carries nothing from it — no models, no route names, no brand strings,
no knowledge of what the screens are for. What it encodes is the set of faults
that repeatedly survived a test suite and got caught by a human eye, turned into
checks that run before the human does.
