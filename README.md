# emakicc.nvim

[日本語](README.ja.md)

Use Claude Code inside a Neovim split, rendered as a GUI instead of a TUI. Mermaid diagrams, tables and code blocks are drawn as they would be in a desktop app, and you never leave Neovim.

![Demo: asking a question from Neovim, a diagram streaming in, zooming into it, and the pane following a colorscheme change](docs/demo.webp)

<sub>[Higher-quality video](docs/demo.mp4). The demo is generated, not screen-captured: a real Neovim session is recorded (its screen contents and the images sent to the terminal) and redrawn, and the reply is scripted. Regenerate it with `make demo-video`.</sub>

The name combines *emaki* (絵巻, a Japanese picture scroll) with *cc* for Claude Code: a conversation you scroll through, with pictures in it.

> This project is experimental. It has been tried on macOS with Ghostty and Rex, and only those two are supported, either directly or inside tmux (see "Inside tmux"). There is no plan to support other terminals or operating systems, and nothing has been checked on them.

## Features

- **Rendered responses.** Markdown, highlighted code, tables and mermaid diagrams. A diagram is drawn while it is still streaming and grows line by line.
- **Zoom viewer for diagrams.** Open any diagram in a full-width viewer, then pan and zoom with the trackpad, the mouse or the keyboard. A minimap shows where you are.
- **Sessions as tabs.** Start a new conversation, resume a past one from a list, or fork the current one into a new tab that keeps its context.
- **Open files from the conversation.** A path such as `host/main.ts:42` in a response opens in your editor at that line, by click or by a Vimium-style key hint.
- **Copy.** Drag over text in the pane to copy it, or copy a code block, a diagram's source or a whole response with a key or a click. It goes into Neovim's registers.
- **Permission prompts.** When Claude asks to write a file or run a command, a card shows what it will do. Answer with a key (`y` / `a` / `n`) or a click.
- **Search the conversation.** Press `/` in the pane to search, then `n` / `N` to move between matches.
- **Edit diffs.** Each edit Claude makes shows as a diff with line numbers under its row. `gd` opens the whole change in Neovim's diff view.
- **Status line.** Your Claude Code `statusLine` appears under the prompt with its colors. The bar above the prompt shows the permission mode and `✻ model effort`, as in Claude Code.
- **Subagent sessions.** While a subagent (the Agent tool) runs, its row lists the tools it uses and shows what it is doing, how many tools it has used and for how long. Click **セッション ↗** on the card or press `gs` (`:EmakiccSubagent`) to drill into the subagent's full conversation (live while running, or loaded from Claude Code's transcript after resuming), then press `q`, `<Esc>`, `<BS>`, or `gs` to return.
- **Task list.** When Claude keeps a task list, it stays pinned at the bottom of the pane with a mark for each item's state.
- **Completion in the prompt.** Type `/` for slash commands (built-in ones, your skills and plugin commands) and `@` for files, as in Claude Code's own prompt.
- **Edited files reload.** When Claude changes a file you have open, the buffer reloads, even in the middle of a response.
- **Editor integration.** Send the visual selection to the prompt as `@file#L3-5`.
- **Your colorscheme.** The pane, the code and the diagrams use the colors of the active Neovim colorscheme, and follow `:colorscheme` while it is open.
- **Neovim input.** The prompt is an ordinary buffer, so your editing keys work. The pane scrolls with `j`/`k` and with the trackpad.

## Requirements

- Neovim 0.12 or later
- A terminal that supports the kitty graphics protocol with Unicode placeholders. Only Ghostty and Rex are supported and checked. Other terminals may work if they implement the protocol, but they are neither tested nor supported, and there is no plan to change that.
- [Bun](https://bun.sh)
- Google Chrome. The default path is the macOS one; set `EMAKICC_CHROME` to use another binary.
- The [Claude Code](https://claude.com/claude-code) CLI (`claude`), Google Antigravity CLI (`agy`), or OpenAI Codex CLI (`codex`), logged in
- Inside tmux: tmux 3.3 or later, set up as in "Inside tmux"

### Inside tmux

tmux drops the image commands the pane is drawn with unless it is told to pass them through to the terminal. Without that, the prompt and the status bar show but the conversation stays blank. Put this in your tmux config (`~/.config/tmux/tmux.conf` or `~/.tmux.conf`):

```tmux
# Pass the image commands through to the terminal, even while the window is not visible
set -g allow-passthrough all
# Pass 24-bit colors through (the image's place on screen is marked with a color). Use your terminal's TERM.
set -as terminal-features ',xterm-ghostty:RGB'
```

- `allow-passthrough` needs tmux 3.3 or later. If it is not `all` for the pane emakicc opens in, emakicc sets it to `all` for that pane only (`set-option -p`) and leaves the rest of tmux alone. The config line makes it apply to every pane from the start.
- `all` rather than `on`: with `on`, tmux drops what a pane sends while its window is not visible, so after you switch back the pane would show an old frame until something changes.
- Checked with tmux 3.8 in Ghostty.

## Installation

emakicc is installed with [lazy.nvim](https://github.com/folke/lazy.nvim). Other plugin managers are not supported.

```lua
{ "tyzerrr/emakicc.nvim", opts = {} }
```

That is the whole spec. The plugin ships its own `lazy.lua`, which lazy.nvim merges into yours. It provides:

- the build step (`bun install && make web`), which bundles the chat page into `web/dist`,
- lazy loading on the first `:Emakicc…` command or mapped key,
- the keys below.

| Key | What it does |
|---|---|
| `<leader>ac` | Show or hide the pane |
| `<leader>an` | Start a new session |
| `<leader>ar` | Resume a past session |
| `<leader>ad` | Fork the current session |
| `<leader>ax` | Close the session tab |
| `<leader>af` | Toggle the pane width |
| `<leader>aF` | Toggle fullscreen mode |
| `<leader>az` | Open the nearest diagram in the zoom viewer |
| `<leader>as` | Search the conversation |
| `]a` / `[a` | Next / previous session |
| `<C-l>` (visual) | Put the selection into the prompt |

Options go in `opts` (see "Configuration"). For example, to choose the model and effort:

```lua
{ "tyzerrr/emakicc.nvim", opts = { model = "opus", effort = "high" } }
```

To change a key, map your own in the spec. To remove a default, set it to `false`:

```lua
{
  "tyzerrr/emakicc.nvim",
  opts = {},
  keys = {
    { "<leader>ac", false },
    { "<leader>cc", function() require("emakicc").toggle() end, desc = "Toggle Claude Code" },
  },
}
```

The repository is private for now. For a local clone, use `dir = "~/path/to/emakicc.nvim"` instead of the name. lazy.nvim does not install or update a local clone, so run `:Lazy build emakicc.nvim` yourself, once at first and again after you pull. After a pull, `:Lazy pkg` makes lazy.nvim read the plugin's `lazy.lua` again. If the page has not been built, opening the pane reports the command to run.

To try it without touching your config, clone the repository and run `make demo` inside a supported terminal. It starts Neovim with a minimal config that has the same keys.

## Usage

### Sessions

| Function | Command | What it does |
|---|---|---|
| `toggle()` | `:EmakiccToggle` | Show or hide the pane. A hidden conversation keeps running. |
| `toggle_fullscreen()` | `:EmakiccFullscreen` | Switch between fullscreen mode (filling the whole terminal) and the split pane. Opens in fullscreen when closed. |
| `new_session(provider?)` | `:EmakiccNew [provider]` | Start a new conversation in a new tab. Pass `claude`, `antigravity`, or `codex` to open that provider. |
| `resume_session()` | `:EmakiccResume` | Pick a past conversation in this directory and continue it. |
| `mcp_servers()` | `:EmakiccMcp` | Show MCP servers and auth status, and authenticate unauthenticated servers in the system browser. |
| `fork_session()` | `:EmakiccFork` | Start a new conversation that keeps the context of the current one. The original stays as it is. |
| `next_tab()` / `prev_tab()` | `:EmakiccNext` / `:EmakiccPrev` | Switch tabs. |
| `close_tab()` | `:EmakiccCloseTab[!]` | Close the current session tab (skip confirmation with `!`). Also available via `Q` in pane/prompt normal mode or `/exit` (`/close`, `/quit`) in the prompt. |
| `send_selection()` | `:EmakiccSend` | Put the visual selection into the prompt as `@file#L3-5`. |
| `paste_image()` | `:EmakiccPasteImage` | Attach an image from the system clipboard (screenshot or image path) as `[Image #N]`. Also mapped to `<C-v>` in insert mode in the prompt and `<leader>ap`. |
| `close()` | `:EmakiccClose` | End everything: all conversations, Chrome and the pane. |

Tabs are listed above the prompt. A tab that finished responding in the background is marked with ✓. A resumed or forked tab shows the earlier conversation.

Past conversations are the ones Claude Code saved for the current working directory.

### Prompt and pane

| Where | Key | What it does |
|---|---|---|
| Prompt | `Enter` | Send |
| Prompt (insert) | `Shift+Enter` | New line |
| Prompt | `↑` / `↓` | Go through earlier prompts (see "Earlier prompts") |
| Prompt (normal) | `<C-d>` `<C-u>` `<C-e>` `<C-y>` | Scroll the conversation |
| Prompt (normal) or pane | `<Esc>` / `<C-c>` | Interrupt the response. The prompt you sent returns to the prompt window (see "Interrupting") |
| Prompt or pane | `Shift+Tab` | Switch the permission mode, as in Claude Code (see "Status") |
| Pane | `j` `k` `<C-d>` `<C-u>` `gg` `G` | Scroll |
| Pane | `i` / `Enter` | Go to the prompt |
| Pane | `f` | Toggle between full width and the normal width |
| Pane / prompt (normal) | `F` / `<C-w>F` | Toggle between fullscreen mode and the split pane |
| Over the pane | Trackpad or wheel | Scroll, wherever the focus is |
| Both | `q` | Hide the pane |

### Interrupting

As in Claude Code, `Esc` in normal mode interrupts the response. `Ctrl-C` does the same.

- If nothing has come back yet, the prompt you sent leaves the conversation and returns to the prompt window, so you can fix a prompt you sent by mistake and send it again. This also works while Claude is still thinking.
- Once output has started (text, or a tool Claude began to use), the prompt still returns to the prompt window, but the conversation keeps it along with what was written so far, so you can see what happened before the interrupt.
- If you have already typed something in the prompt window, the sent prompt does not return, so your text is not overwritten.
- `Esc` in insert mode only leaves insert mode. To take back a prompt right after sending it, press `Esc` twice.
- In the pane, `Esc` closes the diagram viewer while it is open.
- A prompt taken out of the pane before any output is gone from the pane, but Claude still has it in its context as an interrupted request. emakicc runs Claude Code without its own screen, which gives no way to rewind the conversation.

### Earlier prompts

As in Claude Code, `↑` on the first line of the prompt window brings back the prompt you sent before. Press it again to go further back. `↓` on the last line goes the other way, and past the newest prompt it brings back what you were typing. This works in insert and normal mode.

- You can go back through the newest 100 prompts sent from the same directory, whichever tab sent them and even after you reopen the pane.
- Prompts sent from Claude Code in the same directory (`~/.claude/history.jsonl`) are included. Pasted text comes back in full when Claude Code still has it. emakicc only reads that file and never writes to it.
- emakicc records the prompts it sends in `stdpath("state")/emakicc/history.jsonl`. It runs Claude Code without its own screen, so they do not go into Claude Code's own history.
- Inside a multi-line prompt, and while the completion list is open, `↑` and `↓` work as usual.

### Completion

| Type | You get |
|---|---|
| `/` at the start of the prompt | The slash commands Claude Code accepts: built-in commands such as `/compact`, `/context` and `/model`, your skills, and plugin commands. Each shows its arguments and description. |
| `/model ` | The models you can switch to, with their names and descriptions. |
| `/effort ` | Everything Claude Code's `/effort` accepts: `low`, `medium`, `high`, `xhigh`, `max`, `auto`, `ultracode on` and `ultracode off`, with what each means. |
| `/resume ` | Past conversations in this directory, by title. Picking one puts its ID after `/resume`. |
| `@` at the start of a word | Context mentions (`@diagnostics` for LSP diagnostics, `@diff` for uncommitted git diff, `@buffers` for open buffers) and files/folders in the working directory. In a git repository, files that `.gitignore` excludes are left out. |

Typing narrows the list (fuzzy), and so does `Backspace`. `Enter` puts in the highlighted item and sends it at once, as in Claude Code. `Tab` only puts it in, so you can add arguments. For a file (`@`), `Enter` also only puts it in. `<C-n>` / `<C-p>` move, `<C-e>` closes the list, and `<C-Space>` opens it again.

- **Where the list comes from:** emakicc asks Claude Code for its list when Claude Code starts, so the list matches your version and setup.
- **`/resume`:** Claude Code does not offer this command when it runs without its terminal UI, so emakicc runs it itself. Alone, it opens a Telescope-style floating fuzzy picker (`resume_session()`) where you can fuzzy-search across titles, IDs, and past conversation history with a live Markdown preview (`<C-n>`/`<C-p>` to move, `<C-u>`/`<C-d>` to scroll the preview, `<CR>` to resume, `<Esc>` to cancel). With a conversation ID, or a word from a title that matches only one conversation, it resumes that one at once; when multiple conversations match or the match is in conversation history, the picker opens pre-filled with your query so you can check the preview before resuming. The conversation opens in a new tab; if you have not asked anything in the current tab yet, it takes that tab's place.
- **`/mcp`:** opens a Vim-bound floating picker (`mcp_servers()`) listing configured MCP servers and their authentication status (with unauthenticated servers sorted to the top). Move with `j`/`k`/`gg`/`G`, press `Enter` (or `a`) to open OAuth authentication in the system browser, `R` to reconnect, `r` to refresh, `y` to copy the URL, and `q`/`<Esc>` to close. Returning to Neovim after completing browser authentication automatically reconnects and updates the status.
- **`/clear`:** a divider marks where the new conversation starts. Earlier messages stay on screen, but Claude no longer sees them.
- **Commands that open a menu in the terminal UI:** some do nothing useful here, such as the color or focus settings. Others that exist only in the terminal UI (for example `/help`, `/status` or `/permissions`) are not in the list at all.
- **Other completion plugins:** emakicc turns off blink.cmp in the prompt (`vim.b.completion = false`), so two lists don't appear at once.

### Opening files and links

A path in the conversation is underlined when it looks like a file: inline code or a link such as `host/main.ts`, `host/main.ts:42`, `host/main.ts:42:7`, `host/main.ts#L42-50` or `@host/main.ts#L42`, and the file shown on a tool line or in a permission card. Relative paths are taken from the directory Neovim started in.

| Where | Key | What it does |
|---|---|---|
| Prompt or pane (normal mode) | `gf` | Label every path in view with a letter, then press the letter to open it. If only one is in view it opens at once. `<Esc>` cancels. |
| The path | Click | Open it |
| Anywhere | `:EmakiccFollow` | Same as `gf`, for use from an editor window |
| A web link | Click | Open it in your default browser |

The file opens in the editor window you are in, or the one you were in before, and the cursor goes to the line. If the pane is the only window, a new window is made on the left. A path that does not exist gives a notification.

### Searching

| Where | Key | What it does |
|---|---|---|
| Pane | `/` | Ask for a word, highlight every match and jump to the first one below the top of the view |
| Pane | `n` / `N` | Next / previous match (wraps around). While a permission prompt waits, `n` still denies. |
| Anywhere | `:EmakiccSearch [word]` | Same as `/`, from any window |

A notice shows which match you are on, such as 検索 2/11. The search ignores case unless the word has a capital letter (like Vim's `smartcase`). Text inside diagrams is not searched. Switching tabs clears the highlights.

### Copying

The text goes to the unnamed register, `"0` and `"+` (when your Neovim has a clipboard). Text you drag over goes in as characters, so `p` pastes it inside a line. The others go in as whole lines, so `p` pastes them as lines.

| Where | Key | What it copies |
|---|---|---|
| Pane | Drag over text with the mouse. Double-click for a word, triple-click for a paragraph | The selected text, as soon as you release the button |
| Pane | `[count]j`/`k`, `h`/`l`, `w`/`b`/`e`, `0`/`^`/`$`, `[count]gg`/`G`, `H`/`M`/`L`, `{`/`}`, `zz`/`zt`/`zb`, `:EmakiccGoto <line>` | Read-only Vim navigation with hybrid (absolute + relative) line numbers |
| Pane | `V` / `v` → move → `y` (`o` swaps ends), `yy` / `Y` / `[count]yy` / `y<motion>` | Yank selected lines/characters or motion range into Neovim registers |
| Pane | `gm` (`:EmakiccDiagram`) | Pick a diagram with letter hints, then `y` (Mermaid source), `p` (PNG image to system clipboard), or `z`/`<CR>` (zoom) |
| Pane | `ym` / `]m` / `[m` | Quick-copy diagram Mermaid source / jump to next or previous diagram |
| Prompt or pane (normal mode) | `gy` | The code block nearest the middle of the pane. For a mermaid diagram, its source. |
| Prompt or pane (normal mode) | `gY` | The latest response, as markdown |
| The code block or diagram | Click **コピー** | That block |
| Anywhere | `:EmakiccYankCode` `:EmakiccYankResponse` | Same as `gy` `gY`, for use from an editor window |

### Status

- **Above the prompt (right end):** the permission mode with Claude Code's marks (such as `⏵⏵ auto`, `⏵⏵ accept edits` or `⏸ plan`), then `✻ Opus 5.5 Medium`: the model and the effort level. They show before your first prompt, and `/model` and `/effort` update them.
  - **Switching the mode:** `Shift+Tab` in the prompt (insert or normal mode) or the pane goes to the next mode in Claude Code's order: `default` → `acceptEdits` → `plan` → `bypassPermissions` → `auto` → `default`. `bypassPermissions` is in the cycle only when Claude Code was started in that mode, and `auto` only when the current model supports it. `:EmakiccMode plan` picks a mode by name, including `dontAsk`, and `:EmakiccMode` alone works like `Shift+Tab`. The new mode applies right away, even in the middle of a response, and stays after Claude Code restarts. If Claude Code refuses a mode, the bar goes back and a message says why.
  - **Effort:** Claude Code does not report the effort it uses. emakicc asks a separate `claude -p --no-session-persistence "/effort status"`, which costs nothing, writes no session and runs no hooks. Asking inside the conversation would add the answer to Claude's context and to the resume list. The answer follows your settings and the model's own default, and is asked again when the model changes and every few minutes. A level you pick with `/effort` wins.
- **Under the prompt:** if your Claude Code settings have a `statusLine` command, emakicc runs it the way Claude Code does. The command gets the session, model, workspace, cost, context use and plan rate limits as JSON on stdin, and its output appears under the prompt with its colors, one window row per line. It runs again when a response ends, when the model changes, when new rate limits arrive, and every 10 seconds, so a clock in it stays roughly current. Basic 16 colors follow your colorscheme's terminal colors.

### Task list

Claude Code can keep a task list while it works (the TaskCreate and TaskUpdate tools, or TodoWrite in older versions). emakicc pins the current list at the bottom of the pane: ☐ not started, ◐ in progress, ☑ done. Each tab has its own list. The list hides once every item is done.

These tools are off by default under `claude -p`, so emakicc starts Claude Code with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`. To keep them off, set `CLAUDE_CODE_ENABLE_TODO_TOOLS=0` in the environment Neovim starts with.

### Files Claude edits

Saving a buffer that still holds the old text would undo Claude's change, so emakicc reloads open buffers whose file changed on disk. It checks after every tool result, not only Edit and Write, because a Bash command can change files too. It also checks when a response ends. Your `autoread` setting does not matter, and no prompt interrupts you.

- **Unsaved changes are kept.** A buffer with unsaved changes is not reloaded. You get a warning instead, and can run `:e!` to take Claude's version or `:w` to keep yours.
- **Deleted files are kept too.** When Claude deletes a file you have open, the buffer keeps its text and you get a warning.

### Edit diffs

When Claude edits or writes a file, its row in the conversation shows the change with line numbers, `+`/`-` marks and the count of added and removed lines. Long changes show their first 20 lines. Diffs also show in a resumed conversation.

| Where | Key / command | What it does |
|---|---|---|
| Prompt or pane (normal mode) | `gd` | Open the edit nearest the middle of the pane in a new tab page: the file before the edit on the left, after it on the right, in Neovim's diff view. `q` closes it. |
| Anywhere | `:EmakiccDiff` | Same as `gd`, for use from an editor window |

The two sides are the file as Claude saw it right before and right after that edit, not the file on disk now.

### Permission prompts

Claude Code decides most tool uses from your own settings (`permissions` and the permission mode in `settings.json`). Only what those settings leave undecided is asked on screen. A card in the conversation shows the command, or the file and the lines to be written, and the status line above the prompt shows what is waiting.

| Where | Key | What it does |
|---|---|---|
| Prompt or pane (normal mode) | `y` | Allow this once |
| Prompt or pane (normal mode) | `a` | Allow, and remember it. The card says what is remembered: edits for this session, or a rule saved to your Claude Code settings. |
| Prompt or pane (normal mode) | `n` | Deny. Claude is told and carries on. |
| The card | Click a button | Answer that card |
| Anywhere | `:EmakiccAllow` `:EmakiccAllowAlways` `:EmakiccDeny` | Same as `y` `a` `n`, for use from an editor window |

- When several requests wait at once, the keys answer the oldest first. The status line shows how many more are waiting.
- `y` `a` `n` keep their usual meaning while nothing is waiting.
- If the pane is hidden or another tab is waiting, you get a notification, and the tab is marked with `!`. Claude does not continue until you answer.
- `Ctrl-C` interrupts the response and withdraws the waiting requests.
- To be asked for more, set `permission_mode = "manual"` (see below), or tighten your Claude Code permissions.

### Zoom viewer

| Input | What it does |
|---|---|
| Click **⤢** on a diagram, double-click the diagram, or press `z` | Open the viewer. `z` picks the diagram nearest the middle of the pane. |
| Drag, two-finger scroll, or `h` `j` `k` `l` | Pan |
| `Ctrl` + scroll, `i` / `o`, or the toolbar buttons | Zoom in and out. Scrolling zooms around the pointer. |
| Pinch on the trackpad (macOS, see below) | Zoom in and out around the pointer |
| Click the minimap | Jump to that part of the diagram |
| `r` or the toolbar button | Fit the whole diagram |
| `q`, `Esc` or ✕ | Close the viewer |

While the viewer is open the pane takes the full width, and returns to its previous width when the viewer closes. Zoom stops at three times the natural size.

![The zoom viewer with its minimap](docs/viewer-zoomed.png)

#### Pinch to zoom

Terminals do not pass trackpad pinches to the programs running in them, so emakicc reads them from macOS itself while the viewer is open. This is on by default on macOS; set `pinch_zoom = false` to turn it off.

- It runs a small helper (`macos/pinch.swift`) that watches gesture events for the whole screen. The helper is compiled the first time it is needed, which requires the Swift compiler (`xcode-select --install`).
- macOS only allows this for apps with the **Input Monitoring** permission. The first time, macOS asks for it on behalf of your terminal app. Allow it in System Settings > Privacy & Security > Input Monitoring, then restart the terminal. Until then, emakicc shows a notice each time you open the pane and use the viewer. The helper asks only for gesture events and does not receive key presses.
- Pinches are used only while the viewer is open and the terminal is the frontmost app. The helper stops when the viewer closes.
- In Rex, a pinch also zooms the Rex pane. Turn that off in Rex's settings if you use both.

## Configuration

Pass options to `setup()` (the `opts` table in lazy.nvim). The defaults are shown.

```lua
require("emakicc").setup({
  width_percentage = 0.5,   -- pane width as a share of the screen
  fullscreen = false,       -- open in fullscreen mode (filling the whole terminal)
  input_height = 5,         -- prompt height in lines
  wheel_step = nil,         -- pixels per wheel event; defaults to three lines
  wheel_zoom = 0.03,        -- zoom change per Ctrl+scroll event (about 3%)
  viewer_fullwidth = true,  -- widen the pane while the zoom viewer is open
  line_numbers = true,      -- show hybrid (absolute + relative) line numbers in the pane
  font_scale = 1.0,         -- base font scale in the pane (also automatically follows terminal <Cmd+> / <Cmd-> font zoom)
  pinch_zoom = nil,         -- zoom the viewer with a trackpad pinch; on by default on macOS, needs the Input Monitoring permission (see "Pinch to zoom")
  provider = "claude",      -- default provider ("claude", "antigravity", or "codex")
  providers = nil,          -- per-provider settings (e.g. { antigravity = { cmd = "agy", args = { "acp" }, model = "gemini-4-neon", effort = "high", mode = "default" }, codex = { cmd = "codex", model = "gpt-6-luna", effort = "high", mode = "default" } })
  append_system_prompt = nil, -- extra instruction for the agent; defaults to asking for mermaid diagrams
  model = nil,              -- model passed as --model, an alias ("opus") or a full ID ("claude-opus-5-5"); nil follows your Claude Code settings
  effort = nil,             -- effort level passed as --effort ("low" ... "max"); nil follows your settings and the model default
  permission_mode = nil,    -- Claude Code permission mode ("manual", "acceptEdits", ...); nil follows your settings
  claude_cmd = "claude",
  bun = "bun",
  dpr = nil,                -- pixel density; guessed from the cell size when nil
  theme = nil,              -- nil follows the colorscheme; see "Colors" below
})
```

### Colors

By default the pane takes its colors from the active colorscheme and updates when the colorscheme changes.

| Part of the pane | Highlight group |
|---|---|
| Background and text | `Normal` |
| Secondary text | `Comment` |
| Links and diagram borders | `Function` |
| Headings | `Title` |
| Tool results and errors | `DiagnosticOk`, `DiagnosticError`, `DiagnosticWarn` |
| Code | `Keyword`, `String`, `Comment`, `Function`, `Number`, `@property`, `Type` |

Code block backgrounds and borders are mixed from the background and text colors.

The bar above the prompt uses these groups. Link or set them to change the colors.

| Part of the bar | Highlight group | Default |
|---|---|---|
| ✻ | `EmakiccClaude` | `#d97757` |
| ✦ | `EmakiccAntigravity` | `#4285f4` |
| ◈ | `EmakiccCodex` | `#10a37f` |
| Effort | `EmakiccEffort` | `Comment` |
| Mode | `EmakiccModeDefault`, `EmakiccModeAuto`, `EmakiccModeAcceptEdits`, `EmakiccModePlan`, `EmakiccModeBypass`, `EmakiccModeDontAsk` | `Comment`, `DiagnosticWarn`, `DiagnosticHint`, `DiagnosticInfo`, `DiagnosticError`, `DiagnosticError` |

If `Normal` has no background (a transparent setup), the pane cannot be transparent, so it uses a built-in dark or light background chosen by `'background'`. Set `bg` to match your terminal:

```lua
theme = { bg = "#1a1b26" }   -- override individual colors (#rrggbb only)
theme = false                -- ignore the colorscheme and use the built-in dark palette
```

The keys you can override are `bg`, `fg`, `dim`, `accent`, `heading`, `ok`, `err`, `warn`, `card`, `user`, `line`, `border`, and `syn_keyword`, `syn_string`, `syn_comment`, `syn_func`, `syn_number`, `syn_attr`, `syn_type`.

## How it works

```
Neovim (Lua)                               Host (TypeScript on Bun)
 sends the prompt ───────────────────────▶ runs `claude -p` and reads its streamed events
 sends keys, wheel and mouse events ─────▶ updates and drives a chat page in headless Chrome
 tells the terminal to show an image ◀──── writes each changed frame as a PNG file
```

- Claude Code runs headless (`claude -p --output-format stream-json --include-partial-messages`). There is no TUI.
- The pane is a buffer filled with Unicode placeholder cells. The terminal draws the image where those cells are, so the image follows Neovim's own redraws and splits.
- Frames are not sent through the terminal. The host writes a temporary file and Neovim sends only its path (kitty graphics protocol, `t=t`).
- Only Neovim writes to the terminal (`nvim_ui_send`).

## Performance

Measured on an M4 Pro with Ghostty 1.4.0 and Neovim 0.12.6. Latency is the time from an input to Neovim writing the image command.

| Frame size | Scroll latency (median / 95%) | Held scroll |
|---|---|---|
| 448×969 | 16 ms / 31 ms | 58 fps |
| 896×1938 | 24 ms / 36 ms | 56 fps |
| 1164×2518 | 34 ms / 48 ms | 60 fps |

The terminal takes another 1–3 ms to load a frame. Nothing is redrawn while the page is idle.

Waiting time is dominated by Claude Code itself. In a comparison across five kinds of question, Claude Code took 2–18 seconds to produce its first character, while the pane showed each update 0.02–0.06 seconds after it arrived.

## Limitations

- **Claude cannot ask multiple-choice questions or ask you to approve a plan.** Permission prompts work, but the `AskUserQuestion`, `EnterPlanMode` and `ExitPlanMode` tools have no screen yet, so they are turned off.
- **The conversation is an image.** Neovim's `v` and the terminal's own selection cannot select its text. Drag with the mouse in the pane instead, or use the copy keys (see "Copying"). The text can be searched (see "Searching").
- **Only paths in inline code or links are clickable.** A path written as plain text in a sentence is not detected, and only well-known file extensions count.
- **Mouse precision is one cell.** Terminals report the pointer position in cells, so dragging moves in steps of one cell.
- **Narrow panes shrink wide diagrams.** Use `f` or the zoom viewer.
- **Only Ghostty and Rex on macOS, directly or inside tmux.** Other terminals, Linux and Windows are not supported. They have not been tried, and there is no plan to support them. Inside tmux, only Ghostty has been checked.

## Development

```sh
bun install
make test    # type check, unit tests (Bun and plenary); a few seconds
make e2e     # end-to-end tests; about four minutes
make demo    # Neovim with a minimal config
make bench   # opens a Ghostty window and measures latency
make demo-video  # regenerates docs/demo.webp and docs/demo.mp4 (needs ffmpeg)
```

`bench/` also has scripts that drive Neovim in a pseudo terminal (`pty-*.py`) and that check a real config for conflicts (`compat_check.lua`).

### End-to-end tests

The e2e tests run the real host, headless Chrome, chat page and Neovim. Only three things are replaced:

- **Claude Code** is replaced by `e2e/fake-claude.ts`, which takes the same arguments and speaks the same stream-json protocol but returns scripted replies. Put `scenario:<name>` in a prompt to pick a reply (a diagram, a slow reply, a tool call, a crash and so on).
- **The terminal** is replaced by the test itself, which reads each image command, opens the image file, checks its size and deletes it as a real terminal would.
- **The pinch helper** (`macos/pinch.swift`) is replaced by `e2e/fake-pinch.sh`. The real one needs a macOS permission and a finger on the trackpad, so the test feeds pinch amounts to the stand-in.

| Command | What it runs | What it covers |
|---|---|---|
| `make e2e-host` | `e2e/host/*.test.ts` (Bun) | The host, Chrome and the page. The test plays Neovim and the terminal, and checks the pixels of the frames. |
| `make e2e-nvim` | `e2e/nvim/*_spec.lua` | Neovim in a pseudo terminal: windows, keys, mouse, colorschemes, resizing, closing and quitting. |

Spec files whose name starts with `tmux_` run Neovim inside a tmux of their own (its own socket and an empty config, so your tmux is not touched), with the test playing the terminal outside it. They need `tmux` on the PATH.

Each spec file ends with a check that no process, frame file or Chrome profile is left behind.

Useful options for the Neovim side:

```sh
python3 e2e/nvim/run.py -v e2e/nvim/pane_spec.lua   # one file, with every test listed
python3 e2e/nvim/run.py --filter "拡大ビューア"        # only tests whose name contains the text
python3 e2e/nvim/run.py --keep                      # keep the temp directory for inspection
```

The Neovim tests need `python3` (standard library only) and macOS or Linux.
