# Leave Tracker

A leave tracker with a calendar, Malta public holidays, annual and sick leave balances, and the proof
(screenshots, message text, links) behind each leave day.

- **Everyone with the link can read it.** The records and screenshots are stored on the server (Cloudflare D1).
- **Only the owner can change it.** Writes need the owner key (the `EDIT_KEY` secret). Open the page once with
  `/#key=<your key>` to log in on a device, or use the "Owner login" button.
- The calendar opens up to next year. Each year has its own allowance; what is left of the year before is shown as a note and is not added in.
- Days can be marked **Requested, for review**. They are not counted as taken or booked; the balance cards show "Left if approved".
- **Export** opens a preview and downloads an Excel file (sheets: For review, Leave, Balances) or a JSON backup with screenshots.
- Opened as a plain file (no server), it still works and keeps everything in the browser only.

## Run and test

```
npm install
npm test        # runs the API against a local Worker and a local database
npm run dev     # needs a .dev.vars file with EDIT_KEY=<any test key>
```

## Deploy

```
npx wrangler d1 create leave-tracker     # once, then put the database_id in wrangler.jsonc
npx wrangler deploy
npx wrangler secret put EDIT_KEY         # the owner key; keep it out of the repo
```

No records, screenshots or keys are stored in this repository. They live in the database.
