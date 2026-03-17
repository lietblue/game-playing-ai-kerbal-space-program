from __future__ import annotations

from typing import Callable

from openai import OpenAI
from rich.console import Console

from airi_ksp.agent.prompt import SYSTEM_PROMPT
from airi_ksp.tools.registry import ToolRegistry

COMPACT_EVERY = 50  # compact after this many tool-calling rounds per chat()
KEEP_RECENT = 6  # messages to preserve verbatim after compaction

console = Console()

_COMPACT_INSTRUCTION = (
    'Summarize the conversation so far in a concise internal note. '
    'Include: what the user asked, what tools were called, key results and current state. '
    'This summary will replace the old messages to free up context. '
    'Write in the same language the user used. Be brief but preserve all important facts.'
)


class AgentLoop:
    def __init__(
        self,
        client: OpenAI,
        model: str,
        registry: ToolRegistry,
        interrupt_check: Callable[[], bool] | None = None,
        get_followup: Callable[[], str] | None = None,
    ) -> None:
        self._client = client
        self._model = model
        self._registry = registry
        self._messages: list = [{'role': 'system', 'content': SYSTEM_PROMPT}]
        self._interrupt_check = interrupt_check or (lambda: False)
        self._get_followup = get_followup

    # ------------------------------------------------------------------ #
    #  Compaction
    # ------------------------------------------------------------------ #

    def _compact(self) -> None:
        """Summarize old messages via the LLM and replace them with a short recap."""
        if len(self._messages) <= KEEP_RECENT + 2:
            return  # nothing worth compacting

        # Find a clean cut: keep the last KEEP_RECENT messages that form a
        # valid sequence.  Walk backwards to the nearest user message boundary.
        tail_start = len(self._messages) - KEEP_RECENT
        while tail_start > 1 and self._messages[tail_start]['role'] not in ('user',):
            tail_start -= 1
        if tail_start <= 1:
            tail_start = len(self._messages) - KEEP_RECENT  # fallback

        old_segment = self._messages[1:tail_start]  # skip system prompt
        if not old_segment:
            return

        # Ask the LLM to produce a summary of the old segment
        summary_messages = [
            {'role': 'system', 'content': _COMPACT_INSTRUCTION},
            *old_segment,
            {'role': 'user', 'content': 'Please produce the summary now.'},
        ]
        try:
            resp = self._client.chat.completions.create(
                model=self._model,
                messages=summary_messages,
            )
            summary = resp.choices[0].message.content or ''
        except Exception:
            # If summarisation fails, do a crude truncation instead
            summary = self._crude_summary(old_segment)

        # Rebuild: system + summary + recent tail
        tail = self._messages[tail_start:]
        self._messages = [
            self._messages[0],  # system
            {'role': 'assistant', 'content': f'[Context recap]\n{summary}'},
            *tail,
        ]
        console.print(
            f'  [dim italic]⟳ compacted history '
            f'({len(old_segment)} old msgs → summary, keeping {len(tail)} recent)[/]'
        )

    @staticmethod
    def _crude_summary(msgs: list) -> str:
        """Fallback: list tool names that were called."""
        tool_names: list[str] = []
        for m in msgs:
            if hasattr(m, 'tool_calls') and m.tool_calls:
                for tc in m.tool_calls:
                    tool_names.append(tc.function.name)
        if tool_names:
            return 'Tools called so far: ' + ', '.join(tool_names)
        return '(prior conversation compacted)'

    # ------------------------------------------------------------------ #
    #  Main loop
    # ------------------------------------------------------------------ #

    def chat(self, user_message: str) -> None:
        """Process one user message, potentially triggering multiple tool-calling rounds."""
        self._messages.append({'role': 'user', 'content': user_message})

        iterations = 0
        while True:
            # Check for Escape interrupt before each LLM call
            if self._interrupt_check():
                self._handle_interrupt()

            response = self._client.chat.completions.create(
                model=self._model,
                messages=self._messages,
                tools=self._registry.to_openai_tools(),
            )
            msg = response.choices[0].message
            self._messages.append(msg)

            if not msg.tool_calls:
                if msg.content:
                    console.print(f'[bold cyan]Agent:[/] {msg.content}')
                return

            # Execute each tool call and append results
            for tc in msg.tool_calls:
                console.print(
                    f'  [dim]→ {tc.function.name}({tc.function.arguments})[/]'
                )
                result = self._registry.execute(tc.function.name, tc.function.arguments)
                self._messages.append(
                    {
                        'role': 'tool',
                        'tool_call_id': tc.id,
                        'content': result,
                    }
                )

            iterations += 1
            if iterations % COMPACT_EVERY == 0:
                self._compact()

    def _handle_interrupt(self) -> None:
        """Handle an Escape interrupt: get follow-up input from user."""
        if self._get_followup:
            followup = self._get_followup()
            if followup:
                self._messages.append({'role': 'user', 'content': followup})
