---
name: model-routing
description: Pick the model and effort for a session, subagent or task so quality holds and cost drops. Use when starting work, spawning subagents or teammates, scheduling routines, or when a task is clearly routine or clearly hard.
category: implementation
---

# Route work to the right model and effort

The model a session runs on is a choice. Most work does not need the most capable model at maximum effort, and a hard problem should not be cut short to save tokens.

## Defaults

| Work | Model | Effort |
|---|---|---|
| Architecture, ambiguous debugging, security review, plans that others will follow | opus (or `opusplan`: Opus while planning, Sonnet while executing) | high |
| Implementing a clear change, PR stewardship, analysis with shown arithmetic, verification | sonnet | high |
| Research and design review | sonnet | medium |
| Mechanical checks (portability, lint-like reviews, formatting, summaries of logs) | haiku | low |
| Scheduled routines that read and report | sonnet | medium |

## How to set it

- **Session:** `/model`, `claude --model <alias>`, or `"model"` in settings. Set effort with `/effort` or `"effortLevel"` (`low`, `medium`, `high` or `xhigh`).
- **Subagent or teammate:** put `model:` and `effort:` in the agent's frontmatter. The Agent-OS agents already do this. `CLAUDE_CODE_SUBAGENT_MODEL` sets a default for agents that don't name one.
- **Allow-list:** a managed `availableModels` setting limits what can be picked. Do not change it from a project.

## Escalate, don't guess

Move up a tier when a cheaper model fails the same check twice, when a wrong answer would be costly to undo, or when the task needs judgement across many files. Move down once the plan is set and the remaining work is mechanical. Say which model produced a result when you report it, if it matters to how much the result should be trusted.
