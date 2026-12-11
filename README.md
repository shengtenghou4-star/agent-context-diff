# Agent Context Diff

Find out why a line from `AGENTS.md` is missing from Codex's startup preview. Give it the exact line to locate its file, identify an override or a byte limit, and verify a starting directory that loads it. Compare a clean startup with your usual Codex configuration to check whether the difference comes from your local setup.

## Install and run

Run this from the directory where you normally open Codex. Replace the quoted example with the exact line you expected Codex to load. You'll need Node.js 22+, Git, and a Codex CLI that supports `debug prompt-input`.

```sh
npm exec --yes --package="https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.4.0/agent-context-diff-0.4.0.tgz" -- agent-context-diff explain "Run the API smoke test." --current-config
```

## Real run

In OpenAI's Codex repository, the `just test -p codex-tui --lib ui_tree::visual_fixture_tests` rule was missing from a repository-root start. The tool located it and confirmed that starting in the UI Tree directory loads it. [Source file](https://github.com/openai/codex/blob/50ee3c0e537f6b02f720cb90cfa6369841275239/codex-rs/tui/src/ui_tree/AGENTS.md)

```text
Start . · rule missing
  codex-rs/tui/src/ui_tree/AGENTS.md:20 · verified when starting in codex-rs/tui/src/ui_tree

Start codex-rs/tui/src/ui_tree · rule present
  codex-rs/tui/src/ui_tree/AGENTS.md:20 · loaded from this start
```

With v0.4.0, a second run from `api/` reproduced a custom root marker and a fallback instruction file in a temporary project. The clean preview missed the rule. The current configuration loaded 43 bytes from `TEAM_GUIDE.md`, and `explain --current-config` traced the rule to line 2.

```text
Clean Codex home api · project root api · 0 bytes of project instructions
  Required text missing
Current Codex home api · project root . · 43 bytes of project instructions
  full    TEAM_GUIDE.md · 43/43 bytes
  Required text present
```

Both runs used Codex CLI 0.171.0 on Windows. The [full recording](demo.txt) also shows the nested rule disappearing under a 128-byte limit and reproduces the empty override case.

## Commands

Run `check` from a v0.7.0 source checkout to verify startup rules in CI or before changing instructions. Save a JSON manifest with named literal text assertions. Each `from` path is resolved relative to the manifest. Several rules that share a starting directory use the same preview.

```json
{
  "checks": [
    { "from": ".", "absent": { "API-only rule": "Run the API smoke test." } },
    { "from": "packages/api", "present": { "API-only rule": "Run the API smoke test." } }
  ]
}
```

```sh
node cli.mjs check instruction-checks.json --json
```

`check` exits 0 when every assertion passes, 2 for a rule mismatch, and 1 for an invalid manifest or preview error. Its report uses the assertion names from the manifest. It defaults to a clean Codex home and supports `--current-config` to check your usual configuration.

Run `audit` to inspect all instruction files along one startup path. It reports the file bytes loaded, the effective budget, and which files were truncated, empty, shadowed, or skipped when the budget ran out.

```sh
node cli.mjs audit --from /path/to/repo --current-config
```

Add `--json` to process the report locally. An audit exits 0 when the preview runs successfully, including when it finds an omitted file. The byte counts refer to the original files, even if the budget cuts a UTF-8 character in the middle.

`explain` checks the startup directory chain and searches tracked and unignored instruction files under the resolved root when that root is in Git. Its file list comes from the effective Codex configuration at the starting directory. It returns exit code 2 if the text is missing from the start, including when it verifies an alternative.

If a rule is missing and there is an empty or whitespace-only `AGENTS.override.md` next to it, `explain` identifies the override. Move the override aside and rerun the command to verify whether it was masking the rule. [Codex issue #54755](https://github.com/openai/codex/issues/54755)

For a budget-related omission, add `--verify-budget` to calculate a larger candidate limit and try it in a second startup preview. The report names the file and the verified limit. The override applies only to that preview.

```sh
node cli.mjs explain "Run the API smoke test." --from /path/to/repo --current-config --verify-budget
```

When Codex settings explicitly mark the project as untrusted and the preview omits all project instructions, `audit` and `explain` report the matching trust entry. Both commands preserve the trust setting. [Codex config reference](https://learn.chatgpt.com/docs/config-file/config-reference)

Use `config-diff` to check the same rule and start directory against a clean Codex home and your current Codex home. The command shows how many bytes each preview loaded and returns exit code 2 when the current configuration omits the rule. Use `explain --current-config` for the file-level explanation with your usual configuration.

```sh
node cli.mjs config-diff "Run the API smoke test." --from /path/to/repo
node cli.mjs explain "Run the API smoke test." --from /path/to/repo --current-config
```

From a source checkout, pass `--from` to check another project. To compare startup previews side by side, pass two directories or existing files.

```sh
node cli.mjs explain "Run the API smoke test." --from /path/to/repo
node cli.mjs /path/to/repo /path/to/repo/packages/api --require "Run the API smoke test."
```

With `--require`, exit code 2 means the text is missing on the right. All commands accept `--max-bytes 128` to set a preview instruction limit, `--json` for machine-readable results, and `--codex /path/to/codex` to select an executable.

## What it checks

The tool uses Codex's local startup preview and defaults to a temporary, empty Codex home. In current-configuration mode it measures project instructions separately from personal instructions. Both modes report rule presence, paths, and byte counts without printing the raw prompt or calling a model. [Codex preview command](https://learn.chatgpt.com/docs/developer-commands?surface=cli#codex-debug-prompt-input) · [Nested instruction discussion](https://github.com/openai/codex/issues/12115)

The file trace reads effective settings from Codex's local app server. It follows local project root markers, uses configured fallback filenames, and checks which candidate won in each directory. `config-diff` displays both roots and their instruction paths relative to the same directory. When the app server can't provide the settings, the report labels the standard-filename scan and still checks the native preview. Unmatched text is shown as unattributed bytes. [Codex configuration docs](https://learn.chatgpt.com/docs/config-file/config-advanced) · [App server config API](https://learn.chatgpt.com/docs/app-server)

Run the native CLI regression test with `npm test`.
