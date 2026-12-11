# Agent Context Diff

Find out why a line from `AGENTS.md` is missing from Codex's startup preview. Give it the exact line to locate its file, identify an override or a byte limit, and verify a starting directory that loads it.

## Install and run

Run this from your project with Node.js 22+, Git, and a Codex CLI that supports `debug prompt-input`. Replace the example text with a line from your `AGENTS.md`.

```sh
npm exec --yes --package="https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.2.0/agent-context-diff-0.2.0.tgz" -- agent-context-diff explain "Run the API smoke test."
```

## Real run

In OpenAI's Codex repository, the `just test -p codex-tui --lib ui_tree::visual_fixture_tests` rule was missing from a repository-root start. The tool located it and confirmed that starting in the UI Tree directory loads it. [Source file](https://github.com/openai/codex/blob/50ee3c0e537f6b02f720cb90cfa6369841275239/codex-rs/tui/src/ui_tree/AGENTS.md)

```text
Start . · rule missing
  codex-rs/tui/src/ui_tree/AGENTS.md:20 · verified when starting in codex-rs/tui/src/ui_tree

Start codex-rs/tui/src/ui_tree · rule present
  codex-rs/tui/src/ui_tree/AGENTS.md:20 · loaded from this start
```

The [full recording](demo.txt) also shows the same line disappearing under a 128-byte instruction limit. It was captured with Codex CLI 0.171.0 on Windows.

## Commands

`explain` searches the available tracked and unignored `AGENTS.md` and `AGENTS.override.md` files in the Git project. Outside Git it checks files in the starting directory. It returns exit code 2 if the text is missing from the start, including when it verifies an alternative.

From a source checkout, pass `--from` to check another project. To compare startup previews side by side, pass two directories or existing files.

```sh
node cli.mjs explain "Run the API smoke test." --from /path/to/repo
node cli.mjs /path/to/repo /path/to/repo/packages/api --require "Run the API smoke test."
```

With `--require`, exit code 2 means the text is missing on the right. Both commands accept `--max-bytes 128` to preview a smaller instruction limit, `--json` for machine-readable results, and `--codex /path/to/codex` to select an executable.

## What it checks

The tool reads the JSON from Codex's local startup preview with a temporary, empty Codex home. It matches the observed project text to `AGENTS.override.md` and `AGENTS.md` and reports any bytes it cannot attribute. The results describe the project instructions visible at clean startup. [Codex preview command](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-debug-prompt-input) · [Nested instruction discussion](https://github.com/openai/codex/issues/12115)

Run the native CLI regression test with `npm test`.
