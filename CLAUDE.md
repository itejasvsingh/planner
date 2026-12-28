@AGENTS.md

## Deploying

- Vercel deploys `main` to production. The owner wants finished changes pushed straight to `main`
  (no PR needed), after type-checking and running the tests that cover the change.
- Exception: anything that breaks production until new env vars or manual setup exist
  (e.g. secrets in Vercel, Firebase console steps) goes on a branch/PR and the owner is told what to set first.
- The web app is a pre-built Expo export committed under `public/`. After changing `align-native/src`,
  rebuild with `node scripts/prepare-expo-web.js` (needs `align-native/node_modules`) and commit the output.
- Firestore rules deploy automatically from `.github/workflows/firestore-rules.yml` when `firestore.rules` changes on `main`.
- Android APK (Expo project `@itejasv/align-native`, id `3bbcf086-…` in app.json; `owner` must stay `itejasv`):
  `.github/workflows/android.yml` runs on GitHub's runners on every push to `main` that touches `align-native/`.
  If an APK with the same native fingerprint exists (GitHub Release `android-<hash>` or an EAS build) it runs
  `eas update` to the `preview` channel; otherwise it builds the APK on the runner (`eas build --local`) and attaches
  it to a new GitHub Release for the owner to install once. After an OTA update the `refresh-apk` job rebuilds the APK with the same code and replaces
  `align.apk` on that release, so the download always has the latest version (the owner wants every update in the APK file too). Needs the `EXPO_TOKEN` repo secret. Build-time
  `EXPO_PUBLIC_*` values come from the EAS `preview` environment, not `.env`. (EAS Workflows were dropped: the
  free-plan queue held jobs for hours.)
## Data access and sign-in

- Firestore rules are owner-only. The app reaches data only when signed in to Firebase, and email is the only way to sign in (the owner's decision, Dec 2026): a 6-digit emailed code or the account's PIN.
  WhatsApp codes and Google no longer sign anyone in; don't add them back. The custom token's `phones` claim lists the spellings of the number the data is filed under, matched against `ownerId`.
  Never add client writes of `users/<uid>.phone` or rules that allow signed-out access.
- PIN sign-in (`/api/auth/pin`, email + PIN): wrong tries are limited per account (10 in 15 min, 40 a day, on the normalised email) and per IP. Setting a PIN needs a code sent in the last 10 minutes (`app/reset-pin.tsx`
  asks for one in place, without signing out). There are no tester logins any more (`TEST_LOGINS` and `LOGIN_PINS` are unused): testers use an email.
- Email sign-in (`lib/emailAuth.ts`, `lib/emailSend.ts`, `/api/auth/email/{code,verify,link}`): the code is hashed in `auth_codes/em_<hash>` (10 min, 5 tries, rate limits per email/IP and 300 a day overall). Everything is
  keyed by a phone number, so an email gets a stand-in number (`910` + nine digits, `email_identities`/`email_phones`, server-only) the first time. Needs `SMTP_HOST`, `SMTP_PORT` (465 or 587), `SMTP_USER`, `SMTP_PASS`,
  `EMAIL_FROM` in Vercel (Gmail: smtp.gmail.com, 465, an app password); without them NOBODY can sign in. `loginEmail` is the custom claim carrying the email (not `email`, which Firebase reserves).
- Accounts made with a WhatsApp number that have no email yet stay signed in and are asked to add one (`useNeedsEmail` in `lib/linked-email.ts`: Agenda banner, Settings, and Log out is held back). Someone already signed out signs in
  with an email and adds their old number in Settings → Your account: `mergeAccounts` brings the old data back.
- Logging out (`lib/sign-out.ts`) sends unsent changes, revokes this phone's SMS key, stops notifications, deletes saved copies and removes the app lock. App lock (`lib/auth.ts`): salted hash not tied to the number, 4 or 6 digits,
  waits after 5 wrong tries; "Forgot PIN" signs out.
- Adding a WhatsApp number (Settings → Your account; `/api/auth/code` + `/api/auth/verify`, `lib/phoneAuth.ts`, both need a signed-in ID token): for the bot. `mergeAccounts` (`lib/accountLink.ts`) moves everything filed under
  the stand-in number to the real one (planner_items, preferences/budgets, sessions, money_accounts, gmail_links, push_subscriptions, PIN; the real number's version wins on clashes). Only stand-ins are ever merged away. The reply
  carries a fresh custom token for the same uid, because a refreshed token can keep the old number. A number account adds an email via `/api/auth/email/link` (one owned by another real number is refused).
- Server code (API routes, crons, the WhatsApp bot) uses the Admin SDK (`lib/firebase.ts`), which needs
  `FIREBASE_SERVICE_ACCOUNT` (service-account JSON, raw or base64) in Vercel. Server-only collections:
  `rate_limits`, `auth_codes` and anything not matched in `firestore.rules`.
- WhatsApp codes for adding a number: `WHATSAPP_AUTH_TEMPLATE` (approved Meta "Authentication" template with a copy-code button) makes them arrive any time; without it they go as plain messages, delivered only within 24 h of the
  user messaging Align (sending the bot "code" gets one back).
- `npm run test:emulator` runs the rules and sign-in tests against the Firebase emulators (project `demo-align`;
  needs Java). The app can be pointed at the emulators with `EXPO_PUBLIC_FIREBASE_EMULATOR=127.0.0.1` and
  `EXPO_PUBLIC_FIREBASE_PROJECT_ID=demo-align` for local end-to-end runs; never set these for a release build.
- Connected Gmail (`lib/gmail.ts`, `/api/gmail/*`, Settings → Gmail): read-only OAuth; the refresh token is sealed
  with `GMAIL_TOKEN_KEY` (AES-GCM, `lib/secretBox.ts`) in server-only `gmail_links/<phone>`. Only bank senders
  (`lib/bankSenders.ts`, mirrored in the app's Gmail script) are read; alerts go through `lib/emailAlert.ts` +
  `lib/recordTransaction.ts` (shared dedupe with SMS). Gmail/email data must never be sent to Gemini or stored
  verbatim (promised in /privacy). `.github/workflows/gmail-sync.yml` calls `/api/gmail/sync-all` every 15 min
  with `GMAIL_SYNC_SECRET`. Env: `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GMAIL_TOKEN_KEY`,
  `GMAIL_SYNC_SECRET`. The OAuth app is unverified (100-user lifetime cap); test with your own Google account.
- Vercel functions can't require() ESM-only packages (see tests/server-modules.test.cjs); before shipping
  server dependencies, load built routes with `node --no-experimental-require-module`.
- Gmail reads alerts only from the banks the user ticks in Settings → Gmail (`gmail_links.banks` / `extraSenders`; null =
  all of `lib/bankSenders.ts` BANKS); statements and card bills (steps 3–4 of `syncGmail`) come from every known bank plus `extraSenders`, only from the last
  3 months unless the user picks 6 or 12 (`gmail_links.statementMonths`, `statementSince` in `lib/statementAuto.ts`, POST `/api/gmail/statements` `{months}`).
  A statement password is tried on the newest locked statement before it's saved (`checkStatementPassword`, searching Gmail for one if Align has none listed); a wrong one is refused (422) with a try-again message.
  `statementPasswords.<slot>.verified` is set only when it opened a statement (on save or during a sync); the app shows "Password works" vs "not checked yet". Alerts from any bank go through `parseBankEmail` (sentence + labelled rows);
  `recordTransaction` keeps one payment from SMS/email/Gmail/statement once (same ref, or same amount and
  direction ±1 day from another source unless both refs differ) and stores `ref` and `time`.
- Wallet & accounts (`lib/moneyAccounts.ts`, `GET /api/money/accounts`): per card the latest statement
  (gmail_links/<phone>/bills, with `statementDate`), payments (`money_accounts/<phone>/card_payments`) and spends
  since it (transactions with `cardLast4`), and the latest "Avl Bal" per account (`money_accounts/<phone>/accounts`),
  parsed by `lib/accountParse.ts` from Gmail and SMS (many wordings; a currency-less "Avl Bal: 12,345.67" only when it looks like money). The
  Android app's on-device SMS filter (`modules/align-sms/.../SmsForwarder.kt`) also forwards balance-only messages; changing it needs a new APK. `money_accounts` is server-only (catch-all rule).
  The user's card changes live in `money_accounts/<phone>/card_edits/<key>` (`POST /api/money/cards`): name, last4 and
  hidden persist; amounts, due date and paid apply only while `forDue` matches the latest statement; `manual_*` keys
  are cards added by hand. The app's "Paid with" sets a transaction's `cardLast4`.
- Accounts (`GET/POST /api/money/accounts`): `saveBalance` also keeps one balance per day in
  `money_accounts/<phone>/accounts/<id>/history/<YYYY-MM-DD>` (the latest that day; ~90 days returned as `history` for the trend
  line). `account_edits/<id>` (server-only) holds the user's `excluded` tick (left out of the bank total, in `adjustBalances` so
  Overview and Cards agree) and typed bank details (`ifsc`, `accountNumber`, `holder`, shown for copying; never log them).
  A card's optional `limit` is a `card_edits` field that stays across statements (statements don't give it).
- Places: an expense can carry `place` ({lat, lng}, from "Use my location" in the transaction sheet: browser geolocation on web via
  `lib/geo.ts`, `expo-location` in the Android app via `lib/geo.native.ts`) and `placeName`. New expenses are pinned automatically where you are (`lib/auto-place.ts`, from the transaction sheet and quick-add; on by default, switch in Settings, stored on the device as `align_auto_pin`; never throws, no permission = no pin; the user can change or remove it). Named places are saved on the device only
  (`lib/places-store.ts`, AsyncStorage `align_saved_places`); no address lookup. Analysis shows the pins on a map (`components/finance/PlacesMap.tsx`, OpenStreetMap tiles drawn as plain images; only the viewed area is requested, never transactions; pins still show offline). Analysis → "Where you spend"
  groups by place or shop (`lib/places.ts`). Adding `expo-location` changed the native fingerprint, so the Android workflow builds a new APK.
- Net worth (`align-native/src/lib/net-worth.ts`, Money → Overview): ticked bank balances + custom assets − card dues − custom
  liabilities. Custom entries live in server-only `money_accounts/<phone>/net_worth/<id>` (max 50; `POST /api/money/networth`,
  returned as `entries` by `GET /api/money/accounts`). Sharing finances with other people ("Spaces") is deliberately not built.
- Transactions can be `bookmarked` and `excluded` ("leave out of cash flow": still listed, in no total: `isExpense`/`isIncome`
  in `finance-analysis.ts`, overview90, the WhatsApp daily summary). Account balances still count them (the money moved).

- Statement PDFs (`lib/statementAuto.ts`, step 4 of `syncGmail`, `/api/gmail/statements`): the user saves a bank's PDF
  password per kind (sealed with `GMAIL_TOKEN_KEY` in `gmail_links.statementPasswords.<bank>` for account statements,
  `<bank>__card` for credit card statements; never returned); each sync opens
  up to two new statement PDFs, records rows with the same doc ids as manual import (no duplicates) and the closing
  balance. A locked file is retried only after that bank's password changes (`statementTried`). Once open, the PDF decides
  card vs account (`kindFromPdf` in `lib/statementParse.ts`, beats the email's wording, also corrects `statementIndex`) and the
  card/account number; a card statement's own summary is saved as the bill (`parseCardBill` reads label-row/value-row tables like
  HDFC's and co-brand names like "Swiggy"). Statements imported before this are reopened once for the bill only (`statementBillIds6`; the name is bumped whenever bill reading improves, so every statement is reopened once more). Statement summaries
  are read by meaning and position, not per bank (words like total+due, min+due, due+date; wrapped labels; decoys such as previous/current dues skipped;
  min ≤ total; due date within ~2 months): no new bank should need a code change. A statement where nothing credible is found says so in Wallet. Box layouts
  (HDFC) are read by position: `summaryFromItems` in `lib/statementParse.ts` puts "Label: value" lines first in the PDF text.
- Split cashback (`ExpenseSplit.cashback`, set in the split form, `buildSplit` in `align-native/src/lib/splits.ts`): rupees or % of the total;
  'share' lowers everyone's share in proportion (someone who already paid keeps `paid` = what they paid, so the difference shows as owed back),
  'keep' lowers only the payer's own cost (no effect on you when a friend paid).
- Transfers: `expenseCategories.transferMerchants` (payee → Family / Self Transfer) and "self / own a/c" wording
  (`SELF_TRANSFER`) make `recordTransaction` save money-out as type `transfer`, before the duplicate check.
- Suspicious payments are found in the app (`align-native/src/lib/suspicious.ts`, pure): Money shows "payments to
  check" and `SuspiciousWatcher` notifies once per new one; the answer is stored as the item's `review`.
- Wallet → Statements (`components/finance/StatementsCard.tsx`, two parts: `pending` on top only when a password is needed, `list` at the bottom as
  compact tap-to-expand rows with the statement's own summary, spent/refunds/fees and every transaction): asks for missing/wrong PDF passwords inline (StatementPasswords
  `mode="pending"`), searches Gmail for statements at most daily (`statementIndexAt`), and summarises each statement read
  (`money_accounts/<phone>/statements/<msgId>`, written by `syncGmail` step 4) on the phone with `lib/statement-summary.ts` (rules only,
  no AI): spent/received, top categories and shops, biggest, change vs the previous one; the newest card statement shows what's due
  and a per-card "Remind me".
- Live bank balance (`adjustBalances` in `align-native/src/lib/account-balances.ts`): the last balance an SMS/email/statement quoted, then every
  newer transaction on that account (`accountLast4`, or `cardLast4` when "Paid with" names it): spends and transfers out, income in. A new quoted
  balance replaces it (so the two always line up); `applied` counts the newer ones. A card's owed = the unpaid statement + spends dated on or after the statement (`cardLast4`), recounted from the live items: the
  server's `outstanding` already includes the spends it knew, so never add items on top of it.
  Wallet → account → "This month" and every transaction (tap to edit/delete) come from the same items.
- An account whose alerts never quote a balance (slice's): its transactions carry `accountLast4` + `bankId`/`bankName` (from `recordTransaction`'s `bank`);
  Wallet lists it under "Accounts without a balance" and the user types the balance once (`POST /api/money/accounts {setBalance}` → `saveBalance`).
  After that the live balance moves with each later transaction, and any alert that does quote a balance corrects it.
- Push notifications (`lib/webPush.ts`, `/api/push/{key,subscribe,unsubscribe,test}`, Settings → Notifications on web / the home-screen app,
  service worker `push` + `notificationclick` in `scripts/prepare-expo-web.js`): web push, so the iPhone home-screen app (iOS 16.4+, added to the Home Screen) gets
  notifications; the Android app keeps its local reminders. Subscriptions are server-only in `push_subscriptions/<phone>/devices/<id>`. Once a day after
  8:30 am India time each subscribed person gets card dues (cards with reminders on, due within 3 days or overdue) and a task count; it runs from
  `/api/gmail/sync-all` (the 15-minute GitHub workflow), once per day per person (`push_subscriptions/<phone>.lastSent`). Needs `VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY` (and optionally `VAPID_SUBJECT`, a `mailto:`) in Vercel; make them with `npx web-push generate-vapid-keys`, never commit them. Without
  them the app says push isn't set up and nothing is sent.
- Your data (`lib/accountData.ts`, `/api/account/export` and `/api/account/delete`, Settings → Your data): "Download my data" is one JSON file (items, settings,
  money, Gmail bills; never the Gmail key or statement passwords); "Delete my account" (type DELETE) revokes Gmail, then removes items, settings, sessions,
  money_accounts/gmail_links/push_subscriptions trees, email identities and the Firebase sign-in(s). Counts only are returned. Tested in `tests/emulator/account-data.test.cjs`.
  `docs/INCIDENT_PLAN.md` is the owner's checklist for a leak; the privacy page names both options.
- "Couldn't read" (`lib/unparsed.ts`, `lib/unparsedText.ts`, `/api/money/unparsed`, Wallet card): a bank SMS or Gmail email that looks like a payment (amount + payment word, not an
  OTP/offer/statement/failure) but isn't parsed is kept for 30 days in `money_accounts/<phone>/unparsed`: SMS as a masked snippet (digit runs of 5+ hidden), email only as bank
  and day (its text is never stored, as promised in /privacy). The person dismisses them; they expire after 30 days.
- Wallet opens with two tiles (`components/finance/WalletSummary.tsx`, `walletSummary` in `align-native/src/lib/upcoming.ts`): what's owed on cards (the due-first card, coloured by
  urgency) and what's in the ticked banks (with how fresh it is). The net worth card below drops its own bank/card lines (`showBasics={false}`) so nothing repeats.
- Wallet colours: `dueTone` in `align-native/src/lib/upcoming.ts` (red overdue, amber within 3 days, blue later; green paid) on "Coming up",
  the card rows and the statement due box. "Coming up" lists every unpaid card whenever it's due (overdue first), bills only in the next 14 days.
- Closed cards: `card_edits.closed` (Wallet → card → "This card is closed") or `gmail_links.closedBanks` (Settings → Gmail → statements,
  "Card closed?" for a bank with no card in Wallet yet). `syncClosedCards` mirrors them into `gmail_links.closedCards`/`closedIssuers`,
  ticks off their bill tasks and clears their statement status; `isClosedCard` makes the Gmail sync skip their bills and statements.
- Card due reminders use what's owed now (`cardReminderLines` in `lib/moneyAccounts.ts` for WhatsApp; the app's
  `NotificationsManager` schedules them locally); per card `remind` in card_edits, else `gmail_links.billReminders`.
- After each statement, rows are compared with alert-recorded transactions of the same `accountLast4`/`cardLast4`;
  ones missing from the statement are stored as `statementStatus.<slot>.extras` and shown in Wallet.
- Security: the repo is public. Never commit tokens or keys (the history already holds old WhatsApp/Meta tokens, a
  Gemini key and old NUDGE/TEST_SUMMARY secrets, which must stay revoked). `/api/parse` is signed-in only and writes
  only to the caller's own account; cron routes accept only `CRON_SECRET` and reply with counts, never personal
  data; the WhatsApp webhook verifies Meta's `X-Hub-Signature-256` once `WHATSAPP_APP_SECRET` is set.
- (Google sign-in was removed. The Google OAuth client is only for reading Gmail.)
- Card bill reminders (`lib/cardBills.ts`) are opt-in: bills are stored server-only; Agenda tasks
  (`kind: 'card_bill'`, never auto-pushed) and WhatsApp summary lines exist only after the user says yes.
- AI provider (`lib/ai.ts`, `generateJson`): `AI_PROVIDER` = `gemini` (default), `anthropic` (Claude Haiku 5.5, official SDK, no temperature, effort low) or `nvidia` (same Nemotron model as the WhatsApp bot);
  `GEMINI_API_KEY` / `ANTHROPIC_API_KEY` / `NVIDIA_API_KEY`. The chosen provider answers first, the others (when their keys exist) back it up. `/api/parse` (quick add) may use all three; the SMS route only Gemini and
  Claude (`only`: bank SMS never go to NVIDIA). `/api/parse` returns `ai: false` when nobody answered and plain rules were used, and the app says so. The WhatsApp bot has its own calls (NVIDIA first, Gemini backup; Groq
  for voice); `/api/parse/image` is Gemini only. The privacy page names all of them. Emails and Gmail data must never be passed to `generateJson`. Look for "parse answered by <provider>" in the logs (Vercel Hobby
  keeps about an hour: `vercel logs -e production --since 55m`). The Gemini key in git history is revoked by Google ("API key not valid").
- Invest tab (`align-native/src/app/(tabs)/invest.tsx`, `lib/portfolio.ts` pure): holdings typed by the user (mutual funds, stocks, FDs, gold,
  PPF/EPF/NPS, crypto, other), each with an `owner` ('me' or a family member's name, no account connection). Stored server-only in
  `money_accounts/<phone>/holdings/<id>` (`lib/holdings.ts`, `GET/POST /api/money/holdings`, max 300; included in export and delete).
  Mutual funds are valued from AMFI's public `NAVAll.txt` (`lib/amfi.ts`, 6 h memory cache, `GET /api/market/mf?q=` search); everything
  else uses the typed value. The tab shows whole net worth (`wholeNetWorth`: banks + investments − card dues − custom liabilities, family
  optional). Nothing is read from SMS/email for investments (not built; ask before adding, Gmail data must never reach AI).
- Refresh balances (Wallet → Cards & accounts): `refreshBalances` in `lib/gmail.ts` (`POST /api/money/refresh-balances`) searches the last
  60 days of known-bank emails for balance wording and keeps the newest per account; in the Android app with SMS reading on it also re-sends
  the last 60 days of bank SMS (`lib/balance-refresh.ts`).
- Adding an expense is amount first (`TransactionSheet` with no `item`): the keypad opens with the sheet, `quickPicks` (`lib/quick-picks.ts`, pure: what you add by hand most, best for the time of day, topped up with starters) save in one tap,
  the name is optional (the category's name is used), and date, card, split, note and place sit under "More options". Editing keeps the full form. `learnMerchant` ignores a title that is only a category's name (`isCategoryName`), and only today's expenses are pinned by themselves. Every add shows "Added … · Undo" (`showAdded` in `lib/quick-add-state.ts`, drawn by `QuickAddBar`).
- Quick add reads plain expenses on the phone (`parseInstant` in `lib/quick-parse.ts`: "chai 20", "lunch 250 yesterday", "chai 20, auto 60") and saves them without the AI; it answers only when the amount is clear and the category is known
  (its word list, or a name used before), everything else goes to `/api/parse`. Add words there with a test, and keep anything that could mean something else in the "goes to the AI" test.
- A payment you typed and the bank's record of it count once (`align-native/src/lib/typed-match.ts`, pure; `lib/typedMatch.ts` must stay an identical copy, tested). The typed entry survives and gains the account, time and `bankMatch`; the bank's entry stays at its
  usual id as a hidden marker (`type: 'deleted'`, `mergedInto`), so re-sent SMS, Gmail copies and statement rows never bring it back. Never set `source`/`autoDetected` on a typed entry. The server joins when a message comes after the typing
  (`recordTransaction` returns `'matched'`; `recordStatement`), `MatchWatcher` in the app when it came before or both crossed (last 7 days only, after the server's list has loaded). The same amount and day aren't enough: a shared word, typed within
  30 minutes, the same specific category, "Paid with" that account, or an odd amount (₹347) is needed too, and one paid over 30 minutes after it was typed is only asked about; ATM withdrawals, own transfers, another card and a bill a friend paid never match. Unclear pairs are asked about in Money → payments to check.
  "Not the same?" / "Keep both" (`separateMatched`) restores the bank's entry and stores `notSame`, and Undo on a joined entry must do so too, or a real payment disappears.
  Balances, card dues and statement checks use `bankAmount` (same file): the whole bill of a split you paid, not your share.
- Automatic pinning never interrupts: `quietPosition` (`lib/geo*.ts`) shows no pop-up, permission is asked for once, after the first expense is saved, and saving never waits for the position (`pinLater`).
- Notes, tags and refunds (`align-native/src/lib/refunds.ts`, pure; TransactionSheet → More options): `note`, `tags` (searchable) on any
  transaction; an income can be a refund of a spend (`refundOf`), which stores `refunded` on that spend (`refundPatches`, capped at its
  cost). `amountOf` then counts only the rest and `isIncome` leaves the refund out, so refunds net out instead of showing as income.
  The Money hero (`finance.tsx`) and the WhatsApp daily summary follow the same rule.
- Investments from messages (`lib/investParse.ts` rules only, `lib/investTrack.ts`): a mutual fund purchase / SIP / redemption SMS (`/api/ingest/sms`, any sender) or Gmail
  email from `INVEST_SENDERS` (step 3b of `syncGmail`, last 30 days, `gmail_links.investMsgIds`) updates `money_accounts/<phone>/holdings/auto_<fund>` (`auto: true`; buy adds
  units and cost, sell removes units at average cost, sold-out deletes it; units come from the message or amount ÷ NAV) with one `invest_events/<hash>` per message/order so repeats
  count once. The fund is matched to AMFI by its name words. Bank debit SMS still record the expense as before. Only name and numbers are kept; never AI. Stocks, FDs and CAS PDFs
  are not read (stay manual). Analysis shows five categories, three insights and biggest expenses, with the other charts under "More charts".
- Fold-style Wallet details: account `swift` (SWIFT/BIC, `account_edits`), "Download statement" (CSV of the account's recorded transactions, `lib/account-statement.ts`),
  `SlideToConnect` for connecting Gmail, and a budget line in the new-expense sheet (`awareness` prop: how this spend moves its category's budget before saving).
- Calmer Money (Fold-like): transaction rows keep their category colours (the user finds them easier to read; don't neutralise them again); the header has just Search and Filters (Categories is the first filter chip);
  rows swipe (`components/SwipeRow.tsx`: right = bookmark, left = a Delete button to tap; a drag never counts as a tap). Next in the plan: Wallet, then Invest.
- "Details on transactions" (Settings, `lib/display-prefs.ts`, off by default, per device): the Money list shows only the category and time under each name; the Transfer / Left out pills, card/place/time/source, refund text, note and #tags appear only when switched on.
- Buy later (`align-native/src/app/buy.tsx`, `lib/buy.ts` pure, `components/BuyWatcher.tsx`; opened from the Agenda header bag icon): planner items of type `buy` (`title`, optional `price`, `shop`,
  `remindOn`, pinned `place`/`placeName`, `done`, `boughtTx`, `createdDate`). Captured on the screen, by "buy …"/"remember to buy …"/"pick up …" in the quick-add bar (`looksLikeBuy`, no AI),
  or on WhatsApp (webhook fast-path, `lib/buyText.ts` must match `lib/buy.ts`, tested); plain "get"/"order" are not buy lists. `BuyWatcher` (tabs layout) ticks an item when a later spend
  has its shop/name in the merchant or a price within 5% (`matchPurchase`), and on Android tells you when the app is open within 300 m of a pinned place (last known position only; no background
  tracking, no new permission; real background geofencing is not built). `remindOn` schedules a 9 am local notification (`use-notifications.ts`). "Send list" shares the list as text (WhatsApp link on web,
  share sheet in the app): no shared accounts exist, so family can't edit it live.
- Agenda shows the open Buy later items in a card at the bottom (`components/BuyCard.tsx`: items to remember today first, up to four, tick one off in place, tap the title to open the whole list).
- Start page (`components/AppLoading.tsx`): gentle pulsing mark, a line saying what it waits for, and after 8 s a "Try again" button; `phone-context` stops waiting on Firebase after 10 s (token read after 6 s). First launch is a swipeable pager in `app/welcome.tsx` (4 slides, last one Get Started; `/onboarding` redirects to it).
- Ads and the SMS & Gmail log: `isAd` in `lib/smsParse.ts` (rules only) skips marketing wording unless the message says money moved and names an account, card or reference
  (real alerts often end with an offer); emails go through `isAdEmail` in `lib/emailAlert.ts`; a skipped ad never reaches the AI fallback. `lib/messageLog.ts` keeps 30 days of what each SMS/Gmail
  money message became (`added`, `duplicate`, `ad`) in server-only `money_accounts/<phone>/message_log` (`GET/POST /api/money/messages`): amount, name, bank, time; a masked snippet only for an SMS ad,
  never email text. Wallet → "SMS & Gmail log" (`components/finance/MessageLog.tsx`) corrects both ways: remove a counted one, or add a skipped one.
- Phone first: the owner uses the Android app. It draws edge to edge, so the window does NOT shrink for the keyboard: every sheet or page with an input needs `<KeyboardAvoidingView behavior="padding">`
  on Android too (settings pages get it from `settings/_layout.tsx`; the quick-add bar uses `lib/use-keyboard-height.ts`), and every `Modal` needs `onRequestClose` for the back button.
  The owner's phone has the three-button navigation bar (48 high): never hard-code space at the bottom; use `useSheetBottom` / `useTabBarSpace` (`lib/bottom-space.ts`) and check both
  navigation styles on the emulator (`cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.threebutton`).
  The tab bar is solid on Android (blur let lists show through). `ScreenHeader` is one row: title, actions, account button (opens Settings; there is no side menu). Quick add is only a button on Wallet and Invest.
  Dates read "27 Dec" (`en-GB`), times "1:06 PM" (`clock` in `lib/dates.ts`). Wallet → Accounts → tap one = `AccountSheet.tsx`; `MissingBalances.tsx` asks once for balances alerts never quote.
- Statement password guesses (`lib/statementPasswordCandidates.ts`, pure; Settings → Gmail → "Open locked statements for me", `/api/gmail/statements/hints`): only for the person's own statements, from the name, birth date and
  PAN they save (sealed in `gmail_links.statementHints`), card digits from the email or known bills, and their mobile number. The bank's likely format first, then the other real combinations (max 60, never generic words). One that
  opens a PDF is saved as that bank's password. Bump `GUESS_VERSION` when the combinations change so locked statements are tried again. Customer-ID passwords (HDFC accounts, IDBI, YES) can't be guessed: typed by hand.
- Two Gmail accounts (`lib/gmail.ts`, Settings → Gmail → "Add another Gmail"): the first is `gmail_links/<phone>` and also holds what both share (banks, statement passwords/index/status, closed cards, reminders); the second is
  `gmail_links/<phone>/mailboxes/second` with only `MAILBOX_FIELDS` (key and reading progress); `hasSecond` on the first. New per-mailbox state must be added to `MAILBOX_FIELDS`. `syncGmail` reads both and splits the time;
  use `openMailboxes` for anything that searches Gmail. Items from the second carry `mailbox: 2`, so an alert that reached both counts once. Removing the first promotes the second.
- WhatsApp bot and money (`lib/botMoney.ts`, pure): no transaction, and no card bill task, is ever put in an AI prompt (many come from Gmail). Money questions are matched by rules, or by the AI returning only dates and a word
  (`SPENDING`), and added up in code; the answer isn't kept as `lastBotMessage`. Bot actions on an item go through `ownItem` (session and button ids aren't trusted). `tests/emulator/bot.test.cjs` checks the prompts.
- Daily summary times: `runDueSummaries` runs from `/api/gmail/sync-all` every 15 minutes and sends within 2 hours after the time chosen, once a day (`lastDailySummaryDate` is claimed before sending); the 10 pm cron stays as a backup
  and for card reminders. WhatsApp only delivers these within 24 h of the person messaging Align.
- Reading bank messages (`lib/smsParse.ts`, rules only; emails go through it via `lib/emailAlert.ts`): tidy the text (NFKC, "Rs..50"), cut safety advice, mask balances and limits, then `alertKind` (known non-payments:
  `card_payment`, `notice`, `foreign`), then direction (whichever verb comes first), amount and name. `alertKind` runs before the SMS AI fallback, so the AI can't turn a known non-payment into one. A spend in another
  currency is listed under "Couldn't read", never booked. Paying a card's bill by SMS calls `recordCardPayment` (one per issuer and amount within 3 days). Every bank's layout is in `tests/bank-formats.test.cjs` (made-up
  messages, never copied from other projects: PennyWise is AGPL); add the new layout there first when a bank changes its wording. Regional-language SMS aren't read.
- The Android filter (`SmsForwarder.kt`) is only a coarse sieve (codes and ordinary texts stay on the phone); that test reads its rules from the Kotlin source. Changing it needs a new APK installed by hand, so fix wording on the server.
  The app sends each SMS's time and sender id (`bankFromText(text, sender)` names the bank when the text doesn't).
- `recordTransaction`: when a message's reference becomes readable, the id it was saved under before (its text) is checked too, so re-sent SMS never double up. Both sides of one bank reference on two of your accounts become one
  Self Transfer. `plausibleDate` ignores a day after the message came, or 60+ days before.
- Statement password results: `statementGroups` returns `guess` (`opened`/`missed`/`trying`) and `needs` (`customer_id`, or `mobile` for SBI without a number), shown per bank in Settings → Gmail and Wallet, with "Try again now"
  (`{retry: true}` to `/api/gmail/statements/hints`, which sets `statementRetryAt`). A password is saved for the kind the opened PDF turns out to be, not only the kind the email suggested.
- Reading statement PDFs (`readRows` in `lib/statementLedger.ts`, no AI): tables and plain lines are tried on the PDF's own pieces and with words/letters joined back into cells, and the running balance decides (`prove`): a row counts only when
  balance before ± amount = balance after. Never loosen this: a figure that can't be proved is left out (`missed`, shown in Wallet) or the statement is "couldn't read"; an earlier version saved balances as amounts. Card statements have no balance and are read by
  `readCard`. `HEADINGS`, `wayOf` (banks' codes: WDL TFR, BY TRANSFER, NWD, ACH D…) and `cleanNarration` hold the banks' wording. Layouts are in `tests/statement-layouts.test.cjs` (made up; add one when a bank can't be read) and
  `tests/statement-fuzz.test.cjs` checks that nothing wrong ever comes back. Then bump `READER_VERSION` (`lib/gmail.ts`): every statement is read again; `recordStatement` recognises rows already saved and takes out balances saved as amounts
  (untouched entries only, copies in `money_accounts/<phone>/removed`). The log line "Statement not readable: bank=… reason=… <outline>" shows the page's form with every name, word and digit hidden (`outline`);
  it's kept on the statement's record too, for Wallet's "Copy why these failed". "Search again" (`retry`) opens the failed ones once more.
- Statements that are only a picture (`lib/statementOcr.ts`): Tesseract (open source, runs on our own server; data in `@tesseract.js-data/eng`) reads them, about a second a page, at most 12 pages; `proveScanned` settles ₹ misread as 3 by the balance.
  A PDF whose text has balances but no list at all (`bare`; some SBI e-statements) is looked at as a picture too, then reported as `reason: 'summary'`. Never call such a month "no transactions": what SBI's summary columns mean isn't known.
  Its files are listed in `outputFileTracingIncludes` (`next.config.ts`): a new route that reads statements must be added there.
- A check has about a minute: statements left over are counted in `statementsLeft`, and the app asks for more (`{more: true}`) until none are left.
- The Gmail sync workflow asks for every 15 minutes, but GitHub really runs it every 4 to 7 hours. Anything a person is waiting for must run from their own request (`readInBackground` waits for a check already running).
- Statements someone asks for (`readInBackground`) use `syncGmail(…, { only: 'statements' })`: alerts are skipped, or their history would take the whole minute. `recordStatement` (`lib/recordTransaction.ts`) saves a statement's rows in bulk by the
  same rules as `recordTransaction` (`samePayment`, `withRules`, `itemOf` are shared: change them there). The log says "Statements: N to open, …" after each check.
