# Agent Context Diff

[Hugging Face · Browser demo](https://huggingface.co/spaces/shengtenghou4/agent-context-diff)

See which project instructions reach Codex at startup. Diagnose a missing `AGENTS.md` rule, compare instructions across a checkout and a worktree, or check rule visibility in CI.

![Same commit, different Codex rules. A local AGENTS.override.md is missing in a linked worktree. The comparison exits 2, then exits 0 after the same override is added there.](examples/worktree/worktree.gif)

**[Compare your own checkout and worktree](#receipt-and-handoff)** · [Replay the demo with Node.js alone](#replay-the-worktree-demo)

## Install and run

Run this from the directory where you normally open Codex. Replace the quoted example with the exact line you expected Codex to load. You'll need Node.js 22+, Git, and a Codex CLI that supports `debug prompt-input`.

```sh
npm exec --yes --package="https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.8.0/agent-context-diff-0.8.0.tgz" -- agent-context-diff explain "Run the API smoke test." --current-config
```

## Receipt and handoff

Replace the two paths with the directories where you would start Codex in your checkout and worktree. Save a receipt for each start, then compare the JSON files.

```sh
npm exec --yes --package="https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.8.0/agent-context-diff-0.8.0.tgz" -- agent-context-diff receipt --from "/path/to/checkout" --current-config > checkout.json
npm exec --yes --package="https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.8.0/agent-context-diff-0.8.0.tgz" -- agent-context-diff receipt --from "/path/to/worktree" --current-config > worktree.json
npm exec --yes --package="https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.8.0/agent-context-diff-0.8.0.tgz" -- agent-context-diff handoff checkout.json worktree.json
```

A receipt records Git HEAD, instruction paths, loaded byte counts, and fingerprints of the visible text. It captures local edits and stores checkout-relative paths. Capture both sides with the same configuration mode. Fingerprints reflect the exact preview text, including line endings.

`handoff` reads the two JSON files and reports added, removed, or changed instruction sources. It exits 0 when the captured project instructions and matched sources agree, 2 when they differ, and 1 for invalid receipts or an inconclusive comparison.

## Replay the worktree demo

Both directories were at [the same OpenAI Agents SDK commit](https://github.com/openai/openai-agents-python/commit/86bd29878b30062757fdb4f32fb95eb8eccc7e36). The previews matched until I added a local `AGENTS.override.md` containing “Run the API smoke test before push.” only to the main checkout. The linked worktree still loaded the first 32,768 bytes of `AGENTS.md` and missed that rule. I added the same override to the worktree and captured a fresh preview. The two matched again.

Run these from a clone of this repository with Node.js 22+. The commands compare [saved receipts](examples/worktree) offline. The first exits 2 for the missing override. The second exits 0 for the restored rule.

```sh
node cli.mjs handoff examples/worktree/checkout.json examples/worktree/worktree.json
node cli.mjs handoff examples/worktree/checkout.json examples/worktree/restored.json
```

The animation summarizes a controlled test with Codex CLI 0.171.0 on Windows, a clean Codex home and a standard Git worktree. The tool only reports differences. Review any override before copying it because it can replace the instructions in the same directory's `AGENTS.md`.

## Real run

I captured receipts at two real revisions of the OpenAI Agents Python SDK before and after its `AGENTS.md` rewrite. The `uv run` check passed at both revisions. `handoff` reported that the same file went from partially loaded to fully loaded and exited 2. [The SDK change](https://github.com/openai/openai-agents-python/pull/5565)

```text
Source . · project root . · Git 86bd29878b30 · clean Codex home
Destination . · project root . · Git 27c75c5f9c5f · clean Codex home
  ~ AGENTS.md · 32768/38241 bytes → 16627/16627 bytes
Project startup instructions differ.
```

Recorded with Codex CLI 0.171.0 on Windows. Comparing the destination receipt with itself returned exit 0. The [full recording](demo.txt) also includes the Codex UI Tree CI checks and a verified fix for a byte limit.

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
          --package=https://github.com/shengtenghou4-star/agent-context-diff/releases/download/v0.8.0/agent-context-diff-0.8.0.tgz
          -- agent-context-diff check instruction-checks.json
```

## Commands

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
