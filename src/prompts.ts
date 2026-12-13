export const HANDOVER_QUESTION = (agent: string) => `The working agent (${agent}) has run out of context and its window is about to be cleared.
Write the hand-over note it will continue from. Use exactly these sections, be specific (paths, names, commands, numbers), and cite entries:
## Goal
What the user asked for, in their words where possible, including later changes to the request.
## User rules and preferences
Everything the user required, forbade or corrected, explicit or implied by their reactions.
## Done so far
What is finished and verified, and how it was verified.
## Tried and failed — do not repeat
Each approach that failed or was reverted, and why.
## Decisions
Choices made and the reason for each.
## Current state
What the agent was in the middle of, the latest test or build result, and anything left broken.
## Next steps
The concrete next actions.
Finish with one line reminding the agent it can ask \`memory_recall\` for any detail.`


export const BRIEFING_QUESTION = (agent: string, task: string) => `A new subagent (${agent}) is starting in parallel with others. Its task:
<task>
${task.slice(0, 6000)}
</task>
Brief it from the shared history. Be short (under 400 words), specific, and cite entries. Include only what matters for this task:
- user rules and preferences that apply to it;
- related work other agents have done, are claiming, or found (so it does not duplicate or conflict);
- approaches already tried for this area that failed, and why;
- relevant decisions and their reasons.
If nothing in the history bears on this task, say so in one line.`
