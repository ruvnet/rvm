// Each new coding client receives a temporary MCP server tied to this exact mount.
export function agentMountArgs(agent, { mountId, generation }) {
  if (!/^[1-9][0-9]*$/.test(mountId) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(generation))
    throw Error("The guest mount has no active session.");
  const command = "/usr/local/lib/rvm-mcpfs/rvm-mcp-agent";
  const args = [String(mountId), generation];
  if (agent === "claude")
    return ["--mcp-config", JSON.stringify({ mcpServers: { cognitum: { command, args } } })];
  if (agent === "codex")
    return ["-c", `mcp_servers.cognitum={command=${JSON.stringify(command)},args=${JSON.stringify(args)}}`];
  throw Error("Unsupported coding client");
}
