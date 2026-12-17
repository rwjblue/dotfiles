# rwjblue/dotfiles

## install

```sh
./install
```

Start with Git and curl available on `PATH`. On macOS, setup installs Homebrew and the packages in `Brewfile`. On Linux, install a C toolchain, Make, pkg-config, jq, Neovim, the Tree-sitter CLI, unzip, Zsh, zoxide, and Atuin through your distribution or their upstream packages before running the installer. The installer checks for these commands before installing the remaining tools.

To force a re-install (replacing existing links):

```sh
FORCE=true ./install
```

Existing files and directories that get replaced are moved to `~/.local/state/dotfiles/backups/<timestamp>/`, keeping their path relative to `$HOME`. Clear them all with `rm -rf ~/.local/state/dotfiles/backups`.

`shared_binutils` must be checked out at `../../malleatus/shared_binutils` relative to this repo; `binutils:install` clones it there if it is missing.

## Available Tasks

Run `mise tasks` for the current list with descriptions. The main entry points:

```console
mise run install              # Complete system setup - installs dependencies, builds utilities, configures dotfiles, and sets up Neovim
mise run dot:install          # Link/copy dotfiles
mise run tools:update         # Upgrade mise-managed tools (install does not upgrade)
mise run brew:upgrade         # Upgrade all Homebrew packages
mise run brew:update          # Preview changes to the Brewfile
mise run nvim:update          # Update Neovim plugins and commit lock file
mise run skills:check         # Fail if an agent skill is duplicated across skill directories
mise run agent-review:test    # Run agent-review.nvim tests headless
```

Use `brew update` directly to refresh Homebrew's package metadata. Use the Brewfile preview to decide which installed packages belong in the shared manifest.

### Antigravity CLI

Mise installs `agy`. Run `agy` from a project and sign in with the Google
account that owns your subscription; `/usage` shows your quota. Upgrade it
with `mise run up:ai`, not `agy update`.

`mise run dot:install` applies the portable preferences in
`packages/antigravity-cli/settings.defaults.json`. To reapply them on their
own, run `mise run agy:settings` from this checkout. Shared keys win, but
workspace trust and other unmanaged settings stay in the regular local
`~/.gemini/antigravity-cli/settings.json` file. The shared settings select
Tokyo Night and Request Review mode. No launcher is needed.

The installer links the shared agent instructions to `~/.gemini/AGENTS.md`,
Antigravity lifecycle hooks from `packages/antigravity-cli/hooks.json` and
`packages/antigravity-cli/hooks/` to `~/.gemini/config/`, and
Antigravity-specific skills from `packages/antigravity-cli/skills/` to
`~/.gemini/config/skills`. `agy` already discovers the shared skills in
`~/.agents/skills/`.

Use `/retitle` or `/retitle <focus hint>` in `agy` to rename the active
conversation from its recent direction (and update the containing Rex tab when
running in Rex). Unlike Pi's extension, it runs as a skill turn via the local
`ConversationService` API; use built-in `/rename <title>` to set an exact title
without a model turn. In Rex, the `rex-title-sync` hook mirrors the
conversation's title (including auto-generated titles, resumed sessions, and
`/rename` changes) to the containing Rex tab on session start, turn start, and
turn stop.

### Pi configuration

`mise run dot:install` links Pi's shared instructions and the
`extensions/`, `prompts/`, and `themes/` directories into `~/.pi/agent/`.
Add those resources under `packages/pi/agent/`.

Edit `packages/pi/agent/settings.defaults.json` for shared preferences, then
run `mise run pi:settings` on each machine. It merges the checked-in keys into
the local `~/.pi/agent/settings.json`: shared keys win, while other settings
and Pi's generated state stay local. Credentials and sessions are not synced.

Projects and Agent PR Alerts each use a published npm extension paired with
a matching CLI from a locked GitHub release. Install the CLIs before loading
the extensions in a fresh Pi session. Use
`mise run personal:update` to check these and the other personal runtime tools.
`mise run personal:update --apply` prepares pin and lock changes for review; it
does not install anything. Review release notes, including any state migration
or service restart, before applying new pins with `mise install --locked` and
`mise run pi:settings`. Keep one install of each extension in the shared profile.

Pi names a saved chat after its first exchange. If the topic changes, use
`/retitle` or `/retitle <focus hint>` to generate a new name from recent
conversation without adding a chat turn. You can also ask Pi to rename this
chat in plain English, or set an exact title without a model call with
`/name <title>`. All three rename the same Pi chat in any terminal. In Rex,
the chat name also becomes the title of the tab containing that Pi pane,
regardless of which Rex session it’s in or which tab is focused.

In Rex, type `/btw` to open or focus a floating Pi side chat. It starts with
a copy of the current conversation (through the last completed turn if Pi
is busy) and offers only the `read`, `grep`, `find`, and `ls` model tools.
`/btw <question>` sends the first question in a new side chat, or adds it
to the composer of an existing one without submitting it. Use Rex’s
**Move Pane to New Tab** action to give the live chat its own tab.

The side chat has its own transcript and never steers the parent turn.
With `--no-session`, it starts blank and stays unsaved. Outside Rex,
`/btw <question>` gives a tool-free one-shot answer in a Pi overlay; press
`q` or Escape to close it. Use `/reload` to pick up the extension in an open chat.

### JJ Workflows plugin

With Python 3 and the signed-in Codex CLI available, run:

```sh
mise run codex:release-jj-workflows
```

The task starts Codex in your terminal. The release skill reads the current
private release, builds the next patch version from the shared skills, and
uses Plugin Creator to update the existing plugin. Approve the upload in
the terminal when prompted. If the bundle is unchanged, the skill skips
the upload.

To just build a ZIP, run `mise run codex:bundle-jj-workflows 0.1.2` with the
intended version. The task prints the archive path.

## Troubleshooting

To ensure Neovim supports strikethrough and undercurl support, follow [these instructions](https://wezfurlong.org/wezterm/faq.html#how-do-i-enable-undercurl-curly-underlines).

## Inspiration

This dotfiles repository was inspired by:

- [hjdivad/dotfiles](https://github.com/hjdivad/dotfiles)
- [dkarter/dotfiles](https://github.com/dkarter/dotfiles)
