from __future__ import annotations

import queue
import sys
import threading

from openai import OpenAI
from rich.console import Console

from airi_ksp.agent.loop import AgentLoop
from airi_ksp.config import load_config
from airi_ksp.connection import KSPConnection
from airi_ksp.tools import build_tool_registry

console = Console()


# ------------------------------------------------------------------ #
#  InputBridge — thread-safe coordination between worker & main
# ------------------------------------------------------------------ #


class InputBridge:
    """Coordinates user input between the worker thread and main thread.

    Worker thread calls check_interrupt / get_followup / ask_user.
    Main thread blocks in wait_for_worker(), servicing requests and Ctrl+C.
    """

    def __init__(self) -> None:
        self._done = threading.Event()
        self._error: BaseException | None = None
        # Ctrl+C interrupt
        self._interrupt = threading.Event()
        self._followup: str = ''
        # ask_user channel
        self._ask_request: queue.Queue[str] = queue.Queue()
        self._ask_response: queue.Queue[str] = queue.Queue()

    def reset(self) -> None:
        self._done.clear()
        self._error = None
        self._interrupt.clear()
        self._followup = ''
        for q in (self._ask_request, self._ask_response):
            while not q.empty():
                try:
                    q.get_nowait()
                except queue.Empty:
                    break

    # -- called from worker thread --

    def check_interrupt(self) -> bool:
        return self._interrupt.is_set()

    def get_followup(self) -> str:
        self._interrupt.clear()
        return self._followup

    def ask_user(self, question: str) -> str:
        self._ask_request.put(question)
        return self._ask_response.get()

    def mark_done(self, error: BaseException | None = None) -> None:
        self._error = error
        self._done.set()

    # -- called from main thread --

    def wait_for_worker(self) -> None:
        """Block until worker finishes.  Handles ask_user and Ctrl+C."""
        while not self._done.is_set():
            pending_ask = False
            try:
                try:
                    question = self._ask_request.get(timeout=0.1)
                except queue.Empty:
                    continue
                pending_ask = True
                console.print(f'[bold yellow]Agent asks:[/] {question}')
                answer = input('> ').strip()
                self._ask_response.put(answer)
            except KeyboardInterrupt:
                if pending_ask:
                    self._ask_response.put('')  # unblock worker
                console.print(
                    '\n[bold yellow]⎋ Interrupted — add instructions (Enter to skip):[/]'
                )
                try:
                    followup = input('  ↳ ').strip()
                except (EOFError, KeyboardInterrupt):
                    followup = ''
                self._followup = followup
                self._interrupt.set()

        if self._error is not None:
            console.print(f'[red]Error: {self._error}[/]')


# ------------------------------------------------------------------ #
#  Main
# ------------------------------------------------------------------ #


def main() -> None:
    console.print('[bold]AIRI-KSP Agent[/] — loading config...')
    try:
        cfg = load_config()
    except KeyError as e:
        console.print(f'[red]Missing environment variable: {e}[/]')
        console.print('Copy .env.example to .env and fill in your keys.')
        sys.exit(1)

    console.print(f'Connecting to kRPC at {cfg.krpc_address}:{cfg.krpc_rpc_port}...')
    try:
        ksp = KSPConnection.from_config(cfg)
    except Exception as e:
        console.print(f'[red]Failed to connect to kRPC: {e}[/]')
        sys.exit(1)

    console.print(f'[green]Connected to KSP[/] (kRPC {ksp.krpc_version})')

    bridge = InputBridge()

    registry = build_tool_registry(ksp, ask_fn=bridge.ask_user)
    client = OpenAI(base_url=cfg.llm_api_url, api_key=cfg.llm_api_key)
    agent = AgentLoop(
        client=client,
        model=cfg.llm_model,
        registry=registry,
        interrupt_check=bridge.check_interrupt,
        get_followup=bridge.get_followup,
    )

    console.print(
        '[bold green]Ready.[/] Type your commands '
        '(Ctrl+C to interrupt, quit/exit to stop).\n'
    )

    try:
        while True:
            try:
                user_input = input('> ').strip()
            except (EOFError, KeyboardInterrupt):
                break
            if not user_input:
                continue
            if user_input.lower() in ('quit', 'exit'):
                break

            bridge.reset()

            def worker() -> None:
                try:
                    agent.chat(user_input)
                except Exception as exc:
                    bridge.mark_done(error=exc)
                else:
                    bridge.mark_done()

            t = threading.Thread(target=worker, daemon=True)
            t.start()
            bridge.wait_for_worker()
            t.join()

            print()  # blank line between turns
    except KeyboardInterrupt:
        pass
    finally:
        console.print('\n[dim]Closing kRPC connection...[/]')
        ksp.close()
        console.print('[dim]Bye![/]')


if __name__ == '__main__':
    main()
