import { handleAgentRouterOptions, handleAgentRouterPost } from "@/lib/server/agent-router";

export async function OPTIONS() {
  return handleAgentRouterOptions();
}

export async function POST(request: Request) {
  return handleAgentRouterPost(request);
}
