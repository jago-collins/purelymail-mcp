# Mail Sender

An optional companion to Inbox Reader. This is a separate Worker, OAuth client connection and ChatGPT plugin. Its one tool, `send_mail`, takes one bare `to` address, a `subject` (up to 200 characters) and a plain-text `body` (up to 12,000 characters). The sender is fixed to the configured mailbox. Drafts should stay in the conversation until the owner approves the exact message.

## How approval works

Set **Mail Sender → Permissions → Always ask** in ChatGPT immediately after connecting, before the first send. Check the recipient and complete text before approving each call. This is a ChatGPT control. A valid sender access token can submit a message directly and must be protected as a sending credential. Keep any administrative Cloudflare connection separate from routine mail use. Source edits do not deploy automatically.

## Install independently

1. Follow the parent README for Node.js and the local test command. The tests use simulated SMTP. They need no secrets or network access to the mail server.
2. Create a dedicated KV namespace for sender OAuth only. Copy `wrangler.sender.example.jsonc` to the ignored `wrangler.sender.jsonc`. Set its namespace ID and give this Worker a different name from Inbox Reader. Keep the SQLite Durable Object binding and migration. Put the exact Worker hostname without a scheme or path in `.sender-host`, for example `mail-sender.your-subdomain.workers.dev`.
3. From the repository root, run `npm run build:sender` and `npx wrangler deploy --config wrangler.sender.jsonc --dry-run`. Review the account, hostname and bindings. Publish only the sender with `npm run deploy:sender`. OAuth discovery works before credentials are configured. Real connections are blocked until setup is complete.
4. Set `SMTP_USER` to the full primary mailbox address on this Worker. Create a separate [SMTP-only Purelymail app password](https://support.purelymail.com/support/solutions/articles/159000412945-how-to-create-and-scope-app-passwords-imap-smtp-only-dav-). Deselect all the other permissions and save. Use the Cloudflare dashboard to set `SMTP_PASSWORD` as a secret with this 20-letter app password. For `SENDER_KEY`, create a second secret with a unique 40-character random alphanumeric value from your password manager. Store both privately. Never reuse a reader key or primary email password.
5. Add a custom MCP plugin named Mail Sender using the sender HTTPS address with `/mcp` appended. Use OAuth, ChatGPT's discovered client metadata and the `mail:send` scope. Verify the hostname and enter only the sender key in the approval page. The Worker authenticates to Purelymail over TLS on port 465 before granting access. This check never submits mail. Once connected, set **Always ask** on this plugin before using it.
6. For an optional first live test, ask for one short message addressed to yourself. Verify that ChatGPT asks you to approve the call. If it does not, disconnect and review your app permissions.

## Limits and recovery

- A success receipt means the SMTP server accepted the message. It cannot guarantee final delivery. SMTP does not file a Sent copy. This Worker has no IMAP access. No attachments, additional recipients, arbitrary headers, forwarding rules, scheduling or deletion are supported.
- A Durable Object keyed by a digest of the submitted message blocks identical attempts for ten minutes, unless submission fails before the body is sent or SMTP explicitly rejects it. A confirmed failure releases only its own lock. Successful and uncertain submissions remain protected. It stores an expiry time and cleans up by alarm. Message bodies and addresses are not stored by the duplicate guard. The conversation may retain the message. If SMTP disconnects after the body is transmitted, delivery is uncertain. Check before retrying.
- A grant lasts up to 30 days. Access tokens last up to an hour. Rotate the sender key to invalidate existing grants. Revoke the SMTP app password at Purelymail to disable outbound access. The reader stays independent.
