# Bracemark source security review, December 2026

Prepared 10 December 2026. The review is ongoing and its coverage is partial. This report describes the state on that date and is not revised afterwards; a later review gets a report of its own, listed in [the index of reviews](README.md). The [November report](2026-11-20-source-review.md) stays as the record of what was known then.

This report summarises the third round of an AI-assisted review of selected source security boundaries, at [source revision 2e600e0](https://github.com/stxapps/bracemark-monorepo/tree/2e600e0aaa93b4dfeacedf7c4d30ec21fd7eeba4). It covers two areas: how the apps read the markup of a page the owner saves, and how big an image they let a decoder open; and the changes since November to how a session ends, how an account is created, and how search reads the library. It also says what the release of 8 December carries. It is not a whole-product audit, an external audit, or an assessment of the deployed service.

## Results and their limits

The saved decisions have not changed since October. No record was added, re-decided, or closed.

| Latest saved decision | Distinct records | Meaning                                                                                                                |
| --------------------- | ---------------: | ---------------------------------------------------------------------------------------------------------------------- |
| Confirmed             |                4 | Historical source-review findings with a recorded consequence and an overall severity of low                           |
| Needs validation      |               19 | Source-grounded hypotheses whose decisive runtime, deployment, or policy facts remain unresolved; no severity assigned |
| Rejected              |                5 | The particular proposed security claim was not supported by its review; no severity assigned                           |

These counts are decisions about particular claims. They are neither a count of currently open vulnerabilities nor a measure of product coverage.

Nothing found in this round is a new record. A record is a claim that someone with less trust than the account’s owner could cross a boundary: another account, the server, or a page the owner visits. One kind of input in this round does come from someone else: the markup of a page the owner saves. What it could do is described below. It reached no other account’s data and no code ran. Its effects were on the owner’s own device and library: time on the phone’s main thread, memory a decoder could be asked for, and, in two cases, which image the owner’s library stored as a page’s preview. The three problems found in how sessions end and how search draws a locked list need either another of the owner’s devices, the owner’s password, or the owner’s own device in hand. We report these as engineering problems with a stated consequence. That is not a claim that they are harmless.

## Method and attribution

The method is the one in the earlier reports. We adapted [Cloudflare’s security-audit skill](https://github.com/cloudflare/security-audit-skill) for focused source reviews; Cloudflare did not conduct this review or certify Bracemark. A session we direct reads a change set and states what it would have to find. A separate agent, starting from a fresh context with the earlier review and the changed source, reviews it and is not told the expected answer. Fixes are made by an AI agent under our direction, or by us, and are then rechecked the same way.

This round had three separate reviews of the markup work (the code as released, our fixes to it, and our fixes to those), and one of the changes since November to sessions, account creation, and search. We also read every other change between the revision the last of the markup reviews read and the pinned revision.

The first markup review recorded that its reviewing agent ran on Claude Opus 5.5, and the session that read this round’s later changes, and the agent that reviewed them, ran on Claude Opus 5.5. The other two reviewing agents did not record which model they ran on, so we do not name one. A model name is not evidence of coverage or accuracy.

## Evidence boundary

Decisions rest on reading source and on running our own code on a development machine, in a separate copy of the source: the repository’s unit tests, small probes written against the same functions, fuzzing, a comparison with a reference HTML parser, and mutation tests. Timings for the mobile apps were taken with the JavaScript engine the mobile apps run on (Hermes), on an Apple M1 laptop; a phone may be slower. One check ran the mobile app on an iPhone simulator. The reviews did not touch production, staging, a production credential, or real users’ data.

Nothing in this report has been retested on a physical device or against a running deployment. A probe shows what a function does with a given input; it is not a test of a deployed service or of a device.

## Reading a page’s markup

### The boundary

To show a link, the apps read the page it points to for a title, an image, and a site icon. The mobile apps fetch the page themselves and read up to the first 1 MiB of its markup. When the owner captures a page whose title or image changed after it loaded, the capture code fetches the page’s own address again and reads that markup instead. The release of 25 November brought one shared scanner that both now use ([`scan-meta.ts`](https://github.com/stxapps/bracemark-monorepo/blob/2e600e0aaa93b4dfeacedf7c4d30ec21fd7eeba4/packages/shared/src/html/scan-meta.ts)), added the second fetch ([`page-meta.ts`](https://github.com/stxapps/bracemark-monorepo/blob/2e600e0aaa93b4dfeacedf7c4d30ec21fd7eeba4/packages/web-react/src/lib/page-meta.ts)), and added a check that reads an image’s dimensions from its header before any decoder opens it ([`header-size.ts`](https://github.com/stxapps/bracemark-monorepo/blob/2e600e0aaa93b4dfeacedf7c4d30ec21fd7eeba4/packages/shared/src/image/header-size.ts)). The markup is written by whoever runs the page, and on many pages partly by its visitors. The question was what that markup could do.

### What the first review found

The first review read the code as released.

- **The second fetch held.** It goes only to the page’s own address; a redirect, an error, or a response that is not HTML is refused; it is capped in size and time, and the app’s own timer contains a page that stalls it.
- **The scanner was linear, but slow on a phone’s engine.** A hostile 1 MiB page held the JavaScript thread for about half a second per scan, and the mobile preview scanned such a page twice: about one second, on top of 1.6 to 1.9 seconds spent decoding the page’s text, which predates the scanner. The code it replaced took about 10 ms on the same input.
- **The scanner read text as tags.** When a page’s head named no preview, the scanner looked through the rest of the page, and it found preview tags inside places a browser treats as text: a text box, a template, a comment, an attribute’s value, and others. So someone who can post raw markup on a page the owner saves, in a comment for example, could choose the image the owner’s library stores as that page’s preview, and with it the address the app fetches the image from. The review reproduced this for five kinds of place.
- **The size check missed two kinds of image.** An animated GIF was sized by its canvas only, so one claiming a 1 by 1 canvas with a 20,000 by 20,000 frame passed. Site icons, up to 512 KB, never met the check at all. On our Mac, a 48 KB icon claiming 20,000 by 20,000 pixels made the system’s image decoder use 2.6 GB. What a phone does with either is not observed.

It also found nine statements in our comments and design notes that claimed more than the code did, and 19 of 47 mutants that no test caught.

### What we changed, and the second review

We made the scanner read the way a browser’s tokenizer does, so that text is text; walked each tag once; sized every frame of a GIF; and sized site icons wherever one is stored. We stated that the worst hostile page now cost about 0.24 seconds.

A separate agent rechecked the fixes against a reference HTML parser. The fixes closed fourteen cases of text read as tags, the GIF walk was safe, and every place an icon is stored now checked it. It did not hold everywhere:

- **A value cut by the cap still became tags.** If a quoted attribute value was cut by the 1 MiB limit, the scanner guessed where the tag ended, and visitor text inside a long attribute could again become a preview tag. The review forged a preview image this way. This predates our fixes.
- **Our figure was low.** The worst hostile page took about 0.5 seconds, not 0.24, because a page that names no preview was still scanned twice.
- **Icons already cached were not covered.** The check applied to icons stored after it, not before.

It found twelve statements that claimed too much, several of them ours from the fixes it was checking, and nine surviving mutants that mattered.

### What we changed again, and the third review

A quoted value that never closes now ends the read, so the scanner never guesses. Tag names compare by ASCII letters only, so a look-alike character cannot make a tag. A page’s body is read on from where its head ended, so no page is scanned twice. A cached icon that fails the check is treated as missing on the web on every read, and the mobile apps recheck their cached icons once, the first time the new version starts.

A third agent rechecked the result:

- The read never guesses. The value the second review forged now reads as the reference parser reads it, and over 27,000 pages built around the read’s limits, the quick first read and the full read never disagreed.
- Reading on from the head is exact: over 30,000 generated pages, no difference from scanning the whole page. Compared with our first round of fixes, about 2,600 of those pages now read as a browser would that did not, and about 570 give up a field, all of them reading less than a browser would, not more.
- The worst hostile page took about 0.33 seconds to read and 0.78 seconds including decoding, again a little more than our own figures.
- One gap: the mobile recheck walked the database’s icon rows, so an oversized icon file left without its row, for example by a wipe interrupted between the two, was never checked. We changed the recheck to walk the icon files themselves. That fix and the tests that came with it were checked by us and on an iPhone simulator, where planted oversized icons were dropped on first launch and a real one was kept, but not by a separate agent.
- One difference left: inside an SVG or MathML element, a few element names change how a browser reads what follows, and a comment opened there can hide a preview tag from the browser but not from the scanner. We have described it and not fixed it.

It also found nine statements that claimed too much, which we corrected, and eleven surviving mutants that mattered, which we then caught with new tests.

### What is left

The scanner still reads a few rare shapes differently from a browser. Each is listed, with what it costs, in [the design record](https://github.com/stxapps/bracemark-monorepo/blob/2e600e0aaa93b4dfeacedf7c4d30ec21fd7eeba4/docs/link-extraction.md) under _what the scanner still reads differently_. None lets a page run code or reach anything beyond the preview of the page itself. A GIF with no end marker, or with padding between its blocks, is now refused, a small honest loss.

## Ending a session, creating an account, and searching

A separate agent reviewed the changes since November that decide when a device wipes its library, how an account is created when the first answer is lost, and how search reads a library with locked lists. It read the source at the pinned revision and ran our tests, scratch tests, and mutation tests in a separate copy.

### What held

- **The wipe a server can trigger.** A device wipes its copy of the library when the server says its session was revoked. New: while this device is signing out or deleting the account itself, that answer is labelled as its own sign-out, not as a sign-out from another device. The review found that the label is all this changes. The wipe still happens, for the right account, and every such window closes. Mutation tests that removed the wipe, widened the window, or left it open were caught.
- **Creating an account when the answer is lost.** Our server writes an account before it issues the first session, so a request can fail after the account exists. The app now asks whether the username’s password record is the one it just sent and, if so, signs in with an ordinary signed request. The review found that this sign-in goes through the same route and checks as any other, that nobody else can make it succeed, and that the server’s retry of a dropped database write mints a fresh session each time, so a write that landed unseen leaves a session no one holds.
- **Locked lists in search.** Every read path, including the new search that reads a library in chunks and lets the mobile app’s screen update between them, leaves out the links of a locked list. A read started before a lock changed is discarded. The moved search code is identical to the old.
- **The validation library update.** Over 54,800 generated inputs to 137 of our request schemas, the old and new versions accepted and rejected the same inputs and produced the same results. Only error messages differed. That is a sample, not a proof.

### What did not

| Problem                                                       | Consequence                                                                                                                                                                                                                                                                                                                                                                           | Where it is                                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| A refused deletion can look like a deletion                   | If another of the owner’s devices had already signed this one out, the server refuses the delete request as a revoked session before deleting anything, and the device wipes. Because the delete was in flight, the wipe is labelled as the owner’s own and lands where a real deletion lands. The account and its encrypted data remain, and the owner has reason to think them gone | Never released; fixed before the change that caused it shipped: see below                                      |
| A locked list’s links stay on screen until the new read lands | When a list locks while a view shows its links, by hand or when the mobile app relocks after a minute in the background, the old rows stay drawn, and can be tapped, until the read without them finishes. During a search of a large library on mobile that can be a few seconds                                                                                                     | The search part is in the 8 December release; the rest predates it. Fixed after the pinned revision: see below |
| A sign-in can race a deletion for longer                      | A sign-in that passes its check just before the account is deleted can still be issued a session after the deletion revokes them all. The retry of a dropped write widens that gap while the database is failing. Only someone holding the account’s keys can do this                                                                                                                 | In the 8 December release; the gap predates it                                                                 |

The review also found three statements in our comments and design notes that claim more than the code does, about the deletion window, about what a missing password record means while the server is still writing, and about locks; it could not check a fourth, a comment about how our database provider retries queries, and that no unit test would fail if the lock filter were removed from the new search; only end-to-end tests cover it.

We fixed the refused deletion after the pinned revision, before the change that introduced it reached a release. A deletion’s window now counts as the owner’s own only once the server has answered that it deleted the account. A revoked-session answer that arrives before that waits for the deletion’s answer, then wipes, labelled as a deletion only if the deletion succeeded. Every way out of the deletion, a refusal or the app’s own time limit included, releases a waiting answer, so the wipe is delayed by that one request at most and never skipped. New tests cover a refused deletion and a successful one, and a mutation test that removed the wait, the answer, or the release was caught each time. The design record’s statement about the window was corrected with it. This fix was checked by us and by those tests, not by a separate agent. We then fixed the second problem the same way. The links screens render a held page and replace it only when a read for the current view lands; they now drop a newly locked list’s rows from that page in the same update that locks it, lower the pinned count by any pinned rows removed, and show the total as unknown until the new read lands. It only ever removes rows. A test on each platform locks a list while the new read is held back and checks every update after it, and new tests on both platforms search under an excluded list, the unit test the review found missing. The two statements about locks were corrected with it. This fix too was checked by us and by those tests, not by a separate agent.

We also corrected the statement about a missing password record: one read while the server is still writing can come back before the record lands. The fourth statement, that our database provider retries read-only queries on its own and never a write, matches the provider’s published documentation, so it stays. Still open: the race between a sign-in and a deletion.

## Other changes we read

- **The mobile apps store pulled changes in batches** of up to 96 records. Each batch still checks the account it belongs to and skips a record with a local change waiting, and no batch outlives the pull, a sign-out, or a delete of all data. One failed batch now fails up to 96 records’ downloads rather than one; the next sync fetches them again.
- **The iPhone share sheet** now starts the way the app does, and its network rules match the app’s: no plain-HTTP exception for one host, plain HTTP allowed only to the local network. This is not yet in a release.
- **Dependencies:** the library that validates every request our API accepts moved from one 4.x version to a later one, along with the tooling that builds and deploys our servers. We have not read those libraries’ changes. This is not yet in a release.
- The rest of the changes are layout, settings for how links look, wording, measurements, end-to-end tests, and articles.

## What is in each release

On 8 December we deployed the web app, our API, and the link-extraction service, and sent Android and iOS updates to their stores, all built from one revision. Every markup fix above is in that revision. Each mobile update reaches a device once its store approves it; until then the apps there carry none of this round’s fixes. The Safari extension on Mac was built after the fixes and carries them. The browser extension for Chrome, Firefox and Edge is still the version of 25 November: its capture still reads a re-fetched page with the first version of the scanner, so the ways that version read text as tags, described above, remain there until its next update.

Which commit each deployed service and each store build carries is recorded by a tag on that commit in the source repository, made when it ships: `web/`, `api/` and `extractor/` for a deploy, `android/` and `ios/` for a mobile store release, and `chrome/`, `firefox/`, `edge/` and `macos/` for the extensions. The 8 December release is built from an earlier revision than the one this report pins. Nineteen later commits are in no release yet, among them the delete-account and account-creation changes and the dependency update described above. The sign-out label, the server’s retry, and the new search are in the release.

Our first iOS version went live on the App Store on 26 November. It predates the November round, so it has neither the cleanups that round reviewed nor their fixes, and it deletes nothing by absence. We did not tag the commit it was built from, so we cannot say which of October’s fixes it carries; every later build is tagged.

A correction to the November report: it says we deployed on 20 November. Our deploy tags record 21 November (UTC).

## Unresolved work

The 19 needs-validation records are not low-confidence confirmed vulnerabilities. They remain unresolved because a specific fact could change the decision, and this round decided none of them again. The October report’s list of missing evidence still applies, and so does the November report’s list of open facts.

Of the three problems found in sessions and search, two are fixed after the pinned revision, along with the three statements and the missing unit test; the race between a sign-in and a deletion is open.

Open facts that need a device or a deployment:

- How much memory a phone’s image decoder takes for an oversized icon or GIF frame of the kinds above, had the check not refused it.
- How long the mobile apps’ first-launch recheck takes with thousands of cached icons.
- How the scanner’s timings compare on a low-end phone.
- Whether a database write our server reports as dropped can have landed.

## Next evidence

The next evidence has to be a build with these changes in it, run by us on a device or against staging with test accounts. Repeating source questions cannot settle device behaviour, provider limits, or real interleavings. Any resulting decision, fix check, or retest should state its revision, platform, scope, and remaining limits.

No completion date is asserted here. This work is not an external professional audit, and we have not commissioned one.

## What you can check

The [source repository](https://github.com/stxapps/bracemark-monorepo) is public. You can read the mechanisms described here at the revision linked above. Source review does not prove which build was served to your browser or installed on your device, and this report does not establish release provenance or effective deployment settings.

If you find a security issue, please follow the [security reporting policy](https://github.com/stxapps/bracemark-monorepo/blob/2e600e0aaa93b4dfeacedf7c4d30ec21fd7eeba4/SECURITY.md) and contact [security@bracemark.com](mailto:security@bracemark.com). Send vulnerability details privately rather than opening a public issue.
