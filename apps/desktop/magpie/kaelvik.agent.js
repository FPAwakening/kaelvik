const dir = "~/.kaelvik/magpie-agent";
export const agent = {
  id: "kaelvik",
  name: "Kaelvik",
  bin: "kaelvik",
  dir,
  config: `${dir}/credentials/model.json`,
  format: "json",
  model: "model",
  ua: ["Kaelvik"],
  library: {
    instructions: `${dir}/instructions.md`,
    mcp: `${dir}/credentials/mcp.json`,
    mcpFormat: "claude",
    skills: `${dir}/skills`,
  },
};

export function connect({ gateway, model }) {
  return {
    endpoint: gateway.v1,
    token: gateway.key,
    context: model.context ?? 128000,
    output: model.output ?? null,
    images: model.images === true,
  };
}
