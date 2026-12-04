local home_session_label = "Agent Home"
local agents = { pi = "Pi", codex = "Codex", claude = "Claude Code" }

local function terminal(cwd, command)
  return rex.layout.block{
    flavor = "com.superlogical.terminal.shell",
    options = { cwd = cwd, command = command },
  }
end

local function agent_home_session(cwd)
  local session_id
  local result = assert(rex.call("session.list"))
  for _, session in ipairs(result.sessions or {}) do
    if session.label == home_session_label then
      if session_id then
        error("More than one Rex session is named Agent Home. Rename the extra session before starting a task.", 0)
      end
      session_id = session.session_id
    end
  end
  if session_id then return session_id end

  -- Keep a shell for resuming conversations even after the last task tab closes.
  local created = assert(rex.call("session.create", {
    label = home_session_label,
    initial_windows = { { window_label = "Home", layout = terminal(cwd) } },
  }))
  return created.session_id
end

rex.action{
  name = "new_pi_task",
  title = "New Pi Task…",
  description = "Start a named Pi conversation in the Agent Home session.",
  args = { title = "string?", agent = "string?", cwd = "string?" },
  run = function(ctx, args)
    local agent = args.agent or "pi"
    local agent_label = agents[agent]
    if not agent_label then error("Choose pi, codex, or claude.", 0) end

    local title = args.title
    if title == nil then
      local reason, detail
      title, reason, detail = rex.ui.input{
        title = "New " .. agent_label .. " task",
        placeholder = "MST keyer, K4 bench, …",
        confirm = "Start task",
      }
      if title == nil then
        if reason == "cancelled" then return end
        error("Could not ask for a task title: " .. (detail or reason), 0)
      end
    end
    title = title:match("^%s*(.-)%s*$")
    if title == "" or title:find("%c") then
      error("Enter a task title on one line.", 0)
    end

    local home = assert(os.getenv("HOME"), "HOME is not set") .. "/src/agent-home"
    local instructions = io.open(home .. "/AGENTS.md", "r")
    if not instructions then error("Agent Home not found at " .. home, 0) end
    instructions:close()

    local cwd = args.cwd or home
    if args.cwd then
      -- Rex otherwise silently falls back to the user's home directory.
      local directory = cwd:sub(1, 1) == "/" and io.open(cwd .. "/.", "r")
      if not directory then error("Working directory is not an accessible absolute path: " .. cwd, 0) end
      directory:close()
    end

    local command = { agent }
    if agent == "pi" or agent == "claude" then
      command = { agent, "--name", title }
    end

    local session_id = agent_home_session(home)
    local switching_sessions = ctx.session_id ~= session_id
    if switching_sessions then
      assert(rex.call("session.attach", { session_id = session_id }))
    end
    local window = assert(rex.session.new_window{
      session_id = session_id,
      window_label = title,
      layout = terminal(cwd, command),
    })
    if switching_sessions and ctx.client_id and (ctx.origin == "palette" or ctx.origin == "key") then
      rex.client.queue("session.select", { session_id = session_id, window_id = window.window_id })
    end
    return { session_id = session_id, window_id = window.window_id, block_ids = window.block_ids }
  end,
}
