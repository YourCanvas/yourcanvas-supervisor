# Sign in your assistant

Your assistant is Claude Code with your Claude plan, Codex with your ChatGPT plan, or OpenCode with a key or your
OpenCode Go account. It builds your widgets and runs the tasks that need AI; widgets
that need no AI work without it. Your home (the Mac or Linux machine the supervisor runs on) gets a sign-in of
its own: you sign in on Claude's, ChatGPT's or OpenCode's own page, or paste a key, never anything else in
Your Canvas, and the sign-in stays at your home.

## Before you start

- `prepare` has run on your home's machine: the sign-in runs there in a throw-away virtual machine of the assistant's own,
  which `prepare` builds.

## Where

- In the introduction, at **Unlock more possibilities**: **Sign in with Claude**, **Sign in with ChatGPT** or **Use
  OpenCode** (or **Start without AI**, and sign in later).
- Later: **Settings › Assistant**, on the card of Claude Code, Codex or OpenCode: **Sign in**, or **Sign in again**.

## Claude

1. Your Canvas shows a link to Claude's sign-in page. Open it, sign in with your Claude account, and allow Claude
   Code.
2. Claude's last page shows a long code with a `#` in it. Paste all of it into Your Canvas, then **Sign in**.
3. A moment later, Claude Code is signed in.

## ChatGPT

1. Your Canvas shows a link to ChatGPT's sign-in page and a one-time code. Open the link and sign in with your ChatGPT
   account.
2. Type the code there.
3. Within seconds, Your Canvas says Codex is signed in.

## OpenCode

1. Pick a provider, OpenRouter or OpenCode Go.
2. For OpenRouter, **Add a key** and paste it once. It goes to your home and is never shown again. Set a
   spending limit for it with OpenRouter.
3. For OpenCode Go, either **Sign in with OpenCode** (open the page, sign in, choose the workspace that has OpenCode
   Go, and type the code there), or **Add a key**: a personal API key from your OpenCode account, under Account ›
   Personal API keys.
4. Type the name of a model: OpenCode never picks one itself.

## Good to know

- This sign-in is one of its own: it does not sign you out of Claude, ChatGPT or OpenCode anywhere else. Your home renews
  it by itself.
- A sign-in that is not finished within ten minutes ends; closing it ends it too. Start again when you are ready.
- The link and the code are yours alone: share neither, nor a screenshot that shows them.

## When it does not work

- "The sign-in's agent VM could not start on the host": run `prepare` on your home's machine, and try again.
- "Claude Code did not take that code": start again, and paste the whole code the last page shows.
- Anything else: the supervisor's log of that minute says what happened (`node src/main.ts logs` in
  `yourcanvas-supervisor`).
