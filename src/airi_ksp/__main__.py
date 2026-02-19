from __future__ import annotations

import sys

from openai import OpenAI
from rich.console import Console

from airi_ksp.agent.loop import AgentLoop
from airi_ksp.config import load_config
from airi_ksp.connection import KSPConnection
from airi_ksp.tools import build_tool_registry

console = Console()


def ask_user(question: str) -> str:
    """Prompt the user for input (used by the ask_user tool)."""
    console.print(f"[bold yellow]Agent asks:[/] {question}")
    return input("> ").strip()


def main() -> None:
    console.print("[bold]AIRI-KSP Agent[/] — loading config...")
    try:
        cfg = load_config()
    except KeyError as e:
        console.print(f"[red]Missing environment variable: {e}[/]")
        console.print("Copy .env.example to .env and fill in your keys.")
        sys.exit(1)

    console.print(f"Connecting to kRPC at {cfg.krpc_address}:{cfg.krpc_rpc_port}...")
    try:
        ksp = KSPConnection.from_config(cfg)
    except Exception as e:
        console.print(f"[red]Failed to connect to kRPC: {e}[/]")
        sys.exit(1)

    console.print(
        f"[green]Connected to KSP[/] (kRPC {ksp.krpc_version})"
    )

    registry = build_tool_registry(ksp, ask_fn=ask_user)
    client = OpenAI(base_url=cfg.llm_api_url, api_key=cfg.llm_api_key)
    agent = AgentLoop(client=client, model=cfg.llm_model, registry=registry)

    console.print("[bold green]Ready.[/] Type your commands (quit/exit to stop).\n")

    try:
        while True:
            try:
                user_input = input("> ").strip()
            except EOFError:
                break
            if not user_input:
                continue
            if user_input.lower() in ("quit", "exit"):
                break
            agent.chat(user_input)
            print()  # blank line between turns
    except KeyboardInterrupt:
        pass
    finally:
        console.print("\n[dim]Closing kRPC connection...[/]")
        ksp.close()
        console.print("[dim]Bye![/]")


if __name__ == "__main__":
    main()
