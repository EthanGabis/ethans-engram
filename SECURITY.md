# Security

Engram stores private text: emails, calendar events, commits and AI conversations. This page says what it protects, how, and what it does not protect.

## Report a problem

Use **Report a vulnerability** in the **Security** tab of this repository (GitHub private vulnerability reporting). Please do not open a public issue for a security problem. Only the latest version on `main` gets fixes.

## Threat model

| Who | What they can do | What stops them |
|---|---|---|
| A website you visit | Send requests to `engram serve` on your machine | The server checks `Host`, `Origin` and `Sec-Fetch-Site` on every data route, and no other site can put the page in a frame |
| Someone who sends you a link | Make your browser open a local address | `GET` never writes. A write needs a `POST` with `Content-Type: application/json` |
| Someone on your network | Connect to `engram serve` | The server has no login, so it refuses every address except loopback |
| Another account on your computer | Read files in your home folder | `~/.engram` has mode `700`; the database and the credentials have mode `600`. Older installs are repaired when the database opens |
| Someone who sends you email or an invite | Write text that your AI agent later reads; send input that breaks the parser | See "Prompt injection" below. One bad message or recurring event is skipped and does not stop an import |
| The author of a repo you downloaded | Put a hostile `.git/config` in it | Engram reads history with signature programs, external diffs and all remote transports switched off |

Out of scope: software that already runs as your user, and a person with administrator access.

## Data flow

- Summaries, embeddings and search run on your machine through Ollama. Text goes elsewhere only if you set `OLLAMA_HOST` to another machine.
- Engram connects to your IMAP server and to your calendar address, with the credentials you give it, and only reads from them.
- The agent that uses Engram sends what it reads to its own model provider. Local storage does not change that.
- The benchmark scripts in `benchmark/` call paid model APIs. The product does not.

## Risks that remain

- **Prompt injection.** Other people write part of your memory. Engram removes terminal escape codes and invisible characters, tells the agent at session start that memory is data, and leaves names that contain shell characters out of the commands it suggests. This lowers the risk; it does not remove it. An instruction in an email can survive a summary. Do not give an agent that reads this memory permission to run dangerous commands without your approval.
- **No encryption.** The database and the credentials are plain files. Use FileVault. Backups that you make have the protection of the place where you put them.
- **Loopback is shared.** While `engram serve` runs, other accounts and programs on the same computer can read the memory through its port. On a shared computer, stop it after use.
- **Small redaction.** Engram masks your own phone number in what the agent reads. Before the local model sees a text, Engram also replaces phone numbers in international format, and 4- to 8-digit numbers in the previews of emails from automated senders. It does not find passwords or other secrets inside your messages.
- **Installer.** If Bun is missing, `scripts/install.sh` downloads and runs the official Bun installer. Install Bun yourself first to avoid this.

## Dependencies

There are four runtime dependencies. The lockfile pins every version, and CI fails if `bun audit` reports a known vulnerability.
