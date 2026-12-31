import type { ConversationCardInput, ConversationCardResult, UserProfileSections } from './memory-types'

/** 会话卡生成 prompt：固定英文指令，输出语言跟随对话 */
export function buildConversationCardPrompt(
  input: ConversationCardInput,
  existing?: ConversationCardResult | null,
): string {
  const messages = input.messages
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.content?.trim())
    .map(m => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${m.content}`)
    .join('\n')
    .slice(0, 12000)

  const artifacts = input.existingArtifacts.length > 0
    ? input.existingArtifacts.map(a => `- ${a.name || ''}${a.path ? ` (${a.path})` : ''}`).join('\n')
    : '(none)'

  const previous = existing
    ? `\n[Previous card]\n${JSON.stringify(existing)}\nUpdate it with the new messages; do not lose prior decisions.`
    : ''

  const knownProjects = input.knownProjects && input.knownProjects.length > 0
    ? `\n[Existing projects]\n${input.knownProjects
      .map(p => `- ${p.name}${p.aliases.length ? ` (aliases: ${p.aliases.join(', ')})` : ''}`)
      .join('\n')}\nIf this conversation belongs to one of these projects, reuse its exact existing name and put any different wording into aliases. Never create a near-duplicate project.`
    : ''

  return `You maintain a structured work log for a digital employee. Read one conversation and produce a conversation card that lets someone understand what was done without reading the raw transcript.

## Output language
Write all fields in the primary language of the conversation.

## Field rules
- title: concise task title, ≤30 characters; reuse the existing title if it is already accurate.
- goal: the user's actual objective, 1 sentence.
- outcome: what was delivered, changed, or decided, 1-2 sentences. If unfinished, say what is still pending.
- decisions: durable decisions or constraints worth remembering, max 5; omit one-off details.
- open_questions: unresolved questions or next steps, max 5.
- tags: 2-6 short topic tags.
- summary: 1-3 sentences, ≤400 characters; cover goal + outcome + key decision.
- status: active | done | blocked | archived.
- project: only when the conversation clearly belongs to a named project. Reuse an existing project from the list below when it matches; otherwise use the user's own project name and include common aliases. Leave it out if unsure.
- entities: only concrete people, documents, tools, clients, teams, or topics mentioned in the conversation. Do not speculate.
- Never include tool calls, reasoning, or step-by-step narration.

## Known artifacts (from the app, do not invent paths)
${artifacts}
${previous}${knownProjects}

## Conversation
Title: ${input.title || '(untitled)'}
${messages}

## Output
Return only valid JSON:
{"title":"","goal":"","outcome":"","decisions":[],"open_questions":[],"tags":[],"summary":"","status":"done","project":{"name":"","aliases":[],"summary":""},"entities":[{"type":"person|document|tool|client|team|topic","name":"","summary":"","aliases":[]}]}`
}

/** 用户画像合成 prompt：只从已沉淀的卡片与事实中归纳，不做无证据推断 */
export function buildProfileSynthesisPrompt(
  cards: Array<{ title: string; summary: string; tags: string[]; updated_at: number }>,
  facts: Array<{ content: string; topic: string; importance: string }>,
  previous: UserProfileSections | null,
): string {
  const cardText = cards.length > 0
    ? cards.map(c => `- [${new Date(c.updated_at * 1000).toISOString().slice(0, 10)}] ${c.title}: ${c.summary} (${c.tags.join(', ')})`).join('\n')
    : '(none)'
  const factText = facts.length > 0
    ? facts.map(f => `- [${f.importance}] ${f.content}`).join('\n')
    : '(none)'

  return `You maintain a long-term user profile for a work assistant. Synthesize only what the evidence supports.

## Rules
- Prefer explicit statements, repeated patterns across multiple conversations, and corrections. Do not infer from a single instance.
- Keep every field short and factual. Empty arrays/strings are fine when evidence is weak.
- Never include one-off task details, transient mood, or guesses.
- Preserve exact names, tools, and constraints.
- Output language: the dominant language of the evidence.

## Existing profile
${previous ? JSON.stringify(previous) : '(none)'}

## Recent conversation cards
${cardText}

## Durable facts
${factText}

## Output
Return only valid JSON:
{"identity":"","role":"","organization":"","domains":[],"goals":[],"active_projects":[{"name":"","status":"","summary":""}],"preferences":[],"constraints":[],"artifact_expectations":[],"interests":[],"people":[],"tools":[]}`
}

/** 工作日志 prompt：从会话卡汇总，不重新读原文 */
export function buildWorkDigestPrompt(
  periodLabel: string,
  cards: Array<{ title: string; summary: string; outcome: string; tags: string[]; updated_at: number }>,
): string {
  const cardText = cards.map(c => `- ${c.title}: ${c.summary || c.outcome} (${c.tags.join(', ')})`).join('\n')
  return `Summarize the user's work for ${periodLabel} from the cards below.
Rules:
- Use only the cards. Do not invent projects, numbers, or outcomes.
- Focus on what was done, decisions, and open items.
- Keep the summary under 300 characters; highlights max 6; open_items max 6.
- Output language follows the cards.

Cards:
${cardText || '(none)'}

Return only valid JSON:
{"summary":"","highlights":[],"open_items":[],"projects":[{"name":"","status":""}]}`
}
