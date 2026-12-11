# Agent Context Diff

Find out why a line from `AGENTS.md` is missing from Codex's startup preview. Give it the exact line to locate its file, identify an override or a byte limit, and verify a different starting directory when one loads the line.

From a source checkout, with Node.js 22+, Git, and a Codex CLI that supports `debug prompt-input`:

```sh
node cli.mjs explain "Run the API smoke test." --from /path/to/repo
```

From the project you want to inspect, use one command with a downloaded package.

```sh
npm exec --offline --yes --package="/path/to/agent-context-diff-0.2.0.tgz" -- agent-context-diff explain "Run the API smoke test."
```

`explain` searches the available tracked and unignored `AGENTS.md` and `AGENTS.override.md` files in the Git project. Outside Git it checks files in the starting directory. It returns exit code 2 if the text is missing from the start, including when it verifies an alternative.

To compare two startup previews side by side, pass two directories or existing files.

```sh
node cli.mjs /path/to/repo /path/to/repo/packages/api --require "Run the API smoke test."
```

With `--require`, exit code 2 means the text is missing on the right. Both commands accept `--max-bytes 128` to preview a smaller instruction limit, `--json` for machine-readable results, and `--codex /path/to/codex` to select an executable.

## Real example

In the [OpenAI Codex repository](https://github.com/openai/codex/tree/50ee3c0e537f6b02f720cb90cfa6369841275239), the UI Tree test command is documented in a nested [AGENTS.md](https://github.com/openai/codex/blob/50ee3c0e537f6b02f720cb90cfa6369841275239/codex-rs/tui/src/ui_tree/AGENTS.md). In the local native preview it was absent from a root start, present from a UI Tree start, and absent again under a 128-byte limit. The [recorded output](demo.txt) shows each result.

## What it checks

The tool reads the JSON from [Codex's local startup preview](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-debug-prompt-input) with a temporary, empty Codex home. It asks no model questions and prints file attribution and byte counts. It matches the observed project text against `AGENTS.override.md` and `AGENTS.md` and reports any bytes it cannot attribute. Personal settings and instructions are outside this clean-start comparison. The result covers startup context. Instructions can still be read manually later in a session, and their presence does not measure model compliance.

The first people this is for are monorepo users who already have a rule in a nested `AGENTS.md` and can check one literal line. The open [nested instruction issue](https://github.com/openai/codex/issues/12115) documents that workflow and the confusion around starting directory. A useful first feedback is whether the preview matches a real project where a rule appeared to be ignored.

Run the native CLI regression test with `npm test`.
