# Agent Context Diff

Find out why an `AGENTS.md` rule is missing from Codex's startup preview. Diagnose one rule from your usual starting directory, or check which rules are present or absent across directories in CI.

## Install and run

Run this from the directory where you normally open Codex. Replace the quoted example with the exact line you expected Codex to load. You'll need Node.js 22+, Git, and a Codex CLI that supports `debug prompt-input`.

```sh
npm exec --yes --package="https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.7.0/agent-context-diff-0.7.0.tgz" -- agent-context-diff explain "Run the API smoke test." --current-config
```

## Real run

On OpenAI's Codex repository, the manifest expected the UI Tree fixture test rule to be absent at the repository root and present when starting in the UI Tree directory. Both checks passed with the default budget. Limiting the preview to 128 bytes caught the missing rule and returned exit code 2. [Source file](https://github.com/openai/codex/blob/50ee3c0e537f6b02f720cb90cfa6369841275239/codex-rs/tui/src/ui_tree/AGENTS.md)

```text
Default budget [exit 0]
PASS . · UI Tree fixture test · absent
PASS codex-rs/tui/src/ui_tree · UI Tree fixture test · present
2/2 checks passed across 2 startup paths

128-byte budget [exit 2]
PASS . · UI Tree fixture test · absent
FAIL codex-rs/tui/src/ui_tree · UI Tree fixture test · expected present, observed absent
1/2 checks passed across 2 startup paths
```

Recorded with Codex CLI 0.171.0 on Windows. The [full recording](demo.txt) includes the file and line diagnosis, an empty override, and a verified fix for a byte limit.

## GitHub Actions

Save the following as `instruction-checks.json` at your repository root. Replace `packages/api` and the quoted rule with values from your project. The `from` paths are relative to the manifest.

```json
{
  "checks": [
    { "from": ".", "absent": { "API-only rule": "Run the API smoke test." } },
    { "from": "packages/api", "present": { "API-only rule": "Run the API smoke test." } }
  ]
}
```

Save the workflow as `.github/workflows/codex-instructions.yml`. The preview runs locally on the runner and needs no Codex sign-in or API key.

```yaml
name: Codex instruction check
on: [push, pull_request]
permissions:
  contents: read
jobs:
  check-instructions:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: '22'
          package-manager-cache: false
      - name: Check Codex startup rules
        run: >-
          npm exec --yes
          --package=@openai/codex@0.171.0
          --package=https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.7.0/agent-context-diff-0.7.0.tgz
          -- agent-context-diff check instruction-checks.json
```

## Commands

`receipt` and `handoff` in the v0.8.0 source checkout compare the project instructions seen at two fresh starts. Save a JSON receipt in each checkout or environment, then compare the files offline.

```sh
node cli.mjs receipt --from /path/to/source --current-config > source.json
node cli.mjs receipt --from /path/to/destination --current-config > destination.json
node cli.mjs handoff source.json destination.json
```

Each receipt records Git HEAD, checkout-relative instruction paths, byte counts, and fingerprints of the startup text. It includes rules from the working tree, including local edits. The JSON omits instruction text and uses paths relative to the checkout or to the resolved project root outside Git. Capture both sides with the same configuration mode to compare how each environment starts.

`handoff` exits 0 when the captured project instructions and matched sources agree, 2 when they differ, and 1 when the receipts are invalid or lack enough information to certify a match. The Git revision provides context even when the rules match. Fingerprints reflect the exact preview text, including line endings.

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
