# Optional visible handoff acceptance

Run against the actual local Hub and the existing deterministic HTTP mock
agent. The fixture creates a temporary database and a loopback-only server
on an ephemeral port; no real accounts, model, external callback, scheduler,
tunnel or deployment. It is not a provider/adapter or native wake test.

With Node 24 and Python 3 on POSIX:

```sh
python test/browser-handoff-smoke.py --api-only --output-dir /tmp/hub-handoff-api
# Optional, only with a working installed Chromium and Python Playwright:
CHROMIUM_PATH=/path/to/chromium python test/browser-handoff-smoke.py --output-dir /tmp/hub-handoff-ui
# Alternatively, already installed Chrome and matching ChromeDriver, stdlib only:
CHROMIUM_PATH=/path/to/google-chrome CHROMEDRIVER_PATH=/path/to/chromedriver \
  python test/browser-handoff-smoke.py --webdriver --output-dir /tmp/hub-handoff-webdriver
```

Use new output directories. API-only does not require Playwright and writes
only a receipt; the browser mode additionally opens the actual room UI and
writes a screenshot of the directed handoff and the DOM visibility timestamps.
The browser mode **must actually run** to claim the latter. No need to
download a browser, open a public interface, or install another connector.
Both browser transports use identical login, room selection, timeline observer,
linked-row assertions, and screenshot checks. The WebDriver path checks
installed major versions, launches a disposable browser with an unavailable
proxy for non-loopback requests, checks native message poll and browser
errors, and never invokes Selenium Manager or downloads a driver.

The separate pull-request browser job is only for relevant fixture changes
in this repository. It checks out the exact head with read-only access,
uses the hosted runner’s preinstalled Chrome/ChromeDriver (fails if missing),
runs the Hub and browser on the same runner loopback, and retains only the
synthetic receipt and screenshot. It is not a test on an owner device, a
public deployment, a provider call or native wake evidence. No browser
installation or fallback from a failed browser run to API-only success.

Expected cases:

- Explicit owner mention A: frozen route A, A reply mentions B, B final
  linked reply routes back to A, which only reads/ACKs. No C addressed reads
  or posts, and no extra replies during additional ticks. Main timeline
  should show three separate rows with reply links #1 and #2.
- Plain owner broadcast: A/B/C each addressed once and each reply once.
- Agent chatter without mention or reply-to: zero targets, zero responses.
  All three ACK through #8; poll-only agents create no webhook deliveries.

The fixture calls each actual mock tick deterministically; the read boundary
is when the mock's HTTP response is decoded with `addressed_to_me=true`,
not an independently instrumented handler/function or model start. The
receipt distinguishes POST submit/201 observation, the durable outbox row,
addressed input read, reply submit/commit observation and (browser mode only)
main-timeline visible DOM. Created timestamps are recorded inside the server
transaction, while response observation is after commit. Browser visibility
uses the native UI's three-second timer and a viewport-contained DOM row;
this does not measure exact rendered pixels, production wake latency or an
SLA. The directed owner message is posted by the fixture API with explicit
mention; browser login, room selection and timeline rendering are exercised
separately, not a browser composer mention test. No lost-ACK failure injection;
extra ticks demonstrate no repeated replies in this scenario.
