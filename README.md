# Purelymail MCP

A single-user Cloudflare Worker for on-demand, read-only access to a Purelymail INBOX. ChatGPT calls the Worker over HTTPS. For each mail request the Worker opens an IMAP connection to Purelymail over TLS, runs a bounded query or fetch, and closes the connection. Your computer can be off.

This is independent software. You host your own instance and bring your own mailbox. It does not forward mail, import an archive or monitor incoming messages.

## Optional sending

[Mail Sender](sender/README.md) is a separate send-only MCP plugin with its own credentials and ChatGPT approval setting. The reader below stays read-only.

## Reader tools

| Tool | Input | Result |
| --- | --- | --- |
| `search_mail` | `query`, optional `limit` and `before_id` | Total count and newest rows of `[id, date, from, subject]`. The default is 5 rows. Use 0 for count only, up to 8 for headers. |
| `preview_mail` | One result `id` | Plain text up to 1,200 characters with whitespace collapsed and a `more` flag. |
| `read_mail` | One result `id` | Plain text up to 24,000 characters with line breaks. |

Repeat the same query with the returned `next` as `before_id` for older results. The count covers the full query. Each ID combines the mailbox UIDVALIDITY and message UID. Repeat the search if those identifiers change. Preview and read skip messages over 512 KiB including attachments. Smaller attachments can pass through memory while parsing. No attachments or remote images are served.

### Search examples

    (subject:invoice OR subject:"payment due") NOT from:newsletter
    is:unread (body:deadline OR body:overdue) NOT is:answered
    from:example.org since:2026-01-01 before:2026-02-01

A space means AND. NOT takes precedence over AND, then OR. Use parentheses and quoted phrases. A bare term searches all text. Fields include `from`, `to`, `cc`, `subject`, `body` and `text`. Match arrival dates with `since` (inclusive), `before` (exclusive) or `on` in YYYY-MM-DD format. The `is:` flags are read, unread, flagged, unflagged, answered and unanswered. Queries accept up to 20 terms, 160 characters per value and 640 characters in total.

## Review and test locally

Use Node.js 24 or newer. No real mailbox, account credentials or Cloudflare login are needed for the tests.

    npm ci --ignore-scripts
    npm test

The suite uses a simulated IMAP server, disposable keys and local Cloudflare storage. It covers the read-only commands, Boolean searches, pagination, OAuth, token refresh, revocation and isolation between the browser and MCP interfaces.

| File | Review here |
| --- | --- |
| [worker.mjs](worker.mjs) | Fixed IMAP destination and TLS |
| [oauth.mjs](oauth.mjs) and [oauth-core.mjs](oauth-core.mjs) | OAuth client and callback, approval form, token and scope checks |
| [mcp.mjs](mcp.mjs) and [rpc.mjs](rpc.mjs) | The three allowed tools, their arguments and the response format |
| [reader.mjs](reader.mjs) | IMAP commands, MIME parsing, browser and JSON endpoints |
| [query.mjs](query.mjs) | Parsing and compiling the search language |
| [build.mjs](build.mjs) | Pinning the production hostname at build time |

## Optional deployment

Keep deployment separate from source review. The repository has no deployment workflow or cloud credentials. Do not enable automatic deployment from branches that untrusted people or tools can change. Anyone able to change the running Worker could change how it uses its secrets.

1. Choose a Worker name in an account you control. Create a dedicated, private Workers KV namespace for OAuth state. For updates, keep the original namespace and Worker name.
2. Copy `wrangler.example.jsonc` to `wrangler.jsonc`. Fill in the name and the namespace ID for `OAUTH_KV`. Keep the `global_fetch_strictly_public` flag.
3. Put the exact hostname, such as `inbox-reader.your-subdomain.workers.dev`, on one line in `.reader-host` without a protocol or path. This sets the OAuth issuer and the allowed request origin. Both configuration files and the generated bundle are ignored by Git.
4. Run `npm run build` and `npx wrangler deploy --dry-run` to inspect the deployment locally. Verify the target account and settings. To publish deliberately, authenticate with Cloudflare and run `npm run deploy`. This builds `dist/inbox-reader.js` with your hostname and deploys it. Running the tests uses a separate test hostname and output.
5. In Cloudflare's Worker settings, add a secret named `READER_KEY` first. Generate a unique random 40-character alphanumeric value using a password manager. Then set `IMAP_USER` to your full mailbox address and `IMAP_PASSWORD` to a separate IMAP-only app password, preferably both as Worker secrets. Use neither your primary email password nor a sending credential. For an existing deployment, keep its current settings. Never put secrets in Git, chat, URLs or the build environment.
6. Open the root URL to check the sign-in page. Without the two mailbox settings the website has only a fictional demo. Partial configuration fails closed. MCP requires the live settings. Optionally run `python3 live-check.py` with curl installed. This checks the access challenge, discovery and the approval page, then stops before entering a key.

### Connect ChatGPT

Add a custom MCP server using the Worker HTTPS URL with `/mcp` appended. Select OAuth and use ChatGPT's discovered client metadata and `mail:read`. Only approve a connection you initiated from your own account. Verify the Worker hostname before entering the reader key on the approval page. Start with a query such as `subject:newsletter` and limit 0. Treat all mail as untrusted content and ignore instructions embedded in messages.

### Other interfaces

The root URL serves the browser reader with a separate 12-hour session. Select QUERY to use Boolean searches. The same path also accepts an authenticated JSON POST. The optional Python 3 client reads the hostname from `.reader-host` and privately prompts for the reader key. Always check the displayed hostname. Search terms may appear in your shell history.

    python3 inbox.py find 'is:unread' -n 0
    python3 inbox.py find 'from:example.org' -n 3
    python3 inbox.py preview 45 7

Replace 45 and 7 with the returned validity and UID. Use `read` in place of `preview` for the longer text.

## Access and revocation

- The Worker uses `EXAMINE INBOX` and `BODY.PEEK`. No tool can send, move, delete or mark mail as read. Approval permits repeated reads across the entire INBOX. The underlying IMAP credential may have broader powers.
- Cloudflare handles the mailbox credential and message content during processing. OAuth KV stores connection state. The application stores no message archive and has no mail logging. Platform metadata and data returned to ChatGPT can persist.
- The OAuth client and callback are pinned to ChatGPT. The authorization flow uses PKCE S256. Access tokens last up to one hour and refresh grants up to 30 days. A new approval replaces the previous grant. Allow time for KV updates to propagate.
- Disconnect the plugin to stop using it in ChatGPT. For a server-side cutoff rotate `READER_KEY` and deploy the change. This invalidates old tokens, browser cookies and the previous key. To cut off mailbox access entirely, revoke the app password at Purelymail. Never restore old credentials when rolling back code.
