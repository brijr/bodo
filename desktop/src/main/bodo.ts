import type { Question } from "@shared/types";

const HUB_URL = process.env.BODO_HUB_URL || "http://127.0.0.1:3333";

interface HubPost {
  id: string;
  postId?: string;
  agent?: string;
  actor?: string;
  repo: string | null;
  branch: string | null;
  message: string;
  choices: string[] | null;
  recommended: string | null;
  createdAt: string;
}

export async function fetchQuestions(): Promise<Question[]> {
  try {
    const res = await fetch(`${HUB_URL}/api/state`);
    if (!res.ok) return [];
    const state = (await res.json()) as { needsYou?: HubPost[] };
    return (state.needsYou ?? []).map((post) => ({
      id: post.postId ?? post.id.replace(/^post:/, ""),
      agent: post.agent ?? post.actor ?? "agent",
      repo: post.repo,
      branch: post.branch,
      message: post.message,
      choices: post.choices ?? [],
      recommended: post.recommended,
      createdAt: post.createdAt,
    }));
  } catch {
    return [];
  }
}

export async function answerQuestion(questionId: string, message: string): Promise<void> {
  const res = await fetch(`${HUB_URL}/api/posts/${encodeURIComponent(questionId)}/replies`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, author: "you", source: "human", resolve: true }),
  });
  if (!res.ok) throw new Error(`Bodo hub refused the answer (${res.status})`);
}
